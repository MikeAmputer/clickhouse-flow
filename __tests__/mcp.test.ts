/**
 * @jest-environment node
 */
import { POST } from '../app/mcp/route';
import { walk, type Edge } from '../app/mcp/lineage';
import { getConfig, getDatabaseConfigs, type ConfigFile, type DatabaseConfig, type McpConfig } from '../app/config';
import { createClient } from '../app/db';
import { getTables, type ChTable } from '../app/db/tables';
import { getColumns, type ChColumn } from '../app/db/columns';
import { loadErrorName, loadTableStats, type ChTableStats } from '../app/db/stats';
import { describeRefreshError } from '../app/mcp/stats';

jest.mock('../app/config', () => ({ getConfig: jest.fn(), getDatabaseConfigs: jest.fn() }));
jest.mock('../app/db', () => ({ createClient: jest.fn() }));
jest.mock('../app/db/tables', () => ({ getTables: jest.fn() }));
jest.mock('../app/db/columns', () => ({ getColumns: jest.fn() }));
jest.mock('../app/db/stats', () => ({ loadErrorName: jest.fn(), loadTableStats: jest.fn() }));

type ToolResult = {
	isError?: boolean;
	content: { type: string; text: string }[];
};

type RpcResponse = {
	result: ToolResult;
};

const databaseConfig: DatabaseConfig = {
	connectionSettings: { url: 'http://secret-host:8123', username: 'secret-user', password: 'secret-password' },
	targetDatabases: ['flow'],
	respectJoins: false,
	joinEdgeStyle: 'NONE',
	distributedEdgeStyle: 'NONE',
	engineArgumentsStyle: 'SHORTEN_LONG',
};

const makeTable = (name: string, engine: string, createCommand: string): ChTable => ({
	database: 'flow',
	name,
	uuid: name,
	engine,
	engineFull: engine,
	createCommand,
	asSelect: null,
	hasOwnData: true,
	hasStats: false,
	partitionKey: '',
	sortingKey: '',
	primaryKey: '',
	samplingKey: '',
});

const makeColumn = (table: string, name: string): ChColumn => ({
	database: 'flow',
	table,
	name,
	type: 'String',
	position: 1,
	defaultKind: '',
	defaultExpression: '',
});

const tables: ChTable[] = [
	makeTable('events', 'MergeTree', 'CREATE TABLE flow.events (user_agent String) ENGINE = MergeTree'),
	makeTable('users', 'MergeTree', 'CREATE TABLE flow.users (id String) ENGINE = MergeTree'),
	makeTable('daily', 'MergeTree', 'CREATE TABLE flow.daily (id String) ENGINE = MergeTree'),
	makeTable(
		'daily_mv',
		'MaterializedView',
		'CREATE MATERIALIZED VIEW flow.daily_mv TO flow.daily AS SELECT id FROM flow.events JOIN flow.users USING id',
	),
	makeTable('report', 'View', 'CREATE VIEW flow.report AS SELECT id FROM flow.daily '),
];

const columns: ChColumn[] = [makeColumn('events', 'user_agent'), makeColumn('users', 'id')];

const close: jest.Mock = jest.fn();

const useConfig = (mcpConfig: McpConfig): void => {
	jest.mocked(getConfig).mockReturnValue({ mcpConfig } as ConfigFile);
};

const request = (body: object, headers: Record<string, string> = {}): Request =>
	new Request('http://localhost:3000/mcp', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
	});

const listTools = (headers: Record<string, string> = {}): Promise<Response> =>
	POST(request({ method: 'tools/list', params: {} }, headers));

const callTool = async (name: string, args: object): Promise<ToolResult> => {
	const response = await POST(request({ method: 'tools/call', params: { name, arguments: args } }));
	const body: string = await response.text();
	const json: string = body.startsWith('{') ? body : (body.match(/^data: (.+)$/m) as RegExpMatchArray)[1];

	return (JSON.parse(json) as RpcResponse).result;
};

const callJson = async (name: string, args: object): Promise<unknown> =>
	JSON.parse((await callTool(name, args)).content[0].text);

beforeEach(() => {
	useConfig({ enabled: true });
	jest.mocked(getDatabaseConfigs).mockReturnValue(new Map([['flow', databaseConfig]]));
	jest.mocked(createClient).mockReturnValue({ close } as unknown as ReturnType<typeof createClient>);
	jest.mocked(getTables).mockResolvedValue(tables);
	jest.mocked(getColumns).mockResolvedValue(columns);
	jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	jest.restoreAllMocks();
});

describe('access', () => {
	test('is hidden when disabled', async () => {
		useConfig({ enabled: false });

		expect((await listTools()).status).toBe(404);
	});

	test('is not enabled by a truthy non-boolean', async () => {
		useConfig({ enabled: 'false' as unknown as boolean });

		expect((await listTools()).status).toBe(404);
	});

	test('rejects requests with an Origin header', async () => {
		expect((await listTools({ Origin: 'http://evil.example' })).status).toBe(403);
	});

	test.each([
		['no header', {}],
		['a wrong token', { Authorization: 'Bearer wrong' }],
		['another scheme', { Authorization: 'Basic secret' }],
	])('rejects %s when a token is configured', async (_, headers) => {
		useConfig({ enabled: true, token: 'secret' });

		expect((await listTools(headers as Record<string, string>)).status).toBe(401);
	});

	test.each<[string, unknown]>([
		['empty', ''],
		['blank', '   '],
		['null', null],
		['not a string', 12345],
	])('refuses every request when the token is %s', async (_, token) => {
		useConfig({ enabled: true, token: token as string });

		expect((await listTools()).status).toBe(503);
		expect((await listTools({ Authorization: 'Bearer anything' })).status).toBe(503);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining('token is empty or not a string'));
	});

	test('stays hidden when disabled, whatever the token is', async () => {
		useConfig({ enabled: false, token: '' });

		expect((await listTools()).status).toBe(404);
	});

	test('accepts the configured token', async () => {
		useConfig({ enabled: true, token: 'secret' });

		expect((await listTools({ Authorization: 'Bearer secret' })).status).toBe(200);
	});
});

describe('tools', () => {
	test('list_databases returns names without connection settings', async () => {
		const result = await callTool('list_databases', {});

		expect(JSON.parse(result.content[0].text)).toEqual({ connections: [{ connection: 'flow', databases: ['flow'] }] });
		expect(result.content[0].text).not.toContain('secret');
	});

	test('search matches column names', async () => {
		expect(await callJson('search', { connection: 'flow', query: 'USER_AG' })).toEqual({
			total: 1,
			matches: [
				{ table: 'flow.events', engine: 'MergeTree', matchedColumns: [{ name: 'user_agent', type: 'String' }] },
			],
		});
	});

	describe('find_usages', () => {
		const find = (identifier: string): Promise<unknown> => callJson('find_usages', { connection: 'flow', identifier });

		beforeEach(() => {
			jest
				.mocked(getTables)
				.mockResolvedValue([
					...tables,
					makeTable(
						'agents_mv',
						'MaterializedView',
						'CREATE MATERIALIZED VIEW flow.agents_mv TO flow.daily AS\nSELECT\n  lower(user_agent) AS id\nFROM flow.events',
					),
				]);
		});

		test('finds a column that a view uses without exposing it', async () => {
			expect(await find('user_agent')).toEqual({
				total: 2,
				matches: [
					{
						table: 'flow.agents_mv',
						engine: 'MaterializedView',
						lines: [{ line: 3, text: 'lower(user_agent) AS id' }],
					},
					{
						table: 'flow.events',
						engine: 'MergeTree',
						lines: [{ line: 1, text: 'CREATE TABLE flow.events (user_agent String) ENGINE = MergeTree' }],
					},
				],
			});
		});

		test('ignores case', async () => {
			expect(await find('USER_AGENT')).toMatchObject({ total: 2 });
		});

		test.each(['user', 'agent', 'user_agen'])('matches whole words only: %s', async (identifier) => {
			expect(await find(identifier)).toEqual({ total: 0, matches: [] });
		});

		test('treats the identifier as text rather than a pattern', async () => {
			expect(await find('user.agent')).toEqual({ total: 0, matches: [] });
			expect(await find('lower(user_agent)')).toMatchObject({ total: 1 });
		});

		test('applies the limit but reports the full total', async () => {
			expect(await callJson('find_usages', { connection: 'flow', identifier: 'user_agent', limit: 1 })).toMatchObject({
				total: 2,
				matches: [{ table: 'flow.agents_mv' }],
			});
		});
	});

	describe('unresolved references', () => {
		const orphan = makeTable(
			'orphan_mv',
			'MaterializedView',
			'CREATE MATERIALIZED VIEW flow.orphan_mv TO flow.dropped_target AS SELECT id FROM flow.events JOIN other.accounts USING id',
		);
		const target = { name: 'flow.dropped_target', direction: 'writes', type: 'data', reason: 'not_found' };
		const accounts = { name: 'other.accounts', direction: 'reads', type: 'join', reason: 'database_not_covered' };
		const referencedBy = 'flow.orphan_mv';

		beforeEach(() => {
			jest.mocked(getTables).mockResolvedValue([...tables, orphan]);
		});

		test('get_table lists missing and uncovered references', async () => {
			expect(await callJson('get_table', { connection: 'flow', table: 'orphan_mv' })).toMatchObject({
				unresolvedReferences: [
					{ referencedBy, ...target },
					{ referencedBy, ...accounts },
				],
			});
		});

		test('get_table has no such field when everything resolves', async () => {
			expect(await callJson('get_table', { connection: 'flow', table: 'daily_mv' })).not.toHaveProperty(
				'unresolvedReferences',
			);
		});

		test('downstream lineage reports writes to objects it cannot see', async () => {
			expect(
				await callJson('get_lineage', { connection: 'flow', table: 'events', direction: 'downstream' }),
			).toMatchObject({ downstream: { unresolvedReferences: [{ referencedBy, ...target }] } });
		});

		test('upstream lineage reports reads from objects it cannot see', async () => {
			expect(
				await callJson('get_lineage', { connection: 'flow', table: 'orphan_mv', direction: 'upstream' }),
			).toMatchObject({ upstream: { unresolvedReferences: [{ referencedBy, ...accounts }] } });
		});
	});

	test('get_table returns the definition and direct neighbors', async () => {
		expect(await callJson('get_table', { connection: 'flow', table: 'daily_mv' })).toMatchObject({
			table: 'flow.daily_mv',
			kind: 'materialized-view',
			readsFrom: [
				{ table: 'flow.events', type: 'data' },
				{ table: 'flow.users', type: 'join' },
			],
			feeds: [{ table: 'flow.daily', type: 'data' }],
		});
	});

	test('get_lineage follows dependencies transitively', async () => {
		expect(await callJson('get_lineage', { connection: 'flow', table: 'events', direction: 'downstream' })).toEqual({
			table: 'flow.events',
			downstream: {
				tables: [
					{ table: 'flow.daily_mv', engine: 'MaterializedView', depth: 1 },
					{ table: 'flow.daily', engine: 'MergeTree', depth: 2 },
					{ table: 'flow.report', engine: 'View', depth: 3 },
				],
				edges: [
					{ from: 'flow.events', to: 'flow.daily_mv', type: 'data' },
					{ from: 'flow.daily_mv', to: 'flow.daily', type: 'data' },
					{ from: 'flow.daily', to: 'flow.report', type: 'data' },
				],
				truncated: false,
			},
			lineageCaveat: expect.stringContaining('not proof'),
		});
	});

	test('get_lineage includes joins even when the connection hides them on the canvas', async () => {
		expect(
			await callJson('get_lineage', { connection: 'flow', table: 'users', direction: 'downstream' }),
		).toMatchObject({
			downstream: { edges: expect.arrayContaining([{ from: 'flow.users', to: 'flow.daily_mv', type: 'join' }]) },
		});
	});

	test('reports an unknown table', async () => {
		const result = await callTool('get_table', { connection: 'flow', table: 'missing' });

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain('"missing" was not found');
	});

	test('asks to qualify an ambiguous name', async () => {
		jest.mocked(getTables).mockResolvedValue([...tables, { ...tables[0], database: 'other' }]);

		const result = await callTool('get_table', { connection: 'flow', table: 'events' });

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain('flow.events, other.events');
	});

	test('reports an unknown connection', async () => {
		const result = await callTool('search', { connection: 'nope', query: 'x' });

		expect(result).toMatchObject({ isError: true });
		expect(result.content[0].text).toContain('Available: flow');
	});

	test('describes a database failure without the original message and closes the client', async () => {
		jest.mocked(getTables).mockRejectedValue(Object.assign(new Error('secret-user: no access'), { code: '497' }));

		const result = await callTool('search', { connection: 'flow', query: 'x' });

		expect(result).toMatchObject({
			isError: true,
			content: [{ type: 'text', text: 'Could not load "flow". The database user lacks the required permissions.' }],
		});
		expect(close).toHaveBeenCalled();
	});
});

describe('list_tables', () => {
	test('lists every object with its engine, sorted by name', async () => {
		expect(await callJson('list_tables', { connection: 'flow' })).toEqual({
			total: 5,
			tables: [
				{ table: 'flow.daily', engine: 'MergeTree' },
				{ table: 'flow.daily_mv', engine: 'MaterializedView' },
				{ table: 'flow.events', engine: 'MergeTree' },
				{ table: 'flow.report', engine: 'View' },
				{ table: 'flow.users', engine: 'MergeTree' },
			],
		});
	});

	test.each(['.inner.daily_mv', '.inner_id.0b3c', '.tmp.inner.daily_mv', '.tmp.inner_id.0b3c'])(
		'leaves out the internal table %s, also from the total',
		async (name) => {
			jest.mocked(getTables).mockResolvedValue([...tables, makeTable(name, 'MergeTree', '')]);

			expect(await callJson('list_tables', { connection: 'flow', engine: 'MergeTree' })).toEqual({
				total: 3,
				tables: [
					{ table: 'flow.daily', engine: 'MergeTree' },
					{ table: 'flow.events', engine: 'MergeTree' },
					{ table: 'flow.users', engine: 'MergeTree' },
				],
			});
		},
	);

	test('keeps a table that merely has "inner" in its name', async () => {
		jest.mocked(getTables).mockResolvedValue([makeTable('inner_events', 'MergeTree', '')]);

		expect(await callJson('list_tables', { connection: 'flow' })).toMatchObject({ total: 1 });
	});

	test('filters by part of the engine name, ignoring case', async () => {
		expect(await callJson('list_tables', { connection: 'flow', engine: 'view' })).toEqual({
			total: 2,
			tables: [
				{ table: 'flow.daily_mv', engine: 'MaterializedView' },
				{ table: 'flow.report', engine: 'View' },
			],
		});
	});

	test('pages with limit and offset and reports the full total', async () => {
		expect(await callJson('list_tables', { connection: 'flow', limit: 2, offset: 3 })).toEqual({
			total: 5,
			tables: [
				{ table: 'flow.report', engine: 'View' },
				{ table: 'flow.users', engine: 'MergeTree' },
			],
		});
	});
});

describe('get_table_stats', () => {
	const stats: ChTableStats = {
		rows: 42,
		bytesOnDisk: 1000,
		uncompressedBytes: 4000,
		activeParts: 2,
		partitions: 1,
		lastModified: '2026-01-02 03:04:05',
		refresh: null,
	};

	test('returns the stats of the resolved table', async () => {
		jest.mocked(loadTableStats).mockResolvedValue(stats);

		const { refresh, ...expected } = stats;

		expect(await callJson('get_table_stats', { connection: 'flow', table: 'events' })).toEqual({
			table: 'flow.events',
			engine: 'MergeTree',
			...expected,
			note: expect.stringContaining('one server'),
		});
		expect(jest.mocked(loadTableStats).mock.calls[0].slice(1)).toEqual([['flow'], 'flow.events']);
	});

	test('returns the refresh state with the error code and name, without the message', async () => {
		jest.mocked(loadErrorName).mockResolvedValue('CANNOT_PARSE_TEXT');
		jest.mocked(loadTableStats).mockResolvedValue({
			...stats,
			refresh: {
				status: 'Scheduled',
				lastSuccess: null,
				durationMs: null,
				nextRefresh: '2026-01-02 04:04:05',
				rowsRead: 1,
				rowsWritten: 0,
				retries: 3,
				exception:
					"Code: 6. DB::Exception: Cannot parse string 'john@acme.com' as UInt32. (CANNOT_PARSE_TEXT) (version 25.8.1.1 (official build))",
			},
		});

		const result = await callTool('get_table_stats', { connection: 'flow', table: 'daily_mv' });

		expect(JSON.parse(result.content[0].text)).toMatchObject({
			refresh: { status: 'Scheduled', retries: 3, error: { code: 6, name: 'CANNOT_PARSE_TEXT' } },
		});
		expect(result.content[0].text).not.toContain('john');
		expect(result.content[0].text).not.toContain('exception');
	});

	test('reports a table without stats', async () => {
		jest.mocked(loadTableStats).mockResolvedValue(null);

		expect(await callTool('get_table_stats', { connection: 'flow', table: 'events' })).toMatchObject({
			isError: true,
			content: [{ type: 'text', text: 'No stats are available for "flow.events".' }],
		});
	});

	test('does not query stats for an unknown table', async () => {
		jest.mocked(loadTableStats).mockClear();

		expect(await callTool('get_table_stats', { connection: 'flow', table: 'missing' })).toMatchObject({
			isError: true,
		});
		expect(loadTableStats).not.toHaveBeenCalled();
	});

	test('describes a database failure without the original message', async () => {
		jest.mocked(loadTableStats).mockRejectedValue(Object.assign(new Error('secret-user: no access'), { code: '497' }));

		expect(await callTool('get_table_stats', { connection: 'flow', table: 'events' })).toMatchObject({
			isError: true,
			content: [{ type: 'text', text: 'Could not load "flow". The database user lacks the required permissions.' }],
		});
	});
});

describe('describeRefreshError', () => {
	const client = {} as ReturnType<typeof createClient>;

	beforeEach(() => {
		jest.mocked(loadErrorName).mockReset();
		jest.mocked(loadErrorName).mockResolvedValue('CANNOT_PARSE_TEXT');
	});

	test.each<string>([
		"Code: 6. DB::Exception: Cannot parse string 'john@acme.com' as UInt32. (CANNOT_PARSE_TEXT) (version 25.8.1.1 (official build))",
		"Code: 6. DB::Exception: Cannot parse string 'john@acme.com' as UInt32. (CANNOT_PARSE_TEXT), Stack trace (when copying this message, always include the lines below):",
		"Code: 6. DB::Exception: Cannot parse string 'x (AKIAIOSFODNN7EXAMPLE), Stack trace' as UInt32. (CANNOT_PARSE_TEXT) (version 25.8.1.1)",
		"Code: 6. DB::Exception: Cannot parse string 'x (AKIAIOSFODNN7EXAMPLE) (version' as UInt32",
		"Code: 6. DB::Exception: Cannot parse string '(AKIAIOSFODNN7EXAMPLE)",
	])('takes the name from the code and nothing from the message: %s', async (exception) => {
		expect(await describeRefreshError(client, exception)).toEqual({ code: 6, name: 'CANNOT_PARSE_TEXT' });
		expect(loadErrorName).toHaveBeenCalledWith(client, 6);
	});

	test.each<string | null>([null, ''])('is null when there is no error: %p', async (exception) => {
		expect(await describeRefreshError(client, exception)).toBeNull();
		expect(loadErrorName).not.toHaveBeenCalled();
	});

	test.each(['something went wrong (AKIAIOSFODNN7EXAMPLE)', 'Message first. Code: 6. (AKIAIOSFODNN7EXAMPLE)'])(
		'has neither code nor name when the text does not start with a code: %s',
		async (exception) => {
			expect(await describeRefreshError(client, exception)).toEqual({ code: null, name: null });
			expect(loadErrorName).not.toHaveBeenCalled();
		},
	);

	test('has no name when ClickHouse does not know the code', async () => {
		jest.mocked(loadErrorName).mockResolvedValue(null);

		expect(await describeRefreshError(client, 'Code: 999999. DB::Exception: x')).toEqual({
			code: 999999,
			name: null,
		});
	});

	test('keeps the code when the lookup fails', async () => {
		jest.mocked(loadErrorName).mockRejectedValue(new Error('connection reset'));

		expect(await describeRefreshError(client, 'Code: 6. DB::Exception: x')).toEqual({ code: 6, name: null });
	});
});

describe('compare', () => {
	const inDatabase = (database: string, name: string, engine: string, createCommand: string): ChTable => ({
		...makeTable(name, engine, createCommand),
		database,
		asSelect: createCommand.match(/ AS (SELECT .*)$/)?.[1] ?? null,
	});
	const column = (database: string, table: string, name: string, type: string): ChColumn => ({
		...makeColumn(table, name),
		database,
		type,
	});

	const schemas: Record<string, { tables: ChTable[]; columns: ChColumn[] }> = {
		prod: {
			tables: [
				inDatabase('prod', 'events', 'MergeTree', 'CREATE TABLE prod.events (id UInt32) ENGINE = MergeTree'),
				inDatabase('prod', 'users', 'MergeTree', 'CREATE TABLE prod.users (id UInt32) ENGINE = MergeTree'),
				inDatabase('prod', 'legacy', 'MergeTree', 'CREATE TABLE prod.legacy (id UInt32) ENGINE = MergeTree'),
				inDatabase('prod', 'report', 'View', 'CREATE VIEW prod.report AS SELECT id FROM prod.events'),
			],
			columns: [column('prod', 'events', 'id', 'UInt32'), column('prod', 'users', 'id', 'UInt32')],
		},
		dev: {
			tables: [
				inDatabase(
					'dev',
					'events',
					'MergeTree',
					'CREATE TABLE dev.events (id UInt64, source String) ENGINE = MergeTree',
				),
				inDatabase('dev', 'users', 'MergeTree', 'CREATE TABLE dev.users (id UInt32) ENGINE = MergeTree'),
				inDatabase('dev', 'fresh', 'MergeTree', 'CREATE TABLE dev.fresh (id UInt32) ENGINE = MergeTree'),
				inDatabase(
					'dev',
					'report',
					'View',
					'CREATE VIEW dev.report AS SELECT id FROM dev.events JOIN dev.users USING id',
				),
			],
			columns: [
				column('dev', 'events', 'id', 'UInt64'),
				{ ...column('dev', 'events', 'source', 'String'), position: 2 },
				column('dev', 'users', 'id', 'UInt32'),
			],
		},
	};

	const compare = (args: object = {}): Promise<unknown> => callJson('compare', { from: 'prod', to: 'dev', ...args });

	beforeEach(() => {
		jest.mocked(getDatabaseConfigs).mockReturnValue(
			new Map([
				['prod', { ...databaseConfig, targetDatabases: ['prod'] }],
				['dev', { ...databaseConfig, targetDatabases: ['dev'] }],
			]),
		);
		jest.mocked(getTables).mockImplementation(async (_, databases) => schemas[databases[0]].tables);
		jest.mocked(getColumns).mockImplementation(async (_, databases) => schemas[databases[0]].columns);
	});

	test('summarizes the objects that differ, without definitions', async () => {
		const result = await callTool('compare', { from: 'prod', to: 'dev' });

		expect(JSON.parse(result.content[0].text)).toMatchObject({
			from: 'prod',
			to: 'dev',
			summary: { added: 1, removed: 1, changed: 2, environment_only: 0, same: 1 },
			objects: [
				{ name: 'events', status: 'changed', columns: { added: ['source'], changed: ['id'] } },
				{ name: 'fresh', status: 'added' },
				{ name: 'legacy', status: 'removed' },
				{ name: 'report', status: 'changed', changes: expect.arrayContaining(['query']) },
			],
		});
		expect(result.content[0].text).not.toContain('CREATE');
	});

	test('"added" and "removed" follow the direction', async () => {
		expect(await callJson('compare', { from: 'dev', to: 'prod' })).toMatchObject({
			objects: expect.arrayContaining([
				{ name: 'fresh', status: 'removed' },
				{ name: 'legacy', status: 'added' },
			]),
		});
	});

	test('reports dependencies that appeared, even if the connections hide joins', async () => {
		jest.mocked(getDatabaseConfigs).mockReturnValue(
			new Map([
				['prod', { ...databaseConfig, targetDatabases: ['prod'], joinEdgeStyle: 'NONE', respectJoins: false }],
				['dev', { ...databaseConfig, targetDatabases: ['dev'], joinEdgeStyle: 'NONE', respectJoins: false }],
			]),
		);

		expect(await compare()).toMatchObject({
			totalEdgeChanges: 1,
			edges: [{ source: 'users', target: 'report', status: 'added', fromType: null, toType: 'join' }],
		});
	});

	test('the limit applies to the list but not to the counts', async () => {
		expect(await compare({ limit: 1 })).toMatchObject({
			summary: { added: 1, removed: 1, changed: 2 },
			objects: [{ name: 'events' }],
		});
	});

	test('returns columns and both definitions of one object', async () => {
		expect(await compare({ table: 'events' })).toMatchObject({
			name: 'events',
			status: 'changed',
			columns: [
				{ name: 'id', status: 'changed', from: { type: 'UInt32' }, to: { type: 'UInt64' } },
				{ name: 'source', status: 'added', from: null, to: { type: 'String' } },
			],
			definitions: {
				from: 'CREATE TABLE prod.events (id UInt32) ENGINE = MergeTree',
				to: 'CREATE TABLE dev.events (id UInt64, source String) ENGINE = MergeTree',
			},
		});
	});

	test('accepts the full name from either side', async () => {
		expect(await compare({ table: 'dev.fresh' })).toMatchObject({
			name: 'fresh',
			status: 'added',
			definitions: { from: null, to: expect.stringContaining('dev.fresh') },
		});
	});

	test('reports an object that is in neither connection', async () => {
		expect(await callTool('compare', { from: 'prod', to: 'dev', table: 'nope' })).toMatchObject({
			isError: true,
			content: [{ type: 'text', text: '"nope" was not found in "prod" or in "dev".' }],
		});
	});

	test('reports an unknown connection', async () => {
		const result = await callTool('compare', { from: 'prod', to: 'staging' });

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain('Unknown connection "staging"');
	});

	test('explains why connections with different sets of databases cannot be compared', async () => {
		jest.mocked(getDatabaseConfigs).mockReturnValue(
			new Map([
				['prod', { ...databaseConfig, targetDatabases: ['prod', 'extra'] }],
				['dev', { ...databaseConfig, targetDatabases: ['dev'] }],
			]),
		);

		const result = await callTool('compare', { from: 'prod', to: 'dev' });

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain('several target databases');
	});
});

describe('display settings', () => {
	const engineFull = "Distributed('cluster', 'flow', 'events', rand())";
	const distributed: ChTable = {
		...makeTable('events_all', 'Distributed', `CREATE TABLE flow.events_all (id String) ENGINE = ${engineFull}`),
		engineFull,
	};

	const snapshot = async (): Promise<string[]> => {
		const names: string[] = [...tables, distributed].map((t) => t.name);
		const results: ToolResult[] = [
			await callTool('list_databases', {}),
			await callTool('search', { connection: 'flow', query: 'flow.' }),
			await callTool('find_usages', { connection: 'flow', identifier: 'id' }),
			await callTool('list_tables', { connection: 'flow' }),
			await callTool('compare', { from: 'flow', to: 'flow' }),
		];

		for (const table of names) {
			results.push(await callTool('get_table', { connection: 'flow', table }));
			results.push(await callTool('get_lineage', { connection: 'flow', table }));
		}

		return results.map((result) => result.content[0].text);
	};

	let baseline: string[];

	beforeEach(async () => {
		jest.mocked(getTables).mockResolvedValue([...tables, distributed]);
		baseline = await snapshot();
	});

	test('the baseline has join edges, distributed edges and full engine arguments', () => {
		const output = baseline.join('\n');

		expect(output).toContain('"type": "join"');
		expect(output).toContain('"type": "distributed"');
		expect(output).toContain(engineFull);
	});

	test.each<Partial<DatabaseConfig>>([
		{ engineArgumentsStyle: 'SHORTEN_LONG' },
		{ engineArgumentsStyle: 'SHORTEN_ALL' },
		{ engineArgumentsStyle: 'FULL' },
		{ engineArgumentsStyle: 'ROWS' },
		{ joinEdgeStyle: 'NONE', respectJoins: false },
		{ joinEdgeStyle: 'COMMON', respectJoins: true },
		{ joinEdgeStyle: 'DASHED', respectJoins: true },
		{ distributedEdgeStyle: 'NONE' },
		{ distributedEdgeStyle: 'COMMON' },
		{ distributedEdgeStyle: 'DASHED' },
		{ distributedEdgeStyle: 'DOTTED' },
		{ presentationDatabase: 'flow' },
		{ presentationDatabase: 'something_else' },
	])('database setting %o does not change any result', async (override) => {
		jest.mocked(getDatabaseConfigs).mockReturnValue(new Map([['flow', { ...databaseConfig, ...override }]]));

		expect(await snapshot()).toEqual(baseline);
	});

	test.each<Partial<ConfigFile>>([
		{ materializedViewsConfig: { renderMode: 'ROWS' } },
		{ materializedViewsConfig: { renderMode: 'AS_SELECT' } },
		{ materializedViewsConfig: { renderMode: 'CREATE_COMMAND' } },
		{ canvasConfig: { snapToGrid: false, gridSize: 99, backgroundColor: '#ff0000', autoFitView: false } },
		{ exportConfig: { format: 'SVG', padding: 500 } },
	])('app setting %o does not change any result', async (override) => {
		jest.mocked(getConfig).mockReturnValue({ mcpConfig: { enabled: true }, ...override } as ConfigFile);

		expect(await snapshot()).toEqual(baseline);
	});
});

describe('walk', () => {
	const edge = (from: string, to: string): Edge => ({ from, to, type: 'data' });
	const chain: Edge[] = [edge('a', 'b'), edge('b', 'c'), edge('c', 'd')];

	test('walks upstream', () => {
		expect(walk(chain, 'c', 'upstream').tables).toEqual([
			{ table: 'b', depth: 1 },
			{ table: 'a', depth: 2 },
		]);
	});

	test('stops at the depth limit and says so', () => {
		expect(walk(chain, 'a', 'downstream', 2)).toMatchObject({
			tables: [
				{ table: 'b', depth: 1 },
				{ table: 'c', depth: 2 },
			],
			truncated: true,
		});
	});

	test('is not truncated when the limit reaches the end', () => {
		expect(walk(chain, 'a', 'downstream', 3).truncated).toBe(false);
	});

	test('terminates on a cycle', () => {
		expect(walk([...chain, edge('d', 'a')], 'a', 'downstream').tables).toHaveLength(3);
	});

	test('reports the shortest depth', () => {
		expect(walk([...chain, edge('a', 'c')], 'a', 'downstream').tables).toContainEqual({ table: 'c', depth: 1 });
	});
});
