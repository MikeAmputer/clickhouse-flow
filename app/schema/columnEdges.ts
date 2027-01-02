/**
 * Column lineage of the whole schema, in the direction of the data.
 *
 *   edges        a value of the source column gets into the target column, or only chooses its value: `onlyChooses`
 *   influences   the source column filters, joins, multiplies, groups or sorts the rows of the target table.
 *                `conditions` say how: WHERE status = 'paid'
 *   gaps         what could not be followed, by table. See columnLineage/types.ts. Two kinds are only about tables:
 *
 *     missing-target        a table that is not loaded, and that a view, a Buffer or a Distributed table writes to
 *     missing-local-table   the local table of a Distributed table is not loaded. It may be on another server
 *     external-source       a column of a table function
 *     other-server          a table on another server. `name` is empty if we do not know the table
 *
 *   `columns` of a gap are the only columns that it may hide, if they are known. Without them it may hide any column of the
 *   tables that the object reads
 *   `mayRead` and `mayWrite` of a gap say if the table may use a loaded column without a link, see possibleReads.ts
 *   `from` of an unresolved name are the table functions that may have this column
 *
 * `expressions` of an edge compute the target column. A UNION has one for each of its SELECTs, but the same one only
 * once.
 *
 * Some objects pass their rows on, see SchemaModel. The definition of a reader names the object, but ClickHouse reads the
 * table behind it. An edge from this table has the name of the object in `through`:
 *
 *   materialized view with TO    only the edge from its target, because the view keeps no rows
 *   Buffer                       two edges: it has rows of its own in memory
 *   Distributed                  two edges: the one from its local table also has `distributed`, for the link on the canvas
 *
 * An influence follows the same rule, also with `through` and `distributed`. If the reader has it from both
 * tables, `repeats` of the second one names the first.
 *
 * `distributedReads` are the edges and gaps of a Distributed table that is written: a read of it returns the columns of
 * the local table. They are not in `edges`, because a materialized view that its inserts run gets only the new rows.
 *
 * `via` says how the value gets there:
 *
 *   query      a view or a dictionary reads it in its query, or in EXPRESSION of an attribute
 *   write      a materialized view or a Buffer passes it on, or a dictionary loads a table
 *   distributed  a Distributed table and its local table have the same column. `localTable` says which one is local
 *   default    DEFAULT of another column of the same table. It is used only if an insert has no value for the column
 *   computed   MATERIALIZED, ALIAS or EPHEMERAL
 *
 * ClickHouse passes columns on by name. A MATERIALIZED or ALIAS column is never written, it is computed. Only a
 * dictionary with a QUERY takes the columns by position, if the names differ. A name such as `plus(price, 1)` comes
 * from ClickHouse and may be written in another way in our result. We match such a column by position too.
 *
 * A dictionary with HOST reads another server. It has no edges, because a table with the same name here may be another one.
 */
import {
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
	type OutsideRead,
	type QueryLineage,
	type Transform,
} from './columnLineage';
import { createCatalog, findQueryDatabases, loadingDatabases } from './catalog';
import { listUnreadable, type DictionaryLoading, type LoadingQuery, type ObjectDefinition } from './definition';
import { parseExpressions, textOf, type Expression, type FunctionCall, type Query } from './parser';
import { createReadTest, uniteTests, type ColumnTest } from './possibleReads';
import { findJoinGetDatabases, resolveArgument } from './references';
import { readUnlinkedTable, type UnlinkedTable } from './rules/engines';
import { readTableFunction } from './rules/functions';
import { readCertainTables } from './rules/possibleTables';
import type { SchemaModel, StorageRead, TableEdge, TableEntry } from './SchemaModel';

export type ColumnEdgeVia = 'query' | 'write' | 'distributed' | 'default' | 'computed';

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
	onlyChooses?: boolean;
	through?: string;
	distributed?: string;
	localTable?: string;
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
	through?: string;
	distributed?: string;
	repeats?: string;
};

export type TableGapKind = GapKind | 'missing-target' | 'missing-local-table' | 'external-source' | 'other-server';

export type TableGap = {
	table: string;
	kind: TableGapKind;
	name: string;
	columns?: ColumnRef[];
	from?: string[];
	mayRead?: ColumnTest;
	mayWrite?: ColumnTest;
};

export type DistributedReads = {
	edges: ColumnEdge[];
	gaps: TableGap[];
};

type LineagePart = {
	edges: ColumnEdge[];
	influences: TableInfluence[];
	gaps: TableGap[];
};

type StorageLineage = Pick<LineagePart, 'edges' | 'influences'>;

export type ColumnLineage = LineagePart & {
	distributedReads: DistributedReads;
};

type QuerySource = {
	sql: string;
	query: Query;
	databases: NameDatabases;
	matchesByPosition: boolean;
	computedColumns: ReadonlySet<string> | null;
};

type TargetColumn = Pick<ColumnEdge, 'target' | 'via' | 'expressions' | 'explanations'> & {
	sources: ColumnSource[];
};

type Tables = {
	entries: ReadonlyMap<string, TableEntry>;
	catalog: Catalog;
	maxSteps: number;
};

const neverWrittenKinds: ReadonlySet<string> = new Set(['MATERIALIZED', 'ALIAS']);
const aliasKinds: ReadonlySet<string> = new Set(['ALIAS']);
const ephemeralKinds: ReadonlySet<string> = new Set(['EPHEMERAL']);
const notStoredKinds: ReadonlySet<string> = new Set(['ALIAS', 'EPHEMERAL']);

export function resolveColumnLineage(model: SchemaModel, maxSteps: number): ColumnLineage {
	const tableEdges: TableEdge[] = model.getEdges();
	const entries: ReadonlyMap<string, TableEntry> = model.getEntries();
	const tables: Tables = { entries, catalog: createCatalog(entries), maxSteps };
	const written: ReadonlySet<string> = new Set(
		tableEdges.filter(({ type }) => type === 'data').map(({ target }) => target),
	);
	const parts: LineagePart[] = [
		...[...entries.values()].flatMap((entry) => [
			...listQueries(entry).map((source) => resolveQuery(entry, source, tables)),
			resolveRemoteDictionary(entry, tables),
			resolveDefaults(entry, tables),
			{
				edges: listDictionaryEngineEdges(entry, tables),
				influences: [],
				gaps: [...findUnlinkedTables(entry, written, entries), ...findUnreadable(entry)],
			},
		]),
		...tableEdges.map((edge) => resolveWrite(edge, tables)),
		{ edges: [], influences: [], gaps: findMissingTables(model, entries) },
	];

	const { edges, influences }: StorageLineage = addStorageReads(
		{ edges: parts.flatMap((part) => part.edges), influences: parts.flatMap((part) => part.influences) },
		model,
	);

	return {
		edges,
		influences,
		gaps: parts.flatMap(({ gaps }) => gaps),
		distributedReads: resolveDistributedReads(model, tables),
	};
}

function resolveDistributedReads(model: SchemaModel, tables: Tables): DistributedReads {
	return {
		edges: model
			.getEdges()
			.filter(
				({ source, target, type }) =>
					type === 'distributed' && tables.entries.get(source)?.definition.distributed?.localTable === target,
			)
			.flatMap(({ source, target }) => composeSameNames(target, source, aliasKinds, 'distributed', tables)),
		gaps: model
			.getUnresolvedReferences()
			.filter(({ direction, type }) => type === 'distributed' && direction === 'writes')
			.map(({ table, reference }) => ({ table, kind: 'missing-local-table', name: reference })),
	};
}

function addStorageReads({ edges, influences }: StorageLineage, model: SchemaModel): StorageLineage {
	const entries: ReadonlyMap<string, TableEntry> = model.getEntries();
	const keyOf = ({ source, target, transform, onlyChooses }: ColumnEdge): string =>
		JSON.stringify([source.table, source.column, target.table, target.column, transform, onlyChooses]);
	const known: ReadonlySet<string> = new Set(edges.map(keyOf));

	const listReads = ({ table: name, column }: ColumnRef, reader: string): StorageRead[] => {
		const unreadable: ReadonlySet<string> = entries.get(name)?.definition.distributed ? ephemeralKinds : notStoredKinds;
		const reads: StorageRead[] = model
			.listStorageReads(name, reader)
			.filter(({ table }) =>
				entries
					.get(table)
					?.columns.some(({ name: stored, defaultKind }) => stored === column && !unreadable.has(defaultKind)),
			);

		return [{ table: name, distributed: null }, ...reads].filter(
			({ table }, index) => index === reads.length || !entries.get(table)?.definition.viewTarget,
		);
	};

	return {
		edges: edges.flatMap((edge) =>
			listReads(edge.source, edge.target.table).flatMap(({ table, distributed }): ColumnEdge[] => {
				if (table === edge.source.table) {
					return [edge];
				}

				const read: ColumnEdge = {
					...edge,
					source: { table, column: edge.source.column },
					through: edge.source.table,
					...(distributed && { distributed }),
				};

				return known.has(keyOf(read)) ? [] : [read];
			}),
		),
		influences: influences.flatMap((influence) =>
			listReads(influence.source, influence.target).map(({ table, distributed }, index, [first]): TableInfluence =>
				table === influence.source.table
					? influence
					: {
							...influence,
							source: { table, column: influence.source.column },
							through: influence.source.table,
							...(distributed && { distributed }),
							...(index > 0 && { repeats: first.table }),
						},
			),
		),
	};
}

function listQueries({ table, definition: { statement, loading } }: TableEntry): QuerySource[] {
	if (loading) {
		return loading.isRemote ? [] : listLoadingQueries(loading);
	}

	return statement?.query && statement.kind !== 'table'
		? [
				{
					sql: table.createCommand,
					query: statement.query,
					databases: findQueryDatabases(table),
					matchesByPosition: false,
					computedColumns: null,
				},
			]
		: [];
}

function listLoadingQueries({ table, query }: DictionaryLoading): QuerySource[] {
	if (!query?.tree) {
		return [];
	}

	const { text, tree, expressions }: LoadingQuery = query;

	return [
		{
			sql: text,
			query: tree,
			databases: loadingDatabases,
			matchesByPosition: true,
			computedColumns: table === null ? null : new Set(expressions.map(({ attribute }) => attribute)),
		},
	];
}

function resolveQuery(entry: TableEntry, source: QuerySource, tables: Tables): LineagePart {
	const { sql, query, databases, matchesByPosition, computedColumns }: QuerySource = source;
	const { entries, catalog, maxSteps }: Tables = tables;
	const { fullName, columns: targets }: TableEntry = entry;
	const { columns, influences, ...unfollowed }: QueryLineage = resolveQueryColumns(
		sql,
		query,
		catalog,
		databases,
		maxSteps,
	);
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

	const composed: TargetColumn[] = matched.flatMap(({ name, output }): TargetColumn[] => {
		if (!output) {
			return [];
		}

		const target: ColumnRef = { table: fullName, column: name };

		return computedColumns && !computedColumns.has(name)
			? [{ sources: output.sources, target, via: 'write', expressions: [], explanations: [] }]
			: [
					{
						sources: output.sources,
						target,
						via: 'query',
						expressions: listUnique(output.expressions.map((expression) => toExplainedText(sql, expression))),
						explanations: listExplanations(sql, output.explanations),
					},
				];
	});

	return {
		edges: composeEdges(composed, entries),
		influences: composeInfluences(influences, sql, fullName, entries),
		gaps: [
			...composeGaps(unfollowed, entry, source, tables),
			...listUnmatchedColumns(
				fullName,
				matched.filter(({ output }) => !output).map(({ name }) => name),
				columns.filter((column) => !matched.some(({ output }) => output === column)),
				unfollowed.gaps,
			),
		],
	};
}

function listUnmatchedColumns(
	table: string,
	names: readonly string[],
	unused: readonly OutputColumn[],
	gaps: readonly LineageGap[],
): TableGap[] {
	if (gaps.some(({ kind }) => kind === 'too-complex')) {
		return [];
	}

	const areAmongUnused: boolean =
		unused.length >= names.length || gaps.some((gap) => gap.kind === 'unknown-columns' || gap.columns !== undefined);
	const columns: ColumnRef[] = unused.flatMap(({ sources }) =>
		sources.map((source): ColumnRef => ({ table: source.table, column: source.column })),
	);

	return names.map((name) => ({ table, kind: 'unmatched-column', name, ...(areAmongUnused && { columns }) }));
}

function composeGaps(
	{ gaps, outsideReads }: Pick<QueryLineage, 'gaps' | 'outsideReads'>,
	entry: TableEntry,
	source: Pick<QuerySource, 'sql' | 'databases'>,
	tables: Tables,
): TableGap[] {
	const { fullName, table }: TableEntry = entry;
	const place = { reader: fullName, database: source.databases.table ?? table.database };
	const compose = (
		gap: Pick<TableGap, 'kind' | 'name' | 'columns' | 'from'>,
		reads: readonly OutsideRead[],
	): TableGap => {
		const mayRead: ColumnTest | null = uniteTests(
			reads.flatMap((read) => [
				createReadTest(read, place, tables.entries),
				...(gap.from ? [] : readTableFunction(read.call).remoteQueries).map((query) =>
					createQueryTest(entry, { ...source, query }, tables),
				),
			]),
		);

		return { table: fullName, ...gap, ...(mayRead && { mayRead }) };
	};

	const hasColumn = (read: OutsideRead): boolean => {
		const test: ColumnTest | null = createReadTest(read, place, tables.entries, readCertainTables);

		return [...tables.entries.keys()].some((name) =>
			tables.catalog(name)?.some((column) => test?.({ table: name, column: column.name })),
		);
	};

	const isInside = ({ kind, reads = [] }: LineageGap): boolean =>
		kind === 'ambiguous-name' && reads.some((read) => readTableFunction(read.call).refusesOutside || hasColumn(read));

	return [
		...gaps.filter((gap) => !isInside(gap)).map(({ reads = [], ...gap }) => compose(gap, reads)),
		...outsideReads.map((read) => compose({ kind: 'external-source', name: `${read.call.name}()` }, [read])),
	];
}

function createQueryTest(
	entry: TableEntry,
	source: Pick<QuerySource, 'sql' | 'query' | 'databases'>,
	tables: Tables,
): ColumnTest | null {
	const { columns, influences, ...unfollowed }: QueryLineage = resolveQueryColumns(
		source.sql,
		source.query,
		tables.catalog,
		source.databases,
		tables.maxSteps,
	);
	const reads: ColumnRef[] = [...columns.flatMap(({ sources }) => sources), ...influences];

	return uniteTests([
		({ table, column }) => reads.some((read) => read.table === table && read.column === column),
		...composeGaps(unfollowed, entry, source, tables).map(({ mayRead }) => mayRead ?? null),
	]);
}

function resolveRemoteDictionary(entry: TableEntry, tables: Tables): LineagePart {
	const { fullName, definition }: TableEntry = entry;
	const { loading }: ObjectDefinition = definition;

	if (!loading?.isRemote) {
		return { edges: [], influences: [], gaps: [] };
	}

	const mayRead: ColumnTest | null = uniteTests(
		listLoadingQueries(loading).map((source) => createQueryTest(entry, source, tables)),
	);

	return {
		edges: [],
		influences: [],
		gaps: [
			{
				table: fullName,
				kind: 'other-server',
				name: loading.table ?? '',
				...(mayRead && { mayRead }),
			},
		],
	};
}

function composeInfluences(
	influences: readonly Influence[],
	sql: string,
	target: string,
	entries: ReadonlyMap<string, TableEntry>,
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

function toExplanation(sql: string, { name, range, clause }: ExplainedName): Explanation {
	return { name, text: `${clause ? `${clause} ` : ''}${textOf(sql, range)}` };
}

function toExplainedPart(sql: string, { range, explanations }: NameUse, offset: number): ExplainedPart {
	return {
		start: range.start - offset,
		end: range.end - offset,
		explanations: listExplanations(sql, explanations),
	};
}

function resolveDefaults(entry: TableEntry, tables: Tables): LineagePart {
	const { entries, catalog, maxSteps }: Tables = tables;
	const { fullName, table, columns }: TableEntry = entry;
	const databases: NameDatabases = {
		table: table.database,
		dictionary: table.database,
		joinTable: findJoinGetDatabases(table),
	};
	const parts: LineagePart[] = columns.flatMap(({ name, defaultKind, defaultExpression }) => {
		const expression: Expression | undefined = defaultExpression
			? parseExpressions(defaultExpression)?.value[0]
			: undefined;

		if (!defaultKind || !expression) {
			return [];
		}

		const { sources, ...unfollowed }: ExpressionLineage = resolveExpressionColumns(
			defaultExpression,
			expression,
			fullName,
			catalog,
			databases,
			maxSteps,
		);

		const column: TargetColumn = {
			sources,
			target: { table: fullName, column: name },
			via: defaultKind === 'DEFAULT' ? 'default' : 'computed',
			expressions: [{ text: defaultExpression, nameUses: [] }],
			explanations: [],
		};

		return [
			{
				edges: composeEdges([column], entries),
				influences: [],
				gaps: composeGaps(unfollowed, entry, { sql: defaultExpression, databases }, tables),
			},
		];
	});

	return {
		edges: parts.flatMap(({ edges }) => edges),
		influences: [],
		gaps: parts.flatMap(({ gaps }) => gaps),
	};
}

function composeEdges(columns: readonly TargetColumn[], entries: ReadonlyMap<string, TableEntry>): ColumnEdge[] {
	return columns.flatMap(({ sources, ...edge }) =>
		sources
			.filter(({ table }) => entries.has(table))
			.map(({ table, column, transform, onlyChooses }) => ({
				source: { table, column },
				transform,
				...(onlyChooses && { onlyChooses }),
				...edge,
			})),
	);
}

function listDictionaryEngineEdges({ fullName, definition }: TableEntry, tables: Tables): ColumnEdge[] {
	const { dictionarySource, loading }: ObjectDefinition = definition;

	return dictionarySource && !loading ? composeSameNames(dictionarySource, fullName, aliasKinds, 'write', tables) : [];
}

function findUnlinkedTables(
	entry: TableEntry,
	written: ReadonlySet<string>,
	entries: ReadonlyMap<string, TableEntry>,
): TableGap[] {
	const { fullName, table, columns, definition }: TableEntry = entry;
	const { statement, storage, dictionarySource, mayBeInConfig }: ObjectDefinition = definition;
	const asFunction: FunctionCall | null = statement?.asFunction ?? null;
	const engine: FunctionCall | null = storage?.engine ?? null;
	const unlinked: UnlinkedTable | null = engine && readUnlinkedTable(engine);

	if (mayBeInConfig && dictionarySource && !entries.has(dictionarySource)) {
		return [{ table: fullName, kind: 'missing-table', name: dictionarySource.slice(table.database.length + 1) }];
	}

	const names: ReadonlySet<string> = new Set(columns.map(({ name }) => name));
	const place = { reader: fullName, database: table.database };

	if (asFunction) {
		const mayRead: ColumnTest | null = createReadTest({ call: asFunction, columns: names }, place, entries);

		return mayRead ? [{ table: fullName, kind: 'external-source', name: `${asFunction.name}()`, mayRead }] : [];
	}

	if (!engine || !unlinked) {
		return [];
	}

	const test: ColumnTest | null = createReadTest({ call: engine, columns: names }, place, entries);
	const remoteTable: string = unlinked.table ? resolveArgument(unlinked.table, table.database) : '';

	return [
		{
			table: fullName,
			...(unlinked.isRemote
				? { kind: 'other-server', name: remoteTable }
				: { kind: 'unsupported', name: textOf(table.createCommand, engine) }),
			...(test && { mayRead: test }),
			...(test && written.has(fullName) && { mayWrite: test }),
		},
	];
}

function resolveWrite({ source, target, type }: TableEdge, tables: Tables): LineagePart {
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
	const isDistributed: boolean = type === 'distributed';

	return {
		edges:
			isWrite || isDistributed
				? composeSameNames(
						source,
						target,
						isWrite ? neverWrittenKinds : aliasKinds,
						isDistributed ? 'distributed' : 'write',
						tables,
					)
				: [],
		influences: [],
		gaps: [],
	};
}

function composeSameNames(
	source: string,
	target: string,
	skippedKinds: ReadonlySet<string>,
	via: ColumnEdgeVia,
	{ entries }: Tables,
): ColumnEdge[] {
	const names: ReadonlySet<string> = new Set(entries.get(source)?.columns.map(({ name }) => name));
	const localTable: string = entries.get(source)?.definition.distributed?.localTable === target ? target : source;

	return (entries.get(target)?.columns ?? [])
		.filter(({ name, defaultKind }) => names.has(name) && !skippedKinds.has(defaultKind))
		.map(({ name }) => ({
			source: { table: source, column: name },
			target: { table: target, column: name },
			transform: 'copy',
			via,
			expressions: [],
			explanations: [],
			...(via === 'distributed' && { localTable }),
		}));
}

function findMissingTables(model: SchemaModel, entries: ReadonlyMap<string, TableEntry>): TableGap[] {
	const tableEdges: TableEdge[] = model.getEdges();

	return model.getUnresolvedReferences().flatMap(({ table, reference: name, direction, type }): TableGap[] => {
		const missing: TableGapKind = type === 'distributed' ? 'missing-local-table' : 'missing-table';

		if (direction === 'writes') {
			return [
				{ table, kind: 'missing-target', name },
				...tableEdges
					.filter(
						({ source, target }) =>
							source === table && model.listStorageReads(table, target).some((storage) => storage.table === name),
					)
					.map(({ target }) => ({ table: target, kind: missing, name })),
			];
		}

		if (type === 'distributed') {
			return [{ table, kind: missing, name }];
		}

		const { dictionarySource, loading }: Partial<ObjectDefinition> = entries.get(table)?.definition ?? {};

		return dictionarySource === name && !loading ? [{ table, kind: 'missing-table', name }] : [];
	});
}

function findUnreadable({ fullName, definition }: TableEntry): TableGap[] {
	return listUnreadable(definition).map((name) => ({ table: fullName, kind: 'unreadable', name }));
}
