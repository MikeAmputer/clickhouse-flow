import { executeQuery, type ClickHouseClient } from '../app/db';
import { loadAllTableStats, loadTableStats } from '../app/db/stats';

jest.mock('../app/db', () => ({ executeQuery: jest.fn() }));

const client = {} as ClickHouseClient;

const tableRow = (name: string, engine: string): object => ({
	fullName: `flow.${name}`,
	engine,
	totalRows: '42',
	totalBytes: '1000',
	activeParts: null,
	partitions: null,
	compressedBytes: null,
	uncompressedBytes: null,
	lastModified: null,
});

const respondWith = (rows: object[], refreshes: () => Promise<object[]>): void => {
	jest
		.mocked(executeQuery)
		.mockImplementation(async (_client, query) => (query.includes('system.view_refreshes') ? refreshes() : rows));
};

beforeEach(() => {
	jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	jest.restoreAllMocks();
});

test('keeps the sizes when system.view_refreshes cannot be read', async () => {
	respondWith([tableRow('events', 'MergeTree'), tableRow('events_mv', 'MaterializedView')], () =>
		Promise.reject(new Error('Unknown table system.view_refreshes')),
	);

	const result = await loadAllTableStats(client, ['flow']);

	expect(result.refreshAvailable).toBe(false);
	expect(result.tables.get('flow.events')).toMatchObject({ rows: 42, bytesOnDisk: 1000, refresh: null });
});

test('attaches the refresh state when it can be read', async () => {
	respondWith([tableRow('events_mv', 'MaterializedView')], async () => [
		{ fullName: 'flow.events_mv', status: 'Scheduled' },
	]);

	const result = await loadAllTableStats(client, ['flow']);

	expect(result.refreshAvailable).toBe(true);
	expect(result.tables.get('flow.events_mv')?.refresh).toMatchObject({ status: 'Scheduled' });
});

describe('a single materialized view', () => {
	const failure = new Error('Unknown table system.view_refreshes');

	beforeEach(() => {
		respondWith([tableRow('events_mv', 'MaterializedView')], () => Promise.reject(failure));
	});

	test('keeps the sizes and reports the error to a caller that handles it', async () => {
		const onRefreshError: jest.Mock = jest.fn();

		expect(await loadTableStats(client, ['flow'], 'flow.events_mv', onRefreshError)).toMatchObject({
			rows: 42,
			refresh: null,
		});
		expect(onRefreshError).toHaveBeenCalledWith(failure);
	});

	test('still fails for a caller that does not', async () => {
		await expect(loadTableStats(client, ['flow'], 'flow.events_mv')).rejects.toThrow(failure);
	});
});

test('still fails when the sizes themselves cannot be read', async () => {
	jest.mocked(executeQuery).mockRejectedValue(new Error('connection refused'));

	await expect(loadAllTableStats(client, ['flow'])).rejects.toThrow('connection refused');
});
