/**
 * Finds the table whose inserts run a materialized view. Follows src/Storages/SelectQueryDescription.cpp: it is the first
 * table of the first SELECT, also in a subquery or in a query from WITH.
 *
 *   SELECT * FROM shop.orders JOIN shop.customers USING (id)          shop.orders
 *   WITH paid AS (SELECT * FROM shop.orders) SELECT * FROM paid       shop.orders
 *   SELECT id FROM shop.orders UNION ALL SELECT id FROM shop.refunds  shop.orders
 *
 * The view gets only the inserted rows of this table, wherever it reads it: also in a self join or a subquery. All other
 * tables are read whole. A refreshable materialized view has no such table.
 */
import type { CommonTable, Query, Select, TableElement, TableName } from './parser';

type CommonTables = ReadonlyMap<string, CommonTable>;

export function findTriggerTable(query: Query, database: string): string | null {
	const table: TableName | null = findFirstTable(query, new Map());

	return table && `${table.database?.text ?? database}.${table.table.text}`;
}

function findFirstTable(query: Query | Select, visible: CommonTables): TableName | null {
	if (query.kind === 'query') {
		const [first] = query.selects;

		return first ? findFirstTable(first, visible) : null;
	}

	const own: [string, CommonTable][] = query.with.flatMap((element): [string, CommonTable][] =>
		element.kind === 'common-table' ? [[element.name.text, element]] : [],
	);

	return findFirstSource(query.tables, new Map([...visible, ...own]));
}

function findFirstSource([first]: readonly TableElement[], visible: CommonTables): TableName | null {
	if (first?.kind !== 'source') {
		return null;
	}

	const { source } = first;

	switch (source.kind) {
		case 'table': {
			const known: CommonTable | undefined = source.database ? undefined : visible.get(source.table.text);

			return known
				? findFirstTable(known.query, new Map([...visible].filter(([name]) => name !== known.name.text)))
				: source;
		}
		case 'subquery':
			return findFirstTable(source.query, visible);
		case 'tables':
			return findFirstSource(source.tables, visible);
		default:
			return null;
	}
}
