import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { version } from '@/package.json';
import { getConfig, getDatabaseConfigs, type DatabaseConfig } from '@/app/config';
import { createClient, type ClickHouseClient } from '@/app/db';
import { describeDatabaseError } from '@/app/db/errors';
import {
	loadAllTableStats,
	loadServerTime,
	loadTableStats,
	type AllTableStats,
	type RefreshStats,
	type TableStats,
} from '@/app/db/stats';
import { getTables, type ChTable } from '@/app/db/tables';
import { getColumns, type ChColumn } from '@/app/db/columns';
import { loadRemoteClusters } from '@/app/db/clusters';
import {
	listReturnedTables,
	SchemaModel,
	type TableEntry,
	type UnresolvedReference,
	type FlowEdge,
} from '@/app/schema/SchemaModel';
import { findColumnSpans, type ColumnSpan } from '@/app/schema/columnList';
import { parseEnumType } from '@/app/schema/enumType';
import { listUnreadable } from '@/app/schema/definition';
import { warnAboutPartlyRead } from '@/app/schema/partlyRead';
import { mayComputeNameOf } from '@/app/schema/possibleReads';
import { warnAboutStepLimit } from '@/app/schema/stepLimit';
import { formatSql } from '@/app/schema/format';
import { listFields, type NestedField } from '@/app/schema/nestedType';
import { compareSchemas, type ObjectDiff, type SchemaDiffResult, type SchemaSide } from '@/app/schema/diff';
import { detailDiff, findObject, summarizeDiff } from './compare';
import {
	findPossibleReaders,
	findRowEffects,
	findTableUses,
	getEdges,
	walk,
	type Edge,
	type PossibleReader,
	type RowEffects,
	type TableRead,
	type TableUse,
	type Walk,
} from './lineage';
import { findCycles } from '@/app/schema/cycles';
import type { TableGap } from '@/app/schema/columnEdges';
import type { ColumnRef } from '@/app/schema/columnLineage';
import {
	composeColumnFlow,
	traceColumn,
	type ColumnFlow,
	type ColumnPath,
	type ColumnTrace,
	type TraceDirection,
} from '@/app/schema/columnTrace';
import {
	describeColumnPath,
	findColumnUses,
	findPossibleUses,
	type ColumnSide,
	type ColumnSidePage,
	type ColumnUse,
	type Page,
} from './columnLineage';
import { describeRefreshError, describeStats, type RefreshError } from './stats';

type Schema = {
	connection: string;
	databases: string[];
	model: SchemaModel;
	entries: ReadonlyMap<string, TableEntry>;
	edges: Edge[];
	unresolved: UnresolvedReference[];
};

type DescribedReference = {
	referencedBy: string;
	name: string;
	direction: UnresolvedReference['direction'];
	type: UnresolvedReference['type'];
	reason: 'not_found' | 'database_not_covered';
};

type Neighbor = Omit<Edge, 'from' | 'to'> & {
	table: string;
};

type LineageTable = {
	table: string;
	engine: string;
	depth: number;
	query?: string;
};

type TraceOptions = {
	depth?: number;
	page: Page;
	definitions: boolean;
};

type AffectedTables = {
	total: number;
	tables: Omit<LineageTable, 'depth'>[];
	unresolvedReferences?: DescribedReference[];
	partlyRead?: string[];
	possibleReaders?: PossibleReader[];
};

type LineageSide = {
	totalTables: number;
	nextOffset?: number;
	throughNote?: string;
	tables: LineageTable[];
	edges: Edge[];
	truncated: boolean;
	cyclic: boolean;
	cycles?: string[][];
	unresolvedReferences?: DescribedReference[];
	partlyRead?: string[];
	computedNames?: ComputedNames[];
	possibleReaders?: PossibleReader[];
};

type ComputedNames = {
	table: string;
	expressions: string[];
};

type TracedColumn = {
	name: string;
	note?: string;
};

type ColumnLineageSide = ColumnSide & {
	throughNote?: string;
	tables: Omit<LineageTable, 'depth'>[];
	affectedThroughRows?: AffectedTables;
	unresolvedReferences?: DescribedReference[];
};

type UsageLine = {
	line: number;
	text: string;
	columns?: string[];
};

type Creation = {
	createdBy?: string;
};

type UsageMatch = Creation &
	ColumnUse & {
		table: string;
		engine: string;
		usesTable?: TableUse[];
		through?: string[];
		uncertain?: boolean;
		mayBeIncomplete?: string[];
		lines: UsageLine[];
	};

type OtherMentions = {
	total: number;
	tables: string[];
};

type UsageSearch = {
	name: string;
	searchedFor?: string;
	note?: string;
	matches: TableEntry[];
	uses?: ReadonlyMap<string, ColumnUse>;
	tableUses?: ReadonlyMap<string, TableUse[]>;
	reads?: FlowEdge[];
	uncertain?: ReadonlySet<string>;
	possible?: ReadonlyMap<string, string[]>;
	otherMentions?: string[];
};

type ListedRefresh = {
	status: string;
	lastSuccess: string | null;
	error: RefreshError | null;
};

type ListedTable = Creation & {
	table: string;
	engine: string;
	rows?: number;
	bytesOnDisk?: number;
	storedIn?: string;
	refresh?: ListedRefresh;
	unresolvedReferences?: DescribedReference[];
};

type SortBy = 'name' | 'rows' | 'size';

type ListOptions = {
	engine?: string;
	stats: boolean;
	sortBy: SortBy;
	brokenReferences: boolean;
	links: boolean;
	limit: number;
	offset: number;
};

type DatabaseLinks = {
	throughNote?: string;
	links?: Edge[];
	cycles?: string[][];
};

type NameMatcher = (name: string) => boolean;

type SearchQuery = {
	matchesName: NameMatcher;
	matchesValue: (value: string, column: string) => boolean;
};

type QualifiedName = {
	table: string;
	column: string;
};

type MatchedColumn = NestedField & {
	matchedValues?: string[];
};

type SearchMatch = Creation & {
	table: string;
	engine: string;
	matchedColumns: MatchedColumn[];
};

type RankedMatch = {
	rank: number;
	match: SearchMatch;
};

class ToolError extends Error {}

const maxNamedConnections = 50;
const maxExplainedReads = 10;

const introduction = `ch-flow exposes the schema and data lineage of ClickHouse databases: tables, views, materialized views and dictionaries, and how data flows between them, with row counts, sizes and refresh state. It is read-only and never returns table rows, only how many there are.`;

const guidance = `Use list_tables to see what a database contains, search to find a table by its name, its columns or their Enum values, get_table for its definition, and get_lineage to trace where its data comes from or what depends on it, for a whole table or for one column. Before renaming or dropping a column or table, use find_usages: search only matches names and Enum values and does not look inside definitions. For a column, write it with its table, as in "orders.amount", and then use get_lineage with this column to see what is affected further downstream, through other views and tables. Use get_table_stats for row counts and size, when a table last changed and when a refreshable materialized view was last refreshed, and compare to see how the schemas of two connections differ.
The ClickHouse server is case-sensitive for the names of databases, tables and columns: events.id and events.ID are two different columns. Write names exactly as the tools return them. search ignores case, so use it when you are not sure how a name is written. find_usages does so only with caseSensitive set to false.
For questions about a whole database, such as the biggest tables, refreshable materialized views that fail, views that refer to a dropped table, tables that feed each other in a circle or what reads a dictionary, use list_tables with sortBy, stats, brokenReferences or links instead of reading tables one by one. To see how the views along a lineage compute their data, use get_lineage with definitions instead of get_table for each of them.
ClickHouse creates some tables itself, to keep the rows of a materialized view or of a TimeSeries table. createdBy names that object. Query that object, not the created table.
Lineage is inferred by parsing CREATE statements. It can miss dependencies, so never present an empty result as proof that a table or column is unused.`;

function composeInstructions(): string {
	const configs: [string, DatabaseConfig][] = [...getDatabaseConfigs()];
	const names: string = configs
		.map(([name, { targetDatabases }]) => `"${name}" (databases: ${targetDatabases.join(', ')})`)
		.join('; ');

	return [
		introduction,
		configs.length > maxNamedConnections
			? 'Start with list_databases to get the connection names.'
			: `Pass one of these names as "connection", or as "from" and "to" of compare: ${names}. Names of tables start with the database, not with the connection, as in database.table. There is no need to call list_databases first.`,
		guidance,
	].join('\n');
}

const linkTypes =
	'"data" is a table read in FROM or loaded by a dictionary, a materialized view or a Buffer table writing to its target, or a TimeSeries table writing to its inner tables, "join" is read through JOIN, IN or a dictionary lookup, "distributed" links a Distributed table and its local table (from the Distributed table when data is written through it), "refresh" means a refreshable materialized view waits for another one through DEPENDS ON, and no data flows along it. A materialized view with TO, a Buffer table and a Distributed table that is written pass their rows on. A read of one returns all rows of the table behind it, so that table is linked straight to the reader: "through" names the object that the definition of the reader mentions. A materialized view that runs on inserts into such an object gets only the inserted rows, so it has no such link.';

const returnedTables =
	'returnsRowsOf lists the tables behind the traced materialized view or Buffer table itself, if something reads them through it.';

const unresolvedReferences =
	'unresolvedReferences lists objects that a definition refers to but that could not be linked: "not_found" means it is missing from a covered database (dropped, or not visible to the database user), "database_not_covered" means it is in a database outside this connection. partlyRead marks definitions with syntax that ch-flow does not know, so some of their references may be missing. computedNames lists expressions that give the name of a dictionary or a table, such as concat(\'shop\', \'.countries\'). The name is known only when the query runs, so the link to that table is missing: say so when you present the lineage.';

const possibleReaders =
	'possibleReaders lists objects downstream that may read a traced table, but have no edge, because ch-flow cannot tell which table they read: a view with merge(), remote() or cluster(), a dictionary or a Join table whose name is computed in dictGet() or joinGet(), or a Merge, Alias or Remote table. mayRead lists the traced tables that match, and through what reads them. They are not followed further: say so when you present the result, and trace such an object itself to see what depends on it.';

const columnLineage =
	'Trace only this column of the table. Case-sensitive. Without it, whole tables are traced. Edges then lead from column to column. transform is "copy" (the value as it is), "derive" (computed from it) or "aggregate" (computed from many rows). expressions is how the column "to" is computed, one per SELECT of a UNION. via is "query", "write" (passed on by name to another table), "distributed" (the same column of a Distributed table and its local table), "computed" (a MATERIALIZED or ALIAS column) or "default" (only when an insert leaves the column out). onlyChooses marks an edge whose column decides which value "to" gets, but whose own value never gets there: the condition of if(), sumIf() or arrayFilter(), the key of dictGet(), or n in prices[n]. A wrong value in such a column still makes "to" wrong, because a wrong value is chosen, so count "to" as affected. Columns that filter, join, multiply (ARRAY JOIN), group or sort rows give no value, so they are not in edges: rowsAffectedBy lists those that decide which rows the traced column is made from, affectsRowsOf the objects whose rows are chosen by the traced column or by one made from it. affectedThroughRows lists everything further downstream of those objects: no value there is made from the column, but rows or numbers can change with it, so count these tables too when you look for what a wrong value affects. Renaming or dropping the column can break the objects in affectsRowsOf too. "through" means the same there as in edges. namesInExpressions explains aliases used in expressions and conditions. mayBeIncomplete lists what could not be followed: say so when you present the result. unresolvedReferences and the paging work as without a column, but totalColumns is counted.';

const connection = z.string().describe('Connection name, from the instructions of this server or from list_databases');
const table = z
	.string()
	.describe('Table, view or dictionary, as "database.name" or just "name" if unambiguous. Case-sensitive');

const annotations = { readOnlyHint: true, openWorldHint: false };

const plainNameRegex = /^[\p{L}\p{N}_.]+$/u;
const fieldNumberRegex = /^\d+$/;

const missingTableKinds: ReadonlySet<TableGap['kind']> = new Set([
	'missing-table',
	'missing-target',
	'missing-local-table',
]);

async function withConnection<T>(
	connectionName: string,
	run: (client: ClickHouseClient, databases: string[]) => Promise<T>,
): Promise<T> {
	const configs: Map<string, DatabaseConfig> = getDatabaseConfigs();
	const config: DatabaseConfig | undefined = configs.get(connectionName);

	if (!config) {
		throw new ToolError(`Unknown connection "${connectionName}". Available: ${[...configs.keys()].join(', ')}`);
	}

	try {
		const client = createClient(config.connectionSettings);

		try {
			return await run(client, config.targetDatabases);
		} finally {
			await client.close();
		}
	} catch (error) {
		if (error instanceof ToolError) {
			throw error;
		}

		console.error(`MCP: failed to load "${connectionName}":`, error);

		throw new ToolError(`Could not load "${connectionName}". ${describeDatabaseError(error)}`);
	}
}

async function readSide(client: ClickHouseClient, databases: string[]): Promise<SchemaSide> {
	const [tables, columns]: [ChTable[], ChColumn[]] = await Promise.all([
		getTables(client, databases),
		getColumns(client, databases),
	]);

	return { databases, tables, columns };
}

function toSchema(connection: string, { databases, tables, columns }: SchemaSide): Schema {
	const model = new SchemaModel(tables, columns);

	return {
		connection,
		databases,
		model,
		entries: model.getEntries(),
		edges: getEdges(model),
		unresolved: model.getUnresolvedReferences(),
	};
}

async function withoutRemoteLocalTables(client: ClickHouseClient, schema: Schema): Promise<Schema> {
	if (!schema.unresolved.some((item) => item.type === 'distributed')) {
		return schema;
	}

	let remoteClusters: Set<string>;

	try {
		remoteClusters = await loadRemoteClusters(client);
	} catch (error) {
		console.error('MCP: failed to check which clusters are remote:', error);

		return schema;
	}

	return {
		...schema,
		unresolved: schema.unresolved.filter((item) => {
			const entry: TableEntry | undefined = schema.entries.get(item.table);
			const cluster: string | null = entry?.definition.distributed?.cluster ?? null;

			return item.type !== 'distributed' || cluster === null || !remoteClusters.has(cluster);
		}),
	};
}

async function readSchema(connectionName: string, client: ClickHouseClient, databases: string[]): Promise<Schema> {
	const schema: Schema = toSchema(connectionName, await readSide(client, databases));

	warnAboutPartlyRead(connectionName, [...schema.entries.values()]);

	return withoutRemoteLocalTables(client, schema);
}

async function loadSchema(connectionName: string): Promise<Schema> {
	return withConnection(connectionName, (client, databases) => readSchema(connectionName, client, databases));
}

function withoutBackticks(name: string): string {
	return name.replaceAll('`', '');
}

function resolveTable(schema: Schema, name: string): TableEntry {
	const unquoted: string = withoutBackticks(name);
	const exact: TableEntry | undefined = schema.entries.get(name) ?? schema.entries.get(unquoted);

	if (exact) {
		return exact;
	}

	const candidates: TableEntry[] = [...schema.entries.values()].filter((entry) =>
		[name, unquoted].includes(entry.table.name),
	);

	if (candidates.length === 1) {
		return candidates[0];
	}

	if (candidates.length > 1) {
		throw new ToolError(`"${name}" is ambiguous. Use one of: ${candidates.map((e) => e.fullName).join(', ')}`);
	}

	throw new ToolError(
		`"${name}" was not found in ${schema.databases.join(', ')}. It may not exist, or be in a database this connection does not cover. Use search to find tables by name. If it was dropped or renamed, find_usages shows which definitions still refer to it.`,
	);
}

function caveat(schema: Schema): string {
	return `Inferred from the CREATE statements of objects in ${schema.databases.join(', ')}. It can miss dependencies, and does not see other databases, application queries, dashboards or external jobs. No result is not proof that nothing depends on a table or a column.`;
}

function findUnresolved(
	schema: Schema,
	names: string[],
	direction?: UnresolvedReference['direction'],
	traced: ReadonlySet<string> = new Set(names),
): DescribedReference[] {
	const wanted: Set<string> = new Set(names);
	const isStorageRead = ({ table: name, reference }: UnresolvedReference): boolean =>
		schema.edges.some(
			({ from, to, type }) =>
				from === name &&
				type !== 'refresh' &&
				traced.has(to) &&
				schema.model.listStorageReads(name, to).some((storage) => storage.table === reference),
		);

	return schema.unresolved
		.filter(
			(item) =>
				wanted.has(item.table) &&
				(direction === undefined || item.direction === direction || (direction === 'reads' && isStorageRead(item))),
		)
		.map((item) => ({
			referencedBy: item.table,
			name: item.reference,
			direction: item.direction,
			type: item.type,
			reason: schema.databases.some((database) => item.reference.startsWith(`${database}.`))
				? 'not_found'
				: 'database_not_covered',
		}));
}

function findPartlyRead(schema: Schema, names: string[]): string[] {
	return names.filter((name) => {
		const entry: TableEntry | undefined = schema.entries.get(name);

		return entry !== undefined && listUnreadable(entry.definition).length > 0;
	});
}

function findComputedNames(schema: Schema, names: string[]): ComputedNames[] {
	return names.flatMap((name): ComputedNames[] => {
		const expressions: string[] = schema.entries.get(name)?.definition.computedNames ?? [];

		return expressions.length > 0 ? [{ table: name, expressions }] : [];
	});
}

function describeCreation(entry: TableEntry | undefined): Creation {
	return entry?.createdBy ? { createdBy: entry.createdBy } : {};
}

function toRead({ from, to, through }: Edge): TableRead {
	return { reader: to, table: from, through };
}

function describeThrough(reads: readonly TableRead[]): { throughNote?: string } {
	const explained: string[] = [
		...new Set(
			reads.flatMap(({ reader, table: name, through }) =>
				through === undefined
					? []
					: [
							`${reader} reads ${name} itself: its definition names ${through}, which writes into ${name}, and a read of ${through} returns all rows of ${name}, including rows that other objects wrote there.`,
						],
			),
		),
	];
	const hidden: number = explained.length - maxExplainedReads;

	return explained.length === 0
		? {}
		: {
				throughNote: [
					...explained.slice(0, maxExplainedReads),
					...(hidden > 0 ? [`The same goes for ${hidden} more links with "through".`] : []),
				].join(' '),
			};
}

function describeTable(schema: Schema, entry: TableEntry): object {
	const { table: info, fullName } = entry;
	const unresolved: DescribedReference[] = findUnresolved(schema, [fullName]);

	return {
		table: fullName,
		kind: entry.kind,
		engine: info.engineFull || info.engine,
		...describeCreation(entry),
		...(entry.kind === 'refreshable-materialized-view' && { refresh: entry.refresh }),
		...(entry.definition.parameters.length > 0 && { parameters: entry.definition.parameters }),
		columns: entry.columns.map(({ name, type, defaultKind, defaultExpression }) => ({
			name,
			...(type && { type }),
			...(defaultKind && { default: `${defaultKind} ${defaultExpression}`.trim() }),
		})),
		createQuery: formatSql(info.createCommand),
		readsFrom: schema.edges
			.filter(({ to }) => to === fullName)
			.map(({ from, to, ...link }): Neighbor => ({ table: from, ...link })),
		feeds: schema.edges
			.filter(({ from }) => from === fullName)
			.map(({ from, to, ...link }): Neighbor => ({ table: to, ...link })),
		...describeThrough(schema.edges.filter(({ from, to }) => from === fullName || to === fullName).map(toRead)),
		...(unresolved.length > 0 && { unresolvedReferences: unresolved }),
		...(listUnreadable(entry.definition).length > 0 && { partlyRead: true }),
		...(entry.definition.computedNames.length > 0 && { computedNames: entry.definition.computedNames }),
		lineageCaveat: caveat(schema),
	};
}

function describeQuery(entry: TableEntry | undefined): { query?: string } {
	return !entry || entry.kind === 'table' ? {} : { query: entry.table.asSelect || entry.table.createCommand };
}

function listCycles({ edges }: Schema): string[][] {
	return findCycles(edges.map((edge): [string, string] => [edge.from, edge.to]));
}

function describeWalk(
	schema: Schema,
	start: string,
	result: Walk,
	direction: UnresolvedReference['direction'],
	{ page: { limit, offset }, depth: maxDepth = Infinity, definitions }: TraceOptions,
): LineageSide {
	const page = result.tables.slice(offset, offset + limit);
	const onPage: Set<string> = new Set([...(offset === 0 ? [start] : []), ...page.map((reached) => reached.table)]);

	const names: string[] = [...onPage].filter((name) => !result.waitedOn.has(name));
	const traced: Set<string> = new Set([start, ...result.tables.map((reached) => reached.table)]);
	const unresolved: DescribedReference[] = findUnresolved(schema, names, direction, traced);
	const partlyRead: string[] = findPartlyRead(schema, [...onPage]);
	const computedNames: ComputedNames[] = direction === 'reads' ? findComputedNames(schema, names) : [];
	const depths: ReadonlyMap<string, number> = new Map(result.tables.map((reached) => [reached.table, reached.depth]));
	const possibleReaders: PossibleReader[] =
		direction === 'writes'
			? findPossibleReaders(
					schema,
					names.filter((name) => (depths.get(name) ?? 0) < maxDepth),
					traced,
				)
			: [];

	const far: 'from' | 'to' = direction === 'writes' ? 'to' : 'from';
	const edges: Edge[] = result.edges.filter((edge) => onPage.has(edge[far]));
	const next: number = offset + page.length;
	const cycles: string[][] = listCycles(schema).filter((group) => group.some((name) => traced.has(name)));

	return {
		totalTables: result.tables.length,
		...(next < result.tables.length && { nextOffset: next }),
		...describeThrough(edges.map(toRead)),
		tables: page.map(({ table: name, depth }) => ({
			table: name,
			engine: schema.entries.get(name)?.table.engine ?? '',
			...describeCreation(schema.entries.get(name)),
			depth,
			...(definitions && describeQuery(schema.entries.get(name))),
		})),
		edges,
		truncated: result.truncated,
		cyclic: cycles.length > 0,
		...(cycles.length > 0 && { cycles }),
		...(unresolved.length > 0 && { unresolvedReferences: unresolved }),
		...(partlyRead.length > 0 && { partlyRead }),
		...(computedNames.length > 0 && { computedNames }),
		...(possibleReaders.length > 0 && { possibleReaders }),
	};
}

function findColumn({ fullName, columns }: TableEntry, name: string): TracedColumn {
	const names: string[] = columns.map((column) => column.name);
	const unquoted: string = withoutBackticks(name);
	const exact: string | undefined = names.find((candidate) => [name, unquoted].includes(candidate));

	if (exact !== undefined) {
		return { name: exact };
	}

	const whole: string | undefined = names.find((candidate) => unquoted.startsWith(`${candidate}.`));

	if (whole !== undefined) {
		return {
			name: whole,
			note: `Traced the whole column "${whole}", because lineage does not follow a field of a column on its own. The expressions show which fields are used.`,
		};
	}

	const parts: string[] = names.filter((candidate) => candidate.startsWith(`${unquoted}.`));

	throw new ToolError(
		parts.length > 0
			? `"${name}" is stored in ${fullName} as several columns. Use one of: ${parts.join(', ')}`
			: `"${name}" is not a column of ${fullName}. Names are case-sensitive. Use get_table to see its columns.`,
	);
}

function describeRowEffects(
	schema: Schema,
	{ affected, tables }: RowEffects,
	limit: number,
	describe: (name: string) => Omit<LineageTable, 'depth'>,
): { affectedThroughRows?: AffectedTables } {
	const names: string[] = [...affected, ...tables];
	const unresolved: DescribedReference[] = findUnresolved(schema, names, 'writes').filter(
		({ type }) => type !== 'refresh',
	);
	const partlyRead: string[] = findPartlyRead(schema, names);
	const possibleReaders: PossibleReader[] = findPossibleReaders(schema, names, new Set(names));

	return [tables, unresolved, partlyRead, possibleReaders].every((found) => found.length === 0)
		? {}
		: {
				affectedThroughRows: {
					total: tables.length,
					tables: tables.slice(0, limit).map(describe),
					...(unresolved.length > 0 && { unresolvedReferences: unresolved }),
					...(partlyRead.length > 0 && { partlyRead }),
					...(possibleReaders.length > 0 && { possibleReaders }),
				},
			};
}

function describeColumnSide(
	schema: Schema,
	path: ColumnPath,
	start: ColumnRef,
	direction: TraceDirection,
	{ page, depth, definitions }: TraceOptions,
): ColumnLineageSide {
	const traced: string[] = [
		...new Set([start.table, ...path.edges.flatMap(({ source, target }) => [source.table, target.table])]),
	];
	const unresolved: DescribedReference[] = findUnresolved(
		schema,
		traced,
		direction === 'upstream' ? 'reads' : 'writes',
	).filter(({ type }) => type !== 'refresh');
	const isListed = (table: string, name: string): boolean =>
		unresolved.some(
			(reference) => reference.name === name && (reference.referencedBy === table || reference.direction === 'writes'),
		);
	const gaps: ColumnPath['gaps'] = path.gaps.filter(
		({ kind, table: name, name: missing }) => !missingTableKinds.has(kind) || !isListed(name, missing),
	);
	const { side, tables, reads }: ColumnSidePage = describeColumnPath({ ...path, gaps }, start, direction, page);
	const { totalColumns, nextOffset, truncated, ...rest }: ColumnSide = side;
	const effects: RowEffects | null =
		direction === 'downstream' ? findRowEffects(schema.edges, path, start, depth) : null;
	const describe = (name: string): Omit<LineageTable, 'depth'> => ({
		table: name,
		engine: schema.entries.get(name)?.table.engine ?? '',
		...describeCreation(schema.entries.get(name)),
		...(definitions && describeQuery(schema.entries.get(name))),
	});

	return {
		totalColumns,
		...(nextOffset !== undefined && { nextOffset }),
		...describeThrough(reads),
		tables: tables.map(describe),
		...rest,
		truncated: truncated || effects?.truncated === true,
		...(effects && page.offset === 0 && describeRowEffects(schema, effects, page.limit, describe)),
		...(unresolved.length > 0 && { unresolvedReferences: unresolved }),
	};
}

function loadColumnFlow({ connection, model }: Schema): ColumnFlow {
	const flow: ColumnFlow = composeColumnFlow(model, getConfig().columnLineageConfig.maxSteps);

	warnAboutStepLimit(connection, flow.lineage);

	return flow;
}

function describeColumnLineage(
	schema: Schema,
	entry: TableEntry,
	columnName: string,
	directions: TraceDirection[],
	options: TraceOptions,
): object {
	const { name, note }: TracedColumn = findColumn(entry, columnName);
	const start: ColumnRef = { table: entry.fullName, column: name };
	const trace: ColumnTrace = traceColumn(loadColumnFlow(schema), start, options.depth);

	return {
		...start,
		...(note !== undefined && { note }),
		...(options.definitions && describeQuery(entry)),
		...describeReturnedTables(schema, entry.fullName),
		...Object.fromEntries(
			directions.map((direction) => [
				direction,
				describeColumnSide(schema, trace[direction], start, direction, options),
			]),
		),
		lineageCaveat: caveat(schema),
	};
}

function describeReturnedTables({ model }: Schema, name: string): { returnsRowsOf?: string[] } {
	const tables: string[] = listReturnedTables(model.getDataFlow(), name);

	return tables.length > 0 ? { returnsRowsOf: tables } : {};
}

function describeTableLineage(
	schema: Schema,
	entry: TableEntry,
	directions: TraceDirection[],
	options: TraceOptions,
): object {
	const { fullName }: TableEntry = entry;

	return {
		table: fullName,
		...(options.definitions && describeQuery(entry)),
		...describeReturnedTables(schema, fullName),
		...Object.fromEntries(
			directions.map((direction) => [
				direction,
				describeWalk(
					schema,
					fullName,
					walk(schema.edges, fullName, direction, options.depth),
					direction === 'upstream' ? 'reads' : 'writes',
					options,
				),
			]),
		),
		lineageCaveat: caveat(schema),
	};
}

function composeUsageRegex(name: string, caseSensitive: boolean): RegExp {
	const escaped: string = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll("'", "\\\\?'");

	return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, caseSensitive ? 'u' : 'iu');
}

function findUsageLines(entry: TableEntry, usageRegex: RegExp): UsageLine[] {
	return formatSql(entry.table.createCommand)
		.split('\n')
		.map((text, index): UsageLine => ({ line: index + 1, text: text.trim() }))
		.filter(({ text }) => usageRegex.test(text));
}

function describeUsageLines(entry: TableEntry, usageRegex: RegExp): UsageLine[] {
	const sql: string = formatSql(entry.table.createCommand);
	const spans: ColumnSpan[] = findColumnSpans(sql);
	const lineStarts: number[] = [0, ...Array.from(sql.matchAll(/\n/g)).map((lineBreak) => lineBreak.index + 1)];
	const allUsagesRegex = new RegExp(usageRegex, `${usageRegex.flags}g`);

	return findUsageLines(entry, usageRegex).map((usage): UsageLine => {
		const start: number = lineStarts[usage.line - 1];
		const line: string = sql.slice(start, lineStarts[usage.line]);
		const columns: string[] = Array.from(line.matchAll(allUsagesRegex)).flatMap((match) => {
			const position: number = start + match.index;
			const span: ColumnSpan | undefined = spans
				.filter((candidate) => candidate.start <= position && position < candidate.end)
				.at(-1);

			return span ? [span.path] : [];
		});

		return { ...usage, ...(columns.length > 0 && { columns: [...new Set(columns)] }) };
	});
}

function findUsages(schema: Schema, name: string, caseSensitive: boolean): TableEntry[] {
	const usageRegex: RegExp = composeUsageRegex(name, caseSensitive);
	const isUnaffectedByFormatting: boolean = plainNameRegex.test(name);

	return [...schema.entries.values()]
		.filter((entry) =>
			isUnaffectedByFormatting
				? usageRegex.test(entry.table.createCommand)
				: findUsageLines(entry, usageRegex).length > 0,
		)
		.sort((a, b) => a.fullName.localeCompare(b.fullName));
}

function listThrough(reads: FlowEdge[], reader: string): string[] {
	const names: (string | undefined)[] = reads.filter(({ target }) => target === reader).map(({ through }) => through);

	return names.includes(undefined) ? [] : [...new Set(names.flatMap((name) => name ?? []))];
}

function listMatchedReads({ reads = [] }: UsageSearch, matches: UsageMatch[]): TableRead[] {
	const readers: ReadonlySet<string> = new Set(
		matches.filter(({ through }) => through !== undefined).map(({ table: name }) => name),
	);

	return reads
		.filter(({ target }) => readers.has(target))
		.map(({ source, target, through }) => ({ reader: target, table: source, through }));
}

function describeUsage(
	entry: TableEntry,
	{ name, uses, tableUses, reads, uncertain, possible }: UsageSearch,
	caseSensitive: boolean,
): UsageMatch {
	const reasons: string[] | undefined = possible?.get(entry.fullName);
	const through: string[] = listThrough(reads ?? [], entry.fullName);
	const usesTable: TableUse[] | undefined = tableUses?.get(entry.fullName);

	return {
		table: entry.fullName,
		engine: entry.table.engine,
		...describeCreation(entry),
		...uses?.get(entry.fullName),
		...(usesTable && { usesTable }),
		...(through.length > 0 && { through }),
		...(uncertain?.has(entry.fullName) && { uncertain: true }),
		...(reasons && { mayBeIncomplete: reasons }),
		lines: describeUsageLines(entry, composeUsageRegex(name, caseSensitive)),
	};
}

function listFieldsAtAnyDepth(column: NestedField): NestedField[] {
	return listFields(column).flatMap((field) => [field, ...listFieldsAtAnyDepth(field)]);
}

function findField(entry: TableEntry, name: string): NestedField | null {
	return (
		entry.columns
			.flatMap(listFieldsAtAnyDepth)
			.find((field) =>
				[field.name, `${entry.table.name}.${field.name}`, `${entry.fullName}.${field.name}`].includes(name),
			) ?? null
	);
}

function isEnumValue(entry: TableEntry, name: string): boolean {
	return entry.columns
		.flatMap((column) => [column, ...listFieldsAtAnyDepth(column)])
		.some((field) => parseEnumType(field.type)?.values.some((value) => [name, `'${name}'`].includes(value.name)));
}

function findQualifiedColumns(schema: Schema, name: string): ColumnRef[] {
	return [...schema.entries.values()].flatMap(({ fullName, table: { name: tableName }, columns }) =>
		columns
			.filter((column) => [tableName, fullName].some((qualifier) => `${qualifier}.${column.name}` === name))
			.map((column): ColumnRef => ({ table: fullName, column: column.name })),
	);
}

function searchColumnUsages(schema: Schema, columns: ColumnRef[], name: string, caseSensitive: boolean): UsageSearch {
	const owners: ReadonlySet<string> = new Set(columns.map((column) => column.table));
	const flow: ColumnFlow = loadColumnFlow(schema);
	const uses: ReadonlyMap<string, ColumnUse> = findColumnUses(flow.lineage, columns);
	const possible: ReadonlyMap<string, string[]> = findPossibleUses(flow, columns);
	const mentions: ReadonlySet<TableEntry> = new Set(findUsages(schema, name, caseSensitive));
	const sorted: TableEntry[] = [...schema.entries.values()].sort((a, b) => a.fullName.localeCompare(b.fullName));
	const written: ReadonlySet<string> = new Set(
		[...schema.entries.values()]
			.filter((entry) => owners.has(entry.fullName) && entry.kind === 'table')
			.map((entry) => entry.fullName),
	);
	const edges: FlowEdge[] = schema.model.getDataFlow();
	const reads: FlowEdge[] = edges.filter(({ source }) => owners.has(source));
	const linked: ReadonlySet<string> = new Set([
		...reads.map(({ target }) => target),
		...edges.filter(({ target }) => written.has(target)).map(({ source }) => source),
	]);
	const isCertain = ({ fullName }: TableEntry): boolean => owners.has(fullName) || uses.has(fullName);
	const read: TableEntry[] = [...owners].flatMap((owner) => schema.entries.get(owner) ?? []);
	const isLinked = (entry: TableEntry): boolean =>
		linked.has(entry.fullName) ||
		listUnreadable(entry.definition).length > 0 ||
		read.some((owner) => mayComputeNameOf(entry, owner));
	const isUncertain = (entry: TableEntry): boolean =>
		!isCertain(entry) && (possible.has(entry.fullName) || (mentions.has(entry) && isLinked(entry)));
	const uncertain: TableEntry[] = sorted.filter(isUncertain);
	const others: TableEntry[] = sorted.filter(
		(entry) => mentions.has(entry) && !isCertain(entry) && !isUncertain(entry),
	);

	return {
		name,
		searchedFor: name,
		note: `Followed the column ${columns.map((column) => `${column.table}.${column.column}`).join(', ')} itself, one step in each direction. For everything further away, use get_lineage with this column. The lines are those that contain "${name}": an object that reads the column with SELECT * can have none.`,
		matches: [...sorted.filter(isCertain), ...uncertain],
		uses,
		reads,
		uncertain: new Set(uncertain.map((entry) => entry.fullName)),
		possible,
		otherMentions: others.map((entry) => entry.fullName),
	};
}

function addTableUses(schema: Schema, owners: TableEntry[], search: UsageSearch): UsageSearch {
	if (owners.length === 0) {
		return search;
	}

	const names: ReadonlySet<string> = new Set(owners.map(({ fullName }) => fullName));
	const tableUses: ReadonlyMap<string, TableUse[]> = findTableUses(schema, owners);
	const users: TableEntry[] = [...tableUses.keys()]
		.flatMap((name) => schema.entries.get(name) ?? [])
		.sort((a, b) => a.fullName.localeCompare(b.fullName));
	const isLinked = ({ fullName }: TableEntry): boolean => names.has(fullName) || tableUses.has(fullName);

	return {
		...search,
		note: [
			search.note,
			`usesTable says how an object uses ${[...names].join(', ')} itself. An object without usesTable only contains the word, for example as the name of a column or of a WITH query.`,
		]
			.filter(Boolean)
			.join(' '),
		matches: [...owners, ...users, ...search.matches.filter((entry) => !isLinked(entry))],
		tableUses,
		reads: schema.model.getDataFlow().filter(({ source }) => names.has(source)),
	};
}

function describeOtherMentions(names: string[], limit: number): OtherMentions {
	return { total: names.length, tables: names.slice(0, limit) };
}

function searchUsages(schema: Schema, identifier: string, caseSensitive: boolean): UsageSearch {
	const name: string = withoutBackticks(identifier);
	const dot: number = name.lastIndexOf('.');

	if (dot <= 0 || dot === name.length - 1) {
		const owners: TableEntry[] = [...schema.entries.values()].filter((entry) => entry.table.name === name);

		return addTableUses(schema, owners, { name, matches: findUsages(schema, name, caseSensitive) });
	}

	const last: string = name.slice(dot + 1);
	const searchFor = (text: string, note: string): UsageSearch => {
		const asWritten: Set<string> = new Set(findUsages(schema, name, caseSensitive).map((entry) => entry.fullName));

		return {
			name: text,
			searchedFor: text,
			note,
			matches: findUsages(schema, text, caseSensitive).sort(
				(a, b) => Number(asWritten.has(b.fullName)) - Number(asWritten.has(a.fullName)),
			),
		};
	};
	const searchLast = (note: string): UsageSearch => searchFor(last, note);

	const owner: TableEntry | undefined = schema.entries.get(name);

	if (owner) {
		return addTableUses(
			schema,
			[owner],
			searchLast(
				`Searched for "${last}", because definitions can refer to a table without its database. Matches can include other objects with that name.`,
			),
		);
	}

	const columns: ColumnRef[] = findQualifiedColumns(schema, name);

	if (columns.length > 0) {
		return searchColumnUsages(schema, columns, last, caseSensitive);
	}

	const field: NestedField | undefined = [...schema.entries.values()].flatMap(
		(entry) => findField(entry, name) ?? [],
	)[0];

	if (field && fieldNumberRegex.test(last)) {
		return searchFor(
			field.name,
			`Searched for "${field.name}", because this field of a Tuple has no name. Usages written in another way, such as tupleElement(column, ${last}), are not found, and neither is the definition of the column itself.`,
		);
	}

	if (field) {
		return searchLast(
			`Searched for "${last}", because the definition of a Nested or Tuple column names its fields without their path. Matches can include other objects with that name.`,
		);
	}

	const isDottedColumn: boolean = [...schema.entries.values()].some((entry) =>
		entry.columns.some((column) => column.name === name),
	);

	if (isDottedColumn || [...schema.entries.values()].some((entry) => isEnumValue(entry, name))) {
		return { name, matches: findUsages(schema, name, caseSensitive) };
	}

	return searchLast(
		`No table or column is named exactly "${name}". Searched for "${last}" instead, because definitions can refer to a table or column without its qualifier, for example in the arguments of a Distributed table or the source of a dictionary. Matches can include other objects with that name.`,
	);
}

function describeOtherCase(schema: Schema, { name, matches }: UsageSearch, caseSensitive: boolean): string | null {
	return caseSensitive && matches.length === 0 && findUsages(schema, name, false).length > 0
		? `Nothing contains "${name}" written exactly like this, but some definitions contain it in another case. ClickHouse names are case-sensitive: use search to find the right spelling, or set caseSensitive to false to see these definitions.`
		: null;
}

function parseWords(query: string): string[] {
	const written: string[] = query.toLowerCase().split(/\s+/).filter(Boolean);
	const unquoted: string[] = written
		.map((word) => withoutBackticks(word).replace(/^['"]+|['"]+$/g, ''))
		.filter(Boolean);

	return unquoted.length > 0 ? unquoted : written;
}

function splitQualified(word: string): QualifiedName[] {
	return Array.from(word.matchAll(/\./g))
		.map(({ index }): QualifiedName => ({ table: word.slice(0, index), column: word.slice(index + 1) }))
		.filter(({ table: tableName, column }) => tableName !== '' && column !== '');
}

function composeQuery(entry: TableEntry, words: string[]): SearchQuery {
	const tableName: string = entry.table.name.toLowerCase();
	const fullName: string = entry.fullName.toLowerCase();
	const isInColumn = (column: string, word: string): boolean =>
		column.includes(word) ||
		splitQualified(word).some(
			(name) => (name.table.includes('.') ? fullName : tableName).includes(name.table) && column.includes(name.column),
		);
	const matchesName: NameMatcher = (column) => words.every((word) => isInColumn(column.toLowerCase(), word));

	return {
		matchesName,
		matchesValue: (value, column) => {
			const lowerValue: string = value.toLowerCase();

			return (
				words.every((word) => lowerValue.includes(word)) ||
				(!matchesName(column) &&
					words.every((word) => lowerValue.includes(word) || isInColumn(column.toLowerCase(), word)))
			);
		},
	};
}

function findMatchingColumns({ name, type }: NestedField, query: SearchQuery): MatchedColumn[] {
	const isNameMatch: boolean = query.matchesName(name);
	const matchedValues: string[] = (parseEnumType(type)?.values ?? [])
		.map((value) => value.name.slice(1, -1))
		.filter((value) => query.matchesValue(value, name));
	const fields: MatchedColumn[] = listFields({ name, type }).flatMap((field) =>
		findMatchingColumns(field, isNameMatch ? { ...query, matchesName: () => false } : query),
	);

	return isNameMatch || matchedValues.length > 0
		? [{ name, type, ...(matchedValues.length > 0 && { matchedValues }) }, ...fields]
		: fields;
}

function searchTable(entry: TableEntry, words: string[]): RankedMatch | null {
	const query: SearchQuery = composeQuery(entry, words);
	const matchedColumns: MatchedColumn[] = entry.columns.flatMap((column) => findMatchingColumns(column, query));
	const names: string[] = [entry.table.name.toLowerCase(), entry.fullName.toLowerCase()];
	const isTableMatch: boolean = words.every((word) => entry.fullName.toLowerCase().includes(word));
	const isColumnMatch: boolean = matchedColumns.some((column) => query.matchesName(column.name));
	const isQualifiedMatch: boolean =
		isColumnMatch && words.some((word) => splitQualified(word).some((name) => names.includes(name.table)));

	if (!isTableMatch && matchedColumns.length === 0) {
		return null;
	}

	return {
		rank: isTableMatch || isQualifiedMatch ? 0 : isColumnMatch ? 1 : 2,
		match: { table: entry.fullName, engine: entry.table.engine, ...describeCreation(entry), matchedColumns },
	};
}

function searchTables(schema: Schema, query: string): SearchMatch[] {
	const words: string[] = parseWords(query);

	return [...schema.entries.values()]
		.map((entry) => searchTable(entry, words))
		.filter((ranked) => ranked !== null)
		.sort((a, b) => a.rank - b.rank || a.match.table.localeCompare(b.match.table))
		.map(({ match }) => match);
}

function findStoringTable(
	schema: Schema,
	entry: TableEntry | undefined,
	seen: Set<string> = new Set(),
): TableEntry | null {
	if (!entry || seen.has(entry.fullName) || entry.kind !== 'table') {
		return null;
	}

	if (entry.table.engine !== 'Distributed' && entry.table.engine !== 'Buffer') {
		return entry;
	}

	const next: string | null = entry.definition.distributed?.localTable ?? entry.definition.bufferTarget;

	return next ? findStoringTable(schema, schema.entries.get(next), seen.add(entry.fullName)) : null;
}

function findStorage(schema: Schema, entry: TableEntry): TableEntry | null {
	if (entry.table.engine !== 'MaterializedView') {
		return null;
	}

	for (const edge of schema.edges) {
		if (edge.from !== entry.fullName || edge.type !== 'data') {
			continue;
		}

		const storage: TableEntry | null = findStoringTable(schema, schema.entries.get(edge.to));

		if (storage) {
			return storage;
		}
	}

	return null;
}

function findMissing(schema: Schema, entry: TableEntry): DescribedReference[] {
	return findUnresolved(schema, [entry.fullName]).filter((reference) => reference.reason === 'not_found');
}

function selectTables(schema: Schema, options: ListOptions): TableEntry[] {
	const needle: string = options.engine?.toLowerCase() ?? '';

	return [...schema.entries.values()]
		.filter((entry) => entry.table.engine.toLowerCase().includes(needle))
		.filter((entry) => !options.brokenReferences || findMissing(schema, entry).length > 0)
		.sort((a, b) => a.fullName.localeCompare(b.fullName));
}

function describeListed(schema: Schema, entry: TableEntry, options: ListOptions): ListedTable {
	return {
		table: entry.fullName,
		engine: entry.table.engine,
		...describeCreation(entry),
		...(options.brokenReferences && { unresolvedReferences: findMissing(schema, entry) }),
	};
}

async function describeListedStats(
	client: ClickHouseClient,
	schema: Schema,
	entry: TableEntry,
	stats: Map<string, TableStats>,
): Promise<Partial<ListedTable>> {
	const storage: TableEntry | null = findStorage(schema, entry);
	const size: TableStats | undefined = stats.get(entry.fullName);
	const refresh: RefreshStats | null | undefined = size?.refresh;

	return {
		...(size?.rows != null && { rows: size.rows }),
		...(size?.bytesOnDisk != null && { bytesOnDisk: size.bytesOnDisk }),
		...(storage && { storedIn: storage.fullName }),
		...(refresh && {
			refresh: {
				status: refresh.status,
				lastSuccess: refresh.lastSuccess,
				error: await describeRefreshError(client, refresh.exception),
			},
		}),
	};
}

function sortBySize(entries: TableEntry[], stats: Map<string, TableStats>, sortBy: SortBy): TableEntry[] {
	if (sortBy === 'name') {
		return entries;
	}

	const valueOf = (entry: TableEntry): number => {
		const size: TableStats | undefined = stats.get(entry.fullName);

		return (sortBy === 'rows' ? size?.rows : size?.bytesOnDisk) ?? -1;
	};

	return [...entries].sort((a, b) => valueOf(b) - valueOf(a));
}

function describeLinks(schema: Schema, page: TableEntry[], options: ListOptions): DatabaseLinks {
	if (!options.links) {
		return {};
	}

	const names: ReadonlySet<string> = new Set(page.map(({ fullName }) => fullName));
	const links: Edge[] = schema.edges.filter(({ from, to }) => names.has(from) || names.has(to));

	return {
		...describeThrough(links.map(toRead)),
		links,
		cycles: listCycles(schema),
	};
}

async function listTables(connectionName: string, options: ListOptions): Promise<object> {
	return withConnection(connectionName, async (client, databases) => {
		const schema: Schema = await readSchema(connectionName, client, databases);
		const selected: TableEntry[] = selectTables(schema, options);
		const pageOf = (entries: TableEntry[]): TableEntry[] =>
			entries.slice(options.offset, options.offset + options.limit);

		if (!options.stats && options.sortBy === 'name') {
			const listed: TableEntry[] = pageOf(selected);

			return {
				total: selected.length,
				tables: listed.map((entry) => describeListed(schema, entry, options)),
				...describeLinks(schema, listed, options),
			};
		}

		const { tables: stats, refreshAvailable }: AllTableStats = await loadAllTableStats(client, databases);
		const serverTime: string | null = await loadServerTime(client);
		const page: TableEntry[] = pageOf(sortBySize(selected, stats, options.sortBy));

		return {
			total: selected.length,
			serverTime,
			...(!refreshAvailable && {
				note: 'The refresh state could not be read from system.view_refreshes, so this says nothing about whether refreshes are failing.',
			}),
			tables: await Promise.all(
				page.map(async (entry) => ({
					...describeListed(schema, entry, options),
					...(await describeListedStats(client, schema, entry, stats)),
				})),
			),
			...describeLinks(schema, page, options),
		};
	});
}

async function describeStorage(
	client: ClickHouseClient,
	databases: string[],
	storage: TableEntry | null,
): Promise<object | null> {
	if (!storage) {
		return null;
	}

	const stats: TableStats | null = await loadTableStats(client, databases, storage.fullName);

	if (!stats) {
		return null;
	}

	const { refresh: _refresh, ...size } = stats;

	return { table: storage.fullName, engine: storage.table.engine, ...size };
}

async function getStats(connectionName: string, name: string): Promise<object> {
	return withConnection(connectionName, async (client, databases) => {
		const schema: Schema = await readSchema(connectionName, client, databases);
		const entry: TableEntry = resolveTable(schema, name);
		const refreshErrors: unknown[] = [];
		const stats: TableStats | null = await loadTableStats(client, databases, entry.fullName, (error) => {
			console.error('MCP: failed to read system.view_refreshes:', error);
			refreshErrors.push(error);
		});

		if (!stats) {
			throw new ToolError(`No stats are available for "${entry.fullName}".`);
		}

		const storedIn: object | null = await describeStorage(client, databases, findStorage(schema, entry));

		return {
			table: entry.fullName,
			engine: entry.table.engine,
			...describeCreation(entry),
			serverTime: await loadServerTime(client),
			...(await describeStats(client, stats)),
			...(storedIn && { storedIn }),
			...(refreshErrors.length > 0 &&
				entry.kind === 'refreshable-materialized-view' && {
					refreshNote:
						'The refresh state could not be read from system.view_refreshes, so this says nothing about whether the refresh is failing.',
				}),
			note: 'Read from the system tables of the one server this connection points at: on a cluster, other shards are not included. A materialized view stores its data in another table, described in storedIn. If the view writes through a Distributed or a Buffer table, that is the table behind it. null means not available for this engine. Times are in UTC. Error messages are withheld because they can contain row values.',
		};
	});
}

async function compare(from: string, to: string, name: string | undefined, limit: number): Promise<object> {
	const [base, target]: [SchemaSide, SchemaSide] = await Promise.all([
		withConnection(from, readSide),
		withConnection(to, readSide),
	]);

	const result: SchemaDiffResult = compareSchemas(base, target, {
		ignoreReplication: false,
	});

	if (!result.ok) {
		throw new ToolError(result.error);
	}

	warnAboutPartlyRead(
		from,
		result.diff.objects.flatMap((object) => object.base ?? []),
	);
	warnAboutPartlyRead(
		to,
		result.diff.objects.flatMap((object) => object.target ?? []),
	);

	if (name === undefined) {
		return { from, to, ...summarizeDiff(result.diff, limit) };
	}

	const exact: ObjectDiff[] = findObject(result.diff, name);
	const matches: ObjectDiff[] = exact.length > 0 ? exact : findObject(result.diff, withoutBackticks(name));

	if (matches.length === 0) {
		throw new ToolError(
			`"${name}" was not found in "${from}" or in "${to}". It may not exist, or be in a database these connections do not cover. Use search on either connection to find tables by name, or compare without "table" to list what differs.`,
		);
	}

	if (matches.length > 1) {
		throw new ToolError(`"${name}" is ambiguous. Use one of: ${matches.map((object) => object.key).join(', ')}`);
	}

	return { from, to, ...detailDiff(result.diff, matches[0]) };
}

async function respond(produce: () => object | Promise<object>): Promise<CallToolResult> {
	try {
		return { content: [{ type: 'text', text: JSON.stringify(await produce()) }] };
	} catch (error) {
		if (!(error instanceof ToolError)) {
			console.error('MCP: tool failed:', error);
		}

		const message: string = error instanceof ToolError ? error.message : 'Unexpected error. See the server logs.';

		return { isError: true, content: [{ type: 'text', text: message }] };
	}
}

export function createChFlowMcpServer(): McpServer {
	const server = new McpServer({ name: 'ch-flow', version }, { instructions: composeInstructions() });

	server.registerTool(
		'list_databases',
		{
			description: 'List the configured ClickHouse connections and the databases each one covers.',
			inputSchema: z.object({}),
			annotations,
		},
		() =>
			respond(() => ({
				connections: [...getDatabaseConfigs()].map(([name, config]) => ({
					connection: name,
					databases: config.targetDatabases,
				})),
			})),
	);

	server.registerTool(
		'list_tables',
		{
			description:
				'List the tables, views and dictionaries of a connection with their engines. createdBy marks a table that ClickHouse created to keep the rows of a materialized view or of a TimeSeries table, and names that object. Answers questions about a whole database in one call: "stats" for row counts, sizes and failing refreshes, "sortBy" for the biggest tables, "brokenReferences" for objects that refer to something that no longer exists, "links" for what reads and writes what, and for cycles. Use offset to page through a large database.',
			inputSchema: z.object({
				connection,
				engine: z
					.string()
					.trim()
					.min(1)
					.optional()
					.describe('Keep only engines containing this text, case-insensitive. For example "MergeTree" or "View".'),
				stats: z
					.boolean()
					.default(false)
					.describe(
						'Add rows and bytes on disk (for in-memory engines such as Set or Memory, bytes in memory), and for refreshable materialized views the refresh status and the code of the last error. A materialized view has no size of its own: storedIn names the table that holds its data.',
					),
				sortBy: z
					.enum(['name', 'rows', 'size'])
					.default('name')
					.describe('"rows" and "size" (bytes on disk) sort largest first and include stats'),
				brokenReferences: z
					.boolean()
					.default(false)
					.describe('Keep only objects whose definition refers to something missing from a covered database'),
				links: z
					.boolean()
					.default(false)
					.describe(
						'Add links, which are all direct links of the listed objects, and cycles. A link goes from where the data comes from to what reads or receives it. Its type is "data" (read in FROM, loaded by a dictionary, or written into the target), "join" (read through JOIN, IN or a dictionary lookup), "distributed" (a Distributed table and its local table) or "refresh" (the second view waits for the first through DEPENDS ON, no data flows). "through" marks a reader that gets the rows of this table although its definition names another object: throughNote explains it. cycles are all groups of objects of this connection that feed each other. An empty cycles means that none was found. With engine "Dictionary", links show what reads each dictionary.',
					),
				limit: z.number().int().min(1).max(1000).default(200),
				offset: z.number().int().min(0).default(0),
			}),
			annotations,
		},
		({ connection: connectionName, ...options }) => respond(() => listTables(connectionName, options)),
	);

	server.registerTool(
		'search',
		{
			description:
				'Find tables, views and dictionaries by their name, by the name of one of their columns or by the values of an Enum column. Ignores case, and returns the names as they are written in ClickHouse. A column found by its Enum values lists them in matchedValues; without matchedValues, it was found by its name. Tables found only by Enum values come last. Fields of Nested and Tuple columns are matched by their path, such as orders.items.sku, and returned with the type they are declared with. Fields of a Tuple without names are numbered from 1, such as point.1. When a column itself matches, its fields are not listed separately: they are in its type. Does not look inside definitions: to find what uses a column or an Enum value, use find_usages.',
			inputSchema: z.object({
				connection,
				query: z
					.string()
					.trim()
					.min(1)
					.describe(
						'Part of a name or of an Enum value. Several words match names that contain all of them: "page views" finds stats_page_views. They can also be split between a column and its Enum value: "status paid" finds the value paid of a status column. A column can be written with its table, as in "orders.status".',
					),
				limit: z.number().int().min(1).max(500).default(50),
			}),
			annotations,
		},
		(args) =>
			respond(async () => {
				const matches: SearchMatch[] = searchTables(await loadSchema(args.connection), args.query);

				return { total: matches.length, matches: matches.slice(0, args.limit) };
			}),
	);

	server.registerTool(
		'find_usages',
		{
			description:
				'Find what uses a column, a table or any other name, with the matching lines of the definitions. Use it before renaming or dropping something. The result depends on how the identifier is written. 1. A column with its table, such as "orders.amount": the objects that really use this column, one step away, also through SELECT *. madeFromIt lists their columns that take their value from it, feedsIt their columns that are written into it, and affectsRows tells how it chooses or orders their rows ("filter", "join", "multiply" for ARRAY JOIN, "group", "sort"). 2. The name of a table: usesTable tells how an object uses this table. It "reads" it, "joins" it (also IN and dictionary lookups), "writes" into it, "distributes" it (a Distributed table), "waits_for" it (DEPENDS ON), or "may_read" it, for example with merge(). An object without usesTable only contains the same word. 3. Anything else, such as a column without its table, an Enum value or a field of a Nested or Tuple column: every definition that contains the word, which can also mean something unrelated there. A path to a field that is not a column of its own, and a qualified name that is not known, are searched by their last part, and searchedFor says so. An object that reads with SELECT * uses columns without naming them and does not match: check get_lineage as well. Words match only as a whole, and with the exact case unless caseSensitive is false: id and ID are two columns. columns in a line tells which columns, or fields of a Nested or Tuple column, the definition on that line belongs to. through marks an object whose definition does not read the table itself, but names these materialized views, Buffer or Distributed tables, which return its rows. For a column with its table, uncertain marks an object that reads from or writes to the table and contains the name, but where no use of this column was found. It is usually a column of another table, but it can also be one that a subquery reads and nothing uses, so look at the lines. uncertain also marks an object that may use the column in a way that ch-flow cannot follow, such as a view with untuple() or merge(), a dictGet() or joinGet() that computes the name of its table, a Merge or Alias table, or a dictionary that loads from another server. mayBeIncomplete of a match then says why, and its lines can be empty. A match without uncertain can have it too: it uses the column, and may use it in more places. Not found and not reported: a column that only SELECT * inside a UNION in a subquery reads, as in SELECT id FROM (SELECT * FROM a UNION ALL SELECT * FROM b), although dropping it from one of the tables breaks that query. otherMentions names objects that contain the name, but have no link to the table and no way to use it that ch-flow knows.',
			inputSchema: z.object({
				connection,
				identifier: z.string().trim().min(1).describe('Column, table or other name, or an Enum value, to look for'),
				caseSensitive: z
					.boolean()
					.default(true)
					.describe(
						'ClickHouse names are case-sensitive, so keep the default when you know how the name is written. With false, lines that contain the name in another case match too, and they can belong to another column. It changes only this search for words: a column written with its table, such as "orders.amount", is always followed by its exact name.',
					),
				limit: z.number().int().min(1).max(500).default(50),
			}),
			annotations,
		},
		(args) =>
			respond(async () => {
				const schema: Schema = await loadSchema(args.connection);
				const search: UsageSearch = searchUsages(schema, args.identifier, args.caseSensitive);
				const { searchedFor, matches, otherMentions = [] }: UsageSearch = search;
				const note: string = [search.note, describeOtherCase(schema, search, args.caseSensitive)]
					.filter(Boolean)
					.join(' ');
				const described: UsageMatch[] = matches
					.slice(0, args.limit)
					.map((entry) => describeUsage(entry, search, args.caseSensitive));

				return {
					...(searchedFor !== undefined && { searchedFor }),
					...(note && { note }),
					...describeThrough(listMatchedReads(search, described)),
					total: matches.length,
					matches: described,
					...(otherMentions.length > 0 && { otherMentions: describeOtherMentions(otherMentions, args.limit) }),
				};
			}),
	);

	server.registerTool(
		'get_table',
		{
			description: `Get the definition of a table, view or dictionary: engine, columns, CREATE statement, and its direct links: readsFrom lists the objects it gets data from or waits for, and feeds those that get data from it or wait for it. A refreshable materialized view also has its schedule and DEPENDS ON list in refresh. A view that needs values, such as {since:Date}, lists them in parameters: read it with SELECT ... FROM view(since = '2024-01-01'). Types of links: ${linkTypes} ${unresolvedReferences}`,
			inputSchema: z.object({ connection, table }),
			annotations,
		},
		(args) =>
			respond(async () => {
				const schema: Schema = await loadSchema(args.connection);

				return describeTable(schema, resolveTable(schema, args.table));
			}),
	);

	server.registerTool(
		'get_lineage',
		{
			description: `Trace the data lineage of a table transitively: upstream is where its data comes from, downstream is what depends on it (use downstream for impact analysis before changing or dropping a table or column). With "column", one column is traced instead, see there. A large result is paged: totalTables is the full count and nextOffset is present when there is more. truncated means the depth limit cut the trace short. cyclic is true when a traced table, the start table included, is on a cycle: tables that feed each other, such as a Distributed table and a materialized view that copies its local table into it, or a dictionary and the view that fills its source table. cycles then lists each such group in full, even the members the depth limit or paging left out. A table on a cycle is both upstream and downstream of itself: the start table is not repeated in tables, but the edges that lead back to it are listed. Types of edges: ${linkTypes} Along a "refresh" edge, upstream lists the view that is waited for but does not continue into its sources. ${returnedTables} ${unresolvedReferences} ${possibleReaders}`,
			inputSchema: z.object({
				connection,
				table,
				column: z.string().trim().min(1).optional().describe(columnLineage),
				direction: z.enum(['upstream', 'downstream', 'both']).default('both'),
				definitions: z
					.boolean()
					.default(false)
					.describe(
						'Add the query of each listed view, materialized view and dictionary, to see conditions and calculations without get_table for each of them',
					),
				depth: z.number().int().min(1).optional().describe('Maximum number of hops. Unlimited when omitted.'),
				limit: z
					.number()
					.int()
					.min(1)
					.max(1000)
					.default(100)
					.describe(
						'Maximum number of tables, or of columns with "column", returned per direction, closest first, with the edges that lead to them',
					),
				offset: z.number().int().min(0).default(0).describe('The nextOffset of a previous response, for the rest'),
			}),
			annotations,
		},
		(args) =>
			respond(async () => {
				const schema: Schema = await loadSchema(args.connection);
				const entry: TableEntry = resolveTable(schema, args.table);
				const options: TraceOptions = {
					depth: args.depth,
					page: { limit: args.limit, offset: args.offset },
					definitions: args.definitions,
				};
				const directions: TraceDirection[] = args.direction === 'both' ? ['upstream', 'downstream'] : [args.direction];

				return args.column === undefined
					? describeTableLineage(schema, entry, directions, options)
					: describeColumnLineage(schema, entry, args.column, directions, options);
			}),
	);

	server.registerTool(
		'get_table_stats',
		{
			description:
				'Get the number of rows and the size of a table (bytes, parts, partitions). lastModified is when its data parts last changed: merges and mutations change it too, so the last insert can be older. A materialized view has no rows of its own: storedIn names the table that holds them, with the stats of that whole table, including rows that other objects wrote there. To see how much one source adds, look at the stats of the source table. A refreshable materialized view also has its refresh state: status, last success, next run and the code of the last error. serverTime is the current time on the server, to judge how old the other times are. Useful to see if a table stopped getting data, or why a refreshable materialized view is out of date. For many tables at once, use list_tables with stats.',
			inputSchema: z.object({ connection, table }),
			annotations,
		},
		(args) => respond(() => getStats(args.connection, args.table)),
	);

	server.registerTool(
		'compare',
		{
			description:
				'Compare the schemas of two connections, such as dev and prod. Without "table", returns which tables, views and dictionaries differ and which links between them, with the old and new types of changed columns and the old and new keys. With "table", returns the column changes and both CREATE statements of that object. A table that ClickHouse created for a materialized view or a TimeSeries table has the UUID of that object in its name, so it is listed with the name of the object instead, such as .inner_id.daily_mv. "added" exists only in "to" and "removed" exists only in "from", so a migration that makes "from" look like "to" creates what is added and drops what is removed. "environment_only" objects differ only in values that usually depend on the deployment, such as hosts, cluster names or credentials.',
			inputSchema: z.object({
				from: z.string().describe('Connection name of the current state'),
				to: z.string().describe('Connection name of the state to compare it with'),
				table: z.string().optional().describe('Name of one object, as returned by a compare without "table"'),
				limit: z
					.number()
					.int()
					.min(1)
					.max(500)
					.default(100)
					.describe('Maximum number of objects and of dependencies listed'),
			}),
			annotations,
		},
		(args) => respond(() => compare(args.from, args.to, args.table, args.limit)),
	);

	return server;
}
