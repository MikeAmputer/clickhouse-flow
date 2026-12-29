/**
 * Compares the statements of one test. Nothing is created on the server: it only parses texts.
 *
 * Each statement is compared twice: in the form in which the server writes it, as in `create_table_query` of
 * `system.tables`, and as it was written in the test. The server gets many statements in one request. If it refuses them,
 * the request is split in two until the refused statement is alone.
 *
 * A server that is lost during a file throws ServerLostError. If the file runs alone, each statement has a request of its
 * own, so that `progress` says which one it was.
 */
import { readFileSync } from 'node:fs';

import { ClickHouseError, parseRows, StatementTimeoutError } from '../shared/server.mjs';
import { tokenize } from '../shared/source.mjs';
import { replaceParameters, splitStatements } from '../shared/statements.mjs';
import { compareStatement } from './compare.mjs';
import { isReadByOurParser } from './facts.mjs';

const maxBatch = 200;
const objectKinds = { TABLE: 'table', VIEW: 'view', DICTIONARY: 'dictionary', FUNCTION: 'function' };
const wordsBefore = new Set(['CREATE', 'OR', 'REPLACE', 'TEMPORARY', 'MATERIALIZED', 'WINDOW', 'LIVE']);

const readCreateKind = (text) => {
	const keywords = tokenize(text)
		.slice(0, 6)
		.map(({ keyword }) => keyword);
	const index = keywords.findIndex((keyword) => !wordsBefore.has(keyword));
	const kind = objectKinds[keywords[index]];

	return kind === 'view' && keywords[index - 1] === 'MATERIALIZED' ? 'materialized' : kind;
};

const readTarget = ({ keyword, source, query }) => {
	if (keyword === 'CREATE') {
		return { kind: readCreateKind(source), text: source };
	}

	return query ? { kind: query.kind, text: query.text } : null;
};

const quoteLong = (text) => {
	let tag = 'texts';

	while (text.includes(`$${tag}$`)) {
		tag += '_';
	}

	return `$${tag}$${text}$${tag}$`;
};

export const checkFile = async (server, { file, number, skipped, isAlone }, progress) => {
	const statements = splitStatements(replaceParameters(readFileSync(file.path, 'utf8'), 'default'));
	const { checks, blocked } = progress.partial;
	const known = new Set();
	const targets = [];

	const request = async (columns, texts) => {
		const id = `parser_${number}_${Math.random().toString(36).slice(2)}`;
		const rows = texts.map((text, position) => JSON.stringify({ position, text })).join('\n');
		const sql = `SELECT ${columns} FROM format(JSONEachRow, 'position UInt32, text String', ${quoteLong(rows)}) ORDER BY position FORMAT JSONEachRow`;

		try {
			return parseRows(await server.send(sql, { query_id: id, max_query_size: '1000000000' }));
		} catch (error) {
			if (error instanceof StatementTimeoutError) {
				await server.stopStatement(id);
			}

			throw error;
		}
	};

	const read = async (columns, texts) => {
		if (texts.length === 0) {
			return [];
		}

		try {
			return await request(columns, texts);
		} catch (error) {
			if (!(error instanceof ClickHouseError || error instanceof StatementTimeoutError)) {
				throw error;
			}

			if (texts.length === 1) {
				return [{ error }];
			}

			const middle = Math.ceil(texts.length / 2);

			return [...(await read(columns, texts.slice(0, middle))), ...(await read(columns, texts.slice(middle)))];
		}
	};

	const addCheck = (kind, sql, { error, tree }, isExpectedToFail) => {
		if (error instanceof StatementTimeoutError) {
			blocked.push(sql.slice(0, 300));
		} else if (error) {
			checks.push({
				kind,
				status: isExpectedToFail ? 'expected' : 'refused',
				reason: error.code,
				...(!isExpectedToFail && { sql, message: error.message.slice(0, 300) }),
			});
		} else if (isReadByOurParser(JSON.parse(tree))) {
			const result = compareStatement(kind.split(' ')[1], sql, JSON.parse(tree));

			checks.push({ kind, ...result, ...(result.status !== 'equal' && { sql }) });
		}
	};

	const checkBatch = async (batch) => {
		progress.at = batch[0].index;
		progress.text = batch[0].text.slice(0, 300);

		const written = await read(
			'parseQueryToJSON(text) AS tree, formatQuerySingleLine(text) AS formatted',
			batch.map(({ text }) => text),
		);
		const accepted = batch.flatMap(({ kind }, position) =>
			written[position].error ? [] : [{ kind, text: written[position].formatted }],
		);
		const formatted = await read(
			'parseQueryToJSON(text) AS tree',
			accepted.map(({ text }) => text),
		);

		batch.forEach(({ kind, text, isExpectedToFail }, position) =>
			addCheck(`written ${kind}`, text, written[position], isExpectedToFail),
		);
		accepted.forEach(({ kind, text }, position) => addCheck(`formatted ${kind}`, text, formatted[position], false));
	};

	progress.partial.statements = statements.length;
	statements.forEach((statement, index) => {
		const target = readTarget(statement);

		if (!target?.kind || skipped.includes(index)) {
			return;
		}

		if (known.has(target.text)) {
			checks.push({ kind: `written ${target.kind}`, status: 'repeated' });
			return;
		}

		known.add(target.text);
		targets.push({ ...target, index, isExpectedToFail: statement.isExpectedToFail });
	});

	const batchSize = isAlone ? 1 : maxBatch;

	for (let start = 0; start < targets.length; start += batchSize) {
		await checkBatch(targets.slice(start, start + batchSize));
	}

	return progress.partial;
};
