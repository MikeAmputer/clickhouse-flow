/**
 * Warns in the server log about definitions that the parser could read only in part, for example because of syntax of a
 * newer ClickHouse:
 *
 *   Could not read a part of "shop.v" in "production", its links and comparison may be incomplete: FANCY CLAUSE
 *
 * The same warning is repeated at most once an hour. There is no timer: a warning is written only when a schema is
 * loaded. Strings and numbers are written as ?, because they can be private values.
 */
import { listUnreadable } from './definition';
import { tokenize, type Token } from './parser';
import type { TableEntry } from './SchemaModel';

type WarningStore = typeof globalThis & {
	[storeKey]?: Map<string, number>;
};

const storeKey: unique symbol = Symbol.for('ch-flow.partlyReadWarnings');
const repeatInterval: number = 60 * 60 * 1000;
const maxShownLength = 200;
const hiddenKinds: ReadonlySet<Token['kind']> = new Set(['string', 'number', 'error']);

export function warnAboutPartlyRead(
	connection: string,
	objects: readonly Pick<TableEntry, 'fullName' | 'definition'>[],
): void {
	const shown: Map<string, number> = ((globalThis as WarningStore)[storeKey] ??= new Map());
	const now: number = Date.now();

	shown.forEach((time, warning) => {
		if (now - time >= repeatInterval) {
			shown.delete(warning);
		}
	});

	objects.forEach(({ fullName, definition }) => {
		const parts: string = listUnreadable(definition).map(describePart).filter(Boolean).join(', ');

		if (!parts) {
			return;
		}

		const warning: string = `Could not read a part of "${fullName}" in "${connection}", its links and comparison may be incomplete: ${shorten(parts)}`;

		if (!shown.has(warning)) {
			shown.set(warning, now);
			console.warn(warning);
		}
	});
}

function describePart(sql: string): string {
	return tokenize(sql)
		.map(({ kind, text }) => (hiddenKinds.has(kind) ? '?' : text.replace(/\s+/g, ' ')))
		.filter(Boolean)
		.join(' ');
}

function shorten(text: string): string {
	return text.length > maxShownLength ? `${text.slice(0, maxShownLength)}...` : text;
}
