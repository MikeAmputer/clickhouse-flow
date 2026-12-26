/**
 * Where the columns of a CREATE statement and the fields of their Nested types are in its text:
 *
 *   CREATE TABLE db.name (`column` Type DEFAULT ..., `nested` Nested(field Type, ...), INDEX name ...) ENGINE = ...
 *   CREATE MATERIALIZED VIEW db.name TO db.target (`column` Type, ...) AS SELECT ...
 */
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

function findFieldSpans({ name, arguments: args }: DataType, parent: string): ColumnSpan[] {
	return (args ?? []).flatMap((argument): ColumnSpan[] => {
		if (argument.kind !== 'type') {
			return [];
		}

		if (name !== 'Nested' || !argument.name) {
			return findFieldSpans(argument.type, parent);
		}

		const path: string = `${parent}.${argument.name.text}`;

		return [{ path, start: argument.start, end: argument.end }, ...findFieldSpans(argument.type, path)];
	});
}
