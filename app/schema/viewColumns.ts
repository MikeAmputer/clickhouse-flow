/**
 * Adds columns to views with parameters: CREATE VIEW shop.pv AS SELECT id FROM shop.orders WHERE amount > {min:UInt32}
 *
 * The server does not list the columns of such a view, because their types may depend on the parameters. We take their
 * names from the query, and leave the types empty. All other views are saved with a list of columns, and are left alone.
 * Such a view may read another one, so that one gets its columns first.
 *
 * A column without an alias has the name that the server would give it only if it is a name or a function. We do not know
 * the name of `id + 1`, which is plus(id, 1), so the text of the expression is used.
 */
import type { ChColumn } from '@/app/db/columns';
import { createCatalog, findQueryDatabases } from './catalog';
import { resolveQueryColumns, type OutputColumn } from './columnLineage';
import { textOf, type CreateStatement } from './parser';
import { findReads } from './references';
import type { TableEntry } from './SchemaModel';

const maxSteps = 10_000;

export function addViewColumns(entries: ReadonlyMap<string, TableEntry>): void {
	const visited: Set<TableEntry> = new Set();

	const visit = (entry: TableEntry): void => {
		const { table, definition, columns, kind }: TableEntry = entry;

		const { query, columns: columnList }: Partial<CreateStatement> = definition.statement ?? {};

		if (kind !== 'view' || columns.length > 0 || columnList || !query || visited.has(entry)) {
			return;
		}

		visited.add(entry);
		findReads(definition.names, table.database, null).forEach(({ name }) => {
			const read: TableEntry | undefined = entries.get(name);

			if (read) {
				visit(read);
			}
		});

		columns.push(
			...resolveQueryColumns(
				table.createCommand,
				query,
				createCatalog(entries),
				findQueryDatabases(table),
				maxSteps,
			).columns.map((column, index): ChColumn => ({
				database: table.database,
				table: table.name,
				name: readColumnName(table.createCommand, column),
				type: '',
				position: index + 1,
				defaultKind: '',
				defaultExpression: '',
			})),
		);
	};

	entries.forEach(visit);
}

function readColumnName(sql: string, { name, isNameExact, expressions: [first] }: OutputColumn): string {
	return isNameExact || !first || first.expression.kind === 'identifier' ? name : textOf(sql, first.expression);
}
