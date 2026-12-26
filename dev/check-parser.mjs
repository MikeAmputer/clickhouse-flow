/**
 * Compares the parser in app/schema/parser with the parser of a real ClickHouse server, on the statements of
 * ClickHouse's own tests. Nothing is created on the server: it only formats and parses the texts it gets.
 *
 *   node --no-warnings dev/check-parser.mjs <path to a checkout of ClickHouse> [every]
 *
 * `every` takes only each n-th statement (10 by default, 1 for all of them). The server is the one of dev/dev-config.json,
 * or CHECK_URL, CHECK_USER and CHECK_PASSWORD. It needs the function parseQueryToJSON (ClickHouse 26.4 or newer).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';

registerHooks({
	resolve: (specifier, context, next) =>
		next(specifier.startsWith('.') && !path.extname(specifier) ? `${specifier}.ts` : specifier, context),
});

const { parseCreate, parseSelectQuery, tokenize, walkQuery, walkStatement } =
	await import('../app/schema/parser/index.ts');

const [checkout, every = '10'] = process.argv.slice(2);
const {
	CHECK_URL: server = 'http://localhost:44123',
	CHECK_USER: user = 'developer',
	CHECK_PASSWORD: password = 'developer',
} = process.env;
const batchSize = 400;
const parallelRequests = 4;
const shownProblems = 10;
const literalFunctions = new Set(['array', 'tuple', 'negate', 'cast', 'fill']);
const outputParts = ['format_ast', 'settings_ast', 'into_outfile'];
const selectTypes = new Set(['SelectWithUnionQuery', 'SelectIntersectExceptQuery']);

const readStatements = (directory) => {
	const statements = new Set();

	readdirSync(directory)
		.filter((file) => file.endsWith('.sql'))
		.map((file) => readFileSync(path.join(directory, file), 'utf8'))
		.filter((sql) => sql.length < 300_000)
		.forEach((sql) => {
			let first = null;
			let last = null;

			tokenize(sql).forEach((token) => {
				const isEnd = token.kind === 'end' || (token.kind === 'symbol' && token.text === ';');

				if (isEnd && first && ['CREATE', 'SELECT', 'WITH'].includes(first.keyword)) {
					statements.add(sql.slice(first.start, last.end));
				}

				first = isEnd ? null : (first ?? token);
				last = token;
			});
		});

	return [...statements].filter((_, index) => index % Number(every) === 0);
};

const request = async (query, texts) => {
	const body = new FormData();

	body.append('texts', new Blob([texts.map((text) => JSON.stringify({ text })).join('\n')]), 'texts');

	const parameters = new URLSearchParams({
		query: `${query} FORMAT JSONEachRow`,
		texts_format: 'JSONEachRow',
		texts_structure: 'text String',
		max_query_size: '100000000',
	});
	const response = await fetch(`${server}/?${parameters}`, {
		method: 'POST',
		headers: { 'X-ClickHouse-User': user, 'X-ClickHouse-Key': password },
		body,
	});
	const result = await response.text();

	if (!response.ok) {
		throw new Error(result.slice(0, 300));
	}

	return result
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
};

const parseOnServer = async (texts) => {
	try {
		return await request('SELECT text, parseQueryToJSON(text) AS tree FROM texts', texts);
	} catch (error) {
		if (texts.length === 1) {
			return [];
		}

		const middle = Math.ceil(texts.length / 2);

		return [...(await parseOnServer(texts.slice(0, middle))), ...(await parseOnServer(texts.slice(middle)))];
	}
};

const loadBatch = async (texts) => {
	const formatted = await request(
		'SELECT formatQuerySingleLineOrNull(text) AS text FROM texts WHERE text IS NOT NULL',
		texts,
	);

	return parseOnServer(formatted.flatMap(({ text }) => text ?? []));
};

const sortFunctions = (names) =>
	[...new Set(names.map((name) => name.toLowerCase()))].filter((name) => !literalFunctions.has(name)).sort();

const nameOf = (...parts) => parts.filter(Boolean).join('.');

const describeServerTree = (tree) => {
	const tables = [];
	const functions = [];

	const visit = (node) => {
		if (node === null || typeof node !== 'object') {
			return;
		}

		if (node.type === 'TableExpression' && node.database_and_table_name) {
			tables.push(node.database_and_table_name.name);
		}

		if (node.type === 'Function') {
			functions.push(node.name);
		}

		Object.values(node).forEach(visit);
	};

	visit(tree.type === 'CreateQuery' ? tree.select : tree);

	const isCreate = tree.type === 'CreateQuery';
	const target = isCreate && tree.targets?.targets?.find(({ kind, table_name: name }) => kind === 'To' && name);

	return {
		name: isCreate ? nameOf(tree.database, tree.table) : '',
		target: target ? nameOf(target.table_database, target.table_name) : '',
		columns: isCreate ? (tree.columns_list?.columns?.children ?? []).map(({ name }) => name) : [],
		tables: tables.sort(),
		functions: sortFunctions(functions),
	};
};

const describeTree = ({ value }) => {
	const tables = [];
	const functions = [];
	const isCreate = value.kind !== 'query';
	const query = isCreate ? value.query : value;

	if (query) {
		walkQuery(query, {
			visitTable: ({ source }) => {
				if (source.kind === 'table') {
					tables.push(nameOf(source.database?.text, source.table.text));
				}
			},
			visitExpression: (expression) => {
				if (expression.kind === 'function') {
					functions.push(expression.name);
				}
			},
		});
	}

	const tableName = (table) => (table ? nameOf(table.database?.text, table.table.text) : '');

	return {
		name: isCreate ? tableName(value.name) : '',
		target: isCreate ? tableName(value.target) : '',
		columns:
			isCreate && value.kind !== 'dictionary'
				? (value.columns?.items ?? []).filter(({ kind }) => kind === 'column').map(({ name }) => name.text)
				: [],
		tables: tables.sort(),
		functions: sortFunctions(functions),
	};
};

const findProblem = ({ text, tree }) => {
	const parsed = /^CREATE/i.test(text) ? parseCreate(text) : parseSelectQuery(text);

	if (!parsed || parsed.unreadable.length > 0) {
		return `not read: ${parsed ? parsed.unreadable.map(({ start, end }) => text.slice(start, end)).join(' … ') : 'all'}`;
	}

	const expected = describeServerTree(JSON.parse(tree));
	const found = describeTree(parsed);
	const key = Object.keys(expected).find((name) => JSON.stringify(expected[name]) !== JSON.stringify(found[name]));

	return key ? `${key}: ${JSON.stringify(expected[key])} on the server, ${JSON.stringify(found[key])} here` : null;
};

if (!checkout) {
	console.error('Usage: node dev/check-parser.mjs <path to a checkout of ClickHouse> [every]');
	process.exit(1);
}

const statements = readStatements(path.join(checkout, 'tests/queries/0_stateless'));
const batches = Array.from({ length: Math.ceil(statements.length / batchSize) }, (_, index) =>
	statements.slice(index * batchSize, (index + 1) * batchSize),
);
const compared = [];

await Promise.all(
	Array.from({ length: parallelRequests }, async () => {
		for (let batch = batches.pop(); batch; batch = batches.pop()) {
			compared.push(...(await loadBatch(batch)));
		}
	}),
);

const supported = compared.filter(({ text, tree }) => {
	const root = JSON.parse(tree);
	const isSupported = selectTypes.has(root.type) || (root.type === 'CreateQuery' && Boolean(root.table));

	return isSupported && !text.includes(':Identifier}') && !outputParts.some((part) => root[part]);
});
const problems = supported.flatMap((statement) => {
	const problem = findProblem(statement);

	return problem ? [`${problem}\n    ${statement.text.slice(0, 300)}`] : [];
});

console.log(`${statements.length} statements, ${supported.length} compared, ${problems.length} differ`);
problems.slice(0, shownProblems).forEach((problem) => console.log(`\n  ${problem}`));
