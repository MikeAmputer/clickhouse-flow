/**
 * Brings definitions to one form, so that diff.ts can compare two databases. Spaces, comments and quotes around names
 * never matter. The name of the compared database becomes {compared_database}, so these two are equal:
 *
 *   SELECT a FROM shop_prod.orders        SELECT `a` FROM shop_dev.orders
 *
 * ClickHouse keeps the database name in many places: names of tables, arguments of functions (dictGet, remote), of
 * engines (Distributed, Buffer, Merge) and of dictionary sources, paths of ReplicatedMergeTree and File.
 *
 * Options:
 *
 *   ownerNames          owners of inner tables by UUID, from diff.ts. The UUID differs between servers, so the name of the
 *                       owner replaces it: .inner_id.<uuid> becomes .inner_id.<view>. This is done in the finished text,
 *                       because ClickHouse and people write such a name in many places: names, strings, paths, comments
 *   maskEnvironment     also hides values that differ between servers: hosts, users, passwords, clusters, DEFINER
 *   ignoreReplication   ReplicatedMergeTree('/path', 'replica') is the same as MergeTree
 *
 * `withoutDatabaseNames` is for people, not for comparing: it keeps the original text and only removes the database
 * name.
 */
import type { ChTable } from '@/app/db/tables';
import type { DictionaryLoading, LoadingQuery, ObjectDefinition } from './definition';
import { findExpressionNames, type NameUse } from './names';
import { applyEdits, findFirstFrom, replaceRange, type Edit } from './edits';
import { nameInnerTablesByOwner } from './innerTables';
import {
	findBaseEngine,
	findEnvironmentArguments,
	findPathArgument,
	removeReplicaArguments,
	type EnvironmentArguments,
} from './rules/engines';
import type { TableArgument } from './rules/tableArguments';
import {
	parseExpressions,
	quoteIdentifier,
	quoteString,
	textOf,
	tokenize,
	unquote,
	type CreateStatement,
	type Expression,
	type FunctionCall,
	type KeyValueList,
	type Name,
	type Setting,
	type SourceRange,
	type TableName,
	type Token,
} from './parser';

export type Normalization = {
	databases: ReadonlySet<string>;
	tableNames?: ReadonlySet<string>;
	columnNames?: ReadonlySet<string>;
	ownerNames: ReadonlyMap<string, string>;
	maskEnvironment: boolean;
	ignoreReplication: boolean;
};

export type CanonicalDefinition = {
	engine: string;
	ttl: string;
	query: string;
	clauses: string;
	elements: string[];
	columnOptions: ReadonlyMap<string, string>;
	comment: string;
	columnComments: ReadonlyMap<string, string>;
	whole: string;
};

export type DefinedTable = {
	table: Pick<ChTable, 'engine' | 'engineFull' | 'createCommand' | 'asSelect'>;
	definition: ObjectDefinition;
};

type Placeholders = {
	qualifier: string;
	database: string;
};

type Context = {
	options: Normalization;
	placeholders: Placeholders;
};

type RenderRange = (range: SourceRange) => string;

const canonicalPlaceholders: Placeholders = { qualifier: '{compared_database} .', database: '{compared_database}' };
const readablePlaceholders: Placeholders = { qualifier: '', database: '{db}' };
const mask = '?';
const plainIdentifierRegex = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const environmentSettings: ReadonlySet<string> = new Set([
	'kafka_broker_list',
	'kafka_group_name',
	'rabbitmq_host_port',
	'rabbitmq_address',
	'rabbitmq_username',
	'rabbitmq_password',
	'rabbitmq_vhost',
	'nats_url',
	'nats_server_list',
	'nats_username',
	'nats_password',
	'nats_token',
	'nats_credential_file',
	'nats_queue_group',
]);
const environmentParameters: ReadonlySet<string> = new Set(['host', 'port', 'user', 'password', 'db']);

export function canonicalizeDefinition(
	{ table, definition }: DefinedTable,
	options: Normalization,
): CanonicalDefinition {
	const { statement } = definition;
	const { ownerNames }: Normalization = options;
	const sql: string = table.createCommand;
	const tokens: Token[] = tokenize(sql);
	const engineName: string = render(tokenize(table.engineFull || table.engine), [], ownerNames);
	const renderSelect = (): string => render(tokenize(table.asSelect ?? ''), [], ownerNames);

	if (!statement) {
		return {
			engine: engineName,
			ttl: '',
			query: renderSelect(),
			clauses: '',
			elements: [],
			columnOptions: new Map(),
			comment: '',
			columnComments: new Map(),
			whole: render(tokens, [], ownerNames),
		};
	}

	const { columns, storage, dictionary, query, comment } = statement;
	const context: Context = { options, placeholders: canonicalPlaceholders };
	const nameEdits: Edit[] = findNameEdits(definition, statement, context);
	const edits: Edit[] = [
		...nameEdits,
		...(options.maskEnvironment ? findMasks(statement) : []),
		...(options.ignoreReplication ? findEngines(statement).flatMap(findReplicationEdits) : []),
	];
	const renderEdited: RenderRange = createRenderer(tokens, edits, ownerNames);
	const renderRange = (range: SourceRange | null | undefined): string => (range ? renderEdited(range) : '');
	const settings: Edit[] = storage?.settings
		? [replaceRange(storage.settings, sortSettings(storage.settings.settings, renderRange))]
		: [];
	const commentRange: SourceRange | null = comment && withKeyword(tokens, comment);
	const separateClauses = (storage?.clauses ?? []).filter(({ keyword }) => keyword !== 'UNIQUE KEY');
	const separateParts: (SourceRange | null | undefined)[] = [
		columns,
		storage?.engine,
		...separateClauses,
		dictionary?.primaryKey,
		query,
		commentRange,
	];
	const columnItems = (columns?.items ?? []).flatMap((item) => (item.kind === 'column' ? [item] : []));
	const otherItems = (columns?.items ?? []).filter((item) => item.kind !== 'column');
	const columnComments = columnItems.flatMap(({ modifiers }) =>
		modifiers.filter(({ keyword }) => keyword === 'COMMENT'),
	);

	return {
		engine: definition.storage?.engine ? renderRange(definition.storage.engine) : engineName,
		ttl: separateClauses
			.filter(({ keyword }) => keyword === 'TTL')
			.map(renderRange)
			.join(' '),
		query: query ? render(tokens, nameEdits, ownerNames, query) : renderSelect(),
		clauses: render(tokens, [...edits, ...settings, ...separateParts.flatMap(removal)], ownerNames, statement),
		elements: otherItems.map(renderRange).sort(),
		columnOptions: new Map(
			columnItems.map(({ name, modifiers }): [string, string] => [
				name.text,
				modifiers
					.filter(({ keyword }) => keyword !== 'COMMENT')
					.map(renderRange)
					.join(' '),
			]),
		),
		comment: renderRange(comment),
		columnComments: new Map(
			columnItems.map(({ name, modifiers }): [string, string] => [
				name.text,
				renderRange(modifiers.find(({ keyword }) => keyword === 'COMMENT')),
			]),
		),
		whole: render(
			tokens,
			[...edits, ...settings, ...[commentRange, ...columnComments].flatMap(removal)],
			ownerNames,
			statement,
		),
	};
}

export function canonicalExpression(sql: string, options: Normalization): string {
	const expressions: Expression[] = parseExpressions(sql)?.value ?? [];
	const context: Context = { options, placeholders: canonicalPlaceholders };

	return render(tokenize(sql), editNames(findExpressionNames(expressions), context), options.ownerNames);
}

export function canonicalText(sql: string): string {
	return render(tokenize(sql), [], new Map());
}

export function withoutDatabaseNames({ table, definition }: DefinedTable, options: Normalization): string {
	const { statement } = definition;
	const sql: string = table.createCommand;
	const context: Context = { options, placeholders: readablePlaceholders };

	const text: string = statement ? applyEdits(sql, findNameEdits(definition, statement, context)) : sql;

	return nameInnerTablesByOwner(text, options.ownerNames);
}

function findNameEdits({ names, loading }: ObjectDefinition, statement: CreateStatement, context: Context): Edit[] {
	const { name, target, asTable, refresh, timeSeriesTargets, dictionary } = statement;
	const tables: (TableName | null)[] = [
		name,
		target,
		asTable,
		...(refresh?.dependencies ?? []),
		...timeSeriesTargets.map(({ table }) => table),
	];

	return [
		...tables.flatMap((table) => (table ? editTableName(table.database, table.table, context) : [])),
		...editNames(names, context),
		...findEngines(statement).flatMap((engine) => editEnginePath(engine, context)),
		...(loading?.sourceType === 'CLICKHOUSE' && dictionary?.source?.arguments
			? editLoading(dictionary.source.arguments, loading, context)
			: []),
	];
}

function findEngines({ storage, timeSeriesTargets }: CreateStatement): FunctionCall[] {
	return [storage, ...timeSeriesTargets.map((target) => target.storage)].flatMap((part) => part?.engine ?? []);
}

function editNames(names: readonly NameUse[], context: Context): Edit[] {
	const { tableNames, columnNames } = context.options;
	const tables: Set<string> = new Set(
		names.flatMap((use) =>
			use.kind === 'table' && use.node.database ? [`${use.node.database.text}.${use.node.table.text}`] : [],
		),
	);

	const edits: Edit[] = names.flatMap((use): Edit[] => {
		switch (use.kind) {
			case 'table':
				return editTableName(use.node.database, use.node.table, context);
			case 'view-call':
				return editViewName(use.node, context);
			case 'set': {
				const [database, table] = use.node.parts;
				const mayBeColumn: boolean =
					use.mayBeColumn ||
					columnNames?.has(database.text) === true ||
					columnNames?.has(`${database.text}.${table?.text}`) === true;

				return table && (!mayBeColumn || tableNames?.has(table.text)) ? editTableName(database, table, context) : [];
			}
			case 'column': {
				const [database, table] = use.node.parts;

				return tables.has(`${database.text}.${table?.text}`) ? editTableName(database, table, context) : [];
			}
			case 'dictionary':
			case 'dictionary-table':
			case 'function-table':
			case 'join-table':
			case 'other-argument':
				return editTableArgument(use.node, context);
			default:
				return [];
		}
	});

	return [...new Map(edits.map((edit) => [edit.start, edit])).values()];
}

function editTableName(database: Name | null, table: Name, { options, placeholders }: Context): Edit[] {
	return database && options.databases.has(database.text)
		? [{ start: database.start, end: table.start, text: placeholders.qualifier }]
		: [];
}

function editViewName(node: TableName, context: Context): Edit[] {
	const { database, table }: TableName = node;
	const isOneName: boolean = database?.start === table.start;

	return isOneName && database && context.options.databases.has(database.text)
		? [replaceRange(node, `${context.placeholders.qualifier}${quoteIdentifier(table.text)}`)]
		: editTableName(database, table, context);
}

function editTableArgument(argument: TableArgument, context: Context): Edit[] {
	const { database, table }: TableArgument = argument;
	const { options, placeholders }: Context = context;

	if (argument.form === 'names') {
		const [first, second] = argument.names;

		return second ? editTableName(first, second, context) : [];
	}

	if (database === null || !options.databases.has(database)) {
		return [];
	}

	if (argument.form === 'separate') {
		return [replaceRange(argument.databaseRange, quoteString(placeholders.database))];
	}

	if (argument.form === 'alias') {
		return [replaceRange(argument.literal, quoteString(`${placeholders.database}.${table}`))];
	}

	const quote: (text: string) => string = argument.isString ? quoteString : quoteIdentifier;

	return [replaceRange(argument, quote(`${placeholders.database}.${table}`))];
}

function editEnginePath(engine: FunctionCall, context: Context): Edit[] {
	const argument: Expression | null = findPathArgument(engine);

	if (argument?.kind !== 'string' || !argument.value.includes('/')) {
		return [];
	}

	const path: string = argument.value
		.split('/')
		.map((segment) => editPathSegment(segment, context))
		.join('/');

	return path === argument.value ? [] : [replaceRange(argument, quoteString(path))];
}

function editPathSegment(segment: string, { options, placeholders }: Context): string {
	const { databases, tableNames }: Normalization = options;
	const dot: number = segment.indexOf('.');
	const isFullName: boolean =
		dot > 0 && databases.has(segment.slice(0, dot)) && tableNames?.has(segment.slice(dot + 1)) === true;

	if (databases.has(segment)) {
		return placeholders.database;
	}

	return isFullName ? `${placeholders.database}${segment.slice(dot)}` : segment;
}

const noQuery: LoadingQuery = { text: '', tree: null, names: [], expressions: [], condition: null };

function editLoading(
	{ pairs }: KeyValueList,
	{ query }: DictionaryLoading,
	{ options, placeholders }: Context,
): Edit[] {
	const { text, names, expressions, condition }: LoadingQuery = query ?? noQuery;
	const edits: Edit[] = editNames(names, {
		options,
		placeholders: { ...placeholders, qualifier: `${placeholders.database}.` },
	});
	const editPart = (original: SourceRange, part: SourceRange, isQuoted: boolean): Edit[] => {
		const edited: string = applyEdits(text, edits, part);

		return edited === textOf(text, part) ? [] : [replaceRange(original, isQuoted ? quoteString(edited) : edited)];
	};

	return [
		...expressions.flatMap(({ original, range }) => editPart(original, range, original.kind === 'string')),
		...pairs.flatMap(({ key, value, valueText }): Edit[] => {
			switch (key.toUpperCase()) {
				case 'DB':
					return options.databases.has(valueText) ? [replaceRange(value, quoteString(placeholders.database))] : [];
				case 'QUERY':
					return editPart(value, { start: 0, end: text.length }, true);
				case 'WHERE':
					return condition ? editPart(value, condition, true) : [];
				default:
					return [];
			}
		}),
	];
}

function findMasks({ kind, security, storage, dictionary }: CreateStatement): Edit[] {
	return [
		...maskSecurity(kind === 'materialized-view', security),
		...maskEngine(storage?.engine ?? null),
		...(storage?.settings?.settings ?? []).flatMap(({ name, value }) =>
			value && environmentSettings.has(name) ? maskRange(value) : [],
		),
		...(dictionary?.source?.arguments
			? maskSource(dictionary.source.arguments, dictionary.source.name.toUpperCase() === 'CLICKHOUSE')
			: []),
	];
}

function maskSecurity(isMaterializedView: boolean, { definer, mode }: CreateStatement['security']): Edit[] {
	if (!definer || !mode) {
		return [];
	}

	return isMaterializedView && mode.name === 'DEFINER'
		? [definer, mode].flatMap(removal)
		: [replaceRange(definer.user, mask)];
}

function maskEngine(engine: FunctionCall | null): Edit[] {
	const { url, hidden }: EnvironmentArguments = engine ? findEnvironmentArguments(engine) : { url: null, hidden: [] };

	return [
		...(url ? [replaceRange(url, quoteString(url.value.replace(/^\w+:\/\/[^/]*/, mask)))] : []),
		...hidden.flatMap(maskRange),
	];
}

function maskSource({ pairs }: KeyValueList, isClickHouse: boolean): Edit[] {
	return pairs.flatMap(({ key, value }): Edit[] => {
		if (value.kind === 'pairs') {
			return maskSource(value, isClickHouse);
		}

		return environmentParameters.has(key) && !(isClickHouse && key === 'db') ? maskRange(value) : [];
	});
}

function maskRange(range: SourceRange | undefined): Edit[] {
	return range ? [replaceRange(range, mask)] : [];
}

function findReplicationEdits(engine: FunctionCall): Edit[] {
	const baseEngine: string | null = findBaseEngine(engine.name);

	if (baseEngine === null) {
		return [];
	}

	return [replaceRange(engine.nameRange, baseEngine), ...removeReplicaArguments(engine)];
}

function sortSettings(settings: readonly Setting[], renderRange: (range: SourceRange) => string): string {
	return `SETTINGS ${settings.map(renderRange).sort().join(' , ')}`;
}

function withKeyword(tokens: readonly Token[], { start, end }: SourceRange): SourceRange {
	const position: number = tokens.findIndex((token) => token.start === start);

	return { start: tokens[position - 1].start, end };
}

function removal(range: SourceRange | null | undefined): Edit[] {
	return range && range.end > range.start ? [replaceRange(range, '')] : [];
}

function render(
	tokens: readonly Token[],
	edits: readonly Edit[],
	ownerNames: ReadonlyMap<string, string>,
	range: SourceRange = { start: 0, end: Infinity },
): string {
	return createRenderer(tokens, edits, ownerNames)(range);
}

function createRenderer(
	tokens: readonly Token[],
	edits: readonly Edit[],
	ownerNames: ReadonlyMap<string, string>,
): RenderRange {
	const widest: Map<number, Edit> = new Map();

	edits.forEach((edit) => {
		if (edit.end > (widest.get(edit.start)?.end ?? -1)) {
			widest.set(edit.start, edit);
		}
	});

	const sortedEdits: Edit[] = [...widest.values()].sort((a, b) => a.start - b.start);

	return ({ start, end }) => {
		const parts: string[] = [];
		let position: number = start;
		let next: number = findFirstFrom(sortedEdits, start);

		for (let index = findFirstFrom(tokens, start); index < tokens.length && tokens[index].start < end; index++) {
			const token: Token = tokens[index];

			if (token.kind === 'end' || token.start < position) {
				continue;
			}

			while (sortedEdits[next] && sortedEdits[next].start < token.start) {
				next++;
			}

			const edit: Edit | undefined = sortedEdits[next];

			if (edit && token.end > edit.start) {
				position = edit.end;
				parts.push(edit.text);
			} else {
				parts.push(renderToken(token));
			}
		}

		return nameInnerTablesByOwner(parts.filter(Boolean).join(' '), ownerNames);
	};
}

function renderToken({ kind, text }: Token): string {
	if (kind !== 'quoted') {
		return text;
	}

	const name: string = unquote(text);

	return plainIdentifierRegex.test(name) ? name : quoteIdentifier(name);
}
