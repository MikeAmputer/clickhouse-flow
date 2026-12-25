import type { ChConnectionSettings } from '@/app/db';
import type { ChColumn } from '@/app/db/columns';
import type { ChModel, RefreshableMaterializedViewEntry, TableEntry } from '@/app/schema/ChModel';
import { extractProjections } from '@/app/schema/ChProjection';
import { blankQuoted } from '@/app/schema/ChQuoting';
import {
	findBufferTarget,
	findDictionarySource,
	findDictionarySourceQuery,
	findDistributedLocalTable,
	findJoinGetDatabases,
	listClickHouseSourceParameters,
	loadsFromAnotherServer,
	serverDefaultDatabase,
	type SourceParameter,
} from '@/app/schema/ChReferences';
import {
	composeLocalEngine,
	extractColumnList,
	isolateColumnList,
	mentionsName,
	quoteIdentifier,
	quoteString,
	quoteTable,
	renameTables,
	rewriteDictionary,
	type QualifiedName,
	type ColumnListElement,
	type RenamedSql,
	type ReplacedElement,
} from './rewrite';
import {
	findDictionaryLayout,
	findDictionaryLifetime,
	findDictionarySourceType,
	type DictionaryLifetime,
} from './dictionaries';
import { composeSandboxName, type SandboxKind } from './names';
import {
	findDownstream,
	findViewTarget,
	isQueueEngine,
	isViewRole,
	type SandboxRole,
	type SandboxSelection,
} from './selection';

export type SandboxTarget = {
	id: string;
	database: string;
	connectionSettings: ChConnectionSettings;
	supportsRowIds: boolean;
	supportsProjectionDeletes: boolean;
	replaceLogTables: boolean;
	replaceMemoryTables: boolean;
	reservesTableNameColumns: boolean;
};

export type SandboxStep = {
	object: string;
	kind: SandboxKind;
	name: string;
	statement: string;
	requires: string[];
	writesTo?: string;
};

export type SandboxPlan = {
	steps: SandboxStep[];
	problems: Map<string, string>;
	notes: Map<string, string>;
	warnings: Set<string>;
	engines: Map<string, string>;
};

export type TriggerLink = [table: string, view: string];

type PlanContext = {
	model: ChModel;
	target: SandboxTarget;
	selection: SandboxSelection;
	renames: ReadonlyMap<string, QualifiedName>;
	columnNames: ReadonlySet<string>;
	queries: ReadonlyMap<string, string>;
	plan: SandboxPlan;
};

type StepDraft = Omit<SandboxStep, 'name' | 'statement'> & {
	statement: (name: string) => string;
};

type VirtualColumn = {
	name: string;
	definition: string;
};

type SourceLocation = {
	parameters: string[];
	requires: string[];
};

type DictionarySource = (SourceLocation & { kind: 'copy'; origin: string }) | { kind: 'stand-in'; reason: string };

type StandInUsage = {
	isRead: boolean;
	isWritten: boolean;
};

const rowIdSettings: Readonly<Record<string, string>> = {
	enable_block_number_column: '1',
	enable_block_offset_column: '1',
};

const projectionDeleteSettings: Readonly<Record<string, string>> = {
	lightweight_mutation_projection_mode: "'rebuild'",
};

export const shardNumberColumn = '_shard_num';

const tableNameColumns: Readonly<Record<string, string>> = {
	_table: 'LowCardinality(String)',
	_database: 'LowCardinality(String)',
};

const fileVirtualColumns: Readonly<Record<string, string>> = {
	_path: 'LowCardinality(String)',
	_file: 'LowCardinality(String)',
	_size: 'Nullable(UInt64)',
	_time: 'Nullable(DateTime)',
	_etag: 'LowCardinality(String)',
	_tags: 'Map(String, String)',
	_row_number: 'Nullable(Int64)',
};

const engineVirtualColumns: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	Kafka: {
		_topic: 'LowCardinality(String)',
		_key: 'String',
		_offset: 'UInt64',
		_partition: 'UInt64',
		_timestamp: 'Nullable(DateTime)',
		_timestamp_ms: 'Nullable(DateTime64(3))',
		'_headers.name': 'Array(String)',
		'_headers.value': 'Array(String)',
		_raw_message: 'String',
		_error: 'String',
	},
	RabbitMQ: {
		_exchange_name: 'String',
		_channel_id: 'String',
		_delivery_tag: 'UInt64',
		_redelivered: 'UInt8',
		_message_id: 'String',
		_timestamp: 'UInt64',
		_raw_message: 'Nullable(String)',
		_error: 'Nullable(String)',
	},
	NATS: {
		_subject: 'String',
		_raw_message: 'Nullable(String)',
		_error: 'Nullable(String)',
	},
	FileLog: {
		_filename: 'LowCardinality(String)',
		_offset: 'UInt64',
		_raw_record: 'Nullable(String)',
		_error: 'Nullable(String)',
	},
	URL: {
		...fileVirtualColumns,
		_headers: 'Map(LowCardinality(String), LowCardinality(String))',
	},
	Distributed: {
		[shardNumberColumn]: 'UInt32',
	},
	Merge: tableNameColumns,
};

const fileEngineRegex =
	/^(?:File|S3|GCS|OSS|COSN|AzureBlobStorage|HDFS|Hive|Hudi|\w+Queue|(?:Iceberg|DeltaLake|Paimon)\w*)$/;

const enginesWithOwnBehaviour: ReadonlySet<string> = new Set(['Null', 'Set', 'Join']);
const logEngineRegex = /^(?:Log|TinyLog|StripeLog)$/;
const memoryLimitRegex = /\bmax_(?:rows|bytes)_to_keep\s*=\s*[1-9]/;
const replicatedEngineRegex = /^(?:Replicated|Shared)/;

const replacedSourceParameters: ReadonlySet<string> = new Set([
	'HOST',
	'PORT',
	'USER',
	'PASSWORD',
	'DB',
	'TABLE',
	'QUERY',
	'SECURE',
	'NAME',
	'INVALIDATE_QUERY',
]);

const storagePolicyRegex = /\b(?:storage_policy|disk|table_disk)\s*=/;
const ttlRegex = /\bTTL\b/;

const localTableFunctions: ReadonlySet<string> = new Set([
	'dictionary',
	'format',
	'generateRandom',
	'generateSeries',
	'generate_series',
	'null',
	'numbers',
	'numbers_mt',
	'values',
	'view',
	'zeros',
	'zeros_mt',
]);

const constantSystemTables: ReadonlySet<string> = new Set([
	'system.numbers',
	'system.numbers_mt',
	'system.one',
	'system.zeros',
	'system.zeros_mt',
]);

const instantBufferLimits = '1, 0, 0, 0, 0, 0, 0';

const systemDatabaseRegex = /^(?:system|information_schema)\./i;

const notRealBehavior = 'Not the real behavior.';
const shardNumberHint = `${shardNumberColumn} is 0 here unless you fill it. In production it is also 0 in materialized views that run on inserts, while other views read the real number of the shard.`;

export function planSandbox(
	model: ChModel,
	selection: SandboxSelection,
	lineage: readonly string[],
	target: SandboxTarget,
): SandboxPlan {
	const members: Set<string> = new Set(lineage.filter((name) => selection.roles.has(name)));
	const entries: TableEntry[] = model.getTables((entry) => entry).filter((entry) => members.has(entry.fullName));

	const context: PlanContext = {
		model,
		target,
		selection,
		renames: composeRenames(selection, lineage, target),
		columnNames: new Set(entries.flatMap((entry) => entry.columns.map((column) => column.name))),
		queries: new Map(entries.map((entry): [string, string] => [entry.fullName, entry.table.asSelect ?? ''])),
		plan: { steps: [], problems: new Map(), notes: new Map(), warnings: new Set(), engines: new Map() },
	};

	entries.forEach((entry) => {
		const role = selection.roles.get(entry.fullName) as SandboxRole;

		if (role === 'dictionary') {
			planDictionary(entry, context);
		} else if (isViewRole(role)) {
			planView(entry, role, context);
		} else {
			planTable(entry, role, context);
		}
	});

	lineage.forEach((name) => {
		const local: string | undefined = selection.redirects.get(name);
		const localEntry: TableEntry | undefined = entries.find((entry) => entry.fullName === local);

		if (localEntry) {
			describeRedirect(name, localEntry, model, context);
		}
	});

	return { ...context.plan, steps: sortByRequirements(context.plan.steps) };
}

export function findLoopingViews(triggers: readonly TriggerLink[], targets: ReadonlyMap<string, string>): string[] {
	const next: Map<string, string[]> = new Map();

	const connect = (source: string, target: string): void => {
		next.set(source, [...(next.get(source) ?? []), target]);
	};

	const reaches = (start: string, end: string): boolean => {
		const found: Set<string> = new Set([start]);

		for (const name of found) {
			next.get(name)?.forEach((following) => found.add(following));
		}

		return found.has(end);
	};

	return Array.from(targets).flatMap(([view, target]) => {
		const sources: string[] = triggers.filter((trigger) => trigger[1] === view).map(([table]) => table);

		if (sources.some((source) => reaches(target, source))) {
			return [view];
		}

		sources.forEach((source) => connect(source, view));
		connect(view, target);

		return [];
	});
}

function composeRenames(
	selection: SandboxSelection,
	lineage: readonly string[],
	{ id, database }: SandboxTarget,
): Map<string, QualifiedName> {
	const renames: Map<string, QualifiedName> = new Map();

	lineage.forEach((name) => {
		const object: string = selection.redirects.get(name) ?? name;
		const role: SandboxRole | undefined = selection.roles.get(object);

		if (role) {
			renames.set(name, { database, table: composeSandboxName(id, kindOfRole(role), object) });
		}
	});

	return renames;
}

function kindOfRole(role: SandboxRole): SandboxKind {
	if (role === 'dictionary') {
		return 'dictionary';
	}

	return isViewRole(role) ? 'view' : 'table';
}

function planTable(entry: TableEntry, role: SandboxRole, context: PlanContext): void {
	const { table, fullName } = entry;
	const declared: string = extractColumnList(table.createCommand) ?? composeColumns(entry.columns);
	const { sql: isolated, replaced } = isolateColumnList(declared, (expression, element) =>
		findIsolationProblem(renameIn(expression, table, context), role, context, nameElement(element)),
	);
	const renamed: RenamedSql = renameIn(isolated, table, context);
	const virtualColumns: VirtualColumn[] = role === 'stand-in' ? findVirtualColumns(entry, context) : [];
	const shardColumns: VirtualColumn[] = findShardColumns(entry, findDistributedTables(entry, context), context);
	const addedColumns: VirtualColumn[] = [...virtualColumns, ...shardColumns];
	const columns: string = [renamed.sql, ...addedColumns.map((column) => column.definition)].join(', ');
	const dictionary: QualifiedName | null = findReadDictionary(entry, context);
	const bufferTarget: QualifiedName | null = role === 'buffer' ? findBufferTargetCopy(entry, context) : null;
	const engine: string = dictionary
		? `Dictionary(${quoteString(`${dictionary.database}.${dictionary.table}`)})`
		: bufferTarget
			? composeInstantBuffer(bufferTarget)
			: composeEngine(entry, context);
	const linked: QualifiedName | null = dictionary ?? bufferTarget;
	const engineName: string = (engine.match(/^\w+/) as RegExpMatchArray)[0];

	addStep(context, {
		object: fullName,
		kind: 'table',
		statement: (name) => `CREATE TABLE ${name} (${columns}) ENGINE = ${engine}`,
		requires: [...findRequirements(renamed, context), ...(linked ? [linked.table] : [])],
		...(bufferTarget && { writesTo: bufferTarget.table }),
	});

	if (engineName !== table.engine) {
		context.plan.engines.set(fullName, engineName);
	}

	if (role === 'stand-in') {
		addWarning(context, fullName, describeStandIn(table, findUsage(fullName, context.selection), context));

		if (virtualColumns.length > 0) {
			addWarning(context, fullName, describeVirtualColumns(table, virtualColumns));
		}
	} else if (role === 'buffer') {
		addWarning(context, fullName, describeBuffer(table));
	} else {
		const note: string = describeCopy(entry);

		if (isReplacedForDeletes(table.engine, context.target)) {
			addWarning(context, fullName, describeReplacedForDeletes(table));
		}

		if (note) {
			addNote(context, fullName, note);
		}
	}

	if (replaced.length > 0) {
		addWarning(context, fullName, describeReplacedElements(replaced));
	}

	if (shardColumns.length > 0) {
		addNote(
			context,
			fullName,
			`The real table has no column ${shardNumberColumn}. It is added here for the views that read it from a Distributed table.`,
		);
	}

	const sandboxNames: string[] = pickVirtualColumns(tableNameColumns, entry, findReaderQueries(entry, context))
		.map((column) => column.name)
		.filter((name) => !virtualColumns.some((column) => column.name === name));

	if (sandboxNames.length > 0) {
		addWarning(context, fullName, describeSandboxNames(table, sandboxNames));
	}
}

function nameElement({ kind, name }: ColumnListElement): string {
	return kind === 'column' || kind === 'alias'
		? `The expression of column ${name}`
		: `The ${kind} ${name} of this table`;
}

function describeReplacedElements(replaced: readonly ReplacedElement[]): string {
	const emptyValue: string = 'the empty value of its type, such as 0 or an empty string';
	const leftOut: string = 'Such an index or projection is left out here.';
	const effects: Record<ColumnListElement['kind'], string> = {
		column: `Here such a column gets ${emptyValue}, unless you set it.`,
		alias: `Here such an ALIAS column always has ${emptyValue}.`,
		constraint: 'Such a constraint is left out here, so rows that it would reject are accepted.',
		index: leftOut,
		projection: leftOut,
	};

	return [
		notRealBehavior,
		...replaced.map(({ problem }) => problem),
		...new Set(replaced.map(({ kind }) => effects[kind])),
	].join(' ');
}

function describeVirtualColumns({ engine }: TableEntry['table'], columns: readonly VirtualColumn[]): string {
	if (engine === 'Distributed') {
		return shardNumberHint;
	}

	const names: string = new Intl.ListFormat('en').format(columns.map((column) => column.name));
	const defaults: string =
		columns.length === 1
			? 'it has a default value, such as 0 or an empty string, unless you set it'
			: 'they have default values, such as 0 or an empty string, unless you set them';

	return `In production ${engine} fills ${names} itself. Here ${defaults}.`;
}

function describeSandboxNames({ engine }: TableEntry['table'], columns: readonly string[]): string {
	return [
		`Views that read ${columns.join(' or ')} from it get names from the sandbox, not the real ones.`,
		engine === 'Merge'
			? 'This server reserves these column names, so ch-flow cannot add columns for you to fill. To allow it, set allow_reserved_column_names to 1 in clickhouseSettings of sandboxConfig.'
			: '',
	]
		.filter(Boolean)
		.join(' ');
}

function findUsage(name: string, { links, roles }: SandboxSelection): StandInUsage {
	return {
		isRead: links.some((link) => link.source === name && roles.has(link.target)),
		isWritten: links.some(
			(link) => link.target === name && (isViewRole(roles.get(link.source)) || roles.get(link.source) === 'buffer'),
		),
	};
}

function describeStandIn(
	table: TableEntry['table'],
	{ isRead, isWritten }: StandInUsage,
	{ renames }: PlanContext,
): string {
	const { engine } = table;
	const real: string = `${notRealBehavior} In production this ${engine} table`;

	if (engine === 'Distributed') {
		const local: string = findDistributedLocalTable(table) ?? 'its local table';

		return `${real} spreads rows over the shards of a cluster, into ${local}, which ch-flow has not loaded. Here it is a MergeTree table that keeps all rows in one place.`;
	}

	if (engine === 'Dictionary') {
		const dictionary: string | null = findDictionarySource(table);

		return `${real} shows the rows of ${dictionary ? `the dictionary ${dictionary}` : 'a dictionary'}, which ch-flow has not loaded. Here it is a MergeTree table that you fill.`;
	}

	if (engine === 'Buffer') {
		const target: string | null = findBufferTarget(table);
		const reason: string =
			target !== null && renames.has(target) ? 'from where they come back to it' : 'which ch-flow has not loaded';

		return `${real} keeps rows in memory and ${target ? `writes them into ${target} later, ${reason}` : 'drops them later'}. Here it is a MergeTree table that keeps them.`;
	}

	const isQueue: boolean = isQueueEngine(engine);

	if (isRead && isWritten) {
		return isQueue
			? `${real} sends the rows written to it as messages, and reads messages. Here it is a MergeTree table: views read the rows written or put here instead of the messages.`
			: `${real} reads and writes its rows outside the sandbox. Here it is a MergeTree table: views read the rows written or put here.`;
	}

	if (isWritten) {
		return isQueue
			? `${real} sends the rows written to it as messages. Here they stay in a MergeTree table, so you can see what would be sent.`
			: `${real} writes the rows it receives outside the sandbox. Here they stay in a MergeTree table, so you can see what would be written.`;
	}

	return isQueue
		? `${real} reads messages, and reading it here would take them away from other readers. Here it is a MergeTree table that you fill, and views read your rows instead of the messages.`
		: `${real} reads its rows from outside the sandbox. Here it is a MergeTree table that you fill, and views read your rows instead.`;
}

function describeBuffer(table: TableEntry['table']): string {
	const target: string | null = findBufferTarget(table);

	return `${notRealBehavior} In production this Buffer table keeps rows in memory and writes them into ${target} later. Here it passes them on at once, so ${target} and the views that read it get them right away. The rows shown here are those of ${target}.`;
}

function describeRedirect(name: string, local: TableEntry, model: ChModel, context: PlanContext): void {
	const { plan, selection } = context;
	const isTriggered: boolean = model.getTransitions().some(([source, view]) => {
		const target: string | null = source === name ? findViewTarget(selection, view) : null;

		return (
			target !== null &&
			selection.roles.get(view) === 'materialized-view' &&
			!findDownstream(selection, target).includes(local.fullName)
		);
	});

	addWarning(
		context,
		name,
		[
			`${notRealBehavior} In production this Distributed table spreads rows over the shards of a cluster. The sandbox has no shards: reads and writes go to the copy of ${local.fullName}, whose rows are shown here.`,
			isTriggered
				? `Materialized views of this table are attached to that copy, so they also run when rows go into ${local.fullName} directly.`
				: '',
			findShardColumns(local, [name], context).length > 0 ? shardNumberHint : '',
		]
			.filter(Boolean)
			.join(' '),
	);
	plan.engines.set(name, plan.engines.get(local.fullName) ?? local.table.engine);
}

function findReadDictionary({ table }: TableEntry, { renames }: PlanContext): QualifiedName | null {
	const dictionary: string | null = table.engine === 'Dictionary' ? findDictionarySource(table) : null;

	return dictionary === null ? null : (renames.get(dictionary) ?? null);
}

function findBufferTargetCopy({ table }: TableEntry, { renames }: PlanContext): QualifiedName | null {
	return renames.get(findBufferTarget(table) ?? '') ?? null;
}

function composeInstantBuffer({ database, table }: QualifiedName): string {
	return `Buffer(${quoteString(database)}, ${quoteString(table)}, ${instantBufferLimits})`;
}

function describeReplacedForDeletes({ engine, engineFull }: TableEntry['table']): string {
	const limit: string = memoryLimitRegex.test(engineFull)
		? ' The real table keeps only its newest rows, while this one keeps all of them.'
		: '';

	return `${notRealBehavior} In production this is a ${engine} table, whose rows cannot be deleted one by one. Here it is a MergeTree table, so that you can delete single rows. Views read the same rows from both.${limit}`;
}

function describeCopy({ table }: TableEntry): string {
	return [
		table.engine === 'Dictionary'
			? `It has no rows of its own: it shows the rows of the dictionary ${findDictionarySource(table)}.`
			: '',
		replicatedEngineRegex.test(table.engine) ? 'The copy is not replicated.' : '',
		ttlRegex.test(blankQuoted(table.createCommand))
			? 'Its TTL is removed, so ClickHouse does not delete or move rows while you test.'
			: '',
		storagePolicyRegex.test(table.engineFull) ? 'It is stored on the default disk, not with its storage policy.' : '',
	]
		.filter(Boolean)
		.join(' ');
}

function planDictionary(entry: TableEntry, context: PlanContext): void {
	const { table, fullName } = entry;
	const { database, connectionSettings } = context.target;
	const { username, password, tls } = connectionSettings;

	if (tls && !password) {
		context.plan.problems.set(
			fullName,
			'A dictionary needs a password to read its rows, and the sandbox connection logs in with a certificate only.',
		);

		return;
	}

	const source: DictionarySource = findDictionarySourceCopy(entry, context);
	const location: SourceLocation = source.kind === 'copy' ? source : addStandInSource(entry, context);
	const parameters: string = [
		`USER ${quoteString(username)}`,
		`PASSWORD ${quoteString(password)}`,
		...location.parameters,
	].join(' ');

	addStep(context, {
		object: fullName,
		kind: 'dictionary',
		statement: (name) => rewriteDictionary(table.createCommand, { name, source: `SOURCE(CLICKHOUSE(${parameters}))` }),
		requires: location.requires,
	});
	if (source.kind === 'copy') {
		addNote(context, fullName, describeDictionary(entry, source));
	} else {
		addWarning(context, fullName, describeDictionary(entry, source));
	}
}

function findDictionarySourceCopy({ table }: TableEntry, context: PlanContext): DictionarySource {
	const type: string | null = findDictionarySourceType(table);
	const parameters: SourceParameter[] = listClickHouseSourceParameters(table) ?? [];
	const find = (name: string): SourceParameter | undefined => parameters.find((parameter) => parameter.name === name);
	const standIn = (reason: string): DictionarySource => ({ kind: 'stand-in', reason });

	if (type !== 'CLICKHOUSE') {
		return standIn(type ? `It loads from a ${type} source, outside ClickHouse.` : 'ch-flow cannot read its source.');
	}

	if (loadsFromAnotherServer(table)) {
		return standIn(`It loads from another server, ${find('HOST')?.value}.`);
	}

	const collection: SourceParameter | undefined = find('NAME');

	if (collection) {
		return standIn(`It takes its source from the named collection ${collection.value}, which ch-flow cannot read.`);
	}

	const where: SourceParameter | undefined = find('WHERE');
	const whereReads: RenamedSql | null = where ? rename(`SELECT 1 WHERE ${where.value}`, table.database, context) : null;

	const isReading: boolean =
		whereReads !== null &&
		[whereReads.references, whereReads.tableFunctions, whereReads.bareNames].some((names) => names.length > 0);

	if (isReading) {
		return standIn('Its WHERE condition reads other tables.');
	}

	const kept: string[] = parameters
		.filter((parameter) => !replacedSourceParameters.has(parameter.name))
		.map((parameter) => parameter.text);
	const sourceTable: string | null = findDictionarySource(table);

	if (sourceTable !== null) {
		const copy: QualifiedName | undefined = context.renames.get(sourceTable);

		if (!copy) {
			return standIn(`It loads from ${sourceTable}, which is not part of the sandbox.`);
		}

		return {
			kind: 'copy',
			origin: sourceTable,
			parameters: [`DB ${quoteString(copy.database)}`, `TABLE ${quoteString(copy.table)}`, ...kept],
			requires: [copy.table],
		};
	}

	const sourceQuery: string | null = findDictionarySourceQuery(table);

	if (!sourceQuery) {
		return standIn('ch-flow cannot tell which table it loads from.');
	}

	const renamed: RenamedSql = rename(sourceQuery, serverDefaultDatabase, context);
	const problem: string | null =
		describeBareNames(renamed) ?? findIsolationProblem(renamed, 'dictionary', context, 'Its query');

	if (problem !== null) {
		return standIn(problem);
	}

	return {
		kind: 'copy',
		origin: `a query on ${renamed.references.join(', ')}`,
		parameters: [`DB ${quoteString(context.target.database)}`, `QUERY ${quoteString(renamed.sql)}`, ...kept],
		requires: findRequirements(renamed, context),
	};
}

function describeBareNames({ bareNames }: RenamedSql): string | null {
	return bareNames.length > 0
		? `Its query reads ${bareNames.join(', ')} without naming the database, so ch-flow cannot tell which object that is.`
		: null;
}

function addStandInSource(entry: TableEntry, context: PlanContext): SourceLocation {
	const source: string = addStep(context, {
		object: entry.fullName,
		kind: 'source',
		statement: (name) =>
			`CREATE TABLE ${name} (${composeColumns(entry.columns)}) ENGINE = ${composeStandInEngine(context)}`,
		requires: [],
	});

	return {
		parameters: [`DB ${quoteString(context.target.database)}`, `TABLE ${quoteString(source)}`],
		requires: [source],
	};
}

function describeDictionary({ table }: TableEntry, source: DictionarySource): string {
	const loading: string =
		source.kind === 'copy'
			? `ClickHouse cannot insert into a dictionary: it loads its rows from ${source.origin}. Put rows there, and this shows what the dictionary holds.`
			: `${notRealBehavior} ${source.reason} Here it loads from a MergeTree table with its columns, which you fill: the rows below.`;

	return `${loading} ${describeDictionaryUpdates(table)}`;
}

function describeDictionaryUpdates(table: TableEntry['table']): string {
	const layout: string = findDictionaryLayout(table) ?? '';

	if (layout.endsWith('DIRECT')) {
		return 'It looks every key up in its source when asked, so it always has the latest rows, as in production.';
	}

	const lifetime: DictionaryLifetime | null = findDictionaryLifetime(table);
	const updateField: SourceParameter | undefined = listClickHouseSourceParameters(table)?.find(
		(parameter) => parameter.name === 'UPDATE_FIELD',
	);

	return [
		`In the sandbox it reloads right after every change, while in production it ${describeLifetime(lifetime)}.`,
		updateField ? `There it loads only the rows whose ${updateField.value} changed, here all of them.` : '',
		layout.endsWith('CACHE') ? 'It keeps only the keys that were looked up, so only those are shown.' : '',
		layout.endsWith('SSD_CACHE') ? 'Its SSD_CACHE layout is replaced by CACHE, which keeps them in memory.' : '',
	]
		.filter(Boolean)
		.join(' ');
}

function describeLifetime(lifetime: DictionaryLifetime | null): string {
	if (!lifetime || lifetime.max === 0) {
		return 'loads its rows once and does not reload them';
	}

	return lifetime.min === lifetime.max
		? `reloads every ${lifetime.max} s`
		: `reloads every ${lifetime.min}–${lifetime.max} s`;
}

function planView(entry: TableEntry, role: SandboxRole, context: PlanContext): void {
	const { table, fullName } = entry;
	const { plan, selection, renames } = context;
	const renamed: RenamedSql = renameIn(table.asSelect ?? '', table, context);
	const problem: string | null = findIsolationProblem(renamed, role, context);

	if (problem !== null) {
		plan.problems.set(fullName, problem);

		return;
	}

	const requires: string[] = findRequirements(renamed, context);

	if (role === 'view') {
		addStep(context, {
			object: fullName,
			kind: 'view',
			statement: (name) => `CREATE VIEW ${name} AS ${renamed.sql}`,
			requires,
		});

		return;
	}

	const targetName: string | null = findViewTarget(selection, fullName);
	const target: QualifiedName | undefined = targetName === null ? undefined : renames.get(targetName);

	if (!target) {
		plan.problems.set(fullName, describeMissingTarget(fullName, targetName, context.model));

		return;
	}

	const columns: string = composeColumns(entry.columns);
	const isRefreshable: boolean = role === 'refreshable-view';
	const refresh: string = isRefreshable ? ` ${composeRefresh(entry as RefreshableMaterializedViewEntry)}` : '';
	const suffix: string = `${columns && ` (${columns})`}${isRefreshable ? ' EMPTY' : ''} AS ${renamed.sql}`;
	const written: string = quoteTable(target);

	addStep(context, {
		object: fullName,
		kind: 'view',
		statement: (name) => `CREATE MATERIALIZED VIEW ${name}${refresh} TO ${written}${suffix}`,
		requires: [...requires, target.table],
		writesTo: target.table,
	});

	if (role === 'materialized-view') {
		warnAboutReplacingRefreshes(fullName, context);
	}
}

function warnAboutReplacingRefreshes(view: string, context: PlanContext): void {
	const { selection, model } = context;
	const refreshables: RefreshableMaterializedViewEntry[] = model
		.getTables((entry) => entry)
		.filter((entry): entry is RefreshableMaterializedViewEntry => entry.kind === 'refreshable-materialized-view')
		.filter((entry) => selection.roles.get(entry.fullName) === 'refreshable-view' && entry.refresh.mode === 'replace');

	selection.links
		.filter((link) => link.target === view && !link.isJoin)
		.forEach(({ source }) => {
			refreshables
				.filter((refreshable) => findViewTarget(selection, refreshable.fullName) === source)
				.forEach((refreshable) =>
					addWarning(
						context,
						view,
						`It runs only when rows are inserted into ${source}. ${refreshable.fullName} replaces all rows of ${source} each time it refreshes, without inserting them, so this view does not run on its result. The same happens in production.`,
					),
				);
		});
}

function describeMissingTarget(view: string, targetName: string | null, model: ChModel): string {
	if (targetName !== null) {
		return `It writes to ${targetName}, which is not part of the sandbox, so it is not created here.`;
	}

	const unloaded: string | undefined = model
		.getUnresolvedReferences()
		.find((reference) => reference.table === view && reference.direction === 'writes')?.reference;

	return unloaded
		? `It writes to ${unloaded}, which ch-flow has not loaded, so it is not created here.`
		: 'ch-flow cannot tell which table it writes to, so it is not created here.';
}

function findIsolationProblem(
	{ references, tableFunctions }: RenamedSql,
	role: SandboxRole,
	{ renames }: PlanContext,
	subject = 'It',
): string | null {
	const isAllowedSystemTable = (name: string): boolean =>
		role === 'materialized-view' ? constantSystemTables.has(name) : systemDatabaseRegex.test(name);
	const outside: string[] = references.filter((name) => !renames.has(name));
	const forbidden: string[] = outside.filter((name) => !isAllowedSystemTable(name));
	const externalFunction: string | undefined = tableFunctions.find((name) => !localTableFunctions.has(name));

	if (forbidden.length > 0) {
		return `${subject} reads ${forbidden.join(', ')}, which is not part of the sandbox.`;
	}

	if (externalFunction !== undefined) {
		return `${subject} reads from the table function ${externalFunction}(), which can reach data outside the sandbox.`;
	}

	if (role === 'materialized-view' && outside.length === references.length) {
		return 'It reads no table that rows can be inserted into.';
	}

	return null;
}

function rename(
	sql: string,
	defaultDatabase: string,
	{ renames, columnNames }: PlanContext,
	otherJoinGetDatabases: readonly string[] = [],
): RenamedSql {
	return renameTables(sql, { renames, defaultDatabase, otherJoinGetDatabases, columnNames });
}

function renameIn(sql: string, table: TableEntry['table'], context: PlanContext): RenamedSql {
	const [first, ...others] = findJoinGetDatabases(table);

	return rename(sql, first, context, others);
}

function findRequirements({ references }: RenamedSql, { renames }: PlanContext): string[] {
	return references.flatMap((name) => renames.get(name)?.table ?? []);
}

function composeEngine({ table }: TableEntry, context: PlanContext): string {
	if (table.engine.endsWith('MergeTree')) {
		return composeLocalEngine(table.engineFull, composeDeleteSettings(table, context.target));
	}

	const isKept: boolean =
		enginesWithOwnBehaviour.has(table.engine) ||
		(isMemoryOrLog(table.engine) && !isReplacedForDeletes(table.engine, context.target));

	return isKept ? composeLocalEngine(table.engineFull || table.engine, {}) : composeStandInEngine(context);
}

function composeDeleteSettings(table: TableEntry['table'], target: SandboxTarget): Record<string, string> {
	const hasProjections: boolean = extractProjections(table.createCommand).length > 0;

	if (!target.supportsRowIds || (hasProjections && !target.supportsProjectionDeletes)) {
		return {};
	}

	return { ...rowIdSettings, ...(hasProjections && projectionDeleteSettings) };
}

function isMemoryOrLog(engine: string): boolean {
	return engine === 'Memory' || logEngineRegex.test(engine);
}

function isReplacedForDeletes(engine: string, target: SandboxTarget): boolean {
	const isReplaced: boolean = engine === 'Memory' ? target.replaceMemoryTables : target.replaceLogTables;

	return isMemoryOrLog(engine) && isReplaced && target.supportsRowIds;
}

function composeStandInEngine({ target }: PlanContext): string {
	return composeLocalEngine('MergeTree ORDER BY tuple()', target.supportsRowIds ? rowIdSettings : {});
}

function composeColumns(columns: readonly ChColumn[]): string {
	return columns
		.filter((column) => column.defaultKind === '' || column.defaultKind === 'DEFAULT')
		.map((column) => `${quoteIdentifier(column.name)} ${column.type}`)
		.join(', ');
}

function findVirtualColumns(entry: TableEntry, context: PlanContext): VirtualColumn[] {
	const { engine } = entry.table;
	const types: Readonly<Record<string, string>> =
		engineVirtualColumns[engine] ?? (fileEngineRegex.test(engine) ? fileVirtualColumns : {});

	return pickVirtualColumns(types, entry, findReaderQueries(entry, context)).filter(
		({ name }) => !(context.target.reservesTableNameColumns && name in tableNameColumns),
	);
}

function findShardColumns(entry: TableEntry, distributed: readonly string[], context: PlanContext): VirtualColumn[] {
	if (entry.table.engine === 'Distributed' || findReadDictionary(entry, context)) {
		return [];
	}

	const queries: string[] = context.model
		.getTransitions()
		.filter(([source]) => distributed.includes(source))
		.map(([, reader]) => context.queries.get(reader) ?? '');

	return pickVirtualColumns(engineVirtualColumns.Distributed, entry, queries);
}

function findDistributedTables({ fullName }: TableEntry, { selection }: PlanContext): string[] {
	return Array.from(selection.redirects)
		.filter(([, local]) => local === fullName)
		.map(([name]) => name);
}

function findReaderQueries({ fullName }: TableEntry, { selection, queries }: PlanContext): string[] {
	return selection.links.filter((link) => link.source === fullName).map((link) => queries.get(link.target) ?? '');
}

function pickVirtualColumns(
	types: Readonly<Record<string, string>>,
	entry: TableEntry,
	queries: readonly string[],
): VirtualColumn[] {
	const declared: Set<string> = new Set(entry.columns.map((column) => column.name));

	return Object.entries(types)
		.filter(([name]) => !declared.has(name) && queries.some((query) => mentionsName(query, name)))
		.map(([name, type]) => ({
			name,
			definition: `${quoteIdentifier(name)} ${type} MATERIALIZED defaultValueOfTypeName(${quoteString(type)})`,
		}));
}

function composeRefresh({ refresh }: RefreshableMaterializedViewEntry): string {
	const mode: string = refresh.mode === 'replace' ? '' : ` ${refresh.mode.toUpperCase()}`;

	return `REFRESH AFTER 10 YEAR${mode}`;
}

function addNote({ plan }: PlanContext, object: string, text: string): void {
	const note: string | undefined = plan.notes.get(object);

	plan.notes.set(object, note === undefined ? text : `${note} ${text}`);
}

function addWarning(context: PlanContext, object: string, text: string): void {
	addNote(context, object, text);
	context.plan.warnings.add(object);
}

function addStep({ plan, target }: PlanContext, { statement, ...draft }: StepDraft): string {
	const name: string = composeSandboxName(target.id, draft.kind, draft.object);

	plan.steps.push({ ...draft, name, statement: statement(quoteTable({ database: target.database, table: name })) });

	return name;
}

function sortByRequirements(steps: readonly SandboxStep[]): SandboxStep[] {
	const byName: Map<string, SandboxStep> = new Map(steps.map((step): [string, SandboxStep] => [step.name, step]));
	const visited: Set<string> = new Set();
	const sorted: SandboxStep[] = [];

	const visit = (step: SandboxStep): void => {
		if (visited.has(step.name)) {
			return;
		}

		visited.add(step.name);

		step.requires.forEach((name) => {
			const required: SandboxStep | undefined = byName.get(name);

			if (required) {
				visit(required);
			}
		});

		sorted.push(step);
	};

	steps.forEach(visit);

	return sorted;
}
