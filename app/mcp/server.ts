import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { version } from '@/package.json';
import { getDatabaseConfigs, type DatabaseConfig } from '@/app/config';
import { createClient, type ClickHouseClient } from '@/app/db';
import { describeDatabaseError } from '@/app/db/errors';
import { loadTableStats, type ChTableStats } from '@/app/db/stats';
import { getTables, type ChTable } from '@/app/db/tables';
import { getColumns, type ChColumn } from '@/app/db/columns';
import { ChModel, type TableEntry, type UnresolvedReference } from '@/app/schema/ChModel';
import { compareSchemas, type ObjectDiff, type SchemaDiffResult, type SchemaSide } from '@/app/schema/ChDiff';
import { detailDiff, findObject, summarizeDiff } from './compare';
import { getEdges, walk, type Edge, type EdgeType, type Walk } from './lineage';
import { describeStats } from './stats';

type Schema = {
	databases: string[];
	entries: Map<string, TableEntry>;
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

type Neighbor = {
	table: string;
	type: EdgeType;
};

type LineageTable = {
	table: string;
	engine: string;
	depth: number;
};

type LineageSide = {
	tables: LineageTable[];
	edges: Edge[];
	truncated: boolean;
	unresolvedReferences?: DescribedReference[];
};

type UsageLine = {
	line: number;
	text: string;
};

type UsageMatch = {
	table: string;
	engine: string;
	lines: UsageLine[];
};

type ListedTable = {
	table: string;
	engine: string;
};

type SearchMatch = {
	table: string;
	engine: string;
	matchedColumns: { name: string; type: string }[];
};

class ToolError extends Error {}

const instructions = `ch-flow exposes the schema, data lineage and table stats of ClickHouse databases: tables, views, materialized views and dictionaries, and how data flows between them. It is read-only and never returns table rows.
Start with list_databases to get the connection names. Use list_tables to see what a database contains, search to find a table by name, get_table for its definition, and get_lineage to trace where its data comes from or what depends on it. Before renaming or dropping a column or table, use find_usages: search only matches names and does not look inside definitions. Use get_table_stats for size and freshness, and compare to see how the schemas of two connections differ.
Lineage is inferred by parsing CREATE statements. It can miss dependencies, so never present an empty result as proof that a table or column is unused.`;

const edgeTypes =
	'Edge types: "data" is a main source or a materialized view writing to its target, "join" is read through JOIN, IN or a dictionary lookup, "distributed" links a Distributed table and its local table.';

const unresolvedReferences =
	'unresolvedReferences lists objects that a definition refers to but that could not be linked: "not_found" means it is missing from a covered database (dropped, or not visible to the database user), "database_not_covered" means it is in a database outside this connection.';

const connection = z.string().describe('Connection name, as returned by list_databases');
const table = z.string().describe('Table, view or dictionary, as "database.name" or just "name" if unambiguous');

const annotations = { readOnlyHint: true, openWorldHint: false };

const internalTableName = /^(?:\.tmp)?\.inner(?:_id)?\./;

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
	const tables: ChTable[] = await getTables(client, databases);
	const columns: ChColumn[] = await getColumns(client, databases);

	return { databases, tables, columns };
}

function toSchema({ databases, tables, columns }: SchemaSide): Schema {
	const model = new ChModel(tables, columns, true, true);

	return {
		databases,
		entries: new Map(model.getTables((entry): [string, TableEntry] => [entry.fullName, entry])),
		edges: getEdges(model),
		unresolved: model.getUnresolvedReferences(),
	};
}

async function loadSchema(connectionName: string): Promise<Schema> {
	return toSchema(await withConnection(connectionName, readSide));
}

function resolveTable(schema: Schema, name: string): TableEntry {
	const exact: TableEntry | undefined = schema.entries.get(name);

	if (exact) {
		return exact;
	}

	const candidates: TableEntry[] = [...schema.entries.values()].filter((entry) => entry.table.name === name);

	if (candidates.length === 1) {
		return candidates[0];
	}

	if (candidates.length > 1) {
		throw new ToolError(`"${name}" is ambiguous. Use one of: ${candidates.map((e) => e.fullName).join(', ')}`);
	}

	throw new ToolError(
		`"${name}" was not found in ${schema.databases.join(', ')}. It may not exist, or be in a database this connection does not cover. Use search to find tables.`,
	);
}

function caveat(schema: Schema): string {
	return `Inferred from the CREATE statements of objects in ${schema.databases.join(', ')}. It can miss dependencies, and does not see other databases, application queries, dashboards or external jobs. No result is not proof that nothing depends on a table.`;
}

function findUnresolved(
	schema: Schema,
	names: string[],
	direction?: UnresolvedReference['direction'],
): DescribedReference[] {
	const wanted: Set<string> = new Set(names);

	return schema.unresolved
		.filter((item) => wanted.has(item.table) && (direction === undefined || item.direction === direction))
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

function describeTable(schema: Schema, entry: TableEntry): object {
	const { table: info, fullName } = entry;
	const unresolved: DescribedReference[] = findUnresolved(schema, [fullName]);

	return {
		table: fullName,
		kind: entry.kind,
		engine: info.engineFull || info.engine,
		...(entry.kind === 'refreshable-materialized-view' && { refresh: entry.refresh }),
		columns: entry.columns.map(({ name, type, defaultKind, defaultExpression }) => ({
			name,
			type,
			...(defaultKind && { default: `${defaultKind} ${defaultExpression}`.trim() }),
		})),
		createQuery: info.createCommand,
		readsFrom: schema.edges
			.filter((edge) => edge.to === fullName)
			.map((edge): Neighbor => ({ table: edge.from, type: edge.type })),
		feeds: schema.edges
			.filter((edge) => edge.from === fullName)
			.map((edge): Neighbor => ({ table: edge.to, type: edge.type })),
		...(unresolved.length > 0 && { unresolvedReferences: unresolved }),
		lineageCaveat: caveat(schema),
	};
}

function describeWalk(
	schema: Schema,
	start: string,
	result: Walk,
	direction: UnresolvedReference['direction'],
): LineageSide {
	const names: string[] = [start, ...result.tables.map((reached) => reached.table)];
	const unresolved: DescribedReference[] = findUnresolved(schema, names, direction);

	return {
		...result,
		tables: result.tables.map(({ table: name, depth }) => ({
			table: name,
			engine: schema.entries.get(name)?.table.engine ?? '',
			depth,
		})),
		...(unresolved.length > 0 && { unresolvedReferences: unresolved }),
	};
}

function findUsages(schema: Schema, identifier: string): UsageMatch[] {
	const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu');

	return [...schema.entries.values()]
		.map((entry) => ({
			table: entry.fullName,
			engine: entry.table.engine,
			lines: entry.table.createCommand
				.split('\n')
				.map((text, index): UsageLine => ({ line: index + 1, text: text.trim() }))
				.filter(({ text }) => pattern.test(text)),
		}))
		.filter((match) => match.lines.length > 0)
		.sort((a, b) => a.table.localeCompare(b.table));
}

function searchTables(schema: Schema, query: string): SearchMatch[] {
	const needle = query.trim().toLowerCase();

	return [...schema.entries.values()]
		.map((entry) => ({
			nameMatches: entry.fullName.toLowerCase().includes(needle),
			match: {
				table: entry.fullName,
				engine: entry.table.engine,
				matchedColumns: entry.columns
					.filter((column) => column.name.toLowerCase().includes(needle))
					.map(({ name, type }) => ({ name, type })),
			},
		}))
		.filter(({ nameMatches, match }) => nameMatches || match.matchedColumns.length > 0)
		.sort((a, b) => Number(b.nameMatches) - Number(a.nameMatches) || a.match.table.localeCompare(b.match.table))
		.map(({ match }) => match);
}

function listTables(schema: Schema, engine: string | undefined): ListedTable[] {
	const needle: string = engine?.toLowerCase() ?? '';

	return [...schema.entries.values()]
		.filter((entry) => !internalTableName.test(entry.table.name))
		.filter((entry) => entry.table.engine.toLowerCase().includes(needle))
		.map((entry) => ({ table: entry.fullName, engine: entry.table.engine }))
		.sort((a, b) => a.table.localeCompare(b.table));
}

async function getStats(connectionName: string, name: string): Promise<object> {
	return withConnection(connectionName, async (client, databases) => {
		const entry: TableEntry = resolveTable(toSchema(await readSide(client, databases)), name);
		const stats: ChTableStats | null = await loadTableStats(client, databases, entry.fullName);

		if (!stats) {
			throw new ToolError(`No stats are available for "${entry.fullName}".`);
		}

		return {
			table: entry.fullName,
			engine: entry.table.engine,
			...(await describeStats(client, stats)),
			note: 'Read from the system tables of the one server this connection points at: on a cluster, other shards are not included. null means not available for this engine. Times are in UTC. Error messages are withheld because they can contain row values.',
		};
	});
}

async function compare(from: string, to: string, name: string | undefined, limit: number): Promise<object> {
	const [base, target]: [SchemaSide, SchemaSide] = await Promise.all([
		withConnection(from, readSide),
		withConnection(to, readSide),
	]);

	const result: SchemaDiffResult = compareSchemas(base, target, {
		respectJoins: true,
		linkDistributed: true,
		ignoreReplication: false,
	});

	if (!result.ok) {
		throw new ToolError(result.error);
	}

	if (name === undefined) {
		return { from, to, ...summarizeDiff(result.diff, limit) };
	}

	const matches: ObjectDiff[] = findObject(result.diff, name);

	if (matches.length === 0) {
		throw new ToolError(`"${name}" was not found in "${from}" or in "${to}".`);
	}

	if (matches.length > 1) {
		throw new ToolError(`"${name}" is ambiguous. Use one of: ${matches.map((object) => object.key).join(', ')}`);
	}

	return { from, to, ...detailDiff(result.diff, matches[0]) };
}

async function respond(produce: () => object | Promise<object>): Promise<CallToolResult> {
	try {
		return { content: [{ type: 'text', text: JSON.stringify(await produce(), null, 1) }] };
	} catch (error) {
		if (!(error instanceof ToolError)) {
			console.error('MCP: tool failed:', error);
		}

		const message: string = error instanceof ToolError ? error.message : 'Unexpected error. See the server logs.';

		return { isError: true, content: [{ type: 'text', text: message }] };
	}
}

export function createChFlowMcpServer(): McpServer {
	const server = new McpServer({ name: 'ch-flow', version }, { instructions });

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
				'List the tables, views and dictionaries of a connection with their engines, sorted by name. The internal storage tables of materialized views are left out. Use offset to page through a large database.',
			inputSchema: z.object({
				connection,
				engine: z
					.string()
					.trim()
					.min(1)
					.optional()
					.describe('Keep only engines containing this text, case-insensitive. For example "MergeTree" or "View".'),
				limit: z.number().int().min(1).max(1000).default(200),
				offset: z.number().int().min(0).default(0),
			}),
			annotations,
		},
		(args) =>
			respond(async () => {
				const tables: ListedTable[] = listTables(await loadSchema(args.connection), args.engine);

				return { total: tables.length, tables: tables.slice(args.offset, args.offset + args.limit) };
			}),
	);

	server.registerTool(
		'search',
		{
			description:
				'Find tables, views and dictionaries whose name, or the name of one of their columns, contains the query (case-insensitive). Matches names only: to find what uses a column, use find_usages.',
			inputSchema: z.object({
				connection,
				query: z.string().trim().min(1),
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
				'Find every table, view and dictionary whose CREATE statement mentions an identifier, such as a column or table name, with the matching lines. Use it before renaming or dropping something. Matches whole words, case-insensitively, so results can include unrelated objects that use the same name. An object that reads with SELECT * uses columns without naming them and will not match: check get_lineage as well.',
			inputSchema: z.object({
				connection,
				identifier: z.string().trim().min(1).describe('Column, table or other name to look for'),
				limit: z.number().int().min(1).max(500).default(50),
			}),
			annotations,
		},
		(args) =>
			respond(async () => {
				const matches: UsageMatch[] = findUsages(await loadSchema(args.connection), args.identifier);

				return { total: matches.length, matches: matches.slice(0, args.limit) };
			}),
	);

	server.registerTool(
		'get_table',
		{
			description: `Get the definition of a table, view or dictionary: engine, columns, CREATE statement, and the objects it directly reads from and feeds. ${edgeTypes} ${unresolvedReferences}`,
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
			description: `Trace the data lineage of a table transitively: upstream is where its data comes from, downstream is what depends on it (use downstream for impact analysis before changing or dropping a table or column). Lineage is per table, not per column: read the definitions of the returned views to see which columns they use. ${edgeTypes} ${unresolvedReferences}`,
			inputSchema: z.object({
				connection,
				table,
				direction: z.enum(['upstream', 'downstream', 'both']).default('both'),
				depth: z.number().int().min(1).optional().describe('Maximum number of hops. Unlimited when omitted.'),
			}),
			annotations,
		},
		(args) =>
			respond(async () => {
				const schema: Schema = await loadSchema(args.connection);
				const { fullName } = resolveTable(schema, args.table);

				return {
					table: fullName,
					...(args.direction !== 'downstream' && {
						upstream: describeWalk(schema, fullName, walk(schema.edges, fullName, 'upstream', args.depth), 'reads'),
					}),
					...(args.direction !== 'upstream' && {
						downstream: describeWalk(
							schema,
							fullName,
							walk(schema.edges, fullName, 'downstream', args.depth),
							'writes',
						),
					}),
					lineageCaveat: caveat(schema),
				};
			}),
	);

	server.registerTool(
		'get_table_stats',
		{
			description:
				'Get the current size of a table (rows, bytes, parts, partitions, last modification) and, for a refreshable materialized view, its refresh state: status, last success, next run and the code of the last error. Useful for questions like why a table is stale.',
			inputSchema: z.object({ connection, table }),
			annotations,
		},
		(args) => respond(() => getStats(args.connection, args.table)),
	);

	server.registerTool(
		'compare',
		{
			description:
				'Compare the schemas of two connections, such as dev and prod. Without "table", returns which objects and dependencies differ. With "table", returns the column changes and both CREATE statements of that object. "added" exists only in "to" and "removed" exists only in "from", so a migration that makes "from" look like "to" creates what is added and drops what is removed. "environment_only" objects differ only in values that usually depend on the deployment, such as hosts, cluster names or credentials.',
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
