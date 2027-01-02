/**
 * @jest-environment node
 */
jest.mock('../app/db', () => ({ createClient: jest.fn(), executeQuery: jest.fn() }));

import crypto from 'crypto';
import { text } from 'stream/consumers';
import type { SandboxConfig } from '../app/config';
import { createClient, executeQuery, type ClickHouseClient } from '../app/db';
import { composeSandboxName, type SandboxKind } from '../app/sandbox/names';
import type { SandboxPlan, SandboxStep } from '../app/sandbox/plan';
import {
	describeSandboxError,
	SandboxGoneError,
	SandboxSession,
	type SandboxCopySource,
	type SandboxInputRow,
} from '../app/sandbox/session';
import type { CustomFunction } from '../app/sandbox/functions';

const id = '1797781524_91ade9cf';
const config: SandboxConfig = {
	enabled: true,
	connectionSettings: { url: 'http://localhost:8123', username: 'u', password: 'p' },
	database: 'box',
	lifetimeMinutes: 2,
	requestTimeoutSeconds: 30,
	allowRealData: true,
	allowComputedNames: false,
	allowUnsafeSqlFunctions: false,
	allowExecutableFunctions: false,
	allowWebAssemblyFunctions: false,
	allowFileFunctions: false,
	allowAiFunctions: false,
	allowSerialIds: false,
	maxRows: 1000,
	replaceLogTables: true,
	replaceMemoryTables: true,
	clickhouseSettings: {},
};

type Stored = { table: string; uuid?: string; engine: string; engineFull: string; comment?: string };
type Responses = {
	objects?: Stored[];
	innerTables?: Stored[];
	columns?: { name: string; type: string; defaultKind: string }[];
	triggers?: { database: string; name: string; views: string[] }[];
	dictionaries?: { name: string; dependencies: string[]; createCommand?: string }[];
	expiry?: { now: number; expiresAt: number };
	viewCommand?: string;
	customFunctions?: CustomFunction[];
	unknownSettings?: string[];
};

const command: jest.Mock = jest.fn();
const insert: jest.Mock = jest.fn();
const queryCells: jest.Mock = jest.fn();
const queryText: jest.Mock = jest.fn();
const exec: jest.Mock = jest.fn();

const rowIdEngine = 'MergeTree ORDER BY id SETTINGS enable_block_number_column = 1, enable_block_offset_column = 1';

const stored = (
	kind: SandboxKind,
	original: string,
	engine = 'MergeTree',
	engineFull: string = rowIdEngine,
): Stored => ({ table: composeSandboxName(id, kind, original), engine, engineFull });

const marker: Stored = stored('marker', '');

const respond = ({
	objects = [marker],
	innerTables = [],
	columns = [],
	triggers = [],
	dictionaries = [],
	expiry,
	viewCommand = '',
	customFunctions = [],
	unknownSettings = [],
}: Responses): void => {
	jest.mocked(executeQuery).mockImplementation(async (_, query, params): Promise<never[]> => {
		const find = (): unknown[] => {
			if (query.includes('rowIdSettings')) {
				return [{ now: 1797781524, databases: 1, rowIdSettings: 2 }];
			}

			if (query.includes('from system.settings\nwhere name in ({names')) {
				return (params?.names as string[]).filter((name) => !unknownSettings.includes(name)).map((name) => ({ name }));
			}

			if (query.includes('system.functions')) {
				return customFunctions;
			}

			if (query.includes('expiresAt')) {
				return [expiry];
			}

			if (query.includes('loading_dependencies_table')) {
				return dictionaries.map((dictionary) => ({ createCommand: '', ...dictionary }));
			}

			if (query.includes('dependencies_table')) {
				return triggers;
			}

			if (query.includes('create_table_query as createCommand\nfrom system.tables')) {
				return [{ createCommand: viewCommand }];
			}

			if (query.includes('system.columns')) {
				return columns;
			}

			return params?.prefix === '.inner' ? innerTables : objects;
		};

		return find() as never[];
	});
};

const copiedTags = '.inner_id.tags.22222222-2222-2222-2222-222222222222';
const copiedSeries: Stored = {
	...stored('table', 'd.ts', 'TimeSeries', 'TimeSeries'),
	uuid: '22222222-2222-2222-2222-222222222222',
	comment: 'd..inner_id.*.11111111-1111-1111-1111-111111111111',
};
const copiedInnerTables: Stored[] = [
	{ table: copiedTags, engine: 'MergeTree', engineFull: rowIdEngine },
	{ table: '.inner_id.tags.33333333-3333-3333-3333-333333333333', engine: 'MergeTree', engineFull: rowIdEngine },
];

const statements = (): string[] =>
	command.mock.calls
		.map(([{ query }]: [{ query: string }]) => query)
		.filter((query) => !query.startsWith('INSERT INTO') && !query.includes('expires_at'));

const step = (kind: SandboxKind, object: string, overrides: Partial<SandboxStep> = {}): SandboxStep => {
	const name = composeSandboxName(id, kind, object);

	return { object, kind, name, statement: `CREATE ${kind} ${object}`, requires: [], ...overrides };
};

const session = (clickhouseSettings: SandboxConfig['clickhouseSettings'] = {}): SandboxSession =>
	new SandboxSession({ ...config, clickhouseSettings });

beforeEach(() => {
	[command, insert, queryCells, queryText, exec].forEach((mock) => mock.mockReset());
	command.mockResolvedValue(undefined);
	insert.mockResolvedValue(undefined);
	queryCells.mockResolvedValue([]);
	jest.mocked(createClient).mockReturnValue({
		command,
		insert,
		exec,
		query: async (request: { query: string; query_params?: Record<string, unknown> }) => ({
			json: () => queryCells(request.query, request.query_params),
			text: () => queryText(request),
		}),
	} as unknown as ClickHouseClient);
	jest.spyOn(crypto, 'randomBytes').mockReturnValue(Buffer.from('91ade9cf', 'hex') as never);
	respond({});
});

afterEach(() => {
	jest.restoreAllMocks();
});

describe('inner tables of a TimeSeries copy', () => {
	const real = (uuid: string): string => `d..inner_id.tags.${uuid}`;

	beforeEach(() => respond({ objects: [marker, copiedSeries], innerTables: copiedInnerTables }));

	test('are found by the UUID of the copy, under the name of the real table', async () => {
		await session().clear(id, [real('11111111-1111-1111-1111-111111111111')]);

		expect(statements()).toEqual([`TRUNCATE TABLE \`box\`.\`${copiedTags}\``]);
	});

	test('of another table are never touched', async () => {
		await expect(session().read(id, real('33333333-3333-3333-3333-333333333333'), false)).rejects.toThrow(
			'is not part of this sandbox',
		);
	});

	test('the copy itself is copied as text with its declared types, because ClickHouse reads it with others', async () => {
		respond({
			objects: [marker, copiedSeries],
			columns: [{ name: 'metric_name', type: 'String', defaultKind: '' }],
		});
		queryText.mockResolvedValue('');
		await session().copyText(id, 'd.ts', null);

		expect(queryText.mock.calls[0][0].query).toContain("SELECT CAST(`metric_name`, 'String') AS `metric_name` FROM");
	});

	test('are named in errors like any other copy, but real inner tables keep their names', async () => {
		const used: SandboxSession = session();
		const describeAll = (type: string, message: string): string[] =>
			[copiedTags, '.inner_id.tags.33333333-3333-3333-3333-333333333333'].map((table) =>
				describeSandboxError({ code: '1', type, message: message.replace('?', table) }, used.innerTables),
			);

		await used.clear(id, []);

		expect(describeAll('ACCESS_DENIED', 'u: Not enough privileges. Grant ALTER DELETE ON box.`?`.')).toEqual([
			'Not enough privileges. Grant ALTER DELETE ON box.*.',
			'Not enough privileges. Grant ALTER DELETE ON box.`.inner_id.tags.33333333-3333-3333-3333-333333333333`.',
		]);
		expect(describeAll('NO_SUCH_COLUMN_IN_TABLE', 'No such column x in table box.`?`')).toEqual([
			`No such column x in table ${real('11111111-1111-1111-1111-111111111111')}`,
			'No such column x in table box.`.inner_id.tags.33333333-3333-3333-3333-333333333333`',
		]);
	});

	test('are dropped by ClickHouse together with the copy', async () => {
		await session().drop(id);

		expect(statements().filter((query) => query.includes('.inner'))).toEqual([]);
		expect(statements()).toContain(`DROP TABLE IF EXISTS \`box\`.\`${copiedSeries.table}\``);
	});
});

describe('ClickHouse settings', () => {
	const configured = { allow_suspicious_codecs: 1, async_insert: 1 };

	test('from the config go with every statement, and win over those of ch-flow', async () => {
		const table = stored('table', 'd.a');

		respond({ objects: [marker, table], columns: [{ name: 'id', type: 'UInt64', defaultKind: '' }] });

		const opened: SandboxSession = session(configured);

		await opened.open(() => ({
			steps: [step('table', 'd.a')],
			problems: new Map(),
			notes: new Map(),
			warnings: new Map(),
			engines: new Map(),
		}));
		await opened.insert(id, 'd.a', [{ id: '1' }]);

		[...command.mock.calls, ...insert.mock.calls].forEach(([{ clickhouse_settings }]) => {
			expect(clickhouse_settings).toMatchObject(configured);
		});
		expect(jest.mocked(createClient).mock.calls[0][1]?.clickhouse_settings).toMatchObject(configured);
	});

	test('that allow something are never added without the config', async () => {
		await session().open(() => ({
			steps: [step('table', 'd.a')],
			problems: new Map(),
			notes: new Map(),
			warnings: new Map(),
			engines: new Map(),
		}));

		expect(command.mock.calls[2][0].clickhouse_settings).toEqual({ flatten_nested: 0 });
	});

	test.each([
		[30, '15000'],
		[3600, '110000'],
	])('report progress before a timeout of %i s', (requestTimeoutSeconds, interval) => {
		new SandboxSession({ ...config, requestTimeoutSeconds });

		expect(jest.mocked(createClient).mock.calls[0][1]).toEqual({
			request_timeout: requestTimeoutSeconds * 1000,
			clickhouse_settings: { send_progress_in_http_headers: 1, http_headers_progress_interval_ms: interval },
		});
	});
});

describe('open', () => {
	const open = (steps: SandboxStep[], plan: Partial<SandboxPlan> = {}): ReturnType<SandboxSession['open']> =>
		session().open(() => ({
			steps,
			problems: new Map(),
			notes: new Map(),
			warnings: new Map(),
			engines: new Map(),
			...plan,
		}));

	const failOn = (text: string, message: string): void => {
		command.mockImplementation(async ({ query }: { query: string }) => {
			if (query.includes(text)) {
				throw new Error(message);
			}
		});
	};

	test('marks the sandbox with its expiry before creating its objects', async () => {
		const opened = await open([step('table', 'd.a')]);
		const [createMarker, touch, createTable]: string[] = command.mock.calls.map(([{ query }]) => query);

		expect(createMarker).toContain(`CREATE TABLE \`box\`.\`chflow_sandbox_${id}_marker_\``);
		expect(touch).toContain('SELECT toUnixTimestamp(now()) + 120');
		expect(createTable).toBe('CREATE table d.a');
		expect(opened).toEqual({
			id,
			objects: [{ name: 'd.a', problem: null, warning: null, note: null, isLooping: false, engine: null }],
		});
	});

	test('a replaced object, and a Distributed table that only has a warning, carry it apart from the note', async () => {
		const { objects } = await open([step('table', 'd.q')], {
			warnings: new Map([
				['d.q', 'Not the real behavior. Kafka'],
				['d.all', 'Not the real behavior. Distributed'],
			]),
			notes: new Map([['d.q', 'About its rows']]),
			engines: new Map([
				['d.q', 'MergeTree'],
				['d.all', 'MergeTree'],
			]),
		});

		expect(objects).toEqual([
			{
				name: 'd.q',
				problem: null,
				warning: 'Not the real behavior. Kafka',
				note: 'About its rows',
				isLooping: false,
				engine: 'MergeTree',
			},
			{
				name: 'd.all',
				problem: null,
				warning: 'Not the real behavior. Distributed',
				note: null,
				isLooping: false,
				engine: 'MergeTree',
			},
		]);
	});

	test('an object that cannot be created stops only what needs it', async () => {
		const table = step('table', 'd.a');
		const view = step('view', 'd.v', { requires: [table.name] });

		failOn('CREATE table d.a', 'Unknown data type');

		const { objects } = await open([table, view, step('table', 'd.b')]);

		expect(objects).toEqual([
			{ name: 'd.a', problem: 'Unknown data type', warning: null, note: null, isLooping: false, engine: null },
			{
				name: 'd.v',
				problem: 'It needs d.a, which was not created.',
				warning: null,
				note: null,
				isLooping: false,
				engine: null,
			},
			{ name: 'd.b', problem: null, warning: null, note: null, isLooping: false, engine: null },
		]);
		expect(statements()).not.toContain(view.statement);
	});

	test('a view reads the inner table that ClickHouse created for the copy', async () => {
		const real = 'd..inner_id.tags.11111111-1111-1111-1111-111111111111';
		const series = step('table', 'd.ts');
		const inner = step('table', real, { statement: null, requires: [series.name], createdBy: series.name });
		const view = step('view', 'd.v', { statement: `SELECT FROM \`${inner.name}\``, requires: [inner.name] });

		respond({ objects: [marker, copiedSeries], innerTables: copiedInnerTables });

		const { objects } = await open([series, inner, view]);

		expect(statements()).toContain(`SELECT FROM \`${copiedTags}\``);
		expect(objects.map(({ problem }) => problem)).toEqual([null, null, null]);
	});

	test('a view that would feed itself is dropped, with a warning', async () => {
		const table = step('table', 'd.a');
		const view = step('view', 'd.mv', { writesTo: table.name });

		respond({ triggers: [{ database: 'box', name: table.name, views: [view.name] }] });

		const { objects } = await open([table, view]);

		expect(statements().filter((query) => query.startsWith('DROP'))).toEqual([`DROP VIEW \`box\`.\`${view.name}\``]);
		expect(objects[1]).toEqual({
			name: 'd.mv',
			problem:
				'Not the real behavior. In the sandbox the rows this view writes into d.a would come back to it and be written again and again, so it is not created here.',
			warning: null,
			note: null,
			isLooping: true,
			engine: null,
		});
	});

	test.each([
		['a real table of another database', 'shop', 'orders'],
		['a real table of the sandbox database', 'box', 'orders'],
		['a table of another sandbox', 'box', 'chflow_sandbox_1_aaaaaaaa_table_d:a'],
	])('the whole sandbox is dropped when %s triggers one of its views', async (_, database, name) => {
		const view = step('view', 'd.mv');

		respond({
			objects: [marker, stored('view', 'd.mv', 'MaterializedView', '')],
			triggers: [{ database, name, views: [view.name] }],
		});

		await expect(open([view])).rejects.toThrow(`${database}.${name} would have sent its real rows`);
		expect(statements().slice(-2)).toEqual([
			`DROP VIEW IF EXISTS \`box\`.\`${view.name}\``,
			`DROP TABLE IF EXISTS \`box\`.\`${marker.table}\``,
		]);
	});

	test('passes the custom functions of the server and the permissions to the plan', async () => {
		const customFunctions: CustomFunction[] = [{ name: 'f', origin: 'ExecutableUserDefined', createCommand: '' }];
		const compose = jest.fn(() => ({
			steps: [],
			problems: new Map(),
			notes: new Map(),
			warnings: new Map(),
			engines: new Map(),
		}));

		respond({ customFunctions });
		await session().open(compose);

		expect(compose).toHaveBeenCalledWith(
			expect.objectContaining({
				customFunctions,
				permissions: expect.objectContaining({ allowExecutableFunctions: false }),
			}),
		);
	});

	test('names the missing sandbox database', async () => {
		jest.mocked(executeQuery).mockResolvedValue([{ now: 1, databases: 0, rowIdSettings: 2 }]);

		await expect(open([])).rejects.toThrow('"box" does not exist');
	});
});

describe('read', () => {
	const columns = [
		{ name: 'id', type: 'UInt64', defaultKind: '' },
		{ name: 'up', type: 'String', defaultKind: 'ALIAS' },
		{ name: 'st', type: 'AggregateFunction(count)', defaultKind: '' },
		{ name: 'eph', type: 'String', defaultKind: 'EPHEMERAL' },
		{ name: '_topic', type: 'String', defaultKind: 'MATERIALIZED' },
	];

	test('returns every row with an id that a delete can use', async () => {
		respond({ objects: [marker, stored('table', 'd.a')], columns });
		queryCells.mockResolvedValue([['1', 'A', '5', 'ᴺᵁᴸᴸ', 't', 'all/1/0']]);

		const data = await session().read(id, 'd.a', false);

		expect(queryCells.mock.calls[0][0]).toContain(
			"SELECT `id`, `up`, finalizeAggregation(`st`), NULL, `_topic`, concat(_partition_id, '/'",
		);
		expect(data).toMatchObject({ rows: [['1', 'A', '5', null, 't']], rowIds: ['all/1/0'], canInsert: true });
		expect(data.columns.map((column) => column.editable)).toEqual([true, false, false, true, true]);
	});

	test('returns no more rows than the limit, and tells that there are more', async () => {
		respond({ objects: [marker, stored('table', 'd.a', 'MergeTree', '')], columns: columns.slice(0, 1) });
		queryCells.mockResolvedValue([['1'], ['2'], ['3']]);

		const limited = new SandboxSession({ ...config, maxRows: 2 });

		expect(await limited.read(id, 'd.a', false)).toMatchObject({ rows: [['1'], ['2']], hasMore: true });
		expect(queryCells.mock.calls[0][0]).toMatch(/ LIMIT 3$/);

		queryCells.mockResolvedValue([['1'], ['2']]);
		expect(await limited.read(id, 'd.a', false)).toMatchObject({ rows: [['1'], ['2']], hasMore: false });
	});

	test('saves no more rows at once than the limit', async () => {
		const limited = new SandboxSession({ ...config, maxRows: 1 });

		await expect(limited.insert(id, 'd.a', [{ id: '1' }, { id: '2' }])).rejects.toThrow('row limit: 1');
		expect(insert).not.toHaveBeenCalled();
	});

	test('merged rows are read with FINAL and cannot be deleted', async () => {
		respond({ objects: [marker, stored('table', 'd.a', 'ReplacingMergeTree')], columns: columns.slice(0, 1) });
		queryCells.mockResolvedValue([['1']]);

		expect(await session().read(id, 'd.a', true)).toMatchObject({ rows: [['1']], rowIds: null, canMerge: true });
		expect(queryCells.mock.calls[0][0]).toMatch(/ FINAL LIMIT 1001$/);
	});

	test('a plain view shows its rows, read-only', async () => {
		const view = stored('view', 'd.v', 'View', '');

		respond({ objects: [marker, view], columns: columns.slice(0, 1) });
		queryCells.mockResolvedValue([['1']]);

		const data = await session().read(id, 'd.v', false);

		expect(queryCells.mock.calls[0][0]).toContain(view.table);
		expect(data).toMatchObject({ rows: [['1']], rowIds: null, canInsert: false });
		expect(data.columns[0].editable).toBe(false);
	});

	describe('a view with parameters', () => {
		const view = stored('view', 'd.v', 'View', '');
		const call = `\`box\`.\`${view.table}\`(\`min\` = {min:UInt32})`;

		beforeEach(() => {
			respond({
				objects: [marker, view],
				viewCommand: 'CREATE VIEW box.v AS SELECT id, total FROM box.t WHERE id > {min:UInt32}',
			});
			queryText.mockResolvedValue('["id", "total"]\n["UInt32", "AggregateFunction(sum, UInt8)"]\n');
		});

		test('is read with the values, and ClickHouse names its columns', async () => {
			queryCells.mockResolvedValue([['7', '3']]);

			const data = await session().read(id, 'd.v', false, { min: '5' });

			expect(queryText.mock.calls[0][0]).toMatchObject({
				query: `SELECT * FROM ${call} LIMIT 0`,
				query_params: { min: '5' },
			});
			expect(queryCells).toHaveBeenCalledWith(`SELECT \`id\`, finalizeAggregation(\`total\`) FROM ${call} LIMIT 1001`, {
				min: '5',
			});
			expect(data).toMatchObject({ rows: [['7', '3']], canInsert: false, hint: null });
			expect(data.columns.map(({ name, type }) => [name, type])).toEqual([
				['id', 'UInt32'],
				['total', 'AggregateFunction(sum, UInt8)'],
			]);
		});

		test('is copied with the values', async () => {
			await session().copyText(id, 'd.v', null, { min: '5' });

			expect(queryText.mock.calls[1][0]).toMatchObject({
				query: `SELECT \`id\` FROM ${call} LIMIT 1000`,
				query_params: { min: '5' },
			});
		});

		test('is not read until every parameter has a value', async () => {
			expect((await session().read(id, 'd.v', false, { max: '5' })).hint).toMatch(/Enter a value/);
			await expect(session().copyText(id, 'd.v', null)).rejects.toThrow('Enter a value');
			expect(queryText).not.toHaveBeenCalled();
			expect(queryCells).not.toHaveBeenCalled();
		});
	});

	test('a dictionary shows the rows it holds, read-only', async () => {
		const dictionary = stored('dictionary', 'd.dict', 'Dictionary', '');

		respond({ objects: [marker, dictionary, stored('table', 'd.feed')], columns: columns.slice(0, 1) });
		queryCells.mockResolvedValue([['1']]);

		const data = await session().read(id, 'd.dict', false);

		expect(queryCells.mock.calls[0][0]).toContain(dictionary.table);
		expect(data).toMatchObject({ rows: [['1']], rowIds: null, canInsert: false });
	});

	test('a table with the Dictionary engine shows the rows of its dictionary, read-only', async () => {
		respond({
			objects: [marker, stored('table', 'd.dict_table', 'Dictionary', "Dictionary('box.dict')")],
			columns: columns.slice(0, 1),
		});

		expect(await session().read(id, 'd.dict_table', false)).toMatchObject({ canInsert: false, rowIds: null });
	});

	test('a dictionary without its source in the sandbox shows the stand-in that you fill', async () => {
		const source = stored('source', 'd.dict');

		respond({ objects: [marker, stored('dictionary', 'd.dict', 'Dictionary', ''), source], columns });

		expect((await session().read(id, 'd.dict', false)).canInsert).toBe(true);
		expect(queryCells.mock.calls[0][0]).toContain(source.table);
	});

	test.each([
		['Null', /keeps no rows/],
		['Set', /cannot read/],
	])('explains why a %s table shows nothing', async (engine, hint) => {
		respond({ objects: [marker, stored('table', 'd.a', engine, engine)], columns: columns.slice(0, 1) });

		expect((await session().read(id, 'd.a', false)).hint).toMatch(hint);
		expect(queryCells).not.toHaveBeenCalled();
	});

	test('every use extends the lifetime', async () => {
		respond({ objects: [marker, stored('table', 'd.a')], columns });
		await session().read(id, 'd.a', false);

		expect(command.mock.calls[0][0].query).toContain(`INSERT INTO \`box\`.\`${marker.table}\``);
	});
});

describe('copying to the clipboard', () => {
	const table = stored('table', 'd.a');

	beforeEach(() => {
		queryText.mockResolvedValue('rows');
		respond({
			objects: [marker, table],
			columns: [
				{ name: 'id', type: 'UInt64', defaultKind: '' },
				{ name: 'up', type: 'String', defaultKind: 'ALIAS' },
			],
		});
	});

	test('takes the whole table when no rows are selected', async () => {
		expect(await session().copyText(id, 'd.a', null)).toBe('rows');
		expect(queryText.mock.calls[0][0].query).toBe(`SELECT \`id\` FROM \`box\`.\`${table.table}\` LIMIT 1000`);
	});

	test('takes exactly the selected rows, in the order they are shown', async () => {
		await session().copyText(id, 'd.a', ['all/1/0', '20261201-1/3/7']);

		expect(queryText.mock.calls[0][0].query).toBe(
			`SELECT \`id\` FROM \`box\`.\`${table.table}\` WHERE (_partition_id, _block_number, _block_offset) IN (('all', 1, 0), ('20261201-1', 3, 7)) ORDER BY _block_number, _block_offset LIMIT 1000`,
		);
	});

	test('allows a query that is long enough for every selected row', async () => {
		await session().copyText(
			id,
			'd.a',
			Array.from({ length: 20000 }, (_, index) => `all/1/${index}`),
		);

		const [{ query, clickhouse_settings }] = queryText.mock.calls[0];

		expect(Number(clickhouse_settings.max_query_size)).toBeGreaterThan(query.length);
	});

	test.each([
		['every setting that the server knows', [], { output_format_json_map_as_array_of_tuples: 0 }],
		['no setting that an older server would refuse', ['output_format_json_map_as_array_of_tuples'], {}],
	])('sends %s', async (_, unknownSettings, expected) => {
		respond({
			objects: [marker, table],
			columns: [{ name: 'id', type: 'UInt64', defaultKind: '' }],
			unknownSettings,
		});
		await session().copyText(id, 'd.a', null);

		expect(queryText.mock.calls[0][0].clickhouse_settings).toEqual({
			date_time_output_format: 'simple',
			output_format_json_named_tuples_as_objects: 1,
			output_format_json_quote_64bit_integers: 0,
			output_format_json_quote_denormals: 1,
			...expected,
		});
	});

	test('refuses a row id that is not one', async () => {
		await expect(session().copyText(id, 'd.a', ["x') OR 1 = 1 --/1/1"])).rejects.toThrow('could not be identified');
		expect(queryText).not.toHaveBeenCalled();
	});
});

describe('a sandbox that is gone', () => {
	test.each([
		['removed', id],
		['never valid', "1_a'; DROP TABLE x"],
	])('is reported when %s', async (_, usedId) => {
		respond({ objects: [] });

		await expect(session().read(usedId, 'd.a', false)).rejects.toBeInstanceOf(SandboxGoneError);
		expect(command).not.toHaveBeenCalled();
	});
});

describe('changes', () => {
	const columns = [
		{ name: 'id', type: 'UInt64', defaultKind: '' },
		{ name: '_topic', type: 'String', defaultKind: 'MATERIALIZED' },
		{ name: 'note', type: 'Nullable(String)', defaultKind: '' },
		{ name: 'any', type: 'Dynamic', defaultKind: '' },
	];

	test('inserts all rows at once and leaves out blank columns and nulls they cannot take', async () => {
		const table = stored('table', 'd.a');

		respond({ objects: [marker, table], columns });
		await session().insert(id, 'd.a', [{ id: '1' }, { id: null, _topic: 't' }, {}, { note: null, any: null }]);

		expect(insert).toHaveBeenCalledTimes(1);
		expect(insert.mock.calls[0][0]).toMatchObject({
			table: `\`box\`.\`${table.table}\``,
			values: [{ id: '1' }, { _topic: 't' }, {}, { note: 'ᴺᵁᴸᴸ' }],
			columns: ['`id`', '`_topic`', '`note`', '`any`'],
			clickhouse_settings: { async_insert: 0, input_format_null_as_default: 0, insert_allow_materialized_columns: 1 },
		});
	});

	test.each<[string, string, SandboxInputRow[], string]>([
		[
			'the word NULL',
			'',
			[{ id: '1', note: 'NULL' }, { note: null, any: 'a\tb\\c' }, { id: null, note: '', any: null }, { id: null }],
			'id=1\tnote=NULL\nnote=\\N\tany=a\\tb\\\\c\nnote=\n\n',
		],
		[
			'a null in a Dynamic column with a default',
			'DEFAULT',
			[{ id: '1', any: null }, { id: '2' }],
			'id=1\tany=\\N\nid=2\n',
		],
	])('%s is sent in a format that can hold it', async (_, defaultKind, rows, sent) => {
		const table = stored('table', 'd.a');

		respond({ objects: [marker, table], columns: [...columns.slice(0, 3), { ...columns[3], defaultKind }] });
		exec.mockResolvedValue({ stream: { resume: jest.fn() } });
		await session().insert(id, 'd.a', rows);

		const { query, values, clickhouse_settings } = exec.mock.calls[0][0];
		const names: string = Array.from(new Set(rows.flatMap(Object.keys)), (name) => `\`${name}\``).join(', ');

		expect(insert).not.toHaveBeenCalled();
		expect(query).toBe(`INSERT INTO \`box\`.\`${table.table}\` (${names}) FORMAT TSKV`);
		expect(await text(values)).toBe(sent);
		expect(clickhouse_settings).toMatchObject({ async_insert: 0, input_format_null_as_default: 0 });
	});

	test.each([
		['Array(String)', String.raw`['it\'s']`, String.raw`['it\'s']`],
		['Map(String, String)', "{'a\tb':\n'c'}", "{'a\tb':\n'c'}"],
		['Nullable(Tuple(a String))', String.raw`('a\\b')`, String.raw`('a\\b')`],
		['Nested(a String)', String.raw`[('it\'s')]`, String.raw`[('it\'s')]`],
		['SimpleAggregateFunction(groupArrayArray, Array(String))', String.raw`['it\'s']`, String.raw`['it\'s']`],
		['LowCardinality(String)', String.raw`it\'s`, String.raw`it\\'s`],
		['JSON', String.raw`{"a":"q\"b"}`, String.raw`{"a":"q\\"b"}`],
		['Dynamic', String.raw`['it\'s']`, String.raw`['it\'s']`],
		['Dynamic', "['a\tb']", String.raw`['a\tb']`],
		['Dynamic', String.raw`it\'s`, String.raw`it\\'s`],
		['Variant(Array(String), String)', String.raw`['it\'s']`, String.raw`['it\\'s']`],
		['Variant(Array(String), String)', String.raw`it\'s`, String.raw`it\\\\'s`],
		['Variant(JSON, UInt8)', String.raw`{"a":"q\"b"}`, String.raw`{"a":"q\\\\"b"}`],
	])('next to the word NULL, %s is escaped as ClickHouse reads it', async (type, value, sent) => {
		respond({
			objects: [marker, stored('table', 'd.a')],
			columns: [...columns, { name: 'a=b\tc', type, defaultKind: '' }],
		});
		exec.mockResolvedValue({ stream: { resume: jest.fn() } });
		await session().insert(id, 'd.a', [{ note: 'NULL', 'a=b\tc': value }]);

		expect(await text(exec.mock.calls[0][0].values)).toBe(`note=NULL\ta\\=b\\tc=${sent}\n`);
	});

	test('the word NULL in a column without nulls does not change the format', async () => {
		respond({
			objects: [marker, stored('table', 'd.a')],
			columns: [...columns, { name: 'text', type: 'String', defaultKind: '' }],
		});
		await session().insert(id, 'd.a', [{ text: 'NULL', any: 'NULL' }]);

		expect(insert.mock.calls[0][0]).toMatchObject({ format: 'JSONStringsEachRow' });
	});

	test('tells apart a failing view, which leaves the rows in the table, and rejected rows', async () => {
		const message = `bad value: while pushing to view box.\`${composeSandboxName(id, 'view', 'd.mv')}\``;

		respond({ objects: [marker, stored('table', 'd.a')], columns });
		insert.mockRejectedValueOnce(new Error(message)).mockRejectedValueOnce(new Error('bad value'));

		expect(await session().insert(id, 'd.a', [{ id: '1' }])).toEqual({
			viewFailure: 'd.mv failed: bad value',
			reloadFailures: [],
		});
		await expect(session().insert(id, 'd.a', [{ id: '1' }])).rejects.toThrow('bad value');
	});

	test('refuses unknown columns', async () => {
		respond({ objects: [marker, stored('table', 'd.a')], columns });

		await expect(session().insert(id, 'd.a', [{ 'x) SELECT 1 --': '1' }])).rejects.toThrow('has no column');
		expect(insert).not.toHaveBeenCalled();
	});

	test('every change reloads the dictionaries, each after those it loads from', async () => {
		const first = composeSandboxName(id, 'dictionary', 'd.first');
		const second = composeSandboxName(id, 'dictionary', 'd.second');
		const reloads = (): string[] => statements().filter((query) => query.startsWith('SYSTEM RELOAD'));

		respond({
			objects: [marker, stored('table', 'd.a')],
			columns,
			dictionaries: [
				{ name: second, dependencies: [first] },
				{ name: first, dependencies: [composeSandboxName(id, 'table', 'd.a')] },
			],
		});
		await session().insert(id, 'd.a', [{ id: '1' }]);
		await session().clear(id, ['d.a']);
		await session().deleteRows(id, 'd.a', ['all/1/0']);

		const listings: unknown[] = jest
			.mocked(executeQuery)
			.mock.calls.filter(([, query]) => query.includes('loading_dependencies_table'))
			.map(([, , params]) => params);

		expect(listings[0]).toEqual({ database: 'box', prefix: composeSandboxName(id, 'dictionary', '') });

		expect(reloads()).toEqual(
			Array.from({ length: 3 }, () => [
				`SYSTEM RELOAD DICTIONARY \`box\`.\`${first}\``,
				`SYSTEM RELOAD DICTIONARY \`box\`.\`${second}\``,
			]).flat(),
		);
	});

	test.each([
		(name: string) => `dictHas(\\'box.${name}\\', id)`,
		(name: string) => `id IN (SELECT id FROM dictionary(\\'box.${name}\\'))`,
		(name: string) => `id IN (SELECT id FROM box.\`${name}\`)`,
	])('a dictionary is reloaded after those that the WHERE of its source reads, case %#', async (compose) => {
		const first = composeSandboxName(id, 'dictionary', 'd.first');
		const second = composeSandboxName(id, 'dictionary', 'd.second');

		respond({
			objects: [marker, stored('table', 'd.a')],
			columns,
			dictionaries: [
				{
					name: second,
					dependencies: [],
					createCommand: `CREATE DICTIONARY box.\`${second}\` (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(DB 'box' TABLE 't' WHERE '${compose(first)}'))`,
				},
				{ name: first, dependencies: [] },
			],
		});
		await session().insert(id, 'd.a', [{ id: '1' }]);

		expect(statements().filter((query) => query.startsWith('SYSTEM RELOAD'))).toEqual([
			`SYSTEM RELOAD DICTIONARY \`box\`.\`${first}\``,
			`SYSTEM RELOAD DICTIONARY \`box\`.\`${second}\``,
		]);
	});

	test('a dictionary that fails to reload does not fail the change, or stop the other reloads', async () => {
		const broken = composeSandboxName(id, 'dictionary', 'd.broken');
		const working = composeSandboxName(id, 'dictionary', 'd.working');
		const view = stored('view', 'd.mv', 'MaterializedView', '');
		const failure = 'Could not reload the dictionary d.broken, so it may not have the latest rows. Cannot parse abc.';

		respond({
			objects: [marker, stored('table', 'd.a'), view],
			columns,
			dictionaries: [
				{ name: broken, dependencies: [] },
				{ name: working, dependencies: [] },
			],
		});
		command.mockImplementation(async ({ query }: { query: string }) => {
			if (query.startsWith('SYSTEM RELOAD') && query.includes(broken)) {
				throw new Error('Cannot parse abc.');
			}
		});
		jest.spyOn(console, 'error').mockImplementation(() => {});

		expect(await session().insert(id, 'd.a', [{ id: '1' }])).toEqual({ viewFailure: null, reloadFailures: [failure] });
		expect(await session().deleteRows(id, 'd.a', ['all/1/0'])).toEqual([failure]);
		expect(await session().clear(id, ['d.a'])).toEqual([failure]);
		expect(await session().refresh(id, 'd.mv')).toEqual([failure]);
		expect(statements().filter((query) => query.includes(working))).toHaveLength(4);
	});

	test('rows of a dictionary without its source in the sandbox go to its stand-in', async () => {
		const source = stored('source', 'd.dict');

		respond({ objects: [marker, stored('dictionary', 'd.dict', 'Dictionary', ''), source], columns });
		await session().insert(id, 'd.dict', [{ id: '1' }]);

		expect(insert.mock.calls[0][0].table).toContain(source.table);
	});

	test('rows cannot be put into a dictionary that loads from a copied table', async () => {
		respond({
			objects: [marker, stored('dictionary', 'd.dict', 'Dictionary', ''), stored('table', 'd.feed')],
			columns,
		});

		await expect(session().insert(id, 'd.dict', [{ id: '1' }])).rejects.toThrow('not part of this sandbox');
		expect(insert).not.toHaveBeenCalled();
	});

	test('deletes exactly the selected rows', async () => {
		const table = stored('table', 'd.a');

		respond({ objects: [marker, table] });
		await session().deleteRows(id, 'd.a', ['all/1/0', '20261201-1/3/7']);

		expect(statements()).toEqual([
			`DELETE FROM \`box\`.\`${table.table}\` WHERE (_partition_id, _block_number, _block_offset) IN (('all', 1, 0), ('20261201-1', 3, 7))`,
		]);
	});

	test('deletes with a mutation that waits when ClickHouse cannot analyze a computed column', async () => {
		const table = stored('table', 'd.a');
		const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

		respond({ objects: [marker, table] });
		command.mockImplementation(async ({ query }: { query: string }): Promise<void> => {
			if (query.startsWith('DELETE FROM')) {
				throw Object.assign(new Error("Missing columns: 'item.quantity'"), { type: 'UNKNOWN_IDENTIFIER' });
			}
		});
		await session().deleteRows(id, 'd.a', ['all/1/0']);

		const [last] = command.mock.calls[command.mock.calls.length - 1];

		expect(statements()).toHaveLength(2);
		expect(last.query).toBe(
			`ALTER TABLE \`box\`.\`${table.table}\` DELETE WHERE (_partition_id, _block_number, _block_offset) IN (('all', 1, 0))`,
		);
		expect(last.clickhouse_settings).toMatchObject({ mutations_sync: '1' });
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("Missing columns: 'item.quantity'"));
	});

	test('reports any other error of a delete without trying again', async () => {
		respond({ objects: [marker, stored('table', 'd.a')] });
		command.mockImplementation(async ({ query }: { query: string }): Promise<void> => {
			if (query.startsWith('DELETE FROM')) {
				throw Object.assign(new Error('Not enough privileges'), { type: 'ACCESS_DENIED' });
			}
		});

		await expect(session().deleteRows(id, 'd.a', ['all/1/0'])).rejects.toThrow('Not enough privileges');
		expect(statements()).toHaveLength(1);
	});

	test.each(["x') OR 1 = 1 --/1/1", 'all/1', 'all/1/0)'])('refuses the row id %s', async (rowId) => {
		respond({ objects: [marker, stored('table', 'd.a')] });

		await expect(session().deleteRows(id, 'd.a', [rowId])).rejects.toThrow('could not be identified');
		expect(statements()).toEqual([]);
	});

	describe('copying real rows', () => {
		const realRows = { name: 'stream of the real table' };
		const readReal: jest.Mock = jest.fn();
		const source = (limit: number, engine = 'MergeTree'): SandboxCopySource => ({
			client: { exec: readReal } as unknown as ClickHouseClient,
			table: { database: 'real', table: 'a' },
			engine,
			limit,
		});

		beforeEach(() => {
			readReal.mockReset().mockResolvedValue({ stream: realRows });
			exec.mockResolvedValue({ stream: { resume: jest.fn() } });
			respond({
				objects: [marker, stored('table', 'd.a')],
				columns: [
					{ name: 'id', type: 'UInt64', defaultKind: '' },
					{ name: 'day', type: 'Date', defaultKind: 'MATERIALIZED' },
					{ name: 'label', type: 'String', defaultKind: 'ALIAS' },
					{ name: 'raw', type: 'String', defaultKind: 'EPHEMERAL' },
				],
			});
		});

		test('streams them, with the real values of calculated columns', async () => {
			expect(await session().copyRows(id, 'd.a', source(100))).toEqual({ viewFailure: null, reloadFailures: [] });

			const target = composeSandboxName(id, 'table', 'd.a');

			expect(readReal.mock.calls).toEqual([[{ query: 'SELECT `id`, `day` FROM `real`.`a` LIMIT 100 FORMAT Native' }]]);
			expect(exec.mock.calls).toEqual([
				[
					{
						query: `INSERT INTO \`box\`.\`${target}\` (\`id\`, \`day\`) FORMAT Native`,
						values: realRows,
						clickhouse_settings: expect.objectContaining({ async_insert: 0, insert_allow_materialized_columns: 1 }),
					},
				],
			]);
		});

		test.each([
			['MergeTree', 'MATERIALIZED', '`id`'],
			['Distributed', 'MATERIALIZED', '`id`, `_shard_num`'],
			['MergeTree', '', '`id`, `_shard_num`'],
		])('asks a %s table for the shard number only if it has one', async (engine, defaultKind, columns) => {
			respond({
				objects: [marker, stored('table', 'd.a')],
				columns: [
					{ name: 'id', type: 'UInt64', defaultKind: '' },
					{ name: '_shard_num', type: 'UInt32', defaultKind },
				],
			});

			await session().copyRows(id, 'd.a', source(1, engine));

			expect(readReal).toHaveBeenCalledWith({ query: `SELECT ${columns} FROM \`real\`.\`a\` LIMIT 1 FORMAT Native` });
			expect(exec).toHaveBeenCalledWith(expect.objectContaining({ query: expect.stringContaining(`(${columns})`) }));
		});

		test('reads nothing for a table outside the sandbox', async () => {
			await expect(session().copyRows(id, 'd.other', source(1))).rejects.toThrow('not part of this sandbox');
			expect(readReal).not.toHaveBeenCalled();
		});
	});

	test('rows of a view cannot be changed', async () => {
		respond({ objects: [marker, stored('view', 'd.mv', 'MaterializedView', '')] });

		await expect(session().insert(id, 'd.mv', [{ id: '1' }])).rejects.toThrow('not part of this sandbox');
		await expect(session().deleteRows(id, 'd.mv', ['all/1/0'])).rejects.toThrow('not part of this sandbox');
	});

	test('clears stored rows, but nothing else', async () => {
		const objects = [
			marker,
			stored('table', 'd.a'),
			stored('table', 'd.null', 'Null', 'Null'),
			stored('table', 'd.buffer', 'Buffer', "Buffer('box', 'a', 1, 0, 0, 0, 0, 0, 0)"),
			stored('view', 'd.mv', 'MaterializedView', ''),
			stored('table', 'd.b'),
			stored('table', 'd.dict_table', 'Dictionary', "Dictionary('box.dict')"),
		];

		respond({ objects });
		await session().clear(id, ['d.a', 'd.null', 'd.mv', 'd.dict_table']);

		expect(statements()).toEqual([`TRUNCATE TABLE \`box\`.\`${objects[1].table}\``]);
	});

	test('waits for a refresh to end', async () => {
		const view = stored('view', 'd.mv', 'MaterializedView', '');

		respond({ objects: [marker, view] });
		await session().refresh(id, 'd.mv');

		expect(statements()).toEqual([
			`SYSTEM REFRESH VIEW \`box\`.\`${view.table}\``,
			`SYSTEM WAIT VIEW \`box\`.\`${view.table}\``,
		]);
	});
});

describe('cleanup', () => {
	const objects: Stored[] = [
		marker,
		stored('source', 'd.dict'),
		stored('dictionary', 'd.dict', 'Dictionary', ''),
		stored('table', 'd.a'),
		stored('view', 'd.mv', 'MaterializedView', ''),
	];

	test('drops views first and the marker last', async () => {
		respond({ objects });
		await session().drop(id);

		expect(
			statements().map((query) =>
				query
					.match(/^DROP (\w+) .*?_([a-z]+)_[^_]*`$/)
					?.slice(1)
					.join(' '),
			),
		).toEqual(['VIEW view', 'DICTIONARY dictionary', 'TABLE source', 'TABLE table', 'TABLE marker']);
	});

	test.each([
		['was used recently', objects, { now: 100, expiresAt: 101 }, false],
		['was not used for its lifetime', objects, { now: 102, expiresAt: 101 }, true],
		['has no marker and is young', objects.slice(1), { now: 1797781524 + 60, expiresAt: 0 }, false],
		['has no marker and is old', objects.slice(1), { now: 1797781524 + 121, expiresAt: 0 }, true],
	])('the sweeper looks at a sandbox that %s', async (_, found, expiry, isDropped) => {
		respond({ objects: found, expiry });
		await session().sweep();

		expect(statements().length > 0).toBe(isDropped);
	});

	test('the sweeper leaves tables alone that only look similar', async () => {
		respond({ objects: [{ table: 'chflow_sandbox_notes', engine: 'MergeTree', engineFull: '' }] });
		await session().sweep();

		expect(command).not.toHaveBeenCalled();
	});
});

describe('describeSandboxError', () => {
	test('names the view that rejected the rows', () => {
		const view = composeSandboxName(id, 'view', 'd.mv');
		const message = `Cannot parse string 'x' as UInt8: while executing 'FUNCTION toUInt8(s)': while pushing to view box.\`${view}\`: While executing WaitForAsyncInsert.`;

		expect(describeSandboxError({ code: '6', type: 'CANNOT_PARSE_TEXT', message })).toBe(
			"d.mv failed: Cannot parse string 'x' as UInt8",
		);
	});

	test('a missing right is named for the sandbox database, where it has to be granted', () => {
		const view = composeSandboxName(id, 'view', 'd.my mv');
		const message = `u: Not enough privileges. To execute this query, it's necessary to have the grant SYSTEM VIEWS ON box.\`${view}\`.`;

		expect(describeSandboxError({ code: '497', type: 'ACCESS_DENIED', message })).toBe(
			"Not enough privileges. To execute this query, it's necessary to have the grant SYSTEM VIEWS ON box.*.",
		);
	});

	test('does not show connection details', () => {
		expect(describeSandboxError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 10.0.0.1:8123' })).toBe(
			'The database server refused the connection.',
		);
	});
});
