/**
 * What column lineage must know about the schema: the columns of each table, and the database of a name that is written
 * without one. See references.ts for the rules.
 */
import type { ChTable } from '@/app/db/tables';
import type { Catalog, CatalogColumn, ComputedKind, NameDatabases } from './columnLineage';
import { findJoinGetDatabases, serverDefaultDatabase } from './references';
import type { TableEntry } from './SchemaModel';

const computedKinds: readonly ComputedKind[] = ['MATERIALIZED', 'ALIAS', 'EPHEMERAL'];

export const sourceTextDatabases: NameDatabases = {
	table: serverDefaultDatabase,
	dictionary: serverDefaultDatabase,
	joinTable: [serverDefaultDatabase],
};

export function createCatalog(entries: ReadonlyMap<string, TableEntry>): Catalog {
	const known: Map<string, readonly CatalogColumn[] | null> = new Map();

	return (table) => {
		const found: readonly CatalogColumn[] | null | undefined = known.get(table);

		if (found !== undefined) {
			return found;
		}

		const columns: CatalogColumn[] | null =
			entries.get(table)?.columns.map(({ name, defaultKind }) => ({
				name,
				computedKind: computedKinds.find((kind) => kind === defaultKind) ?? null,
			})) ?? null;

		known.set(table, columns);

		return columns;
	};
}

export function findQueryDatabases(table: ChTable): NameDatabases {
	return { table: null, dictionary: table.database, joinTable: findJoinGetDatabases(table) };
}
