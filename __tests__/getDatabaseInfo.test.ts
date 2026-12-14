import { getDatabaseInfo, type DatabaseInfoResult } from '../app/actions';
import { getDatabaseConfigs, type DatabaseConfig } from '../app/config';
import { createClient } from '../app/db';
import { getColumns } from '../app/db/columns';
import { getTables } from '../app/db/tables';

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

const makeError = (message: string, code?: string): Error => Object.assign(new Error(message), { code });

describe('getDatabaseInfo', () => {
	beforeEach(() => {
		jest.mocked(getDatabaseConfigs).mockReturnValue(new Map([['flow', databaseConfig]]));
		jest.mocked(createClient).mockReturnValue({ close } as unknown as ReturnType<typeof createClient>);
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
