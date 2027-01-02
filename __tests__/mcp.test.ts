/**
 * @jest-environment node
 */
import { format } from 'sql-formatter';
import { POST } from '../app/mcp/route';
import { findRowEffects, walk, type Edge } from '../app/mcp/lineage';
import {
	getConfig,
	getDatabaseConfigs,
	type ColumnLineageConfig,
	type ConfigFile,
	type DatabaseConfig,
	type McpConfig,
	type StylingConfig,
} from '../app/config';
import { createClient } from '../app/db';
import { getTables, type ChTable } from '../app/db/tables';
import { getColumns, type ChColumn } from '../app/db/columns';
import { loadRemoteClusters } from '../app/db/clusters';
import { loadAllTableStats, loadErrorName, loadServerTime, loadTableStats, type TableStats } from '../app/db/stats';
import { describeRefreshError } from '../app/mcp/stats';

jest.mock('sql-formatter', () => ({ format: jest.fn(jest.requireActual('sql-formatter').format) }));
jest.mock('../app/config', () => ({ getConfig: jest.fn(), getDatabaseConfigs: jest.fn() }));
jest.mock('../app/db', () => ({ createClient: jest.fn() }));
jest.mock('../app/db/tables', () => ({ getTables: jest.fn() }));
jest.mock('../app/db/columns', () => ({ getColumns: jest.fn() }));
jest.mock('../app/db/clusters', () => ({ loadRemoteClusters: jest.fn() }));
jest.mock('../app/db/stats', () => ({
	loadAllTableStats: jest.fn(),
	loadErrorName: jest.fn(),
	loadServerTime: jest.fn(),
	loadTableStats: jest.fn(),
}));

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
};

const stylingConfig: StylingConfig = {
	joinEdgeStyle: 'DASHED',
	distributedEdgeStyle: 'DOTTED',
	influenceEdgeStyle: 'NONE',
	engineArgumentsStyle: 'SHORTEN_LONG',
	materializedViewStyle: 'AS_SELECT',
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

const columnLineageConfig: ColumnLineageConfig = { maxSteps: 100_000 };

const useConfig = (mcpConfig: McpConfig, { maxSteps }: ColumnLineageConfig = columnLineageConfig): void => {
	jest.mocked(getConfig).mockReturnValue({
		mcpConfig,
		stylingConfig,
		columnLineageConfig: { maxSteps },
	} as ConfigFile);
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
	jest.mocked(loadRemoteClusters).mockResolvedValue(new Set());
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

	test.each(['secret ', ' secret', 'secret\n'])('accepts a token configured as %j', async (token) => {
		useConfig({ enabled: true, token });

		expect((await listTools({ Authorization: 'Bearer secret' })).status).toBe(200);
		expect((await listTools({ Authorization: 'Bearer wrong' })).status).toBe(401);
	});
});

describe('tools', () => {
	test('list_databases returns names without connection settings', async () => {
		const result = await callTool('list_databases', {});

		expect(JSON.parse(result.content[0].text)).toEqual({ connections: [{ connection: 'flow', databases: ['flow'] }] });
		expect(result.content[0].text).not.toContain('secret');
	});

	describe('instructions', () => {
		const readInstructions = async (): Promise<string> => {
			const response = await POST(
				request({
					method: 'initialize',
					params: {
						protocolVersion: '2025-06-18',
						capabilities: {},
						clientInfo: { name: 'test', version: '1' },
					},
				}),
			);

			const text: string = await response.text();
			const json: string = text.startsWith('{') ? text : (text.match(/^data: (.+)$/m) as RegExpMatchArray)[1];

			return (JSON.parse(json) as { result: { instructions: string } }).result.instructions;
		};

		test('name the connections without their settings', async () => {
			jest.mocked(getDatabaseConfigs).mockReturnValue(
				new Map([
					['production', { ...databaseConfig, targetDatabases: ['shop', 'logs'] }],
					['staging', { ...databaseConfig, targetDatabases: ['shop'] }],
				]),
			);

			const text: string = await readInstructions();

			expect(text).toContain('as "connection"');
			expect(text).toContain(': "production" (databases: shop, logs); "staging" (databases: shop). ');
			expect(text).not.toContain('secret');
		});

		test('do not name very many connections', async () => {
			jest
				.mocked(getDatabaseConfigs)
				.mockReturnValue(new Map(Array.from({ length: 51 }, (_, index) => [`c${index}`, databaseConfig])));

			const text: string = await readInstructions();

			expect(text).toContain('Start with list_databases');
			expect(text).not.toContain('c50');
		});
	});

	test('no description is so long that Claude Code cuts it', async () => {
		const text: string = await (await listTools()).text();
		const json: string = text.startsWith('{') ? text : (text.match(/^data: (.+)$/m) as RegExpMatchArray)[1];
		const { result } = JSON.parse(json) as { result: { tools: { name: string; description: string }[] } };

		expect(result.tools.filter(({ description }) => description.length > 4000).map(({ name }) => name)).toEqual([]);
	});

	describe('get_lineage with definitions', () => {
		test('adds the query of each object that has one', async () => {
			expect(
				await callJson('get_lineage', {
					connection: 'flow',
					table: 'report',
					direction: 'upstream',
					definitions: true,
				}),
			).toMatchObject({
				query: tables[4].createCommand,
				upstream: {
					tables: [
						{ table: 'flow.daily', depth: 1 },
						{ table: 'flow.daily_mv', query: tables[3].createCommand },
						{ table: 'flow.events' },
						{ table: 'flow.users' },
					],
				},
			});
		});

		test('has no queries unless asked', async () => {
			const result = await callTool('get_lineage', { connection: 'flow', table: 'report' });

			expect(result.content[0].text).not.toContain('SELECT');
		});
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
						lines: [{ line: 4, text: 'lower(user_agent) AS id' }],
					},
					{
						table: 'flow.events',
						engine: 'MergeTree',
						lines: [
							{
								line: 1,
								text: 'CREATE TABLE flow.events (user_agent String) ENGINE = MergeTree',
								columns: ['user_agent'],
							},
						],
					},
				],
			});
		});

		test('ignores case only if asked to, and says that there is another spelling', async () => {
			expect(await find('USER_AGENT')).toEqual({
				note: expect.stringContaining('set caseSensitive to false'),
				total: 0,
				matches: [],
			});
			expect(
				await callJson('find_usages', { connection: 'flow', identifier: 'USER_AGENT', caseSensitive: false }),
			).toMatchObject({ total: 2, matches: [{ lines: [{ line: 4 }] }, { lines: [{ line: 1 }] }] });
		});

		test.each(['user', 'agent', 'user_agen'])('matches whole words only: %s', async (identifier) => {
			expect(await find(identifier)).toEqual({ total: 0, matches: [] });
		});

		test('treats the identifier as text rather than a pattern', async () => {
			expect(await find('user*agent')).toEqual({ total: 0, matches: [] });
			expect(await find('lower(user_agent)')).toMatchObject({ total: 1 });
		});

		test('applies the limit but reports the full total', async () => {
			expect(await callJson('find_usages', { connection: 'flow', identifier: 'user_agent', limit: 1 })).toMatchObject({
				total: 2,
				matches: [{ table: 'flow.agents_mv' }],
			});
		});

		test('finds text whose spacing changes when a definition is formatted', async () => {
			const dictionary = 'CREATE DICTIONARY flow.dict (id UInt64) PRIMARY KEY id LAYOUT(HASHED()) LIFETIME(0)';
			jest.mocked(getTables).mockResolvedValue([...tables, makeTable('dict', 'Dictionary', dictionary)]);

			expect(await find('LIFETIME (0)')).toMatchObject({
				total: 1,
				matches: [{ table: 'flow.dict', lines: [{ line: 1, text: expect.stringContaining('LIFETIME (0)') }] }],
			});
			expect(await find('LIFETIME(0)')).toEqual({ total: 0, matches: [] });
		});

		test('formats only the definitions it returns', async () => {
			const views: ChTable[] = Array.from({ length: 20 }, (_, index) =>
				makeTable(`view_${index}`, 'View', `CREATE VIEW flow.view_${index} AS SELECT page_url FROM flow.events`),
			);
			jest.mocked(getTables).mockResolvedValue(views);
			jest.mocked(format).mockClear();

			expect(await callJson('find_usages', { connection: 'flow', identifier: 'page_url', limit: 3 })).toMatchObject({
				total: 20,
				matches: [{ table: 'flow.view_0' }, { table: 'flow.view_1' }, { table: 'flow.view_10' }],
			});
			expect(format).toHaveBeenCalledTimes(3);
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

	describe('a definition with unknown syntax', () => {
		beforeEach(() => {
			const statement = 'CREATE VIEW flow.odd FANCY CLAUSE AS SELECT id FROM flow.daily';

			jest.mocked(getTables).mockResolvedValue([...tables, makeTable('odd', 'View', statement)]);
		});

		test('is reported by get_table, with the references that could be read', async () => {
			expect(await callJson('get_table', { connection: 'flow', table: 'odd' })).toMatchObject({
				partlyRead: true,
				readsFrom: [{ table: 'flow.daily', type: 'data' }],
			});
			expect(await callJson('get_table', { connection: 'flow', table: 'report' })).not.toHaveProperty('partlyRead');
		});

		test('is reported by get_lineage', async () => {
			expect(
				await callJson('get_lineage', { connection: 'flow', table: 'daily', direction: 'downstream' }),
			).toMatchObject({ downstream: { partlyRead: ['flow.odd'] } });
		});
	});

	describe('a computed name of a dictionary', () => {
		const expressions = ["concat('flow', '.rates')"];

		beforeEach(() => {
			const statement = `CREATE VIEW flow.odd AS SELECT dictGet(${expressions[0]}, 'rate', id) FROM flow.daily`;

			jest.mocked(getTables).mockResolvedValue([...tables, makeTable('odd', 'View', statement)]);
		});

		test('is reported by get_table', async () => {
			expect(await callJson('get_table', { connection: 'flow', table: 'odd' })).toMatchObject({
				computedNames: expressions,
			});
			expect(await callJson('get_table', { connection: 'flow', table: 'report' })).not.toHaveProperty('computedNames');
		});

		test('is reported by get_lineage upstream, where the link is missing', async () => {
			const lineageOf = { connection: 'flow', table: 'odd' };

			expect(await callJson('get_lineage', lineageOf)).toMatchObject({
				upstream: { computedNames: [{ table: 'flow.odd', expressions }] },
			});
			expect(await callJson('get_lineage', { ...lineageOf, direction: 'downstream' })).not.toHaveProperty([
				'downstream',
				'computedNames',
			]);
		});
	});

	test('the parameters of a view are reported by get_table', async () => {
		const statement = 'CREATE VIEW flow.since AS SELECT * FROM flow.daily WHERE day >= {since:Date}';

		jest.mocked(getTables).mockResolvedValue([...tables, makeTable('since', 'View', statement)]);

		expect(await callJson('get_table', { connection: 'flow', table: 'since' })).toMatchObject({
			parameters: [{ name: 'since', type: 'Date' }],
		});
		expect(await callJson('get_table', { connection: 'flow', table: 'report' })).not.toHaveProperty('parameters');
	});

	describe('get_lineage paging', () => {
		const lineage = (args: object): Promise<unknown> =>
			callJson('get_lineage', { connection: 'flow', table: 'events', direction: 'downstream', ...args });

		test('returns the closest tables first, with the edges that lead to them', async () => {
			expect(await lineage({ limit: 2 })).toMatchObject({
				downstream: {
					totalTables: 3,
					nextOffset: 2,
					tables: [{ table: 'flow.daily_mv' }, { table: 'flow.daily' }],
					edges: [
						{ from: 'flow.events', to: 'flow.daily_mv', type: 'data' },
						{ from: 'flow.daily_mv', to: 'flow.daily', type: 'data' },
					],
					truncated: false,
				},
			});
		});

		test('returns the rest from nextOffset, and no nextOffset at the end', async () => {
			const result = await lineage({ limit: 2, offset: 2 });

			expect(result).toMatchObject({
				downstream: {
					totalTables: 3,
					tables: [{ table: 'flow.report', depth: 3 }],
					edges: [{ from: 'flow.daily', to: 'flow.report', type: 'data' }],
				},
			});
			expect((result as { downstream: object }).downstream).not.toHaveProperty('nextOffset');
		});

		test('a page carries only the unresolved references of its own tables', async () => {
			jest
				.mocked(getTables)
				.mockResolvedValue([
					...tables,
					makeTable(
						'a_mv',
						'MaterializedView',
						'CREATE MATERIALIZED VIEW flow.a_mv TO flow.gone_a AS SELECT 1 FROM flow.events',
					),
					makeTable(
						'b_mv',
						'MaterializedView',
						'CREATE MATERIALIZED VIEW flow.b_mv TO flow.gone_b AS SELECT 1 FROM flow.events',
					),
				]);

			const namesOn = async (offset: number): Promise<string[]> => {
				const result = (await lineage({ depth: 1, limit: 1, offset })) as {
					downstream: { unresolvedReferences?: { name: string }[] };
				};

				return (result.downstream.unresolvedReferences ?? []).map((reference) => reference.name);
			};

			expect(await namesOn(0)).toEqual([]);
			expect(await namesOn(1)).toEqual(['flow.gone_a']);
			expect(await namesOn(2)).toEqual(['flow.gone_b']);
		});

		test('pages upstream by the other end of each edge', async () => {
			expect(await lineage({ table: 'report', direction: 'upstream', limit: 1 })).toMatchObject({
				upstream: { nextOffset: 1, edges: [{ from: 'flow.daily', to: 'flow.report', type: 'data' }] },
			});
		});
	});

	test.each([
		['View', 'view'],
		['LiveView', 'view'],
		['Dictionary', 'dictionary'],
		['MergeTree', 'table'],
	])('get_table reports a %s as kind "%s"', async (engine, kind) => {
		jest.mocked(getTables).mockResolvedValue([{ ...makeTable('thing', engine, 'CREATE flow.thing'), engineFull: '' }]);

		expect(await callJson('get_table', { connection: 'flow', table: 'thing' })).toMatchObject({ kind });
	});

	test('get_table reports a table with the engine Dictionary as a table', async () => {
		const engineFull = "Dictionary('flow.dict')";

		jest
			.mocked(getTables)
			.mockResolvedValue([
				{ ...makeTable('thing', 'Dictionary', `CREATE TABLE flow.thing ENGINE = ${engineFull}`), engineFull },
			]);

		expect(await callJson('get_table', { connection: 'flow', table: 'thing' })).toMatchObject({ kind: 'table' });
	});

	test.each(['user agent', 'agent  USER'])('search matches names that contain every word: "%s"', async (query) => {
		expect(await callJson('search', { connection: 'flow', query })).toMatchObject({
			total: 1,
			matches: [{ table: 'flow.events', matchedColumns: [{ name: 'user_agent' }] }],
		});
	});

	test('search needs all the words in one name', async () => {
		expect(await callJson('search', { connection: 'flow', query: 'user nonsense' })).toEqual({
			total: 0,
			matches: [],
		});
	});

	test.each(['get_table', 'get_lineage'])('%s accepts a name in backticks', async (tool) => {
		expect(await callJson(tool, { connection: 'flow', table: '`events`' })).toMatchObject({ table: 'flow.events' });
		expect(await callJson(tool, { connection: 'flow', table: '`flow`.`events`' })).toMatchObject({
			table: 'flow.events',
		});
	});

	test('a missing table points to find_usages for the dropped case', async () => {
		const result = await callTool('get_table', { connection: 'flow', table: 'gone' });

		expect(result.content[0].text).toContain('find_usages shows which definitions still refer to it');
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

	test('get_table formats the definition', async () => {
		expect(await callJson('get_table', { connection: 'flow', table: 'report' })).toMatchObject({
			createQuery: 'CREATE VIEW flow.report AS\nSELECT\n  id\nFROM\n  flow.daily',
		});
	});

	test.each([
		['list_tables', { brokenReferences: true }],
		['search', { query: 'id' }],
		['get_lineage', { table: 'lazy' }],
	])('%s does not format definitions', async (name, args) => {
		jest
			.mocked(getTables)
			.mockResolvedValue([...tables, makeTable('lazy', 'View', `CREATE VIEW flow.lazy AS SELECT '${name}'`)]);
		jest.mocked(format).mockClear();

		expect((await callTool(name, { connection: 'flow', ...args })).isError).toBeUndefined();
		expect(format).not.toHaveBeenCalled();
	});

	test('loads tables and columns at the same time', async () => {
		let finishTables: (value: ChTable[]) => void = () => {};
		const columnsRequested: Promise<void> = new Promise((resolve) => {
			jest.mocked(getTables).mockReturnValue(new Promise((finish) => (finishTables = finish)));
			jest.mocked(getColumns).mockImplementation(async () => {
				resolve();

				return columns;
			});
		});

		const result: Promise<ToolResult> = callTool('search', { connection: 'flow', query: 'users' });

		await columnsRequested;
		finishTables(tables);

		expect((await result).isError).toBeUndefined();
	});

	test('get_lineage follows dependencies transitively', async () => {
		expect(await callJson('get_lineage', { connection: 'flow', table: 'events', direction: 'downstream' })).toEqual({
			table: 'flow.events',
			downstream: {
				totalTables: 3,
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
				cyclic: false,
			},
			lineageCaveat: expect.stringContaining('not proof'),
		});
	});

	describe('possible readers in get_lineage', () => {
		const useObjects = (): void => {
			jest
				.mocked(getTables)
				.mockResolvedValue([
					makeTable('orders', 'MergeTree', 'CREATE TABLE flow.orders (id String) ENGINE = MergeTree'),
					makeTable('paid', 'View', 'CREATE VIEW flow.paid AS SELECT * FROM flow.orders'),
					makeTable('looped', 'View', 'CREATE VIEW flow.looped AS SELECT * FROM loop(flow.orders)'),
					makeTable('every', 'View', "CREATE VIEW flow.every AS SELECT count() FROM merge('flow', '^(orders|paid)$')"),
					makeTable('far', 'View', "CREATE VIEW flow.far AS SELECT * FROM remote('h', flow.paid)"),
					makeTable('copy', 'Alias', "CREATE TABLE flow.copy (id String) ENGINE = Alias('flow', 'orders')"),
					makeTable('other', 'View', "CREATE VIEW flow.other AS SELECT * FROM merge('flow', '^users$')"),
				]);
			jest.mocked(getColumns).mockResolvedValue([]);
		};
		const readDownstream = async (args: object): Promise<unknown> =>
			(
				(await callJson('get_lineage', { connection: 'flow', table: 'orders', direction: 'downstream', ...args })) as {
					downstream: { possibleReaders?: unknown };
				}
			).downstream.possibleReaders;

		test('are listed with the tables that they may read, without linked ones', async () => {
			useObjects();

			expect(await readDownstream({})).toEqual([
				{ table: 'flow.every', through: ['merge()'], mayRead: ['flow.orders', 'flow.paid'] },
				{ table: 'flow.far', through: ['remote()'], mayRead: ['flow.paid'] },
				{ table: 'flow.copy', through: ['ENGINE = Alias'], mayRead: ['flow.orders'] },
			]);
		});

		test('follow the depth, and are left out if there are none', async () => {
			useObjects();

			expect(await readDownstream({ depth: 1 })).toEqual([
				{ table: 'flow.every', through: ['merge()'], mayRead: ['flow.orders'] },
				{ table: 'flow.copy', through: ['ENGINE = Alias'], mayRead: ['flow.orders'] },
			]);
			expect(await readDownstream({ table: 'other' })).toBeUndefined();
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

describe('dependencies that are not plain reads', () => {
	const distributedTable = (name: string, local: string): ChTable => {
		const engineFull = `Distributed('cluster', 'flow', '${local}', rand())`;

		return {
			...makeTable(name, 'Distributed', `CREATE TABLE flow.${name} (id String) ENGINE = ${engineFull}`),
			engineFull,
		};
	};
	const local = makeTable(
		'requests_local',
		'MergeTree',
		'CREATE TABLE flow.requests_local (id String) ENGINE = MergeTree',
	);
	const reader = makeTable('per_user', 'View', 'CREATE VIEW flow.per_user AS SELECT id FROM flow.requests');
	const writer = makeTable(
		'requests_mv',
		'MaterializedView',
		'CREATE MATERIALIZED VIEW flow.requests_mv TO flow.requests AS SELECT user_agent AS id FROM flow.events',
	);
	const distributed = distributedTable('requests', 'requests_local');
	const names = (result: unknown, side: 'upstream' | 'downstream'): string[] =>
		(result as Record<string, { tables: { table: string }[] }>)[side].tables.map((t) => t.table).sort();
	const lineage = (name: string, direction: 'upstream' | 'downstream'): Promise<unknown> =>
		callJson('get_lineage', { connection: 'flow', table: name, direction });

	test.each([
		['only read from', [local, distributed, reader], ['flow.per_user', 'flow.requests']],
		['written through by a materialized view', [local, distributed, reader, writer], ['flow.per_user']],
	])('a local table has the readers of its Distributed table downstream when it is %s', async (_, extra, expected) => {
		jest.mocked(getTables).mockResolvedValue([...tables, ...extra]);

		expect(names(await lineage('requests_local', 'downstream'), 'downstream')).toEqual(expected);
	});

	test('data written through a Distributed table still flows into the local table', async () => {
		jest.mocked(getTables).mockResolvedValue([...tables, local, distributed, reader, writer]);

		expect(names(await lineage('requests_local', 'upstream'), 'upstream')).toEqual(
			expect.arrayContaining(['flow.events', 'flow.requests', 'flow.requests_mv']),
		);
	});

	test('a Distributed table that nothing writes through is not upstream of its local table', async () => {
		jest.mocked(getTables).mockResolvedValue([...tables, local, distributed, reader]);

		expect(names(await lineage('requests_local', 'upstream'), 'upstream')).toEqual([]);
	});

	const refreshable = (name: string, clause: string): ChTable =>
		makeTable(
			name,
			'MaterializedView',
			`CREATE MATERIALIZED VIEW flow.${name} REFRESH ${clause} TO flow.daily AS SELECT 1 AS id`,
		);

	test('a view that waits for another through DEPENDS ON is downstream of it', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				...tables,
				refreshable('first_mv', 'EVERY 1 HOUR'),
				refreshable('second_mv', 'EVERY 1 HOUR DEPENDS ON flow.first_mv'),
			]);

		expect(await lineage('first_mv', 'downstream')).toMatchObject({
			downstream: {
				edges: expect.arrayContaining([{ from: 'flow.first_mv', to: 'flow.second_mv', type: 'refresh' }]),
			},
		});
	});

	test('upstream lists the view that is waited for, but not where its data comes from', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				...tables,
				makeTable(
					'first_mv',
					'MaterializedView',
					'CREATE MATERIALIZED VIEW flow.first_mv REFRESH EVERY 1 HOUR TO flow.daily AS SELECT id FROM flow.users JOIN flow.gone USING id',
				),
				makeTable('second', 'MergeTree', 'CREATE TABLE flow.second (id String) ENGINE = MergeTree'),
				makeTable(
					'second_mv',
					'MaterializedView',
					'CREATE MATERIALIZED VIEW flow.second_mv REFRESH EVERY 1 HOUR DEPENDS ON flow.first_mv TO flow.second AS SELECT id FROM flow.events',
				),
			]);

		const result = await lineage('second', 'upstream');

		expect(names(result, 'upstream')).toEqual(['flow.events', 'flow.first_mv', 'flow.second_mv']);
		expect(result).not.toHaveProperty('upstream.unresolvedReferences');
	});

	test.each([
		['is reported when its cluster includes this server', [], 1],
		['is not reported when its cluster is on other servers only', ['cluster'], 0],
	])('a missing local table of a Distributed table %s', async (_, remote, total) => {
		jest.mocked(getTables).mockResolvedValue([...tables, distributed]);
		jest.mocked(loadRemoteClusters).mockResolvedValue(new Set(remote));

		expect(await callJson('list_tables', { connection: 'flow', brokenReferences: true })).toMatchObject({ total });
	});

	test('a missing local table is still reported when the clusters cannot be read', async () => {
		jest.mocked(getTables).mockResolvedValue([...tables, distributed]);
		jest.mocked(loadRemoteClusters).mockRejectedValue(new Error('no access'));

		expect(await callJson('list_tables', { connection: 'flow', brokenReferences: true })).toMatchObject({ total: 1 });
	});

	test('a DEPENDS ON view that no longer exists is an unresolved reference', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([...tables, refreshable('second_mv', 'EVERY 1 HOUR DEPENDS ON flow.gone_mv')]);

		expect(await callJson('get_table', { connection: 'flow', table: 'second_mv' })).toMatchObject({
			unresolvedReferences: [{ name: 'flow.gone_mv', direction: 'reads', type: 'refresh', reason: 'not_found' }],
		});
	});
});

describe('get_lineage through a Buffer table', () => {
	const buffer = makeTable(
		'queue',
		'Buffer',
		"CREATE TABLE flow.queue (id String) ENGINE = Buffer('flow', 'daily', 1, 10, 100, 10000, 1000000, 10000000, 100000000)",
	);
	const reader = makeTable('reader', 'View', 'CREATE VIEW flow.reader AS SELECT id FROM flow.queue');
	const makeWriter = (options: string, target: string): ChTable =>
		makeTable(
			'w',
			'MaterializedView',
			`CREATE MATERIALIZED VIEW flow.w ${options} TO flow.${target} AS SELECT id FROM flow.queue`,
		);

	type Side = { tables: { table: string }[]; edges: object[]; cyclic: boolean; cycles?: string[][] };

	const trace = async (table: string, objects: ChTable[], args: object = {}): Promise<Record<string, Side>> => {
		jest.mocked(getTables).mockResolvedValue(objects);
		jest
			.mocked(getColumns)
			.mockResolvedValue(
				['users', 'daily', 'daily_mv', 'queue', 'reader', 'w', 'log'].map((name) => makeColumn(name, 'id')),
			);

		return (await callJson('get_lineage', { connection: 'flow', table, ...args })) as Record<string, Side>;
	};
	const namesOf = ({ tables: reached }: Side): string[] => reached.map(({ table }) => table).sort();
	const log = makeTable('log', 'MergeTree', 'CREATE TABLE flow.log (id String) ENGINE = MergeTree');

	test('a view gets the rows of its target, which is not a cycle', async () => {
		const { upstream } = await trace('reader', [...tables, buffer, reader]);

		expect(namesOf(upstream)).toEqual(['flow.daily', 'flow.daily_mv', 'flow.events', 'flow.queue', 'flow.users']);
		expect(upstream.cyclic).toBe(false);
		expect(upstream.edges).toContainEqual({
			from: 'flow.daily',
			to: 'flow.reader',
			type: 'data',
			through: 'flow.queue',
		});
	});

	test.each([{}, { column: 'id' }])('the table itself names its target if something reads it: %j', async (args) => {
		expect(await trace('queue', [...tables, buffer, reader], args)).toMatchObject({ returnsRowsOf: ['flow.daily'] });
		expect(await trace('queue', [...tables, buffer], args)).not.toHaveProperty('returnsRowsOf');
		expect(await trace('daily', [...tables, buffer, reader], args)).not.toHaveProperty('returnsRowsOf');
	});

	test('a column of the target names the table through which it affects rows', async () => {
		const filtered = makeTable('reader', 'View', "CREATE VIEW flow.reader AS SELECT 1 FROM flow.queue WHERE id = 'a'");
		const use = { table: 'flow.reader', kinds: ['filter'], conditions: ["WHERE id = 'a'"] };
		const objects: ChTable[] = [...tables, buffer, filtered];

		expect((await trace('daily', objects, { column: 'id' })).downstream).toMatchObject({
			affectsRowsOf: [{ ...use, column: 'flow.daily.id', through: 'flow.queue' }],
		});
		expect((await trace('queue', objects, { column: 'id' })).downstream).toHaveProperty('affectsRowsOf', [
			{ ...use, column: 'flow.queue.id' },
		]);
	});

	test('a materialized view gets only the rows that are inserted into it', async () => {
		const objects: ChTable[] = [...tables, buffer, makeWriter('', 'log'), log];

		expect(namesOf((await trace('log', objects)).upstream)).toEqual(['flow.queue', 'flow.w']);
		expect(namesOf((await trace('daily_mv', objects)).downstream)).toEqual(['flow.daily', 'flow.report']);
		expect(namesOf((await trace('queue', objects)).downstream)).toContain('flow.log');
	});

	test.each([
		['', false],
		['REFRESH EVERY 1 DAY', true],
	])(
		'a materialized view that writes into the target closes a cycle only if it reads all rows: %s',
		async (options, cyclic) => {
			const { downstream } = await trace('queue', [...tables, buffer, makeWriter(options, 'daily')]);

			expect(downstream.cyclic).toBe(cyclic);
			expect(downstream.cycles).toEqual(cyclic ? [['flow.daily', 'flow.w']] : undefined);
		},
	);

	test('a target that is not loaded is named in both directions', async () => {
		const missing = { referencedBy: 'flow.queue', name: 'flow.daily', direction: 'writes', reason: 'not_found' };
		const result = await trace('reader', [buffer, reader]);

		expect(result.upstream).toMatchObject({ unresolvedReferences: [missing] });
		expect((await trace('queue', [buffer, reader])).downstream).toMatchObject({ unresolvedReferences: [missing] });
		expect((await trace('reader', [buffer, reader], { column: 'id' })).upstream).toMatchObject({
			unresolvedReferences: [missing],
		});
	});

	test('a target that is not loaded is no source of a view that only inserts run', async () => {
		const objects: ChTable[] = [buffer, reader, makeWriter('', 'log'), log];

		expect((await trace('log', objects)).upstream).not.toHaveProperty('unresolvedReferences');
		expect((await trace('log', objects, { column: 'id' })).upstream).not.toHaveProperty('unresolvedReferences');
	});
});

describe('get_lineage through a materialized view with TO', () => {
	const makeMergeTree = (name: string): ChTable =>
		makeTable(name, 'MergeTree', `CREATE TABLE flow.${name} (id String) ENGINE = MergeTree`);
	const makeWriter = (name: string, source: string, target: string): ChTable =>
		makeTable(
			name,
			'MaterializedView',
			`CREATE MATERIALIZED VIEW flow.${name} TO flow.${target} AS SELECT id FROM flow.${source}`,
		);
	const online = makeWriter('online_mv', 'online', 'paid');
	const total = makeTable('total', 'View', 'CREATE VIEW flow.total AS SELECT id FROM flow.online_mv');
	const objects: ChTable[] = [
		...['online', 'store', 'paid'].map(makeMergeTree),
		online,
		makeWriter('store_mv', 'store', 'paid'),
		total,
	];

	type Side = { tables: { table: string }[]; edges: object[]; cyclic: boolean };

	const traceUp = async (loaded: ChTable[], args: object = {}): Promise<Side> => {
		jest.mocked(getTables).mockResolvedValue(loaded);
		jest.mocked(getColumns).mockResolvedValue(loaded.map(({ name }) => makeColumn(name, 'id')));

		const result = (await callJson('get_lineage', { connection: 'flow', table: 'total', ...args })) as {
			upstream: Side;
		};

		return result.upstream;
	};

	test.each([
		['tables', {}, { from: 'flow.paid', to: 'flow.total', type: 'data', through: 'flow.online_mv' }],
		[
			'columns',
			{ column: 'id' },
			{ from: 'flow.paid.id', to: 'flow.total.id', transform: 'copy', via: 'query', through: 'flow.online_mv' },
		],
	])('the target is a source of the reader, with everything that writes into it: %s', async (_, args, edge) => {
		const { tables: reached, edges, cyclic } = await traceUp(objects, args);

		expect(reached.map(({ table }) => table).sort()).toEqual([
			'flow.online',
			'flow.online_mv',
			'flow.paid',
			'flow.store',
			'flow.store_mv',
		]);
		expect(edges).toContainEqual(edge);
		expect(cyclic).toBeFalsy();
	});

	test.each([
		['tables', {}],
		['columns', { column: 'id' }],
	])('a target that is not loaded is named once: %s', async (_, args) => {
		const upstream = await traceUp([makeMergeTree('online'), online, total], args);

		expect(upstream).toMatchObject({ unresolvedReferences: [{ referencedBy: 'flow.online_mv', name: 'flow.paid' }] });
		expect(upstream).not.toHaveProperty('mayBeIncomplete');
	});
});

describe('a table that is read through another object', () => {
	const distributed = "Distributed('cluster', 'flow', 'paid')";
	const makeWriter = (name: string, target: string): ChTable =>
		makeTable(
			name,
			'MaterializedView',
			`CREATE MATERIALIZED VIEW flow.${name} TO flow.${target} AS SELECT id FROM flow.online`,
		);
	const makeReader = (from: string): ChTable =>
		makeTable('total', 'View', `CREATE VIEW flow.total AS SELECT id FROM ${from}`);
	const load = (objects: ChTable[]): void => {
		const loaded: ChTable[] = [
			...['online', 'paid'].map((name) =>
				makeTable(name, 'MergeTree', `CREATE TABLE flow.${name} (id String) ENGINE = MergeTree`),
			),
			...objects,
		];

		jest.mocked(getTables).mockResolvedValue(loaded);
		jest.mocked(getColumns).mockResolvedValue(loaded.map(({ name }) => makeColumn(name, 'id')));
	};
	const getTable = (table: string): Promise<unknown> => callJson('get_table', { connection: 'flow', table });
	const findUse = async (identifier: string): Promise<object | undefined> => {
		const { matches } = (await callJson('find_usages', { connection: 'flow', identifier })) as {
			matches: { table: string }[];
		};

		return matches.find(({ table }) => table === 'flow.total');
	};

	const viaView: ChTable[] = [makeWriter('door', 'paid')];
	const viaBuffer: ChTable[] = [
		makeTable(
			'door',
			'Buffer',
			"CREATE TABLE flow.door (id String) ENGINE = Buffer('flow', 'paid', 1, 10, 100, 10000, 1000000, 10000000, 100000000)",
		),
	];
	const viaDistributed: ChTable[] = [
		{
			...makeTable('door', 'Distributed', `CREATE TABLE flow.door (id String) ENGINE = ${distributed}`),
			engineFull: distributed,
		},
		makeWriter('door_mv', 'door'),
	];

	test.each([
		['a materialized view with TO', viaView],
		['a Buffer table', viaBuffer],
		['a Distributed table that is written', viaDistributed],
	])('%s is named by get_table on both sides, and by find_usages', async (_, door) => {
		load([...door, makeReader('flow.door')]);

		expect(await getTable('total')).toMatchObject({
			readsFrom: [
				{ table: 'flow.door', type: 'data' },
				{ table: 'flow.paid', type: 'data', through: 'flow.door' },
			],
		});
		expect(await getTable('paid')).toMatchObject({
			feeds: [{ table: 'flow.total', type: 'data', through: 'flow.door' }],
		});
		expect(await findUse('paid.id')).toMatchObject({ madeFromIt: ['id'], through: ['flow.door'] });
		expect(await findUse('door.id')).not.toHaveProperty('through');
	});

	const note =
		'flow.total reads flow.paid itself: its definition names flow.door, which writes into flow.paid, and a read of flow.door returns all rows of flow.paid, including rows that other objects wrote there.';

	test.each([
		['get_table', { table: 'total' }, 'throughNote'],
		['get_table', { table: 'paid' }, 'throughNote'],
		['get_lineage', { table: 'total' }, 'upstream.throughNote'],
		['get_lineage', { table: 'paid' }, 'downstream.throughNote'],
		['get_lineage', { table: 'paid', column: 'id' }, 'downstream.throughNote'],
		['find_usages', { identifier: 'paid' }, 'throughNote'],
		['find_usages', { identifier: 'paid.id' }, 'throughNote'],
		['list_tables', { links: true }, 'throughNote'],
	])('%s %j explains through with the names of the tables, but only if the result has it', async (tool, args, path) => {
		const call = (): Promise<unknown> => callJson(tool, { connection: 'flow', ...args });

		load([...viaView, makeReader('flow.door')]);
		expect(await call()).toHaveProperty(path, note);

		load([...viaView, makeReader('flow.paid')]);
		expect(await call()).not.toHaveProperty(path);
	});

	test('through is also explained if a column only chooses the rows of the reader', async () => {
		load([...viaView, makeTable('total', 'View', "CREATE VIEW flow.total AS SELECT 1 FROM flow.door WHERE id = 'a'")]);

		expect(
			await callJson('get_lineage', { connection: 'flow', table: 'paid', column: 'id', direction: 'downstream' }),
		).toMatchObject({ downstream: { throughNote: note, edges: [] } });
	});

	test('only the first links with through are explained one by one', async () => {
		const readers: ChTable[] = Array.from({ length: 12 }, (_, index) => {
			const name = `reader_${index}`;

			return makeTable(name, 'View', `CREATE VIEW flow.${name} AS SELECT id FROM flow.door`);
		});

		load([...viaView, ...readers]);

		const { throughNote } = (await getTable('paid')) as { throughNote: string };

		expect(throughNote.match(/ itself: /g)).toHaveLength(10);
		expect(throughNote).toContain('The same goes for 2 more links with "through".');
	});

	test('a table that is also read directly has no through', async () => {
		load([...viaView, makeReader('flow.door UNION ALL SELECT id FROM flow.paid')]);

		expect(await getTable('total')).toHaveProperty('readsFrom', [
			{ table: 'flow.door', type: 'data' },
			{ table: 'flow.paid', type: 'data' },
		]);
		expect(await findUse('paid.id')).not.toHaveProperty('through');
	});

	test('find_usages names every object that returns the rows of the table', async () => {
		load([...viaView, makeWriter('gate', 'paid'), makeReader('flow.door UNION ALL SELECT id FROM flow.gate')]);

		expect(await findUse('paid.id')).toMatchObject({ through: ['flow.door', 'flow.gate'] });
	});
});

describe('get_lineage on a cycle', () => {
	const ordersLocal = makeTable(
		'orders_local',
		'MergeTree',
		'CREATE TABLE flow.orders_local (id String) ENGINE = MergeTree',
	);
	const ordersDist: ChTable = {
		...makeTable(
			'orders_dist',
			'Distributed',
			"CREATE TABLE flow.orders_dist (id String) ENGINE = Distributed('cluster', 'flow', 'orders_local', rand())",
		),
		engineFull: "Distributed('cluster', 'flow', 'orders_local', rand())",
	};
	const reshard = makeTable(
		'reshard_mv',
		'MaterializedView',
		'CREATE MATERIALIZED VIEW flow.reshard_mv TO flow.orders_dist AS SELECT id FROM flow.orders_local',
	);
	const feeder = makeTable(
		'feeder_mv',
		'MaterializedView',
		'CREATE MATERIALIZED VIEW flow.feeder_mv TO flow.orders_local AS SELECT user_agent AS id FROM flow.events',
	);
	const distributedCycle: string[] = ['flow.orders_dist', 'flow.orders_local', 'flow.reshard_mv'];

	const countries = makeTable('countries', 'MergeTree', 'CREATE TABLE flow.countries (id String) ENGINE = MergeTree');
	const dictionary = makeTable(
		'country_dict',
		'Dictionary',
		"CREATE DICTIONARY flow.country_dict (id String) SOURCE(CLICKHOUSE(TABLE 'countries' DB 'flow'))",
	);
	const signups = makeTable(
		'signups_mv',
		'MaterializedView',
		"CREATE MATERIALIZED VIEW flow.signups_mv TO flow.countries AS SELECT dictGet('flow.country_dict', 'id', id) AS id FROM flow.events",
	);

	type TracedSide = {
		tables: { table: string }[];
		edges: object[];
		cyclic: boolean;
		cycles?: string[][];
	};
	type Traced = { upstream: TracedSide; downstream: TracedSide };

	const lineage = (table: string, args: object = {}): Promise<Traced> =>
		callJson('get_lineage', { connection: 'flow', table, ...args }) as Promise<Traced>;

	beforeEach(() => {
		jest
			.mocked(getTables)
			.mockResolvedValue([...tables, ordersLocal, ordersDist, reshard, feeder, countries, dictionary, signups]);
	});

	test.each(['orders_local', 'orders_dist', 'reshard_mv'])('%s sees the cycle in both directions', async (table) => {
		const result = await lineage(table, { direction: 'both' });

		expect(result.upstream).toMatchObject({ cyclic: true, cycles: [distributedCycle] });
		expect(result.downstream).toMatchObject({ cyclic: true, cycles: [distributedCycle] });
	});

	test.each(['upstream', 'downstream'] as const)('reports the cycle when only %s is asked for', async (direction) => {
		const result = await lineage('orders_local', { direction });
		const other: 'upstream' | 'downstream' = direction === 'upstream' ? 'downstream' : 'upstream';

		expect(result[direction]).toMatchObject({ cyclic: true, cycles: [distributedCycle] });
		expect(result).not.toHaveProperty(other);
	});

	test('lists the edges that lead back to the start table without repeating it in tables', async () => {
		const { downstream } = await lineage('orders_local', { direction: 'downstream' });

		expect(downstream.tables.map((reached) => reached.table).sort()).toEqual(['flow.orders_dist', 'flow.reshard_mv']);
		expect(downstream.edges).toEqual(
			expect.arrayContaining([{ from: 'flow.orders_dist', to: 'flow.orders_local', type: 'distributed' }]),
		);
	});

	test('a table that only feeds a cycle sees it, without being part of it', async () => {
		const { downstream, upstream } = await lineage('feeder_mv', { direction: 'both' });

		expect(downstream).toMatchObject({ cyclic: true, cycles: [distributedCycle] });
		expect(upstream.cyclic).toBe(false);
		expect(upstream).not.toHaveProperty('cycles');
	});

	test('reports a cycle through a dictionary and the view that fills its source table', async () => {
		expect((await lineage('countries', { direction: 'downstream' })).downstream).toMatchObject({
			cyclic: true,
			cycles: [['flow.countries', 'flow.country_dict', 'flow.signups_mv']],
		});
	});

	test('list_tables lists every cycle and the links of the listed objects', async () => {
		expect(await callJson('list_tables', { connection: 'flow', engine: 'Dictionary', links: true })).toMatchObject({
			total: 1,
			links: expect.arrayContaining([
				{ from: 'flow.countries', to: 'flow.country_dict', type: 'data' },
				{ from: 'flow.country_dict', to: 'flow.signups_mv', type: 'join' },
			]),
			cycles: [['flow.countries', 'flow.country_dict', 'flow.signups_mv'], distributedCycle],
		});
	});

	test('a Distributed table and its local table are not a cycle on their own', async () => {
		const writer = makeTable(
			'writer_mv',
			'MaterializedView',
			'CREATE MATERIALIZED VIEW flow.writer_mv TO flow.orders_dist AS SELECT user_agent AS id FROM flow.events',
		);

		jest.mocked(getTables).mockResolvedValue([...tables, ordersLocal, ordersDist, writer]);

		const { downstream } = await lineage('writer_mv', { direction: 'downstream' });

		expect(downstream.tables.map(({ table }) => table)).toEqual(['flow.orders_dist', 'flow.orders_local']);
		expect(downstream.cyclic).toBe(false);
	});

	test('a materialized view gets no rows of the local table through a Distributed table', async () => {
		const copy = makeTable(
			'copy_mv',
			'MaterializedView',
			'CREATE MATERIALIZED VIEW flow.copy_mv TO flow.orders_local AS SELECT id FROM flow.orders_dist',
		);

		jest.mocked(getTables).mockResolvedValue([...tables, ordersLocal, ordersDist, feeder, copy]);

		const { upstream, downstream } = await lineage('copy_mv', { direction: 'both' });

		expect(upstream.tables.map(({ table }) => table)).toEqual(['flow.orders_dist']);
		expect(downstream.tables.map(({ table }) => table)).toEqual(['flow.orders_local']);
		expect(downstream.cyclic).toBe(false);
	});

	test('is not cyclic for a table whose lineage has no cycle', async () => {
		const result = await lineage('users', { direction: 'both' });

		expect(result.downstream.cyclic).toBe(false);
		expect(result.upstream.cyclic).toBe(false);
	});

	test('still reports the cycle when the depth limit cuts it short', async () => {
		expect((await lineage('orders_local', { direction: 'downstream', depth: 1 })).downstream).toMatchObject({
			cyclic: true,
			cycles: [distributedCycle],
		});
	});

	test('reports the same cycle on every page', async () => {
		const first = await lineage('orders_local', { direction: 'downstream', limit: 1 });
		const last = await lineage('orders_local', { direction: 'downstream', limit: 1, offset: 1 });

		expect(first.downstream).toMatchObject({ nextOffset: 1, cyclic: true, cycles: [distributedCycle] });
		expect(last.downstream).toMatchObject({ cyclic: true, cycles: [distributedCycle] });
	});
});

describe('Nested and Enum columns', () => {
	const ordersType = "Nested(id UInt64, state Enum8('v1.2' = 1, 'it\\'s' = 2), items Nested(sku String))";

	beforeEach(() => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable('whole', 'MergeTree', `CREATE TABLE flow.whole (\`orders\` ${ordersType}) ENGINE = MergeTree`),
				makeTable(
					'flattened',
					'MergeTree',
					'CREATE TABLE flow.flattened (`orders.id` Array(UInt64), `orders.items` Array(Nested(sku String))) ENGINE = MergeTree',
				),
			]);
		jest.mocked(getColumns).mockResolvedValue([
			{ ...makeColumn('whole', 'orders'), type: ordersType },
			{ ...makeColumn('flattened', 'orders.id'), type: 'Array(UInt64)' },
			{ ...makeColumn('flattened', 'orders.items'), type: 'Array(Nested(sku String))' },
		]);
	});

	const search = async (query: string): Promise<Record<string, string[]>> => {
		const { matches } = (await callJson('search', { connection: 'flow', query })) as {
			matches: { table: string; matchedColumns: { name: string; type: string; matchedValues?: string[] }[] }[];
		};

		return Object.fromEntries(
			matches.map(({ table, matchedColumns }) => [
				table,
				matchedColumns.map(({ name, type, matchedValues }) =>
					[name, matchedValues ? `has ${matchedValues.join(', ')}` : type].join(' '),
				),
			]),
		);
	};
	const find = (identifier: string): Promise<unknown> => callJson('find_usages', { connection: 'flow', identifier });

	test.each(['orders.id', 'id orders'])('search finds a field by its path with %s', async (query) => {
		expect(await search(query)).toEqual({
			'flow.flattened': ['orders.id Array(UInt64)'],
			'flow.whole': ['orders.id UInt64'],
		});
	});

	test('search finds a field of an inner Nested', async () => {
		expect(await search('SKU')).toEqual({
			'flow.flattened': ['orders.items.sku String'],
			'flow.whole': ['orders.items.sku String'],
		});
	});

	test('search does not list the fields of a column that matches itself', async () => {
		expect((await search('orders'))['flow.whole']).toEqual([`orders ${ordersType}`]);
	});

	test('search finds an Enum value and tells which one matched', async () => {
		expect(await callJson('search', { connection: 'flow', query: "IT'S" })).toEqual({
			total: 1,
			matches: [
				{
					table: 'flow.whole',
					engine: 'MergeTree',
					matchedColumns: [
						{
							name: 'orders.state',
							type: "Enum8('v1.2' = 1, 'it\\'s' = 2)",
							matchedValues: ["it's"],
						},
					],
				},
			],
		});
	});

	test.each(['state v1.2', 'v1.2 orders', "state 'v1.2'"])(
		'search finds a value together with its column by %s',
		async (query) => {
			expect(await search(query)).toEqual({ 'flow.whole': ['orders.state has v1.2'] });
		},
	);

	test.each(['whole.orders.state', 'flow.whole.orders.state', '`flow`.`whole`.`orders.state`', 'WHOLE.state'])(
		'search finds a column written with its table as %s',
		async (query) => {
			expect(await search(query)).toEqual({
				'flow.whole': ["orders.state Enum8('v1.2' = 1, 'it\\'s' = 2)"],
			});
		},
	);

	test('search combines a column written with its table and a value', async () => {
		expect(await search('whole.orders.state v1.2')).toEqual({ 'flow.whole': ['orders.state has v1.2'] });
	});

	test('search lists the table that is named in full first', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable('a_orders', 'MergeTree', 'CREATE TABLE flow.a_orders (status String) ENGINE = MergeTree'),
				makeTable('orders', 'MergeTree', 'CREATE TABLE flow.orders (status String) ENGINE = MergeTree'),
			]);
		jest.mocked(getColumns).mockResolvedValue([makeColumn('a_orders', 'status'), makeColumn('orders', 'status')]);

		expect(Object.keys(await search('orders.status'))).toEqual(['flow.orders', 'flow.a_orders']);
	});

	test('search does not take the database for a table', async () => {
		expect(await search('flow.state')).toEqual({});
		expect(await search('flow.whole')).toEqual({ 'flow.whole': [] });
	});

	test('search ignores quotes around a value', async () => {
		expect(await search("'v1.2'")).toEqual({ 'flow.whole': ['orders.state has v1.2'] });
		expect(await search("'")).toEqual({ 'flow.whole': ["orders.state has it's"] });
	});

	test('search does not list every value of a column that matches by its name', async () => {
		expect(await search('orders.state')).toEqual({
			'flow.whole': ["orders.state Enum8('v1.2' = 1, 'it\\'s' = 2)"],
		});
	});

	describe('fields of a Tuple', () => {
		const types: Record<string, string> = {
			size: 'Tuple(width UInt16, height UInt16)',
			history: "Map(String, Array(Tuple(at DateTime, reason Enum8('lost' = 1, 'late' = 2))))",
			pair: "Tuple(String, Nullable(Enum8('cheap' = 1)))",
			either: 'Variant(String, Tuple(code UInt8))',
		};

		beforeEach(() => {
			const columns: string = Object.entries(types)
				.map(([name, type]) => `\`${name}\` ${type}`)
				.join(', ');

			jest
				.mocked(getTables)
				.mockResolvedValue([
					makeTable('parcels', 'MergeTree', `CREATE TABLE flow.parcels (${columns}) ENGINE = MergeTree`),
					makeTable('labels', 'View', 'CREATE VIEW flow.labels AS SELECT p.pair.2 FROM flow.parcels AS p'),
				]);
			jest
				.mocked(getColumns)
				.mockResolvedValue(Object.entries(types).map(([name, type]) => ({ ...makeColumn('parcels', name), type })));
		});

		test.each([
			['WIDTH', 'size.width UInt16'],
			['parcels.size.width', 'size.width UInt16'],
			['history.at', 'history.at DateTime'],
			['reason late', 'history.reason has late'],
			['cheap', 'pair.2 has cheap'],
			['pair.1', 'pair.1 String'],
			['code', 'either.code UInt8'],
			['size', 'size Tuple(width UInt16, height UInt16)'],
		])('search finds %s', async (query, expected) => {
			expect(await search(query)).toEqual({ 'flow.parcels': [expected] });
		});

		test('find_usages looks for a field without its path, and names it in a line', async () => {
			expect(await find('parcels.size.width')).toMatchObject({
				searchedFor: 'width',
				note: expect.stringContaining('Tuple column'),
				matches: [{ table: 'flow.parcels', lines: [{ columns: ['size.width'] }] }],
			});
		});

		test('find_usages keeps the column of a field without a name', async () => {
			expect(await find('flow.parcels.pair.2')).toMatchObject({
				searchedFor: 'pair.2',
				total: 1,
				matches: [{ table: 'flow.labels' }],
			});
		});
	});

	test('find_usages names the column or the Nested field of a line', async () => {
		const lines = async (identifier: string): Promise<(string[] | undefined)[]> => {
			const { matches } = (await find(identifier)) as { matches: { lines: { columns?: string[] }[] }[] };

			return matches.flatMap((match) => match.lines.map((line) => line.columns));
		};

		expect(await lines('v1.2')).toEqual([['orders.state']]);
		expect(await lines('sku')).toEqual([['orders.items.sku'], ['orders.items.sku']]);
		expect(await lines('MergeTree')).toEqual([undefined, undefined]);
	});

	test('search does not match the rest of an Enum type', async () => {
		expect(await search('enum8')).toEqual({});
	});

	test('search tells about a matching value inside a column that matches by its name', async () => {
		jest
			.mocked(getColumns)
			.mockResolvedValue([{ ...makeColumn('whole', 'paid'), type: "Nested(paid_at Date, state Enum8('paid' = 1))" }]);

		expect(await search('paid')).toEqual({
			'flow.whole': ["paid Nested(paid_at Date, state Enum8('paid' = 1))", 'paid.state has paid'],
		});
	});

	test('search lists tables found only by an Enum value last', async () => {
		jest
			.mocked(getColumns)
			.mockResolvedValue([
				{ ...makeColumn('flattened', 'state'), type: "Enum8('whole' = 1, 'sent' = 2)" },
				makeColumn('whole', 'sent_at'),
			]);

		expect(Object.keys(await search('sent'))).toEqual(['flow.whole', 'flow.flattened']);
		expect(Object.keys(await search('whole'))).toEqual(['flow.whole', 'flow.flattened']);
	});

	test.each(['orders.id', 'whole.orders.id', 'flow.whole.orders.id'])(
		'find_usages looks for the field in %s without its path',
		async (identifier) => {
			expect(await find(identifier)).toMatchObject({
				searchedFor: 'id',
				note: expect.stringContaining('Nested or Tuple column'),
				matches: expect.arrayContaining([
					expect.objectContaining({ table: 'flow.flattened' }),
					expect.objectContaining({ table: 'flow.whole' }),
				]),
			});
		},
	);

	test.each(['v1.2', "'v1.2'", "it's"])('find_usages finds the Enum value %s as it is', async (value) => {
		const result = await find(value);

		expect(result).toMatchObject({ total: 1, matches: [{ table: 'flow.whole' }] });
		expect(result).not.toHaveProperty('searchedFor');
	});
});

describe('find_usages with a qualified name', () => {
	const find = (identifier: string): Promise<unknown> => callJson('find_usages', { connection: 'flow', identifier });
	const agents = makeTable(
		'agents_mv',
		'MaterializedView',
		'CREATE MATERIALIZED VIEW flow.agents_mv TO flow.daily AS\nSELECT\n  lower(e.user_agent) AS id\nFROM flow.events AS e',
	);

	const agentColumns: ChColumn[] = [
		...columns,
		makeColumn('events', 'id'),
		makeColumn('agents_mv', 'id'),
		makeColumn('daily', 'id'),
	];

	beforeEach(() => {
		jest.mocked(getTables).mockResolvedValue([...tables, agents]);
		jest.mocked(getColumns).mockResolvedValue(agentColumns);
	});

	test.each(['events.user_agent', 'flow.events.user_agent', '`events`.`user_agent`'])(
		'follows the column in %s',
		async (identifier) => {
			const result = await find(identifier);

			expect(result).toMatchObject({
				searchedFor: 'user_agent',
				note: expect.stringContaining('flow.events.user_agent'),
				total: 2,
				matches: [
					{ table: 'flow.agents_mv', madeFromIt: ['id'], lines: [{ line: 4 }] },
					{ table: 'flow.events', lines: [{ columns: ['user_agent'] }] },
				],
			});
			expect(result).not.toHaveProperty('otherMentions');
		},
	);

	test('does not follow a column written in another case', async () => {
		expect(await find('EVENTS.User_Agent')).toMatchObject({
			searchedFor: 'User_Agent',
			note: expect.stringMatching(/No table or column is named exactly "EVENTS\.User_Agent".*caseSensitive to false/),
			total: 0,
		});

		const { note, matches } = (await callJson('find_usages', {
			connection: 'flow',
			identifier: 'EVENTS.User_Agent',
			caseSensitive: false,
		})) as { note: string; matches: object[] };

		expect(note).not.toContain('caseSensitive');
		expect(matches).toHaveLength(2);
		expect(matches[0]).not.toHaveProperty('madeFromIt');
	});

	describe('when names differ only in case', () => {
		beforeEach(() => {
			jest
				.mocked(getTables)
				.mockResolvedValue([
					makeTable('events', 'MergeTree', 'CREATE TABLE flow.events (id Date, ID Date) ENGINE = MergeTree'),
					makeTable('Events', 'MergeTree', 'CREATE TABLE flow.Events (id Date) ENGINE = MergeTree'),
					makeTable('lower_view', 'View', 'CREATE VIEW flow.lower_view AS SELECT id AS a FROM flow.events'),
					makeTable('upper_view', 'View', 'CREATE VIEW flow.upper_view AS SELECT ID AS a FROM flow.events'),
					makeTable('other_view', 'View', 'CREATE VIEW flow.other_view AS SELECT id AS a FROM flow.Events'),
				]);
			jest
				.mocked(getColumns)
				.mockResolvedValue([
					makeColumn('events', 'id'),
					{ ...makeColumn('events', 'ID'), position: 2 },
					makeColumn('Events', 'id'),
					...['lower_view', 'upper_view', 'other_view'].map((name) => makeColumn(name, 'a')),
				]);
		});

		const listUses = async (identifier: string, caseSensitive?: boolean): Promise<string[]> => {
			const { matches } = (await callJson('find_usages', { connection: 'flow', identifier, caseSensitive })) as {
				matches: { table: string; madeFromIt?: string[]; uncertain?: boolean }[];
			};

			return matches.map(
				({ table, madeFromIt, uncertain }) => `${table}${madeFromIt ? ' uses' : ''}${uncertain ? ' uncertain' : ''}`,
			);
		};

		test.each([
			['events.id', ['flow.events', 'flow.lower_view uses']],
			['events.ID', ['flow.events', 'flow.upper_view uses']],
			['flow.Events.id', ['flow.Events', 'flow.other_view uses']],
			['EVENTS.ID', ['flow.events', 'flow.upper_view']],
		])('find_usages keeps them apart: %s', async (identifier, expected) => {
			expect(await listUses(identifier)).toEqual(expected);
		});

		test('find_usages follows only the exact column without caseSensitive too', async () => {
			expect(await listUses('events.id', false)).toEqual([
				'flow.events',
				'flow.lower_view uses',
				'flow.upper_view uncertain',
			]);
		});

		test('get_lineage traces the field of the exact column', async () => {
			jest.mocked(getColumns).mockResolvedValue([
				{ ...makeColumn('events', 'id'), type: 'Tuple(x UInt8)' },
				{ ...makeColumn('events', 'ID'), type: 'Tuple(x UInt8)', position: 2 },
			]);

			expect(await callJson('get_lineage', { connection: 'flow', table: 'events', column: 'ID.x' })).toMatchObject({
				column: 'ID',
			});
		});
	});

	test('finds a view that reads the column through a materialized view with TO', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				...tables,
				agents,
				makeTable('known', 'View', "CREATE VIEW flow.known AS SELECT id FROM flow.agents_mv WHERE id != ''"),
			]);
		jest.mocked(getColumns).mockResolvedValue([...agentColumns, makeColumn('known', 'id')]);

		expect(await find('agents_mv.id')).toMatchObject({
			matches: expect.arrayContaining([
				expect.objectContaining({ table: 'flow.known', madeFromIt: ['id'], affectsRows: ['filter'] }),
			]),
		});
	});

	test('lists the views that write into a column, and those that only use its rows', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				...tables,
				agents,
				makeTable(
					'known',
					'View',
					"CREATE VIEW flow.known AS SELECT 1 AS one FROM flow.daily WHERE id != '' GROUP BY id",
				),
			]);
		jest.mocked(getColumns).mockResolvedValue([...agentColumns, makeColumn('known', 'one')]);

		expect(await find('daily.id')).toMatchObject({
			matches: expect.arrayContaining([
				expect.objectContaining({ table: 'flow.agents_mv', feedsIt: ['id'] }),
				expect.objectContaining({ table: 'flow.known', affectsRows: ['filter', 'group'] }),
			]),
		});
	});

	test('finds a use through SELECT *, and tells the same name in other places apart', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable('orders', 'MergeTree', 'CREATE TABLE flow.orders (id String, ref String) ENGINE = MergeTree'),
				makeTable('users', 'MergeTree', 'CREATE TABLE flow.users (id String) ENGINE = MergeTree'),
				makeTable('every', 'View', 'CREATE VIEW flow.every AS SELECT * FROM flow.orders'),
				makeTable(
					'a_joined',
					'View',
					'CREATE VIEW flow.a_joined AS SELECT ref FROM flow.orders JOIN flow.users AS u ON ref = u.id',
				),
				makeTable('a_inner', 'View', 'CREATE VIEW flow.a_inner AS SELECT ref FROM (SELECT id, ref FROM flow.orders)'),
				makeTable('people', 'View', 'CREATE VIEW flow.people AS SELECT id FROM flow.users'),
			]);
		jest
			.mocked(getColumns)
			.mockResolvedValue([
				makeColumn('orders', 'id'),
				makeColumn('orders', 'ref'),
				makeColumn('users', 'id'),
				makeColumn('every', 'id'),
				makeColumn('every', 'ref'),
				makeColumn('a_joined', 'ref'),
				makeColumn('a_inner', 'ref'),
				makeColumn('people', 'id'),
			]);

		expect(await find('orders.id')).toMatchObject({
			total: 4,
			matches: [
				{ table: 'flow.every', madeFromIt: ['id'], lines: [] },
				{ table: 'flow.orders' },
				{ table: 'flow.a_inner', uncertain: true, lines: [{ text: expect.any(String) }] },
				{ table: 'flow.a_joined', uncertain: true },
			],
			otherMentions: { total: 2, tables: ['flow.people', 'flow.users'] },
		});
		expect(await find('every.id')).toMatchObject({
			total: 1,
			matches: [{ table: 'flow.every' }],
			otherMentions: { total: 5 },
		});
	});

	test('marks objects that may use the column without a link as uncertain', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable('orders', 'MergeTree', 'CREATE TABLE flow.orders (id String, ref String) ENGINE = MergeTree'),
				makeTable('copy', 'Alias', "CREATE TABLE flow.copy (id String, ref String) ENGINE = Alias('flow', 'orders')"),
				makeTable('every', 'View', "CREATE VIEW flow.every AS SELECT * FROM merge('flow', '^orders$')"),
				makeTable('refs', 'View', "CREATE VIEW flow.refs AS SELECT ref AS id FROM merge('flow', '^orders$')"),
			]);
		jest
			.mocked(getColumns)
			.mockResolvedValue([
				makeColumn('orders', 'id'),
				makeColumn('orders', 'ref'),
				makeColumn('copy', 'id'),
				makeColumn('copy', 'ref'),
				makeColumn('every', 'id'),
				makeColumn('refs', 'id'),
			]);

		expect(await find('orders.id')).toMatchObject({
			matches: [
				{ table: 'flow.orders' },
				{ table: 'flow.copy', uncertain: true },
				{ table: 'flow.every', uncertain: true, mayBeIncomplete: ['may read it through merge()'], lines: [] },
			],
			otherMentions: { total: 1, tables: ['flow.refs'] },
		});
	});

	describe('when the name of a dictionary is computed', () => {
		const useDictionaries = (): void => {
			const dictionary = (name: string): ChTable => ({
				...makeTable(
					name,
					'Dictionary',
					`CREATE DICTIONARY flow.${name} (id UInt64, rate String) PRIMARY KEY id SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)`,
				),
				engineFull: '',
			});

			jest
				.mocked(getTables)
				.mockResolvedValue([
					makeTable('orders', 'MergeTree', 'CREATE TABLE flow.orders (id UInt64, rate String) ENGINE = MergeTree'),
					makeTable('prices', 'MergeTree', 'CREATE TABLE flow.prices (id UInt64, rate String) ENGINE = MergeTree'),
					dictionary('rates'),
					makeTable(
						'v',
						'View',
						"CREATE VIEW flow.v AS SELECT dictGet(concat('flow', '.rates'), 'rate', id) AS r FROM flow.orders",
					),
				]);
			jest
				.mocked(getColumns)
				.mockResolvedValue([
					...['orders', 'prices', 'rates'].flatMap((table) => [makeColumn(table, 'id'), makeColumn(table, 'rate')]),
					makeColumn('v', 'r'),
				]);
		};

		test('says that the view may read a column of a dictionary', async () => {
			useDictionaries();

			expect(await find('rates.rate')).toMatchObject({
				total: 2,
				matches: [
					{ table: 'flow.rates' },
					{
						table: 'flow.v',
						uncertain: true,
						mayBeIncomplete: ["may read it through a computed name: concat('flow', '.rates')"],
					},
				],
			});
			expect(await find('rates.id')).toMatchObject({ matches: [{}, { table: 'flow.v', uncertain: true }] });
		});

		test('leaves out the same word in a table that is not a dictionary', async () => {
			useDictionaries();

			expect(await find('prices.rate')).toMatchObject({
				total: 1,
				matches: [{ table: 'flow.prices' }],
				otherMentions: { tables: ['flow.orders', 'flow.rates', 'flow.v'] },
			});
		});

		test('lists the view as a possible reader of the dictionary', async () => {
			useDictionaries();

			const readDownstream = (table: string): Promise<unknown> =>
				callJson('get_lineage', { connection: 'flow', table, direction: 'downstream' });

			expect(await readDownstream('rates')).toMatchObject({
				downstream: { possibleReaders: [{ table: 'flow.v', through: ['dictGet()'], mayRead: ['flow.rates'] }] },
			});
			expect(await readDownstream('prices')).not.toHaveProperty(['downstream', 'possibleReaders']);
		});
	});

	describe('when a use may be hidden', () => {
		const ordersOnly: ChTable = makeTable(
			'orders',
			'MergeTree',
			'CREATE TABLE flow.orders (id String, ref String) ENGINE = MergeTree',
		);
		const useView = (query: string, names: string[]): void => {
			jest
				.mocked(getTables)
				.mockResolvedValue([ordersOnly, makeTable('v', 'View', `CREATE VIEW flow.v AS SELECT ${query}`)]);
			jest
				.mocked(getColumns)
				.mockResolvedValue([
					makeColumn('orders', 'id'),
					makeColumn('orders', 'ref'),
					...names.map((name, index) => ({ ...makeColumn('v', name), position: index + 1 })),
				]);
		};

		test('says why, once for all columns of an untuple', async () => {
			useView('untuple(tuple(*)) AS t FROM flow.orders', ['t.1', 't.2']);

			expect(await find('orders.ref')).toMatchObject({
				total: 2,
				matches: [
					{ table: 'flow.orders' },
					{
						table: 'flow.v',
						uncertain: true,
						mayBeIncomplete: ['may read it through untuple(tuple(*))'],
						lines: [],
					},
				],
			});
		});

		test('says from both sides that a function is not supported', async () => {
			const call = "naiveBayesClassifier('flow.words', ref)";

			useView(`${call} AS topic FROM flow.orders`, ['topic']);
			jest.mocked(getTables).mockResolvedValue([
				...(await getTables({} as never, [])),
				{
					...makeTable(
						'words',
						'Dictionary',
						'CREATE DICTIONARY flow.words (word String, topic String) PRIMARY KEY word SOURCE(NULL()) LAYOUT(NAIVE_BAYES()) LIFETIME(0)',
					),
					engineFull: '',
				},
			]);
			jest
				.mocked(getColumns)
				.mockResolvedValue([
					...(await getColumns({} as never, [])),
					makeColumn('words', 'word'),
					makeColumn('words', 'topic'),
				]);

			expect(await find('words.word')).toMatchObject({
				matches: [{}, { table: 'flow.v', uncertain: true, mayBeIncomplete: [`may read it through ${call}`] }],
			});
			expect(
				await callJson('get_lineage', { connection: 'flow', table: 'v', column: 'topic', direction: 'upstream' }),
			).toMatchObject({
				upstream: { mayBeIncomplete: [{ table: 'flow.v', reason: `depends on ${call}, which ch-flow cannot follow` }] },
			});
		});

		test('says it for a certain use too', async () => {
			useView('ref, untuple(tuple(*)) AS t FROM flow.orders', ['ref', 't.1', 't.2']);

			const { matches } = (await find('orders.ref')) as { matches: object[] };

			expect(matches[1]).toMatchObject({
				table: 'flow.v',
				madeFromIt: ['ref'],
				mayBeIncomplete: ['may read it through untuple(tuple(*))'],
			});
			expect(matches[1]).not.toHaveProperty('uncertain');
		});

		test('leaves out a view whose untuple gets only other columns', async () => {
			useView('untuple(tuple(id)) AS t FROM flow.orders', ['t.1']);

			expect(await find('orders.ref')).toMatchObject({ total: 1, matches: [{ table: 'flow.orders' }] });
			expect(await find('orders.id')).toMatchObject({ total: 2, matches: [{}, { table: 'flow.v', uncertain: true }] });
		});

		test('leaves out a view that only passes a function by its name', async () => {
			useView('arrayMap(upper, [id]) AS ids FROM flow.orders', ['ids']);

			expect(await find('orders.ref')).toMatchObject({ total: 1, matches: [{ table: 'flow.orders' }] });

			const { matches } = (await find('orders.id')) as { matches: object[] };

			expect(matches[1]).toMatchObject({ table: 'flow.v', madeFromIt: ['ids'] });
			expect(matches[1]).not.toHaveProperty('mayBeIncomplete');
		});

		test('names every column that was not found if nothing else explains it', async () => {
			useView('* FROM flow.orders', ['id', 'ref', 'total']);

			expect(await find('orders.ref')).toMatchObject({
				matches: [
					{},
					{ madeFromIt: ['ref'], mayBeIncomplete: ['has the column total, which was not found in its query'] },
				],
			});
		});

		test('counts any column for a query that needs too many steps', async () => {
			jest.spyOn(console, 'warn').mockImplementation();
			useConfig({ enabled: true }, { maxSteps: 2 });
			useView('concat(*, *) AS a, concat(a, a) AS b FROM flow.orders', ['a', 'b']);

			expect(await find('orders.ref')).toMatchObject({
				matches: [{}, { mayBeIncomplete: ['needs more than 2 steps to follow, so ch-flow stopped'] }],
			});
		});
	});

	test('finds a column whose own name has a dot, together with its table', async () => {
		jest
			.mocked(getColumns)
			.mockResolvedValue([
				...columns,
				makeColumn('events', 'id'),
				makeColumn('events', 'tags.key'),
				makeColumn('tagged', 'k'),
			]);
		jest
			.mocked(getTables)
			.mockResolvedValue([
				...tables,
				makeTable('tagged', 'View', 'CREATE VIEW flow.tagged AS SELECT t.tags.key AS k FROM flow.events AS t'),
			]);

		expect(await find('events.tags.key')).toMatchObject({
			searchedFor: 'key',
			matches: [{ table: 'flow.events' }, { table: 'flow.tagged', madeFromIt: ['k'], lines: [{ line: 3 }] }],
		});
	});

	test('searches for a table without its database, so unqualified mentions are found', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([...tables, makeTable('loose', 'View', "CREATE VIEW flow.loose AS SELECT 'users'")]);

		expect(await find('flow.users')).toMatchObject({
			searchedFor: 'users',
			matches: expect.arrayContaining([expect.objectContaining({ table: 'flow.loose' })]),
		});
	});

	describe('for the name of a table', () => {
		const useTables = (): void => {
			jest
				.mocked(getTables)
				.mockResolvedValue([
					...tables,
					makeTable('named', 'View', 'CREATE VIEW flow.named AS WITH daily AS (SELECT 1 AS id) SELECT id FROM daily'),
					makeTable('behind', 'View', 'CREATE VIEW flow.behind AS SELECT id FROM flow.daily_mv'),
					makeTable('every', 'View', "CREATE VIEW flow.every AS SELECT id FROM merge('flow', '^dai')"),
					makeTable(
						'daily_all',
						'Distributed',
						"CREATE TABLE flow.daily_all (id String) ENGINE = Distributed('c', 'flow', 'daily')",
					),
				]);
		};

		test.each(['daily', 'flow.daily'])('tells uses of the table %s from the same word', async (identifier) => {
			useTables();

			const { matches } = (await find(identifier)) as { matches: { table: string }[] };

			expect(matches).toMatchObject([
				{ table: 'flow.daily' },
				{ table: 'flow.behind', usesTable: ['reads'], through: ['flow.daily_mv'], lines: [] },
				{ table: 'flow.daily_all', usesTable: ['distributes'] },
				{ table: 'flow.daily_mv', usesTable: ['writes'] },
				{ table: 'flow.every', usesTable: ['may_read'] },
				{ table: 'flow.report', usesTable: ['reads'] },
				{ table: 'flow.named' },
			]);
			expect(matches[0]).not.toHaveProperty('usesTable');
			expect(matches[6]).not.toHaveProperty('usesTable');
		});

		test('a joined table is told apart, and a source is no use of the view that reads it', async () => {
			expect(await find('users')).toMatchObject({
				matches: [{ table: 'flow.users' }, { table: 'flow.daily_mv', usesTable: ['joins'] }],
			});
			expect(await find('report')).toMatchObject({ total: 1, matches: [{ table: 'flow.report' }] });
		});
	});

	test('finds every reference to a dropped table, however it is written', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				...tables,
				makeTable(
					'old_mv',
					'MaterializedView',
					'CREATE MATERIALIZED VIEW flow.old_mv TO flow.daily AS SELECT id FROM flow.old',
				),
				makeTable(
					'old_all',
					'Distributed',
					"CREATE TABLE flow.old_all (id String) ENGINE = Distributed('c', 'flow', 'old')",
				),
				makeTable(
					'old_dict',
					'Dictionary',
					"CREATE DICTIONARY flow.old_dict (id String) SOURCE(CLICKHOUSE(TABLE 'old' DB 'flow'))",
				),
			]);

		expect(await find('flow.old')).toMatchObject({
			searchedFor: 'old',
			total: 3,
			matches: [{ table: 'flow.old_mv' }, { table: 'flow.old_all' }, { table: 'flow.old_dict' }],
		});
	});

	test('keeps a column whose own name has a dot as written', async () => {
		jest.mocked(getColumns).mockResolvedValue([...columns, makeColumn('events', 'tags.key')]);
		jest
			.mocked(getTables)
			.mockResolvedValue([
				...tables,
				makeTable('tagged', 'View', 'CREATE VIEW flow.tagged AS SELECT tags.key FROM flow.events'),
				makeTable('keyed', 'View', 'CREATE VIEW flow.keyed AS SELECT key FROM flow.events'),
			]);

		const result = await find('tags.key');

		expect(result).toMatchObject({ total: 1, matches: [{ table: 'flow.tagged' }] });
		expect(result).not.toHaveProperty('searchedFor');
	});

	test('lists definitions that contain the name as written first', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable('a_unrelated', 'View', 'CREATE VIEW flow.a_unrelated AS SELECT created FROM flow.events'),
				makeTable('z_topic', 'View', "CREATE VIEW flow.z_topic AS SELECT 'orders.created' AS topic"),
			]);

		expect(await callJson('find_usages', { connection: 'flow', identifier: 'orders.created', limit: 1 })).toMatchObject(
			{ searchedFor: 'created', total: 2, matches: [{ table: 'flow.z_topic' }] },
		);
	});

	test('searches by the last part when the qualifier is unknown', async () => {
		expect(await find('nope.user_agent')).toMatchObject({
			searchedFor: 'user_agent',
			note: expect.stringContaining('without its qualifier'),
			total: 2,
		});
	});
});

describe('get_lineage with a column', () => {
	const makeColumns = (table: string, names: string): ChColumn[] =>
		names.split(' ').map((name, index) => ({ ...makeColumn(table, name), position: index + 1 }));
	const trace = (args: object): Promise<unknown> => callJson('get_lineage', { connection: 'flow', ...args });
	const totalsQuery =
		"SELECT customer, sum(amount * rate) AS total, amount * rate AS price, max(price) AS top FROM flow.orders WHERE status = 'paid' AND amount > 0 GROUP BY customer";

	beforeEach(() => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable('orders', 'MergeTree', 'CREATE TABLE flow.orders (amount String) ENGINE = MergeTree'),
				makeTable('totals', 'MergeTree', 'CREATE TABLE flow.totals (total String) ENGINE = MergeTree'),
				makeTable(
					'totals_mv',
					'MaterializedView',
					`CREATE MATERIALIZED VIEW flow.totals_mv TO flow.totals AS ${totalsQuery}`,
				),
				makeTable('report', 'View', 'CREATE VIEW flow.report AS SELECT * FROM flow.totals ORDER BY total'),
				makeTable(
					'lost_mv',
					'MaterializedView',
					'CREATE MATERIALIZED VIEW flow.lost_mv TO flow.lost AS SELECT rate FROM flow.orders',
				),
				makeTable(
					'mixed',
					'View',
					'CREATE VIEW flow.mixed AS SELECT total, title FROM flow.totals JOIN other.names USING customer',
				),
				makeTable('strange', 'View', 'CREATE VIEW flow.strange AS SELECT untuple(tuple(total)) FROM flow.totals'),
			]);
		jest
			.mocked(getColumns)
			.mockResolvedValue([
				...makeColumns('orders', 'customer amount rate status items.sku items.size payload'),
				...makeColumns('totals', 'customer total top'),
				...makeColumns('totals_mv', 'customer total price top'),
				...makeColumns('report', 'customer total top'),
				...makeColumns('lost_mv', 'rate'),
				...makeColumns('mixed', 'total title'),
				...makeColumns('strange', 'a'),
			]);
	});

	test('upstream follows the values, and tells which columns choose the rows', async () => {
		expect(await trace({ table: 'report', column: 'top', direction: 'upstream' })).toEqual({
			table: 'flow.report',
			column: 'top',
			upstream: {
				totalColumns: 4,
				tables: [
					{ table: 'flow.totals', engine: 'MergeTree' },
					{ table: 'flow.totals_mv', engine: 'MaterializedView' },
					{ table: 'flow.orders', engine: 'MergeTree' },
				],
				edges: [
					{ from: 'flow.totals.top', to: 'flow.report.top', transform: 'copy', via: 'query' },
					{ from: 'flow.totals_mv.top', to: 'flow.totals.top', transform: 'copy', via: 'write' },
					{
						from: 'flow.orders.amount',
						to: 'flow.totals_mv.top',
						transform: 'aggregate',
						via: 'query',
						expressions: ['max(price)'],
					},
					{
						from: 'flow.orders.rate',
						to: 'flow.totals_mv.top',
						transform: 'aggregate',
						via: 'query',
						expressions: ['max(price)'],
					},
				],
				truncated: false,
				rowsAffectedBy: [
					{
						column: 'flow.orders.status',
						table: 'flow.totals_mv',
						kinds: ['filter'],
						conditions: ["WHERE status = 'paid'"],
					},
					{
						column: 'flow.orders.amount',
						table: 'flow.totals_mv',
						kinds: ['filter'],
						conditions: ['WHERE amount > 0'],
					},
					{
						column: 'flow.orders.customer',
						table: 'flow.totals_mv',
						kinds: ['group'],
						conditions: ['GROUP BY customer'],
					},
					{ column: 'flow.totals.total', table: 'flow.report', kinds: ['sort'], conditions: ['ORDER BY total'] },
				],
				namesInExpressions: [{ usedIn: 'flow.totals_mv', name: 'price', standsFor: 'amount * rate' }],
			},
			lineageCaveat: expect.stringContaining('or a column'),
		});
	});

	test('downstream lists the rows that the column affects, and what may hide a use', async () => {
		expect(await trace({ table: 'totals', column: 'total', direction: 'downstream' })).toMatchObject({
			downstream: {
				totalColumns: 3,
				tables: [{ table: 'flow.report' }, { table: 'flow.mixed' }, { table: 'flow.strange' }],
				affectsRowsOf: [{ column: 'flow.totals.total', table: 'flow.report', kinds: ['sort'] }],
				mayBeIncomplete: expect.arrayContaining([
					{ table: 'flow.strange', reason: 'may read it through untuple(tuple(total))' },
				]),
			},
		});
	});

	test('downstream lists what is behind an object whose rows the column chooses', async () => {
		expect(await trace({ table: 'orders', column: 'status', direction: 'downstream' })).toMatchObject({
			downstream: {
				totalColumns: 0,
				affectsRowsOf: [{ table: 'flow.totals_mv', kinds: ['filter'] }],
				affectedThroughRows: {
					total: 4,
					tables: [
						{ table: 'flow.totals', engine: 'MergeTree' },
						{ table: 'flow.report' },
						{ table: 'flow.mixed' },
						{ table: 'flow.strange' },
					],
				},
				truncated: false,
			},
		});
	});

	test('the depth limit counts for what is behind such an object too', async () => {
		const { downstream } = (await trace({
			table: 'orders',
			column: 'status',
			direction: 'downstream',
			depth: 1,
		})) as { downstream: object };

		expect(downstream).toMatchObject({ affectsRowsOf: [{ table: 'flow.totals_mv' }], truncated: true });
		expect(downstream).not.toHaveProperty('affectedThroughRows');
	});

	test('says when something behind such an object cannot be followed', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable('orders', 'MergeTree', 'CREATE TABLE flow.orders (amount String) ENGINE = MergeTree'),
				makeTable(
					'paid_mv',
					'MaterializedView',
					"CREATE MATERIALIZED VIEW flow.paid_mv TO flow.lost AS SELECT amount FROM flow.orders WHERE status = 'paid'",
				),
				makeTable('every', 'View', "CREATE VIEW flow.every AS SELECT count() FROM merge('flow', '^paid')"),
			]);

		expect(await trace({ table: 'orders', column: 'status', direction: 'downstream' })).toMatchObject({
			downstream: {
				affectedThroughRows: {
					total: 0,
					unresolvedReferences: [{ referencedBy: 'flow.paid_mv', name: 'flow.lost' }],
					possibleReaders: [{ table: 'flow.every', mayRead: ['flow.paid_mv'] }],
				},
			},
		});
	});

	test('a column that only chooses the value is marked in both directions', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable('orders', 'MergeTree', 'CREATE TABLE flow.orders (amount String) ENGINE = MergeTree'),
				makeTable(
					'paid',
					'View',
					"CREATE VIEW flow.paid AS SELECT if(status = 'paid', amount, 0) AS sum FROM flow.orders",
				),
			]);
		jest
			.mocked(getColumns)
			.mockResolvedValue([...makeColumns('orders', 'amount status'), ...makeColumns('paid', 'sum')]);

		const edge = { to: 'flow.paid.sum', transform: 'derive', via: 'query' };
		const chooser = { ...edge, from: 'flow.orders.status', onlyChooses: true };
		const { upstream } = (await trace({ table: 'paid', column: 'sum' })) as { upstream: { edges: object[] } };

		expect(upstream.edges).toHaveLength(2);
		expect(upstream.edges).toContainEqual(expect.objectContaining(chooser));
		expect(upstream.edges.find((item) => !('onlyChooses' in item))).toMatchObject({
			...edge,
			from: 'flow.orders.amount',
		});
		expect(await trace({ table: 'orders', column: 'status' })).toMatchObject({ downstream: { edges: [chooser] } });
	});

	test('a table that is not loaded is listed once, as an unresolved reference', async () => {
		const { upstream } = (await trace({ table: 'mixed', column: 'title' })) as { upstream: object };

		expect(upstream).toMatchObject({
			unresolvedReferences: [{ referencedBy: 'flow.mixed', name: 'other.names', reason: 'database_not_covered' }],
		});
		expect(JSON.stringify(upstream).match(/other\.names/g)).toHaveLength(1);
	});

	test('a write to a table that is not loaded is reported once, downstream', async () => {
		const result: unknown = await trace({ table: 'orders', column: 'rate' });

		expect(result).toMatchObject({
			upstream: { totalColumns: 0, tables: [], edges: [], truncated: false },
			downstream: {
				unresolvedReferences: [
					{ referencedBy: 'flow.lost_mv', name: 'flow.lost', direction: 'writes', reason: 'not_found' },
				],
			},
		});
		expect(JSON.stringify(result)).not.toContain('writes to flow.lost');
	});

	test('an object that needs more steps than the config allows is named in the result and in the log, once', async () => {
		const warn: jest.SpyInstance = jest.spyOn(console, 'warn').mockImplementation(() => {});
		const incomplete = { table: 'flow.totals_mv', reason: 'needs more than 1 steps to follow, so ch-flow stopped' };

		useConfig({ enabled: true }, { maxSteps: 1 });

		expect(await trace({ table: 'totals', column: 'total', direction: 'upstream' })).toMatchObject({
			upstream: { mayBeIncomplete: expect.arrayContaining([incomplete]) },
		});
		await callJson('find_usages', { connection: 'flow', identifier: 'orders.amount' });

		const messages: string[] = warn.mock.calls
			.map(([message]) => message)
			.filter((message) => message.includes('"flow.totals_mv"'));

		expect(messages).toEqual([
			'Column lineage of "flow.totals_mv" in "flow" is incomplete: it needs more than 1 steps. To allow more, raise columnLineageConfig.maxSteps or CHF_COLUMN_LINEAGE_MAX_STEPS.',
		]);
	});

	test('a local table on another cluster is not a broken reference, but the lineage may be incomplete', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable(
					'all',
					'Distributed',
					"CREATE TABLE flow.all (id String) ENGINE = Distributed('far', 'flow', 'here')",
				),
			]);
		jest.mocked(getColumns).mockResolvedValue([makeColumn('all', 'id')]);
		jest.mocked(loadRemoteClusters).mockResolvedValue(new Set(['far']));

		const { upstream } = (await trace({ table: 'all', column: 'id' })) as { upstream: object };

		expect(upstream).not.toHaveProperty('unresolvedReferences');
		expect(upstream).toMatchObject({
			mayBeIncomplete: [{ table: 'flow.all', reason: expect.stringContaining('may be on another server') }],
		});
	});

	test('pages the columns, and gives each influence and name once', async () => {
		type Side = {
			nextOffset?: number;
			edges: object[];
			rowsAffectedBy?: { table: string }[];
			namesInExpressions?: object[];
		};
		const read = async (offset: number): Promise<Side> =>
			((await trace({ table: 'report', column: 'top', limit: 2, offset })) as { upstream: Side }).upstream;
		const [first, second]: Side[] = [await read(0), await read(2)];

		expect([first.nextOffset, second.nextOffset]).toEqual([2, undefined]);
		expect([first.edges.length, second.edges.length]).toEqual([2, 2]);
		expect(first.rowsAffectedBy).toHaveLength(4);
		expect(second).not.toHaveProperty('rowsAffectedBy');
		expect(second.namesInExpressions).toHaveLength(1);
	});

	test('stops at the depth limit and says so', async () => {
		expect(await trace({ table: 'report', column: 'top', depth: 1 })).toMatchObject({
			upstream: { totalColumns: 1, truncated: true },
		});
	});

	test('accepts a column in backticks', async () => {
		expect(await trace({ table: 'totals', column: '`total`' })).toMatchObject({ column: 'total' });
	});

	test('traces the whole column for a field of it, and says so', async () => {
		expect(await trace({ table: 'orders', column: 'payload.user.id' })).toMatchObject({
			column: 'payload',
			note: expect.stringContaining('whole column "payload"'),
		});
	});

	test.each([
		['nope', 'not a column of flow.orders'],
		['PAYLOAD', 'Names are case-sensitive'],
		['items', 'Use one of: items.sku, items.size'],
	])('explains why %s cannot be traced', async (column, expected) => {
		const result = await callTool('get_lineage', { connection: 'flow', table: 'orders', column });

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain(expected);
	});
});

describe('createdBy', () => {
	const inner = 'flow..inner_id.samples.metrics';
	const created = expect.objectContaining({ table: inner, createdBy: 'flow.metrics' });

	beforeEach(() => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable('metrics', 'TimeSeries', 'CREATE TABLE flow.metrics (tags String) ENGINE = TimeSeries'),
				makeTable('.inner_id.samples.metrics', 'MergeTree', `CREATE TABLE ${inner} (value String) ENGINE = MergeTree`),
			]);
		jest.mocked(getColumns).mockResolvedValue([makeColumn('.inner_id.samples.metrics', 'value')]);
		jest.mocked(loadTableStats).mockResolvedValue({
			rows: 1,
			bytesOnDisk: 1,
			uncompressedBytes: null,
			activeParts: null,
			partitions: null,
			lastModified: null,
			refresh: null,
		});
	});

	test.each([
		['list_tables', {}, { tables: expect.arrayContaining([created]) }],
		['search', { query: 'value' }, { matches: [created] }],
		['find_usages', { identifier: 'value' }, { matches: [created] }],
		['get_table', { table: inner }, created],
		['get_table_stats', { table: inner }, created],
		['get_lineage', { table: 'flow.metrics' }, { downstream: { tables: [created] } }],
	])('%s names the owner of an inner table', async (tool, args, expected) => {
		expect(await callJson(tool, { connection: 'flow', ...args })).toMatchObject(expected);
	});

	test('get_lineage names it for the columns of an inner table too', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable('daily', 'MaterializedView', 'CREATE MATERIALIZED VIEW flow.daily AS SELECT id FROM flow.events'),
				makeTable('.inner_id.daily', 'MergeTree', 'CREATE TABLE flow.`.inner_id.daily` (id String) ENGINE = MergeTree'),
			]);
		jest.mocked(getColumns).mockResolvedValue([makeColumn('daily', 'id'), makeColumn('.inner_id.daily', 'id')]);

		expect(await callJson('get_lineage', { connection: 'flow', table: 'daily', column: 'id' })).toMatchObject({
			downstream: { tables: [{ table: 'flow..inner_id.daily', createdBy: 'flow.daily' }] },
		});
	});

	test('other tables have none', async () => {
		expect(await callJson('get_table', { connection: 'flow', table: 'metrics' })).not.toHaveProperty('createdBy');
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

	test('leaves out the table of a running refresh, and lists a table with the name of an inner one', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				makeTable('.tmp.inner_id.totals_mv', 'MergeTree', ''),
				makeTable('.inner_id.0b3c', 'MergeTree', ''),
			]);

		expect(await callJson('list_tables', { connection: 'flow' })).toEqual({
			total: 1,
			tables: [{ table: 'flow..inner_id.0b3c', engine: 'MergeTree' }],
		});
	});

	test('with links, says that there are no cycles, and has neither unless asked', async () => {
		expect(await callJson('list_tables', { connection: 'flow', engine: 'View', links: true, limit: 1 })).toMatchObject({
			links: expect.arrayContaining([
				{ from: 'flow.daily_mv', to: 'flow.daily', type: 'data' },
				{ from: 'flow.events', to: 'flow.daily_mv', type: 'data' },
				{ from: 'flow.users', to: 'flow.daily_mv', type: 'join' },
			]),
			cycles: [],
		});
		expect(await callJson('list_tables', { connection: 'flow' })).not.toHaveProperty('links');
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

describe('list_tables with stats', () => {
	const size = (rows: number | null, bytesOnDisk: number | null): TableStats => ({
		rows,
		bytesOnDisk,
		uncompressedBytes: null,
		activeParts: null,
		partitions: null,
		lastModified: null,
		refresh: null,
	});
	const inner = makeTable('.inner_id.totals_mv', 'SummingMergeTree', '');
	const totals = makeTable(
		'totals_mv',
		'MaterializedView',
		'CREATE MATERIALIZED VIEW flow.totals_mv (id String) ENGINE = SummingMergeTree ORDER BY id AS SELECT user_agent AS id FROM flow.events',
	);
	const list = (args: object): Promise<unknown> => callJson('list_tables', { connection: 'flow', ...args });

	beforeEach(() => {
		jest.mocked(getTables).mockResolvedValue([...tables, totals, inner]);
		jest.mocked(loadServerTime).mockResolvedValue('2026-01-02 03:30:00');
		jest.mocked(loadErrorName).mockResolvedValue('CANNOT_PARSE_TEXT');
		jest.mocked(loadAllTableStats).mockResolvedValue({
			refreshAvailable: true,
			tables: new Map([
				['flow.events', size(1000, 50)],
				['flow.users', size(10, 900)],
				['flow.daily', size(100, 300)],
				['flow..inner_id.totals_mv', size(5000, 600)],
				[
					'flow.daily_mv',
					{
						...size(null, null),
						refresh: {
							status: 'Scheduled',
							lastSuccess: null,
							durationMs: null,
							nextRefresh: null,
							rowsRead: null,
							rowsWritten: null,
							retries: 3,
							exception: "Code: 6. DB::Exception: Cannot parse string 'john@acme.com'",
						},
					},
				],
			]),
		});
	});

	test('returns sizes and says so when the refresh state cannot be read', async () => {
		jest.mocked(loadAllTableStats).mockResolvedValue({
			refreshAvailable: false,
			tables: new Map([['flow.events', size(1000, 50)]]),
		});

		expect(await list({ sortBy: 'size', limit: 1 })).toMatchObject({
			note: expect.stringContaining('could not be read'),
			tables: [{ table: 'flow.events', bytesOnDisk: 50 }],
		});
	});

	test('has no note when the refresh state was read', async () => {
		expect(await list({ stats: true })).not.toHaveProperty('note');
	});

	test('does not query stats unless asked', async () => {
		jest.mocked(loadAllTableStats).mockClear();

		await list({});

		expect(loadAllTableStats).not.toHaveBeenCalled();
	});

	test('adds rows and size where there are any', async () => {
		expect(await list({ stats: true, engine: 'MergeTree' })).toEqual({
			total: 4,
			serverTime: '2026-01-02 03:30:00',
			tables: [
				{
					table: 'flow..inner_id.totals_mv',
					engine: 'SummingMergeTree',
					createdBy: 'flow.totals_mv',
					rows: 5000,
					bytesOnDisk: 600,
				},
				{ table: 'flow.daily', engine: 'MergeTree', rows: 100, bytesOnDisk: 300 },
				{ table: 'flow.events', engine: 'MergeTree', rows: 1000, bytesOnDisk: 50 },
				{ table: 'flow.users', engine: 'MergeTree', rows: 10, bytesOnDisk: 900 },
			],
		});
	});

	test('shows the size of an inner table once, on the table itself', async () => {
		const { tables: listed } = (await list({ stats: true })) as { tables: object[] };

		expect(listed).toContainEqual({
			table: 'flow..inner_id.totals_mv',
			engine: 'SummingMergeTree',
			createdBy: 'flow.totals_mv',
			rows: 5000,
			bytesOnDisk: 600,
		});
		expect(listed).toContainEqual({
			table: 'flow.totals_mv',
			engine: 'MaterializedView',
			storedIn: 'flow..inner_id.totals_mv',
		});
	});

	test('includes a failing refresh without its message', async () => {
		const result = await callTool('list_tables', { connection: 'flow', stats: true });

		expect(JSON.parse(result.content[0].text).tables).toContainEqual({
			table: 'flow.daily_mv',
			engine: 'MaterializedView',
			storedIn: 'flow.daily',
			refresh: { status: 'Scheduled', lastSuccess: null, error: { code: 6, name: 'CANNOT_PARSE_TEXT' } },
		});
		expect(result.content[0].text).not.toContain('john');
	});

	test.each([
		['size', ['flow.users', 'flow..inner_id.totals_mv', 'flow.daily']],
		['rows', ['flow..inner_id.totals_mv', 'flow.events', 'flow.daily']],
	])('sorts by %s, largest first, before paging', async (sortBy, expected) => {
		const result = (await list({ sortBy, limit: 3 })) as { total: number; tables: { table: string }[] };

		expect(result.total).toBe(7);
		expect(result.tables.map((t) => t.table)).toEqual(expected);
	});

	test('keeps only objects with references to something missing', async () => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				...tables,
				makeTable('orphan_mv', 'MaterializedView', 'CREATE MATERIALIZED VIEW flow.orphan_mv TO flow.gone AS SELECT 1'),
				makeTable('outside', 'View', 'CREATE VIEW flow.outside AS SELECT id FROM other.accounts'),
			]);

		expect(await list({ brokenReferences: true })).toEqual({
			total: 1,
			tables: [
				{
					table: 'flow.orphan_mv',
					engine: 'MaterializedView',
					unresolvedReferences: [
						{
							referencedBy: 'flow.orphan_mv',
							name: 'flow.gone',
							direction: 'writes',
							type: 'data',
							reason: 'not_found',
						},
					],
				},
			],
		});
	});
});

describe('get_table_stats', () => {
	const stats: TableStats = {
		rows: 42,
		bytesOnDisk: 1000,
		uncompressedBytes: 4000,
		activeParts: 2,
		partitions: 1,
		lastModified: '2026-01-02 03:04:05',
		refresh: null,
	};

	beforeEach(() => {
		jest.mocked(loadServerTime).mockResolvedValue('2026-01-02 03:30:00');
	});

	test('includes the size of the table a materialized view writes to', async () => {
		jest.mocked(loadTableStats).mockImplementation(async (_client, _databases, fullName) =>
			fullName === 'flow.daily'
				? stats
				: {
						rows: null,
						bytesOnDisk: null,
						uncompressedBytes: null,
						activeParts: null,
						partitions: null,
						lastModified: null,
						refresh: null,
					},
		);

		const { refresh: _refresh, ...size } = stats;

		expect(await callJson('get_table_stats', { connection: 'flow', table: 'daily_mv' })).toMatchObject({
			rows: null,
			storedIn: { table: 'flow.daily', engine: 'MergeTree', ...size },
		});
	});

	test.each<[string, boolean]>([
		['the local table', true],
		['nothing when the local table is not on this server', false],
	])('for a view writing through a Distributed table, storedIn is %s', async (_, hasLocal) => {
		const engineFull = "Distributed('cluster', 'flow', 'hits_local', rand())";

		jest.mocked(loadTableStats).mockClear();
		jest.mocked(loadTableStats).mockResolvedValue(stats);
		jest.mocked(getTables).mockResolvedValue([
			...tables,
			...(hasLocal
				? [makeTable('hits_local', 'MergeTree', 'CREATE TABLE flow.hits_local (id String) ENGINE = MergeTree')]
				: []),
			{
				...makeTable('hits', 'Distributed', `CREATE TABLE flow.hits (id String) ENGINE = ${engineFull}`),
				engineFull,
			},
			makeTable(
				'hits_mv',
				'MaterializedView',
				'CREATE MATERIALIZED VIEW flow.hits_mv TO flow.hits AS SELECT id FROM flow.events',
			),
		]);

		const result = await callJson('get_table_stats', { connection: 'flow', table: 'hits_mv' });

		if (hasLocal) {
			expect(result).toMatchObject({ storedIn: { table: 'flow.hits_local', engine: 'MergeTree' } });
		} else {
			expect(result).not.toHaveProperty('storedIn');
		}
	});

	test('for a view writing through a Buffer table, storedIn is the table behind it', async () => {
		const engineFull = "Buffer('flow', 'daily', 1, 10, 100, 10000, 1000000, 10000000, 100000000)";

		jest.mocked(loadTableStats).mockResolvedValue(stats);
		jest
			.mocked(getTables)
			.mockResolvedValue([
				...tables,
				{ ...makeTable('queue', 'Buffer', `CREATE TABLE flow.queue (id String) ENGINE = ${engineFull}`), engineFull },
				makeTable(
					'queue_mv',
					'MaterializedView',
					'CREATE MATERIALIZED VIEW flow.queue_mv TO flow.queue AS SELECT id FROM flow.events',
				),
			]);

		expect(await callJson('get_table_stats', { connection: 'flow', table: 'queue_mv' })).toMatchObject({
			storedIn: { table: 'flow.daily', engine: 'MergeTree' },
		});
	});

	test('returns the stats of the resolved table', async () => {
		jest.mocked(loadTableStats).mockClear();
		jest.mocked(loadTableStats).mockResolvedValue(stats);

		const { refresh, ...expected } = stats;

		expect(await callJson('get_table_stats', { connection: 'flow', table: 'events' })).toEqual({
			table: 'flow.events',
			engine: 'MergeTree',
			serverTime: '2026-01-02 03:30:00',
			...expected,
			note: expect.stringContaining('one server'),
		});
		expect(jest.mocked(loadTableStats).mock.calls[0].slice(1, 3)).toEqual([['flow'], 'flow.events']);
	});

	test.each<[string, string, boolean]>([
		['says the refresh state is unknown for a refreshable view', 'REFRESH EVERY 1 HOUR ', true],
		['says nothing about refreshes for an ordinary view', '', false],
	])('when system.view_refreshes cannot be read, %s', async (_, clause, hasNote) => {
		jest
			.mocked(getTables)
			.mockResolvedValue([
				...tables,
				makeTable(
					'some_mv',
					'MaterializedView',
					`CREATE MATERIALIZED VIEW flow.some_mv ${clause}TO flow.daily AS SELECT id FROM flow.events`,
				),
			]);
		jest.mocked(loadTableStats).mockImplementation(async (_client, _databases, _fullName, onRefreshError) => {
			onRefreshError?.(new Error('Unknown table system.view_refreshes'));

			return stats;
		});

		const result = await callJson('get_table_stats', { connection: 'flow', table: 'some_mv' });

		expect(result).toMatchObject({ rows: 42 });

		if (hasNote) {
			expect(result).toHaveProperty('refreshNote', expect.stringContaining('could not be read'));
		} else {
			expect(result).not.toHaveProperty('refreshNote');
		}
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
				{
					name: 'events',
					status: 'changed',
					columns: { added: ['source'], changed: [{ name: 'id', from: { type: 'UInt32' }, to: { type: 'UInt64' } }] },
				},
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

	test('has the old and the new key of a table', async () => {
		jest.mocked(getTables).mockImplementation(async (_, [database]) => [
			{
				...inDatabase(
					database,
					'events',
					'MergeTree',
					`CREATE TABLE ${database}.events (id UInt32) ENGINE = MergeTree`,
				),
				sortingKey: database === 'prod' ? 'id' : 'id, day',
			},
		]);
		jest.mocked(getColumns).mockResolvedValue([]);

		expect(await compare()).toMatchObject({
			objects: [{ name: 'events', changes: ['sortingKey'], keys: { sortingKey: { from: 'id', to: 'id, day' } } }],
		});
	});

	test('reports dependencies that appeared', async () => {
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
			content: [
				{ type: 'text', text: expect.stringMatching(/^"nope" was not found in "prod" or in "dev"\..*Use search/) },
			],
		});
	});

	test.each(['`fresh`', '`dev`.`fresh`'])('finds an object by %s', async (name) => {
		expect(await compare({ table: name })).toMatchObject({ name: 'fresh', status: 'added' });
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
			await callTool('list_tables', { connection: 'flow', links: true }),
			await callTool('compare', { from: 'flow', to: 'flow' }),
			await callTool('get_lineage', { connection: 'flow', table: 'users', column: 'id' }),
			await callTool('find_usages', { connection: 'flow', identifier: 'users.id' }),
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

		expect(output).toContain('"type":"join"');
		expect(output).toContain('"type":"distributed"');
		expect(output).toContain(engineFull);
	});

	test.each<Partial<DatabaseConfig>>([{ presentationDatabase: 'flow' }, { presentationDatabase: 'something_else' }])(
		'database setting %o does not change any result',
		async (override) => {
			jest.mocked(getDatabaseConfigs).mockReturnValue(new Map([['flow', { ...databaseConfig, ...override }]]));

			expect(await snapshot()).toEqual(baseline);
		},
	);

	test.each<Partial<StylingConfig>>([
		{ engineArgumentsStyle: 'SHORTEN_LONG' },
		{ engineArgumentsStyle: 'SHORTEN_ALL' },
		{ engineArgumentsStyle: 'FULL' },
		{ engineArgumentsStyle: 'ROWS' },
		{ joinEdgeStyle: 'COMMON' },
		{ joinEdgeStyle: 'DASHED' },
		{ distributedEdgeStyle: 'COMMON' },
		{ distributedEdgeStyle: 'DASHED' },
		{ distributedEdgeStyle: 'DOTTED' },
		{ influenceEdgeStyle: 'NONE' },
		{ influenceEdgeStyle: 'DASHED' },
		{ materializedViewStyle: 'ROWS' },
		{ materializedViewStyle: 'AS_SELECT' },
		{ materializedViewStyle: 'CREATE_COMMAND' },
	])('styling setting %o does not change any result', async (override) => {
		jest.mocked(getConfig).mockReturnValue({
			mcpConfig: { enabled: true },
			columnLineageConfig,
			stylingConfig: { ...stylingConfig, ...override },
		} as ConfigFile);

		expect(await snapshot()).toEqual(baseline);
	});

	test.each<Partial<ConfigFile>>([
		{ canvasConfig: { snapToGrid: false, gridSize: 99, backgroundColor: '#ff0000', autoFitView: false } },
		{ exportConfig: { padding: 500 } },
	])('app setting %o does not change any result', async (override) => {
		jest.mocked(getConfig).mockReturnValue({
			mcpConfig: { enabled: true },
			columnLineageConfig,
			...override,
		} as ConfigFile);

		expect(await snapshot()).toEqual(baseline);
	});

	test('an enabled sandbox does not change any result', async () => {
		jest.mocked(getConfig).mockReturnValue({
			mcpConfig: { enabled: true },
			columnLineageConfig,
			sandboxConfig: {
				enabled: true,
				connectionSettings: { url: 'http://sandbox:8123', username: 'u', password: 'p' },
				database: 'flow',
				lifetimeMinutes: 120,
				requestTimeoutSeconds: 30,
				allowRealData: true,
				maxRows: 1000,
				replaceLogTables: true,
				replaceMemoryTables: true,
				clickhouseSettings: {},
			},
		} as ConfigFile);

		expect(await snapshot()).toEqual(baseline);
	});
});

describe('findRowEffects', () => {
	const start = { table: 'orders', column: 'status' };
	const effects = (edges: Edge[]): string[] =>
		findRowEffects(
			edges,
			{
				edges: [],
				influences: [{ source: start, target: 'paid_mv', kind: 'filter', conditions: [] }],
				gaps: [],
				isTruncated: false,
			},
			start,
		).tables;

	test('does not follow a refresh edge, because no data flows along it', () => {
		expect(
			effects([
				{ from: 'paid_mv', to: 'paid', type: 'data' },
				{ from: 'paid_mv', to: 'later_mv', type: 'refresh' },
			]),
		).toEqual(['paid']);
	});

	test('leaves out the table of the column when it is on a cycle', () => {
		expect(
			effects([
				{ from: 'paid_mv', to: 'paid', type: 'data' },
				{ from: 'paid', to: 'orders', type: 'data' },
				{ from: 'orders', to: 'paid_mv', type: 'data' },
			]),
		).toEqual(['paid']);
	});
});

describe('walk', () => {
	const edge = (from: string, to: string): Edge => ({ from, to, type: 'data' });
	const chain: Edge[] = [edge('a', 'b'), edge('b', 'c'), edge('c', 'd')];
	const waits: Edge[] = [{ from: 'a', to: 'b', type: 'refresh' }, edge('source', 'a'), edge('b', 'c')];

	test('does not continue upstream past a refresh edge', () => {
		expect(walk(waits, 'c', 'upstream')).toMatchObject({
			tables: [
				{ table: 'b', depth: 1 },
				{ table: 'a', depth: 2 },
			],
			waitedOn: new Set(['a']),
			truncated: false,
		});
	});

	test('is not truncated by what lies behind a refresh edge', () => {
		expect(walk(waits, 'c', 'upstream', 2).truncated).toBe(false);
	});

	test('continues upstream when the same view is also a data source', () => {
		const result = walk([...waits, edge('a', 'b2'), edge('b2', 'c')], 'c', 'upstream');

		expect(result.tables.map((reached) => reached.table)).toContain('source');
		expect(result.waitedOn.size).toBe(0);
	});

	test('continues downstream past a refresh edge', () => {
		expect(walk(waits, 'source', 'downstream').tables.map((reached) => reached.table)).toEqual(['a', 'b', 'c']);
	});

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
