/**
 * Says which loaded columns an object may read without a link: through merge(), remote(), ENGINE = Alias and the like. A
 * gap of column lineage keeps the answer as a test, so that the trace of such a column says who may use it.
 *
 * A column passes if its table is possible, see rules/possibleTables.ts, and its name is one of `columns`. If they are not
 * known, as in SELECT * FROM merge('shop', '^orders'), every name passes.
 *
 * `listPossibleReads` returns the same for whole tables: the functions and the engine of one object, and the tables that
 * each of them may read. Some of these tables may also have a link.
 */
import type { ColumnRef } from './columnLineage';
import type { ObjectDefinition } from './definition';
import type { NameUse } from './names';
import type { FunctionCall } from './parser';
import { serverDefaultDatabase } from './references';
import { readUnlinkedTable } from './rules/engines';
import { readPossibleTables, type TableTest } from './rules/possibleTables';
import type { TableEntry } from './SchemaModel';

export type ColumnTest = (column: ColumnRef) => boolean;

export type PossibleRead = {
	through: string;
	isPossible: TableTest;
};

export function listPossibleReads({ table, definition }: TableEntry): PossibleRead[] {
	const { statement, names, storage, loading }: ObjectDefinition = definition;
	const listCalls = (uses: readonly NameUse[]): FunctionCall[] =>
		uses.flatMap((use) => (use.kind === 'table-function' ? [use.node] : []));
	const compose = (call: FunctionCall, name: string, database: string): PossibleRead[] => {
		const isPossible: TableTest | null = readPossibleTables(call, database);

		return isPossible ? [{ through: name, isPossible }] : [];
	};

	return [
		...[...listCalls(names), ...(statement?.asFunction ? [statement.asFunction] : [])].flatMap((call) =>
			compose(call, `${call.name}()`, table.database),
		),
		...listCalls(loading?.query?.names ?? []).flatMap((call) => compose(call, `${call.name}()`, serverDefaultDatabase)),
		...(storage?.engine && readUnlinkedTable(storage.engine)
			? compose(storage.engine, `ENGINE = ${storage.engine.name}`, table.database)
			: []),
	];
}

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

export function uniteTests(tests: readonly (ColumnTest | null)[]): ColumnTest | null {
	const known: ColumnTest[] = tests.filter((test) => test !== null);

	return known.length > 0 ? (column) => known.some((test) => test(column)) : null;
}

function isRead(column: string, columns: ReadonlySet<string>): boolean {
	return (
		columns.has(column) || [...columns].some((read) => read.startsWith(`${column}.`) || column.startsWith(`${read}.`))
	);
}
