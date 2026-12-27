/**
 * Finds where each column is in the text of a CREATE statement. MCP uses it to tell which column a word belongs to. For
 * CREATE TABLE shop.orders (`id` UInt64, `items` Nested(name String)) ... it returns the places of:
 *
 *   id           `id` UInt64
 *   items        `items` Nested(name String)
 *   items.name   name String
 *
 * The fields of a Tuple are found too. They are numbered if they have no names.
 */
import { findFields } from './nestedType';
import { parseCreate, type DataType, type ListItem } from './parser';

export type ColumnSpan = {
	path: string;
	start: number;
	end: number;
};

export function findColumnSpans(sql: string): ColumnSpan[] {
	const items: ListItem[] = parseCreate(sql)?.value.columns?.items ?? [];

	return items.flatMap((item): ColumnSpan[] =>
		item.kind === 'column'
			? [
					{ path: item.name.text, start: item.start, end: item.end },
					...(item.type ? findFieldSpans(item.type, item.name.text) : []),
				]
			: [],
	);
}

function findFieldSpans(type: DataType, parent: string): ColumnSpan[] {
	return findFields(type).flatMap(({ name, member }): ColumnSpan[] => {
		const path = `${parent}.${name}`;

		return [{ path, start: member.start, end: member.end }, ...findFieldSpans(member.type, path)];
	});
}
