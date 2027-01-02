/**
 * Warns in the server log about definitions that the parser could read only in part, for example because of syntax of a
 * newer ClickHouse:
 *
 *   Could not read a part of "shop.v" in "production", its links and comparison may be incomplete: FANCY CLAUSE
 *
 * Strings and numbers are written as ?, because they can be private values.
 */
import { warnOnceAnHour } from '@/app/utils/warnings';
import { listUnreadable } from './definition';
import { tokenize, type Token } from './parser';
import type { TableEntry } from './SchemaModel';

const maxShownLength = 200;
const hiddenKinds: ReadonlySet<Token['kind']> = new Set(['string', 'number', 'error']);

export function warnAboutPartlyRead(
	connection: string,
	objects: readonly Pick<TableEntry, 'fullName' | 'definition'>[],
): void {
	objects.forEach(({ fullName, definition }) => {
		const parts: string = listUnreadable(definition).map(describePart).filter(Boolean).join(', ');

		if (parts) {
			warnOnceAnHour(
				`Could not read a part of "${fullName}" in "${connection}", its links and comparison may be incomplete: ${shorten(parts)}`,
			);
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
