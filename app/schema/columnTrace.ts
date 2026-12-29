/**
 * Follows one column through the whole schema, in both directions:
 *
 *   upstream     the columns that it is made from
 *   downstream   the columns that are made from it
 *
 * Influences do not continue a path. In SELECT id, amount FROM orders WHERE status = 'paid', `status` is an influence:
 *
 *   for `amount` of the view    upstream, because it chooses the rows of a table on the path
 *   for `status` of `orders`    downstream, because the view uses it
 *
 * Gaps of a path say why it may be incomplete. Downstream, a gap counts only if it may hide a use of the column. This
 * may also be in a table that is not on the path, but reads from one that is.
 */
import type { ColumnEdge, ColumnLineage, TableGap, TableInfluence } from './columnEdges';
import type { ColumnRef } from './columnLineage';
import type { TableEdge } from './SchemaModel';

export type ColumnFlow = {
	lineage: ColumnLineage;
	tableEdges: TableEdge[];
};

export type TraceDirection = 'upstream' | 'downstream';

export type ColumnPath = {
	edges: ColumnEdge[];
	influences: TableInfluence[];
	gaps: TableGap[];
};

export type ColumnTrace = Record<TraceDirection, ColumnPath> & {
	start: ColumnRef;
};

export type EdgeEnd = 'source' | 'target';

type Walk = {
	edges: ColumnEdge[];
	columns: ReadonlySet<string>;
	tables: ReadonlySet<string>;
};

const gapsOfOtherSources: ReadonlySet<TableGap['kind']> = new Set([
	'missing-table',
	'unknown-columns',
	'external-source',
]);

export const nearEnds: Record<TraceDirection, EdgeEnd> = { upstream: 'target', downstream: 'source' };

export const farEnds: Record<TraceDirection, EdgeEnd> = { upstream: 'source', downstream: 'target' };

export const keyOfColumn = ({ table, column }: ColumnRef): string => JSON.stringify([table, column]);

export function traceColumn({ lineage, tableEdges }: ColumnFlow, start: ColumnRef): ColumnTrace {
	const up: Walk = walk(lineage.edges, start, 'upstream');
	const down: Walk = walk(lineage.edges, start, 'downstream');
	const readers: ReadonlySet<string> = new Set(
		tableEdges.filter(({ source }) => down.tables.has(source)).map(({ target }) => target),
	);

	return {
		start,
		upstream: {
			edges: up.edges,
			influences: lineage.influences.filter(({ target }) => up.tables.has(target)),
			gaps: lineage.gaps.filter(
				({ table, kind, name }) =>
					up.tables.has(table) && (kind !== 'unmatched-column' || up.columns.has(keyOfColumn({ table, column: name }))),
			),
		},
		downstream: {
			edges: down.edges,
			influences: lineage.influences.filter(({ source }) => down.columns.has(keyOfColumn(source))),
			gaps: lineage.gaps.filter(({ table, kind }) => readers.has(table) && !gapsOfOtherSources.has(kind)),
		},
	};
}

function walk(edges: readonly ColumnEdge[], start: ColumnRef, direction: TraceDirection): Walk {
	const near: EdgeEnd = nearEnds[direction];
	const far: EdgeEnd = farEnds[direction];
	const byNear: Map<string, ColumnEdge[]> = new Map();

	edges.forEach((edge) => {
		const key: string = keyOfColumn(edge[near]);
		const known: ColumnEdge[] | undefined = byNear.get(key);

		if (known) {
			known.push(edge);
		} else {
			byNear.set(key, [edge]);
		}
	});

	const found: ColumnEdge[] = [];
	const columns: Set<string> = new Set([keyOfColumn(start)]);
	const tables: Set<string> = new Set([start.table]);
	const queue: string[] = [keyOfColumn(start)];

	for (const key of queue) {
		(byNear.get(key) ?? []).forEach((edge) => {
			const next: string = keyOfColumn(edge[far]);

			found.push(edge);
			tables.add(edge[far].table);

			if (!columns.has(next)) {
				columns.add(next);
				queue.push(next);
			}
		});
	}

	return { edges: found, columns, tables };
}
