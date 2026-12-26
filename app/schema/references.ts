/**
 * Turns the names found by names.ts into full names: database.table.
 *
 * ClickHouse adds the database to most names when it saves a definition. So a name without a database is a column or a
 * table from WITH, and we skip it. Only these names stay as the user wrote them:
 *
 *   dictGet('countries', ...)       is in the database of the object itself
 *   joinGet('prices', ...)          in a View, is in the database of the view. In other objects, we try `default` first
 *                                   (as ClickHouse 26.3 and newer do), then the database of the object
 *   the QUERY of a dictionary       is in the database `default`
 *
 * In that QUERY, `x IN ids` and in(x, ids) may also mean a column, and ClickHouse looks for a column first. So
 * `mayBeColumn` is true if a table that the query reads has a column `ids`.
 */
import type { ChTable } from '@/app/db/tables';
import type { NameUse } from './names';
import type { Name } from './parser';
import type { TableArgument } from './tableArguments';

export type TableRead = {
	name: string;
	isJoin: boolean;
	mayBeColumn: boolean;
};

export type HasColumn = (table: string, column: string) => boolean;

type ReadKind = (typeof readOrder)[number];

type FoundRead = TableRead & {
	kind: ReadKind;
	bareSet?: string;
};

const readOrder = ['from', 'from-dictionary', 'comma', 'join', 'join-dictionary', 'in', 'in-function'] as const;

export const serverDefaultDatabase = 'default';

export function resolveArgument({ database, table }: TableArgument, defaultDatabase: string): string {
	return `${database ?? defaultDatabase}.${table}`;
}

export function findJoinGetDatabases({ engine, database }: ChTable): [string, ...string[]] {
	return engine === 'View' || database === serverDefaultDatabase ? [database] : [serverDefaultDatabase, database];
}

export function findLookups(names: readonly NameUse[], table: ChTable): [string, ...string[]][] {
	const [first, ...others] = findJoinGetDatabases(table);

	return names.flatMap((use): [string, ...string[]][] => {
		if (use.kind === 'dictionary') {
			const isColumn: boolean = use.node.form === 'names' && use.node.names.length === 1;

			return isColumn ? [] : [[resolveArgument(use.node, table.database)]];
		}

		if (use.kind !== 'join-table') {
			return [];
		}

		const resolve = (database: string): string => resolveArgument(use.node, database);

		return [use.node.database === null ? [resolve(first), ...others.map(resolve)] : [resolve(first)]];
	});
}

export function findReads(
	names: readonly NameUse[],
	database: string,
	defaultDatabase: string | null,
	hasColumn: HasColumn = () => false,
): TableRead[] {
	const resolve = (first: Name, second: Name | undefined, isCommonTable: boolean): string | null => {
		if (second) {
			return `${first.text}.${second.text}`;
		}

		return defaultDatabase === null || isCommonTable ? null : `${defaultDatabase}.${first.text}`;
	};

	const reads: FoundRead[] = names
		.flatMap((use): FoundRead[] => {
			switch (use.kind) {
				case 'table': {
					const { database: qualifier, table }: { database: Name | null; table: Name } = use.node;
					const name: string | null = qualifier
						? resolve(qualifier, table, use.isCommonTable)
						: resolve(table, undefined, use.isCommonTable);
					const kind: ReadKind = use.join === 'first' ? 'from' : use.join;

					return name === null ? [] : [{ kind, name, isJoin: kind !== 'from', mayBeColumn: false }];
				}
				case 'dictionary-table':
					return [
						{
							kind: use.join === 'comma' ? 'comma' : use.join === 'join' ? 'join-dictionary' : 'from-dictionary',
							name: resolveArgument(use.node, database),
							isJoin: use.join !== 'first',
							mayBeColumn: false,
						},
					];
				case 'set': {
					const [first, second] = use.node.parts;
					const name: string | null = resolve(first, second, use.isCommonTable);

					return name === null
						? []
						: [
								{
									kind: use.isOperator ? 'in' : 'in-function',
									name,
									isJoin: true,
									mayBeColumn: use.mayBeColumn,
									bareSet: second ? undefined : first.text,
								},
							];
				}
				default:
					return [];
			}
		})
		.sort((a, b) => readOrder.indexOf(a.kind) - readOrder.indexOf(b.kind));
	const sources: FoundRead[] = reads.filter(({ kind }) => kind !== 'in' && kind !== 'in-function');

	return reads.map(({ name, isJoin, mayBeColumn, bareSet }) => ({
		name,
		isJoin,
		mayBeColumn: mayBeColumn || (bareSet !== undefined && sources.some((source) => hasColumn(source.name, bareSet))),
	}));
}
