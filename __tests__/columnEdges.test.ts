import { SchemaModel } from '@/app/schema/SchemaModel';
import { type ColumnEdge, resolveColumnLineage, type ColumnLineage, type TableGap } from '@/app/schema/columnEdges';
import type { ChColumn } from '@/app/db/columns';
import type { ChTable } from '@/app/db/tables';

type TestObject = {
	table: ChTable;
	columns: ChColumn[];
};

const columnRegex = /^(.*?)(?: (DEFAULT|MATERIALIZED|ALIAS) (.*))?$/;

function define(engine: string, name: string, columns: string, createCommand: string): TestObject {
	return {
		table: {
			database: 'shop',
			name,
			uuid: `uuid-of-${name}`,
			engine,
			engineFull: '',
			createCommand,
			asSelect: null,
			hasOwnData: true,
			hasStats: true,
			partitionKey: '',
			sortingKey: '',
			primaryKey: '',
			samplingKey: '',
		},
		columns: columns.split('; ').map((text, index) => {
			const [, column, defaultKind = '', defaultExpression = '']: string[] = columnRegex.exec(text)!;

			return {
				database: 'shop',
				table: name,
				name: column,
				type: 'String',
				position: index + 1,
				defaultKind,
				defaultExpression,
			};
		}),
	};
}

const defineTable = (name: string, columns: string, engine = 'MergeTree ORDER BY tuple()'): TestObject =>
	define(engine.split(/[ (]/)[0], name, columns, `CREATE TABLE shop.\`${name}\` (\`id\` String) ENGINE = ${engine}`);

const defineView = (name: string, columns: string, query: string): TestObject =>
	define('View', name, columns, `CREATE VIEW shop.${name} AS ${query}`);

const defineMaterializedView = (name: string, columns: string, target: string, query: string): TestObject =>
	define('MaterializedView', name, columns, `CREATE MATERIALIZED VIEW shop.${name} ${target} AS ${query}`);

const defineDictionary = (name: string, columns: string, source: string): TestObject =>
	define(
		'Dictionary',
		name,
		columns,
		`CREATE DICTIONARY shop.${name} (${columns.replaceAll('; ', ' String, ')} String) PRIMARY KEY id SOURCE(CLICKHOUSE(${source})) LAYOUT(FLAT()) LIFETIME(0)`,
	);

const defineComputedDictionary = (attributes: Record<string, string>, source: string): TestObject =>
	define(
		'Dictionary',
		'd',
		Object.keys(attributes).join('; '),
		`CREATE DICTIONARY shop.d (${Object.entries(attributes)
			.map(([name, expression]) => `${name} String ${expression && `EXPRESSION ${expression}`}`)
			.join(', ')}) PRIMARY KEY id SOURCE(CLICKHOUSE(${source})) LAYOUT(FLAT()) LIFETIME(0)`,
	);

const listPassed = (test: TableGap['mayRead'], objects: readonly TestObject[]): string[] =>
	objects.flatMap(({ table: { name }, columns }) =>
		columns
			.filter((column) => test?.({ table: `shop.${name}`, column: column.name }))
			.map((column) => `${name}.${column.name}`),
	);

const resolveUpTo = (maxSteps: number, ...objects: TestObject[]): ColumnLineage =>
	resolveColumnLineage(
		new SchemaModel(
			objects.map(({ table }) => table),
			objects.flatMap(({ columns }) => columns),
		),
		maxSteps,
	);

const resolve = (...objects: TestObject[]): ColumnLineage => resolveUpTo(Infinity, ...objects);

const shorten = (table: string): string => table.replace(/^shop\./, '');

const describeEdges = ({ edges }: ColumnLineage): string[] =>
	edges.map(
		({ source, target, transform, via }) =>
			`${shorten(source.table)}.${source.column} > ${shorten(target.table)}.${target.column} ${transform} ${via}`,
	);

const describeGaps = ({ gaps }: ColumnLineage): string[] =>
	gaps.map(({ table, kind, name }) => `${shorten(table)}: ${kind} ${name}`);

const orders: TestObject = defineTable('orders', 'id; amount; status');

describe('views', () => {
	test('an expression comes with what its names stand for', () => {
		const { edges }: ColumnLineage = resolve(
			orders,
			defineView('statuses', 'letter', 'SELECT lower(part) AS letter FROM shop.orders ARRAY JOIN [status] AS part'),
		);

		const explanations = [{ name: 'part', text: 'ARRAY JOIN [status]' }];

		expect(edges).toHaveLength(1);
		expect(edges[0]).toMatchObject({
			expressions: [{ text: 'lower(part)', nameUses: [{ start: 6, end: 10, explanations }] }],
			explanations,
		});
	});

	test('a UNION has the expressions of all its SELECTs, but the same one only once', () => {
		const { edges }: ColumnLineage = resolve(
			orders,
			defineView(
				'numbers',
				'value',
				'WITH amount * 2 AS a SELECT a + 1 AS value FROM shop.orders UNION ALL WITH amount * 2 AS a SELECT a + 1 FROM shop.orders UNION ALL SELECT id FROM shop.orders',
			),
		);
		const explanations = [{ name: 'a', text: 'amount * 2' }];
		const expressions = [
			{ text: 'a + 1', nameUses: [{ start: 0, end: 1, explanations }] },
			{ text: 'id', nameUses: [] },
		];

		expect(edges.map(({ source, transform }) => `${source.column} ${transform}`)).toEqual(['amount derive', 'id copy']);
		expect(edges.map((edge) => edge.expressions)).toEqual([expressions, expressions]);
		expect(edges.map((edge) => edge.explanations)).toEqual([explanations, explanations]);
	});

	test.each([
		['loop(shop.orders)', []],
		["loop('shop', 'orders')", []],
		['loop(orders)', []],
		['loop(loop(shop.orders))', []],
		['loop(view(SELECT amount FROM shop.orders))', []],
		["viewIfPermitted(SELECT amount FROM shop.orders ELSE null('amount String'))", []],
		['viewIfPermitted(SELECT 1 AS amount ELSE loop(shop.orders))', []],
		["viewIfPermitted(SELECT amount FROM shop.orders ELSE merge('shop', '^old'))", ['v: external-source merge()']],
	])('a function that returns the columns of its source: %s', (call, gaps) => {
		const lineage: ColumnLineage = resolve(orders, defineView('v', 'amount', `SELECT amount FROM ${call}`));

		expect(describeEdges(lineage)).toEqual(['orders.amount > v.amount copy query']);
		expect(describeGaps(lineage)).toEqual(gaps);
	});

	test('the columns of a view come from its query', () => {
		const lineage: ColumnLineage = resolve(
			orders,
			defineView(
				'totals',
				'status; total',
				"SELECT status, sum(amount) AS total FROM shop.orders WHERE id != '' GROUP BY status",
			),
		);

		expect(describeEdges(lineage)).toEqual([
			'orders.status > totals.status copy query',
			'orders.amount > totals.total aggregate query',
		]);
		expect(lineage.edges.flatMap(({ expressions }) => expressions.map(({ text }) => text))).toEqual([
			'status',
			'sum(amount)',
		]);
		expect(lineage.edges.flatMap(({ explanations }) => explanations)).toEqual([]);
		expect(lineage.influences).toEqual([
			{
				source: { table: 'shop.orders', column: 'id' },
				target: 'shop.totals',
				kind: 'filter',
				conditions: [{ clause: 'WHERE', expression: "id != ''", explanations: [], nameUses: [] }],
			},
			{
				source: { table: 'shop.orders', column: 'status' },
				target: 'shop.totals',
				kind: 'group',
				conditions: [{ clause: 'GROUP BY', expression: 'status', explanations: [], nameUses: [] }],
			},
		]);
		expect(lineage.gaps).toEqual([]);
	});

	test('a materialized view writes to its target by name, but not to computed columns', () => {
		const lineage: ColumnLineage = resolve(
			orders,
			defineTable('daily', 'amount; id; day MATERIALIZED lower(id); extra'),
			defineMaterializedView(
				'daily_mv',
				'id; amount; day',
				'TO shop.daily',
				'SELECT id, amount, status AS day FROM shop.orders',
			),
		);

		expect(describeEdges(lineage)).toEqual([
			'daily.id > daily.day derive computed',
			'orders.id > daily_mv.id copy query',
			'orders.amount > daily_mv.amount copy query',
			'orders.status > daily_mv.day copy query',
			'daily_mv.amount > daily.amount copy write',
			'daily_mv.id > daily.id copy write',
		]);
	});

	test('a materialized view without a target writes to its inner table', () => {
		const lineage: ColumnLineage = resolve(
			orders,
			defineTable('.inner_id.uuid-of-ids', 'id'),
			defineMaterializedView('ids', 'id', 'ENGINE = MergeTree ORDER BY id', 'SELECT id FROM shop.orders'),
		);

		expect(describeEdges(lineage)).toEqual([
			'orders.id > ids.id copy query',
			'ids.id > .inner_id.uuid-of-ids.id copy write',
		]);
	});

	test('columns with a name made by ClickHouse are matched by position, others are not', () => {
		const lineage: ColumnLineage = resolve(
			orders,
			defineView('v', 'plus(amount, 1); other', 'SELECT amount + 1, id FROM shop.orders'),
		);

		expect(describeEdges(lineage)).toEqual(['orders.amount > v.plus(amount, 1) derive query']);
		expect(describeGaps(lineage)).toEqual(['v: unmatched-column other']);
	});
});

describe('tables', () => {
	test('columns made from other columns of the table', () => {
		expect(describeEdges(resolve(defineTable('t', 'a; b DEFAULT upper(a); c ALIAS b; d MATERIALIZED now()')))).toEqual([
			't.a > t.b derive default',
			't.b > t.c copy computed',
		]);
	});

	test('a column that only chooses the value is marked', () => {
		const { edges }: ColumnLineage = resolve(
			orders,
			defineView('v', 'x', "SELECT if(status = 'paid', amount, 0) AS x FROM shop.orders"),
		);

		expect(edges.map(({ source, onlyChooses }) => [source.column, onlyChooses])).toEqual([
			['amount', undefined],
			['status', true],
		]);
	});

	test('a dictionary in a default', () => {
		expect(
			describeEdges(
				resolve(
					defineTable('t', "id; title DEFAULT dictGet('countries', 'title', id)"),
					defineDictionary('countries', 'id; title', "TABLE 'lost'"),
				),
			),
		).toEqual([
			'countries.title > t.title derive default',
			'countries.id > t.title derive default',
			't.id > t.title derive default',
		]);
	});

	test('a Buffer writes to its table', () => {
		const buffer: TestObject = defineTable(
			'orders_buffer',
			'id; amount; other',
			"Buffer('shop', 'orders', 1, 1, 1, 1, 1, 1, 1)",
		);

		expect(describeEdges(resolve(orders, buffer))).toEqual([
			'orders_buffer.id > orders.id copy write',
			'orders_buffer.amount > orders.amount copy write',
		]);
	});

	test('who reads a materialized view with TO gets the columns of its target, with the same expression', () => {
		const lineage: ColumnLineage = resolve(
			defineTable('raw', 'id'),
			defineTable('stored', "id; day MATERIALIZED 'x'; label ALIAS 'y'"),
			defineMaterializedView('stored_mv', 'id; day; label', 'TO shop.stored', 'SELECT id FROM shop.raw'),
			defineView(
				'report',
				'n; day; label',
				'SELECT sum(id) AS n, day, label FROM shop.stored_mv WHERE id > 1 GROUP BY day, label',
			),
		);
		const read: ColumnEdge[] = lineage.edges.filter(({ through }) => through);

		expect(describeEdges(lineage).filter((edge) => edge.startsWith('stored_mv.') && edge.includes('report'))).toEqual([
			'stored_mv.label > report.label copy query',
		]);
		expect(describeEdges({ ...lineage, edges: read })).toEqual([
			'stored.id > report.n aggregate query',
			'stored.day > report.day copy query',
		]);
		expect(read.map(({ through }) => through)).toEqual(['shop.stored_mv', 'shop.stored_mv']);
		expect(read[0].expressions).toMatchObject([{ text: 'sum(id)' }]);
		expect(
			lineage.influences
				.filter(({ source }) => source.table === 'shop.stored')
				.map(({ source, kind }) => [source.column, kind]),
		).toEqual([
			['id', 'filter'],
			['day', 'group'],
		]);
	});

	test.each([
		['a Buffer', "Buffer('shop', 'stored', 1, 10, 60, 100, 10000, 100000, 10000000)", undefined],
		['a Distributed table', "Distributed('main', 'shop', 'stored')", 'shop.pass'],
	])('who reads %s gets its columns and those of the table behind it', (_, engine, distributed) => {
		const { edges, influences }: ColumnLineage = resolve(
			defineTable('raw', 'id'),
			defineTable('stored', 'id'),
			defineTable('pass', 'id', engine),
			defineMaterializedView('writer', 'id', 'TO shop.pass', 'SELECT id FROM shop.raw'),
			defineView('report', 'id', 'SELECT id FROM shop.pass WHERE id > 1'),
		);

		expect(
			edges
				.filter(({ target }) => target.table === 'shop.report')
				.map((edge) => [edge.source.table, edge.through, edge.distributed]),
		).toEqual([
			['shop.pass', undefined, undefined],
			['shop.stored', 'shop.pass', distributed],
		]);
		expect(
			influences.map((influence) => [
				influence.source.table,
				influence.through,
				influence.distributed,
				influence.repeats,
			]),
		).toEqual([
			['shop.pass', undefined, undefined, undefined],
			['shop.stored', 'shop.pass', distributed, 'shop.pass'],
		]);
	});

	test('a chain of materialized views is read from the last table', () => {
		const { edges }: ColumnLineage = resolve(
			defineTable('raw', 'id'),
			defineTable('stored', 'id'),
			defineMaterializedView('second', 'id', 'TO shop.stored', 'SELECT id FROM shop.raw'),
			defineMaterializedView('first', 'id', 'TO shop.second', 'SELECT id FROM shop.raw'),
			defineView('report', 'id', 'SELECT id FROM shop.first'),
		);

		expect(
			edges.filter(({ target }) => target.table === 'shop.report').map((edge) => [edge.source.table, edge.through]),
		).toEqual([['shop.stored', 'shop.first']]);
	});

	test('a Distributed table reads from its local table, or writes to it if something writes there', () => {
		const distributed: TestObject = defineTable('all_ids', 'id', "Distributed('main', 'shop', 'orders')");
		const view: TestObject = defineMaterializedView('ids_mv', 'id', 'TO shop.all_ids', 'SELECT id FROM shop.source');

		expect(describeEdges(resolve(orders, distributed))).toEqual(['orders.id > all_ids.id copy distributed']);
		expect(describeEdges(resolve(orders, distributed, view, defineTable('source', 'id')))).toEqual([
			'source.id > ids_mv.id copy query',
			'ids_mv.id > all_ids.id copy write',
			'all_ids.id > orders.id copy distributed',
		]);
	});

	test('a Distributed table and its local table are told apart, whichever is the source', () => {
		const objects: TestObject[] = [
			defineTable('stored', 'id'),
			defineTable('all_ids', 'id', "Distributed('main', 'shop', 'stored')"),
		];
		const view: TestObject = defineMaterializedView('ids_mv', 'id', 'TO shop.all_ids', 'SELECT id FROM shop.source');
		const localTablesOf = (edges: ColumnEdge[]): (string | undefined)[] =>
			edges.filter(({ via }) => via === 'distributed').map(({ localTable }) => localTable);
		const written: ColumnLineage = resolve(...objects, view, defineTable('source', 'id'));

		expect(localTablesOf(resolve(...objects).edges)).toEqual(['shop.stored']);
		expect(localTablesOf(written.edges)).toEqual(['shop.stored']);
		expect(localTablesOf(written.distributedReads.edges)).toEqual(['shop.stored']);
	});
});

test('a Distributed table reads an ALIAS of its local table, but does not write it', () => {
	const local: TestObject = defineTable('local', 'id; day ALIAS now()');
	const all: TestObject = defineTable('all', 'id; day', "Distributed('cluster', 'shop', 'local')");
	const input: TestObject = defineTable(
		'input',
		'id',
		"Buffer('shop', 'all', 1, 10, 60, 100, 10000, 100000, 10000000)",
	);
	const report: TestObject = defineView('report', 'day', 'SELECT day FROM shop.all');

	expect(describeEdges(resolve(local, all))).toEqual([
		'local.id > all.id copy distributed',
		'local.day > all.day copy distributed',
	]);
	expect(describeEdges(resolve(local, all, input, report))).toEqual([
		'all.day > report.day copy query',
		'local.day > report.day copy query',
		'input.id > all.id copy write',
		'all.id > local.id copy distributed',
	]);
});

describe('dictionaries', () => {
	test('TABLE is matched by name', () => {
		const lineage: ColumnLineage = resolve(orders, defineDictionary('d', 'id; status; other', "TABLE 'orders'"));

		expect(describeEdges(lineage)).toEqual(['orders.id > d.id copy write', 'orders.status > d.status copy write']);
		expect(describeGaps(lineage)).toEqual(['d: unresolved-name other']);
	});

	test('EXPRESSION computes an attribute, also in quotes, from an attribute, or in place of a column with its name', () => {
		const lineage: ColumnLineage = resolve(
			orders,
			defineTable('vip', 'id; name'),
			defineComputedDictionary(
				{
					id: '',
					status: 'amount + 1',
					more: "'status * 2'",
					name: "'(SELECT max(name) FROM shop.vip)'",
				},
				"TABLE 'orders' WHERE 'status = 11'",
			),
		);

		expect(describeEdges(lineage)).toEqual([
			'orders.id > d.id copy write',
			'orders.amount > d.status derive query',
			'orders.amount > d.more derive query',
			'vip.name > d.name aggregate query',
		]);
		expect(lineage.edges.flatMap(({ expressions }) => expressions.map(({ text }) => text))).toEqual([
			'amount + 1',
			'status * 2',
			'((SELECT max(name) FROM shop.vip))',
		]);
		expect(lineage.influences).toMatchObject([
			{
				source: { table: 'shop.orders', column: 'amount' },
				kind: 'filter',
				conditions: [{ expression: 'status = 11' }],
			},
		]);
		expect(describeGaps(lineage)).toEqual([]);
	});

	test('EXPRESSION is ignored if there is a QUERY', () => {
		const lineage: ColumnLineage = resolve(
			orders,
			defineComputedDictionary({ id: '', status: 'amount' }, "QUERY 'SELECT id, status FROM shop.orders'"),
		);

		expect(describeEdges(lineage)).toEqual(['orders.id > d.id copy query', 'orders.status > d.status copy query']);
	});

	it.each([
		['by name', 'SELECT status, id FROM shop.orders', ['orders.id > d.id', 'orders.status > d.status']],
		['by position', 'SELECT id, amount FROM shop.orders', ['orders.id > d.id', 'orders.amount > d.status']],
	])('QUERY is matched %s', (_, query, expected) => {
		expect(describeEdges(resolve(orders, defineDictionary('d', 'id; status', `QUERY '${query}'`)))).toEqual(
			expected.map((edge) => `${edge} copy query`),
		);
	});

	test.each([
		['EXTRACT(day FROM created)', 'visits.created'],
		['dateDiff(day, created, now())', 'visits.created'],
		['position(created IN users)', 'visits.created'],
	])('a unit or a word after IN is not a source in %s', (expression, source) => {
		const lineage: ColumnLineage = resolve(
			defineTable('visits', 'day; created; users'),
			defineTable('users', 'id'),
			defineDictionary('d', 'v', `QUERY 'SELECT ${expression} AS v FROM shop.visits'`),
		);

		expect(describeEdges(lineage)).toContain(`${source} > d.v derive query`);
		expect(describeEdges(lineage)).not.toContain('visits.day > d.v derive query');
		expect(describeGaps(lineage)).toEqual([]);
	});

	test('the WHERE of a dictionary with a TABLE filters its rows', () => {
		const table: TestObject = defineTable('visits', 'id; status; site; hidden');
		const sites: TestObject = defineTable('sites', 'id; name');
		const where = "id > 1 AND visits.status = ''new'' AND site IN (SELECT id FROM shop.sites) AND lost = 1";
		const lineage: ColumnLineage = resolve(
			table,
			sites,
			defineDictionary('d', 'id; status', `TABLE 'visits' WHERE '${where}'`),
		);

		expect(describeEdges(lineage)).toEqual(['visits.id > d.id copy write', 'visits.status > d.status copy write']);
		expect(
			lineage.influences.map(({ source, target, kind, conditions }) =>
				[kind, source.table, source.column, target, ...conditions.map(({ expression }) => expression)].join(' '),
			),
		).toEqual([
			'filter shop.visits id shop.d id > 1',
			"filter shop.visits status shop.d visits.status = 'new'",
			'filter shop.visits site shop.d site IN (SELECT id FROM shop.sites)',
			'filter shop.sites id shop.d site IN (SELECT id FROM shop.sites)',
		]);
		expect(describeGaps(lineage)).toEqual(['d: unresolved-name lost']);
	});

	test('the WHERE of a dictionary is not followed if its table is not loaded', () => {
		const lineage: ColumnLineage = resolve(defineDictionary('d', 'id', "TABLE 'lost' WHERE 'id > 1'"));

		expect(lineage.influences).toEqual([]);
		expect(describeGaps(lineage)).toEqual(['d: missing-table shop.lost']);
	});

	test.each([
		["TABLE 'orders' WHERE 'status > 1'", 'shop.orders', ['orders.id', 'orders.status']],
		["QUERY 'SELECT id FROM shop.orders'", '', ['orders.id']],
		["QUERY 'SELECT id FROM merge(\\'shop\\', \\'^ord\\')'", '', ['orders.id']],
		["TABLE 'other'", 'shop.other', []],
	])('a dictionary from another server only may read a table with this name: %s', (source, name, columns) => {
		const objects: TestObject[] = [orders, defineDictionary('d', 'id', `HOST 'other.example.com' ${source}`)];
		const { gaps, edges, influences }: ColumnLineage = resolve(...objects);

		expect({ edges, influences }).toEqual({ edges: [], influences: [] });
		expect(gaps).toMatchObject([{ table: 'shop.d', kind: 'other-server', name }]);
		expect(listPassed(gaps[0].mayRead, objects)).toEqual(columns);
	});

	test('a pattern without a database in the QUERY of a dictionary is about the default database', () => {
		const objects: TestObject[] = [orders, defineDictionary('d', 'id', "QUERY 'SELECT id FROM merge(\\'^ord\\')'")];

		expect(listPassed(resolve(...objects).gaps[0].mayRead, objects)).toEqual([]);
	});
});

describe('the key that a lookup reads without naming it', () => {
	const objects: TestObject[] = [
		defineTable('orders', 'customer; day'),
		define(
			'Dictionary',
			'regions',
			'id; parent; title',
			"CREATE DICTIONARY shop.regions (`id` UInt64, `parent` UInt64 DEFAULT 0 HIERARCHICAL, title String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(FLAT()) LIFETIME(0)",
		),
		define(
			'Dictionary',
			'prices',
			'shop; sku; since; until; price',
			"CREATE DICTIONARY shop.prices (shop String, sku String, since Date, until Date, price String) PRIMARY KEY shop, sku SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(COMPLEX_KEY_RANGE_HASHED()) RANGE(MIN since MAX until) LIFETIME(0)",
		),
		defineTable('stock', 'sku; shop; left', 'Join(ANY, LEFT, sku, `shop`)'),
	];
	const listSources = (item: string): string[] =>
		resolve(...objects, defineView('v', 'x', `SELECT ${item} AS x FROM shop.orders`))
			.edges.filter(({ source, target }) => target.table === 'shop.v' && source.table !== 'shop.orders')
			.map(({ source, onlyChooses }) => `${shorten(source.table)}.${source.column}${onlyChooses ? ' chooses' : ''}`);

	const listViewGaps = (item: string): TableGap[] =>
		resolve(...objects, defineView('v', 'x', `SELECT ${item} AS x FROM shop.orders`)).gaps.filter(
			({ table }) => table === 'shop.v',
		);

	test.each([
		["dictGet('shop.regions', 'title', customer)", ['regions.title', 'regions.id chooses']],
		["dictGetOrDefault('shop.regions', 'title', customer, '')", ['regions.title', 'regions.id chooses']],
		["dictGet('shop.regions', 'id', customer)", ['regions.id']],
		[
			"dictGet('shop.prices', 'price', (customer, customer), day)",
			['prices.price', 'prices.shop chooses', 'prices.sku chooses', 'prices.since chooses', 'prices.until chooses'],
		],
		["joinGet('shop.stock', 'left', customer, customer)", ['stock.left', 'stock.sku chooses', 'stock.shop chooses']],
		["dictGetKeys('shop.regions', 'title', customer)", ['regions.title chooses', 'regions.id']],
		["dictHas('shop.regions', customer)", ['regions.id']],
		[
			"dictHas('shop.prices', (customer, customer), day)",
			['prices.shop', 'prices.sku', 'prices.since', 'prices.until'],
		],
		["dictGetHierarchy('shop.regions', customer)", ['regions.id', 'regions.parent']],
		["dictIsIn('shop.regions', customer, 1)", ['regions.id', 'regions.parent']],
		["dictGetChildren('shop.regions', customer)", ['regions.id', 'regions.parent chooses']],
		["dictGetDescendants('shop.regions', customer, 1)", ['regions.id', 'regions.parent chooses']],
	])('%s', (item, expected) => {
		expect(listSources(item)).toEqual(expected);
	});

	test('filters the rows in WHERE', () => {
		const query = "SELECT customer AS x FROM shop.orders WHERE dictHas('shop.regions', customer)";

		expect(
			resolve(...objects, defineView('v', 'x', query)).influences.map(
				({ source, kind }) => `${kind} ${shorten(source.table)}.${source.column}`,
			),
		).toEqual(['filter orders.customer', 'filter regions.id']);
	});

	test.each([
		["naiveBayesClassifier('shop.regions', customer)", [], ['id', 'parent', 'title']],
		["predictXGBoost('shop.regions', customer, day)", [], ['id', 'parent', 'title']],
		["assignCentroid(customer, 'shop.regions')", [], ['id', 'parent', 'title']],
		["dictGet('shop.regions', concat('ti', 'tle'), customer)", ['regions.id chooses'], ['parent', 'title']],
	])('a function that reads a dictionary in an unknown way has a gap: %s', (item, sources, columns) => {
		expect(listSources(item)).toEqual(sources);
		expect(listViewGaps(item)).toEqual([
			{
				table: 'shop.v',
				kind: 'unsupported',
				name: item,
				columns: columns.map((column) => ({ table: 'shop.regions', column })),
			},
		]);
	});

	test.each(['assignCentroid(customer, [[1, 2], [3, 4]])', "hasColumnInTable('shop', 'regions', 'title')"])(
		'a function without a dictionary has no gap: %s',
		(item) => {
			expect(listViewGaps(item)).toEqual([]);
		},
	);

	test('a computed name of such a function may be any dictionary', () => {
		const [{ kind, mayRead }]: TableGap[] = listViewGaps("naiveBayesClassifier(concat('shop', '.regions'), customer)");

		expect(kind).toBe('computed-name');
		expect(mayRead?.({ table: 'shop.regions', column: 'parent' })).toBe(true);
		expect(mayRead?.({ table: 'shop.stock', column: 'left' })).toBe(false);
	});

	test('of a dictionary that is not loaded is a gap', () => {
		expect(
			describeGaps(resolve(orders, defineView('v', 'x', "SELECT dictHas('shop.lost', id) AS x FROM shop.orders"))),
		).toEqual(['v: missing-table shop.lost']);
	});
});

describe('views with parameters', () => {
	const pv: TestObject = {
		...defineView('pv', 'x', 'SELECT id, amount AS total FROM shop.orders WHERE status = {status:String}'),
		columns: [],
	};

	test('a column is followed through the view', () => {
		const lineage: ColumnLineage = resolve(
			orders,
			pv,
			defineView('v', 'id; total', "SELECT pv.id, total FROM `shop`.pv(status = '[HIDDEN]') WHERE total > 1"),
		);

		expect(describeEdges(lineage)).toEqual([
			'orders.id > pv.id copy query',
			'orders.amount > pv.total copy query',
			'pv.id > v.id copy query',
			'pv.total > v.total copy query',
		]);
		expect(lineage.influences.map(({ source, target }) => [source.table, source.column, target].join(' '))).toEqual([
			'shop.orders status shop.pv',
			'shop.pv total shop.v',
		]);
		expect(describeGaps(lineage)).toEqual([]);
	});

	test('a value of a parameter affects the rows of the reader', () => {
		const refunds: TestObject = defineTable('refunds', 'id');
		const query = 'SELECT id FROM shop.pv(status = (SELECT max(id) FROM shop.refunds))';
		const { influences }: ColumnLineage = resolve(orders, refunds, pv, defineView('v', 'id', query));

		expect(influences.filter(({ target }) => target === 'shop.v')).toMatchObject([
			{ source: { table: 'shop.refunds', column: 'id' }, kind: 'filter', conditions: [{ clause: 'FROM' }] },
		]);
	});

	test('a view that is not loaded', () => {
		const query = 'SELECT a.x, b.y FROM shop.lost(p = 1) AS a, lost(p = 1) AS b';

		expect(describeGaps(resolve(defineView('v', 'x; y', query)))).toEqual([
			'v: missing-table shop.lost',
			'v: external-source lost()',
		]);
	});
});

describe('gaps', () => {
	test('a query or a default that needs more steps than allowed, but not the other objects', () => {
		const lineage: ColumnLineage = resolveUpTo(
			3,
			orders,
			defineView('v', 'total', 'SELECT id + amount + status AS total FROM shop.orders'),
			defineDictionary('d', 'id', "QUERY 'SELECT concat(id, amount, status) AS id FROM shop.orders'"),
			defineTable('t', 'a; b DEFAULT concat(a, 1, 2, 3)'),
			defineView('short', 'id', 'SELECT id FROM shop.orders'),
		);

		expect(describeGaps(lineage)).toEqual(['v: too-complex 3', 'd: too-complex 3', 't: too-complex 3']);
		expect(describeEdges(lineage)).toContain('orders.id > short.id copy query');
	});

	it.each([
		['untuple(tuple(id, status)) AS t FROM shop.orders', 't.1; t.2', 'id status'],
		['amount, untuple(tuple(id)) AS t FROM shop.orders', 'amount; t.1', 'id'],
		['id AS a, status AS b FROM shop.orders', 'a; other', 'status'],
		['id AS a FROM shop.orders', 'a; other', null],
		['id AS a, status AS b FROM shop.orders', 'a; other; another', null],
	])('a column that is not found is made from one of those that are left: %s', (query, names, expected) => {
		const { gaps }: ColumnLineage = resolve(orders, defineView('v', names, `SELECT ${query}`));
		const unmatched: TableGap[] = gaps.filter(({ kind }) => kind === 'unmatched-column');

		expect(unmatched).not.toHaveLength(0);
		unmatched.forEach(({ columns }) => expect(columns?.map(({ column }) => column).join(' ') ?? null).toBe(expected));
	});

	test('columns are not called missing if the resolver stopped at the limit', () => {
		const view: TestObject = defineView('v', 'id; amount; status', 'SELECT * FROM (SELECT * FROM shop.orders)');

		expect(describeGaps(resolveUpTo(4, orders, view))).toEqual(['v: too-complex 4']);
		expect(describeGaps(resolve(orders, view))).toEqual([]);
	});

	it.each(['other.lost', "s3('http://a/b.csv')"])(
		'a column that is not found comes from the table with unknown columns, and not from the others: %s',
		(table) => {
			const { gaps }: ColumnLineage = resolve(
				orders,
				defineView('v', 'id; x; y', `SELECT o.id, l.* FROM shop.orders AS o JOIN ${table} AS l ON l.x = o.id`),
			);

			expect(gaps.filter(({ kind }) => kind === 'unmatched-column')).toEqual([
				{ table: 'shop.v', kind: 'unmatched-column', name: 'x', columns: [] },
				{ table: 'shop.v', kind: 'unmatched-column', name: 'y', columns: [] },
			]);
		},
	);

	test('a table that is not loaded', () => {
		const lineage: ColumnLineage = resolve(defineView('v', 'id', 'SELECT id FROM shop.lost'));

		expect(lineage.edges).toEqual([]);
		expect(describeGaps(lineage)).toEqual(['v: missing-table shop.lost']);
	});

	const distributed: TestObject = defineTable('all', 'id', "Distributed('main', 'shop', 'lost')");
	const writer: TestObject = defineMaterializedView('mv', 'id', 'TO shop.all', 'SELECT id FROM shop.orders');

	test.each([
		[
			'the target of a materialized view',
			[orders, defineMaterializedView('mv', 'id', 'TO shop.lost', 'SELECT id FROM shop.orders')],
			['mv: missing-target shop.lost'],
		],
		[
			'the target of a materialized view that another view reads',
			[
				orders,
				defineMaterializedView('mv', 'id', 'TO shop.lost', 'SELECT id FROM shop.orders'),
				defineView('v', 'id', 'SELECT id FROM shop.mv'),
				defineMaterializedView('on_mv', 'id', 'TO shop.orders', 'SELECT id FROM shop.mv'),
			],
			['mv: missing-target shop.lost', 'v: missing-table shop.lost'],
		],
		[
			'the target of a Buffer',
			[defineTable('b', 'id', "Buffer('shop', 'lost', 1, 10, 60, 100, 10000, 100000, 10000000)")],
			['b: missing-target shop.lost'],
		],
		[
			'the target of a Buffer that a view reads',
			[
				defineTable('b', 'id', "Buffer('shop', 'lost', 1, 10, 60, 100, 10000, 100000, 10000000)"),
				defineView('v', 'id', 'SELECT id FROM shop.b'),
			],
			['b: missing-target shop.lost', 'v: missing-table shop.lost'],
		],
		['the local table of a Distributed table', [distributed], ['all: missing-local-table shop.lost']],
		[
			'the local table of a Distributed table that a view writes to, and another one reads',
			[orders, distributed, writer, defineView('v', 'id', 'SELECT id FROM shop.all')],
			['all: missing-target shop.lost', 'v: missing-local-table shop.lost'],
		],
		['the table of a dictionary', [defineDictionary('d', 'id', "TABLE 'lost'")], ['d: missing-table shop.lost']],
		[
			'the dictionary of ENGINE = Dictionary',
			[defineTable('t', 'id', "Dictionary('shop.lost')")],
			['t: missing-table shop.lost'],
		],
		[
			'a table that a view reads and looks up, only once each',
			[orders, defineView('v', 'id', 'SELECT id FROM shop.lost WHERE id IN (SELECT id FROM shop.gone)')],
			['v: missing-table shop.gone', 'v: missing-table shop.lost'],
		],
	])('%s is not loaded', (_, objects, expected) => {
		expect(describeGaps(resolve(...objects)).sort()).toEqual(expected);
	});

	test('a table function', () => {
		const lineage: ColumnLineage = resolve(
			orders,
			defineView('v', 'id', "SELECT id FROM remote('other.example.com', shop.orders) WHERE amount > 1"),
		);

		expect(lineage.edges).toEqual([]);
		expect(lineage.influences).toEqual([]);
		expect(describeGaps(lineage)).toEqual(['v: external-source remote()']);
	});

	test('a table function that only filters or joins the rows', () => {
		const query =
			"SELECT id FROM shop.orders JOIN s3('x', 'CSV', 'key String') AS s ON id = s.key WHERE id IN (SELECT number FROM numbers(3))";
		const lineage: ColumnLineage = resolve(orders, defineView('v', 'id', query));

		expect(describeEdges(lineage)).toEqual(['orders.id > v.id copy query']);
		expect(describeGaps(lineage)).toEqual(['v: external-source s3()']);
	});

	test.each([
		["merge('shop', '^orders')", 'id', ['orders.id', 'orders_old.id']],
		["merge('^orders$')", 'id', ['orders.id']],
		["merge(REGEXP('^sh'), 'old$')", 'id', ['orders_old.id']],
		["merge('other', '^orders')", 'id', []],
		["loop(merge('shop', '^orders'))", 'id', ['orders.id', 'orders_old.id']],
		["remote('h', currentDatabase(), 'orders')", 'id', ['orders.id']],
		["remote('h', concat('sh', 'op'), 'orders')", 'id', ['orders.id']],
		["remote('h', 'shop', concat('ord', 'ers'))", 'id', ['orders.id', 'orders_old.id']],
		["remote('h', view(SELECT amount FROM shop.orders))", 'amount', ['orders.amount']],
		[
			"remote('h', view(SELECT amount FROM shop.orders WHERE status = 'paid'))",
			'*',
			['orders.amount', 'orders.status'],
		],
		["cluster('c', view(SELECT id FROM merge('shop', 'old$')))", 'id', ['orders_old.id']],
		["loop(remote('h', view(SELECT amount FROM shop.orders)))", 'amount', ['orders.amount']],
		["remote('h', shop.orders)", 'id', ['orders.id']],
		["cluster('main', 'shop', 'orders')", 'id', ['orders.id']],
		["mergeTreeIndex('shop', 'orders')", 'id', ['orders.id']],
		["remote('h', merge('shop', 'old$'))", 'id', ['orders_old.id']],
		["merge('shop', 'old$')", '*', ['orders_old.id', 'orders_old.price']],
		["s3('orders')", 'id', []],
	])('the columns that %s may read: %s', (call, item, expected) => {
		const objects: TestObject[] = [
			orders,
			defineTable('orders_old', 'id; price'),
			defineView('v', item === '*' ? 'id' : item, `SELECT ${item} FROM ${call}`),
		];

		expect(listPassed(resolve(...objects).gaps[0].mayRead, objects)).toEqual(expected);
	});

	test.each([
		["status = 'paid' ? id : (SELECT max(amount) FROM merge('shop', '^refunds$'))", ''],
		["CASE WHEN status = 'paid' THEN id ELSE (SELECT max(amount) FROM merge('shop', '^refunds$')) END", ''],
		['id', "WHERE amount > (SELECT max(amount) FROM merge('shop', '^refunds$'))"],
		['id', "WHERE id IN (SELECT amount FROM merge('shop', '^refunds$'))"],
	])('a function in a subquery is not hidden by the table around it: SELECT %s FROM orders %s', (item, where) => {
		const objects: TestObject[] = [
			orders,
			defineTable('refunds', 'id; amount'),
			defineView('v', 'x', `SELECT ${item} AS x FROM shop.orders ${where}`),
		];
		const lineage: ColumnLineage = resolve(...objects);

		expect(describeEdges(lineage)).not.toContain('orders.amount > v.x aggregate query');
		expect(describeGaps(lineage)).toEqual(['v: external-source merge()']);
		expect(listPassed(lineage.gaps[0].mayRead, objects)).toEqual(['refunds.amount']);
	});

	describe('a computed name', () => {
		const objects: TestObject[] = [
			defineTable('orders', 'id; title; rate'),
			defineDictionary('countries', 'id; title; region', "TABLE 'orders'"),
			defineDictionary('cities', 'id; title', "TABLE 'orders'"),
			defineTable('rates', 'id; rate; title', 'Join(ANY, LEFT, id)'),
			defineTable('d', 'id; title'),
		];

		test.each([
			[
				"SELECT dictGet(concat('shop', '.countries'), 'title', id) AS x",
				['countries.id', 'countries.title', 'cities.id', 'cities.title'],
			],
			[
				"SELECT dictGet(concat('shop', '.c'), ('title', 'region'), id) AS x",
				['countries.id', 'countries.title', 'countries.region'],
			],
			["WITH concat('shop', '.c') AS d SELECT dictGet(d, 'region', id) AS x", ['countries.id', 'countries.region']],
			[
				"SELECT dictGetOrDefault(if(id = '1', 'shop.countries', 'shop.cities'), 'region', id, title) AS x",
				['countries.id', 'countries.region'],
			],
			[
				"SELECT dictGet(concat('shop', '.cities'), lower('REGION'), id) AS x",
				['countries.id', 'countries.title', 'countries.region', 'cities.id', 'cities.title'],
			],
			["SELECT joinGet(concat('shop', '.rates'), 'title', id) AS x", ['rates.id', 'rates.title']],
			["SELECT dictHas(concat('shop', '.cities'), id) AS x", ['countries.id', 'cities.id']],
		])('may read only dictionaries, or only Join tables: %s', (query, expected) => {
			const lineage: ColumnLineage = resolve(...objects, defineView('v', 'x', `${query} FROM shop.orders`));
			const gaps: TableGap[] = lineage.gaps.filter(({ table }) => table === 'shop.v');

			expect(gaps.map(({ kind }) => kind)).toEqual(['computed-name']);
			expect(listPassed(gaps[0].mayRead, objects)).toEqual(expected);
		});

		test('in FROM dictionary() may be any dictionary', () => {
			const view: TestObject = defineView('v', 'title', "SELECT title FROM dictionary(concat('shop', '.cities'))");
			const lineage: ColumnLineage = resolve(...objects, view);

			expect(listPassed(lineage.gaps.find(({ table }) => table === 'shop.v')?.mayRead, objects)).toEqual([
				'countries.title',
				'cities.title',
			]);
		});

		test('in a default is a gap of its table', () => {
			const table: TestObject = defineTable('t', "id; x DEFAULT dictGet(concat('shop', '.cities'), 'region', id)");
			const { gaps }: ColumnLineage = resolve(...objects, table);

			expect(listPassed(gaps.find(({ table: name }) => name === 'shop.t')?.mayRead, objects)).toEqual([
				'countries.id',
				'countries.region',
			]);
		});
	});

	describe('a column that a subquery may take from the table around it', () => {
		const objects: TestObject[] = [
			defineTable('visits', 'id; paid; status'),
			defineTable('src', 'id; k'),
			defineTable('refunds', 'id; status'),
		];
		const listAmbiguous = (query: string): string[] =>
			resolve(...objects, defineView('v', 'x', query)).gaps.flatMap(({ kind, name, columns, from }) =>
				kind === 'ambiguous-name'
					? [
							`${name}: ${columns?.map(({ table, column }) => `${table}.${column}`).join(', ')}, not ${from?.join(', ')}`,
						]
					: [],
			);

		test.each([
			[
				"SELECT (SELECT max(id) FROM merge('shop', '^src') WHERE id = status) AS x FROM shop.visits",
				'status: shop.visits.status, not merge()',
			],
			[
				'SELECT id AS x FROM shop.visits WHERE EXISTS (SELECT 1 FROM other.gone AS g WHERE g.k = paid)',
				'paid: shop.visits.paid, not other.gone',
			],
			[
				"SELECT (SELECT max(g.id) FROM file('a.csv') AS g, other.gone WHERE paid = 1) AS x FROM shop.visits",
				'paid: shop.visits.paid, not file(), other.gone',
			],
			[
				"SELECT (SELECT max(m) FROM (SELECT a AS m FROM file('a.csv') WHERE b = paid)) AS x FROM shop.visits",
				'paid: shop.visits.paid, not file()',
			],
			[
				"WITH paid - 1 AS low SELECT (SELECT max(k) FROM file('a.csv') WHERE k > low) AS x FROM shop.visits",
				'paid: shop.visits.paid, not file()',
			],
			[
				"SELECT x FROM (SELECT p.paid + 1 AS n, (SELECT max(a) FROM file('a.csv') WHERE b = n) AS x FROM shop.visits AS p)",
				'n: shop.visits.paid, not file()',
			],
			[
				"SELECT id AS x FROM shop.visits WHERE EXISTS (SELECT 1 FROM merge(concat('ot', 'her'), '^refunds') AS r WHERE r.id = status)",
				'status: shop.visits.status, not merge()',
			],
			[
				"SELECT id AS x FROM shop.visits WHERE EXISTS (SELECT 1 FROM merge('shop', concat('^ref', 'unds')) AS r WHERE r.id = status)",
				'status: shop.visits.status, not merge()',
			],
			[
				"SELECT id AS x FROM shop.visits WHERE EXISTS (SELECT 1 FROM mergeTreeIndex('shop', 'refunds') WHERE mark_number = status)",
				'status: shop.visits.status, not mergeTreeIndex()',
			],
			[
				"SELECT f.m AS x FROM shop.visits AS v LEFT JOIN LATERAL (SELECT max(a) AS m FROM file('a.csv') WHERE b = paid) AS f ON true",
				'paid: shop.visits.paid, not file()',
			],
			[
				"WITH q AS (SELECT max(status) AS m FROM file('a.csv')) SELECT (SELECT m FROM q) AS x FROM shop.visits",
				'status: shop.visits.status, not file()',
			],
			[
				"WITH q AS (SELECT max(status) AS m FROM file('a.csv')) SELECT (SELECT m FROM q) AS x FROM shop.visits WHERE id IN q",
				'status: shop.visits.status, not file()',
			],
		])('is a gap with this column: %s', (query, expected) => {
			expect(listAmbiguous(query)).toEqual([expected]);
		});

		test.each([
			['the subquery has the column', 'SELECT (SELECT max(id) FROM shop.src WHERE k = paid) AS x FROM shop.visits'],
			[
				'the call lists its columns',
				"SELECT (SELECT max(id) FROM file('a.csv', 'CSV', 'id UInt8') WHERE id = paid) AS x FROM shop.visits",
			],
			[
				'the name has its table',
				"SELECT (SELECT max(a) FROM file('a.csv') WHERE b = visits.paid) AS x FROM shop.visits",
			],
			[
				'the query certainly uses it too',
				"SELECT (SELECT max(a) FROM file('a.csv') WHERE b = paid) + paid AS x FROM shop.visits",
			],
			[
				'a loaded table behind the function has it',
				"SELECT (SELECT max(status) FROM merge('shop', '^refunds$')) AS x FROM shop.visits",
			],
			[
				'a table in the database of the view has it',
				"SELECT (SELECT max(status) FROM merge(currentDatabase(), '^refunds$')) AS x FROM shop.visits",
			],
			[
				'a table in one of the databases has it',
				"SELECT (SELECT max(status) FROM merge(REGEXP('^sh'), '^refunds$')) AS x FROM shop.visits",
			],
			[
				'one of the tables has it',
				"SELECT (SELECT max(status) FROM merge('shop', '^(src|refunds)$')) AS x FROM shop.visits",
			],
			[
				'the function must have it for the same WITH in a JOIN',
				"WITH q AS (SELECT max(status) AS m, max(a) AS k FROM file('a.csv')) SELECT (SELECT m FROM q) AS x FROM shop.visits AS v JOIN q ON q.k = v.id",
			],
			[
				'the function must have it for the same WITH after IN',
				"WITH q AS (SELECT max(status) AS m, max(a) AS k FROM file('a.csv')) SELECT (id IN (SELECT k FROM q), (SELECT m FROM q)) AS x FROM shop.visits",
			],
			[
				'the function must have it for the same WITH in a UNION',
				"WITH q AS (SELECT max(status) AS m FROM file('a.csv')) SELECT m AS x FROM q UNION ALL SELECT (SELECT m FROM q) AS x FROM shop.visits",
			],
			[
				'loop() returns the columns of its table',
				"SELECT (SELECT max(status) FROM loop(currentDatabase(), 'refunds')) AS x FROM shop.visits",
			],
			[
				'of another server',
				"SELECT id AS x FROM shop.visits WHERE EXISTS (SELECT 1 FROM remote('h', shop.refunds) AS r WHERE r.id = status)",
			],
			[
				'of another server with a table that is not loaded',
				"SELECT id AS x FROM shop.visits WHERE EXISTS (SELECT 1 FROM remote('h', far.refunds) AS r WHERE r.id = status)",
			],
			[
				'of a cluster',
				"SELECT id AS x FROM shop.visits WHERE EXISTS (SELECT 1 FROM cluster('c', far.refunds) AS r WHERE r.id = status)",
			],
			[
				'of files that a cluster reads',
				"SELECT id AS x FROM shop.visits WHERE EXISTS (SELECT 1 FROM s3Cluster('c', 'http://x/a.csv') AS r WHERE r.id = status)",
			],
			[
				'of an Iceberg table that a cluster reads',
				"SELECT id AS x FROM shop.visits WHERE EXISTS (SELECT 1 FROM icebergS3Cluster('c', 'http://x/a') AS r WHERE r.id = status)",
			],
			['of IN', "SELECT id AS x FROM shop.visits WHERE id IN (SELECT status FROM file('a.csv'))"],
			[
				'of IN in another subquery',
				"SELECT (SELECT max(id) FROM shop.src WHERE k IN (SELECT a FROM file('a.csv') WHERE b = paid)) AS x FROM shop.visits",
			],
			[
				'of JOIN',
				"SELECT v.id AS x FROM shop.visits AS v JOIN (SELECT id, status FROM file('a.csv')) AS f ON v.id = f.id",
			],
			[
				'of WITH in JOIN',
				"WITH f AS (SELECT id, status FROM file('a.csv')) SELECT v.id AS x FROM shop.visits AS v JOIN f ON v.id = f.id",
			],
			['of WITH in IN', "WITH f AS (SELECT status FROM file('a.csv')) SELECT id AS x FROM shop.visits WHERE id IN f"],
			[
				'of a WITH that reads another one',
				'WITH f AS (SELECT status FROM other.gone), g AS (SELECT status FROM f) SELECT id AS x FROM shop.visits WHERE id IN g',
			],
			['of view()', "SELECT v.id AS x FROM shop.visits AS v, view(SELECT status FROM file('a.csv')) AS f"],
		])('is no gap because %s', (_, query) => {
			expect(listAmbiguous(query)).toEqual([]);
		});
	});

	test('a query for another server counts even if nothing takes its columns', () => {
		const objects: TestObject[] = [
			orders,
			defineView(
				'v',
				'n',
				"SELECT count() AS n FROM remote('h', view(SELECT id FROM shop.orders WHERE status = 'paid'))",
			),
		];
		const lineage: ColumnLineage = resolve(...objects);

		expect(describeEdges(lineage)).toEqual([]);
		expect(describeGaps(lineage)).toEqual(['v: external-source remote()']);
		expect(listPassed(lineage.gaps[0].mayRead, objects)).toEqual(['orders.id', 'orders.status']);
	});

	test.each([
		[
			"merge('shop', '^orders$') AS a JOIN merge('shop', '^refunds$') AS b",
			['merge()'],
			['orders.amount', 'refunds.amount'],
		],
		["merge('shop', '^orders$') AS a JOIN s3('x') AS b", ['merge()', 's3()'], ['orders.amount']],
	])('a name that may come from several functions: %s', (tables, from, reads) => {
		const objects: TestObject[] = [
			orders,
			defineTable('refunds', 'id; amount'),
			defineView('v', 'amount', `SELECT amount FROM ${tables} ON 1 = 1`),
		];
		const { gaps }: ColumnLineage = resolve(...objects);

		expect(gaps).toHaveLength(1);
		expect(gaps[0]).toMatchObject({ kind: 'unresolved-name', name: 'amount', from });
		expect(listPassed(gaps[0].mayRead, objects)).toEqual(reads);
	});

	test('a table that is created from a function', () => {
		const objects: TestObject[] = [
			orders,
			define('StorageProxy', 'all', 'id; other', "CREATE TABLE shop.all (`id` String) AS merge('shop', '^orders$')"),
		];
		const lineage: ColumnLineage = resolve(...objects);

		expect(describeGaps(lineage)).toEqual(['all: external-source merge()']);
		expect(listPassed(lineage.gaps[0].mayRead, objects)).toEqual(['orders.id']);
	});

	test('two calls of the same function read different tables', () => {
		const objects: TestObject[] = [
			orders,
			defineTable('refunds', 'id; amount; reason'),
			defineView(
				'v',
				'id; amount',
				"SELECT o.id AS id, r.amount AS amount FROM merge('shop', '^orders$') AS o JOIN merge('shop', '^refunds$') AS r ON o.id = r.id",
			),
		];
		const { gaps }: ColumnLineage = resolve(...objects);

		expect(gaps.map(({ kind, name }) => `${kind} ${name}`)).toEqual([
			'external-source merge()',
			'external-source merge()',
		]);
		expect(gaps.map(({ mayRead }) => listPassed(mayRead, objects))).toEqual([
			['orders.id'],
			['refunds.id', 'refunds.amount'],
		]);
	});

	test.each([
		["Merge('shop', '^ord')", "all: unsupported Merge('shop', '^ord')", ['orders.id']],
		["Merge(REGEXP('^shop$'), '^ord')", "all: unsupported Merge(REGEXP('^shop$'), '^ord')", ['orders.id']],
		["Alias('shop', 'orders')", "all: unsupported Alias('shop', 'orders')", ['orders.id']],
		["Alias('orders')", "all: unsupported Alias('orders')", ['orders.id']],
		["Remote('h', 'shop', 'orders', 'user', 'secret')", 'all: other-server shop.orders', ['orders.id']],
		["Remote('h', merge('shop', '^ord'))", 'all: other-server ', ['orders.id']],
		["Dictionary('lost')", 'all: missing-table lost', []],
	])('an engine without a link: %s', (engine, gap, reads) => {
		const objects: TestObject[] = [orders, defineTable('all', 'id; other', engine)];
		const lineage: ColumnLineage = resolve(...objects);

		expect(lineage.edges).toEqual([]);
		expect(describeGaps(lineage)).toEqual([gap]);
		expect(listPassed(lineage.gaps[0].mayRead, objects)).toEqual(reads);
		expect(lineage.gaps[0].mayWrite).toBeUndefined();
	});

	test('an engine without a link may also write, if a view writes to it', () => {
		const objects: TestObject[] = [
			orders,
			defineTable('all', 'id', "Alias('shop', 'orders')"),
			defineTable('raw', 'id'),
			defineMaterializedView('mv', 'id', 'TO shop.all', 'SELECT id FROM shop.raw'),
		];

		expect(resolve(...objects).gaps.map(({ mayWrite }) => listPassed(mayWrite, objects))).toEqual([['orders.id']]);
	});

	test('the inner tables of a TimeSeries table', () => {
		const lineage: ColumnLineage = resolve(
			defineTable('metrics', 'id', 'TimeSeries'),
			defineTable('.inner_id.tags.uuid-of-metrics', 'id'),
		);

		expect(lineage.edges).toEqual([]);
		expect(describeGaps(lineage)).toEqual(['.inner_id.tags.uuid-of-metrics: unsupported TimeSeries']);
	});
});

test('every edge between two tables is an edge of the schema model', () => {
	const objects: TestObject[] = [
		orders,
		defineTable('blocked', 'id'),
		defineDictionary('countries', 'id; title', "QUERY 'SELECT id, status AS title FROM shop.orders'"),
		defineView(
			'v',
			'id; title',
			"SELECT o.id, dictGet('shop.countries', 'title', o.id) AS title FROM shop.orders AS o WHERE o.id IN shop.blocked",
		),
	];
	const model: SchemaModel = new SchemaModel(
		objects.map(({ table }) => table),
		objects.flatMap(({ columns }) => columns),
	);
	const { edges, influences }: ColumnLineage = resolveColumnLineage(model, Infinity);
	const pairs: string[] = [
		...edges.map(({ source, target }) => `${source.table} > ${target.table}`),
		...influences.map(({ source, target }) => `${source.table} > ${target}`),
	];

	expect([...new Set(pairs)].sort()).toEqual(
		model
			.getEdges()
			.map(({ source, target }) => `${source} > ${target}`)
			.sort(),
	);
});
