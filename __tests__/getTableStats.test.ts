import { getTableStats, type TableStatsResult } from '../app/actions';
import { getDatabaseConfigs, type DatabaseConfig } from '../app/config';
import { createClient, executeQuery } from '../app/db';

jest.mock('../app/config', () => ({ getConfig: jest.fn(), getDatabaseConfigs: jest.fn() }));
jest.mock('../app/db', () => ({ createClient: jest.fn(), executeQuery: jest.fn() }));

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

describe('getTableStats', () => {
	beforeEach(() => {
		jest.mocked(getDatabaseConfigs).mockReturnValue(new Map([['flow', databaseConfig]]));
		jest.mocked(createClient).mockReturnValue({ close } as unknown as ReturnType<typeof createClient>);
		jest.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		jest.restoreAllMocks();
		close.mockClear();
	});

	test('parses the numbers and queries only the target databases', async () => {
		jest.mocked(executeQuery).mockResolvedValue([
			{
				engine: 'MergeTree',
				totalRows: '42',
				totalBytes: '9000',
				activeParts: '2',
				partitions: '1',
				compressedBytes: '1000',
				uncompressedBytes: '4000',
				lastModified: '2026-01-02 03:04:05',
			},
		]);

		const result: TableStatsResult = await getTableStats('flow', 'flow.events');

		expect(result).toEqual({
			ok: true,
			stats: {
				rows: 42,
				bytesOnDisk: 1000,
				uncompressedBytes: 4000,
				activeParts: 2,
				partitions: 1,
				lastModified: '2026-01-02 03:04:05',
				refresh: null,
			},
		});
		expect(jest.mocked(executeQuery).mock.calls[0][2]).toEqual({ databases: ['flow'], fullName: 'flow.events' });
		expect(executeQuery).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledTimes(1);
	});

	const viewRow = {
		engine: 'MaterializedView',
		totalRows: null,
		totalBytes: null,
		activeParts: null,
		partitions: null,
		compressedBytes: null,
		uncompressedBytes: null,
		lastModified: null,
	};

	test('loads the refresh state of a materialized view', async () => {
		jest
			.mocked(executeQuery)
			.mockResolvedValueOnce([viewRow])
			.mockResolvedValueOnce([
				{
					status: 'Scheduled',
					lastSuccess: '2026-01-02 03:04:05',
					durationMs: '32',
					nextRefresh: '2026-01-02 04:04:05',
					rowsRead: '3',
					rowsWritten: '3',
					retries: '0',
					exception: '',
				},
			]);

		const result: TableStatsResult = await getTableStats('flow', 'flow.refresh_mv');

		expect(result).toEqual({
			ok: true,
			stats: {
				rows: null,
				bytesOnDisk: null,
				uncompressedBytes: null,
				activeParts: null,
				partitions: null,
				lastModified: null,
				refresh: {
					status: 'Scheduled',
					lastSuccess: '2026-01-02 03:04:05',
					durationMs: 32,
					nextRefresh: '2026-01-02 04:04:05',
					rowsRead: 3,
					rowsWritten: 3,
					retries: 0,
					exception: null,
				},
			},
		});
		expect(jest.mocked(executeQuery).mock.calls[1][2]).toEqual({ databases: ['flow'], fullName: 'flow.refresh_mv' });
	});

	test('has no refresh state when the view is not tracked', async () => {
		jest.mocked(executeQuery).mockResolvedValueOnce([viewRow]).mockResolvedValueOnce([]);

		const result: TableStatsResult = await getTableStats('flow', 'flow.plain_mv');

		expect(result).toMatchObject({ ok: true, stats: { refresh: null } });
	});

	test('falls back to the table size when there are no parts', async () => {
		jest.mocked(executeQuery).mockResolvedValue([
			{
				engine: 'Memory',
				totalRows: null,
				totalBytes: '512',
				activeParts: null,
				partitions: null,
				compressedBytes: null,
				uncompressedBytes: null,
				lastModified: null,
			},
		]);

		const result: TableStatsResult = await getTableStats('flow', 'flow.memory');

		expect(result).toEqual({
			ok: true,
			stats: {
				rows: null,
				bytesOnDisk: 512,
				uncompressedBytes: null,
				activeParts: null,
				partitions: null,
				lastModified: null,
				refresh: null,
			},
		});
	});

	test('returns no stats when the table is unknown', async () => {
		jest.mocked(executeQuery).mockResolvedValue([]);

		expect(await getTableStats('flow', 'flow.missing')).toEqual({ ok: true, stats: null });
	});

	test('describes a failure without exposing the original message and closes the client', async () => {
		jest.mocked(executeQuery).mockRejectedValue(Object.assign(new Error('secret-user: no access'), { code: '497' }));

		expect(await getTableStats('flow', 'flow.events')).toEqual({
			ok: false,
			error: 'The database user lacks the required permissions.',
		});
		expect(close).toHaveBeenCalledTimes(1);
	});

	test('rejects an unknown configuration', async () => {
		expect(await getTableStats('other', 'flow.events')).toEqual({
			ok: false,
			error: 'The database configuration was not found.',
		});
		expect(createClient).not.toHaveBeenCalled();
	});
});
