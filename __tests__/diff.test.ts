import {
	compareSchemas,
	type DiffOptions,
	type ObjectDiff,
	type SchemaDiff,
	type SchemaSide,
} from '../app/schema/diff';
import type { ChColumn } from '../app/db/columns';
import type { ChTable } from '../app/db/tables';

const makeTable = (
	database: string,
	name: string,
	{ engineFull = 'MergeTree ORDER BY id', ...overrides }: Partial<ChTable> = {},
): ChTable => ({
	database,
	name,
	uuid: `uuid-of-${database}-${name}`,
	engine: 'MergeTree',
	engineFull,
	createCommand: `CREATE TABLE ${database}.${name} (id UInt64) ENGINE = ${engineFull}`,
	asSelect: null,
	hasOwnData: true,
	hasStats: true,
	partitionKey: '',
	sortingKey: 'id',
	primaryKey: 'id',
	samplingKey: '',
	...overrides,
});

const makeMaterializedView = (
	database: string,
	name: string,
	source: string,
	destination: string | null,
	overrides: Partial<ChTable> = {},
): ChTable => {
	const to: string = destination ? ` TO ${database}.${destination}` : ' ENGINE = MergeTree ORDER BY id';
	const asSelect = `SELECT id FROM ${database}.${source}`;

	return makeTable(database, name, {
		engine: 'MaterializedView',
		engineFull: '',
		createCommand: `CREATE MATERIALIZED VIEW ${database}.${name}${to} AS ${asSelect}`,
		asSelect,
		hasOwnData: false,
		hasStats: false,
		sortingKey: '',
		primaryKey: '',
		...overrides,
	});
};

const makeColumns = (database: string, table: string, definitions: [name: string, type: string][]): ChColumn[] =>
	definitions.map(([name, type], index) => ({
		database,
		table,
		name,
		type,
		position: index + 1,
		defaultKind: '',
		defaultExpression: '',
	}));

const side = (database: string, tables: ChTable[], columns: ChColumn[] = []): SchemaSide => ({
	databases: [database],
	tables,
	columns,
});

const compare = (base: SchemaSide, target: SchemaSide, overrides: Partial<DiffOptions> = {}): SchemaDiff => {
	const result = compareSchemas(base, target, {
		respectJoins: true,
		linkDistributed: true,
		ignoreReplication: false,
		...overrides,
	});

	if (!result.ok) {
		throw new Error(result.error);
	}

	return result.diff;
};

const compareTable = (
	base: Partial<ChTable>,
	target: Partial<ChTable>,
	options: Partial<DiffOptions> = {},
): ObjectDiff =>
	compare(side('prod', [makeTable('prod', 't', base)]), side('dev', [makeTable('dev', 't', target)]), options)
		.objects[0];

const changesOf = (diff: ObjectDiff): string[] => ('changes' in diff ? diff.changes : []);

describe('object matching', () => {
	test('objects are matched by name across differently named databases', () => {
		const diff = compare(side('prod', [makeTable('prod', 'orders')]), side('dev', [makeTable('dev', 'orders')]));

		expect(diff.objects.map(({ key, status }) => [key, status])).toEqual([['orders', 'same']]);
	});

	test('an object only in the target is added', () => {
		const diff = compare(side('prod', []), side('dev', [makeTable('dev', 'orders')]));

		expect(diff.objects).toEqual([expect.objectContaining({ key: 'orders', status: 'added', base: null })]);
	});

	test('an object only in the base is removed', () => {
		const diff = compare(side('prod', [makeTable('prod', 'orders')]), side('dev', []));

		expect(diff.objects).toEqual([expect.objectContaining({ key: 'orders', status: 'removed', target: null })]);
	});

	test('a renamed object is one removed and one added', () => {
		const diff = compare(side('prod', [makeTable('prod', 'orders')]), side('dev', [makeTable('dev', 'purchases')]));

		expect(diff.objects.map(({ key, status }) => [key, status])).toEqual([
			['orders', 'removed'],
			['purchases', 'added'],
		]);
	});

	test('each side keeps its own entry', () => {
		const diff = compareTable({}, {});

		expect(diff.base?.fullName).toBe('prod.t');
		expect(diff.target?.fullName).toBe('dev.t');
	});

	test('columns of an added object are added', () => {
		const diff = compare(
			side('prod', []),
			side('dev', [makeTable('dev', 't')], makeColumns('dev', 't', [['id', 'UInt64']])),
		);

		expect(diff.objects[0].columns).toEqual([expect.objectContaining({ name: 'id', status: 'added' })]);
	});

	test('columns of a removed object are removed', () => {
		const diff = compare(
			side('prod', [makeTable('prod', 't')], makeColumns('prod', 't', [['id', 'UInt64']])),
			side('dev', []),
		);

		expect(diff.objects[0].columns).toEqual([expect.objectContaining({ name: 'id', status: 'removed' })]);
	});
});

describe('several target databases', () => {
	const multi = (databases: string[], tables: ChTable[]): SchemaSide => ({ databases, tables, columns: [] });
	const options: DiffOptions = { respectJoins: true, linkDistributed: true, ignoreReplication: false };

	test('the same names are matched database by database', () => {
		const diff = compare(
			multi(['raw', 'marts'], [makeTable('raw', 't'), makeTable('marts', 't')]),
			multi(['marts', 'raw'], [makeTable('raw', 't')]),
		);

		expect(diff.objects.map(({ key, status }) => [key, status])).toEqual([
			['marts.t', 'removed'],
			['raw.t', 'same'],
		]);
	});

	test('a reference moved to another compared database is a change', () => {
		const view = (from: string): ChTable =>
			makeTable('marts', 'v', {
				engine: 'View',
				engineFull: '',
				createCommand: `CREATE VIEW marts.v AS SELECT id FROM ${from}.t`,
				asSelect: `SELECT id FROM ${from}.t`,
			});
		const diff = compare(multi(['raw', 'marts'], [view('raw')]), multi(['raw', 'marts'], [view('marts')]));

		expect(diff.objects[0].status).toBe('changed');
	});

	test.each([
		['different names', ['raw', 'marts'], ['raw_dev', 'marts_dev']],
		['different counts', ['raw'], ['raw', 'marts']],
	])('%s are rejected', (_, base, target) => {
		expect(compareSchemas(multi(base, []), multi(target, []), options)).toEqual({
			ok: false,
			error: expect.stringContaining('database names match'),
		});
	});
});

describe('object changes', () => {
	test.each<[string, Partial<ChTable>, string]>([
		['engine name', { engine: 'ReplacingMergeTree', engineFull: 'ReplacingMergeTree ORDER BY id' }, 'engine'],
		['engine arguments', { engineFull: 'MergeTree(8192) ORDER BY id' }, 'engine'],
		['sorting key', { sortingKey: 'id, ts' }, 'sortingKey'],
		['primary key', { primaryKey: 'ts' }, 'primaryKey'],
		['partition key', { partitionKey: 'toYYYYMM(ts)' }, 'partitionKey'],
		['sampling key', { samplingKey: 'id' }, 'samplingKey'],
	])('a different %s is reported', (_, target, change) => {
		const diff = compareTable({}, target);

		expect(diff.status).toBe('changed');
		expect(changesOf(diff)).toEqual([change]);
	});

	test('several aspects are reported together', () => {
		expect(changesOf(compareTable({}, { sortingKey: 'ts', partitionKey: 'ts' }))).toEqual([
			'sortingKey',
			'partitionKey',
		]);
	});

	test('a difference only in the TTL is a TTL change', () => {
		const diff = compareTable(
			{},
			{ createCommand: 'CREATE TABLE dev.t (id UInt64) ENGINE = MergeTree ORDER BY id TTL ts + INTERVAL 30 DAY' },
		);

		expect(changesOf(diff)).toEqual(['ttl']);
	});

	test.each([['setting', 'SETTINGS index_granularity = 4096']])(
		'a difference only in the %s is a definition change',
		(_, clause) => {
			const diff = compareTable(
				{},
				{ createCommand: `CREATE TABLE dev.t (id UInt64) ENGINE = MergeTree ORDER BY id ${clause}` },
			);

			expect(changesOf(diff)).toEqual(['definition']);
		},
	);

	test.each<[string, string, string]>([
		[
			'an added table comment',
			'(id UInt64) ENGINE = MergeTree ORDER BY id',
			"(id UInt64) ENGINE = MergeTree ORDER BY id COMMENT 'orders'",
		],
		[
			'a reworded table comment',
			"(id UInt64) ENGINE = MergeTree ORDER BY id COMMENT 'orders'",
			"(id UInt64) ENGINE = MergeTree ORDER BY id COMMENT 'all orders'",
		],
		[
			'an added column comment',
			'(id UInt64) ENGINE = MergeTree ORDER BY id',
			"(id UInt64 COMMENT 'key') ENGINE = MergeTree ORDER BY id",
		],
		[
			'a reworded column comment',
			"(id UInt64 COMMENT 'key' CODEC(ZSTD(1))) ENGINE = MergeTree ORDER BY id",
			"(id UInt64 COMMENT 'order key' CODEC(ZSTD(1))) ENGINE = MergeTree ORDER BY id",
		],
	])('a difference only in %s is a comments change', (_, base, target) => {
		const diff = compare(
			side(
				'prod',
				[makeTable('prod', 't', { createCommand: `CREATE TABLE prod.t ${base}` })],
				makeColumns('prod', 't', [['id', 'UInt64']]),
			),
			side(
				'dev',
				[makeTable('dev', 't', { createCommand: `CREATE TABLE dev.t ${target}` })],
				makeColumns('dev', 't', [['id', 'UInt64']]),
			),
		).objects[0];

		expect(changesOf(diff)).toEqual(['comments']);
	});

	test('a comment and a setting changed together are both reported', () => {
		const diff = compareTable(
			{},
			{
				createCommand: "CREATE TABLE dev.t (id UInt64) ENGINE = MergeTree ORDER BY id SETTINGS a = 2 COMMENT 'orders'",
			},
		);

		expect(changesOf(diff)).toEqual(['definition', 'comments']);
	});

	test('a different SELECT is a query change', () => {
		const diff = compare(
			side('prod', [makeMaterializedView('prod', 'mv', 'events', 'out')]),
			side('dev', [makeMaterializedView('dev', 'mv', 'clicks', 'out')]),
		);

		expect(changesOf(diff.objects[0])).toEqual(['query']);
	});

	test('a different destination of a materialized view is a definition change', () => {
		const diff = compare(
			side('prod', [makeMaterializedView('prod', 'mv', 'events', 'out')]),
			side('dev', [makeMaterializedView('dev', 'mv', 'events', 'out_v2')]),
		);

		expect(changesOf(diff.objects[0])).toEqual(['definition']);
	});

	test('formatting differences are not changes', () => {
		const diff = compareTable(
			{},
			{ createCommand: 'CREATE TABLE\n  dev.t (`id` UInt64)\nENGINE = MergeTree\nORDER BY\n  id' },
		);

		expect(diff.status).toBe('same');
	});
});

describe('changes next to other changes', () => {
	const create = (database: string, columns: string, tail = ''): Partial<ChTable> => ({
		createCommand: `CREATE TABLE ${database}.t (${columns}) ENGINE = MergeTree ORDER BY id ${tail}`,
	});
	const withAddedColumn = (
		base: [columns: string, tail?: string],
		target: [columns: string, tail?: string],
	): ObjectDiff =>
		compare(
			side('prod', [makeTable('prod', 't', create('prod', ...base))], makeColumns('prod', 't', [['id', 'UInt64']])),
			side(
				'dev',
				[makeTable('dev', 't', create('dev', ...target))],
				makeColumns('dev', 't', [
					['id', 'UInt64'],
					['source', 'String'],
				]),
			),
		).objects[0];
	const plain = 'id UInt64';
	const extended = 'id UInt64, source String';

	test.each<[string, [string, string?], [string, string?], string[]]>([
		['nothing else', [plain], [extended], ['columns']],
		['a TTL change', [plain, 'TTL ts + INTERVAL 90 DAY'], [extended, 'TTL ts + INTERVAL 7 DAY'], ['columns', 'ttl']],
		['an added TTL', [plain], [extended, 'TTL ts + INTERVAL 7 DAY'], ['columns', 'ttl']],
		['a setting', [plain, 'SETTINGS a = 1'], [extended, 'SETTINGS a = 2'], ['columns', 'definition']],
		['settings in another order', [plain, 'SETTINGS a = 1, b = 2'], [extended, 'SETTINGS b = 2, a = 1'], ['columns']],
		['a table comment', [plain], [extended, "COMMENT 'events'"], ['columns', 'comments']],
		['an index', [plain], [`${extended}, INDEX ix id TYPE minmax`], ['columns', 'definition']],
		[
			'indexes in another order',
			[`${plain}, INDEX a id TYPE minmax, INDEX b id TYPE set(10)`],
			[`${extended}, INDEX b id TYPE set(10), INDEX a id TYPE minmax`],
			['columns'],
		],
		['a projection', [plain], [`${extended}, PROJECTION p (SELECT id ORDER BY id)`], ['columns', 'definition']],
		['a codec of another column', [plain], ['id UInt64 CODEC(ZSTD(3)), source String'], ['columns', 'definition']],
		['a comment of another column', [plain], ["id UInt64 COMMENT 'key', source String"], ['columns', 'comments']],
		[
			'a TTL of another column',
			[plain],
			['id UInt64 TTL ts + INTERVAL 1 DAY, source String'],
			['columns', 'definition'],
		],
		['a codec of the added column', [plain], ['id UInt64, source String CODEC(ZSTD(3))'], ['columns']],
	])('an added column and %s', (_, base, target, changes) => {
		expect(changesOf(withAddedColumn(base, target))).toEqual(changes);
	});

	test('a table that became a view is not also a definition change', () => {
		const diff = compareTable(
			{ ...create('prod', plain, 'SETTINGS index_granularity = 8192') },
			{
				engine: 'View',
				engineFull: '',
				sortingKey: '',
				primaryKey: '',
				createCommand: 'CREATE VIEW dev.t (id UInt64) AS SELECT id FROM dev.events',
				asSelect: 'SELECT id FROM dev.events',
			},
		);

		expect(changesOf(diff)).not.toContain('definition');
	});

	test('a comment of a view is noticed next to a query change', () => {
		const view = (database: string, from: string, comment: string): ChTable =>
			makeTable(database, 'v', {
				engine: 'View',
				engineFull: '',
				sortingKey: '',
				primaryKey: '',
				createCommand: `CREATE VIEW ${database}.v (id UInt64) AS SELECT id FROM ${database}.${from}${comment}`,
				asSelect: `SELECT id FROM ${database}.${from}`,
			});
		const diff = compare(
			side('prod', [view('prod', 'events', '')]),
			side('dev', [view('dev', 'clicks', " COMMENT 'daily'")]),
		);

		expect(changesOf(diff.objects[0])).toEqual(['query', 'comments']);
	});
});

describe('names that look like clause keywords', () => {
	type Version = {
		body: string;
		tail?: string;
		table?: Partial<ChTable>;
		added?: boolean;
	};

	const changesBetween = (name: string, base: Version, target: Version): string[] => {
		const version = (database: string, { body, tail, table, added }: Version): SchemaSide =>
			side(
				database,
				[
					makeTable(database, name, {
						createCommand: `CREATE TABLE ${database}.${name} (${body}${added ? ', `added` String' : ''}) ENGINE = MergeTree ${tail ?? 'ORDER BY id'}`,
						...table,
					}),
				],
				makeColumns(
					database,
					name,
					added
						? [
								['id', 'UInt64'],
								['added', 'String'],
							]
						: [['id', 'UInt64']],
				),
			);

		return changesOf(compare(version('prod', base), version('dev', target)).objects[0]);
	};

	const commented = (text: string): string => `\`id\` UInt64 COMMENT '${text}'`;
	const plain = '`id` UInt64';

	test.each(['TTL', 'SETTINGS', 'SOURCE', 'RANGE', 'LAYOUT', 'LIFETIME', 'ENGINE'])(
		'a comment change in a table named %s',
		(name) => {
			expect(changesBetween(name, { body: commented('a') }, { body: commented('b') })).toEqual(['comments']);
		},
	);

	test.each(['TTL', 'SETTINGS', 'SOURCE', 'RANGE', 'LAYOUT', 'LIFETIME', 'ENGINE'])(
		'an added column alone in a table named %s',
		(name) => {
			expect(changesBetween(name, { body: plain }, { body: plain, added: true })).toEqual(['columns']);
		},
	);

	test.each(['TTL', 'ENGINE'])('a comment change next to an added column in a table named %s', (name) => {
		expect(changesBetween(name, { body: commented('a') }, { body: commented('b'), added: true })).toEqual([
			'columns',
			'comments',
		]);
	});

	test.each(['TTL', 'ENGINE'])('an index next to an added column in a table named %s', (name) => {
		expect(changesBetween(name, { body: plain }, { body: `${plain}, INDEX ix id TYPE minmax`, added: true })).toEqual([
			'columns',
			'definition',
		]);
	});

	test.each(['TTL', 'SETTINGS', 'ENGINE'])(
		'a sorting key changed to a column named %s is not anything else',
		(name) => {
			expect(
				changesBetween('t', { body: plain }, { body: plain, tail: `ORDER BY ${name}`, table: { sortingKey: name } }),
			).toEqual(['sortingKey']);
		},
	);

	test.each(['TTL', 'SETTINGS'])('a partition key changed to a column named %s is not anything else', (name) => {
		expect(
			changesBetween(
				't',
				{ body: plain },
				{ body: plain, tail: `PARTITION BY ${name} ORDER BY id`, table: { partitionKey: name } },
			),
		).toEqual(['partitionKey']);
	});

	test('a column named TTL later in a key expression', () => {
		expect(
			changesBetween(
				't',
				{ body: plain },
				{ body: plain, tail: 'ORDER BY id + TTL', table: { sortingKey: 'id + TTL' } },
			),
		).toEqual(['sortingKey']);
	});

	test('a TTL clause right after a key named TTL is still read', () => {
		expect(
			changesBetween(
				't',
				{ body: plain, tail: 'ORDER BY TTL TTL d + INTERVAL 90 DAY' },
				{ body: plain, tail: 'ORDER BY TTL TTL d + INTERVAL 7 DAY', added: true },
			),
		).toEqual(['columns', 'ttl']);
	});

	test('a TTL expression that starts with a column named TTL', () => {
		expect(
			changesBetween(
				't',
				{ body: plain, tail: 'ORDER BY id TTL TTL + INTERVAL 90 DAY' },
				{ body: plain, tail: 'ORDER BY id TTL TTL + INTERVAL 7 DAY', added: true },
			),
		).toEqual(['columns', 'ttl']);
	});

	test.each(['TTL', 'SETTINGS', 'KEY'])('settings right after a key named %s are still read', (name) => {
		expect(
			changesBetween(
				't',
				{ body: plain, tail: `ORDER BY ${name} SETTINGS a = 1` },
				{ body: plain, tail: `ORDER BY ${name} SETTINGS a = 2`, added: true },
			),
		).toEqual(['columns', 'definition']);
	});

	test.each(['DEFAULT TTL', 'MATERIALIZED SETTINGS + 1', 'ALIAS id + CODEC', 'DEFAULT TTL + 1'])(
		'a column expression is not read as a column option: %s',
		(expression) => {
			const diff = compare(
				side(
					'prod',
					[
						makeTable('prod', 't', {
							createCommand: `CREATE TABLE prod.t (\`id\` UInt64 ${expression}) ENGINE = MergeTree ORDER BY id`,
						}),
					],
					makeColumns('prod', 't', [['id', 'UInt64']]).map((column) => ({
						...column,
						defaultKind: 'DEFAULT',
						defaultExpression: expression,
					})),
				),
				side(
					'dev',
					[
						makeTable('dev', 't', {
							createCommand: 'CREATE TABLE dev.t (`id` UInt64 DEFAULT 5) ENGINE = MergeTree ORDER BY id',
						}),
					],
					makeColumns('dev', 't', [['id', 'UInt64']]).map((column) => ({
						...column,
						defaultKind: 'DEFAULT',
						defaultExpression: '5',
					})),
				),
			).objects[0];

			expect(changesOf(diff)).toEqual(['columns']);
		},
	);
});

describe('the database name in unusual places', () => {
	const view = (database: string, name: string, query: string): ChTable =>
		makeTable(database, name, {
			engine: 'View',
			engineFull: '',
			sortingKey: '',
			primaryKey: '',
			createCommand: `CREATE VIEW ${database}.${name} (\`id\` UInt64) AS ${query}`,
			asSelect: query,
		});
	const schema = (database: string, query: (database: string) => string): SchemaSide =>
		side(database, [makeTable(database, 'shop'), view(database, 'v', query(database))]);

	test.each<[string, (database: string) => string]>([
		['a column qualified by a table named like the database', (db) => `SELECT shop.id FROM ${db}.shop`],
		['a fully qualified column of that table', (db) => `SELECT ${db}.shop.id FROM ${db}.shop`],
		['a merge() table function', (db) => `SELECT id FROM merge('${db}', '^events$')`],
	])('%s is not a change', (_, query) => {
		const diff = compare(schema('shop', query), schema('shop_dev', query));

		expect(diff.objects.map(({ key, status }) => [key, status])).toEqual([
			['shop', 'same'],
			['v', 'same'],
		]);
	});

	test.each<[string, string, string]>([
		['two parts', 'shop.pv', 'shop_dev.pv'],
		['one pair of quotes', '`shop.pv`', '`shop_dev.pv`'],
	])('a call of a view with parameters is not a change, with its name in %s', (_, base, target) => {
		const query = (database: string): string => `SELECT * FROM ${database === 'shop' ? base : target}(min = 1)`;
		const diff = compare(schema('shop', query), schema('shop_dev', query));

		expect(diff.objects.map(({ status }) => status)).toEqual(['same', 'same']);
	});

	test('the query of a dictionary source is not a change', () => {
		const dictionary = (database: string): ChTable =>
			makeTable(database, 'd', {
				engine: 'Dictionary',
				engineFull: '',
				createCommand: `CREATE DICTIONARY ${database}.d (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM ${database}.events')) LAYOUT(HASHED()) LIFETIME(60)`,
			});
		const diff = compare(side('shop', [dictionary('shop')]), side('shop_dev', [dictionary('shop_dev')]));

		expect(diff.objects[0].status).toBe('same');
	});

	test.each<[string, string, string]>([
		[
			'merge() with another regexp',
			"SELECT id FROM merge('shop', '^events$')",
			"SELECT id FROM merge('shop_dev', '^clicks$')",
		],
		[
			'merge() over another database',
			"SELECT id FROM merge('raw', '^events$')",
			"SELECT id FROM merge('shop_dev', '^events$')",
		],
	])('%s is still a change', (_, base, target) => {
		const diff = compare(
			schema('shop', () => base),
			schema('shop_dev', () => target),
		);

		expect(diff.objects.find((object) => object.key === 'v')?.status).toBe('changed');
	});
});

describe('environment differences', () => {
	const kafka = (database: string, brokers: string, topic: string): Partial<ChTable> => {
		const engineFull = `Kafka('${brokers}', '${topic}', 'group', 'JSONEachRow')`;

		return {
			engine: 'Kafka',
			engineFull,
			createCommand: `CREATE TABLE ${database}.t (id UInt64) ENGINE = ${engineFull}`,
			sortingKey: '',
			primaryKey: '',
		};
	};

	test('a difference only in environment values has its own status', () => {
		const diff = compareTable(kafka('prod', 'kafka-1:9092', 'clicks'), kafka('dev', 'localhost:9092', 'clicks'));

		expect(diff.status).toBe('environment');
		expect(changesOf(diff)).toEqual(['engine']);
	});

	test('a schema difference next to an environment one is a change', () => {
		const diff = compareTable(kafka('prod', 'kafka-1:9092', 'clicks'), kafka('dev', 'localhost:9092', 'views'));

		expect(diff.status).toBe('changed');
	});

	test('only significant aspects are reported for a changed object', () => {
		const target = kafka('dev', 'localhost:9092', 'clicks');
		const diff = compareTable(kafka('prod', 'kafka-1:9092', 'clicks'), { ...target, sortingKey: 'id' });

		expect(changesOf(diff)).toEqual(['sortingKey']);
	});

	test('a column change next to an environment one is a change', () => {
		const diff = compare(
			side(
				'prod',
				[makeTable('prod', 't', kafka('prod', 'kafka-1:9092', 'clicks'))],
				makeColumns('prod', 't', [['id', 'UInt64']]),
			),
			side(
				'dev',
				[makeTable('dev', 't', kafka('dev', 'localhost:9092', 'clicks'))],
				makeColumns('dev', 't', [['id', 'UInt32']]),
			),
		);

		expect(diff.objects[0].status).toBe('changed');
		expect(changesOf(diff.objects[0])).toEqual(['columns']);
	});
});

describe('replication', () => {
	const engineFull = "ReplicatedMergeTree('/tables/{shard}/prod/t', '{replica}') ORDER BY id";
	const replicated: Partial<ChTable> = {
		engine: 'ReplicatedMergeTree',
		engineFull,
		createCommand: `CREATE TABLE prod.t (id UInt64) ENGINE = ${engineFull}`,
	};

	test('replicated and plain engines differ by default', () => {
		expect(changesOf(compareTable(replicated, {}))).toEqual(['engine']);
	});

	test('replicated and plain engines are the same when replication is ignored', () => {
		expect(compareTable(replicated, {}, { ignoreReplication: true }).status).toBe('same');
	});
});

describe('columns', () => {
	const compareColumns = (base: [name: string, type: string][], target: [name: string, type: string][]): ObjectDiff =>
		compare(
			side('prod', [makeTable('prod', 't')], makeColumns('prod', 't', base)),
			side('dev', [makeTable('dev', 't')], makeColumns('dev', 't', target)),
		).objects[0];

	const summaryOf = (diff: ObjectDiff): string[] =>
		diff.columns.map((column) =>
			column.status === 'changed' ? `${column.name}: ${column.changes.join(', ')}` : `${column.name}: ${column.status}`,
		);

	test('identical columns are the same', () => {
		const diff = compareColumns([['id', 'UInt64']], [['id', 'UInt64']]);

		expect(diff.status).toBe('same');
		expect(summaryOf(diff)).toEqual(['id: same']);
	});

	test('a different type is a type change', () => {
		const diff = compareColumns([['ts', 'Date']], [['ts', 'DateTime']]);

		expect(changesOf(diff)).toEqual(['columns']);
		expect(summaryOf(diff)).toEqual(['ts: type']);
	});

	test('an added column does not mark the ones after it as moved', () => {
		const diff = compareColumns(
			[
				['id', 'UInt64'],
				['name', 'String'],
			],
			[
				['id', 'UInt64'],
				['source', 'String'],
				['name', 'String'],
			],
		);

		expect(summaryOf(diff)).toEqual(['id: same', 'source: added', 'name: same']);
	});

	test('a removed column stays where it was', () => {
		const diff = compareColumns(
			[
				['id', 'UInt64'],
				['legacy', 'String'],
				['name', 'String'],
			],
			[
				['id', 'UInt64'],
				['name', 'String'],
			],
		);

		expect(summaryOf(diff)).toEqual(['id: same', 'legacy: removed', 'name: same']);
	});

	test('consecutive removed columns keep their order', () => {
		const diff = compareColumns(
			[
				['a', 'String'],
				['b', 'String'],
				['id', 'UInt64'],
			],
			[['id', 'UInt64']],
		);

		expect(summaryOf(diff)).toEqual(['a: removed', 'b: removed', 'id: same']);
	});

	test.each<[string, string[]]>([
		['a column moved to the end', ['b', 'c', 'a']],
		['two columns swapped', ['a', 'c', 'b']],
	])('%s is a change of the column order, not of any column', (_, order) => {
		const columns = (names: string[]): [string, string][] => names.map((name) => [name, 'String']);
		const diff = compareColumns(columns(['a', 'b', 'c']), columns(order));

		expect(changesOf(diff)).toEqual(['columnOrder']);
		expect(summaryOf(diff)).toEqual(order.map((name) => `${name}: same`));
	});

	test('a column that moved and was retyped is reported as both', () => {
		const diff = compareColumns(
			[
				['a', 'Date'],
				['b', 'String'],
			],
			[
				['b', 'String'],
				['a', 'DateTime'],
			],
		);

		expect(changesOf(diff)).toEqual(['columns', 'columnOrder']);
		expect(summaryOf(diff)).toEqual(['b: same', 'a: type']);
	});

	test('added and removed columns do not change the order of the others', () => {
		const diff = compareColumns(
			[
				['legacy', 'String'],
				['id', 'UInt64'],
				['name', 'String'],
			],
			[
				['id', 'UInt64'],
				['source', 'String'],
				['name', 'String'],
			],
		);

		expect(changesOf(diff)).toEqual(['columns']);
	});

	test('a calculated column counts towards the order', () => {
		const [id, upper] = makeColumns('prod', 't', [
			['id', 'UInt64'],
			['upper', 'String'],
		]).map((column) => (column.name === 'upper' ? { ...column, defaultKind: 'MATERIALIZED' } : column));
		const diff = compare(
			side('prod', [makeTable('prod', 't')], [id, upper]),
			side(
				'dev',
				[makeTable('dev', 't')],
				[
					{ ...upper, database: 'dev', position: 1 },
					{ ...id, database: 'dev', position: 2 },
				],
			),
		).objects[0];

		expect(changesOf(diff)).toEqual(['columnOrder']);
	});

	test.each<[string, Partial<ChColumn>]>([
		['kind', { defaultKind: 'MATERIALIZED', defaultExpression: 'now()' }],
		['expression', { defaultKind: 'DEFAULT', defaultExpression: 'today()' }],
	])('a different default %s is a default change', (_, target) => {
		const [before] = makeColumns('prod', 't', [['ts', 'DateTime']]);
		const [after] = makeColumns('dev', 't', [['ts', 'DateTime']]);
		const diff = compare(
			side('prod', [makeTable('prod', 't')], [{ ...before, defaultKind: 'DEFAULT', defaultExpression: 'now()' }]),
			side('dev', [makeTable('dev', 't')], [{ ...after, ...target }]),
		).objects[0];

		expect(summaryOf(diff)).toEqual(['ts: default']);
	});

	test('the database name in a default expression is ignored', () => {
		const column = (database: string): ChColumn => ({
			...makeColumns(database, 't', [['country', 'String']])[0],
			defaultKind: 'DEFAULT',
			defaultExpression: `dictGet('${database}.countries', 'name', id)`,
		});
		const diff = compare(
			side('prod', [makeTable('prod', 't')], [column('prod')]),
			side('dev', [makeTable('dev', 't')], [column('dev')]),
		).objects[0];

		expect(diff.status).toBe('same');
	});
});

describe('inner tables', () => {
	const uuids = {
		prod: '11111111-1111-4111-8111-111111111111',
		dev: '22222222-2222-4222-8222-222222222222',
		other: '33333333-3333-4333-8333-333333333333',
	};

	const withInnerTable = (database: string, uuid: string): SchemaSide =>
		side(database, [
			makeTable(database, 'events'),
			makeMaterializedView(database, 'daily', 'events', null, { uuid }),
			makeTable(database, `.inner_id.${uuid}`, {
				createCommand: `CREATE TABLE ${database}.\`.inner_id.${uuid}\` (id UInt64) ENGINE = MergeTree ORDER BY id`,
			}),
		]);

	test('are matched through their view despite different UUIDs', () => {
		const diff = compare(withInnerTable('prod', uuids.prod), withInnerTable('dev', uuids.dev));

		expect(diff.objects.map(({ key, status }) => [key, status])).toEqual([
			['.inner_id.daily', 'same'],
			['daily', 'same'],
			['events', 'same'],
		]);
	});

	test('keep their edge from the view', () => {
		const diff = compare(withInnerTable('prod', uuids.prod), withInnerTable('dev', uuids.dev));

		expect(diff.edges).toContainEqual(
			expect.objectContaining({ from: 'daily', to: '.inner_id.daily', status: 'same' }),
		);
	});

	const usesOf = (database: string, inner: string): Record<string, string> => ({
		Distributed: `CREATE TABLE ${database}.t (id UInt64) ENGINE = Distributed('c', '${database}', '${inner}')`,
		Buffer: `CREATE TABLE ${database}.t (id UInt64) ENGINE = Buffer('${database}', '${inner}', 1, 1, 1, 1, 1, 1, 1)`,
		Alias: `CREATE TABLE ${database}.t (id UInt64) ENGINE = Alias('${database}', '${inner}')`,
		FROM: `CREATE VIEW ${database}.t AS SELECT id FROM ${database}.\`${inner}\``,
		'remote()': `CREATE VIEW ${database}.t AS SELECT id FROM remote('h', '${database}', '${inner}')`,
		'cluster()': `CREATE VIEW ${database}.t AS SELECT id FROM cluster('c', '${database}', '${inner}')`,
		'mergeTreeIndex()': `CREATE VIEW ${database}.t AS SELECT 1 FROM mergeTreeIndex('${database}', '${inner}')`,
		'Alias with one text': `CREATE TABLE ${database}.t (id UInt64) ENGINE = Alias('${database}.${inner}')`,
		'Alias with one text in backticks': `CREATE TABLE ${database}.t (id UInt64) ENGINE = Alias(\`${database}.${inner}\`)`,
		'remote() with one text': `CREATE VIEW ${database}.t AS SELECT id FROM remote('h', '${database}.${inner}')`,
		'cluster() with one text': `CREATE VIEW ${database}.t AS SELECT id FROM cluster('c', '${database}.${inner}')`,
		'loop() with one text': `CREATE VIEW ${database}.t AS SELECT id FROM loop('${database}.${inner}')`,
		'joinGet() with one text': `CREATE VIEW ${database}.t AS SELECT joinGet('${database}.${inner}', 'a', 1)`,
		'a replication path': `CREATE TABLE ${database}.t (id UInt64) ENGINE = ReplicatedMergeTree('/t/{shard}/${database}/${inner}', '{replica}') ORDER BY id`,
		'a replication path with a full name': `CREATE TABLE ${database}.t (id UInt64) ENGINE = ReplicatedMergeTree('/t/{shard}/${database}.${inner}', '{replica}') ORDER BY id`,
		'a part of a replication path': `CREATE TABLE ${database}.t (id UInt64) ENGINE = ReplicatedMergeTree('/t/x_${inner}', '{replica}') ORDER BY id`,
		'a comment': `CREATE TABLE ${database}.t (id UInt64) ENGINE = Memory COMMENT 'filled from ${inner}'`,
		'a column default': `CREATE TABLE ${database}.t (id UInt64 DEFAULT hasColumnInTable('${database}', '${inner}', 'id')) ENGINE = Memory`,
		'the TABLE of a dictionary': `CREATE DICTIONARY ${database}.t (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(DB '${database}' TABLE '${inner}'))`,
		'the QUERY of a dictionary': `CREATE DICTIONARY ${database}.t (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM ${database}.\`${inner}\`'))`,
	});

	const compareUses = (use: string, targetInner: string, databases?: string[]): ObjectDiff | undefined => {
		const withUse = (database: string, uuid: string, inner: string): SchemaSide => {
			const schema: SchemaSide = withInnerTable(database, uuid);
			const createCommand: string = usesOf(database, inner)[use];
			const table: ChTable = makeTable(database, 't', { createCommand });

			return { ...schema, databases: databases ?? schema.databases, tables: [...schema.tables, table] };
		};
		const target: string = databases ? 'prod' : 'dev';

		return compare(
			withUse('prod', uuids.prod, `.inner_id.${uuids.prod}`),
			withUse(target, uuids.dev, targetInner),
		).objects.find(({ key }) => key.endsWith('t'));
	};

	test.each(Object.keys(usesOf('', '')))('have the same name in %s', (use) => {
		expect(compareUses(use, `.inner_id.${uuids.dev}`)?.status).toBe('same');
		expect(compareUses(use, `.inner_id.${uuids.other}`)?.status).toBe('changed');
	});

	test.each(Object.keys(usesOf('', '')))('have the same name in %s when several databases are compared', (use) => {
		expect(compareUses(use, `.inner_id.${uuids.dev}`, ['prod', 'shared'])?.status).toBe('same');
	});

	const withTimeSeries = (database: string, uuid: string, tagsKey: string): SchemaSide =>
		side(database, [
			makeTable(database, 'ts', { uuid, engine: 'TimeSeries', engineFull: 'TimeSeries SETTINGS version = 11' }),
			...['samples', 'tags'].map((kind) =>
				makeTable(database, `.inner_id.${kind}.${uuid}`, {
					createCommand: `CREATE TABLE ${database}.\`.inner_id.${kind}.${uuid}\` (id UInt64) ENGINE = MergeTree ORDER BY ${kind === 'tags' ? tagsKey : 'id'}`,
				}),
			),
		]);

	test('of a TimeSeries table are matched by their kind', () => {
		const diff = compare(withTimeSeries('prod', uuids.prod, 'id'), withTimeSeries('dev', uuids.dev, 'tuple()'));

		expect(diff.objects.map(({ key, status }) => [key, status])).toEqual([
			['.inner_id.samples.ts', 'same'],
			['.inner_id.tags.ts', 'changed'],
			['ts', 'same'],
		]);
		expect(diff.edges.map(({ from, to, status }) => [from, to, status])).toEqual([
			['ts', '.inner_id.samples.ts', 'same'],
			['ts', '.inner_id.tags.ts', 'same'],
		]);
	});

	test.each([`.tmp.inner_id.${uuids.other}`, '.tmp.inner.daily'])('a leftover %s of a refresh is left out', (name) => {
		const target = withInnerTable('dev', uuids.dev);
		const diff = compare(withInnerTable('prod', uuids.prod), {
			...target,
			tables: [...target.tables, makeTable('dev', name)],
		});

		expect(diff.objects.map((object) => object.key)).toEqual(['.inner_id.daily', 'daily', 'events']);
	});
});

describe('edges', () => {
	const schema = (database: string, source: string, destination: string): SchemaSide =>
		side(database, [
			makeTable(database, 'events'),
			makeTable(database, 'clicks'),
			makeTable(database, 'out'),
			makeTable(database, 'out_v2'),
			makeMaterializedView(database, 'mv', source, destination),
		]);

	test('the same edges are matched across databases', () => {
		const diff = compare(schema('prod', 'events', 'out'), schema('dev', 'events', 'out'));

		expect(diff.edges).toEqual([
			{ from: 'events', to: 'mv', status: 'same', base: 'data', target: 'data' },
			{ from: 'mv', to: 'out', status: 'same', base: 'data', target: 'data' },
		]);
	});

	test('a changed source is a removed and an added edge', () => {
		const diff = compare(schema('prod', 'events', 'out'), schema('dev', 'clicks', 'out'));

		expect(diff.edges).toEqual([
			{ from: 'clicks', to: 'mv', status: 'added', base: null, target: 'data' },
			{ from: 'events', to: 'mv', status: 'removed', base: 'data', target: null },
			{ from: 'mv', to: 'out', status: 'same', base: 'data', target: 'data' },
		]);
	});

	test('a changed destination is a removed and an added edge', () => {
		const diff = compare(schema('prod', 'events', 'out'), schema('dev', 'events', 'out_v2'));

		expect(diff.edges.map(({ from, to, status }) => [from, to, status])).toEqual([
			['events', 'mv', 'same'],
			['mv', 'out', 'removed'],
			['mv', 'out_v2', 'added'],
		]);
	});

	const joined = (database: string, query: string): SchemaSide =>
		side(database, [
			makeTable(database, 'events'),
			makeTable(database, 'users'),
			makeTable(database, 'v', {
				engine: 'View',
				engineFull: '',
				createCommand: `CREATE VIEW ${database}.v AS ${query}`,
				asSelect: query,
			}),
		]);

	test('an edge that turned into a join is changed', () => {
		const diff = compare(
			joined('prod', 'SELECT * FROM prod.users'),
			joined('dev', 'SELECT * FROM dev.events JOIN dev.users USING id'),
		);

		expect(diff.edges).toContainEqual({ from: 'users', to: 'v', status: 'changed', base: 'data', target: 'join' });
	});

	test('join edges are absent when joins are not respected', () => {
		const query = (database: string): string => `SELECT * FROM ${database}.events JOIN ${database}.users USING id`;
		const diff = compare(joined('prod', query('prod')), joined('dev', query('dev')), { respectJoins: false });

		expect(diff.edges.map((edge) => edge.from)).toEqual(['events']);
	});

	const distributed = (database: string): SchemaSide =>
		side(database, [
			makeTable(database, 'events_local'),
			makeTable(database, 'events', {
				engine: 'Distributed',
				engineFull: `Distributed('default', '${database}', 'events_local')`,
			}),
		]);

	test('distributed edges have their own kind', () => {
		const diff = compare(distributed('prod'), distributed('dev'));

		expect(diff.edges).toEqual([
			{ from: 'events_local', to: 'events', status: 'same', base: 'distributed', target: 'distributed' },
		]);
	});

	test('distributed edges are absent when they are not linked', () => {
		expect(compare(distributed('prod'), distributed('dev'), { linkDistributed: false }).edges).toEqual([]);
	});
});

describe('environment masking scope', () => {
	const compareView = (header: (db: string) => string, base: string, target: string): ObjectDiff => {
		const view = (database: string, condition: string): Partial<ChTable> => {
			const asSelect = `SELECT id FROM ${database}.t WHERE ${condition}`;

			return {
				engine: 'View',
				engineFull: '',
				createCommand: `CREATE VIEW ${database}.t (\`id\` UInt64)${header(database)} AS ${asSelect}`,
				asSelect,
				hasOwnData: false,
				sortingKey: '',
				primaryKey: '',
			};
		};

		return compareTable(view('prod', base), view('dev', target));
	};

	const definer = (db: string): string => ` DEFINER = ${db}_user SQL SECURITY DEFINER`;

	test.each(['definer', 'DEFINER', 'kafka_group_name', 'kafka_broker_list'])(
		'a changed condition on a column named %s is a query change',
		(column) => {
			const diff = compareView(() => '', `${column} = 'alice'`, `${column} = 'bob'`);

			expect(diff.status).toBe('changed');
			expect(changesOf(diff)).toEqual(['query']);
		},
	);

	test('a changed condition is a query change next to a different definer', () => {
		const diff = compareView(definer, "definer = 'alice'", "definer = 'bob'");

		expect(diff.status).toBe('changed');
		expect(changesOf(diff)).toEqual(['query']);
	});

	test('a different definer alone is still environment only', () => {
		expect(compareView(definer, "definer = 'alice'", "definer = 'alice'").status).toBe('environment');
	});

	test('a definer on only one side of a plain view is a change', () => {
		const onlyProd = (database: string): string => (database === 'prod' ? definer(database) : '');
		const diff = compareView(onlyProd, 'id > 1', 'id > 1');

		expect(diff.status).toBe('changed');
		expect(changesOf(diff)).toEqual(['definition']);
	});

	describe('materialized views', () => {
		type Shape = (database: string, security: string) => string;

		const query = (database: string): string => `SELECT id FROM ${database}.events`;
		const shapes: [name: string, shape: Shape][] = [
			['with TO', (db, security) => `TO ${db}.target (\`id\` UInt64)${security} AS ${query(db)}`],
			[
				'without TO',
				(db, security) =>
					`(\`id\` UInt64) ENGINE = MergeTree ORDER BY id SETTINGS index_granularity = 8192${security} AS ${query(db)}`,
			],
			[
				'refreshable',
				(db, security) => `REFRESH EVERY 1 HOUR TO ${db}.target (\`id\` UInt64)${security} AS ${query(db)}`,
			],
			[
				'with a comment',
				(db, security) => `TO ${db}.target (\`id\` UInt64)${security} AS ${query(db)} COMMENT 'daily'`,
			],
		];

		const compareSecurity = (shape: Shape, base: string, target: string): ObjectDiff => {
			const view = (database: string, security: string): Partial<ChTable> => ({
				engine: 'MaterializedView',
				engineFull: '',
				createCommand: `CREATE MATERIALIZED VIEW ${database}.t ${shape(database, security)}`,
				asSelect: query(database),
				hasOwnData: false,
				sortingKey: '',
				primaryKey: '',
			});

			return compareTable(view('prod', base), view('dev', target));
		};

		const alice = ' DEFINER = alice SQL SECURITY DEFINER';

		describe.each(shapes)('%s', (_, shape) => {
			test.each([
				['only in the base', alice, ''],
				['only in the target', '', alice],
				['different', alice, ' DEFINER = bob SQL SECURITY DEFINER'],
			])('a definer %s is environment only', (__, base, target) => {
				const diff = compareSecurity(shape, base, target);

				expect(diff.status).toBe('environment');
				expect(changesOf(diff)).toEqual(['definition']);
			});

			test.each([
				['SQL SECURITY NONE against no clause', ' SQL SECURITY NONE', ''],
				['SQL SECURITY NONE against a definer', ' SQL SECURITY NONE', alice],
			])('%s is a change', (__, base, target) => {
				expect(compareSecurity(shape, base, target).status).toBe('changed');
			});
		});

		test('another change next to a missing definer is still reported', () => {
			const shape: Shape = (db, security) =>
				`TO ${db}.${db === 'prod' ? 'target' : 'other_target'} (\`id\` UInt64)${security} AS ${query(db)}`;

			expect(compareSecurity(shape, alice, '').status).toBe('changed');
		});
	});

	test.each(['definer', 'kafka_group_name', 'kafka_broker_list'])(
		'a changed sorting key on %s is a change',
		(column) => {
			const diff = compareTable({ sortingKey: `${column} = 'alice'` }, { sortingKey: `${column} = 'bob'` });

			expect(diff.status).toBe('changed');
			expect(changesOf(diff)).toContain('sortingKey');
		},
	);

	test.each(['definer', 'kafka_group_name', 'kafka_broker_list'])(
		'a changed table clause on a column named %s is a change',
		(column) => {
			const create = (database: string, value: string): Partial<ChTable> => ({
				createCommand: `CREATE TABLE ${database}.t (id UInt64) ENGINE = MergeTree ORDER BY ${column} = '${value}'`,
			});

			expect(compareTable(create('prod', 'alice'), create('dev', 'bob')).status).toBe('changed');
		},
	);

	test.each(['kafka_group_name', 'kafka_broker_list'])(
		'a different %s setting is still environment only',
		(setting) => {
			const create = (database: string): Partial<ChTable> => ({
				engine: 'Kafka',
				engineFull: `Kafka SETTINGS ${setting} = '${database}'`,
				createCommand: `CREATE TABLE ${database}.t (id UInt64) ENGINE = Kafka SETTINGS ${setting} = '${database}'`,
				sortingKey: '',
				primaryKey: '',
			});

			expect(compareTable(create('prod'), create('dev')).status).toBe('environment');
		},
	);
});

describe('columns named like the database', () => {
	const compareView = (query: (db: string) => string, columns: [name: string, type: string][]): ObjectDiff => {
		const schema = (database: string): SchemaSide => {
			const asSelect: string = query(database);

			return side(
				database,
				[
					makeTable(database, 'events'),
					makeTable(database, 'clicks'),
					makeTable(database, 'v', {
						engine: 'View',
						engineFull: '',
						createCommand: `CREATE VIEW ${database}.v AS ${asSelect}`,
						asSelect,
						hasOwnData: false,
						sortingKey: '',
						primaryKey: '',
					}),
				],
				makeColumns(database, 'events', columns),
			);
		};

		return compare(schema('analytics'), schema('analytics_dev')).objects.find(
			(object) => object.key === 'v',
		) as ObjectDiff;
	};

	const flattened: [string, string][] = [['analytics.clicks', 'Array(UInt32)']];
	const nested: [string, string][] = [['analytics', 'Nested(clicks UInt32)']];
	const tuple: [string, string][] = [['analytics', 'Tuple(clicks UInt32)']];

	test.each<[string, (db: string) => string, [string, string][]]>([
		['a flattened Nested column', (db) => `SELECT analytics.clicks FROM ${db}.events`, flattened],
		['an unflattened Nested column', (db) => `SELECT analytics.clicks FROM ${db}.events`, nested],
		['a Tuple column', (db) => `SELECT analytics.clicks FROM ${db}.events`, tuple],
		['a later item of the select list', (db) => `SELECT id, analytics.clicks FROM ${db}.events`, flattened],
		['ARRAY JOIN', (db) => `SELECT c FROM ${db}.events ARRAY JOIN analytics.clicks AS c`, flattened],
		['LEFT ARRAY JOIN', (db) => `SELECT c FROM ${db}.events LEFT ARRAY JOIN analytics.clicks AS c`, flattened],
		['a subcolumn', (db) => `SELECT analytics.clicks.size0 FROM ${db}.events`, flattened],
	])('%s is the same on both sides', (_, query, columns) => {
		expect(compareView(query, columns).status).toBe('same');
	});

	test.each<[string, (db: string) => string]>([
		['FROM', (db) => `SELECT id FROM ${db}.clicks`],
		['JOIN', (db) => `SELECT id FROM ${db}.events INNER JOIN ${db}.clicks USING (id)`],
		['IN', (db) => `SELECT id FROM ${db}.events WHERE id IN ${db}.events`],
	])('a table after %s is still qualified by the database', (_, query) => {
		expect(compareView(query, flattened).status).toBe('same');
	});
});

describe('aliases named like the database', () => {
	const compareView = (base: (db: string) => string, target: (db: string) => string = base): ObjectDiff => {
		const schema = (database: string, query: (db: string) => string): SchemaSide => {
			const asSelect: string = query(database);

			return side(database, [
				makeTable(database, 'events'),
				makeTable(database, 'id'),
				makeTable(database, 'v', {
					engine: 'View',
					engineFull: '',
					createCommand: `CREATE VIEW ${database}.v (\`id\` UInt64) AS ${asSelect}`,
					asSelect,
					hasOwnData: false,
					sortingKey: '',
					primaryKey: '',
				}),
			]);
		};

		return compare(schema('analytics', base), schema('analytics_dev', target)).objects.find(
			(object) => object.key === 'v',
		) as ObjectDiff;
	};

	test.each<[string, (db: string) => string]>([
		['a table alias', (db) => `SELECT analytics.id FROM ${db}.events AS analytics`],
		['a quoted table alias', (db) => `SELECT analytics.id FROM ${db}.events AS \`analytics\``],
		['a subquery alias', (db) => `SELECT analytics.id FROM (SELECT id FROM ${db}.events) AS analytics`],
		[
			'a join alias',
			(db) => `SELECT e.id FROM ${db}.events AS e INNER JOIN ${db}.events AS analytics ON e.id = analytics.id`,
		],
		['a CTE', (db) => `WITH analytics AS (SELECT id FROM ${db}.events) SELECT analytics.id FROM analytics`],
		[
			'a second CTE',
			(db) => `WITH a AS (SELECT 1), analytics AS (SELECT id FROM ${db}.events) SELECT analytics.id FROM analytics`,
		],
	])('a column qualified by %s is the same on both sides', (_, query) => {
		expect(compareView(query).status).toBe('same');
	});

	test('a table is still qualified by the database next to such an alias', () => {
		expect(
			compareView((db) => `SELECT analytics.id FROM ${db}.events AS analytics JOIN ${db}.id USING (id)`).status,
		).toBe('same');
	});

	test('a change to a column qualified by the alias is a query change', () => {
		const diff = compareView(
			(db) => `SELECT analytics.id FROM ${db}.events AS analytics`,
			(db) => `SELECT analytics.ts FROM ${db}.events AS analytics`,
		);

		expect(changesOf(diff)).toEqual(['query']);
	});
});
