/**
 * The parts of a dictionary that decide where and how often it loads its rows, in its CREATE DICTIONARY statement:
 *
 *   SOURCE(type(name value ...)), where type is CLICKHOUSE, MYSQL, POSTGRESQL, HTTP, FILE, ...
 *     and a CLICKHOUSE source takes HOST, PORT, USER, PASSWORD, DB, TABLE, QUERY, WHERE,
 *     INVALIDATE_QUERY, UPDATE_FIELD, UPDATE_LAG, SECURE or NAME (a named collection)
 *   LAYOUT(HASHED()), LAYOUT(DIRECT()), LAYOUT(CACHE(SIZE_IN_CELLS n)), ...
 *   LIFETIME(seconds), LIFETIME(MIN seconds MAX seconds), where 0 means that it never reloads
 */
import type { ChTable } from '@/app/db/tables';
import { blankQuoted } from '@/app/schema/ChQuoting';

export type DictionaryLifetime = {
	min: number;
	max: number;
};

const sourceTypeRegex = /\bSOURCE\s*\(\s*(\w+)\s*\(/i;
const layoutRegex = /\bLAYOUT\s*\(\s*(\w+)/i;
const lifetimeRegex = /\bLIFETIME\s*\(\s*(?:(\d+)|MIN\s+(\d+)\s+MAX\s+(\d+)|MAX\s+(\d+)\s+MIN\s+(\d+))\s*\)/i;

export function findDictionarySourceType(table: ChTable): string | null {
	return blankQuoted(table.createCommand).match(sourceTypeRegex)?.[1].toUpperCase() ?? null;
}

export function findDictionaryLayout(table: ChTable): string | null {
	return blankQuoted(table.createCommand).match(layoutRegex)?.[1].toUpperCase() ?? null;
}

export function findDictionaryLifetime(table: ChTable): DictionaryLifetime | null {
	const match: RegExpMatchArray | null = blankQuoted(table.createCommand).match(lifetimeRegex);

	if (!match) {
		return null;
	}

	const [seconds, min, max, maxFirst, minLast] = match.slice(1).map((value) => (value ? Number(value) : null));

	if (seconds !== null) {
		return { min: seconds, max: seconds };
	}

	return { min: (min ?? minLast) as number, max: (max ?? maxFirst) as number };
}
