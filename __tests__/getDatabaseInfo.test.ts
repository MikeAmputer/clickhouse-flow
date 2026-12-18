import { getDatabaseInfo, type DatabaseInfoResult } from '../app/actions';
import {
	getConfig,
	getDatabaseConfigs,
	type ConfigFile,
	type DatabaseConfig,
	type MaterializedViewsConfig,
} from '../app/config';
import { createClient } from '../app/db';
import { getColumns, type ChColumn } from '../app/db/columns';
import { getTables, type ChTable } from '../app/db/tables';

jest.mock('../app/config', () => ({ getConfig: jest.fn(), getDatabaseConfigs: jest.fn() }));
jest.mock('../app/db', () => ({ createClient: jest.fn() }));
jest.mock('../app/db/tables', () => ({ getTables: jest.fn() }));
jest.mock('../app/db/columns', () => ({ getColumns: jest.fn() }));

const databaseConfig: DatabaseConfig = {
	connectionSettings: { url: 'http://secret-host:8123', username: 'secret-user', password: 'secret-password' },
	targetDatabases: ['flow'],
	presentationDatabase: 'flow',
	respectJoins: true,
	joinEdgeStyle: 'COMMON',
	distributedEdgeStyle: 'DOTTED',
	engineArgumentsStyle: 'SHORTEN_LONG',
};

const close: jest.Mock = jest.fn();

const useRenderMode = (renderMode: MaterializedViewsConfig['renderMode']): void => {
	jest.mocked(getConfig).mockReturnValue({ materializedViewsConfig: { renderMode } } as ConfigFile);
};

const makeTable = (name: string, engine: string): ChTable => ({
	database: 'flow',
	name,
	uuid: name,
	engine,
	engineFull: engine,
	createCommand: `CREATE ${name} AS SELECT id FROM flow.events`,
	asSelect: 'SELECT id FROM flow.events',
	hasOwnData: false,
	hasStats: false,
	partitionKey: '',
	sortingKey: '',
	primaryKey: '',
	samplingKey: '',
});

const makeError = (message: string, code?: string): Error => Object.assign(new Error(message), { code });

describe('getDatabaseInfo', () => {
	beforeEach(() => {
		jest.mocked(getDatabaseConfigs).mockReturnValue(new Map([['flow', databaseConfig]]));
		jest.mocked(createClient).mockReturnValue({ close } as unknown as ReturnType<typeof createClient>);
		useRenderMode('AS_SELECT');
		jest.mocked(getTables).mockResolvedValue([]);
		jest.mocked(getColumns).mockResolvedValue([]);
		jest.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	test('returns the database info and closes the client', async () => {
		const result: DatabaseInfoResult = await getDatabaseInfo('flow');

		expect(result).toEqual({
			ok: true,
			info: {
				tables: [],
				columns: [],
				presentationDatabase: 'flow',
				respectJoins: true,
				joinEdgeStyle: 'COMMON',
				distributedEdgeStyle: 'DOTTED',
				engineArgumentsStyle: 'SHORTEN_LONG',
			},
		});
		expect(close).toHaveBeenCalledTimes(1);
	});

	test.each<[MaterializedViewsConfig['renderMode'], Partial<ChTable>]>([
		['AS_SELECT', { asSelect: 'SELECT\n  id\nFROM\n  flow.events' }],
		['CREATE_COMMAND', { createCommand: 'CREATE mv AS\nSELECT\n  id\nFROM\n  flow.events' }],
		['ROWS', {}],
	])('with %s, formats only the query shown in materialized views', async (renderMode, formatted) => {
		const view: ChTable = makeTable('mv', 'MaterializedView');
		const others: ChTable[] = [makeTable('v', 'View'), makeTable('t', 'MergeTree')];
		useRenderMode(renderMode);
		jest.mocked(getTables).mockResolvedValue([view, ...others]);

		expect(await getDatabaseInfo('flow')).toMatchObject({
			ok: true,
			info: { tables: [{ ...view, ...formatted }, ...others] },
		});
	});

	test('loads tables and columns at the same time', async () => {
		let finishTables: (tables: ChTable[]) => void = () => {};
		let finishColumns: (columns: ChColumn[]) => void = () => {};
		jest.mocked(getTables).mockReturnValue(new Promise((resolve) => (finishTables = resolve)));
		jest.mocked(getColumns).mockReturnValue(new Promise((resolve) => (finishColumns = resolve)));
		jest.mocked(getColumns).mockClear();

		const result: Promise<DatabaseInfoResult> = getDatabaseInfo('flow');

		expect(getColumns).toHaveBeenCalledTimes(1);
		expect(close).not.toHaveBeenCalled();

		finishColumns([]);
		finishTables([]);

		expect((await result).ok).toBe(true);
		expect(close).toHaveBeenCalledTimes(1);
	});

	test.each([
		['the tables query', getTables],
		['the columns query', getColumns],
	])('closes the client when %s fails', async (_, query) => {
		jest.mocked(query).mockRejectedValue(makeError('boom'));

		const result: DatabaseInfoResult = await getDatabaseInfo('flow');

		expect(result.ok).toBe(false);
		expect(close).toHaveBeenCalledTimes(1);
	});

	test.each([
		['connect ECONNREFUSED 10.0.0.1:8123', 'ECONNREFUSED', 'The database server refused the connection.'],
		['getaddrinfo ENOTFOUND secret-host', 'ENOTFOUND', 'The database server host name could not be resolved.'],
		['secret-user: Authentication failed', '516', 'The database server rejected the credentials.'],
		['Timeout error.', undefined, 'The database server did not respond in time.'],
		['http://secret-user:secret-password@secret-host', undefined, 'See the server logs for details.'],
	])('describes "%s" without exposing the original message', async (message, code, description) => {
		jest.mocked(getTables).mockRejectedValue(makeError(message, code));

		expect(await getDatabaseInfo('flow')).toEqual({ ok: false, error: description });
	});

	test('reports a failure to create the client', async () => {
		jest.mocked(createClient).mockImplementation(() => {
			throw makeError('ClickHouse URL is malformed.');
		});

		expect(await getDatabaseInfo('flow')).toEqual({ ok: false, error: 'See the server logs for details.' });
	});
});
