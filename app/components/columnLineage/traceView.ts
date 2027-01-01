/**
 * Turns a trace into what the canvas and the panel show.
 *
 *   ColumnOrigin   how a column gets its value. It decides the mark: ƒ for `derive`, Σ for `aggregate`. DEFAULT counts
 *                  only if nothing else fills the column. A UNION has several expressions
 *   CanvasTrace    the columns to color, by table, and the lines between them. A table without colored columns is only
 *                  influenced by the path. A line to `column: null` ends at the header of the table. A line with
 *                  `onlyChooses` is dashed: its column decides which value the other one gets, as in if(paid, price, 0)
 *   TraceStep      a row in the tree of the panel. A column that is used twice is opened only once: `isRepeated` marks
 *                  the other places. `openLevels` are the levels with more columns below this row. `through` is the
 *                  object that the definition names, if ClickHouse reads the table behind it. `pair` is the other table,
 *                  if this one is a Distributed table and that one is its local table, or the other way round.
 *                  Columns that only choose the value come last
 *   ExpressionPart a piece of an expression. A name that needs an explanation is a piece of its own
 *
 * A Distributed table and its local table are shown as one step, a link without an arrow. `linkDistributed` replaces an
 * edge from the local table to a reader:
 *
 *   visits_local > report    becomes    visits_local - visits > report
 *
 * An influence of the local table starts at the Distributed table in the same way.
 */
import type {
	ColumnEdge,
	ExplainedPart,
	ExplainedText,
	Explanation,
	InfluenceCondition,
	TableInfluence,
} from '@/app/schema/columnEdges';
import type { ColumnRef, InfluenceKind, Transform } from '@/app/schema/columnLineage';
import { summarizeInfluences, type InfluenceSummary } from '@/app/schema/columnSummary';
import {
	farEnds,
	keyOfColumn,
	nearEnds,
	type ColumnPath,
	type ColumnTrace,
	type EdgeEnd,
	type TraceDirection,
} from '@/app/schema/columnTrace';

export type ColumnOrigin = {
	transform: Transform;
	expressions: ExplainedText[];
	isDefault: boolean;
};

export type ExpressionPart = {
	text: string;
	explanations: Explanation[];
};

type LinkedPath = Pick<ColumnPath, 'edges' | 'influences'>;

type EdgesByColumn = ReadonlyMap<string, readonly ColumnEdge[]>;

export type ColumnRole = 'start' | TraceDirection | 'influence';

export type ColumnMark = {
	role: ColumnRole;
	origin: ColumnOrigin | null;
};

export type LineEnd = {
	table: string;
	column: string | null;
};

export type TraceLine = {
	id: string;
	source: ColumnRef;
	target: LineEnd;
	kind: TraceDirection | 'influence';
	isDefault: boolean;
	isLink: boolean;
	onlyChooses: boolean;
};

export type CanvasTrace = {
	tables: ReadonlyMap<string, ReadonlyMap<string, ColumnMark>>;
	lines: TraceLine[];
};

export type DistributedPair = {
	table: string;
	isLocal: boolean;
};

export type TraceStep = {
	column: ColumnRef;
	depth: number;
	origin: ColumnOrigin | null;
	through: string | null;
	pair: DistributedPair | null;
	onlyChooses: boolean;
	isRepeated: boolean;
	hasNext: boolean;
	openLevels: readonly number[];
};

export const traceDirections: readonly TraceDirection[] = ['upstream', 'downstream'];

export const transformMarks: Record<Transform, string | null> = { copy: null, derive: 'ƒ', aggregate: 'Σ' };

const strengths: Record<Transform, number> = { copy: 0, derive: 1, aggregate: 2 };

const throughTexts: Record<TraceDirection, string> = {
	upstream: 'Read through',
	downstream: 'Reads it through',
};

const chooserTexts: Record<TraceDirection, string> = {
	upstream: 'Chooses the value',
	downstream: 'It chooses the value',
};

const influenceVerbs: Record<InfluenceKind, string> = {
	filter: 'filters',
	join: 'joins',
	multiply: 'multiplies',
	group: 'groups',
	sort: 'sorts',
};

export function describeOrigin({ expressions, isDefault }: ColumnOrigin): ExpressionPart[][] {
	return expressions.map((expression, index) =>
		splitNames(isDefault ? 'DEFAULT ' : index > 0 ? 'UNION ' : '', expression),
	);
}

export function splitCondition(condition: InfluenceCondition): ExpressionPart[] {
	const { clause, expression, nameUses }: InfluenceCondition = condition;

	return expression === null
		? [{ text: clause ?? '', explanations: [] }]
		: splitNames(clause === null ? '' : `${clause} `, { text: expression, nameUses });
}

function splitNames(prefix: string, { text: expression, nameUses }: ExplainedText): ExpressionPart[] {
	const text = `${prefix}${expression}`;
	const offset: number = prefix.length;
	const bounds: ExplainedPart[] = nameUses.map(({ start, end, explanations }) => ({
		start: start + offset,
		end: end + offset,
		explanations,
	}));

	return [
		...bounds.flatMap(({ start, end, explanations }, index): ExpressionPart[] => [
			{ text: text.slice(bounds[index - 1]?.end ?? 0, start), explanations: [] },
			{ text: text.slice(start, end), explanations },
		]),
		{ text: text.slice(bounds.at(-1)?.end ?? 0), explanations: [] },
	].filter((part) => part.text !== '');
}

export function findOrigin(edges: readonly ColumnEdge[], column: ColumnRef): ColumnOrigin | null {
	const key: string = keyOfColumn(column);

	return chooseOrigin(edges.filter(({ target }) => keyOfColumn(target) === key));
}

function chooseOrigin(all: readonly ColumnEdge[] = []): ColumnOrigin | null {
	const written: ColumnEdge[] = all.filter(({ via }) => via !== 'default');
	const [first, ...others]: readonly ColumnEdge[] = written.length > 0 ? written : all;

	if (!first) {
		return null;
	}

	const { transform, expressions, via }: ColumnEdge = others.reduce(
		(best, edge) => (strengths[edge.transform] > strengths[best.transform] ? edge : best),
		first,
	);

	return {
		transform,
		expressions: transform === 'copy' ? [] : expressions,
		isDefault: via === 'default',
	};
}

function groupByColumn(edges: readonly ColumnEdge[], end: EdgeEnd): EdgesByColumn {
	return Map.groupBy(edges, (edge) => keyOfColumn(edge[end]));
}

const keyOfEdge = ({ source, target }: Pick<ColumnEdge, 'source' | 'target'>): string =>
	JSON.stringify([keyOfColumn(source), keyOfColumn(target)]);

export function linkDistributed({ edges, influences }: LinkedPath, direction: TraceDirection): LinkedPath {
	const known: ReadonlySet<string> = new Set(edges.map(keyOfEdge));
	const links: Map<string, ColumnEdge> = new Map();
	const readers: ColumnEdge[] = [];

	const addLink = (source: ColumnRef, linked: ColumnRef): void => {
		links.set(keyOfColumn(source), {
			source,
			target: linked,
			transform: 'copy',
			via: 'distributed',
			expressions: [],
			explanations: [],
			localTable: source.table,
		});
	};
	const isKnown = (source: ColumnRef, linked: ColumnRef): boolean =>
		known.has(keyOfEdge({ source: linked, target: source }));

	edges.forEach(({ distributed, ...edge }) => {
		if (!distributed) {
			return;
		}

		const { source, through }: ColumnEdge = edge;
		const linked: ColumnRef = { table: distributed, column: source.column };
		const reader: ColumnEdge = {
			...edge,
			source: linked,
			through: through === distributed ? undefined : through,
		};

		if (direction === 'upstream' || !isKnown(source, linked)) {
			addLink(source, linked);
		}

		if (!known.has(keyOfEdge(reader))) {
			readers.push(reader);
		}
	});

	const linkedInfluences: TableInfluence[] = influences.map(({ distributed, ...influence }) => {
		if (!distributed) {
			return influence;
		}

		const { source }: TableInfluence = influence;
		const linked: ColumnRef = { table: distributed, column: source.column };

		if (direction === 'downstream' && !isKnown(source, linked)) {
			addLink(source, linked);
		}

		return { ...influence, source: linked };
	});

	const replaced: ReadonlySet<string> = new Set(
		[...links.values()].map(({ source, target }) => keyOfEdge({ source: target, target: source })),
	);

	return {
		edges: [
			...edges.filter((edge) => !edge.distributed && !replaced.has(keyOfEdge(edge))),
			...links.values(),
			...readers,
		],
		influences: linkedInfluences,
	};
}

export function composeCanvasTrace(trace: ColumnTrace, showsInfluences: boolean): CanvasTrace {
	const tables: Map<string, Map<string, ColumnMark>> = new Map();
	const lines: Map<string, TraceLine> = new Map();
	const paths: [TraceDirection, LinkedPath][] = traceDirections.map((direction) => [
		direction,
		linkDistributed(trace[direction], direction),
	]);

	const markTable = (table: string): Map<string, ColumnMark> => {
		const columns: Map<string, ColumnMark> = tables.get(table) ?? new Map<string, ColumnMark>();

		tables.set(table, columns);

		return columns;
	};

	const markColumn = ({ table, column }: ColumnRef, role: ColumnRole, origin: ColumnOrigin | null): void => {
		const columns: Map<string, ColumnMark> = markTable(table);

		if (!columns.has(column)) {
			columns.set(column, { role, origin });
		}
	};

	const addLine = (line: Omit<TraceLine, 'id'>): void => {
		const { source, target, isDefault, isLink, onlyChooses }: typeof line = line;
		const ends: LineEnd[] = isLink && target.table < source.table ? [target, source] : [source, target];
		const id = `column:${JSON.stringify(ends.flatMap(({ table, column }) => [table, column]))}`;
		const known: TraceLine | undefined = lines.get(id);

		if (!known || (known.isDefault && !isDefault) || (known.onlyChooses && !onlyChooses && !isDefault)) {
			lines.set(id, { id, ...line });
		}
	};

	markColumn(trace.start, 'start', findOrigin(trace.upstream.edges, trace.start));

	paths.forEach(([direction, { edges }]) => {
		const incoming: EdgesByColumn = groupByColumn(edges, 'target');

		edges.forEach((edge) => {
			const { source, target, via, onlyChooses = false }: ColumnEdge = edge;
			const marked: ColumnRef = edge[farEnds[direction]];

			markColumn(marked, direction, chooseOrigin(incoming.get(keyOfColumn(marked))));
			addLine({
				source,
				target,
				kind: direction,
				isDefault: via === 'default',
				isLink: via === 'distributed',
				onlyChooses,
			});
		});
	});

	if (showsInfluences) {
		paths
			.flatMap(([, { influences }]) => influences)
			.forEach(({ source, target }) => {
				markColumn(source, 'influence', null);
				markTable(target);
				addLine({
					source,
					target: { table: target, column: null },
					kind: 'influence',
					isDefault: false,
					isLink: false,
					onlyChooses: false,
				});
			});
	}

	return { tables, lines: [...lines.values()] };
}

export function listInfluences(trace: ColumnTrace, direction: TraceDirection): InfluenceSummary[] {
	return summarizeInfluences(linkDistributed(trace[direction], direction).influences);
}

export function listSteps(trace: ColumnTrace, direction: TraceDirection): TraceStep[] {
	const { edges }: LinkedPath = linkDistributed(trace[direction], direction);
	const incoming: EdgesByColumn = groupByColumn(edges, 'target');
	const nextEdges: EdgesByColumn = groupByColumn(edges, nearEnds[direction]);
	const far: EdgeEnd = farEnds[direction];
	const opened: Set<string> = new Set();
	const steps: TraceStep[] = [];

	const listNext = (key: string): ColumnEdge[] => {
		const next: Map<string, ColumnEdge> = new Map();

		nextEdges
			.get(key)
			?.toSorted((left, right) => Number(left.onlyChooses ?? false) - Number(right.onlyChooses ?? false))
			.forEach((edge) => {
				const farKey: string = keyOfColumn(edge[far]);

				next.set(farKey, next.get(farKey) ?? edge);
			});

		return [...next.values()];
	};

	const open = (column: ColumnRef, depth: number, outerLevels: readonly number[]): void => {
		const key: string = keyOfColumn(column);

		opened.add(key);

		listNext(key).forEach((edge, index, columns) => {
			const next: ColumnRef = edge[far];
			const nextKey: string = keyOfColumn(next);
			const isOpened: boolean = opened.has(nextKey);
			const hasColumns: boolean = nextEdges.has(nextKey);
			const isLast: boolean = index === columns.length - 1;
			const { through, localTable, onlyChooses = false }: ColumnEdge = edge;
			const openLevels: readonly number[] = depth === 0 || isLast ? outerLevels : [...outerLevels, depth - 1];

			steps.push({
				column: next,
				depth,
				origin: chooseOrigin(incoming.get(nextKey)),
				through: through ?? null,
				pair: localTable ? { table: column.table, isLocal: localTable === column.table } : null,
				onlyChooses,
				isRepeated: isOpened && hasColumns,
				hasNext: !isOpened && hasColumns,
				openLevels,
			});

			if (!isOpened) {
				open(next, depth + 1, openLevels);
			}
		});
	};

	open(trace.start, 0, []);

	return steps;
}

export function countColumns(steps: readonly TraceStep[], start: ColumnRef): number {
	const keys: Set<string> = new Set(steps.map(({ column }) => keyOfColumn(column)));

	keys.delete(keyOfColumn(start));

	return keys.size;
}

export function describeStep(
	{ through, pair, onlyChooses }: Pick<TraceStep, 'through' | 'pair' | 'onlyChooses'>,
	direction: TraceDirection,
	nameOf: (table: string) => string,
): string[] {
	if (pair) {
		return [`${pair.isLocal ? 'Distributed over' : 'Local table of'} ${nameOf(pair.table)}`];
	}

	return [
		...(onlyChooses ? [chooserTexts[direction]] : []),
		...(through ? [`${throughTexts[direction]} ${nameOf(through)}`] : []),
	];
}

export function describeInfluence(kinds: readonly InfluenceKind[]): string {
	const verbs: string[] = kinds.map((kind) => influenceVerbs[kind]);

	return `${[verbs.slice(0, -1).join(', '), ...verbs.slice(-1)].filter(Boolean).join(' and ')} rows in`;
}
