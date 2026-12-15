import type { ChRefreshStats, ChTableStats } from '../db/stats';

export type StatLine = {
	label: string;
	value: string;
	hint?: string;
};

export function formatLocalTime(utc: string, timeZone?: string): string | null {
	const date: Date = new Date(`${utc.replace(' ', 'T')}Z`);

	if (Number.isNaN(date.getTime())) {
		return null;
	}

	return new Intl.DateTimeFormat('sv-SE', {
		timeZone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hour12: false,
		timeZoneName: 'short',
	}).format(date);
}

const byteUnits: string[] = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];

export function formatBytes(bytes: number): string {
	let value: number = bytes;
	let unit: number = 0;

	while (value >= 1024 && unit < byteUnits.length - 1) {
		value /= 1024;
		unit++;
	}

	const digits: number = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;

	return `${value.toFixed(digits)} ${byteUnits[unit]}`;
}

const formatCount = (value: number): string => value.toLocaleString('en-US');

export function formatTableStats(stats: ChTableStats, timeZone?: string): StatLine[] {
	const lines: StatLine[] = [];

	if (stats.rows != null) {
		lines.push({ label: 'rows', value: formatCount(stats.rows) });
	}

	if (stats.bytesOnDisk != null) {
		lines.push({ label: 'on disk', value: formatBytes(stats.bytesOnDisk) });
	}

	if (stats.uncompressedBytes != null) {
		lines.push({ label: 'uncompressed', value: formatBytes(stats.uncompressedBytes) });

		if (stats.bytesOnDisk != null && stats.bytesOnDisk > 0) {
			lines.push({ label: 'ratio', value: `${(stats.uncompressedBytes / stats.bytesOnDisk).toFixed(2)}x` });
		}
	}

	if (stats.activeParts != null) {
		lines.push({ label: 'active parts', value: formatCount(stats.activeParts) });
	}

	if (stats.partitions != null) {
		lines.push({ label: 'partitions', value: formatCount(stats.partitions) });
	}

	if (stats.lastModified != null) {
		lines.push(formatTimeLine('last modified', stats.lastModified, timeZone));
	}

	if (stats.refresh != null) {
		lines.push(...formatRefreshStats(stats.refresh, timeZone));
	}

	return lines;
}

function formatTimeLine(label: string, utc: string, timeZone?: string): StatLine {
	const local: string | null = formatLocalTime(utc, timeZone);

	return { label, value: `${utc} UTC`, ...(local ? { hint: local } : {}) };
}

export function formatDuration(milliseconds: number): string {
	if (milliseconds < 1000) {
		return `${milliseconds} ms`;
	}

	const seconds: number = milliseconds / 1000;

	if (seconds < 60) {
		return `${seconds.toFixed(seconds < 10 ? 2 : 1)} s`;
	}

	const minutes: number = Math.floor(seconds / 60);

	return `${minutes} min ${Math.round(seconds - minutes * 60)} s`;
}

const maxExceptionLength: number = 80;

function formatRefreshStats(refresh: ChRefreshStats, timeZone?: string): StatLine[] {
	const lines: StatLine[] = [{ label: 'status', value: refresh.status }];

	if (refresh.lastSuccess != null) {
		lines.push(formatTimeLine('last success', refresh.lastSuccess, timeZone));
	}

	if (refresh.durationMs != null && refresh.lastSuccess != null) {
		lines.push({ label: 'duration', value: formatDuration(refresh.durationMs) });
	}

	if (refresh.nextRefresh != null) {
		lines.push(formatTimeLine('next refresh', refresh.nextRefresh, timeZone));
	}

	if (refresh.rowsRead != null) {
		lines.push({ label: 'rows read', value: formatCount(refresh.rowsRead) });
	}

	if (refresh.rowsWritten != null) {
		lines.push({ label: 'rows written', value: formatCount(refresh.rowsWritten) });
	}

	if (refresh.retries != null && refresh.retries > 0) {
		lines.push({ label: 'retries', value: formatCount(refresh.retries) });
	}

	if (refresh.exception != null) {
		const message: string = refresh.exception.replace(/\s+/g, ' ').trim();

		lines.push({
			label: 'last error',
			value: message.length > maxExceptionLength ? `${message.slice(0, maxExceptionLength)}…` : message,
			hint: message,
		});
	}

	return lines;
}
