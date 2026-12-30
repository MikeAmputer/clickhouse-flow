import type { ConnectionSettings } from '@/app/db';
import type { ChColumn } from '@/app/db/columns';
import type { SchemaModel, RefreshableMaterializedViewEntry, TableEntry } from '@/app/schema/SchemaModel';
import { createCatalog } from '@/app/schema/catalog';
import type { Catalog } from '@/app/schema/columnLineage';
import type { LoadingQuery, ObjectDefinition, SourceParameter } from '@/app/schema/definition';
import { listPossiblePatterns } from '@/app/schema/innerTables';
import { findMentionedNames, findQueryCalls, findStatementCalls, type NameUse } from '@/app/schema/names';
import { quoteIdentifier, quoteString, type CreateStatement, type Query, type SourceRange } from '@/app/schema/parser';
import { findBaseEngine } from '@/app/schema/rules/engines';
import { addDefaultDatabase, findJoinGetDatabases, serverDefaultDatabase } from '@/app/schema/references';
import { listStatementNames, resolveSourceNames, type SourceNames } from '@/app/schema/setNames';
import {
	composeColumnList,
	composeLocalEngine,
	quoteTable,
	renameInLoadedTable,
	renameTables,
	rewriteDictionary,
	type ColumnListElement,
	type LocalEngine,
	type QualifiedName,
	type RenamedColumnList,
	type RenamedSql,
	type RenameOptions,
} from './rewrite';
import { composeSandboxName, type SandboxKind } from './names';
import { canCopyTimeSeries, composeTimeSeriesEngine, hasInnerProjections } from './timeSeries';
import {
	describeBuffer,
	describeCopy,
	describeDictionary,
	describeDictionaryUpdates,
	describeInnerTable,
	describeMissingTarget,
	describeOutsideUses,
	describeReplacedElements,
	describeReplacedForDeletes,
	describeReplacedTimeSeries,
	describeSandboxNames,
	describeStandIn,
	describeTimeSeries,
	describeUnfilledTable,
	describeVirtualColumns,
	nameElement,
	notRealBehavior,
	shardNumberHint,
	type DictionarySource,
	type SourceLocation,
	type StandInUsage,
} from './descriptions';
import {
	createFunctionCheck,
	describeOutsideUse,
	isLocalTableFunction,
	systemDatabaseRegex,
	type CustomFunction,
	type FindOutsideUses,
	type OutsideUse,
	type SandboxPermissions,
} from './functions';
import {
	findVirtualColumnTypes,
	pickVirtualColumns,
	shardNumberColumn,
	tableNameColumns,
	type VirtualColumn,
} from './virtualColumns';
import { findDownstream, findViewTarget, isViewRole, type SandboxRole, type SandboxSelection } from './selection';

export type SandboxTarget = {
	id: string;
	database: string;
	connectionSettings: ConnectionSettings;
	supportsRowIds: boolean;
	supportsProjectionDeletes: boolean;
	replaceLogTables: boolean;
	replaceMemoryTables: boolean;
	reservesTableNameColumns: boolean;
	allowsTimeSeries: boolean;
	timeSeriesSetting: string | null;
	customFunctions: readonly CustomFunction[];
	permissions: SandboxPermissions;
};

export type SandboxStep = {
	object: string;
	kind: SandboxKind;
	name: string;
	statement: string | null;
	requires: string[];
	writesTo?: string;
	createdBy?: string;
};

export type SandboxPlan = {
	steps: SandboxStep[];
	problems: Map<string, string>;
	warnings: Map<string, string>;
	notes: Map<string, string>;
	engines: Map<string, string>;
};

export type TriggerLink = [table: string, view: string];

export type WriteLink = [writer: string, target: string];

type PlanContext = {
	model: SchemaModel;
	target: SandboxTarget;
	selection: SandboxSelection;
	entries: ReadonlyMap<string, TableEntry>;
	renames: ReadonlyMap<string, QualifiedName>;
	catalog: Catalog;
	mentionedNames: ReadonlyMap<string, ReadonlySet<string>>;
	findOutsideUses: FindOutsideUses;
	plan: SandboxPlan;
};

type IsolationCheck = {
	problem: string | null;
	outsideUses: string[];
};

type StepDraft = Omit<SandboxStep, 'name' | 'statement'> & {
	statement: ((name: string) => string) | null;
};

const rowIdSettings: Readonly<Record<string, string>> = {
	enable_block_number_column: '1',
	enable_block_offset_column: '1',
};

const projectionDeleteSettings: Readonly<Record<string, string>> = {
	lightweight_mutation_projection_mode: "'rebuild'",
};

const enginesWithOwnBehaviour: ReadonlySet<string> = new Set(['Null', 'Set', 'Join']);
const logEngineRegex = /^(?:Log|TinyLog|StripeLog)$/;

const replacedSourceParameters: ReadonlySet<string> = new Set([
	'HOST',
	'PORT',
	'USER',
	'PASSWORD',
	'DB',
	'TABLE',
	'QUERY',
	'WHERE',
	'SECURE',
	'NAME',
	'INVALIDATE_QUERY',
]);

const constantSystemTables: ReadonlySet<string> = new Set([
	'system.numbers',
	'system.numbers_mt',
	'system.one',
	'system.zeros',
	'system.zeros_mt',
]);

const unreadableProblem = 'ch-flow cannot read a part of its definition, so it is not created here.';

const instantBufferLimits = '1, 0, 0, 0, 0, 0, 0';

export function planSandbox(
	model: SchemaModel,
	selection: SandboxSelection,
	lineage: readonly string[],
	target: SandboxTarget,
): SandboxPlan {
	const members: Set<string> = new Set(lineage.filter((name) => selection.roles.has(name)));
	const catalog: Catalog = createCatalog(model.getEntries());
	const entries: TableEntry[] = model
		.getTables((entry) => entry)
		.filter((entry) => members.has(entry.fullName))
		.map((entry) => ({
			...entry,
			definition: { ...entry.definition, names: listStatementNames(entry, catalog) },
		}));

	const context: PlanContext = {
		model,
		target,
		selection,
		entries: new Map(entries.map((entry): [string, TableEntry] => [entry.fullName, entry])),
		renames: composeRenames(selection, lineage, target),
		catalog,
		mentionedNames: new Map(
			entries.map(({ fullName, definition }): [string, ReadonlySet<string>] => {
				const query: Query | null = definition.statement?.query ?? null;

				return [fullName, query ? findMentionedNames(query) : new Set()];
			}),
		),
		findOutsideUses: createFunctionCheck(target.customFunctions, target.permissions),
		plan: { steps: [], problems: new Map(), warnings: new Map(), notes: new Map(), engines: new Map() },
	};

	entries.forEach((entry) => {
		const role = selection.roles.get(entry.fullName) as SandboxRole;

		if (entry.definition.unreadable.length > 0) {
			context.plan.problems.set(entry.fullName, unreadableProblem);
		} else if (role === 'dictionary') {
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

export function findLoopingViews(triggers: readonly TriggerLink[], writes: Iterable<WriteLink>): string[] {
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

	return Array.from(writes).flatMap(([view, target]) => {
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
	const { table, fullName, definition } = entry;
	const owner: TableEntry | null = findCopiedOwner(entry, context);

	if (owner) {
		planInnerTable(entry, owner, context);

		return;
	}

	const options: RenameOptions = composeRenameOptions(entry, context);
	const outsideUses: string[] = [];
	const renamed: RenamedColumnList = composeColumnList(
		table.createCommand,
		definition,
		options,
		(expression, element) => {
			const check: IsolationCheck = checkIsolation(expression, role, context, nameElement(element));

			outsideUses.push(...check.outsideUses);

			return check.problem;
		},
	) ?? { ...withoutNames(composeColumns(entry.columns)), replaced: [] };
	const { replaced }: RenamedColumnList = renamed;
	const virtualColumns: VirtualColumn[] = role === 'stand-in' ? findVirtualColumns(entry, context) : [];
	const shardColumns: VirtualColumn[] = findShardColumns(entry, findDistributedTables(entry, context), context);
	const addedColumns: VirtualColumn[] = [...virtualColumns, ...shardColumns];
	const columns: string = [renamed.sql, ...addedColumns.map((column) => column.definition)].join(', ');
	const dictionary: QualifiedName | null = findReadDictionary(entry, context);
	const bufferTarget: QualifiedName | null = role === 'buffer' ? findBufferTargetCopy(entry, context) : null;
	const engine: LocalEngine = dictionary
		? composeDictionaryEngine(dictionary)
		: bufferTarget
			? composeInstantBuffer(bufferTarget)
			: composeEngine(entry, context);
	const engineCheck: IsolationCheck = checkIsolation(engine, role, context, 'Its engine');
	const linked: QualifiedName | null = dictionary ?? bufferTarget;
	const isTimeSeries: boolean = isCopiedTimeSeries(entry, context);
	const comment: string = isTimeSeries ? ` COMMENT ${quoteString(composeInnerTablePattern(entry, context))}` : '';

	if (engineCheck.problem !== null) {
		context.plan.problems.set(fullName, engineCheck.problem);

		return;
	}

	warnAboutOutsideUses(fullName, [...outsideUses, ...engineCheck.outsideUses], context);

	addStep(context, {
		object: fullName,
		kind: 'table',
		statement: (name) => `CREATE TABLE ${name} (${columns}) ENGINE = ${engine.sql}${comment}`,
		requires: [
			...findRequirements(renamed, context),
			...findRequirements(engine, context),
			...(linked ? [linked.table] : []),
		],
		...(bufferTarget && { writesTo: bufferTarget.table }),
	});

	if (engine.name !== table.engine) {
		context.plan.engines.set(fullName, engine.name);
	}

	if (isTimeSeries) {
		addNote(context, fullName, describeTimeSeries());
	} else if (role === 'stand-in') {
		addWarning(context, fullName, describeStandIn(entry, findUsage(fullName, context.selection), context.renames));

		const advice: string =
			table.engine === 'TimeSeries'
				? describeReplacedTimeSeries(canCopyTimeSeries(definition), context.target.timeSeriesSetting)
				: '';

		if (advice) {
			addWarning(context, fullName, advice);
		}

		if (virtualColumns.length > 0) {
			addWarning(context, fullName, describeVirtualColumns(table, virtualColumns));
		}
	} else if (role === 'buffer') {
		addWarning(context, fullName, describeBuffer(entry));
	} else {
		const note: string = describeCopy(entry);

		if (entry.createdBy && context.selection.roles.get(entry.createdBy) === 'stand-in') {
			addWarning(context, fullName, describeUnfilledTable(entry));
		}

		if (isReplacedForDeletes(table.engine, context.target)) {
			addWarning(context, fullName, describeReplacedForDeletes(entry));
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

	const sandboxNames: string[] = pickVirtualColumns(tableNameColumns, entry, findReaderNames(entry, context))
		.map((column) => column.name)
		.filter((name) => !virtualColumns.some((column) => column.name === name));

	if (sandboxNames.length > 0) {
		addWarning(context, fullName, describeSandboxNames(table, sandboxNames));
	}
}

function isCopiedTimeSeries({ definition }: TableEntry, { target }: PlanContext): boolean {
	return target.allowsTimeSeries && canCopyTimeSeries(definition);
}

function findCopiedOwner({ createdBy }: TableEntry, context: PlanContext): TableEntry | null {
	const owner: TableEntry | undefined = context.entries.get(createdBy ?? '');

	return owner && isCopiedTimeSeries(owner, context) ? owner : null;
}

function composeInnerTablePattern({ table, fullName }: TableEntry, { entries }: PlanContext): string {
	const inner: TableEntry | undefined = Array.from(entries.values()).find(({ createdBy }) => createdBy === fullName);

	return `${table.database}.${listPossiblePatterns(inner?.table.name ?? '').at(-1)}`;
}

function planInnerTable(entry: TableEntry, owner: TableEntry, context: PlanContext): void {
	const { table, fullName } = entry;
	const { table: createdBy } = context.renames.get(owner.fullName) as QualifiedName;
	const baseEngine: string | null = findBaseEngine(table.engine);

	addStep(context, { object: fullName, kind: 'table', statement: null, requires: [createdBy], createdBy });
	addNote(context, fullName, describeInnerTable(entry));

	if (baseEngine !== null) {
		context.plan.engines.set(fullName, baseEngine);
	}
}

function findUsage(name: string, { links, roles }: SandboxSelection): StandInUsage {
	return {
		isRead: links.some((link) => link.source === name && roles.has(link.target)),
		isWritten: links.some(
			(link) => link.target === name && (isViewRole(roles.get(link.source)) || roles.get(link.source) === 'buffer'),
		),
	};
}

function describeRedirect(name: string, local: TableEntry, model: SchemaModel, context: PlanContext): void {
	const { plan, selection } = context;
	const isTriggered: boolean = model.getEdges().some(({ source, target: view }) => {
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

function findReadDictionary({ table, definition }: TableEntry, { renames }: PlanContext): QualifiedName | null {
	const dictionary: string | null = table.engine === 'Dictionary' ? definition.dictionarySource : null;

	return dictionary === null ? null : (renames.get(dictionary) ?? null);
}

function findBufferTargetCopy({ definition }: TableEntry, { renames }: PlanContext): QualifiedName | null {
	return renames.get(definition.bufferTarget ?? '') ?? null;
}

function composeInstantBuffer({ database, table }: QualifiedName): LocalEngine {
	return {
		...withoutNames(`Buffer(${quoteString(database)}, ${quoteString(table)}, ${instantBufferLimits})`),
		name: 'Buffer',
	};
}

function composeDictionaryEngine({ database, table }: QualifiedName): LocalEngine {
	return { ...withoutNames(`Dictionary(${quoteString(`${database}.${table}`)})`), name: 'Dictionary' };
}

function withoutNames(sql: string): RenamedSql {
	return { sql, references: [], hiddenCalls: [], tableFunctions: [], computedNames: [], functions: [] };
}

function planDictionary(entry: TableEntry, context: PlanContext): void {
	const { table, fullName, definition } = entry;
	const { connectionSettings } = context.target;
	const { username, password, tls } = connectionSettings;

	if (tls && !password) {
		context.plan.problems.set(
			fullName,
			'A dictionary needs a password to read its rows, and the sandbox connection logs in with a certificate only.',
		);

		return;
	}

	const options: RenameOptions = composeRenameOptions(entry, context);
	const renamed: RenamedSql = renameTables({ sql: table.createCommand, names: definition.names }, options);
	const { problem, outsideUses }: IsolationCheck = checkIsolation(renamed, 'dictionary', context, 'A column of it');

	if (problem !== null) {
		context.plan.problems.set(fullName, problem);

		return;
	}

	const source: DictionarySource = findDictionarySourceCopy(entry, context);
	const location: SourceLocation = source.kind === 'copy' ? source : addStandInSource(entry, context);
	const parameters: string = [
		`USER ${quoteString(username)}`,
		`PASSWORD ${quoteString(password)}`,
		...location.parameters,
	].join(' ');

	const rewrite = (name: string): RenamedSql =>
		rewriteDictionary(
			table.createCommand,
			{ statement: definition.statement as CreateStatement, names: definition.names },
			options,
			{
				name,
				source: `CLICKHOUSE(${parameters})`,
				expressions: source.kind === 'copy' ? source.expressions : new Map(),
			},
		);

	addStep(context, {
		object: fullName,
		kind: 'dictionary',
		statement: (name) => rewrite(name).sql,
		requires: [...location.requires, ...findRequirements(renamed, context)],
	});

	warnAboutOutsideUses(fullName, [...outsideUses, ...(source.kind === 'copy' ? source.outsideUses : [])], context);

	if (source.kind === 'copy') {
		addNote(context, fullName, describeDictionary(source));

		if (source.replaced.length > 0) {
			addWarning(context, fullName, describeReplacedElements(source.replaced));
		}
	} else {
		addWarning(context, fullName, describeDictionary(source));
	}

	addNote(context, fullName, describeDictionaryUpdates(entry));
}

function findDictionarySourceCopy(entry: TableEntry, context: PlanContext): DictionarySource {
	const { definition }: TableEntry = entry;
	const { loading, dictionarySource: sourceTable }: ObjectDefinition = definition;
	const type: string | null = loading?.sourceType ?? null;
	const parameters: SourceParameter[] = loading?.parameters ?? [];
	const find = (name: string): SourceParameter | undefined => parameters.find((parameter) => parameter.name === name);
	const standIn = (reason: string): DictionarySource => ({ kind: 'stand-in', reason });

	if (type !== 'CLICKHOUSE') {
		return standIn(type ? `It loads from a ${type} source, outside ClickHouse.` : 'ch-flow cannot read its source.');
	}

	if (loading?.isRemote) {
		return standIn(`It loads from another server, ${find('HOST')?.value}.`);
	}

	const collection: SourceParameter | undefined = find('NAME');

	if (collection) {
		return standIn(`It takes its source from the named collection ${collection.value}, which ch-flow cannot read.`);
	}

	if (loading && loading.unreadable.length > 0) {
		return standIn('ch-flow cannot read a part of its source.');
	}

	const kept: string[] = parameters
		.filter((parameter) => !replacedSourceParameters.has(parameter.name))
		.map((parameter) => parameter.text);

	const query: LoadingQuery | null = loading?.query ?? null;

	if (!query) {
		return standIn('ch-flow cannot tell which table it loads from.');
	}

	if (sourceTable !== null) {
		const copy: QualifiedName | undefined = context.renames.get(sourceTable);

		if (!copy) {
			return standIn(`It loads from ${sourceTable}, which is not part of the sandbox.`);
		}

		return composeTableSource(entry, query, { name: sourceTable, copy }, kept, context);
	}

	const { names }: SourceNames = resolveSourceNames(entry, context.catalog);
	const renamed: RenamedSql = renameTables(
		{ sql: query.text, names: addDefaultDatabase(names) },
		composeLoadingOptions(query, context),
	);
	const { problem, outsideUses }: IsolationCheck = checkIsolation(renamed, 'dictionary', context, 'Its query');

	if (problem !== null) {
		return standIn(problem);
	}

	return {
		kind: 'copy',
		origin: `a query on ${renamed.references.join(', ')}`,
		parameters: [`DB ${quoteString(context.target.database)}`, `QUERY ${quoteString(renamed.sql)}`, ...kept],
		requires: findRequirements(renamed, context),
		outsideUses,
		expressions: new Map(),
		replaced: [],
	};
}

function composeTableSource(
	entry: TableEntry,
	query: LoadingQuery,
	{ name: origin, copy }: { name: string; copy: QualifiedName },
	keptParameters: readonly string[],
	context: PlanContext,
): DictionarySource {
	const { names, tableMentions }: SourceNames = resolveSourceNames(entry, context.catalog);
	const options: RenameOptions = composeLoadingOptions(query, context);
	const fullNames: NameUse[] = addDefaultDatabase(names);
	const rename = (range: SourceRange): RenamedSql =>
		renameInLoadedTable({ sql: query.text, names: fullNames, range }, options, tableMentions, copy);
	const condition: RenamedSql | null = query.condition && rename(query.condition);
	const { problem, outsideUses }: IsolationCheck = condition
		? checkIsolation(condition, 'dictionary', context, 'Its WHERE condition')
		: { problem: null, outsideUses: [] };

	if (problem !== null) {
		return { kind: 'stand-in', reason: problem };
	}

	const expressions = query.expressions.map(({ attribute: name, range }) => {
		const element: ColumnListElement = { kind: 'attribute', name };
		const renamed: RenamedSql = rename(range);

		return { element, renamed, check: checkIsolation(renamed, 'dictionary', context, nameElement(element)) };
	});
	const used = expressions.filter(({ check }) => check.problem === null);

	return {
		kind: 'copy',
		origin,
		parameters: [
			`DB ${quoteString(copy.database)}`,
			`TABLE ${quoteString(copy.table)}`,
			...(condition ? [`WHERE ${quoteString(condition.sql)}`] : []),
			...keptParameters,
		],
		requires: [
			copy.table,
			...(condition ? findRequirements(condition, context) : []),
			...used.flatMap(({ renamed }) => findRequirements(renamed, context)),
		],
		outsideUses: [...outsideUses, ...used.flatMap(({ check }) => check.outsideUses)],
		expressions: new Map(
			expressions.map(({ element: { name }, renamed, check }) => [
				name,
				check.problem === null ? renamed.sql : composeEmptyValue(entry, name),
			]),
		),
		replaced: expressions.flatMap(({ element, check: { problem } }) =>
			problem === null ? [] : [{ ...element, problem }],
		),
	};
}

function composeEmptyValue({ columns }: TableEntry, name: string): string {
	const type: string = columns.find((column) => column.name === name)?.type ?? 'String';

	return `defaultValueOfTypeName(${quoteString(type)})`;
}

function composeLoadingOptions({ tree }: LoadingQuery, { renames }: PlanContext): RenameOptions {
	return { renames, defaultDatabase: serverDefaultDatabase, calls: tree ? findQueryCalls(tree) : [] };
}

function addStandInSource(entry: TableEntry, context: PlanContext): SourceLocation {
	const source: string = addStep(context, {
		object: entry.fullName,
		kind: 'source',
		statement: (name) =>
			`CREATE TABLE ${name} (${composeColumns(entry.columns)}) ENGINE = ${composeStandInEngine(context).sql}`,
		requires: [],
	});

	return {
		parameters: [`DB ${quoteString(context.target.database)}`, `TABLE ${quoteString(source)}`],
		requires: [source],
	};
}

function planView(entry: TableEntry, role: SandboxRole, context: PlanContext): void {
	const { table, fullName, definition } = entry;
	const { plan, selection, renames } = context;
	const range: Query | null = definition.statement?.query ?? null;

	if (!range) {
		plan.problems.set(fullName, unreadableProblem);

		return;
	}

	const renamed: RenamedSql = renameTables(
		{ sql: table.createCommand, names: definition.names, range },
		composeRenameOptions(entry, context),
	);
	const { problem, outsideUses }: IsolationCheck = checkIsolation(renamed, role, context);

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
		warnAboutOutsideUses(fullName, outsideUses, context);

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
	const suffix = `${columns && ` (${columns})`}${isRefreshable ? ' EMPTY' : ''} AS ${renamed.sql}`;
	const written: string = quoteTable(target);

	addStep(context, {
		object: fullName,
		kind: 'view',
		statement: (name) => `CREATE MATERIALIZED VIEW ${name}${refresh} TO ${written}${suffix}`,
		requires: [...requires, target.table],
		writesTo: target.table,
	});
	warnAboutOutsideUses(fullName, outsideUses, context);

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

function warnAboutOutsideUses(object: string, uses: readonly string[], context: PlanContext): void {
	if (uses.length > 0) {
		addWarning(context, object, describeOutsideUses(uses));
	}
}

function checkIsolation(
	{ references, hiddenCalls, tableFunctions, computedNames, functions }: RenamedSql,
	role: SandboxRole,
	{ renames, target, findOutsideUses }: PlanContext,
	subject = 'It',
): IsolationCheck {
	const refuse = (problem: string): IsolationCheck => ({ problem, outsideUses: [] });
	const isAllowedSystemTable = (name: string): boolean =>
		role === 'materialized-view' ? constantSystemTables.has(name) : systemDatabaseRegex.test(name);
	const outside: string[] = references.filter((name) => !renames.has(name));
	const forbidden: string[] = outside.filter((name) => !isAllowedSystemTable(name));
	const externalFunction: string | undefined = tableFunctions.find((name) => !isLocalTableFunction(name));

	if (hiddenCalls.length > 0) {
		return refuse(
			`${subject} reads ${hiddenCalls.join(', ')} with parameters. ClickHouse hides their values in the definition, so it cannot be created here.`,
		);
	}

	if (forbidden.length > 0) {
		return refuse(`${subject} reads ${forbidden.join(', ')}, which is not part of the sandbox.`);
	}

	if (externalFunction !== undefined) {
		return refuse(
			`${subject} reads from the table function ${externalFunction}(), which can reach data outside the sandbox.`,
		);
	}

	const uses: OutsideUse[] = [
		...(computedNames.length > 0
			? [
					describeOutsideUse(
						{
							reason: `takes the name of a dictionary or a Join table from ${computedNames.join(', ')}, which ch-flow cannot read, so it may use one outside the sandbox`,
							setting: 'allowComputedNames',
						},
						target.permissions,
					),
				]
			: []),
		...functions.flatMap(findOutsideUses),
	];
	const refused: OutsideUse | undefined = uses.find(({ isAllowed }) => !isAllowed);

	if (refused) {
		return refuse(`${subject} ${refused.text}`);
	}

	if (role === 'materialized-view' && outside.length === references.length) {
		return refuse('It reads no table that rows can be inserted into.');
	}

	return { problem: null, outsideUses: [...new Set(uses.map(({ text }) => `${subject} ${text}`))] };
}

function composeRenameOptions({ table, definition }: TableEntry, { renames }: PlanContext): RenameOptions {
	const [defaultDatabase, ...otherJoinGetDatabases] = findJoinGetDatabases(table);

	return {
		renames,
		defaultDatabase,
		otherJoinGetDatabases,
		calls: definition.statement ? findStatementCalls(definition.statement) : [],
	};
}

function findRequirements({ references }: RenamedSql, { renames }: PlanContext): string[] {
	return references.flatMap((name) => renames.get(name)?.table ?? []);
}

function composeEngine(entry: TableEntry, context: PlanContext): LocalEngine {
	const { table, definition }: TableEntry = entry;
	const compose = (settings: Record<string, string>): LocalEngine =>
		composeLocalEngine(table, definition, composeRenameOptions(entry, context), settings);

	if (table.engine.endsWith('MergeTree')) {
		return compose(composeDeleteSettings(definition.projections.length > 0, context.target));
	}

	if (isCopiedTimeSeries(entry, context)) {
		return composeTimeSeriesEngine(
			table,
			definition,
			composeRenameOptions(entry, context),
			composeDeleteSettings(hasInnerProjections(definition), context.target),
		);
	}

	const isKept: boolean =
		enginesWithOwnBehaviour.has(table.engine) ||
		(isMemoryOrLog(table.engine) && !isReplacedForDeletes(table.engine, context.target));

	return isKept ? compose({}) : composeStandInEngine(context);
}

function composeDeleteSettings(hasProjections: boolean, target: SandboxTarget): Record<string, string> {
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

function composeStandInEngine({ target }: PlanContext): LocalEngine {
	const settings: string = Object.entries(target.supportsRowIds ? rowIdSettings : {})
		.map(([name, value]) => `${name} = ${value}`)
		.join(', ');

	return { ...withoutNames(`MergeTree ORDER BY tuple()${settings && ` SETTINGS ${settings}`}`), name: 'MergeTree' };
}

function composeColumns(columns: readonly ChColumn[]): string {
	return columns
		.filter((column) => column.defaultKind === '' || column.defaultKind === 'DEFAULT')
		.map((column) => `${quoteIdentifier(column.name)} ${column.type}`)
		.join(', ');
}

function findVirtualColumns(entry: TableEntry, context: PlanContext): VirtualColumn[] {
	const { engine } = entry.table;

	return pickVirtualColumns(findVirtualColumnTypes(engine), entry, findReaderNames(entry, context)).filter(
		({ name }) => !(context.target.reservesTableNameColumns && name in tableNameColumns),
	);
}

function findShardColumns(entry: TableEntry, distributed: readonly string[], context: PlanContext): VirtualColumn[] {
	if (entry.table.engine === 'Distributed' || findReadDictionary(entry, context)) {
		return [];
	}

	const names: ReadonlySet<string>[] = context.model
		.getEdges()
		.filter(({ source }) => distributed.includes(source))
		.flatMap(({ target }) => context.mentionedNames.get(target) ?? []);

	return pickVirtualColumns(findVirtualColumnTypes('Distributed'), entry, names);
}

function findDistributedTables({ fullName }: TableEntry, { selection }: PlanContext): string[] {
	return Array.from(selection.redirects)
		.filter(([, local]) => local === fullName)
		.map(([name]) => name);
}

function findReaderNames({ fullName }: TableEntry, { selection, mentionedNames }: PlanContext): ReadonlySet<string>[] {
	return selection.links
		.filter((link) => link.source === fullName)
		.flatMap((link) => mentionedNames.get(link.target) ?? []);
}

function composeRefresh({ refresh }: RefreshableMaterializedViewEntry): string {
	const mode: string = refresh.mode === 'replace' ? '' : ` ${refresh.mode.toUpperCase()}`;

	return `REFRESH AFTER 10 YEAR${mode}`;
}

function addNote({ plan }: PlanContext, object: string, text: string): void {
	appendText(plan.notes, object, text);
}

function addWarning({ plan }: PlanContext, object: string, text: string): void {
	appendText(plan.warnings, object, text);
}

function appendText(texts: Map<string, string>, object: string, text: string): void {
	const existing: string | undefined = texts.get(object);

	texts.set(object, existing === undefined ? text : `${existing} ${text}`);
}

function addStep({ plan, target }: PlanContext, { statement, ...draft }: StepDraft): string {
	const name: string = composeSandboxName(target.id, draft.kind, draft.object);

	plan.steps.push({
		...draft,
		name,
		statement: statement && statement(quoteTable({ database: target.database, table: name })),
	});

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
