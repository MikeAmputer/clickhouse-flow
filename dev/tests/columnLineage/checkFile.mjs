/**
 * Runs one test of ClickHouse in databases of its own. Statements that change the schema run in their order, but no rows
 * are written: `EXPLAIN QUERY TREE` needs only the tables. Every query is compared at its place in the test, once for the
 * same text and the same schema.
 *
 * A server that is lost during a file throws ServerLostError. `progress` then says which statement was running,
 * and has the results until then.
 */
import { readFileSync } from 'node:fs';

import { ClickHouseError, ServerLostError, StatementTimeoutError } from '../shared/server.mjs';
import { parseCreate } from '../shared/source.mjs';
import { splitStatements } from '../shared/statements.mjs';
import { buildCatalog, parseRows, selectColumns } from './catalog.mjs';
import { compareQuery } from './compare.mjs';

const sharedDatabases = ['default', 'test', 'datasets', 'system'];
const schemaRegex = /^(?:CREATE|REPLACE|DROP|ALTER|RENAME|EXCHANGE|DETACH|ATTACH|SYSTEM\s+SYNC\s+REPLICA)\s/i;
const accessRegex =
	/^(?:CREATE|DROP|ALTER)\s+(?:OR\s+REPLACE\s+)?(?:USER|ROLE|(?:ROW\s+)?POLICY|MASKING|(?:SETTINGS\s+)?PROFILE|QUOTA|WORKLOAD|RESOURCE)\b/i;
const sharedDatabaseRegex = new RegExp(
	`^(?:DROP|DETACH|RENAME)\\s+DATABASE\\s+(?:IF\\s+EXISTS\\s+)?\`?(?:${sharedDatabases.join('|')})\`?\\s*(?:$|ON\\s|SYNC|TO\\s)`,
	'i',
);
const databaseRegex = /^\w+\s+DATABASE\b/i;
const sessionRegex = /^(?:SET|USE)\s/i;
const refusedSettingRegex =
	/^SET\s+(?:ROLE\b|DEFAULT\s+ROLE\b|TRANSACTION\b|(?:profile|readonly|dialect|allow_ddl|enable_analyzer|allow_experimental_analyzer)\s*=)/i;
const viewRegex = /^(?:CREATE|REPLACE)\s+(?:OR\s+REPLACE\s+)?(?:TEMPORARY\s+)?(?:MATERIALIZED\s+|WINDOW\s+)?VIEW\b/i;
const newDatabaseRegex = /^CREATE\s+DATABASE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:`([^`]+)`|"([^"]+)"|([\w$]+))/i;
const useRegex = /^USE\s+(?:DATABASE\s+)?[`"]?([^`"\s;]+)/i;
const parameterRegex = /^SET\s+param_/i;
const queryParameterRegex = /\b(param_\w+)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|([^\s,]+))/g;
const fileTimeout = 180_000;
const ownTimeout = 60_000;

const quote = (name) => `\`${name.replaceAll('`', '\\`')}\``;
const quoteText = (text) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

const replaceParameters = (sql, database) =>
	sql.replaceAll(/\{CLICKHOUSE_DATABASE(_[12])?:(Identifier|String)\}/g, (_, suffix = '', type) =>
		type === 'String' ? `'${database}${suffix}'` : `${database}${suffix}`,
	);

const readQueryParameters = (text) =>
	Object.fromEntries([...text.matchAll(queryParameterRegex)].map(([, name, quoted, plain]) => [name, quoted ?? plain]));

const canRun = (text) =>
	schemaRegex.test(text)
		? !accessRegex.test(text) && !sharedDatabaseRegex.test(text)
		: sessionRegex.test(text) && !refusedSettingRegex.test(text);

export const prepare = async (server) => {
	const rows = await server.send(
		`${selectColumns} database IN ('system', 'information_schema', 'INFORMATION_SCHEMA') ORDER BY table, position FORMAT JSONEachRow`,
	);

	server.systemCatalog = buildCatalog(parseRows(rows));
};

export const checkFile = async (server, { file, number, skipped }, progress) => {
	const database = `lineage_${number}`;
	const statements = splitStatements(replaceParameters(readFileSync(file.path, 'utf8'), database));
	const ownDatabases = new Set([database]);
	const history = [];
	const compared = new Set();
	const queryParameters = {};
	const { checks, blocked } = progress.partial;
	const deadline = Date.now() + fileTimeout;
	let currentDatabase = database;
	let session = 0;
	let catalog = null;
	let knownViews = new Map();

	const newSession = async () => {
		session++;

		for (const text of history) {
			await run(text).catch(ignoreRefusal);
		}
	};

	const ignoreRefusal = (error) => {
		if (!(error instanceof ClickHouseError)) {
			throw error;
		}
	};

	const run = async (sql, parameters = {}) => {
		const id = `${database}_${session}_${Math.random().toString(36).slice(2)}`;

		try {
			return await server.send(sql, {
				database: currentDatabase,
				session_id: `${database}_${session}`,
				session_timeout: '300',
				query_id: id,
				max_execution_time: '5',
				max_memory_usage: '1000000000',
				data_type_default_nullable: '0',
				limit: '0',
				offset: '0',
				max_result_rows: '0',
				...parameters,
			});
		} catch (error) {
			if (error instanceof StatementTimeoutError) {
				await server.stopStatement(id);
				blocked.push(sql.slice(0, 300));
				await newSession();
			}

			throw error;
		}
	};

	const readRows = async (sql) => parseRows(await server.send(`${sql} FORMAT JSONEachRow`, {}, ownTimeout));

	const listDatabases = () => [...ownDatabases].map(quoteText).join(', ');

	const readColumns = async () => {
		try {
			return await readRows(
				`${selectColumns} database IN (${listDatabases()}, 'default', 'test', 'datasets') ORDER BY table, position`,
			);
		} catch (error) {
			ignoreRefusal(error);

			const tables = await readRows(`SELECT database, name FROM system.tables WHERE database IN (${listDatabases()})`);
			const parts = await Promise.all(
				tables.map((table) =>
					readRows(
						`${selectColumns} database = ${quoteText(table.database)} AND table = ${quoteText(table.name)} ORDER BY position`,
					).catch((failure) => {
						ignoreRefusal(failure);

						return [];
					}),
				),
			);

			return parts.flat();
		}
	};

	const readCatalog = async () => {
		const tables = buildCatalog(await readColumns());

		return (table) => tables.get(table) ?? server.systemCatalog.get(table) ?? null;
	};

	const compare = async (kind, sql, databases, isExpectedToFail = false) => {
		const key = `${currentDatabase} ${kind} ${sql}`;

		if (compared.has(key)) {
			checks.push({ kind, status: 'repeated' });
			return;
		}

		catalog ??= await readCatalog();
		compared.add(key);

		let tree;

		try {
			tree = await run(`EXPLAIN QUERY TREE passes = 1 ${sql}`, {
				...queryParameters,
				enable_analyzer: '1',
				default_format: 'TSVRaw',
			});
		} catch (error) {
			if (error instanceof ServerLostError) {
				throw error;
			}

			checks.push({
				kind,
				status: isExpectedToFail ? 'expected' : 'refused',
				reason: error.code ?? 'TIMEOUT',
				...(!isExpectedToFail && { sql, message: error.message.slice(0, 300) }),
			});
			return;
		}

		const result = compareQuery(sql, tree, catalog, databases);

		checks.push({ kind, ...result, ...(!['equal', 'folded'].includes(result.status) && { sql }) });
	};

	const readViews = async () => {
		const views = await readRows(
			`SELECT database, name, create_table_query AS sql, as_select AS query FROM system.tables WHERE database IN (${listDatabases()}) AND as_select != ''`,
		);

		return new Map(views.map((view) => [`${view.database}.${view.name}`, view]));
	};

	const compareNewViews = async () => {
		const views = await readViews();
		const changed = [...views].filter(([name, { sql }]) => knownViews.get(name)?.sql !== sql);

		knownViews = views;

		for (const [, view] of changed) {
			if (parseCreate(view.sql)) {
				await compare('view', view.query, { table: null, dictionary: view.database, joinTable: [view.database] });
			}
		}
	};

	const runStatement = async (text) => {
		if (parameterRegex.test(text)) {
			Object.assign(queryParameters, readQueryParameters(text));
			compared.clear();
			return;
		}

		try {
			await run(text, { ...queryParameters, ...(databaseRegex.test(text) && { database: 'default' }) });
		} catch (error) {
			if (error instanceof ServerLostError) {
				throw error;
			}

			return;
		}

		compared.clear();

		if (sessionRegex.test(text)) {
			history.push(text);
			currentDatabase = useRegex.exec(text)?.[1] ?? currentDatabase;
			return;
		}

		const created = newDatabaseRegex.exec(text)?.slice(1).find(Boolean);

		if (created && !sharedDatabases.includes(created)) {
			ownDatabases.add(created);
		}

		catalog = null;
	};

	const checkStatement = async ({ text, query, isExpectedToFail }) => {
		const isView = viewRegex.test(text);

		if (query && !isView) {
			const databases = { table: currentDatabase, dictionary: currentDatabase, joinTable: [currentDatabase] };

			await compare(query.kind, query.text, databases, isExpectedToFail);
		}

		if (canRun(text)) {
			await runStatement(text);
		}

		if (isView) {
			await compareNewViews();
		}
	};

	progress.partial.statements = statements.length;
	await server.send(`CREATE DATABASE IF NOT EXISTS ${quote(database)}`, {}, ownTimeout);

	for (const [index, statement] of statements.entries()) {
		progress.at = index;
		progress.text = statement.text.slice(0, 300);

		if (Date.now() > deadline) {
			blocked.push(`The rest of the file after ${fileTimeout / 1000} s`);
			break;
		}

		if (!skipped.includes(index)) {
			await checkStatement(statement);
		}
	}

	for (const name of ownDatabases) {
		await server.send(`DROP DATABASE IF EXISTS ${quote(name)}`, {}, 20_000).catch((error) => {
			if (error instanceof ServerLostError) {
				throw error;
			}
		});
	}

	return progress.partial;
};
