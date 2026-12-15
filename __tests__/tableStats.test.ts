import type { ChRefreshStats, ChTableStats } from '../app/db/stats';
import { formatBytes, formatDuration, formatTableStats, type StatLine } from '../app/utils/tableStats';

const empty: ChTableStats = {
	rows: null,
	bytesOnDisk: null,
	uncompressedBytes: null,
	activeParts: null,
	partitions: null,
	lastModified: null,
	refresh: null,
};

describe('formatBytes', () => {
	test.each([
		[0, '0 B'],
		[1023, '1023 B'],
		[1024, '1.00 KiB'],
		[15 * 1024, '15.0 KiB'],
		[150 * 1024 * 1024, '150 MiB'],
		[5 * 1024 ** 4, '5.00 TiB'],
	])('formats %d bytes as %s', (bytes, expected) => {
		expect(formatBytes(bytes)).toBe(expected);
	});
});

describe('formatDuration', () => {
	test.each([
		[0, '0 ms'],
		[32, '32 ms'],
		[1500, '1.50 s'],
		[12345, '12.3 s'],
		[185000, '3 min 5 s'],
	])('formats %d ms as %s', (milliseconds, expected) => {
		expect(formatDuration(milliseconds)).toBe(expected);
	});
});

describe('formatTableStats of a refreshable view', () => {
	const refresh: ChRefreshStats = {
		status: 'Scheduled',
		lastSuccess: '2026-01-02 03:04:05',
		durationMs: 32,
		nextRefresh: '2026-01-02 04:04:05',
		rowsRead: 1500,
		rowsWritten: 3,
		retries: 0,
		exception: null,
	};

	test('lists the refresh state with local time hints', () => {
		expect(formatTableStats({ ...empty, refresh }, 'Asia/Tokyo')).toEqual([
			{ label: 'status', value: 'Scheduled' },
			{ label: 'last success', value: '2026-01-02 03:04:05 UTC', hint: '2026-01-02 12:04:05 GMT+9' },
			{ label: 'duration', value: '32 ms' },
			{ label: 'next refresh', value: '2026-01-02 04:04:05 UTC', hint: '2026-01-02 13:04:05 GMT+9' },
			{ label: 'rows read', value: '1,500' },
			{ label: 'rows written', value: '3' },
		]);
	});

	test('skips the times and the duration before the first refresh', () => {
		const labels: string[] = formatTableStats({
			...empty,
			refresh: { ...refresh, status: 'WaitingForDependencies', lastSuccess: null, durationMs: 0, nextRefresh: null },
		}).map((line) => line.label);

		expect(labels).toEqual(['status', 'rows read', 'rows written']);
	});

	test('shows retries and a shortened error with the full text on hover', () => {
		const exception: string = `Code: 60. ${'x'.repeat(200)}\nsecond line`;

		const lines: StatLine[] = formatTableStats({ ...empty, refresh: { ...refresh, retries: 2, exception } });
		const error: StatLine = lines[lines.length - 1];

		expect(lines.find((line) => line.label === 'retries')).toEqual({ label: 'retries', value: '2' });
		expect(error.label).toBe('last error');
		expect(error.value).toHaveLength(81);
		expect(error.value.endsWith('…')).toBe(true);
		expect(error.hint).toBe(exception.replace(/\s+/g, ' '));
	});
});

describe('formatTableStats', () => {
	test('lists every known stat with the compression ratio', () => {
		const lines: StatLine[] = formatTableStats(
			{
				rows: 1234567,
				bytesOnDisk: 1024,
				uncompressedBytes: 4096,
				activeParts: 3,
				partitions: 2,
				lastModified: '2026-01-02 03:04:05',
				refresh: null,
			},
			'Asia/Tokyo',
		);

		expect(lines).toEqual([
			{ label: 'rows', value: '1,234,567' },
			{ label: 'on disk', value: '1.00 KiB' },
			{ label: 'uncompressed', value: '4.00 KiB' },
			{ label: 'ratio', value: '4.00x' },
			{ label: 'active parts', value: '3' },
			{ label: 'partitions', value: '2' },
			{
				label: 'last modified',
				value: '2026-01-02 03:04:05 UTC',
				hint: '2026-01-02 12:04:05 GMT+9',
			},
		]);
	});

	test('omits the local time hint when the timestamp cannot be parsed', () => {
		expect(formatTableStats({ ...empty, lastModified: 'garbage' })).toEqual([
			{ label: 'last modified', value: 'garbage UTC' },
		]);
	});

	test('skips stats that are not available', () => {
		expect(formatTableStats({ ...empty, rows: 0 })).toEqual([{ label: 'rows', value: '0' }]);
	});

	test('returns nothing for a table without stats', () => {
		expect(formatTableStats(empty)).toEqual([]);
	});

	test('omits the ratio when nothing is stored on disk', () => {
		const labels: string[] = formatTableStats({ ...empty, bytesOnDisk: 0, uncompressedBytes: 0 }).map(
			(line) => line.label,
		);

		expect(labels).toEqual(['on disk', 'uncompressed']);
	});
});
