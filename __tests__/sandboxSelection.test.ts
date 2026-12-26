import { SchemaModel } from '../app/schema/SchemaModel';
import type { ChTable } from '../app/db/tables';
import {
	canCopyRows,
	findDownstream,
	findSandboxObject,
	listSandboxTables,
	selectSandboxObjects,
	type SandboxRole,
	type SandboxSelection,
} from '../app/sandbox/selection';

const makeObject = (name: string, engine: string, engineFull: string, createCommand: string): ChTable => ({
	database: 'd',
	name,
	uuid: `uuid-${name}`,
	engine,
	engineFull,
	createCommand,
	asSelect: null,
	hasOwnData: true,
	hasStats: true,
	partitionKey: '',
	sortingKey: '',
	primaryKey: '',
	samplingKey: '',
});

const table = (name: string, engineFull: string = 'MergeTree ORDER BY id'): ChTable =>
	makeObject(
		name,
		(engineFull.match(/^\w+/) as RegExpMatchArray)[0],
		engineFull,
		`CREATE TABLE d.${name} (id UInt64) ENGINE = ${engineFull}`,
	);

const matView = (name: string, target: string, query: string, refresh: string = ''): ChTable =>
	makeObject(
		name,
		'MaterializedView',
		'',
		`CREATE MATERIALIZED VIEW d.${name} ${refresh} TO ${target} (id UInt64) AS ${query}`,
	);

const innerView = (name: string, query: string): ChTable =>
	makeObject(name, 'MaterializedView', '', `CREATE MATERIALIZED VIEW d.${name} (id UInt64) AS ${query}`);

const view = (name: string, query: string): ChTable =>
	makeObject(name, 'View', '', `CREATE VIEW d.${name} (id UInt64) AS ${query}`);

const dictionary = (name: string, source: string): ChTable =>
	makeObject(
		name,
		'Dictionary',
		'',
		`CREATE DICTIONARY d.${name} (id UInt64) PRIMARY KEY id SOURCE(${source}) LAYOUT(FLAT()) LIFETIME(0)`,
	);

const distributed = (name: string, database: string, local: string): ChTable =>
	table(name, `Distributed('cluster', '${database}', '${local}', rand())`);

const buffer = (name: string, target: string): ChTable =>
	table(name, `Buffer('d', '${target}', 1, 10, 100, 10000, 1000000, 10000000, 100000000)`);

const select = (...objects: ChTable[]): SandboxSelection => selectSandboxObjects(new SchemaModel(objects, [], true));

const roleOf = (selection: SandboxSelection, name: string): SandboxRole | undefined => selection.roles.get(`d.${name}`);

const opens = (selection: SandboxSelection, name: string): boolean => listSandboxTables(selection).has(`d.${name}`);

describe('1. every local object of a lineage is copied', () => {
	test('tables and views', () => {
		const selection = select(
			table('source'),
			table('joined'),
			table('target'),
			matView('mv', 'd.target', 'SELECT id FROM d.source INNER JOIN d.joined USING id '),
			view('v', 'SELECT id FROM d.target '),
			matView('refreshed', 'd.other', 'SELECT id FROM d.target ', 'REFRESH EVERY 1 HOUR'),
			table('other'),
		);

		expect(Object.fromEntries(selection.roles)).toEqual({
			'd.source': 'table',
			'd.joined': 'table',
			'd.target': 'table',
			'd.mv': 'materialized-view',
			'd.v': 'view',
			'd.refreshed': 'refreshable-view',
			'd.other': 'table',
		});
	});

	test('the inner table of a view without a target', () => {
		const inner = { ...table('inner'), name: '.inner_id.uuid-mv' };
		const selection = select(table('source'), innerView('mv', 'SELECT id FROM d.source '), inner);

		expect(roleOf(selection, '.inner_id.uuid-mv')).toBe('table');
	});

	test('a Null table, which keeps no rows but passes them to views', () => {
		const selection = select(
			table('input', 'Null'),
			table('target'),
			matView('mv', 'd.target', 'SELECT id FROM d.input '),
		);

		expect(roleOf(selection, 'input')).toBe('table');
	});

	test('a Buffer table and the table that it writes into, opened from either', () => {
		const selection = select(table('target'), buffer('queue', 'target'));

		expect(roleOf(selection, 'queue')).toBe('buffer');
		expect(opens(selection, 'queue')).toBe(true);
		expect(findDownstream(selection, 'd.queue')).toEqual(['d.queue', 'd.target']);
	});

	test('a Buffer table over a Distributed one, which leads to the local table', () => {
		const selection = select(table('local'), distributed('all', 'd', 'local'), buffer('queue', 'all'));

		expect(roleOf(selection, 'queue')).toBe('buffer');
		expect(selection.links).toEqual([{ source: 'd.queue', target: 'd.local', isJoin: false }]);
	});

	test('a dictionary and the table that it loads from', () => {
		const selection = select(
			table('feed'),
			dictionary('dict', "CLICKHOUSE(DB 'd' TABLE 'feed')"),
			table('source'),
			table('target'),
			matView('mv', 'd.target', "SELECT dictGet('d.dict', 'id', id) AS id FROM d.source "),
		);

		expect(roleOf(selection, 'dict')).toBe('dictionary');
		expect(roleOf(selection, 'feed')).toBe('table');
	});

	test('the tables that the query of a dictionary reads', () => {
		const selection = select(
			table('feed'),
			dictionary('dict', "CLICKHOUSE(QUERY 'SELECT id FROM d.feed')"),
			table('source'),
			view('v', "SELECT dictGet('d.dict', 'id', id) AS id FROM d.source "),
		);

		expect(roleOf(selection, 'feed')).toBe('table');
	});

	test('a table with the Dictionary engine over a dictionary of the sandbox', () => {
		const selection = select(
			dictionary('dict', "FILE(PATH 'x' FORMAT 'CSV')"),
			table('dict_table', "Dictionary('d.dict')"),
			view('v', 'SELECT id FROM d.dict_table '),
		);

		expect(roleOf(selection, 'dict_table')).toBe('table');
		expect(selection.redirects.has('d.dict_table')).toBe(false);
	});

	test('a lineage without views', () => {
		const selection = select(
			table('feed'),
			dictionary('dict', "CLICKHOUSE(DB 'd' TABLE 'feed')"),
			table('dict_table', "Dictionary('d.dict')"),
		);

		expect(Object.fromEntries(selection.roles)).toEqual({
			'd.feed': 'table',
			'd.dict': 'dictionary',
			'd.dict_table': 'table',
		});
	});

	test('but not a LiveView or a WindowView, which the sandbox does not support', () => {
		const selection = select(
			table('source'),
			makeObject('live', 'LiveView', '', 'CREATE LIVE VIEW d.live AS SELECT id FROM d.source'),
			makeObject('window', 'WindowView', '', 'CREATE WINDOW VIEW d.window AS SELECT id FROM d.source'),
		);

		expect(selection.lineages.get('d.live')).toHaveLength(3);
		expect(roleOf(selection, 'live')).toBeUndefined();
		expect(roleOf(selection, 'window')).toBeUndefined();
	});
});

describe('2. every Distributed or external object of a lineage is replaced by a local one', () => {
	test.each([
		['Kafka', "Kafka('host', 'topic', 'group', 'JSONEachRow')"],
		['RabbitMQ', "RabbitMQ SETTINGS rabbitmq_host_port = 'host:5672'"],
		['File', "File('CSV', 'events.csv')"],
		['URL', "URL('http://host/events', CSV)"],
		['S3', "S3('https://bucket/events.csv', 'CSV')"],
		['PostgreSQL', "PostgreSQL('host:5432', 'db', 'events', 'user', 'password')"],
		['MySQL', "MySQL('host:3306', 'db', 'events', 'user', 'password')"],
	])('a %s table that a view reads, by a stand-in', (_, engineFull) => {
		const selection = select(
			table('outside', engineFull),
			table('target'),
			matView('mv', 'd.target', 'SELECT id FROM d.outside '),
		);

		expect(roleOf(selection, 'outside')).toBe('stand-in');
		expect(opens(selection, 'outside')).toBe(true);
	});

	test.each([
		['Kafka', "Kafka('host', 'topic', 'group', 'JSONEachRow')"],
		['File', "File('CSV', 'events.csv')"],
		['PostgreSQL', "PostgreSQL('host:5432', 'db', 'events', 'user', 'password')"],
	])('a %s table that views only write to, by a stand-in', (_, engineFull) => {
		const selection = select(
			table('source'),
			table('sink', engineFull),
			matView('mv', 'd.sink', 'SELECT id FROM d.source '),
		);

		expect(roleOf(selection, 'sink')).toBe('stand-in');
		expect(selection.links).toContainEqual({ source: 'd.mv', target: 'd.sink', isJoin: false });
	});

	test.each([
		['whose target is not loaded', [buffer('queue', 'gone')]],
		['without a target', [buffer('queue', '')]],
		['whose rows come back to it through another one', [buffer('queue', 'other'), buffer('other', 'queue')]],
	])('a Buffer table %s, by a stand-in', (_, buffers) => {
		const selection = select(...buffers, view('v', 'SELECT id FROM d.queue '));

		buffers.forEach(({ name }) => expect(roleOf(selection, name)).toBe('stand-in'));
	});

	test('an external table that a dictionary loads from, by a stand-in', () => {
		const selection = select(
			table('feed', "PostgreSQL('host:5432', 'db', 'feed', 'user', 'password')"),
			dictionary('dict', "CLICKHOUSE(DB 'd' TABLE 'feed')"),
		);

		expect(roleOf(selection, 'feed')).toBe('stand-in');
		expect(roleOf(selection, 'dict')).toBe('dictionary');
	});

	test.each([
		['outside ClickHouse', "POSTGRESQL(HOST 'h' DB 'd' TABLE 'feed')"],
		['on another server', "CLICKHOUSE(HOST 'other' DB 'd' TABLE 'feed')"],
	])('a dictionary that loads %s and that a view reads', (_, source) => {
		const selection = select(
			dictionary('dict', source),
			table('source'),
			view('v', "SELECT dictGet('d.dict', 'id', id) AS id FROM d.source "),
		);

		expect(roleOf(selection, 'dict')).toBe('dictionary');
	});

	test('a table with the Dictionary engine over a dictionary that is not loaded, by a stand-in', () => {
		const selection = select(
			table('dict_table', "Dictionary('other.dict')"),
			view('v', 'SELECT id FROM d.dict_table '),
		);

		expect(roleOf(selection, 'dict_table')).toBe('stand-in');
	});

	test('a Distributed table, by its local table', () => {
		const selection = select(
			table('source'),
			table('local'),
			distributed('all', 'd', 'local'),
			distributed('all_again', 'd', 'all'),
			matView('mv', 'd.all', 'SELECT id FROM d.source '),
			view('v', 'SELECT id FROM d.all_again '),
		);

		expect(roleOf(selection, 'all')).toBeUndefined();
		expect(selection.redirects.get('d.all')).toBe('d.local');
		expect(selection.redirects.get('d.all_again')).toBe('d.local');
		expect(findSandboxObject(selection, 'd.all')).toBe('d.local');
		expect(opens(selection, 'all')).toBe(true);
		expect(opens(selection, 'all_again')).toBe(true);
		expect(selection.links).toEqual(
			expect.arrayContaining([
				{ source: 'd.mv', target: 'd.local', isJoin: false },
				{ source: 'd.local', target: 'd.v', isJoin: false },
			]),
		);
	});

	describe('a Distributed table over a local table that is not loaded, by a stand-in', () => {
		const remote = distributed('remote', 'other', 'local');

		test('if a view reads it', () => {
			const selection = select(remote, table('target'), matView('mv', 'd.target', 'SELECT id FROM d.remote '));

			expect(roleOf(selection, 'remote')).toBe('stand-in');
		});

		test('if a view writes to it', () => {
			const selection = select(remote, table('source'), matView('mv', 'd.remote', 'SELECT id FROM d.source '));

			expect(roleOf(selection, 'remote')).toBe('stand-in');
		});
	});
});

describe('3. every standalone table with rows of its own is copied', () => {
	test.each([
		'MergeTree ORDER BY id',
		'ReplicatedReplacingMergeTree ORDER BY id',
		'Memory',
		'Log',
		'TinyLog',
		'StripeLog',
		'Set',
		'Join(ANY, LEFT, id)',
	])('%s', (engineFull) => {
		const selection = select(table('alone', engineFull));

		expect(roleOf(selection, 'alone')).toBe('table');
		expect(selection.lineages.get('d.alone')).toEqual(['d.alone']);
	});

	test('the local table of a Distributed table, opened from either', () => {
		const selection = select(table('local'), distributed('all', 'd', 'local'));

		expect(roleOf(selection, 'local')).toBe('table');
		expect(opens(selection, 'local')).toBe(true);
		expect(opens(selection, 'all')).toBe(true);
	});

	test('a table that only a dictionary on another server loads from, without the link to it', () => {
		const selection = select(table('feed'), dictionary('dict', "CLICKHOUSE(HOST 'other' DB 'd' TABLE 'feed')"));

		expect(roleOf(selection, 'feed')).toBe('table');
		expect(selection.links.some((link) => link.target === 'd.dict' && link.source === 'd.feed')).toBe(false);
	});
});

describe('4. no standalone object without rows of its own is copied', () => {
	test.each([
		['a Kafka table', table('alone', "Kafka('host', 'topic', 'group', 'JSONEachRow')")],
		['a File table', table('alone', "File('CSV', 'events.csv')")],
		['a URL table', table('alone', "URL('http://host/events', CSV)")],
		['an S3 table', table('alone', "S3('https://bucket/events.csv', 'CSV')")],
		['a PostgreSQL table', table('alone', "PostgreSQL('host:5432', 'db', 'events', 'user', 'password')")],
		['a Null table', table('alone', 'Null')],
		['a Buffer table over a table that is not loaded', buffer('alone', 'gone')],
		['a Distributed table over a table that is not loaded', distributed('alone', 'other', 'local')],
		['a dictionary that loads outside ClickHouse', dictionary('alone', "POSTGRESQL(HOST 'h' DB 'd' TABLE 'feed')")],
		['a dictionary on another server', dictionary('alone', "CLICKHOUSE(HOST 'other' DB 'd' TABLE 'feed')")],
		[
			'a table with the Dictionary engine over a dictionary that is not loaded',
			table('alone', "Dictionary('other.dict')"),
		],
		['a view that reads no table', view('alone', 'SELECT 1 AS id')],
	])('%s', (_, object) => {
		const selection = select(object);

		expect(selection.lineages.get('d.alone')).toEqual(['d.alone']);
		expect(roleOf(selection, 'alone')).toBeUndefined();
		expect(opens(selection, 'alone')).toBe(false);
	});
});

test.each([
	['MergeTree', true],
	['Dictionary', true],
	['PostgreSQL', true],
	['Kafka', false],
	['AzureQueue', false],
])('rows of %s can be copied: %s', (engine, expected) => {
	expect(canCopyRows(engine)).toBe(expected);
});

describe('lineages', () => {
	const objects: ChTable[] = [
		table('a'),
		table('b'),
		table('c'),
		matView('ab', 'd.b', 'SELECT id FROM d.a '),
		matView('bc', 'd.c', 'SELECT id FROM d.b INNER JOIN d.lookup USING id '),
		table('lookup'),
		table('x'),
		view('vx', 'SELECT id FROM d.x '),
	];

	test('are the same whichever table is clicked', () => {
		const { lineages } = select(...objects);
		const expected = ['d.a', 'd.ab', 'd.b', 'd.bc', 'd.c', 'd.lookup'];

		expected.forEach((name) => expect([...(lineages.get(name) ?? [])].sort()).toEqual(expected));
		expect([...(lineages.get('d.x') ?? [])].sort()).toEqual(['d.vx', 'd.x']);
	});

	test('everything after a table follows data, not joins', () => {
		const selection = select(...objects);

		expect(findDownstream(selection, 'd.a').sort()).toEqual(['d.a', 'd.ab', 'd.b', 'd.bc', 'd.c']);
		expect(findDownstream(selection, 'd.lookup')).toEqual(['d.lookup']);
	});

	test('a cycle of Distributed tables does not hang', () => {
		expect(() => select(distributed('p', 'd', 'q'), distributed('q', 'd', 'p'))).not.toThrow();
	});
});
