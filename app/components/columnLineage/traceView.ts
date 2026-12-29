/**
 * Turns a trace into what the canvas and the panel show.
 *
 *   ColumnOrigin   how a column gets its value. It decides the mark: ƒ for `derive`, Σ for `aggregate`. DEFAULT counts
 *                  only if nothing else fills the column. A UNION has several expressions
 *   CanvasTrace    the columns to color, by table, and the lines between them. A table without colored columns is only
 *                  influenced by the path. A line to `column: null` ends at the header of the table
 *   TraceStep      a row in the tree of the panel. A column that is used twice is opened only once: `isRepeated` marks
 *                  the other places. `openLevels` are the levels with more columns below this row
 *   ExpressionPart a piece of an expression. A name that needs an explanation is a piece of its own
 *   ExplainedTable what the names in the expressions of one view stand for, each only once
 */
import type {
	ColumnEdge,
	ExplainedPart,
	ExplainedText,
	Explanation,
	InfluenceCondition,
	TableGap,
	TableInfluence,
} from '@/app/schema/columnEdges';
import type { ColumnRef, InfluenceKind, Transform } from '@/app/schema/columnLineage';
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
};

export type CanvasTrace = {
	tables: ReadonlyMap<string, ReadonlyMap<string, ColumnMark>>;
	lines: TraceLine[];
};

export type TraceStep = {
	column: ColumnRef;
	depth: number;
	origin: ColumnOrigin | null;
	isRepeated: boolean;
	hasNext: boolean;
	openLevels: readonly number[];
};

export type InfluenceSummary = {
	source: ColumnRef;
	target: string;
	kinds: InfluenceKind[];
	conditions: InfluenceCondition[];
};

export type ExplainedTable = {
	table: string;
	explanations: Explanation[];
};

export const traceDirections: readonly TraceDirection[] = ['upstream', 'downstream'];

export const transformMarks: Record<Transform, string | null> = { copy: null, derive: 'ƒ', aggregate: 'Σ' };

const strengths: Record<Transform, number> = { copy: 0, derive: 1, aggregate: 2 };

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
	const all: ColumnEdge[] = edges.filter(({ target }) => keyOfColumn(target) === key);
	const written: ColumnEdge[] = all.filter(({ via }) => via !== 'default');
	const [first, ...others]: ColumnEdge[] = written.length > 0 ? written : all;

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

export function listExplanations(trace: ColumnTrace): ExplainedTable[] {
	const byTable: Map<string, Map<string, Explanation>> = new Map();

	const add = (table: string, explanations: readonly Explanation[]): void => {
		const known: Map<string, Explanation> = byTable.get(table) ?? new Map<string, Explanation>();

		explanations.forEach((explanation) => known.set(JSON.stringify(explanation), explanation));

		if (known.size > 0) {
			byTable.set(table, known);
		}
	};

	traceDirections
		.flatMap((direction) => trace[direction].edges)
		.filter(({ transform }) => transform !== 'copy')
		.forEach(({ target: { table }, explanations }) => add(table, explanations));

	traceDirections
		.flatMap((direction) => trace[direction].influences)
		.forEach(({ target, conditions }) => conditions.forEach(({ explanations }) => add(target, explanations)));

	return [...byTable].map(([table, known]) => ({ table, explanations: [...known.values()] }));
}

export function composeCanvasTrace(trace: ColumnTrace, showsInfluences: boolean): CanvasTrace {
	const tables: Map<string, Map<string, ColumnMark>> = new Map();
	const lines: Map<string, TraceLine> = new Map();

	const markTable = (table: string): Map<string, ColumnMark> => {
		const columns: Map<string, ColumnMark> = tables.get(table) ?? new Map<string, ColumnMark>();

		tables.set(table, columns);

		return columns;
	};

	const markColumn = ({ table, column }: ColumnRef, role: ColumnRole, edges: readonly ColumnEdge[]): void => {
		const columns: Map<string, ColumnMark> = markTable(table);

		if (!columns.has(column)) {
			columns.set(column, { role, origin: findOrigin(edges, { table, column }) });
		}
	};

	const addLine = ({ source, target, kind, isDefault }: Omit<TraceLine, 'id'>): void => {
		const id = `column:${JSON.stringify([source.table, source.column, target.table, target.column])}`;
		const known: TraceLine | undefined = lines.get(id);

		if (!known || (known.isDefault && !isDefault)) {
			lines.set(id, { id, source, target, kind, isDefault });
		}
	};

	markColumn(trace.start, 'start', trace.upstream.edges);

	traceDirections.forEach((direction) => {
		const { edges }: ColumnPath = trace[direction];

		edges.forEach((edge) => {
			markColumn(edge[farEnds[direction]], direction, edges);
			addLine({ source: edge.source, target: edge.target, kind: direction, isDefault: edge.via === 'default' });
		});
	});

	if (showsInfluences) {
		traceDirections
			.flatMap((direction) => trace[direction].influences)
			.forEach(({ source, target }) => {
				markColumn(source, 'influence', []);
				markTable(target);
				addLine({ source, target: { table: target, column: null }, kind: 'influence', isDefault: false });
			});
	}

	return { tables, lines: [...lines.values()] };
}

export function listSteps(trace: ColumnTrace, direction: TraceDirection): TraceStep[] {
	const { edges }: ColumnPath = trace[direction];
	const near: EdgeEnd = nearEnds[direction];
	const far: EdgeEnd = farEnds[direction];
	const opened: Set<string> = new Set();
	const steps: TraceStep[] = [];

	const listNext = (column: ColumnRef): ColumnRef[] => {
		const key: string = keyOfColumn(column);

		return [
			...new Map(
				edges.filter((edge) => keyOfColumn(edge[near]) === key).map((edge) => [keyOfColumn(edge[far]), edge[far]]),
			).values(),
		];
	};

	const open = (column: ColumnRef, depth: number, outerLevels: readonly number[]): void => {
		opened.add(keyOfColumn(column));

		listNext(column).forEach((next, index, columns) => {
			const isOpened: boolean = opened.has(keyOfColumn(next));
			const hasColumns: boolean = listNext(next).length > 0;
			const isLast: boolean = index === columns.length - 1;
			const openLevels: readonly number[] = depth === 0 || isLast ? outerLevels : [...outerLevels, depth - 1];

			steps.push({
				column: next,
				depth,
				origin: findOrigin(edges, next),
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

export function summarizeInfluences(influences: readonly TableInfluence[]): InfluenceSummary[] {
	const summaries: Map<string, InfluenceSummary> = new Map();

	influences.forEach(({ source, target, kind, conditions }) => {
		const key: string = JSON.stringify([source.table, source.column, target]);
		const known: InfluenceSummary = summaries.get(key) ?? { source, target, kinds: [], conditions: [] };

		summaries.set(key, {
			...known,
			kinds: [...new Set([...known.kinds, kind])],
			conditions: [
				...new Map(
					[...known.conditions, ...conditions].map((condition) => [
						JSON.stringify([condition.clause, condition.expression]),
						condition,
					]),
				).values(),
			],
		});
	});

	return [...summaries.values()];
}

export function describeInfluence(kinds: readonly InfluenceKind[]): string {
	const verbs: string[] = kinds.map((kind) => influenceVerbs[kind]);

	return verbs.length > 1 ? `${verbs.slice(0, -1).join(', ')} and ${verbs.at(-1)}` : verbs.join('');
}

export function describeGap({ kind, name }: Pick<TableGap, 'kind' | 'name'>): string {
	switch (kind) {
		case 'missing-table':
			return `reads ${name}, which is not loaded`;
		case 'unknown-columns':
			return `reads all columns of ${name}, which are not known`;
		case 'external-source':
			return `reads ${name}, which is outside of the loaded schema`;
		case 'unresolved-name':
			return `uses ${name}, which is not a known column`;
		case 'unmatched-column':
			return `has the column ${name}, which was not found in its query`;
		case 'unsupported':
			return `depends on ${name}, which ch-flow cannot follow`;
		case 'unreadable':
			return `has a part that could not be read: ${name}`;
	}
}
