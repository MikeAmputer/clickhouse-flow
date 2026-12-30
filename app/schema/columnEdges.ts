/**
 * Column lineage of the whole schema, in the direction of the data. SchemaModel must be built with all of its edges.
 *
 *   edges        a value of the source column gets into the target column
 *   influences   the source column filters, joins, multiplies, groups or sorts the rows of the target table.
 *                `conditions` say how: WHERE status = 'paid'
 *   gaps         what could not be followed, by table. See columnLineage/types.ts. Two kinds are only about tables:
 *
 *     missing-target        a table that is not loaded, and that a view, a Buffer or a Distributed table writes to
 *     missing-local-table   the local table of a Distributed table is not loaded. It may be on another server
 *
 * `expressions` of an edge compute the target column. A UNION has one for each of its SELECTs, but the same one only
 * once.
 *
 * `via` says how the value gets there:
 *
 *   query      a view or a dictionary reads it in its query
 *   write      a materialized view, a Buffer or a Distributed table passes it on, or a dictionary loads a table
 *   default    DEFAULT of another column of the same table. It is used only if an insert has no value for the column
 *   computed   MATERIALIZED, ALIAS or EPHEMERAL
 *
 * ClickHouse passes columns on by name. A MATERIALIZED or ALIAS column is never written, it is computed. Only a
 * dictionary with a QUERY takes the columns by position, if the names differ. A name such as `plus(price, 1)` comes
 * from ClickHouse and may be written in another way in our result. We match such a column by position too.
 */
import {
	resolveConditionColumns,
	resolveExpressionColumns,
	resolveQueryColumns,
	type Catalog,
	type ColumnExpression,
	type ColumnRef,
	type ColumnSource,
	type Condition,
	type ExplainedName,
	type ExpressionLineage,
	type GapKind,
	type Influence,
	type InfluenceClause,
	type InfluenceKind,
	type LineageGap,
	type NameDatabases,
	type NameUse,
	type OutputColumn,
	type QueryLineage,
	type Transform,
} from './columnLineage';
import { createCatalog, findQueryDatabases, sourceTextDatabases } from './catalog';
import { listUnreadable, type ObjectDefinition, type SourceText } from './definition';
import { parseExpressions, textOf, type Expression, type Query } from './parser';
import { findJoinGetDatabases } from './references';
import type { SchemaModel, TableEdge, TableEntry } from './SchemaModel';

export type ColumnEdgeVia = 'query' | 'write' | 'default' | 'computed';

export type Explanation = {
	name: string;
	text: string;
};

export type ExplainedPart = {
	start: number;
	end: number;
	explanations: Explanation[];
};

export type ExplainedText = {
	text: string;
	nameUses: ExplainedPart[];
};

export type ColumnEdge = {
	source: ColumnRef;
	target: ColumnRef;
	transform: Transform;
	via: ColumnEdgeVia;
	expressions: ExplainedText[];
	explanations: Explanation[];
};

export type InfluenceCondition = {
	clause: InfluenceClause | null;
	expression: string | null;
	explanations: Explanation[];
	nameUses: ExplainedPart[];
};

export type TableInfluence = {
	source: ColumnRef;
	target: string;
	kind: InfluenceKind;
	conditions: InfluenceCondition[];
};

export type TableGapKind = GapKind | 'missing-target' | 'missing-local-table';

export type TableGap = {
	table: string;
	kind: TableGapKind;
	name: string;
};

export type ColumnLineage = {
	edges: ColumnEdge[];
	influences: TableInfluence[];
	gaps: TableGap[];
};

type QuerySource = {
	sql: string;
	query: Query;
	databases: NameDatabases;
	matchesByPosition: boolean;
};

type Tables = {
	entries: ReadonlyMap<string, TableEntry>;
	catalog: Catalog;
	maxSteps: number;
};

const neverWrittenKinds: ReadonlySet<string> = new Set(['MATERIALIZED', 'ALIAS']);

export function resolveColumnLineage(model: SchemaModel, maxSteps: number): ColumnLineage {
	const tableEdges: TableEdge[] = model.getDataFlow();
	const entries: ReadonlyMap<string, TableEntry> = model.getEntries();
	const tables: Tables = { entries, catalog: createCatalog(entries), maxSteps };
	const parts: ColumnLineage[] = [
		...[...entries.values()].flatMap((entry) => [
			...listQueries(entry).map((source) => resolveQuery(entry, source, tables)),
			resolveDefaults(entry, tables),
			resolveDictionaryTable(entry, tables),
			{ edges: [], influences: [], gaps: findUnreadable(entry) },
		]),
		...tableEdges.map((edge) => resolveWrite(edge, tables)),
		{ edges: [], influences: [], gaps: findMissingTables(model, tableEdges, entries) },
	];

	return {
		edges: parts.flatMap(({ edges }) => edges),
		influences: parts.flatMap(({ influences }) => influences),
		gaps: parts.flatMap(({ gaps }) => gaps),
	};
}

function listQueries({ table, definition }: TableEntry): QuerySource[] {
	const { statement, loading }: ObjectDefinition = definition;
	const sources: QuerySource[] = [];

	if (statement?.query && statement.kind !== 'table') {
		sources.push({
			sql: table.createCommand,
			query: statement.query,
			databases: findQueryDatabases(table),
			matchesByPosition: false,
		});
	}

	if (loading?.query && loading.sourceText && !loading.isRemote) {
		sources.push({
			sql: loading.sourceText.text,
			query: loading.query,
			databases: sourceTextDatabases,
			matchesByPosition: true,
		});
	}

	return sources;
}

function resolveQuery(
	{ fullName, columns: targets }: TableEntry,
	{ sql, query, databases, matchesByPosition }: QuerySource,
	tables: Tables,
): ColumnLineage {
	const { entries, catalog, maxSteps }: Tables = tables;
	const { columns, influences, gaps }: QueryLineage = resolveQueryColumns(sql, query, catalog, databases, maxSteps);
	const byName: ReadonlyMap<string, OutputColumn> = new Map(columns.map((column) => [column.name, column]));
	const isSameCount: boolean = columns.length === targets.length;
	const isPositional: boolean = matchesByPosition && isSameCount && !targets.every(({ name }) => byName.has(name));
	const matched = targets.map(({ name }, position) => {
		const samePosition: OutputColumn | undefined = isSameCount ? columns[position] : undefined;

		return {
			name,
			output: isPositional
				? samePosition
				: (byName.get(name) ?? (samePosition?.isNameExact === false ? samePosition : undefined)),
		};
	});

	return {
		...composeEdges(
			matched.flatMap(({ name, output }) =>
				output
					? [
							{
								sources: output.sources,
								target: { table: fullName, column: name },
								expressions: listUnique(output.expressions.map((expression) => toExplainedText(sql, expression))),
								explanations: listExplanations(sql, output.explanations),
							},
						]
					: [],
			),
			'query',
			[
				...gaps,
				...matched.filter(({ output }) => !output).map(({ name }): LineageGap => ({ kind: 'unmatched-column', name })),
			],
			fullName,
			entries,
		),
		influences: composeInfluences(influences, sql, fullName, tables),
	};
}

function composeInfluences(
	influences: readonly Influence[],
	sql: string,
	target: string,
	{ entries }: Tables,
): TableInfluence[] {
	return influences
		.filter(({ table }) => entries.has(table))
		.map(({ table, column, kind, conditions }) => ({
			source: { table, column },
			target,
			kind,
			conditions: conditions.map((condition) => toInfluenceCondition(sql, condition)),
		}));
}

function toInfluenceCondition(sql: string, { clause, range, explanations, nameUses }: Condition): InfluenceCondition {
	return {
		clause,
		expression: range && textOf(sql, range),
		explanations: listExplanations(sql, explanations),
		nameUses: nameUses.map((use) => toExplainedPart(sql, use, range?.start ?? 0)),
	};
}

function toExplainedText(sql: string, { expression, nameUses }: ColumnExpression): ExplainedText {
	return {
		text: textOf(sql, expression),
		nameUses: nameUses.map((use) => toExplainedPart(sql, use, expression.start)),
	};
}

function listExplanations(sql: string, explanations: readonly ExplainedName[]): Explanation[] {
	return listUnique(explanations.map((explained) => toExplanation(sql, explained)));
}

function listUnique<Item>(items: readonly Item[]): Item[] {
	return [...new Map(items.map((item) => [JSON.stringify(item), item])).values()];
}

function toExplanation(sql: string, { name, range, isArrayJoin }: ExplainedName): Explanation {
	return { name, text: `${isArrayJoin ? 'ARRAY JOIN ' : ''}${textOf(sql, range)}` };
}

function toExplainedPart(sql: string, { range, explanations }: NameUse, offset: number): ExplainedPart {
	return {
		start: range.start - offset,
		end: range.end - offset,
		explanations: listExplanations(sql, explanations),
	};
}

function resolveDefaults(
	{ fullName, table, columns }: TableEntry,
	{ entries, catalog, maxSteps }: Tables,
): ColumnLineage {
	const databases: NameDatabases = {
		table: table.database,
		dictionary: table.database,
		joinTable: findJoinGetDatabases(table),
	};
	const parts: ColumnLineage[] = columns.flatMap(({ name, defaultKind, defaultExpression }) => {
		const expression: Expression | undefined = defaultExpression
			? parseExpressions(defaultExpression)?.value[0]
			: undefined;

		if (!defaultKind || !expression) {
			return [];
		}

		const { sources, gaps }: ExpressionLineage = resolveExpressionColumns(
			defaultExpression,
			expression,
			fullName,
			catalog,
			databases,
			maxSteps,
		);

		return [
			composeEdges(
				[
					{
						sources,
						target: { table: fullName, column: name },
						expressions: [{ text: defaultExpression, nameUses: [] }],
						explanations: [],
					},
				],
				defaultKind === 'DEFAULT' ? 'default' : 'computed',
				gaps,
				fullName,
				entries,
			),
		];
	});

	return {
		edges: parts.flatMap(({ edges }) => edges),
		influences: [],
		gaps: parts.flatMap(({ gaps }) => gaps),
	};
}

function composeEdges(
	columns: (Pick<ColumnEdge, 'target' | 'expressions' | 'explanations'> & { sources: ColumnSource[] })[],
	via: ColumnEdgeVia,
	gaps: LineageGap[],
	fullName: string,
	entries: ReadonlyMap<string, TableEntry>,
): ColumnLineage {
	const missing: ReadonlySet<string> = new Set(
		gaps.filter(({ kind }) => kind === 'missing-table').map(({ name }) => name),
	);
	const outside: ReadonlySet<string> = new Set(
		columns
			.flatMap(({ sources }) => sources.map(({ table }) => table))
			.filter((table) => !entries.has(table) && !missing.has(table)),
	);

	return {
		edges: columns.flatMap(({ sources, ...edge }) =>
			sources
				.filter(({ table }) => entries.has(table))
				.map(({ table, column, transform }) => ({ source: { table, column }, transform, via, ...edge })),
		),
		influences: [],
		gaps: [...gaps, ...[...outside].map((name): LineageGap => ({ kind: 'external-source', name }))].map((gap) => ({
			table: fullName,
			...gap,
		})),
	};
}

function resolveDictionaryTable({ fullName, definition }: TableEntry, tables: Tables): ColumnLineage {
	const { dictionarySource, loading }: ObjectDefinition = definition;

	if (!dictionarySource || loading?.isRemote) {
		return { edges: [], influences: [], gaps: [] };
	}

	const { text, conditions }: Pick<SourceText, 'text' | 'conditions'> = loading?.sourceText ?? {
		text: '',
		conditions: [],
	};
	const { influences, gaps }: Pick<QueryLineage, 'influences' | 'gaps'> = resolveConditionColumns(
		text,
		conditions,
		dictionarySource,
		tables.catalog,
		sourceTextDatabases,
		tables.maxSteps,
	);

	return {
		edges: composeSameNames(dictionarySource, fullName, new Set(['ALIAS']), tables),
		influences: composeInfluences(influences, text, fullName, tables),
		gaps: gaps
			.filter(({ kind, name }) => kind !== 'missing-table' || name !== dictionarySource)
			.map((gap) => ({ table: fullName, ...gap })),
	};
}

function resolveWrite({ source, target, type }: TableEdge, tables: Tables): ColumnLineage {
	const { entries }: Tables = tables;
	const from: TableEntry | undefined = entries.get(source);
	const isInner: boolean = entries.get(target)?.createdBy === source;

	if (!from) {
		return { edges: [], influences: [], gaps: [] };
	}

	if (isInner && from.table.engine !== 'MaterializedView') {
		return {
			edges: [],
			influences: [],
			gaps: [{ table: target, kind: 'unsupported', name: from.table.engine }],
		};
	}

	const isWrite: boolean =
		isInner ||
		from.definition.bufferTarget === target ||
		from.definition.distributed?.localTable === target ||
		from.definition.viewTarget === target;
	const isRead: boolean = type === 'distributed' && !isWrite;

	return {
		edges:
			isWrite || isRead
				? composeSameNames(source, target, isRead ? new Set(['ALIAS']) : neverWrittenKinds, tables)
				: [],
		influences: [],
		gaps: [],
	};
}

function composeSameNames(
	source: string,
	target: string,
	skippedKinds: ReadonlySet<string>,
	{ entries }: Tables,
): ColumnEdge[] {
	const names: ReadonlySet<string> = new Set(entries.get(source)?.columns.map(({ name }) => name));

	return (entries.get(target)?.columns ?? [])
		.filter(({ name, defaultKind }) => names.has(name) && !skippedKinds.has(defaultKind))
		.map(({ name }) => ({
			source: { table: source, column: name },
			target: { table: target, column: name },
			transform: 'copy',
			via: 'write',
			expressions: [],
			explanations: [],
		}));
}

function findMissingTables(
	model: SchemaModel,
	tableEdges: readonly TableEdge[],
	entries: ReadonlyMap<string, TableEntry>,
): TableGap[] {
	const written: ReadonlySet<string> = new Set(
		tableEdges.filter(({ type }) => type === 'data').map(({ target }) => target),
	);

	return model.getUnresolvedReferences().flatMap(({ table, reference: name, direction, type }): TableGap[] => {
		if (direction === 'writes') {
			return [{ table, kind: 'missing-target', name }];
		}

		if (type === 'distributed') {
			return [
				{ table, kind: 'missing-local-table', name },
				...(written.has(table) ? [{ table, kind: 'missing-target' as const, name }] : []),
			];
		}

		return entries.get(table)?.definition.dictionarySource === name ? [{ table, kind: 'missing-table', name }] : [];
	});
}

function findUnreadable({ fullName, definition }: TableEntry): TableGap[] {
	return listUnreadable(definition).map((name) => ({ table: fullName, kind: 'unreadable', name }));
}
