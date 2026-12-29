/**
 * Turns the names found by names.ts into full names: database.table.
 *
 * ClickHouse adds the database to most names when it saves a definition. So a name without a database is a column or a
 * table from WITH, and we skip it. Only these names stay as the user wrote them:
 *
 *   dictGet('countries', ...)       is in the database of the object itself
 *   joinGet('prices', ...)          in a View, is in the database of the view. In other objects, we try `default` first
 *                                   (as ClickHouse 26.3 and newer do), then the database of the object
 *   QUERY or WHERE of a dictionary  every name in it is in the database `default`: tables, dictionaries and Join tables
 *
 * There, `x IN ids` and in(x, ids) may also mean a column, and ClickHouse looks for a column first. So `mayBeColumn` is
 * true if any table that the text reads has a column `ids`.
 *
 * `addDefaultDatabase` writes `default` into all these names. The sandbox must never read a real table by mistake, so
 * here `ids` is a column only if a table of the same SELECT has it:
 *
 *   SELECT id FROM shop.orders WHERE id IN ids                         the column shop.orders.ids
 *   SELECT id FROM (SELECT id FROM shop.orders) WHERE id IN ids        the table default.ids
 *
 * A dictionary may also come from the config of the server. Such dictionaries have no database, and we don't load them. So
 * `mayBeInConfig` is true if the name of a dictionary has no database: if we don't find it, it isn't a broken reference.
 */
import type { ChTable } from '@/app/db/tables';
import type { SourceText } from './definition';
import { contains, findInnermost, type NameUse } from './names';
import type { Name, SourceRange } from './parser';
import type { TableArgument } from './rules/tableArguments';

export type TableRead = {
	name: string;
	isJoin: boolean;
	mayBeColumn: boolean;
	mayBeInConfig: boolean;
};

export type Lookup = {
	candidates: [string, ...string[]];
	mayBeInConfig: boolean;
};

export type HasColumn = (tables: readonly string[], column: string) => boolean;

type ReadKind = (typeof readOrder)[number];

type FoundRead = Omit<TableRead, 'mayBeInConfig'> & {
	kind: ReadKind;
	mayBeInConfig?: boolean;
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

export function addDefaultDatabase(
	{ names, selects }: SourceText,
	loadedTable: string | null,
	hasColumn: HasColumn,
): NameUse[] {
	const findSelect = (node: SourceRange): SourceRange | null =>
		findInnermost(selects.filter((select) => contains(select, node)));
	const listTablesOf = (select: SourceRange | null): string[] => [
		...(select === null && loadedTable !== null ? [loadedTable] : []),
		...names
			.filter(({ kind }) => kind === 'table' || kind === 'dictionary-table')
			.filter(({ node }) => findSelect(node) === select)
			.flatMap((use) => findReads([use], serverDefaultDatabase, serverDefaultDatabase))
			.map(({ name }) => name),
	];

	return names.map((use): NameUse => {
		switch (use.kind) {
			case 'table':
				return use.node.database || use.isCommonTable
					? use
					: { ...use, node: { ...use.node, database: composeDefaultName(use.node) } };
			case 'dictionary':
			case 'dictionary-table':
			case 'join-table':
				return { ...use, node: { ...use.node, database: use.node.database ?? serverDefaultDatabase } };
			case 'set': {
				const [name, table] = use.node.parts;

				if (table || use.isCommonTable || use.mayBeColumn) {
					return use;
				}

				return hasColumn(listTablesOf(findSelect(use.node)), name.text)
					? { ...use, mayBeColumn: true }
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
							mayBeInConfig: use.node.database === null,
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

	return reads.map(({ name, isJoin, mayBeColumn, mayBeInConfig = false, bareSet }) => ({
		name,
		isJoin,
		mayBeColumn:
			mayBeColumn ||
			(bareSet !== undefined &&
				hasColumn(
					sources.map((source) => source.name),
					bareSet,
				)),
		mayBeInConfig,
	}));
}
