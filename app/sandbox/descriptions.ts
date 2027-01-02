import type { ObjectDefinition, DictionaryLifetime, SourceParameter } from '@/app/schema/definition';
import type { SchemaModel, TableEntry } from '@/app/schema/SchemaModel';
import { findBaseEngine } from '@/app/schema/rules/engines';
import { storageSettings, type ColumnListElement, type QualifiedName, type ReplacedElement } from './rewrite';
import { isQueueEngine } from './selection';
import { shardNumberColumn, type VirtualColumn } from './virtualColumns';

export type SourceLocation = {
	parameters: string[];
	requires: string[];
};

export type DictionarySource =
	| (SourceLocation & {
			kind: 'copy';
			origin: string;
			outsideUses: string[];
			expressions: ReadonlyMap<string, string>;
			replaced: ReplacedElement[];
	  })
	| { kind: 'stand-in'; reason: string };

export type StandInUsage = {
	isRead: boolean;
	isWritten: boolean;
};

const memoryLimits: readonly string[] = ['max_rows_to_keep', 'max_bytes_to_keep'];

export const notRealBehavior = 'Not the real behavior.';

export const shardNumberHint = `${shardNumberColumn} is 0 here unless you fill it. In production it is also 0 in materialized views that run on inserts, while other views read the real number of the shard.`;

export function nameElement({ kind, name }: ColumnListElement): string {
	switch (kind) {
		case 'column':
		case 'alias':
			return `The expression of column ${name}`;
		case 'attribute':
			return `The EXPRESSION of attribute ${name}`;
		default:
			return `The ${kind} ${name} of this table`;
	}
}

export function describeOutsideUses(uses: readonly string[]): string {
	return ['Not isolated.', ...new Set(uses)].join(' ');
}

export function describeReplacedElements(replaced: readonly ReplacedElement[]): string {
	const emptyValue = 'the empty value of its type, such as 0 or an empty string';
	const leftOut = 'Such an index or projection is left out here.';
	const effects: Record<ColumnListElement['kind'], string> = {
		column: `Here such a column gets ${emptyValue}, unless you set it.`,
		alias: `Here such an ALIAS column always has ${emptyValue}.`,
		attribute: `Here such an attribute always has ${emptyValue}.`,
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

export function describeVirtualColumns({ engine }: TableEntry['table'], columns: readonly VirtualColumn[]): string {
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

export function describeSandboxNames({ engine }: TableEntry['table'], columns: readonly string[]): string {
	return [
		`Views that read ${columns.join(' or ')} from it get names from the sandbox, not the real ones.`,
		engine === 'Merge'
			? 'This server reserves these column names, so ch-flow cannot add columns for you to fill. To allow it, set allow_reserved_column_names to 1 in clickhouseSettings of sandboxConfig.'
			: '',
	]
		.filter(Boolean)
		.join(' ');
}

export function describeStandIn(
	{ table, definition }: TableEntry,
	{ isRead, isWritten }: StandInUsage,
	renames: ReadonlyMap<string, QualifiedName>,
): string {
	const { engine } = table;
	const real = `${notRealBehavior} In production this ${engine} table`;

	if (engine === 'Distributed') {
		const local: string = definition.distributed?.localTable ?? 'its local table';

		return `${real} spreads rows over the shards of a cluster, into ${local}, which ch-flow has not loaded. Here it is a MergeTree table that keeps all rows in one place.`;
	}

	if (engine === 'Dictionary') {
		const dictionary: string | null = definition.dictionarySource;

		return `${real} shows the rows of ${dictionary ? `the dictionary ${dictionary}` : 'a dictionary'}, which ch-flow has not loaded. Here it is a MergeTree table that you fill.`;
	}

	if (engine === 'Buffer') {
		const target: string | null = definition.bufferTarget;
		const reason: string =
			target !== null && renames.has(target) ? 'from where they come back to it' : 'which ch-flow has not loaded';

		return `${real} keeps rows in memory and ${target ? `writes them into ${target} later, ${reason}` : 'drops them later'}. Here it is a MergeTree table that keeps them.`;
	}

	if (engine === 'TimeSeries') {
		return `${real} splits the rows written to it between other tables, and reads them back from there. Here it is a MergeTree table that keeps the rows itself, so they do not reach those tables, and you cannot see how they would be stored.`;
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

export function describeReplacedTimeSeries(isSupported: boolean, setting: string | null): string {
	if (!isSupported) {
		return 'ch-flow can create a real TimeSeries table only for version 7 and newer, and only if ClickHouse creates all its inner tables.';
	}

	return setting === null
		? ''
		: `To get a real TimeSeries table here, which fills its inner tables, set ${setting} to 1 in clickhouseSettings of sandboxConfig.`;
}

export function describeTimeSeries(): string {
	return 'It has no rows of its own: ClickHouse splits the rows written here between its inner tables, and reads them back from there, as in production. Its caches are turned off, so that you can delete tags or metric families and write them again. Because of this, they may appear in the inner tables more than once until ClickHouse merges them.';
}

export function describeInnerTable(entry: TableEntry): string {
	const { createdBy } = entry;

	return [
		`ClickHouse created this table for ${createdBy} and fills it with the rows written there. Rows that you put here do not pass through ${createdBy}.`,
		describeCopy(entry, true),
	]
		.filter(Boolean)
		.join(' ');
}

export function describeUnfilledTable({ createdBy }: TableEntry): string {
	return `${notRealBehavior} In production ${createdBy} fills this table. Here nothing writes into it: put rows here yourself, or import them.`;
}

export function describeBuffer({ definition }: TableEntry): string {
	const target: string | null = definition.bufferTarget;

	return `${notRealBehavior} In production this Buffer table keeps rows in memory and writes them into ${target} later. Here it passes them on at once, so ${target} and the views that read it get them right away. The rows shown here are those of ${target}.`;
}

export function describeReplacedForDeletes({ table: { engine }, definition }: TableEntry): string {
	const isLimited: boolean = (definition.storage?.settings?.settings ?? []).some(
		({ name, value }) =>
			memoryLimits.includes(name) && value !== null && !(value.kind === 'literal' && Number(value.text) === 0),
	);
	const limit: string = isLimited
		? ' The real table keeps only its newest rows, while this one keeps all of them.'
		: '';

	return `${notRealBehavior} In production this is a ${engine} table, whose rows cannot be deleted one by one. Here it is a MergeTree table, so that you can delete single rows. Views read the same rows from both.${limit}`;
}

export function describeCopy({ table, definition }: TableEntry, keepsTtl = false): string {
	const { statement, storage }: ObjectDefinition = definition;
	const expires: boolean =
		(storage?.clauses ?? []).some(({ keyword }) => keyword === 'TTL') ||
		(statement?.columns?.items ?? []).some(
			(item) => item.kind === 'column' && item.modifiers.some(({ keyword }) => keyword === 'TTL'),
		);
	const hasStorage: boolean = (storage?.settings?.settings ?? []).some(({ name }) => storageSettings.has(name));

	return [
		table.engine === 'Dictionary'
			? `It has no rows of its own: it shows the rows of the dictionary ${definition.dictionarySource}.`
			: '',
		findBaseEngine(table.engine) !== null ? 'The copy is not replicated.' : '',
		expires && !keepsTtl ? 'Its TTL is removed, so ClickHouse does not delete or move rows while you test.' : '',
		expires && keepsTtl ? 'It keeps its TTL, so ClickHouse deletes old rows, as in production.' : '',
		hasStorage ? 'It is stored on the default disk, not with its storage policy.' : '',
	]
		.filter(Boolean)
		.join(' ');
}

export function describeDictionary(source: DictionarySource): string {
	return source.kind === 'copy'
		? `ClickHouse cannot insert into a dictionary: it loads its rows from ${source.origin}. Put rows there, and this shows what the dictionary holds.`
		: `${notRealBehavior} ${source.reason} Here it loads from a MergeTree table with its columns, which you fill: the rows below.`;
}

export function describeDictionaryUpdates({ definition: { loading } }: TableEntry): string {
	const layout: string = loading?.layout ?? '';

	if (layout.endsWith('DIRECT')) {
		return 'It looks every key up in its source when asked, so it always has the latest rows, as in production.';
	}

	const lifetime: DictionaryLifetime | null = loading?.lifetime ?? null;
	const updateField: SourceParameter | undefined = loading?.parameters.find(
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

export function describeMissingTarget(view: string, targetName: string | null, model: SchemaModel): string {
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
