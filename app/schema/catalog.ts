/**
 * What column lineage must know about the schema: the columns of each table, and the database of a name that is written
 * without one. See references.ts for the rules.
 */
import type { ChTable } from '@/app/db/tables';
import { readComputedKind, type Catalog, type CatalogColumn, type NameDatabases } from './columnLineage';
import { readLookupRole } from './definition';
import { findJoinGetDatabases, serverDefaultDatabase } from './references';
import type { TableEntry } from './SchemaModel';

export const loadingDatabases: NameDatabases = {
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
				computedKind: readComputedKind(defaultKind),
				lookupRole: readLookupRole(entries.get(table)?.definition.lookup ?? null, name),
			})) ?? null;

		known.set(table, columns);

		return columns;
	};
}

export function findQueryDatabases(table: ChTable): NameDatabases {
	return { table: null, dictionary: table.database, joinTable: findJoinGetDatabases(table) };
}
