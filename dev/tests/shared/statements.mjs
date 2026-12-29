/**
 * Splits a test of ClickHouse into statements and finds the queries in them:
 *
 *   SELECT ..., WITH ..., (SELECT ...)      select
 *   INSERT INTO t SELECT ...                insert
 *   CREATE TABLE t ... AS SELECT ...        create
 *   EXPLAIN ... SELECT ...                  explain
 *
 * It follows ClientBase.cpp of ClickHouse: the data of `INSERT ... FORMAT CSV` ends with its line, and a comment such as
 * `-- { serverError 47 }` on the last line of a statement says that it has to fail.
 *
 * Only the columns of a table matter for a test, so its text is changed a little: `CREATE TABLE ... AS SELECT` creates an
 * empty table, a view is not filled, and `disk = disk(type = s3, ...)` becomes `disk = 'default'`. A disk that cannot be
 * reached may retry forever and block the server. `source` is the text as it was written,
 * without `FORMAT` and `INTO OUTFILE`, which only a client uses.
 */
import { tokenize } from './source.mjs';

const queryStarts = new Set(['SELECT', 'WITH']);
const formatNameKinds = new Set(['word', 'quoted', 'string']);
const holderKinds = { INSERT: 'insert', CREATE: 'create', REPLACE: 'create', EXPLAIN: 'explain' };
const expectedErrorRegex = /(?:--|\/\*)\s*\{[^}\n]*\b(?:serverError|clientError|error)\b/;

const addDepth = (tokens) => {
	let depth = 0;

	return tokens.map((token) => {
		const isSymbol = token.kind === 'symbol';

		if (isSymbol && ')]}'.includes(token.text)) {
			depth--;
		}

		const own = { ...token, depth };

		if (isSymbol && '([{'.includes(token.text)) {
			depth++;
		}

		return own;
	});
};

const isQueryStart = (tokens, index) => {
	let inner = index;

	while (tokens[inner]?.text === '(') {
		inner++;
	}

	return queryStarts.has(tokens[inner]?.keyword);
};

const isInsertAfterWith = (tokens) =>
	tokens[0].keyword === 'WITH' &&
	tokens.some(
		({ keyword, depth }, index) => keyword === 'INSERT' && depth === 0 && tokens[index + 1]?.keyword === 'INTO',
	);

const findQueryStart = (tokens) => {
	if (isInsertAfterWith(tokens)) {
		return null;
	}

	if (isQueryStart(tokens, 0)) {
		return { kind: 'select', index: 0 };
	}

	const kind = holderKinds[tokens[0].keyword];
	const index = tokens.findIndex(
		({ depth }, position) =>
			position > 0 &&
			depth === 0 &&
			isQueryStart(tokens, position) &&
			(kind !== 'create' || tokens[position - 1].keyword === 'AS'),
	);

	return kind && index > 0 ? { kind, index } : null;
};

const listOutputRanges = (tokens) => {
	const isLastPart = (index) => index >= tokens.length || tokens[index].keyword === 'SETTINGS';

	return tokens.flatMap((token, index) => {
		if (token.depth !== 0) {
			return [];
		}

		if (token.keyword === 'FORMAT' && formatNameKinds.has(tokens[index + 1]?.kind) && isLastPart(index + 2)) {
			return [[token.start, tokens[index + 1].end]];
		}

		return token.keyword === 'INTO' && tokens[index + 1]?.keyword === 'OUTFILE'
			? [[token.start, tokens[index + 2]?.end ?? tokens[index + 1].end]]
			: [];
	});
};

const replaceRanges = (sql, start, end, ranges) => {
	let position = start;
	const kept = ranges.map(([from, to, replacement = '']) => {
		const part = sql.slice(position, from);

		position = to;

		return part + replacement;
	});

	return [...kept, sql.slice(position, end)].join('').trim();
};

const listDiskRanges = (tokens) =>
	tokens.flatMap(({ keyword, depth }, index) => {
		const [sign, call, open] = tokens.slice(index + 1);

		if (keyword !== 'DISK' || sign?.text !== '=' || call?.keyword !== 'DISK' || open?.text !== '(' || depth !== 0) {
			return [];
		}

		const close = tokens.find((token, position) => position > index + 3 && token.text === ')' && token.depth === 0);

		return close ? [[call.start, close.end, "'default'"]] : [];
	});

const adapt = (sql, tokens, found) => {
	const isFilledTable = found?.kind === 'create' && tokens.slice(1, 5).some(({ keyword }) => keyword === 'TABLE');
	const as = isFilledTable ? tokens[found.index - 1] : null;
	const populate = tokens.find(({ keyword, depth }) => keyword === 'POPULATE' && depth === 0);
	const ranges = [
		...listDiskRanges(tokens),
		...(as ? [[as.start, as.start, ' EMPTY ']] : []),
		...(populate ? [[populate.start, populate.end]] : []),
	].sort(([first], [second]) => first - second);

	return replaceRanges(sql, tokens[0].start, tokens.at(-1).end, ranges);
};

const describeStatement = (sql, plainTokens, lineEnd) => {
	const tokens = addDepth(plainTokens);
	const [first] = tokens;
	const last = tokens.at(-1);
	const found = findQueryStart(tokens);
	const query = found && {
		kind: found.kind,
		text: replaceRanges(
			sql,
			tokens[found.index].start,
			last.end,
			listOutputRanges(tokens).filter(([start]) => start > tokens[found.index].start),
		),
	};

	return {
		keyword: first.keyword,
		source: replaceRanges(sql, first.start, last.end, listOutputRanges(tokens)),
		text: adapt(sql, tokens, found),
		query,
		isExpectedToFail: expectedErrorRegex.test(sql.slice(first.start, lineEnd)),
	};
};

const findLineEnd = (sql, position) => {
	const end = sql.indexOf('\n', position);

	return end === -1 ? sql.length : end;
};

const isInlineData = (statement, token, next) =>
	statement[0]?.keyword === 'INSERT' &&
	token.keyword === 'FORMAT' &&
	next?.kind === 'word' &&
	next.keyword !== 'VALUES' &&
	!statement.some(({ keyword }) => queryStarts.has(keyword));

const readPart = (sql) => {
	const statements = [];
	const tokens = tokenize(sql);
	let statement = [];

	for (const [index, token] of tokens.entries()) {
		const isEnd = token.kind === 'end' || (token.kind === 'symbol' && token.text === ';');

		if (isEnd && statement.length > 0) {
			statements.push(describeStatement(sql, statement, findLineEnd(sql, token.end)));
		}

		if (isInlineData(statement, token, tokens[index + 1])) {
			const dataStart = tokens[index + 2]?.start ?? sql.length;

			return { statements, rest: sql.slice(findLineEnd(sql, dataStart)) };
		}

		if (isEnd) {
			statement = [];
		} else {
			statement.push(token);
		}
	}

	return { statements, rest: '' };
};

export const replaceParameters = (sql, database) =>
	sql.replaceAll(/\{CLICKHOUSE_DATABASE(_[12])?:(Identifier|String)\}/g, (_, suffix = '', type) =>
		type === 'String' ? `'${database}${suffix}'` : `${database}${suffix}`,
	);

export const splitStatements = (sql) => {
	const statements = [];
	let rest = sql;

	while (rest) {
		const part = readPart(rest);

		statements.push(...part.statements);
		rest = part.rest;
	}

	return statements;
};
