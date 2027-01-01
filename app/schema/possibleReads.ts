/**
 * Says which loaded columns an object may read without a link: through merge(), remote(), ENGINE = Alias, a dictionary
 * whose name is computed and the like. A gap of column lineage keeps the answer as a test, so that the trace of such a column says who may use it.
 *
 * A column passes if its table is possible, see rules/possibleTables.ts, and its name is one of `columns`. If they are not
 * known, as in SELECT * FROM merge('shop', '^orders'), every name passes. dictGet() also reads the key, which it does not
 * name, and only a dictionary with all the named columns is possible. With `readCertainTables`, only the columns that the object
 * reads for sure pass.
 *
 * `listPossibleReads` returns the same for whole tables: the functions and the engine of one object, and the tables that
 * each of them may read. Some of these tables may also have a link.
 */
import type { ColumnRef, OutsideRead } from './columnLineage';
import { readLookupRole, type ObjectDefinition } from './definition';
import type { NameUse } from './names';
import type { FunctionCall } from './parser';
import { serverDefaultDatabase } from './references';
import { readUnlinkedTable } from './rules/engines';
import { isLookup, readPossibleTables, type LookupKind, type TableTest } from './rules/possibleTables';
import type { TableEntry } from './SchemaModel';

export type ColumnTest = (column: ColumnRef) => boolean;

export type PossibleRead = {
	through: string;
	isPossible: (entry: TableEntry) => boolean;
};

export function listPossibleReads({ table, definition }: TableEntry): PossibleRead[] {
	const { statement, names, storage, loading }: ObjectDefinition = definition;
	const listCalls = (uses: readonly NameUse[]): FunctionCall[] =>
		uses.flatMap((use) => {
			switch (use.kind) {
				case 'table-function':
					return [use.node];
				case 'computed-name':
					return isLookup(use.call) ? [use.call] : [];
				default:
					return [];
			}
		});
	const compose = (call: FunctionCall, name: string, database: string): PossibleRead[] => {
		const isPossible: TableTest | null = readPossibleTables(call, database);

		return isPossible ? [{ through: name, isPossible: (entry) => testEntry(isPossible, entry) }] : [];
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

export function mayComputeNameOf({ table, definition }: TableEntry, target: TableEntry): boolean {
	const { names, loading }: ObjectDefinition = definition;
	const isPossible = (uses: readonly NameUse[], database: string): boolean =>
		uses.some((use) => {
			if (use.kind !== 'computed-name' || isLookup(use.call)) {
				return false;
			}

			const test: TableTest | null = readPossibleTables(use.call, database);

			return test === null || testEntry(test, target);
		});

	return isPossible(names, table.database) || isPossible(loading?.query?.names ?? [], serverDefaultDatabase);
}

export function createReadTest(
	{ call, columns, lookupRoles }: OutsideRead,
	{ reader, database }: { reader: string; database: string },
	entries: ReadonlyMap<string, TableEntry>,
	readTables: (call: FunctionCall, ownDatabase: string) => TableTest | null = readPossibleTables,
): ColumnTest | null {
	const isPossible: TableTest | null = readTables(call, database);
	const hasColumns = (entry: TableEntry): boolean =>
		[...(columns ?? [])].every((name) => entry.columns.some((column) => column.name === name));

	return (
		isPossible &&
		(({ table: fullName, column }) => {
			const entry: TableEntry | undefined = entries.get(fullName);

			return (
				entry !== undefined &&
				fullName !== reader &&
				(columns === null ||
					isRead(column, columns) ||
					(lookupRoles ?? []).some((role) => role === readLookupRole(entry.definition.lookup, column))) &&
				(!lookupRoles || hasColumns(entry)) &&
				testEntry(isPossible, entry)
			);
		})
	);
}

export function uniteTests(tests: readonly (ColumnTest | null)[]): ColumnTest | null {
	const known: ColumnTest[] = tests.filter((test) => test !== null);

	return known.length > 0 ? (column) => known.some((test) => test(column)) : null;
}

function testEntry(isPossible: TableTest, { table, kind, definition }: TableEntry): boolean {
	const lookup: LookupKind | null =
		kind === 'dictionary' ? 'dictionary' : definition.lookup && kind === 'table' ? 'join-table' : null;

	return isPossible(table.database, table.name, lookup);
}

function isRead(column: string, columns: ReadonlySet<string>): boolean {
	return (
		columns.has(column) || [...columns].some((read) => read.startsWith(`${column}.`) || column.startsWith(`${read}.`))
	);
}
