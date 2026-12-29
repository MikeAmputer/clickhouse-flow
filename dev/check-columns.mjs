/**
 * Compares app/schema/columnLineage with the analyzer of a real ClickHouse server, on the queries or the views of
 * ClickHouse's own tests. The reference is EXPLAIN QUERY TREE: which columns each output column is made from and how,
 * which columns filter, join, multiply, group or sort the rows, and the names of the output columns.
 *
 *   CHECK_URL=http://localhost:8124 CHECK_USER=... CHECK_PASSWORD=... \
 *     node --no-warnings dev/check-columns.mjs <path to a checkout of ClickHouse> <views | selects> [seconds] [seed]
 *
 * It runs the CREATE statements of these tests, in databases named `lineage_*` that it drops afterwards. Use only a
 * server that you can throw away: there is no default address. Tests are taken in a random order that depends on
 * `seed`, until the time is over (40 seconds by default). CHECK_OUTPUT is a file for all differences. ClickHouse 26.12
 * was used.
 *
 *   flagged   a difference in a query where the resolver reported a gap
 *   silent    a difference without a gap. These are the mistakes
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');

registerHooks({
	resolve: (specifier, context, next) => {
		const isAlias = specifier.startsWith('@/');

		if (!isAlias && !(specifier.startsWith('.') && !path.extname(specifier))) {
			return next(specifier, context);
		}

		const base = isAlias
			? path.join(root, specifier.slice(2))
			: path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
		const file = [`${base}.ts`, path.join(base, 'index.ts')].find(existsSync) ?? base;

		return next(pathToFileURL(file).href, context);
	},
});

const { parseCreate, parseSelectQuery, tokenize } = await import('../app/schema/parser/index.ts');
const { resolveQueryColumns } = await import('../app/schema/columnLineage/index.ts');

const [checkout, mode, seconds = '40', seed = '1'] = process.argv.slice(2);
const {
	CHECK_URL: url,
	CHECK_USER: user = 'default',
	CHECK_PASSWORD: password = '',
	CHECK_OUTPUT: output,
} = process.env;
const parallelFiles = 12;
const shownProblems = 10;
const maxFileSize = 60_000;
const neededStatement = mode === 'views' ? /create\s+(or\s+replace\s+)?(materialized\s+)?view/i : /create\s/i;
const computedKinds = ['MATERIALIZED', 'ALIAS', 'EPHEMERAL'];
const strengths = { copy: 0, derive: 1, aggregate: 2 };
const influenceSections = {
	WHERE: 'filter',
	PREWHERE: 'filter',
	HAVING: 'filter',
	QUALIFY: 'filter',
	'LIMIT BY': 'filter',
	'LIMIT AFTER': 'filter',
	'LIMIT UNTIL': 'filter',
	'GROUP BY': 'group',
	'ORDER BY': 'sort',
	'JOIN EXPRESSION': 'join',
	'JOIN EXPRESSIONS': 'join',
};

if (!checkout || !url || !['views', 'selects'].includes(mode)) {
	console.error(
		'Usage: CHECK_URL=<a server to throw away> node dev/check-columns.mjs <checkout> <views | selects> [seconds] [seed]',
	);
	process.exit(1);
}

const deadline = Date.now() + Number(seconds) * 1000;

const run = async (sql, parameters = {}, timeout = 8000) => {
	const response = await fetch(`${url}/?${new URLSearchParams(parameters)}`, {
		method: 'POST',
		headers: { 'X-ClickHouse-User': user, 'X-ClickHouse-Key': password },
		body: sql,
		signal: AbortSignal.timeout(timeout),
	});
	const text = await response.text();

	if (!response.ok || /^Code: \d+/m.test(text.slice(-2000))) {
		throw new Error(text.slice(0, 400));
	}

	return text;
};

const readRows = async (sql) =>
	(await run(`${sql} FORMAT JSONEachRow`))
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));

const readCatalog = async (condition) => {
	const catalog = new Map();
	const rows = await readRows(
		`SELECT database, table, name, default_kind AS kind FROM system.columns WHERE ${condition} ORDER BY table, position`,
	);

	rows.forEach(({ database, table, name, kind }) => {
		const key = `${database}.${table}`;

		catalog.set(key, [...(catalog.get(key) ?? []), { name, isInAsterisk: !computedKinds.includes(kind) }]);
	});

	return catalog;
};

const readTree = (text) => {
	const top = { label: '', id: null, text: '', children: [], indent: -1 };
	const stack = [top];
	const byId = new Map();

	text
		.split('\n')
		.filter((line) => line.trim())
		.forEach((line) => {
			const body = line.trim();
			const match = /^([A-Z_ ]+?) id: (\d+)(?:, (.*))?$/.exec(body);
			const node = {
				label: match ? match[1] : body,
				id: match ? Number(match[2]) : null,
				text: match?.[3] ?? '',
				children: [],
				indent: line.length - line.trimStart().length,
			};

			while (stack.at(-1).indent >= node.indent) {
				stack.pop();
			}

			stack.at(-1).children.push(node);
			stack.push(node);

			if (node.id !== null && !(byId.get(node.id)?.children.length > 0)) {
				byId.set(node.id, node);
			}
		});

	return { first: top.children[0], byId };
};

const addSources = (target, sources, transform = 'copy') => {
	sources.forEach((own, key) => {
		const next = strengths[own] > strengths[transform] ? own : transform;

		if (!target.has(key) || strengths[next] > strengths[target.get(key)]) {
			target.set(key, next);
		}
	});

	return target;
};

const describeServerTree = (text) => {
	const { first, byId } = readTree(text);
	const known = new Map();
	const tables = new Set();
	const openJoins = new Set();
	const findSection = (node, label) => node.children.find((child) => child.label === label);
	const listItems = (node, label) => findSection(node, label)?.children[0]?.children ?? [];

	const listOutputs = (node) => {
		if (known.has(node.id)) {
			return known.get(node.id);
		}

		known.set(node.id, []);

		if (node.label === 'QUERY') {
			const names = (findSection(node, 'PROJECTION COLUMNS')?.children ?? []).map(({ label }) => label);

			known.set(
				node.id,
				listItems(node, 'PROJECTION').map((item, index) => ({ name: names[index] ?? '', sources: collect(item) })),
			);
		} else {
			const queries = listItems(node, 'QUERIES').map((item) => listOutputs(byId.get(item.id) ?? item));
			const used = node.text.includes('union_mode: UNION') ? queries : queries.slice(0, 1);

			known.set(
				node.id,
				(queries[0] ?? []).map(({ name }, index) => ({
					name,
					sources: used.reduce((all, columns) => addSources(all, columns[index]?.sources ?? new Map()), new Map()),
				})),
			);
		}

		return known.get(node.id);
	};

	const collectColumn = (node, found) => {
		const [, name = '', sourceId] =
			/column_name: (.*?), result_type: .*?(?:, source_id: (\d+))?$/.exec(node.text) ?? [];
		const source = byId.get(Number(sourceId));

		switch (source?.label) {
			case 'TABLE': {
				const [, table] = /table_name: ([^,]*)/.exec(source.text) ?? [];

				if (!table.startsWith('_temporary_and_external_tables')) {
					tables.add(table);
					found.set(JSON.stringify([table, name]), 'copy');
				}

				break;
			}
			case 'QUERY':
			case 'UNION':
				addSources(found, listOutputs(source).find((item) => item.name.startsWith(`${name} `))?.sources ?? new Map());
				break;
			case 'ARRAY_JOIN': {
				const own = listItems(source, 'JOIN EXPRESSIONS').find(
					({ label, text: item }) => label === 'COLUMN' && item.includes(`column_name: ${name},`),
				);

				if (own && !openJoins.has(own)) {
					openJoins.add(own);
					own.children.forEach((child) => addSources(found, collect(child)));
					openJoins.delete(own);
				}

				break;
			}
			case 'JOIN': {
				const joined = node.children.reduce((all, child) => addSources(all, collect(child)), new Map());

				addSources(found, joined, joined.size > 1 ? 'derive' : 'copy');
				break;
			}
			case 'LAMBDA':
			case 'TABLE_FUNCTION':
				break;
			default:
				node.children.forEach((child) => addSources(found, collect(child)));
		}

		return found;
	};

	const collect = (node) => {
		const found = new Map();

		if (node.label === 'COLUMN') {
			return collectColumn(node, found);
		}

		if ((node.label === 'QUERY' || node.label === 'UNION') && node.id !== null) {
			listOutputs(byId.get(node.id)).forEach(({ sources }) => addSources(found, sources, 'derive'));

			return found;
		}

		const isAggregate = node.label === 'FUNCTION' && /function_type: (?:aggregate|window)/.test(node.text);
		const isDerived = node.label === 'FUNCTION' || node.label === 'CONSTANT';

		node.children.forEach((child) => {
			addSources(found, collect(child), isAggregate ? 'aggregate' : isDerived ? 'derive' : 'copy');
		});

		return found;
	};

	const columns = first ? listOutputs(first) : [];
	const influences = new Set();
	const addInfluences = (sources, kind) =>
		sources.forEach((_, key) => influences.add(JSON.stringify([...JSON.parse(key), kind])));

	byId.forEach((node) => {
		node.children.forEach((section) => {
			const kind = influenceSections[section.label];

			if (kind && ['QUERY', 'JOIN'].includes(node.label)) {
				section.children.forEach((child) => addInfluences(collect(child), kind));
			}

			if (node.label === 'ARRAY_JOIN' && section.label === 'JOIN EXPRESSIONS') {
				section.children.forEach((child) => addInfluences(collect(child), 'multiply'));
			}
		});

		if (node.label === 'FUNCTION' && node.text.startsWith('function_name: arrayJoin,')) {
			addInfluences(collect(node), 'multiply');
		}

		if (node.label === 'UNION' && !node.text.includes('union_mode: UNION')) {
			listItems(node, 'QUERIES')
				.slice(1)
				.forEach(({ id }) => listOutputs(byId.get(id)).forEach(({ sources }) => addInfluences(sources, 'filter')));
		}
	});

	return { columns, influences, tables };
};

const createStatistics = () => ({
	queries: 0,
	equal: 0,
	flagged: 0,
	silent: 0,
	withGaps: 0,
	columns: 0,
	equalSources: 0,
	equalTransforms: 0,
	equalNames: 0,
	equalInfluences: 0,
	crashed: 0,
	notParsed: 0,
	refusedByServer: 0,
});
const counts = createStatistics();
const problems = [];

const describeOurs = ({ columns, influences }, tables) => {
	const isComparable = ({ table }) => tables.has(table) && !table.endsWith('()');

	return {
		columns: columns.map(({ name, isNameExact, sources }) => ({
			name,
			isNameExact,
			sources: sources
				.filter(isComparable)
				.map(({ table, column, transform }) => [JSON.stringify([table, column]), transform]),
		})),
		influences: influences.filter(isComparable).map(({ table, column, kind }) => JSON.stringify([table, column, kind])),
	};
};

const describeTheirs = ({ columns, influences }, catalog) => {
	const findOwner = (table, column) => {
		const names = catalog(table)?.map(({ name }) => name) ?? [];
		const parts = column.replaceAll('`', '').split('.');

		return parts.map((_, index) => parts.slice(0, parts.length - index).join('.')).find((name) => names.includes(name));
	};

	return {
		columns: columns.map(({ name, sources }) => {
			const owners = new Map();

			sources.forEach((transform, key) => {
				const [table, column] = JSON.parse(key);
				const owner = findOwner(table, column) ?? column;
				const isPart = owner !== column.replaceAll('`', '');

				addSources(owners, new Map([[JSON.stringify([table, owner]), transform]]), isPart ? 'derive' : 'copy');
			});

			return { name, sources: [...owners] };
		}),
		influences: [
			...new Set(
				[...influences].map((key) => {
					const [table, column, kind] = JSON.parse(key);

					return JSON.stringify([table, findOwner(table, column) ?? column, kind]);
				}),
			),
		],
	};
};

const isSame = (first, second) => JSON.stringify(first.toSorted()) === JSON.stringify(second.toSorted());

const compare = async (label, sql, databases, catalog, parameters) => {
	const tree = await run(`EXPLAIN QUERY TREE passes = 1 ${sql} FORMAT TSVRaw`, {
		...parameters,
		enable_analyzer: '1',
	}).catch(() => null);
	const expected = tree && describeServerTree(tree);

	if (!expected || expected.columns.length === 0 || /\bAS\s+MATERIALIZED\s*\(/i.test(sql)) {
		counts.refusedByServer++;
		return;
	}

	const parsed = parseSelectQuery(sql);

	if (!parsed || parsed.unreadable.length > 0) {
		counts.notParsed++;
		return;
	}

	let found;

	try {
		found = resolveQueryColumns(sql, parsed.value, catalog, databases);
	} catch (error) {
		counts.crashed++;
		problems.push({ kind: 'crash', label, sql, error: String(error.stack).slice(0, 400) });
		return;
	}

	const ours = describeOurs(found, expected.tables);
	const theirs = describeTheirs(expected, catalog);
	const listNames = (sources) => sources.map(([name]) => name);
	const checks = theirs.columns.map(({ name, sources }, index) => {
		const own = ours.columns[index];
		const hasSources = own !== undefined && isSame(listNames(sources), listNames(own.sources));

		return {
			hasSources,
			hasTransforms: hasSources && isSame(sources, own.sources),
			hasName:
				own !== undefined &&
				(!own.isNameExact || name.replaceAll('`', '').startsWith(`${own.name.replaceAll('`', '')} `)),
			name,
			theirs: sources,
			ours: own?.sources,
			ourName: own?.name,
		};
	});
	const hasInfluences = isSame(theirs.influences, ours.influences);
	const wrong = checks.filter(({ hasTransforms, hasName }) => !hasTransforms || !hasName);
	const isEqual = wrong.length === 0 && hasInfluences && ours.columns.length === theirs.columns.length;

	counts.queries++;
	counts.columns += checks.length;
	counts.equalSources += checks.filter(({ hasSources }) => hasSources).length;
	counts.equalTransforms += checks.filter(({ hasTransforms }) => hasTransforms).length;
	counts.equalNames += checks.filter(({ hasName }) => hasName).length;
	counts.equalInfluences += hasInfluences ? 1 : 0;
	counts.withGaps += found.gaps.length > 0 ? 1 : 0;

	if (isEqual) {
		counts.equal++;
		return;
	}

	const kind = found.gaps.length > 0 ? 'flagged' : 'silent';

	counts[kind]++;
	problems.push({
		kind,
		label,
		sql,
		columns: [theirs.columns.length, ours.columns.length],
		wrong: wrong[0],
		influences: hasInfluences ? undefined : { theirs: theirs.influences, ours: ours.influences },
		gaps: found.gaps,
	});
};

const splitStatements = (sql) => {
	const statements = [];
	let first = null;
	let last = null;

	tokenize(sql).forEach((token) => {
		const isEnd = token.kind === 'end' || (token.kind === 'symbol' && token.text === ';');

		if (isEnd && first) {
			statements.push({ keyword: first.keyword, text: sql.slice(first.start, last.end) });
		}

		first = isEnd ? null : (first ?? token);
		last = token;
	});

	return statements;
};

const checkFile = async (file, number, sql, systemCatalog) => {
	const database = `lineage_${mode}_${seed}_${number}`;
	const parameters = { database, session_id: database, max_execution_time: '3', data_type_default_nullable: '0' };
	const statements = splitStatements(
		sql
			.replaceAll('{CLICKHOUSE_DATABASE:Identifier}', database)
			.replaceAll('{CLICKHOUSE_DATABASE:String}', `'${database}'`),
	);
	const isOver = () => Date.now() > deadline;

	await run(`CREATE DATABASE IF NOT EXISTS ${database}`);

	try {
		for (const { keyword, text } of statements) {
			const isCreate = /^create\s+(or\s+replace\s+)?(materialized\s+)?(table|view|dictionary)/i.test(text);

			if (!isOver() && (keyword === 'SET' || isCreate)) {
				await run(text, parameters).catch(() => null);
			}
		}

		const ownCatalog = await readCatalog(`database = '${database}'`);
		const catalog = (table) => ownCatalog.get(table) ?? systemCatalog.get(table) ?? null;
		const views =
			mode === 'views'
				? await readRows(
						`SELECT name, create_table_query AS sql, as_select AS query FROM system.tables WHERE database = '${database}' AND engine IN ('View', 'MaterializedView')`,
					)
				: [];

		for (const view of views) {
			if (!isOver() && parseCreate(view.sql)) {
				const databases = { table: null, dictionary: database, joinTable: [database] };

				await compare(`${file} ${view.name}`, view.query, databases, catalog, parameters);
			}
		}

		for (const { keyword, text } of mode === 'selects' ? statements : []) {
			if (!isOver() && ['SELECT', 'WITH'].includes(keyword) && !/\b(format|into\s+outfile)\b/i.test(text)) {
				const databases = { table: database, dictionary: database, joinTable: [database] };

				await compare(file, text, databases, catalog, parameters);
			}
		}
	} finally {
		await run(`DROP DATABASE IF EXISTS ${database} SYNC`, {}, 20_000).catch(() => null);
	}
};

const hash = (text) =>
	[...`${seed}${text}`].reduce((value, char) => Math.imul(value ^ char.charCodeAt(0), 16777619) >>> 0, 2166136261);
const directory = path.join(checkout, 'tests/queries/0_stateless');
const files = readdirSync(directory)
	.filter((name) => name.endsWith('.sql'))
	.sort((a, b) => hash(a) - hash(b));
const systemCatalog = await readCatalog("database IN ('system', 'information_schema', 'INFORMATION_SCHEMA')");
let next = 0;

await Promise.all(
	Array.from({ length: parallelFiles }, async () => {
		while (Date.now() < deadline && next < files.length) {
			const number = next++;
			const sql = readFileSync(path.join(directory, files[number]), 'utf8');

			if (sql.length <= maxFileSize && neededStatement.test(sql)) {
				await checkFile(files[number], number, sql, systemCatalog).catch(() => null);
			}
		}
	}),
);

console.log(`${next} of ${files.length} files`);
console.table([counts]);
problems
	.filter(({ kind }) => kind !== 'flagged')
	.slice(0, shownProblems)
	.forEach(({ label, sql, wrong, error }) =>
		console.log(`\n  ${label}\n    ${sql.slice(0, 300)}\n    ${error ?? JSON.stringify(wrong) ?? 'influences'}`),
	);

if (output) {
	writeFileSync(output, JSON.stringify(problems, null, 1));
}
