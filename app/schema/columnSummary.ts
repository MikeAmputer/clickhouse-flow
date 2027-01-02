/**
 * Prepares a trace for people and agents. The panel of the canvas and MCP use it.
 *
 *   InfluenceSummary   one column and one table that it influences, with all kinds and conditions. It has `through` only if
 *                      the table never reads the column directly
 *   GapSummary         a table and why its lineage may be incomplete, each only once. Downstream, a function that may read a
 *                      loaded table counts only because it may read a column of the path, so the reason says this
 *   UncertainSummary   all gaps of a trace in two groups: `possibleUses` of the column, and what could not be followed in any
 *                      direction
 *   ExplainedTable     what the names in the expressions of one view stand for, each only once
 */
import type { Explanation, InfluenceCondition, TableGap, TableInfluence } from './columnEdges';
import type { ColumnRef, InfluenceKind } from './columnLineage';
import type { ColumnPath, ColumnTrace, TraceDirection } from './columnTrace';

export type InfluenceSummary = {
	source: ColumnRef;
	target: string;
	kinds: InfluenceKind[];
	conditions: InfluenceCondition[];
	through?: string;
};

export type GapSummary = {
	table: string;
	reason: string;
};

export type UncertainSummary = {
	possibleUses: GapSummary[];
	notFollowed: GapSummary[];
};

export type ExplainedTable = {
	table: string;
	explanations: Explanation[];
};

export function summarizeInfluences(influences: readonly TableInfluence[]): InfluenceSummary[] {
	const summaries: Map<string, InfluenceSummary> = new Map();

	influences.forEach(({ source, target, kind, conditions, through }) => {
		const key: string = JSON.stringify([source.table, source.column, target]);
		const known: InfluenceSummary = summaries.get(key) ?? { source, target, kinds: [], conditions: [], through };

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
			through: known.through === through ? through : undefined,
		});
	});

	return [...summaries.values()];
}

export function listExplanations(paths: readonly Pick<ColumnPath, 'edges' | 'influences'>[]): ExplainedTable[] {
	const byTable: Map<string, Map<string, Explanation>> = new Map();

	const add = (table: string, explanations: readonly Explanation[]): void => {
		const known: Map<string, Explanation> = byTable.get(table) ?? new Map<string, Explanation>();

		explanations.forEach((explanation) => known.set(JSON.stringify(explanation), explanation));

		if (known.size > 0) {
			byTable.set(table, known);
		}
	};

	paths
		.flatMap(({ edges }) => edges)
		.filter(({ transform }) => transform !== 'copy')
		.forEach(({ target: { table }, explanations }) => add(table, explanations));

	paths
		.flatMap((path) => path.influences)
		.forEach(({ target, conditions }) => conditions.forEach(({ explanations }) => add(target, explanations)));

	return [...byTable].map(([table, known]) => ({ table, explanations: [...known.values()] }));
}

export function summarizeGaps(gaps: readonly TableGap[], direction: TraceDirection): GapSummary[] {
	return listUniqueSummaries(gaps.map((gap) => ({ table: gap.table, reason: describeGap(gap, direction) })));
}

export function summarizeUncertain({ upstream, downstream, possibleUses }: ColumnTrace): UncertainSummary {
	return {
		possibleUses: summarizeGaps(possibleUses, 'downstream'),
		notFollowed: listUniqueSummaries([
			...summarizeGaps(upstream.gaps, 'upstream'),
			...summarizeGaps(
				downstream.gaps.filter((gap) => !possibleUses.includes(gap)),
				'downstream',
			),
		]),
	};
}

function listUniqueSummaries(summaries: readonly GapSummary[]): GapSummary[] {
	return [...new Map(summaries.map((summary) => [JSON.stringify(summary), summary])).values()];
}

function describeGap({ kind, name, from = [], columns, mayRead }: TableGap, direction: TraceDirection): string {
	const places: string = new Intl.ListFormat('en', { type: 'disjunction' }).format(from);

	if (mayRead && (kind === 'external-source' || kind === 'unknown-columns')) {
		return direction === 'downstream' ? `may read it through ${name}` : `reads ${name}, which may read loaded tables`;
	}

	switch (kind) {
		case 'missing-table':
			return `reads ${name}, which is not loaded`;
		case 'missing-target':
			return `writes to ${name}, which is not loaded`;
		case 'missing-local-table':
			return `reads ${name}, which is not loaded and may be on another server`;
		case 'unknown-columns':
			return `reads all columns of ${name}, which are not known`;
		case 'external-source':
			return `reads ${name}, which is outside of the loaded schema`;
		case 'other-server':
			return `reads ${name ? `${name} on another server` : 'another server'}, which is outside of the loaded schema`;
		case 'unresolved-name':
			return places ? `uses ${name}, which may come from ${places}` : `uses ${name}, which is not a known column`;
		case 'ambiguous-name':
			return `may use ${name} in a subquery, if ${places} has no such column`;
		case 'computed-name':
			return direction === 'downstream'
				? `may read it through a computed name: ${name}`
				: `reads a dictionary or a table through a computed name: ${name}`;
		case 'unmatched-column':
			return `has the column ${name}, which was not found in its query`;
		case 'unsupported':
			return direction === 'downstream' && columns
				? `may read it through ${name}`
				: `depends on ${name}, which ch-flow cannot follow`;
		case 'unreadable':
			return `has a part that could not be read: ${name}`;
		case 'too-complex':
			return `needs more than ${name} steps to follow, so ch-flow stopped`;
	}
}
