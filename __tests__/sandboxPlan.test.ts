import { SchemaModel } from '../app/schema/SchemaModel';
import { readDefinition } from '../app/schema/definition';
import { quoteString } from '../app/schema/parser';
import type { ChColumn } from '../app/db/columns';
import type { ChTable } from '../app/db/tables';
import { findLoopingViews, planSandbox, type SandboxPlan, type SandboxTarget } from '../app/sandbox/plan';
import { selectSandboxObjects } from '../app/sandbox/selection';

const id = '1797781524_91ade9cf';

const target: SandboxTarget = {
	id,
	database: 'box',
	connectionSettings: { url: 'http://localhost:8123', username: 'sandbox', password: "p'w" },
	supportsRowIds: true,
	supportsProjectionDeletes: true,
	replaceLogTables: true,
	replaceMemoryTables: true,
	reservesTableNameColumns: false,
	allowsTimeSeries: false,
	timeSeriesSetting: 'enable_time_series_table',
	customFunctions: [
		{ name: 'leakScript', origin: 'ExecutableUserDefined', createCommand: '' },
		{
			name: 'leakDict',
			origin: 'SQLUserDefined',
			createCommand: "CREATE FUNCTION leakDict AS x -> dictGet('priv.d', 'v', x)",
		},
	],
	permissions: {
		allowComputedNames: false,
		allowUnsafeSqlFunctions: false,
		allowExecutableFunctions: false,
		allowWebAssemblyFunctions: false,
		allowFileFunctions: false,
		allowAiFunctions: false,
		allowSerialIds: false,
	},
};

const nameOf = (kind: string, name: string): string => `\`box\`.\`chflow_sandbox_${id}_${kind}_d:${name}\``;

const makeObject = (name: string, engine: string, overrides: Partial<ChTable>): ChTable => ({
	database: 'd',
	name,
	uuid: `uuid-${name}`,
	engine,
	engineFull: '',
	createCommand: '',
	asSelect: null,
	hasOwnData: true,
	hasStats: true,
	partitionKey: '',
	sortingKey: '',
	primaryKey: '',
	samplingKey: '',
	...overrides,
});

const table = (name: string, engineFull = 'MergeTree ORDER BY id', columns = '`id` UInt64'): ChTable =>
	makeObject(name, (engineFull.match(/^\w+/) as RegExpMatchArray)[0], {
		engineFull,
		createCommand: `CREATE TABLE d.${name} (${columns}) ENGINE = ${engineFull}`,
	});

const matView = (name: string, to: string, asSelect: string, refresh = ''): ChTable =>
	makeObject(name, 'MaterializedView', {
		createCommand: `CREATE MATERIALIZED VIEW d.${name}${refresh} TO ${to} (\`id\` UInt64) AS ${asSelect}`,
		asSelect,
	});

const view = (name: string, asSelect: string): ChTable =>
	makeObject(name, 'View', { createCommand: `CREATE VIEW d.${name} (\`id\` UInt64) AS ${asSelect}`, asSelect });

const dictionary: ChTable = makeObject('dict', 'Dictionary', {
	createCommand:
		"CREATE DICTIONARY d.dict (`id` UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(DB 'd' TABLE 'feed' USER 'u' PASSWORD '[HIDDEN]')) LIFETIME(MIN 60 MAX 120) LAYOUT(FLAT())",
});

const plan = (
	objects: ChTable[],
	start: string,
	overrides: Partial<SandboxTarget> = {},
	columnNames: string[] = ['id'],
): SandboxPlan => {
	const columns: ChColumn[] = objects.flatMap((object) =>
		columnNames.map((name, index) => ({
			database: object.database,
			table: object.name,
			name,
			type: 'UInt64',
			position: index + 1,
			defaultKind: '',
			defaultExpression: '',
		})),
	);
	const model = new SchemaModel(objects, columns);
	const selection = selectSandboxObjects(model);

	return planSandbox(model, selection, selection.lineages.get(`d.${start}`) as string[], { ...target, ...overrides });
};

const statementOf = (result: SandboxPlan, kind: string, name: string): string | null | undefined =>
	result.steps.find((step) => step.kind === kind && step.object === `d.${name}`)?.statement;

const innerTable = (name: string, engineFull = 'MergeTree ORDER BY id'): ChTable => ({
	...table(name, engineFull),
	createCommand: `CREATE TABLE d.\`${name}\` (\`id\` UInt64) ENGINE = ${engineFull}`,
});

const rowIds = 'enable_block_number_column = 1, enable_block_offset_column = 1';

describe('tables', () => {
	const planTable = (engineFull: string, columns?: string): string =>
		statementOf(plan([table('t', engineFull, columns), view('v', 'SELECT id FROM d.t')], 't'), 'table', 't') as string;

	test('a replicated table becomes a local one without expiry', () => {
		expect(planTable("ReplicatedMergeTree('/p', '{replica}') ORDER BY id TTL d SETTINGS storage_policy = 'x'")).toBe(
			`CREATE TABLE ${nameOf('table', 't')} (\`id\` UInt64) ENGINE = MergeTree ORDER BY id SETTINGS ${rowIds}`,
		);
	});

	test.each(['Null', 'Set', 'Join(ANY, LEFT, id)'])('%s keeps its engine', (engine) => {
		expect(planTable(engine)).toContain(`ENGINE = ${engine}`);
	});

	test.each(["Kafka('h', 't', 'g', 'f')", "PostgreSQL('h', 'd', 't', 'u', 'p')"])(
		'%s becomes a plain table that touches no outside system',
		(engine) => {
			expect(planTable(engine)).toContain(`ENGINE = MergeTree ORDER BY tuple() SETTINGS ${rowIds}`);
		},
	);

	test.each([
		['rebuilds them on deletes', true, ` SETTINGS ${rowIds}, lightweight_mutation_projection_mode = 'rebuild'`],
		['gets no row ids where the server cannot delete from it', false, ''],
	])('a table with projections keeps them and %s', (_, supportsProjectionDeletes, settings) => {
		const columns = '`id` UInt64, PROJECTION p (SELECT id, count() GROUP BY id)';
		const result: SandboxPlan = plan(
			[table('t', 'MergeTree ORDER BY id', columns), view('v', 'SELECT id FROM d.t')],
			't',
			{ supportsProjectionDeletes },
		);

		expect(statementOf(result, 'table', 't')).toBe(
			`CREATE TABLE ${nameOf('table', 't')} (${columns}) ENGINE = MergeTree ORDER BY id${settings}`,
		);
	});

	describe('Memory and Log tables', () => {
		const planEngine = (engineFull: string, overrides: Partial<SandboxTarget> = {}): SandboxPlan =>
			plan([table('t', engineFull), view('v', 'SELECT id FROM d.t')], 't', overrides);

		test.each(['Memory', 'Log', 'TinyLog', 'StripeLog'])('%s is replaced with a warning that says why', (engine) => {
			const result = planEngine(engine);

			expect(statementOf(result, 'table', 't')).toContain(`ENGINE = MergeTree ORDER BY tuple() SETTINGS ${rowIds}`);
			expect(result.engines.get('d.t')).toBe('MergeTree');
			expect(result.warnings.get('d.t')).toBe(
				`Not the real behavior. In production this is a ${engine} table, whose rows cannot be deleted one by one. ` +
					'Here it is a MergeTree table, so that you can delete single rows. Views read the same rows from both.',
			);
		});

		test('a replaced Memory table says that its limit is not applied', () => {
			expect(planEngine('Memory SETTINGS max_rows_to_keep = 100').warnings.get('d.t')).toContain(
				'keeps only its newest rows',
			);
		});

		test.each<[string, Partial<SandboxTarget>]>([
			['Memory', { replaceMemoryTables: false }],
			['Memory SETTINGS max_rows_to_keep = 100', { replaceMemoryTables: false }],
			['TinyLog', { replaceLogTables: false }],
			['Memory', { supportsRowIds: false }],
			['Log', { supportsRowIds: false }],
		])('%s is kept with %p', (engine, overrides) => {
			const result = planEngine(engine, overrides);

			expect(statementOf(result, 'table', 't')).toMatch(new RegExp(`ENGINE = ${engine}$`));
			expect(result.warnings.size + result.notes.size + result.engines.size).toBe(0);
		});

		test('each option applies only to its own engines', () => {
			expect(planEngine('Memory', { replaceLogTables: false }).engines.get('d.t')).toBe('MergeTree');
			expect(planEngine('Log', { replaceMemoryTables: false }).engines.get('d.t')).toBe('MergeTree');
		});
	});

	test('a copy says what was changed in it', () => {
		const changed = plan(
			[
				table('t', "ReplicatedMergeTree('/p', '{replica}') ORDER BY id TTL d SETTINGS storage_policy = 'x'"),
				view('v', 'SELECT id FROM d.t'),
			],
			't',
		);
		const kept = plan([table('t'), view('v', 'SELECT id FROM d.t')], 't');

		expect(changed.engines.get('d.t')).toBe('MergeTree');
		expect(changed.notes.get('d.t')).toBe(
			'The copy is not replicated. Its TTL is removed, so ClickHouse does not delete or move rows while you test. ' +
				'It is stored on the default disk, not with its storage policy.',
		);
		expect(kept.engines.size + kept.warnings.size + kept.notes.size).toBe(0);
		expect(changed.warnings.size).toBe(0);
	});

	test('row ids are not asked for when the server does not know them', () => {
		const result = plan([table('t'), view('v', 'SELECT id FROM d.t')], 't', { supportsRowIds: false });

		expect(statementOf(result, 'table', 't')).toMatch(/ENGINE = MergeTree ORDER BY id$/);
	});

	test('a Kafka stand-in gets the virtual columns that views read', () => {
		const result = plan(
			[table('q', "Kafka('h', 't', 'g', 'f')"), table('out'), matView('mv', 'd.out', 'SELECT _offset AS id FROM d.q')],
			'q',
		);

		expect(statementOf(result, 'table', 'q')).toContain(
			"(`id` UInt64, `_offset` UInt64 MATERIALIZED defaultValueOfTypeName('UInt64'))",
		);
	});

	describe('virtual columns', () => {
		const kafka: ChTable = table('q', "Kafka('h', 't', 'g', 'f')");

		const virtualColumnsOf = (result: SandboxPlan, name: string): string[] =>
			Array.from(
				statementOf(result, 'table', name)?.matchAll(/`(\w+)` [^`]+ MATERIALIZED/g) ?? [],
				(match) => match[1],
			);

		test.each(["PostgreSQL('h', 'd', 't', 'u', 'p')", "URL('http://h/x', 'CSV')", "Distributed('c', 'other', 'x')"])(
			'of a queue are not added to %s that the same view reads',
			(engine) => {
				const query = 'SELECT q.id AS id, _timestamp FROM d.q AS q JOIN d.ext AS e ON q.id = e.id';
				const result = plan([kafka, table('ext', engine), table('out'), matView('mv', 'd.out', query)], 'q');

				expect(virtualColumnsOf(result, 'q')).toEqual(['_timestamp']);
				expect(virtualColumnsOf(result, 'ext')).toEqual([]);
				expect(result.warnings.get('d.ext')).not.toContain('default value');
			},
		);

		test('are not added for a column of the same name in another table', () => {
			const result = plan(
				[
					kafka,
					table('out', undefined, '`id` UInt64, `_timestamp` DateTime'),
					table('last'),
					matView('fill', 'd.out', 'SELECT id FROM d.q'),
					matView('filter', 'd.last', 'SELECT id FROM d.out WHERE _timestamp > 0'),
				],
				'q',
			);

			expect(virtualColumnsOf(result, 'q')).toEqual([]);
		});

		test('are added when a view reads them through a Distributed table', () => {
			const result = plan(
				[
					table('files', "S3('http://h/x', 'CSV')"),
					table('all', "Distributed('c', 'd', 'files')"),
					view('v', 'SELECT id, _path FROM d.all'),
				],
				'files',
			);

			expect(virtualColumnsOf(result, 'files')).toEqual(['_path']);
		});

		test.each([
			["URL('http://h/x', 'CSV')", ['_path', '_etag', '_headers']],
			["S3('http://h/x', 'CSV')", ['_path', '_etag']],
		])('of %s are the ones that it has', (engine, expected) => {
			const result = plan([table('t', engine), view('v', 'SELECT id, _path, _etag, _headers, _topic FROM d.t')], 't');

			expect(virtualColumnsOf(result, 't')).toEqual(expected);
		});

		test('have the type that their engine gives them', () => {
			const result = plan(
				[
					table('q', 'RabbitMQ SETTINGS x = 1'),
					table('out'),
					matView('mv', 'd.out', 'SELECT _timestamp AS id FROM d.q'),
				],
				'q',
			);

			expect(statementOf(result, 'table', 'q')).toContain('`_timestamp` UInt64 MATERIALIZED');
		});

		describe('of a Distributed table', () => {
			const all: ChTable = table('all', "Distributed('c', 'd', 'local')");
			const byShard: ChTable = view('v', 'SELECT id, _shard_num FROM d.all');

			test('are added to the copy of its local table, after everything that the table declares', () => {
				const local: ChTable = table('local', undefined, '`id` UInt64, INDEX i id TYPE minmax');
				const result = plan([local, all, byShard], 'local');

				expect(statementOf(result, 'table', 'local')).toContain(
					"(`id` UInt64, INDEX i id TYPE minmax, `_shard_num` UInt32 MATERIALIZED defaultValueOfTypeName('UInt32'))",
				);
				expect(result.notes.get('d.local')).toMatch(/^The real table has no column _shard_num\./);
				expect(result.warnings.has('d.local')).toBe(false);
				expect(result.warnings.get('d.all')).toContain('_shard_num is 0 here unless you fill it.');
			});

			test('are not added for a view that reads the local table itself', () => {
				const result = plan(
					[
						table('local'),
						all,
						view('v', 'SELECT id FROM d.all'),
						view('w', 'SELECT id, 1 AS _shard_num FROM d.local'),
					],
					'local',
				);

				expect(virtualColumnsOf(result, 'local')).toEqual([]);
				expect(result.notes.has('d.local')).toBe(false);
				expect(result.warnings.has('d.local')).toBe(false);
				expect(result.warnings.get('d.all')).not.toContain('_shard_num');
			});

			test('are added once when its local table is not loaded, also under another Distributed table', () => {
				const result = plan(
					[table('all', "Distributed('c', 'other', 'x')"), table('outer', "Distributed('c', 'd', 'all')"), byShard],
					'all',
				);

				expect(virtualColumnsOf(result, 'all')).toEqual(['_shard_num']);
				expect(result.warnings.get('d.all')).toContain('_shard_num is 0 here unless you fill it.');
			});

			test('are not added to a table with the Dictionary engine, which ClickHouse could not read then', () => {
				const result = plan([dictionary, table('local', "Dictionary('d.dict')"), all, byShard], 'local');

				expect(virtualColumnsOf(result, 'local')).toEqual([]);
			});

			test('come next to those of the table below it', () => {
				const result = plan(
					[table('local', "Merge('d', '^x')"), all, view('v', 'SELECT id, _shard_num, _table FROM d.all')],
					'local',
				);

				expect(virtualColumnsOf(result, 'local')).toEqual(['_table', '_shard_num']);
			});
		});

		describe('with the name of a table', () => {
			const merged: ChTable = table('t', "Merge('d', '^x')");
			const byTable: ChTable = view('v', 'SELECT id, _table FROM d.t');
			const sandboxNames = 'Views that read _table from it get names from the sandbox, not the real ones.';

			test('are added to the copy of a Merge table', () => {
				const result = plan([merged, byTable], 't');

				expect(statementOf(result, 'table', 't')).toContain('`_table` LowCardinality(String) MATERIALIZED');
				expect(result.warnings.get('d.t')).toContain(
					'In production Merge fills _table itself. Here it has a default value, such as 0 or an empty string, unless you set it.',
				);
				expect(result.warnings.get('d.t')).not.toContain(sandboxNames);
			});

			test('are named together in one warning', () => {
				const result = plan([merged, view('v', 'SELECT id, _table, _database FROM d.t')], 't');

				expect(result.warnings.get('d.t')).toContain(
					'In production Merge fills _table and _database itself. Here they have default values, such as 0 or an empty string, unless you set them.',
				);
			});

			test('are not added when the server reserves them, and the copy warns about it', () => {
				const result = plan([merged, byTable], 't', { reservesTableNameColumns: true });

				expect(virtualColumnsOf(result, 't')).toEqual([]);
				expect(result.warnings.get('d.t')).toContain(`${sandboxNames} This server reserves these column names`);
				expect(result.warnings.get('d.t')).toContain('allow_reserved_column_names');
			});

			test('are never added to other tables, whose copies warn about them', () => {
				const result = plan([table('t'), byTable], 't');

				expect(virtualColumnsOf(result, 't')).toEqual([]);
				expect(result.warnings.get('d.t')).toBe(sandboxNames);
			});
		});
	});

	test('a column default that uses a dictionary is created after it', () => {
		const result = plan(
			[
				table('t', undefined, "`id` UInt64 DEFAULT dictGet('d.dict', 'id', 1)"),
				dictionary,
				view('v', "SELECT dictGet('d.dict', 'id', id) AS id FROM d.t"),
			],
			't',
		);

		expect(statementOf(result, 'table', 't')).toContain(`dictGet('box.chflow_sandbox_${id}_dictionary_d:dict'`);
		expect(result.steps.map((step) => step.kind)).toEqual(['source', 'dictionary', 'table', 'view']);
	});
});

describe('a replaced object warns that it does not behave as in production', () => {
	const kafka = "Kafka('h', 't', 'g', 'f')";
	const warningOf = (result: SandboxPlan, name: string): string | undefined => result.warnings.get(`d.${name}`);

	test('a queue that views read', () => {
		const result = plan(
			[table('q', kafka), table('out'), matView('mv', 'd.out', 'SELECT _offset AS id FROM d.q')],
			'q',
		);

		expect(result.engines.get('d.q')).toBe('MergeTree');
		expect(warningOf(result, 'q')).toBe(
			'Not the real behavior. In production this Kafka table reads messages, and reading it here would take them away from other readers. ' +
				'Here it is a MergeTree table that you fill, and views read your rows instead of the messages. ' +
				'In production Kafka fills _offset itself. Here it has a default value, such as 0 or an empty string, unless you set it.',
		);
	});

	test('a queue that views write to', () => {
		const result = plan([table('a'), table('q', kafka), matView('mv', 'd.q', 'SELECT id FROM d.a')], 'a');

		expect(warningOf(result, 'q')).toBe(
			'Not the real behavior. In production this Kafka table sends the rows written to it as messages. ' +
				'Here they stay in a MergeTree table, so you can see what would be sent.',
		);
	});

	test('a queue that views write to and read', () => {
		const result = plan(
			[
				table('a'),
				table('q', kafka),
				table('out'),
				matView('produce', 'd.q', 'SELECT id FROM d.a'),
				matView('consume', 'd.out', 'SELECT id FROM d.q'),
			],
			'a',
		);

		expect(warningOf(result, 'q')).toBe(
			'Not the real behavior. In production this Kafka table sends the rows written to it as messages, and reads messages. ' +
				'Here it is a MergeTree table: views read the rows written or put here instead of the messages.',
		);
	});

	test('an external table that views read', () => {
		const result = plan([table('t', "PostgreSQL('h', 'd', 't', 'u', 'p')"), view('v', 'SELECT id FROM d.t')], 't');

		expect(result.engines.get('d.t')).toBe('MergeTree');
		expect(warningOf(result, 't')).toBe(
			'Not the real behavior. In production this PostgreSQL table reads its rows from outside the sandbox. ' +
				'Here it is a MergeTree table that you fill, and views read your rows instead.',
		);
	});

	test('a TimeSeries table and its inner tables', () => {
		const inner = '.inner_id.samples.uuid-ts';
		const result = plan([table('ts', 'TimeSeries SETTINGS version = 11'), innerTable(inner)], 'ts');

		expect(result.engines.get('d.ts')).toBe('MergeTree');
		expect(warningOf(result, 'ts')).toBe(
			'Not the real behavior. In production this TimeSeries table splits the rows written to it between other tables, and reads them back from there. ' +
				'Here it is a MergeTree table that keeps the rows itself, so they do not reach those tables, and you cannot see how they would be stored. ' +
				'To get a real TimeSeries table here, which fills its inner tables, set enable_time_series_table to 1 in clickhouseSettings of sandboxConfig.',
		);
		expect(warningOf(result, inner)).toBe(
			'Not the real behavior. In production d.ts fills this table. Here nothing writes into it: put rows here yourself, or import them.',
		);
	});

	test('the inner table of a view, which the view fills, has no warning', () => {
		const inner = '.inner_id.uuid-mv';
		const mv = makeObject('mv', 'MaterializedView', {
			createCommand: 'CREATE MATERIALIZED VIEW d.mv (`id` UInt64) ENGINE = MergeTree ORDER BY id AS SELECT id FROM d.a',
			asSelect: 'SELECT id FROM d.a',
		});
		const result = plan([table('a'), mv, table(inner)], 'a');

		expect(warningOf(result, inner)).toBeUndefined();
	});

	test('an external table that views write to', () => {
		const result = plan([table('a'), table('f', "File('CSV')"), matView('mv', 'd.f', 'SELECT id FROM d.a')], 'a');

		expect(warningOf(result, 'f')).toBe(
			'Not the real behavior. In production this File table writes the rows it receives outside the sandbox. ' +
				'Here they stay in a MergeTree table, so you can see what would be written.',
		);
	});

	test('an external table that views write to and read', () => {
		const result = plan(
			[
				table('a'),
				table('f', "File('CSV')"),
				table('out'),
				matView('write', 'd.f', 'SELECT id FROM d.a'),
				matView('read', 'd.out', 'SELECT id FROM d.f'),
			],
			'a',
		);

		expect(warningOf(result, 'f')).toBe(
			'Not the real behavior. In production this File table reads and writes its rows outside the sandbox. ' +
				'Here it is a MergeTree table: views read the rows written or put here.',
		);
	});

	test('a Distributed table over a local table that is not loaded', () => {
		const result = plan([table('all', "Distributed('c', 'other', 'local')"), view('v', 'SELECT id FROM d.all')], 'all');

		expect(warningOf(result, 'all')).toBe(
			'Not the real behavior. In production this Distributed table spreads rows over the shards of a cluster, into other.local, ' +
				'which ch-flow has not loaded. Here it is a MergeTree table that keeps all rows in one place.',
		);
	});

	describe('a Buffer table', () => {
		const buffer = (name: string, to: string): ChTable =>
			table(name, `Buffer('d', '${to}', 1, 10, 100, 10000, 1000000, 10000000, 100000000)`);
		const reader: ChTable = view('v', 'SELECT id FROM d.queue');

		test('that passes its rows on at once', () => {
			const result = plan([buffer('queue', 'orders'), table('orders')], 'queue');

			expect(result.steps.map((step) => step.object)).toEqual(['d.orders', 'd.queue']);
			expect(result.engines.has('d.queue')).toBe(false);
			expect(warningOf(result, 'queue')).toBe(
				'Not the real behavior. In production this Buffer table keeps rows in memory and writes them into d.orders later. ' +
					'Here it passes them on at once, so d.orders and the views that read it get them right away. ' +
					'The rows shown here are those of d.orders.',
			);
		});

		test('whose target is not loaded', () => {
			expect(warningOf(plan([buffer('queue', 'gone'), reader], 'queue'), 'queue')).toBe(
				'Not the real behavior. In production this Buffer table keeps rows in memory and writes them into d.gone later, ' +
					'which ch-flow has not loaded. Here it is a MergeTree table that keeps them.',
			);
		});

		test('without a target', () => {
			expect(warningOf(plan([buffer('queue', ''), reader], 'queue'), 'queue')).toBe(
				'Not the real behavior. In production this Buffer table keeps rows in memory and drops them later. ' +
					'Here it is a MergeTree table that keeps them.',
			);
		});

		test('whose rows come back to it', () => {
			const result = plan([buffer('queue', 'other'), buffer('other', 'queue')], 'queue');

			expect(result.engines.get('d.queue')).toBe('MergeTree');
			expect(warningOf(result, 'queue')).toMatch(/writes them into d\.other later, from where they come back to it\./);
		});

		test('that writes into an external table', () => {
			const result = plan([buffer('queue', 'sink'), table('sink', "File('CSV')")], 'queue');

			expect(warningOf(result, 'sink')).toMatch(/this File table writes the rows it receives outside the sandbox\./);
		});
	});

	test('a table with the Dictionary engine over a dictionary that is not loaded', () => {
		const result = plan([table('dt', "Dictionary('other.dict')"), view('v', 'SELECT id FROM d.dt')], 'dt');

		expect(warningOf(result, 'dt')).toBe(
			'Not the real behavior. In production this Dictionary table shows the rows of the dictionary other.dict, ' +
				'which ch-flow has not loaded. Here it is a MergeTree table that you fill.',
		);
	});

	describe('a Distributed table over a local table of the sandbox', () => {
		const local: ChTable = table('local');
		const all: ChTable = table('all', "Distributed('c', 'd', 'local')");

		test('shows the copy of the local table', () => {
			const result = plan([local, all], 'all');

			expect(result.steps.map((step) => step.object)).toEqual(['d.local']);
			expect(result.engines.get('d.all')).toBe('MergeTree');
			expect(warningOf(result, 'all')).toBe(
				'Not the real behavior. In production this Distributed table spreads rows over the shards of a cluster. ' +
					'The sandbox has no shards: reads and writes go to the copy of d.local, whose rows are shown here.',
			);
		});

		test('says nothing about a materialized view that writes back into the local table, which loops here', () => {
			const result = plan([local, all, matView('mv', 'd.local', 'SELECT id FROM d.all')], 'all');

			expect(warningOf(result, 'all')).not.toMatch(/Materialized views/);
		});

		test('says that its materialized views also run on rows that go into the local table', () => {
			const result = plan([local, all, table('out'), matView('mv', 'd.out', 'SELECT id FROM d.all')], 'all');

			expect(warningOf(result, 'all')).toMatch(
				/Materialized views of this table are attached to that copy, so they also run when rows go into d\.local directly\.$/,
			);
		});
	});

	test('but not a copy, nor a dictionary that loads from a copy', () => {
		const result = plan(
			[
				table('t', "ReplicatedMergeTree('/p', '{replica}') ORDER BY id"),
				table('feed'),
				dictionary,
				view('v', "SELECT dictGet('d.dict', 'id', id) AS id FROM d.t"),
			],
			't',
		);

		expect(result.notes.has('d.t')).toBe(true);
		expect(result.notes.has('d.dict')).toBe(true);
		expect(result.warnings.size).toBe(0);
	});
});

describe('dictionaries', () => {
	const objects: ChTable[] = [dictionary, table('t'), view('v', "SELECT dictGet('d.dict', 'id', id) AS id FROM d.t")];

	test('read a table of the sandbox with the sandbox login', () => {
		const result = plan(objects, 't');

		expect(statementOf(result, 'source', 'dict')).toBe(
			`CREATE TABLE ${nameOf('source', 'dict')} (\`id\` UInt64) ENGINE = MergeTree ORDER BY tuple() SETTINGS ${rowIds}`,
		);
		expect(statementOf(result, 'dictionary', 'dict')).toBe(
			`CREATE DICTIONARY ${nameOf('dictionary', 'dict')} (\`id\` UInt64) PRIMARY KEY id ` +
				`SOURCE(CLICKHOUSE(USER 'sandbox' PASSWORD 'p\\'w' DB 'box' TABLE 'chflow_sandbox_${id}_source_d:dict')) ` +
				'LIFETIME(0) LAYOUT(FLAT())',
		);
	});

	const loadingFrom = (source: string, rest = 'LIFETIME(MIN 60 MAX 120) LAYOUT(FLAT())'): ChTable =>
		makeObject('dict', 'Dictionary', {
			createCommand: `CREATE DICTIONARY d.dict (\`id\` UInt64) PRIMARY KEY id SOURCE(${source}) ${rest}`,
		});

	const planWith = (source: string, rest?: string): SandboxPlan =>
		plan([table('feed'), loadingFrom(source, rest), ...objects.slice(1)], 't');

	test('load from the copy of their source table, with its condition but not its invalidate query', () => {
		const result = planWith(
			"CLICKHOUSE(DB 'd' TABLE 'feed' USER 'u' PASSWORD '[HIDDEN]' WHERE 'id > 1' INVALIDATE_QUERY 'SELECT max(id) FROM d.feed' UPDATE_FIELD 'id')",
		);

		expect(statementOf(result, 'source', 'dict')).toBeUndefined();
		expect(statementOf(result, 'dictionary', 'dict')).toContain(
			`SOURCE(CLICKHOUSE(USER 'sandbox' PASSWORD 'p\\'w' DB 'box' TABLE 'chflow_sandbox_${id}_table_d:feed' WHERE 'id > 1' UPDATE_FIELD 'id'))`,
		);
		expect(result.steps.map((step) => `${step.kind} ${step.object}`).slice(0, 2)).toEqual([
			'table d.feed',
			'dictionary d.dict',
		]);
		expect(result.notes.get('d.dict')).toBe(
			'ClickHouse cannot insert into a dictionary: it loads its rows from d.feed. Put rows there, and this shows what the dictionary holds. ' +
				'In the sandbox it reloads right after every change, while in production it reloads every 60–120 s. ' +
				'There it loads only the rows whose id changed, here all of them.',
		);
	});

	test('with a condition load from the copies of the tables and dictionaries it reads', () => {
		const inner: ChTable = makeObject('inner', 'Dictionary', {
			createCommand:
				"CREATE DICTIONARY d.inner (`id` UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(DB 'd' TABLE 'inner_feed')) LAYOUT(FLAT())",
		});
		const condition = "id IN (SELECT id FROM d.allowed) AND dictHas(\\'d.inner\\', id)";
		const result: SandboxPlan = plan(
			[
				table('feed'),
				loadingFrom(`CLICKHOUSE(DB 'd' TABLE 'feed' WHERE '${condition}')`),
				inner,
				table('inner_feed'),
				table('allowed'),
			],
			'feed',
		);
		const steps: string[] = result.steps.map((step) => `${step.kind} ${step.object}`);

		expect(statementOf(result, 'source', 'dict')).toBeUndefined();
		expect(statementOf(result, 'dictionary', 'dict')).toContain(
			`TABLE 'chflow_sandbox_${id}_table_d:feed' WHERE 'id IN (SELECT id FROM ${nameOf('table', 'allowed')} AS \`allowed\`) AND dictHas(\\'box.chflow_sandbox_${id}_dictionary_d:inner\\', id)'`,
		);
		expect(steps.indexOf('dictionary d.inner')).toBeLessThan(steps.indexOf('dictionary d.dict'));
		expect(result.warnings.has('d.dict')).toBe(false);
	});

	const conditionOf = (condition: string, columnNames: string[] = ['id']): string | undefined => {
		const loaded: ChTable = loadingFrom(`CLICKHOUSE(DB 'd' TABLE 'feed' WHERE ${quoteString(condition)})`);
		const createCommand: string | null | undefined = statementOf(
			plan([table('feed'), loaded], 'feed', {}, columnNames),
			'dictionary',
			'dict',
		);

		return readDefinition({ database: 'box', createCommand: createCommand ?? '' }).loading?.parameters.find(
			({ name }) => name === 'WHERE',
		)?.value;
	};

	test('with a condition use the copy for the name of the table', () => {
		expect(conditionOf('feed.id > 1')).toBe(`${nameOf('table', 'feed')}.id > 1`);
	});

	test('with a condition keep a name that is also a column, because it may be an element of a Tuple', () => {
		expect(conditionOf('feed.id = 1', ['id', 'feed'])).toBe('feed.id = 1');
	});

	test('with a query do not load if an alias of another SELECT only looks like the name after IN', () => {
		const query = 'SELECT id FROM d.feed WHERE id IN ids UNION ALL SELECT n FROM (SELECT 5 AS ids, 1 AS n)';
		const loaded: ChTable = loadingFrom(`CLICKHOUSE(QUERY '${query}')`);

		expect(plan([table('feed'), loaded], 'feed').warnings.get('d.dict')).toContain(
			'Its query reads default.ids, which is not part of the sandbox.',
		);
	});

	test('with a query load from the copies of the tables it reads', () => {
		const dictionaryStatement = statementOf(
			planWith("CLICKHOUSE(QUERY 'SELECT id FROM d.feed WHERE id > 1')", 'LIFETIME(300) LAYOUT(FLAT())'),
			'dictionary',
			'dict',
		);

		expect(dictionaryStatement).toMatch(/ DB 'box' QUERY 'SELECT id FROM [^']*chflow_sandbox_\w+_table_d:feed/);
	});

	test.each([
		["CLICKHOUSE(HOST 'other' DB 'd' TABLE 'feed')", 'It loads from another server, other.'],
		["POSTGRESQL(HOST 'h' DB 'd' TABLE 'feed')", 'It loads from a POSTGRESQL source, outside ClickHouse.'],
		[
			"CLICKHOUSE(NAME 'conn' TABLE 'feed')",
			'It takes its source from the named collection conn, which ch-flow cannot read.',
		],
		["CLICKHOUSE(QUERY 'SELECT id FROM x.y')", 'Its query reads x.y, which is not part of the sandbox.'],
		[
			"CLICKHOUSE(DB 'd' TABLE 'feed' WHERE 'id IN (SELECT id FROM x.y)')",
			'Its WHERE condition reads x.y, which is not part of the sandbox.',
		],
		[
			"CLICKHOUSE(DB 'd' TABLE 'feed' WHERE 'id IN (SELECT id FROM feed)')",
			'Its WHERE condition reads default.feed, which is not part of the sandbox.',
		],
		[
			"CLICKHOUSE(DB 'd' TABLE 'feed' WHERE 'id IN (SELECT id FROM url(\\'http://x\\', CSV))')",
			'Its WHERE condition reads from the table function url(), which can reach data outside the sandbox.',
		],
	])('load from a stand-in when the source is %s', (source, reason) => {
		const result = planWith(source);

		expect(statementOf(result, 'source', 'dict')).toBeDefined();
		expect(result.warnings.get('d.dict')).toBe(
			`Not the real behavior. ${reason} Here it loads from a MergeTree table with its columns, which you fill: the rows below.`,
		);
		expect(result.notes.get('d.dict')).toMatch(/^In the sandbox it reloads right after every change/);
	});

	test.each([
		['LIFETIME(0) LAYOUT(FLAT())', 'in production it loads its rows once and does not reload them.'],
		['LIFETIME(MAX 20 MIN 10) LAYOUT(HASHED())', 'in production it reloads every 10–20 s.'],
		['LAYOUT(DIRECT())', 'It looks every key up in its source when asked'],
		['LIFETIME(5) LAYOUT(CACHE(SIZE_IN_CELLS 10))', 'It keeps only the keys that were looked up'],
	])('say how %s loads in production', (rest, description) => {
		expect(planWith("CLICKHOUSE(DB 'd' TABLE 'feed')", rest).notes.get('d.dict')).toContain(description);
	});

	test('a table with the Dictionary engine reads the copy of its dictionary', () => {
		const result = plan([...objects, table('dict_table', "Dictionary('d.dict')")], 't');

		expect(statementOf(result, 'table', 'dict_table')).toBe(
			`CREATE TABLE ${nameOf('table', 'dict_table')} (\`id\` UInt64) ENGINE = Dictionary('box.chflow_sandbox_${id}_dictionary_d:dict')`,
		);
		expect(result.steps.map((step) => step.kind).indexOf('dictionary')).toBeLessThan(
			result.steps.findIndex((step) => step.object === 'd.dict_table'),
		);
		expect(result.notes.get('d.dict_table')).toBe(
			'It has no rows of its own: it shows the rows of the dictionary d.dict.',
		);
	});

	test('are not created when the sandbox logs in with a certificate only', () => {
		const result = plan(objects, 't', {
			connectionSettings: { url: 'https://h', username: 'u', password: '', tls: { certPath: 'c', keyPath: 'k' } },
		});

		expect(result.problems.get('d.dict')).toMatch(/password/);
		expect(statementOf(result, 'dictionary', 'dict')).toBeUndefined();
	});
});

describe('views', () => {
	test('an incremental view writes to the copy of its target, and is backed by nothing else', () => {
		const result = plan([table('a'), table('b'), matView('mv', 'd.b', 'SELECT id FROM d.a')], 'a');

		expect(statementOf(result, 'view', 'mv')).toBe(
			`CREATE MATERIALIZED VIEW ${nameOf('view', 'mv')} TO ${nameOf('table', 'b')} ` +
				`(\`id\` UInt64) AS SELECT id FROM ${nameOf('table', 'a')} AS \`a\``,
		);
		expect(result.steps.filter((step) => step.object === 'd.mv').map((step) => step.kind)).toEqual(['view']);
		expect(result.problems.size + result.warnings.size + result.notes.size).toBe(0);
	});

	test('a refreshable view runs only on demand and keeps its mode', () => {
		const refresh = ' REFRESH EVERY 1 HOUR DEPENDS ON d.x APPEND';
		const result = plan([table('a'), table('b'), matView('mv', 'd.b', 'SELECT id FROM d.a', refresh)], 'a');

		expect(statementOf(result, 'view', 'mv')).toBe(
			`CREATE MATERIALIZED VIEW ${nameOf('view', 'mv')} REFRESH AFTER 10 YEAR APPEND TO ${nameOf('table', 'b')} ` +
				`(\`id\` UInt64) EMPTY AS SELECT id FROM ${nameOf('table', 'a')} AS \`a\``,
		);
		expect(result.steps.filter((step) => step.object === 'd.mv').map((step) => step.kind)).toEqual(['view']);
	});

	describe('an incremental view that reads the target of a refreshable view', () => {
		const planChain = (mode: string, next: string): SandboxPlan =>
			plan(
				[
					table('a'),
					table('b'),
					table('c'),
					table('e'),
					matView('refresh', 'd.b', 'SELECT id FROM d.a', ` REFRESH EVERY 1 HOUR${mode}`),
					matView('next', 'd.c', next),
				],
				'a',
			);

		test('warns that it does not run when that view replaces all rows', () => {
			const result = planChain('', 'SELECT id FROM d.b');

			expect(result.warnings.get('d.next')).toBe(
				'It runs only when rows are inserted into d.b. d.refresh replaces all rows of d.b each time it refreshes, ' +
					'without inserting them, so this view does not run on its result. The same happens in production.',
			);
		});

		test.each([
			['the refreshable view appends its rows', ' APPEND', 'SELECT id FROM d.b'],
			['it only joins that target', '', 'SELECT id FROM d.e JOIN d.b USING id'],
		])('says nothing when %s', (_, mode, next) => {
			expect(planChain(mode, next).warnings.has('d.next')).toBe(false);
		});
	});

	test.each(['', ' REFRESH EVERY 1 HOUR'])('a view%s whose target is not loaded is not created', (refresh) => {
		const result = plan([table('a'), matView('mv', 'other.sink', 'SELECT id FROM d.a', refresh)], 'a');

		expect(result.steps.map((step) => step.object)).toEqual(['d.a']);
		expect(result.problems.get('d.mv')).toBe(
			'It writes to other.sink, which ch-flow has not loaded, so it is not created here.',
		);
	});

	test('a view writes to the stand-in of an external target', () => {
		const result = plan(
			[table('a'), table('sink', "Kafka('h', 't', 'g', 'f')"), matView('mv', 'd.sink', 'SELECT id FROM d.a')],
			'a',
		);
		const writing = result.steps.filter((step) => step.writesTo !== undefined);

		expect(statementOf(result, 'table', 'sink')).toContain('ENGINE = MergeTree ORDER BY tuple()');
		expect(writing.map((step) => [step.kind, step.writesTo])).toEqual([['view', `chflow_sandbox_${id}_table_d:sink`]]);
		expect(result.warnings.has('d.mv')).toBe(false);
	});

	test.each([
		['its target', 'orders'],
		['the local table behind its Distributed target', 'all'],
	])('a Buffer table writes to the copy of %s', (_, to) => {
		const result = plan(
			[
				table('queue', `Buffer('d', '${to}', 1, 10, 100, 10000, 1000000, 10000000, 100000000)`),
				table('orders'),
				table('all', "Distributed('c', 'd', 'orders')"),
			],
			'queue',
		);
		const copy = `chflow_sandbox_${id}_table_d:orders`;

		expect(statementOf(result, 'table', 'queue')).toBe(
			`CREATE TABLE ${nameOf('table', 'queue')} (\`id\` UInt64) ENGINE = Buffer('box', '${copy}', 1, 0, 0, 0, 0, 0, 0)`,
		);
		expect(result.steps.find((step) => step.object === 'd.queue')).toMatchObject({ requires: [copy], writesTo: copy });
	});

	test('Distributed tables are replaced by the copy of their local table', () => {
		const result = plan(
			[
				table('a'),
				table('local'),
				table('all', "Distributed('c', 'd', 'local')"),
				matView('mv', 'd.all', 'SELECT id FROM d.a'),
				view('v', 'SELECT `all`.id FROM d.`all`'),
			],
			'a',
		);

		expect(statementOf(result, 'view', 'mv')).toContain(`TO ${nameOf('table', 'local')}`);
		expect(statementOf(result, 'view', 'v')).toContain(`SELECT \`all\`.id FROM ${nameOf('table', 'local')} AS \`all\``);
	});

	test('a view over a view is created after it', () => {
		const result = plan(
			[view('outer', 'SELECT id FROM d.inner'), view('inner', 'SELECT id FROM d.a'), table('a')],
			'a',
		);

		expect(result.steps.map((step) => step.object)).toEqual(['d.a', 'd.inner', 'd.outer']);
	});
});

describe('isolation', () => {
	const problemOf = (query: string, refresh = ''): string | undefined => {
		const result = plan([table('a'), table('b'), matView('mv', 'd.b', query, refresh)], 'b');

		expect(result.steps.some((step) => step.object === 'd.mv')).toBe(!result.problems.has('d.mv'));

		return result.problems.get('d.mv');
	};

	test('a view that reads a table outside the sandbox is not created', () => {
		expect(problemOf('SELECT id FROM d.a INNER JOIN other.t USING (id)')).toMatch(/other\.t/);
		expect(problemOf('SELECT id FROM d.a WHERE id IN (other.t)')).toMatch(/other\.t/);
		expect(problemOf("SELECT dictGet('other.dict', 'x', id) AS id FROM d.a")).toMatch(/other\.dict/);
	});

	test('a view that reads a real table through a function is not created', () => {
		expect(problemOf('SELECT in(id, other.s) AS id FROM d.a')).toMatch(/other\.s/);
		expect(problemOf("SELECT joinGet('j', 'v', id) AS id FROM d.a")).toMatch(/default\.j/);
	});

	test('a bare joinGet name is renamed to the copy of the table that the graph links', () => {
		const result = plan(
			[
				table('j', 'Join(ANY, LEFT, id)'),
				table('a'),
				table('b'),
				matView('mv', 'd.b', "SELECT joinGet('j', 'id', id) AS id FROM d.a"),
			],
			'a',
		);

		expect(statementOf(result, 'view', 'mv')).toContain('_table_d:j');
		expect(result.problems.size).toBe(0);
	});

	test('a column named join does not hide the table that follows it', () => {
		const result = plan([table('a'), table('b'), matView('mv', 'd.b', 'SELECT id, join FROM d.a')], 'b');

		expect(statementOf(result, 'view', 'mv')).toContain(`FROM ${nameOf('table', 'a')} AS \`a\``);
	});

	test.each(['url', 's3', 'remote', 'cluster', 'merge', 'postgresql'])(
		'a view that reads through %s() is not created',
		(name) => {
			expect(problemOf(`SELECT id FROM d.a INNER JOIN ${name}('x', 'y') AS r ON r.id = a.id`)).toMatch(`${name}()`);
		},
	);

	test('no view is attached to a system table that receives real rows', () => {
		expect(problemOf('SELECT 1 AS id FROM system.query_log')).toMatch(/system\.query_log/);
		expect(problemOf('SELECT 1 AS id FROM system.one')).toMatch(/no table/);
	});

	test('constant system tables may be joined, and refreshable views may read any system table', () => {
		expect(problemOf('SELECT id FROM d.a INNER JOIN system.one AS o ON o.dummy = a.id')).toBeUndefined();
		expect(problemOf('SELECT 1 AS id FROM system.tables', ' REFRESH EVERY 1 HOUR')).toBeUndefined();
		expect(problemOf('SELECT 1 AS id FROM System.tables', ' REFRESH EVERY 1 HOUR')).toMatch(/System\.tables/);
	});

	test('every statement creates an object of this sandbox', () => {
		const result = plan(
			[table('a'), table('b'), dictionary, matView('mv', 'd.b', "SELECT dictGet('d.dict', 'id', id) AS id FROM d.a")],
			'a',
		);

		result.steps.forEach((step) => {
			expect(step.statement).toMatch(/^CREATE (?:TABLE|DICTIONARY|VIEW|MATERIALIZED VIEW) `box`\.`chflow_sandbox_/);
		});
	});
});

describe('a view that reads a view with parameters', () => {
	const pv: ChTable = {
		...view('pv', ''),
		createCommand: 'CREATE VIEW d.pv AS SELECT id FROM d.a WHERE id > {min:UInt32}',
	};
	const planReader = (query: string): SandboxPlan => plan([table('a'), pv, view('v', query)], 'a');

	test('is created with the copy of that view', () => {
		const statement = statementOf(planReader('SELECT pv.id FROM `d.pv`(min = 1) WHERE d.pv.id > 2'), 'view', 'v');

		expect(statement).toMatch(
			/^CREATE VIEW \S+ AS SELECT pv\.id FROM `\w+`\.`[\w:]+`\(min = 1\) AS `pv` WHERE `pv`\.id > 2$/,
		);
	});

	test('is not created if the server hides the values', () => {
		const result: SandboxPlan = planReader("SELECT id FROM `d`.pv(min = '[HIDDEN]') AS p");

		expect(result.problems.get('d.v')).toBe(
			'It reads d.pv with parameters. ClickHouse hides their values in the definition, so it cannot be created here.',
		);
		expect(statementOf(result, 'view', 'pv')).toContain('{min:UInt32}');
	});
});

describe('expressions of a table that read outside the sandbox', () => {
	const planColumns = (columns: string): SandboxPlan =>
		plan([table('t', 'MergeTree ORDER BY id', columns), view('v', 'SELECT id FROM d.t')], 't');
	const columnsOf = (result: SandboxPlan): string =>
		(statementOf(result, 'table', 't') as string).split(' ENGINE = ')[0].replace(/^.*?_table_d:t` /, '');

	test.each([
		['joinGet with a bare name', "DEFAULT joinGet('j', 'v', id)"],
		['joinGet with an identifier', "MATERIALIZED joinGet(j, 'v', id)"],
		['a dictionary of another database', "DEFAULT dictGet('other.dict', 'v', id)"],
		['a dictionary of the server config', "DEFAULT dictGet('config_dict', 'v', id)"],
		['in() with a set', 'ALIAS in(id, d.s)'],
		['IN with a set', 'DEFAULT id IN (d.s)'],
		['an ephemeral value', "EPHEMERAL joinGet('d.j', 'v', id)"],
	])('%s gets the empty value of the type, with a warning', (_, expression) => {
		const keyword: string = expression.split(' ')[0];
		const result = planColumns(`\`id\` UInt64, \`x\` String ${expression} COMMENT 'c'`);

		expect(columnsOf(result)).toBe(
			`(\`id\` UInt64, \`x\` String ${keyword} defaultValueOfTypeName('String') COMMENT 'c')`,
		);
		expect(result.warnings.get('d.t')).toMatch(/column x reads .+, which is not part of the sandbox\./);
	});

	test('quotes in the type are escaped', () => {
		const result = planColumns("`id` UInt64, `x` Enum8('a' = 1) DEFAULT joinGet('j', 'v', id)");

		expect(columnsOf(result)).toContain("DEFAULT defaultValueOfTypeName('Enum8(\\'a\\' = 1)'))");
	});

	test('a constraint is left out, with a warning', () => {
		const result = planColumns('`id` UInt64, CONSTRAINT k CHECK notIn(id, d.s)');

		expect(columnsOf(result)).toBe('(`id` UInt64)');
		expect(result.warnings.get('d.t')).toMatch(/constraint k of this table reads d\.s.+rows that it would reject/);
	});

	test('expressions that read nothing outside stay as they are', () => {
		const columns =
			"`id` UInt64, `x` String DEFAULT concat('joinGet(j)', toString(id)), CONSTRAINT k CHECK id IN (1, 2)";
		const result = planColumns(columns);

		expect(columnsOf(result)).toBe(`(${columns})`);
		expect(result.warnings.has('d.t')).toBe(false);
	});

	test('a set of the sandbox is read from its copy', () => {
		const result = plan(
			[
				table('s', 'Set'),
				table('t', 'MergeTree ORDER BY id', '`id` UInt64, `x` UInt8 DEFAULT in(id, d.s)'),
				view('v', 'SELECT t.id FROM d.t INNER JOIN d.s ON s.id = t.id'),
			],
			't',
		);

		expect(statementOf(result, 'table', 't')).toContain(`DEFAULT in(id, ${nameOf('table', 's')})`);
		expect(result.warnings.has('d.t')).toBe(false);
	});
});

describe('an engine and a dictionary that read other objects', () => {
	const partitioned = (name: string): string => `MergeTree PARTITION BY dictGet('${name}', 'id', id) ORDER BY id`;

	test('a key reads the copy of a dictionary', () => {
		const result = plan([table('t', partitioned('d.dict')), dictionary, table('feed')], 't');

		expect(statementOf(result, 'table', 't')).toContain(
			`PARTITION BY dictGet('box.chflow_sandbox_${id}_dictionary_d:dict', 'id', id)`,
		);
		expect(result.steps.findIndex((step) => step.object === 'd.dict' && step.kind === 'dictionary')).toBeLessThan(
			result.steps.findIndex((step) => step.object === 'd.t'),
		);
	});

	test('a table is not created when its key reads outside the sandbox', () => {
		const result = plan([table('t', partitioned('other.dict')), view('v', 'SELECT id FROM d.t')], 't');

		expect(result.problems.get('d.t')).toBe('Its engine reads other.dict, which is not part of the sandbox.');
		expect(result.steps.some((step) => step.object === 'd.t')).toBe(false);
	});

	const dictionaryWith = (attribute: string, source = "DB 'd' TABLE 'feed'"): ChTable =>
		makeObject('dict', 'Dictionary', {
			createCommand: `CREATE DICTIONARY d.dict (\`id\` UInt64, \`n\` UInt64 ${attribute}) PRIMARY KEY id SOURCE(CLICKHOUSE(${source})) LAYOUT(FLAT())`,
		});
	const planAttribute = (attribute: string, source?: string): SandboxPlan =>
		plan([dictionaryWith(attribute, source), table('feed'), table('allowed')], 'feed', {}, ['id', 'n']);
	const copyWith = (attribute: string): string => `(\`id\` UInt64, \`n\` UInt64 ${attribute}) PRIMARY KEY id`;

	test.each([
		["dictGet('other.dict', 'n', id)", 'reads default.other.dict'],
		["'dictGet(\\'other.dict\\', \\'n\\', id)'", 'reads other.dict'],
		["'id IN priv.t'", 'reads priv.t'],
		["'(SELECT max(id) FROM priv.t)'", 'reads priv.t'],
		['id IN (vip)', 'reads default.vip'],
		["'length(file(\\'secret.txt\\'))'", 'calls the function file(), which reads files of the server'],
	])('an attribute is left empty when its expression reads outside the sandbox: %s', (expression, reason) => {
		const result = planAttribute(`EXPRESSION ${expression}`);

		expect(result.problems.has('d.dict')).toBe(false);
		expect(result.warnings.get('d.dict')).toContain(
			`Not the real behavior. The EXPRESSION of attribute n ${reason.replace('default.other', 'other')}`,
		);
		expect(result.warnings.get('d.dict')).toMatch(
			/Here such an attribute always has the empty value of its type, such as 0 or an empty string\.$/,
		);
		expect(statementOf(result, 'dictionary', 'dict')).toContain(
			copyWith("EXPRESSION 'defaultValueOfTypeName(\\'UInt64\\')'"),
		);
	});

	test.each([
		['EXPRESSION id * 2', 'id * 2'],
		["EXPRESSION 'id * 2'", 'id * 2'],
		['EXPRESSION feed.id', `${nameOf('table', 'feed')}.id`],
		[
			"EXPRESSION 'id IN (SELECT id FROM d.allowed)'",
			`id IN (SELECT id FROM ${nameOf('table', 'allowed')} AS \`allowed\`)`,
		],
	])('an attribute keeps an expression that reads only the sandbox: %s', (attribute, expected) => {
		const result = planAttribute(attribute);

		expect(result.warnings.has('d.dict')).toBe(false);
		expect(statementOf(result, 'dictionary', 'dict')).toContain(copyWith(`EXPRESSION ${quoteString(expected)}`));
	});

	test.each([
		['the rows are filled by hand', "HOST 'other' DB 'd' TABLE 'feed'"],
		['a query returns the attributes', "QUERY 'SELECT id, id AS n FROM d.feed'"],
	])('an expression is removed when %s', (_, source) => {
		const result = planAttribute("EXPRESSION 'id IN priv.t'", source);

		expect(statementOf(result, 'dictionary', 'dict')).toContain(copyWith(''));
		expect(result.warnings.get('d.dict') ?? '').not.toContain('EXPRESSION');
	});
});

describe('a table function that reads one table', () => {
	const planView = (asSelect: string): SandboxPlan => plan([table('t'), view('v', asSelect)], 't');

	test('reads the copy', () => {
		expect(statementOf(planView('SELECT id FROM loop(d.t) LIMIT 3'), 'view', 'v')).toContain(
			`SELECT id FROM loop('box', 'chflow_sandbox_${id}_table_d:t') LIMIT 3`,
		);
	});

	test('is checked in both parts of viewIfPermitted', () => {
		const planElse = (other: string): SandboxPlan =>
			planView(`SELECT id FROM viewIfPermitted(SELECT id FROM d.t ELSE ${other})`);

		expect(planElse("null('id UInt64')").problems.size).toBe(0);
		expect(planElse("merge('priv', '')").problems.get('d.v')).toContain('the table function merge()');
	});

	test.each([
		[
			'SELECT id FROM d.t WHERE id IN (SELECT id FROM loop(priv.t))',
			'It reads priv.t, which is not part of the sandbox.',
		],
		[
			"SELECT id FROM d.t WHERE id IN (SELECT id FROM loop(merge('priv', '')))",
			'It reads from the table function merge(), which can reach data outside the sandbox.',
		],
	])('is refused if it reaches outside: %s', (asSelect, problem) => {
		const result: SandboxPlan = planView(asSelect);

		expect(statementOf(result, 'view', 'v')).toBeUndefined();
		expect(result.problems.get('d.v')).toBe(problem);
	});
});

describe('a name without a database', () => {
	const inDefault = (object: ChTable): ChTable => ({
		...object,
		database: 'default',
		createCommand: object.createCommand.replace(/\bd\./g, 'default.').replace("DB 'd'", "DB 'default'"),
	});
	const pv: ChTable = {
		...view('pv', ''),
		createCommand: 'CREATE VIEW d.pv AS SELECT id FROM d.feed WHERE id > {min:UInt32}',
	};
	const named: ChTable[] = [table('feed'), dictionary, pv];
	const sameNames: ChTable[] = [
		...named,
		...named.map(inDefault),
		view('bridge', "SELECT id FROM d.t, default.feed, default.pv(min = 1) WHERE dictHas('default.dict', id)"),
	];
	const copyOf = (kind: string, name: string): string => `chflow_sandbox_${id}_${kind}_d:${name}`;
	const dictionaryCopy = `'box.${copyOf('dictionary', 'dict')}'`;
	const reads: [string, string][] = [
		['SELECT id FROM d.t WHERE id IN (SELECT id FROM loop(feed))', `loop('box', '${copyOf('table', 'feed')}')`],
		['SELECT id FROM d.t WHERE id IN (SELECT id FROM pv(min = 1))', `${nameOf('view', 'pv')}(min = 1)`],
		["SELECT id FROM d.t WHERE id IN (SELECT id FROM dictionary('dict'))", `dictionary(${dictionaryCopy})`],
		["WITH 'dict' AS n SELECT dictGet(n, 'id', id) AS id FROM d.t", `dictGet(${dictionaryCopy}, 'id', id)`],
	];

	test.each(reads)('is in the database of the materialized view: %s', (asSelect, expected) => {
		[named, sameNames].forEach((objects) => {
			const result = plan([table('t'), table('b'), ...objects, matView('mv', 'd.b', asSelect)], 't');

			expect(result.problems.get('d.mv')).toBeUndefined();
			expect(statementOf(result, 'view', 'mv')).toContain(expected);
		});
	});

	test('is in the database of the table that uses it', () => {
		const columns = "`id` UInt64, `x` UInt64 DEFAULT dictGet('dict', 'id', id)";
		const engine = "MergeTree PARTITION BY dictGet('dict', 'id', id) ORDER BY id";
		const statement = statementOf(plan([table('t', engine, columns), ...sameNames], 't'), 'table', 't');

		expect(statement).toContain(`DEFAULT dictGet(${dictionaryCopy}, 'id', id)`);
		expect(statement).toContain(`PARTITION BY dictGet(${dictionaryCopy}, 'id', id)`);
	});

	test.each(["dictGet('config_dict', 'id', id)", "(SELECT any(id) FROM dictionary('config_dict'))"])(
		'may belong to a dictionary of the server config, which the sandbox does not read: %s',
		(expression) => {
			const asSelect = `SELECT ${expression} AS id FROM d.t`;
			const result = plan([table('t'), table('b'), view('v', asSelect), matView('mv', 'd.b', asSelect)], 't');

			['v', 'mv'].forEach((name) => {
				expect(statementOf(result, 'view', name)).toBeUndefined();
				expect(result.problems.get(`d.${name}`)).toBe('It reads config_dict, which is not part of the sandbox.');
			});
		},
	);
});

describe('the name of a dictionary that is not a plain string', () => {
	const planView = (asSelect: string): SandboxPlan =>
		plan([table('t'), dictionary, table('feed'), view('v', asSelect)], 't');

	test('an alias is replaced by the name of the copy', () => {
		const statement = statementOf(planView("SELECT 'd.dict' AS n, dictGet(n, 'id', id) AS id FROM d.t"), 'view', 'v');

		expect(statement).toContain(
			`SELECT 'd.dict' AS n, dictGet('box.chflow_sandbox_${id}_dictionary_d:dict', 'id', id) AS id`,
		);
	});

	test.each([
		["SELECT dictGet(concat('d.', 'dict'), 'id', id) AS id FROM d.t", "concat('d.', 'dict')"],
		["WITH concat('d.', 'dict') AS n SELECT dictHas(n, id) AS id FROM d.t", 'n'],
		["SELECT id FROM d.t WHERE id IN (SELECT id FROM dictionary(concat('d.', 'dict')))", "concat('d.', 'dict')"],
		["SELECT id FROM d.t WHERE id IN (SELECT id FROM loop(currentDatabase(), 'feed'))", 'currentDatabase()'],
	])('a view with a computed name is not created: %s', (asSelect, name) => {
		const result: SandboxPlan = planView(asSelect);

		expect(statementOf(result, 'view', 'v')).toBeUndefined();
		expect(result.problems.get('d.v')).toBe(
			`It takes the name of a dictionary or a table from ${name}, which ch-flow cannot read, so it may use one outside the sandbox. To allow it, turn on allowComputedNames in sandboxConfig.`,
		);
	});

	test('a view with a computed name is created if the config allows it', () => {
		const objects = [table('t'), view('v', "SELECT dictGet(concat('d.', 'dict'), 'id', id) AS id FROM d.t")];
		const result = plan(objects, 't', { permissions: { ...target.permissions, allowComputedNames: true } });

		expect(statementOf(result, 'view', 'v')).toContain("dictGet(concat('d.', 'dict'), 'id', id)");
		expect(result.problems.size).toBe(0);
	});

	test('a column with a computed name gets the empty value of its type', () => {
		const columns = "`id` UInt64, `x` String DEFAULT dictGet(concat('d.', 'dict'), 'x', id)";
		const result = plan([table('t', 'MergeTree ORDER BY id', columns), view('v', 'SELECT id FROM d.t')], 't');

		expect(statementOf(result, 'table', 't')).toContain("`x` String DEFAULT defaultValueOfTypeName('String')");
		expect(result.warnings.get('d.t')).toContain("takes the name of a dictionary or a table from concat('d.', 'dict')");
	});
});

describe('a function that reaches outside the sandbox', () => {
	const allowed: Partial<SandboxTarget> = {
		permissions: { ...target.permissions, allowFileFunctions: true, allowExecutableFunctions: true },
	};

	const loaded = (source: string): ChTable =>
		makeObject('loaded', 'Dictionary', {
			createCommand: `CREATE DICTIONARY d.loaded (\`id\` UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(${source})) LIFETIME(0) LAYOUT(FLAT())`,
		});

	test.each([
		"SELECT id, file('secret.txt') AS v FROM d.t",
		"SELECT id, `file`('secret.txt') AS v FROM d.t",
		'SELECT id FROM d.t WHERE leakScript(id) > 1',
		'SELECT * APPLY(leakScript) FROM d.t',
		'SELECT * APPLY leakScript FROM d.t',
		"SELECT id, arrayMap(file, ['secret.txt']) AS v FROM d.t",
		"SELECT id, arrayMap(lower | file, ['SECRET.TXT']) AS v FROM d.t",
		"SELECT id, arrayMap(file | lower | trim, ['secret.txt']) AS v FROM d.t",
		'SELECT id, arrayMap(plus(_, 1) | leakScript, [id]) AS v FROM d.t',
		"WITH f AS (SELECT file('secret.txt') AS v) SELECT id FROM d.t, f",
	])('a view is not created, and the rest is: %s', (asSelect) => {
		const objects = [table('t'), table('o'), matView('mv', 'd.o', asSelect), view('r', 'SELECT id FROM d.o')];
		const result = plan(objects, 't');

		expect(result.problems.get('d.mv')).toMatch(/^It calls the function (file|leakScript)\(\), which /);
		expect([...result.problems.keys()]).toEqual(['d.mv']);
		expect(result.steps.map((step) => step.object).sort()).toEqual(['d.o', 'd.r', 'd.t']);
		expect(plan(objects, 't', allowed).problems.size).toBe(0);
	});

	test.each([
		'SELECT id, length(file) AS n FROM d.t',
		'SELECT arraySum(file) AS n FROM d.t',
		'SELECT arrayPartialSort(file, [id]) AS n FROM d.t',
	])('a column with the name of such a function is fine: %s', (asSelect) => {
		expect(plan([table('t'), view('v', asSelect)], 't').problems.size).toBe(0);
	});

	test.each([
		[
			"QUERY 'SELECT leakDict(id) AS id FROM d.t'",
			"always reads the real data of 'priv.d', even if the sandbox has a copy",
		],
		[
			"DB 'd' TABLE 't' WHERE 'leakDict(id) > 1'",
			"always reads the real data of 'priv.d', even if the sandbox has a copy",
		],
		["QUERY 'SELECT id FROM d.t WHERE file(''a'') = ''b'''", 'reads files of the server'],
	])('a dictionary loads from an empty table: %s', (source, reason) => {
		const result = plan(
			[table('t'), loaded(source), view('v', "SELECT dictGet('d.loaded', 'id', id) AS id FROM d.t")],
			't',
		);

		expect(result.warnings.get('d.loaded')).toContain(reason);
		expect(statementOf(result, 'source', 'loaded')).toContain('CREATE TABLE');
		expect(statementOf(result, 'dictionary', 'loaded')).not.toMatch(/leakDict|file\(/);
	});

	test.each([
		['argSet(id, priv.t)', 'priv.t'],
		['argSet(id, d.t)', 'd.t'],
		['argSet(id, `priv`.`t`)', 'priv.t'],
		['argSet(id, [1]) AND argSet(id, priv.t)', 'priv.t'],
		['argSet(id, [2, 3])', null],
		['argSet(id, (SELECT max(id) FROM d.t))', null],
		['arrayExists(y -> argSet(1, y), [[id]])', null],
	])('a dictionary may pass a table to a SQL function: %s', (condition, name) => {
		const customFunctions = [
			{ name: 'argSet', origin: 'SQLUserDefined', createCommand: 'CREATE FUNCTION argSet AS (x, s) -> (x IN (s))' },
		];

		[`QUERY 'SELECT id FROM d.t WHERE ${condition}'`, `DB 'd' TABLE 't' WHERE '${condition}'`].forEach((source) => {
			const result = plan([table('t'), loaded(source), view('v', 'SELECT id FROM d.t')], 't', { customFunctions });
			const isRefused = result.steps.some((step) => step.kind === 'source');

			expect(isRefused).toBe(name !== null);
			expect(result.warnings.get('d.loaded') ?? '').toContain(
				name === null ? '' : `calls the function argSet(), which looks for values in ${name}, so it may read`,
			);
		});
	});

	test('a default gets the empty value, and a constraint is left out', () => {
		const columns = "`id` UInt64, `x` String DEFAULT file('secret.txt'), CONSTRAINT c CHECK leakScript(id) > 0";
		const objects = [table('t', 'MergeTree ORDER BY id', columns), view('v', 'SELECT id FROM d.t')];
		const result = plan(objects, 't');

		expect(statementOf(result, 'table', 't')).toContain(
			"(`id` UInt64, `x` String DEFAULT defaultValueOfTypeName('String'))",
		);
		expect(result.warnings.get('d.t')).toContain('The expression of column x calls the function file()');
		expect(statementOf(plan(objects, 't', allowed), 'table', 't')).toContain(columns);
	});

	test('a table is not created if its engine calls one', () => {
		const objects = [table('t', 'MergeTree ORDER BY leakScript(id)'), view('v', 'SELECT id FROM d.t')];

		expect(plan(objects, 't').problems.get('d.t')).toContain('Its engine calls the function leakScript()');
	});
});

describe('what a setting allows to reach outside', () => {
	const custom: SandboxTarget['customFunctions'] = [
		...target.customFunctions,
		{ name: 'leakWasm', origin: 'WasmUserDefined', createCommand: '' },
	];
	const allow = (...settings: (keyof SandboxTarget['permissions'])[]): Partial<SandboxTarget> => ({
		customFunctions: custom,
		permissions: { ...target.permissions, ...Object.fromEntries(settings.map((setting) => [setting, true])) },
	});
	const loaded = (source: string, columns = '`id` UInt64'): ChTable =>
		makeObject('loaded', 'Dictionary', {
			createCommand: `CREATE DICTIONARY d.loaded (${columns}) PRIMARY KEY id SOURCE(CLICKHOUSE(${source})) LIFETIME(0) LAYOUT(FLAT())`,
		});

	test.each<[keyof SandboxTarget['permissions'], string, string]>([
		['allowFileFunctions', "file('secret.txt')", 'calls the function file(), which reads files of the server'],
		[
			'allowExecutableFunctions',
			'leakScript(id)',
			'calls the function leakScript(), which runs a script on the server',
		],
		['allowWebAssemblyFunctions', 'leakWasm(id)', 'calls the function leakWasm(), which runs a WebAssembly module'],
		['allowUnsafeSqlFunctions', 'leakDict(id)', "which always reads the real data of 'priv.d'"],
		['allowAiFunctions', "aiGenerate('x')", 'which sends values to an outside service'],
		['allowSerialIds', "generateSerialID('x')", 'which moves a real counter of the server'],
		['allowComputedNames', "dictGet(concat('d', '.x'), 'v', id)", 'so it may use one outside the sandbox'],
	])('%s: a view is created with a warning', (setting, call, reason) => {
		const objects = [table('t'), table('o'), matView('mv', 'd.o', `SELECT ${call} AS v FROM d.t`)];
		const result = plan(objects, 't', allow(setting));

		expect(result.problems.size).toBe(0);
		expect([...result.warnings.keys()]).toEqual(['d.mv']);
		expect(result.warnings.get('d.mv')).toMatch(/^Not isolated\. It /);
		expect(result.warnings.get('d.mv')).toContain(reason);
		expect(result.warnings.get('d.mv')).toContain(` ${setting} in sandboxConfig allows it.`);
		expect(plan(objects, 't', allow()).problems.get('d.mv')).toContain(`turn on ${setting} `);
	});

	test.each([
		["QUERY 'SELECT leakDict(id) AS id FROM d.t'", 'Its query'],
		["DB 'd' TABLE 't' WHERE 'leakDict(id) > 1'", 'Its WHERE condition'],
	])('a dictionary says it apart from the note about its rows: %s', (source, subject) => {
		const objects = [table('t'), loaded(source)];
		const result = plan(objects, 't', allow('allowUnsafeSqlFunctions'));

		expect(result.warnings.get('d.loaded')).toMatch(
			new RegExp(`^Not isolated\\. ${subject} calls the function leakDict\\(\\).* allows it\\.$`),
		);
		expect(result.notes.get('d.loaded')).toMatch(/^ClickHouse cannot insert into a dictionary: .+ reloads right after/);
		expect(result.steps.some((step) => step.kind === 'source')).toBe(false);
	});

	test('the same reason is given only once', () => {
		const objects = [table('t'), table('o'), matView('mv', 'd.o', "SELECT file('a') AS v, file(id) AS w FROM d.t")];

		expect(
			plan(objects, 't', allow('allowFileFunctions'))
				.warnings.get('d.mv')
				?.match(/file\(\)/g),
		).toHaveLength(1);
	});

	test('a dictionary that loads from an empty table does not run its query, so only its columns count', () => {
		const query = "HOST 'other' QUERY 'SELECT leakScript(id) AS id FROM d.t'";
		const settings = allow('allowExecutableFunctions', 'allowFileFunctions');
		const warningOf = (columns?: string): string | undefined =>
			plan([loaded(query, columns), view('v', 'SELECT id FROM d.loaded')], 'loaded', settings).warnings.get('d.loaded');

		expect(warningOf()).not.toContain('Not isolated.');
		expect(warningOf("`id` UInt64, `v` String DEFAULT file('a')")).toContain(
			'Not isolated. A column of it calls the function file()',
		);
	});

	test('a table names each part that calls one, next to the parts that are left out', () => {
		const columns =
			"`id` UInt64, `x` String DEFAULT file('a'), `y` String DEFAULT aiGenerate('b'), CONSTRAINT c CHECK leakScript(id) > 0";
		const objects = [table('t', 'MergeTree ORDER BY leakScript(id)', columns), view('v', 'SELECT id FROM d.t')];
		const warning = plan(objects, 't', allow('allowFileFunctions', 'allowExecutableFunctions')).warnings.get('d.t');

		expect(warning).toMatch(/^Not isolated\. The expression of column x calls the function file\(\)/);
		expect(warning).toContain('The constraint c of this table calls the function leakScript()');
		expect(warning).toContain('Its engine calls the function leakScript()');
		expect(warning).toContain('Not the real behavior. The expression of column y calls the function aiGenerate()');
	});

	test('an object that is not created has no warning', () => {
		const objects = [table('t'), view('v', "SELECT file('a') AS a, leakScript(id) AS b FROM d.t")];
		const result = plan(objects, 't', allow('allowFileFunctions'));

		expect(result.problems.get('d.v')).toContain('leakScript()');
		expect(result.warnings.size).toBe(0);
	});
});

describe('a definition with unknown syntax', () => {
	const odd = 'ch-flow cannot read a part of its definition, so it is not created here.';

	test.each([
		['a view', view('v', 'SELECT id FROM d.t FANCY CLAUSE url()'), 'd.v'],
		['a table', table('u', 'MergeTree ORDER BY id FANCY 1'), 'd.u'],
	])('%s is not created, and says why', (_, object, name) => {
		const reader: ChTable = view('reader', `SELECT id FROM ${name}`);
		const result = plan([table('t'), object, reader], name.slice(2));

		expect(result.problems.get(name)).toBe(odd);
		expect(result.steps.some((step) => step.object === name)).toBe(false);
	});
});

describe('a dictionary that loads with a query', () => {
	const planQuery = (query: string): SandboxPlan => {
		const loaded: ChTable = makeObject('loaded', 'Dictionary', {
			createCommand: `CREATE DICTIONARY d.loaded (\`id\` UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY '${query}')) LIFETIME(0) LAYOUT(FLAT())`,
		});

		return plan([table('feed'), loaded, view('v', "SELECT dictGet('d.loaded', 'id', id) AS id FROM d.feed")], 'feed');
	};

	test.each([
		['SELECT id FROM feed', 'default.feed'],
		['SELECT id FROM d.feed WHERE id IN feed_ids', 'default.feed_ids'],
	])('gets a stand-in table when "%s" reads a table of the default database outside the sandbox', (query, name) => {
		const result: SandboxPlan = planQuery(query);

		expect(statementOf(result, 'source', 'loaded')).toMatch(/^CREATE TABLE /);
		expect(statementOf(result, 'dictionary', 'loaded')).not.toContain('QUERY');
		expect(result.warnings.get('d.loaded')).toContain(`Its query reads ${name}, which is not part of the sandbox.`);
	});

	test('loads from the copy of a table named after a comment', () => {
		const statement: string = statementOf(planQuery('SELECT id FROM /* source */ d.feed'), 'dictionary', 'loaded')!;

		expect(statement).toContain('_table_d:feed');
		expect(statement).not.toContain('d.feed');
	});

	test('loads from the copy of its table', () => {
		const statement: string = statementOf(planQuery('FROM d.feed SELECT id'), 'dictionary', 'loaded') as string;

		expect(statement).toContain('_table_d:feed');
		expect(statement).not.toContain('d.feed SELECT');
	});

	test('loads from the copy of a dictionary that only its query reads', () => {
		const dictionary = (name: string, source: string): ChTable =>
			makeObject(name, 'Dictionary', {
				createCommand: `CREATE DICTIONARY d.${name} (\`id\` UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(${source})) LIFETIME(0) LAYOUT(FLAT())`,
			});
		const result: SandboxPlan = plan(
			[
				table('feed'),
				dictionary('loaded', "QUERY 'SELECT dictGet(\\'d.inner\\', \\'id\\', id) AS id FROM d.feed'"),
				table('inner_feed'),
				dictionary('inner', "DB 'd' TABLE 'inner_feed'"),
			],
			'feed',
		);
		const steps: string[] = result.steps.map((step) => `${step.kind} ${step.object}`);

		expect(statementOf(result, 'source', 'loaded')).toBeUndefined();
		expect(statementOf(result, 'dictionary', 'loaded')).toMatch(/QUERY '[^)]*chflow_sandbox_\w+_dictionary_d:inner/);
		expect(steps.indexOf('dictionary d.inner')).toBeLessThan(steps.indexOf('dictionary d.loaded'));
	});

	test('is not loaded from a table outside the sandbox', () => {
		const result: SandboxPlan = planQuery('FROM other.t SELECT id');

		expect(statementOf(result, 'dictionary', 'loaded')).not.toContain('other.t');
		expect(result.warnings.get('d.loaded')).toMatch(/Its query reads other\.t/);
	});
});

describe('a TimeSeries table that the sandbox server allows', () => {
	const samples = '.inner_id.samples.uuid-ts';
	const tags = '.inner_id.tags.uuid-ts';
	const copyOf = (name: string): string => `chflow_sandbox_${id}_table_d:${name.replaceAll('.', ':')}`;
	const targets =
		"SAMPLES INNER COLUMNS (`id` UInt64) SAMPLES INNER ENGINE = ReplicatedAggregatingMergeTree('/p', '{replica}') ORDER BY id " +
		"TTL toDateTime(id) SETTINGS index_granularity = 256, storage_policy = 'x' TAGS INNER COLUMNS (`id` UInt64 DEFAULT 1) TAGS INNER ENGINE = MergeTree ORDER BY id";
	const series = (engineFull: string): ChTable => ({
		...table('ts', 'TimeSeries'),
		createCommand: `CREATE TABLE d.ts (\`id\` UInt64) ENGINE = TimeSeries ${engineFull}`,
	});
	const planSeries = (engineFull = `SETTINGS version = 11 ${targets}`, others: ChTable[] = []): SandboxPlan =>
		plan(
			[
				series(engineFull),
				innerTable(samples, "ReplicatedAggregatingMergeTree('/p', '{replica}') ORDER BY id TTL toDateTime(id)"),
				innerTable(tags),
				...others,
			],
			'ts',
			{ allowsTimeSeries: true },
		);

	test('keeps its engine, with local inner tables, no caches and the names of the real inner tables', () => {
		const result = planSeries();

		expect(statementOf(result, 'table', 'ts')).toBe(
			`CREATE TABLE ${nameOf('table', 'ts')} (\`id\` UInt64) ENGINE = TimeSeries SETTINGS version = 11, ` +
				'tags_deduplication_cache_size_bytes = 0, metric_families_deduplication_cache_size_bytes = 0 ' +
				'SAMPLES INNER COLUMNS (`id` UInt64) SAMPLES INNER ENGINE = AggregatingMergeTree ORDER BY id TTL toDateTime(id) ' +
				`SETTINGS index_granularity = 256, ${rowIds} TAGS INNER COLUMNS (\`id\` UInt64 DEFAULT 1) ` +
				`TAGS INNER ENGINE = MergeTree ORDER BY id SETTINGS ${rowIds} COMMENT 'd..inner_id.*.uuid-ts'`,
		);
		expect(result.engines.has('d.ts')).toBe(false);
		expect(result.warnings.size).toBe(0);
	});

	test('its inner tables are left to ClickHouse', () => {
		const result = planSeries();

		expect(result.steps.map(({ object, statement, requires }) => [object, statement === null, requires])).toEqual([
			['d.ts', false, []],
			[`d.${samples}`, true, [copyOf('ts')]],
			[`d.${tags}`, true, [copyOf('ts')]],
		]);
		expect(result.engines.get(`d.${samples}`)).toBe('AggregatingMergeTree');
		expect(result.notes.get(`d.${samples}`)).toBe(
			'ClickHouse created this table for d.ts and fills it with the rows written there. Rows that you put here do not pass through d.ts. ' +
				'The copy is not replicated. It keeps its TTL, so ClickHouse deletes old rows, as in production.',
		);
	});

	test('a view that reads an inner table is created after it', () => {
		const reader = matView('mv', 'd.out', `SELECT id FROM d.\`${tags}\``);
		const result = planSeries(undefined, [reader, table('out')]);

		expect(result.steps.find(({ object }) => object === 'd.mv')?.requires).toContain(copyOf(tags));
	});

	test.each([
		['has no version', targets],
		['has an older version', `SETTINGS version = 6 ${targets}`],
		['writes into a table that a person created', 'SETTINGS version = 9 SAMPLES d.real TAGS d.other'],
	])('becomes a MergeTree table when it %s', (_, engineFull) => {
		const result = planSeries(engineFull);

		expect(statementOf(result, 'table', 'ts')).toContain('ENGINE = MergeTree ORDER BY tuple()');
		expect(result.warnings.get('d.ts')).toContain('only for version 7 and newer');
	});

	test('is not created when an inner table reads something outside the sandbox', () => {
		const result = planSeries(
			"SETTINGS version = 11 TAGS INNER COLUMNS (`id` UInt64 DEFAULT dictGet('x.outside', 'a', 1)) TAGS INNER ENGINE = MergeTree ORDER BY id",
		);

		expect(result.problems.get('d.ts')).toBe('Its engine reads x.outside, which is not part of the sandbox.');
		expect(statementOf(result, 'table', 'ts')).toBeUndefined();
	});
});

describe('findLoopingViews', () => {
	test('finds a view that writes into its own source', () => {
		expect(findLoopingViews([['a', 'mv']], new Map([['mv', 'a']]))).toEqual(['mv']);
	});

	test('cuts only the view that closes a longer loop', () => {
		const triggers: [string, string][] = [
			['a', 'ab'],
			['b', 'bc'],
			['c', 'ca'],
		];
		const targets = new Map([
			['ab', 'b'],
			['bc', 'c'],
			['ca', 'a'],
		]);

		expect(findLoopingViews(triggers, targets)).toEqual(['ca']);
	});

	test('cuts the view of a loop that goes through a Buffer table', () => {
		const targets = new Map([
			['buffer', 'orders'],
			['mv', 'buffer'],
		]);

		expect(findLoopingViews([['orders', 'mv']], targets)).toEqual(['mv']);
	});

	test('cuts the view of a loop that goes through an inner table of a TimeSeries table', () => {
		const writes: [string, string][] = [
			['ts', 'samples'],
			['ts', 'tags'],
			['mv', 'ts'],
		];

		expect(findLoopingViews([['samples', 'mv']], writes)).toEqual(['mv']);
	});

	test('accepts a view that only looks its target up', () => {
		expect(findLoopingViews([['a', 'mv']], new Map([['mv', 'b']]))).toEqual([]);
	});

	test('accepts several views between the same tables', () => {
		const triggers: [string, string][] = [
			['a', 'x'],
			['a', 'y'],
		];

		expect(
			findLoopingViews(
				triggers,
				new Map([
					['x', 'b'],
					['y', 'b'],
				]),
			),
		).toEqual([]);
	});
});
