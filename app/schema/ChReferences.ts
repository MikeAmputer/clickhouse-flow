/**
 * What a definition reads from other ClickHouse objects.
 *
 * ClickHouse adds the database to most names in the definitions that it stores, so a name without one belongs to a
 * common table or a column. It keeps the name given to joinGet, and the query of a dictionary source, as written.
 *
 * A bare name given to joinGet is in the database of the session that runs the query. In materialized views and column
 * defaults, ClickHouse 26.3 and newer reads the default database instead, so that one is tried first for them.
 */
import type { ChTable } from '@/app/db/tables';
import type { NameUse } from './ChNames';
import type { Identifier, Name, StringLiteral } from './parser';

export type TableRead = {
	name: string;
	isJoin: boolean;
	mayBeColumn: boolean;
};

type ReadKind = (typeof readOrder)[number];

type FoundRead = TableRead & {
	kind: ReadKind;
};

const readOrder = ['from', 'from-dictionary', 'comma', 'join', 'join-dictionary', 'in', 'in-function'] as const;

export const serverDefaultDatabase = 'default';

export function qualifyName(name: string, database: string): string {
	return name.includes('.') ? name : `${database}.${name}`;
}

export function findJoinGetDatabases({ engine, database }: ChTable): [string, ...string[]] {
	return engine === 'View' || database === serverDefaultDatabase ? [database] : [serverDefaultDatabase, database];
}

export function findLookups(names: readonly NameUse[], table: ChTable): [string, ...string[]][] {
	const [first, ...others] = findJoinGetDatabases(table);

	return names.flatMap((use): [string, ...string[]][] => {
		if (use.kind === 'dictionary') {
			const isColumn: boolean = use.node.kind === 'identifier' && use.node.parts.length === 1;

			return isColumn ? [] : [[qualifyName(readName(use.node), table.database)]];
		}

		if (use.kind !== 'join-table') {
			return [];
		}

		const name: string = readName(use.node);

		return [name.includes('.') ? [name] : [`${first}.${name}`, ...others.map((database) => `${database}.${name}`)]];
	});
}

export function findReads(names: readonly NameUse[], database: string, defaultDatabase: string | null): TableRead[] {
	const resolve = (first: Name, second: Name | undefined, isCommonTable: boolean): string | null => {
		if (second) {
			return `${first.text}.${second.text}`;
		}

		return defaultDatabase === null || isCommonTable ? null : `${defaultDatabase}.${first.text}`;
	};

	return names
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
							name: qualifyName(readName(use.node), database),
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
									mayBeColumn: !second || use.mayBeColumn,
								},
							];
				}
				default:
					return [];
			}
		})
		.sort((a, b) => readOrder.indexOf(a.kind) - readOrder.indexOf(b.kind))
		.map(({ name, isJoin, mayBeColumn }) => ({ name, isJoin, mayBeColumn }));
}

function readName(node: StringLiteral | Identifier): string {
	return node.kind === 'string' ? node.value : node.parts.map(({ text }) => text).join('.');
}
