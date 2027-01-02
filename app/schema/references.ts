/**
 * Turns the names found by names.ts into full names: database.table.
 *
 * ClickHouse adds the database to most names when it saves a definition. So a name without a database is a column or a
 * table from WITH, and we skip it. Only these names stay as the user wrote them:
 *
 *   dictGet('countries', ...)       is in the database of the object itself
 *   joinGet('prices', ...)          in a View, is in the database of the view. In other objects, we try `default` first
 *                                   (as ClickHouse 26.3 and newer do), then the database of the object
 *   FROM pv(min = 1), loop(orders)  a view with parameters, or a table in a function. The server looks in the current database of the user, which we
 *                                   do not know. We try the database of the object itself
 *   QUERY or WHERE of a dictionary  every name in it is in the database `default`: tables, dictionaries and Join tables.
 *                                   The same in EXPRESSION of an attribute
 *
 * `addDefaultDatabase` writes `default` into these last names, for the sandbox.
 *
 * `x IN ids` and in(x, ids) may also mean a column. setNames.ts removes such names first.
 *
 * A dictionary may also come from the config of the server. Such dictionaries have no database, and we don't load them. So
 * `mayBeInConfig` is true if the name of a dictionary has no database: if we don't find it, it isn't a broken reference.
 */
import type { ChTable } from '@/app/db/tables';
import type { NameUse } from './names';
import type { Name, SourceRange, TableName } from './parser';
import type { TableArgument } from './rules/tableArguments';

export type TableRead = {
	name: string;
	isJoin: boolean;
	mayBeColumn: boolean;
	mayBeInConfig: boolean;
	mayBeInOtherDatabase: boolean;
};

export type Lookup = {
	candidates: [string, ...string[]];
	mayBeInConfig: boolean;
};

type ReadKind = (typeof readOrder)[number];

type FoundRead = Omit<TableRead, 'mayBeInConfig' | 'mayBeInOtherDatabase'> & {
	kind: ReadKind;
	mayBeInConfig?: boolean;
	mayBeInOtherDatabase?: boolean;
};

const readOrder = ['from', 'from-dictionary', 'comma', 'join', 'join-dictionary', 'in', 'in-function'] as const;

export const serverDefaultDatabase = 'default';

export function resolveArgument({ database, table }: TableArgument, defaultDatabase: string): string {
	return `${database ?? defaultDatabase}.${table}`;
}

export function findJoinGetDatabases({ engine, database }: ChTable): [string, ...string[]] {
	return engine === 'View' || database === serverDefaultDatabase ? [database] : [serverDefaultDatabase, database];
}

export function findLookups(
	names: readonly NameUse[],
	database: string,
	[first, ...others]: [string, ...string[]],
): Lookup[] {
	return names.flatMap((use): Lookup[] => {
		if (use.kind === 'dictionary') {
			return [{ candidates: [resolveArgument(use.node, database)], mayBeInConfig: use.node.database === null }];
		}

		if (use.kind !== 'join-table') {
			return [];
		}

		const resolve = (database: string): string => resolveArgument(use.node, database);

		return [
			{
				candidates: use.node.database === null ? [resolve(first), ...others.map(resolve)] : [resolve(first)],
				mayBeInConfig: false,
			},
		];
	});
}

export function addDefaultDatabase(names: readonly NameUse[]): NameUse[] {
	return names.map((use): NameUse => {
		switch (use.kind) {
			case 'table':
				return use.node.database || use.isCommonTable
					? use
					: { ...use, node: { ...use.node, database: composeDefaultName(use.node) } };
			case 'view-call':
				return { ...use, node: { ...use.node, database: use.node.database ?? composeDefaultName(use.node) } };
			case 'dictionary':
			case 'dictionary-table':
			case 'function-table':
			case 'join-table':
				return { ...use, node: { ...use.node, database: use.node.database ?? serverDefaultDatabase } };
			case 'set': {
				const [name, table] = use.node.parts;

				return table || use.isCommonTable
					? use
					: { ...use, node: { ...use.node, parts: [composeDefaultName(name), name] } };
			}
			default:
				return use;
		}
	});
}

function composeDefaultName({ start }: SourceRange): Name {
	return { text: serverDefaultDatabase, isQuoted: false, start, end: start };
}

export function findReads(names: readonly NameUse[], database: string, defaultDatabase: string | null): TableRead[] {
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
				case 'view-call': {
					const { database: qualifier, table }: TableName = use.node;

					return [
						{
							kind: use.join === 'first' ? 'from' : use.join,
							name: `${qualifier?.text ?? database}.${table.text}`,
							isJoin: use.join !== 'first',
							mayBeColumn: false,
							mayBeInOtherDatabase: qualifier === null,
						},
					];
				}
				case 'dictionary-table':
					return [
						{
							kind: use.join === 'comma' ? 'comma' : use.join === 'join' ? 'join-dictionary' : 'from-dictionary',
							name: resolveArgument(use.node, database),
							isJoin: use.join !== 'first',
							mayBeColumn: false,
							mayBeInConfig: use.node.database === null,
						},
					];
				case 'function-table':
					return [
						{
							kind: use.join === 'first' ? 'from' : use.join,
							name: resolveArgument(use.node, database),
							isJoin: use.join !== 'first',
							mayBeColumn: false,
							mayBeInOtherDatabase: use.node.database === null,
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
								},
							];
				}
				default:
					return [];
			}
		})
		.sort((a, b) => readOrder.indexOf(a.kind) - readOrder.indexOf(b.kind));

	return reads.map(({ name, isJoin, mayBeColumn, mayBeInConfig = false, mayBeInOtherDatabase = false }) => ({
		name,
		isJoin,
		mayBeColumn,
		mayBeInConfig,
		mayBeInOtherDatabase,
	}));
}
