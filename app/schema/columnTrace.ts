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
 * may also be in a table that is not on the path, but reads from one that is. A target that is not loaded counts only
 * downstream, for the table that writes to it. A gap that knows its `columns` counts only for them: untuple(tuple(id, status))
 * may not hide `amount`.
 *
 * `mayRead` and `mayWrite` of a gap say if an object may use a column without a link, as in merge('shop', '^orders'). Such a
 * gap counts if a column of the path passes: downstream if it may be read, and upstream if it may be written.
 *
 * `isTruncated` is true if there are more columns behind the depth limit.
 */
import {
	resolveColumnLineage,
	type ColumnEdge,
	type ColumnLineage,
	type TableGap,
	type TableInfluence,
} from './columnEdges';
import type { ColumnRef } from './columnLineage';
import type { ColumnTest } from './possibleReads';
import type { SchemaModel, TableEdge } from './SchemaModel';

export type ColumnFlow = {
	lineage: ColumnLineage;
	tableEdges: TableEdge[];
};

export type TraceDirection = 'upstream' | 'downstream';

export type ColumnPath = {
	edges: ColumnEdge[];
	influences: TableInfluence[];
	gaps: TableGap[];
	isTruncated: boolean;
};

export type ColumnTrace = Record<TraceDirection, ColumnPath> & {
	start: ColumnRef;
};

export type EdgeEnd = 'source' | 'target';

type Walk = {
	edges: ColumnEdge[];
	columns: ReadonlyMap<string, ColumnRef>;
	tables: ReadonlySet<string>;
	isTruncated: boolean;
};

const gapsOfOtherSources: ReadonlySet<TableGap['kind']> = new Set([
	'missing-table',
	'missing-local-table',
	'unknown-columns',
	'external-source',
	'other-server',
]);

export const nearEnds: Record<TraceDirection, EdgeEnd> = { upstream: 'target', downstream: 'source' };

export const farEnds: Record<TraceDirection, EdgeEnd> = { upstream: 'source', downstream: 'target' };

export const keyOfColumn = ({ table, column }: ColumnRef): string => JSON.stringify([table, column]);

export function composeColumnFlow(model: SchemaModel, maxSteps: number): ColumnFlow {
	return { lineage: resolveColumnLineage(model, maxSteps), tableEdges: model.getDataFlow() };
}

export function traceColumn({ lineage, tableEdges }: ColumnFlow, start: ColumnRef, maxDepth = Infinity): ColumnTrace {
	const up: Walk = walk(lineage.edges, start, 'upstream', maxDepth);
	const down: Walk = walk(lineage.edges, start, 'downstream', maxDepth);
	const mayUse = (test: ColumnTest | undefined, { columns }: Walk): boolean =>
		test !== undefined && [...columns.values()].some(test);
	const readers: ReadonlySet<string> = new Set(
		tableEdges.filter(({ source }) => down.tables.has(source)).map(({ target }) => target),
	);

	return {
		start,
		upstream: {
			edges: up.edges,
			influences: lineage.influences.filter(({ target }) => up.tables.has(target)),
			gaps: lineage.gaps.filter(
				({ table, kind, name, mayWrite }) =>
					(up.tables.has(table) &&
						kind !== 'missing-target' &&
						(kind !== 'unmatched-column' || up.columns.has(keyOfColumn({ table, column: name })))) ||
					mayUse(mayWrite, up),
			),
			isTruncated: up.isTruncated,
		},
		downstream: {
			edges: down.edges,
			influences: lineage.influences.filter(({ source }) => down.columns.has(keyOfColumn(source))),
			gaps: lineage.gaps.filter(
				({ table, kind, columns, mayRead }) =>
					(kind === 'missing-target'
						? down.tables.has(table)
						: readers.has(table) &&
							!gapsOfOtherSources.has(kind) &&
							(columns?.some((column) => down.columns.has(keyOfColumn(column))) ?? true)) || mayUse(mayRead, down),
			),
			isTruncated: down.isTruncated,
		},
	};
}

function walk(edges: readonly ColumnEdge[], start: ColumnRef, direction: TraceDirection, maxDepth: number): Walk {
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
	const tables: Set<string> = new Set([start.table]);
	const columns: Map<string, ColumnRef> = new Map([[keyOfColumn(start), start]]);
	const depths: Map<string, number> = new Map([[keyOfColumn(start), 0]]);
	let isTruncated = false;

	for (const [key, depth] of depths) {
		const next: ColumnEdge[] = byNear.get(key) ?? [];

		if (depth >= maxDepth) {
			isTruncated ||= next.some((edge) => !depths.has(keyOfColumn(edge[far])));
			continue;
		}

		next.forEach((edge) => {
			const farKey: string = keyOfColumn(edge[far]);

			found.push(edge);
			tables.add(edge[far].table);

			if (!depths.has(farKey)) {
				columns.set(farKey, edge[far]);
				depths.set(farKey, depth + 1);
			}
		});
	}

	return { edges: found, columns, tables, isTruncated };
}
