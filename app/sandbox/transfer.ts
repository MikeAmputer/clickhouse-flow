/**
 * Rows as they are copied and pasted, in the JSONCompactEachRowWithNamesAndTypes format of ClickHouse:
 *
 *   ["id", "name"]          names of the columns
 *   ["UInt64", "String"]    their types
 *   [1, "one"]              one row per line
 *
 * The lines are only checked and counted here. ClickHouse gets them as they are, because parsing them in
 * JavaScript would lose digits of large numbers.
 */

export const transferFormat = 'JSONCompactEachRowWithNamesAndTypes';

export const maxRequestBytes: number = 49 * 1024 * 1024;

export type TransferLines = { ok: true; header: string[]; rows: string[] } | { ok: false; error: string };

const headerLength: number = 2;

export function splitTransferText(text: string): TransferLines {
	const lines: string[] = text.split('\n');
	const header: string[] = [];
	const rows: string[] = [];

	for (let index = 0; index < lines.length; index++) {
		const line: string = lines[index].trim();

		if (line === '') {
			continue;
		}

		if (!isArrayLine(line)) {
			return { ok: false, error: `Line ${index + 1} is not a complete JSON array. ${describeFormat()}` };
		}

		(header.length < headerLength ? header : rows).push(line);
	}

	return header.length < headerLength ? { ok: false, error: describeFormat() } : { ok: true, header, rows };
}

export function isTransferText(text: string): boolean {
	const [names, types] = text
		.split('\n')
		.filter((line) => line.trim() !== '')
		.slice(0, headerLength)
		.map(parseHeaderLine);

	return Boolean(names && types && names.length === types.length);
}

export function composeTransferText(header: readonly string[], rows: readonly string[]): string {
	return [...header, ...rows].map((line) => `${line}\n`).join('');
}

function describeFormat(): string {
	return `Rows are pasted as ${transferFormat}: a line with column names, a line with types, then one row per line.`;
}

function parseHeaderLine(line: string): string[] | null {
	try {
		const header: unknown = JSON.parse(line);

		return Array.isArray(header) && header.length > 0 && header.every((item) => typeof item === 'string')
			? header
			: null;
	} catch {
		return null;
	}
}

function isArrayLine(line: string): boolean {
	try {
		return Array.isArray(JSON.parse(line));
	} catch {
		return false;
	}
}
