/**
 * Says which loaded columns an object may read without a link: through merge(), remote(), ENGINE = Alias and the like. A
 * gap of column lineage keeps the answer as a test, so that the trace of such a column says who may use it.
 *
 * A column passes if its table is possible, see rules/possibleTables.ts, and its name is one of `columns`. If they are not
 * known, as in SELECT * FROM merge('shop', '^orders'), every name passes.
 */
import type { ColumnRef } from './columnLineage';
import type { FunctionCall } from './parser';
import { readPossibleTables, type TableTest } from './rules/possibleTables';
import type { TableEntry } from './SchemaModel';

export type ColumnTest = (column: ColumnRef) => boolean;

export function createReadTest(
	call: FunctionCall,
	columns: ReadonlySet<string> | null,
	{ reader, database }: { reader: string; database: string },
	entries: ReadonlyMap<string, TableEntry>,
): ColumnTest | null {
	const isPossible: TableTest | null = readPossibleTables(call, database);

	return (
		isPossible &&
		(({ table: fullName, column }) => {
			const table: TableEntry['table'] | undefined = entries.get(fullName)?.table;

			return (
				table !== undefined &&
				fullName !== reader &&
				(columns === null || isRead(column, columns)) &&
				isPossible(table.database, table.name)
			);
		})
	);
}

function isRead(column: string, columns: ReadonlySet<string>): boolean {
	return (
		columns.has(column) || [...columns].some((read) => read.startsWith(`${column}.`) || column.startsWith(`${read}.`))
	);
}
