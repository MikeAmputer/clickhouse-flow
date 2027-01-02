/**
 * Shapes the lineage of one column for MCP.
 *
 *   ColumnSide   one direction of a trace, for `get_lineage` with a column. A page has the next columns of the path, the
 *                edges that lead to them and the influences that belong to them. What may be missing is on every page
 *   ColumnUse    how an object uses a column directly, for `find_usages`:
 *
 *     madeFromIt    its columns that take their value from the column
 *     feedsIt       its columns that are written into the column, or that a Distributed table reads from its local table
 *     affectsRows   what the column does to its rows, such as `filter`
 *
 * `findPossibleUses` returns the objects that may use a column directly in a way that could not be followed, and why. These
 * are the gaps of its trace without any steps, so `get_lineage` and `find_usages` agree about them
 */
import type {
	ColumnEdge,
	ColumnEdgeVia,
	ColumnLineage,
	InfluenceCondition,
	TableGap,
	TableInfluence,
} from '@/app/schema/columnEdges';
import type { ColumnRef, InfluenceKind, Transform } from '@/app/schema/columnLineage';
import { listExplanations, summarizeGaps, summarizeInfluences, type GapSummary } from '@/app/schema/columnSummary';
import {
	farEnds,
	keyOfColumn,
	traceColumn,
	type ColumnFlow,
	type ColumnPath,
	type ColumnTrace,
	type EdgeEnd,
	type TraceDirection,
} from '@/app/schema/columnTrace';
import type { TableRead } from './lineage';

export type Page = {
	limit: number;
	offset: number;
};

export type DescribedColumnEdge = {
	from: string;
	to: string;
	transform: Transform;
	via: ColumnEdgeVia;
	through?: string;
	onlyChooses?: true;
	expressions?: string[];
};

export type DescribedInfluence = {
	column: string;
	table: string;
	kinds: InfluenceKind[];
	conditions: string[];
	through?: string;
};

export type NamedText = {
	usedIn: string;
	name: string;
	standsFor: string;
};

export type ColumnSide = {
	totalColumns: number;
	nextOffset?: number;
	edges: DescribedColumnEdge[];
	truncated: boolean;
	rowsAffectedBy?: DescribedInfluence[];
	affectsRowsOf?: DescribedInfluence[];
	mayBeIncomplete?: GapSummary[];
	namesInExpressions?: NamedText[];
};

export type ColumnSidePage = {
	side: ColumnSide;
	tables: string[];
	reads: TableRead[];
};

export type ColumnUse = {
	madeFromIt?: string[];
	feedsIt?: string[];
	affectsRows?: InfluenceKind[];
};

const composeName = ({ table, column }: ColumnRef): string => `${table}.${column}`;

export function describeColumnPath(
	path: ColumnPath,
	start: ColumnRef,
	direction: TraceDirection,
	{ limit, offset }: Page,
): ColumnSidePage {
	const far: EdgeEnd = farEnds[direction];
	const startKey: string = keyOfColumn(start);
	const reached: ReadonlyMap<string, ColumnRef> = new Map(
		path.edges.map((edge): [string, ColumnRef] => [keyOfColumn(edge[far]), edge[far]]),
	);
	const columns: ColumnRef[] = [...reached].filter(([key]) => key !== startKey).map(([, column]) => column);
	const page: ColumnRef[] = columns.slice(offset, offset + limit);
	const onPage: ColumnRef[] = offset === 0 ? [start, ...page] : page;
	const keysOnPage: ReadonlySet<string> = new Set(onPage.map(keyOfColumn));
	const tablesBefore: ReadonlySet<string> = new Set(
		offset === 0 ? [] : [start, ...columns.slice(0, offset)].map(({ table }) => table),
	);
	const newTables: ReadonlySet<string> = new Set(
		onPage.map(({ table }) => table).filter((table) => !tablesBefore.has(table)),
	);
	const edges: ColumnEdge[] = path.edges.filter((edge) => keysOnPage.has(keyOfColumn(edge[far])));
	const influences: TableInfluence[] = path.influences.filter(({ source, target }) =>
		direction === 'upstream' ? newTables.has(target) : keysOnPage.has(keyOfColumn(source)),
	);
	const described: DescribedInfluence[] = describeInfluences(influences);
	const incomplete: GapSummary[] = summarizeGaps(path.gaps, direction);
	const names: NamedText[] = listNames({ edges, influences });
	const next: number = offset + page.length;

	return {
		side: {
			totalColumns: columns.length,
			...(next < columns.length && { nextOffset: next }),
			edges: edges.map(describeEdge),
			truncated: path.isTruncated,
			...(described.length > 0 && { [direction === 'upstream' ? 'rowsAffectedBy' : 'affectsRowsOf']: described }),
			...(incomplete.length > 0 && { mayBeIncomplete: incomplete }),
			...(names.length > 0 && { namesInExpressions: names }),
		},
		tables: [...new Set(page.map(({ table }) => table))],
		reads: [
			...edges.map(({ source, target, through }) => ({ reader: target.table, table: source.table, through })),
			...summarizeInfluences(influences).map(({ source, target, through }) => ({
				reader: target,
				table: source.table,
				through,
			})),
		],
	};
}

function describeEdge(edge: ColumnEdge): DescribedColumnEdge {
	const { source, target, transform, via, expressions, through, onlyChooses }: ColumnEdge = edge;

	return {
		from: composeName(source),
		to: composeName(target),
		transform,
		via,
		...(onlyChooses && { onlyChooses }),
		...(through && { through }),
		...(transform !== 'copy' && expressions.length > 0 && { expressions: expressions.map(({ text }) => text) }),
	};
}

function describeInfluences(influences: readonly TableInfluence[]): DescribedInfluence[] {
	return summarizeInfluences(influences).map(({ source, target, kinds, conditions, through }) => ({
		column: composeName(source),
		table: target,
		kinds,
		conditions: conditions.map(describeCondition),
		...(through && { through }),
	}));
}

function describeCondition({ clause, expression }: InfluenceCondition): string {
	return [clause, expression].filter((part) => part !== null).join(' ');
}

function listNames(path: Pick<ColumnPath, 'edges' | 'influences'>): NamedText[] {
	return listExplanations([path]).flatMap(({ table, explanations }) =>
		explanations.map(({ name, text }): NamedText => ({ usedIn: table, name, standsFor: text })),
	);
}

export function findPossibleUses(flow: ColumnFlow, columns: readonly ColumnRef[]): Map<string, string[]> {
	const traces: ColumnTrace[] = columns.map((column) => traceColumn(flow, column, 0));
	const gaps: Record<TraceDirection, TableGap[]> = {
		upstream: traces.flatMap(({ start, upstream }) => upstream.gaps.filter(({ table }) => table !== start.table)),
		downstream: traces.flatMap(({ downstream }) => downstream.gaps),
	};
	const explained: ReadonlySet<string> = new Set(
		[...gaps.upstream, ...gaps.downstream].filter(({ kind }) => kind !== 'unmatched-column').map(({ table }) => table),
	);
	const isNeeded = ({ table, kind }: TableGap): boolean => kind !== 'unmatched-column' || !explained.has(table);
	const reasons: Map<string, Set<string>> = new Map();

	(['downstream', 'upstream'] as const)
		.flatMap((direction) => summarizeGaps(gaps[direction].filter(isNeeded), direction))
		.forEach(({ table, reason }) => reasons.set(table, (reasons.get(table) ?? new Set<string>()).add(reason)));

	return new Map([...reasons].map(([table, all]) => [table, [...all]]));
}

export function findColumnUses(lineage: ColumnLineage, columns: readonly ColumnRef[]): Map<string, ColumnUse> {
	const wanted: ReadonlySet<string> = new Set(columns.map(keyOfColumn));
	const uses: Map<string, ColumnUse> = new Map();

	const add = <Key extends keyof ColumnUse>(table: string, key: Key, value: string): void => {
		const use: ColumnUse = uses.get(table) ?? {};

		uses.set(table, { ...use, [key]: [...new Set([...(use[key] ?? []), value])] });
	};

	const isWanted = ({ source, through }: Pick<ColumnEdge, 'source' | 'through'>): boolean =>
		wanted.has(keyOfColumn(source)) ||
		(through !== undefined && wanted.has(keyOfColumn({ table: through, column: source.column })));

	lineage.edges.forEach((edge) => {
		const { source, target, via }: ColumnEdge = edge;

		if (isWanted(edge)) {
			add(target.table, 'madeFromIt', target.column);
		} else if ((via === 'write' || via === 'distributed') && wanted.has(keyOfColumn(target))) {
			add(source.table, 'feedsIt', source.column);
		}
	});

	lineage.influences.filter(isWanted).forEach(({ target, kind }) => add(target, 'affectsRows', kind));

	return uses;
}
