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
 *   maskEnvironment     also hides values that differ between servers: hosts, users, passwords, clusters, DEFINER
 *   ignoreReplication   ReplicatedMergeTree('/path', 'replica') is the same as MergeTree
 *
 * `withoutDatabaseNames` is for people, not for comparing: it keeps the original text and only removes the database
 * name.
 */
import type { ChTable } from '@/app/db/tables';
import type { ObjectDefinition, DictionaryLoading } from './definition';
import { findExpressionNames, type NameUse } from './names';
import { findBaseEngine, removeReplicaArguments } from './replication';
import { applyEdits, replaceRange, type Edit } from './edits';
import {
	parseExpressions,
	quoteIdentifier,
	quoteString,
	textOf,
	tokenize,
	unquote,
	walkExpressions,
	walkStatement,
	type CreateStatement,
	type Expression,
	type FunctionCall,
	type KeyValueList,
	type Name,
	type Setting,
	type SourceRange,
	type Token,
	type Visitor,
} from './parser';

export type Normalization = {
	databases: ReadonlySet<string>;
	tableNames?: ReadonlySet<string>;
	columnNames?: ReadonlySet<string>;
	objectNames: ReadonlyMap<string, string>;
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

const canonicalPlaceholders: Placeholders = { qualifier: '{compared_database} .', database: '{compared_database}' };
const readablePlaceholders: Placeholders = { qualifier: '', database: '{db}' };
const mask = '?';
const plainIdentifierRegex = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const s3CompressionRegex = /^(?:auto|none|gzip|gz|deflate|brotli|br|xz|lzma|zstd|zst|lz4|bz2|snappy)$/i;
const leadingDatabaseFunctions: ReadonlySet<string> = new Set([
	'merge',
	'loop',
	'hasColumnInTable',
	'mergeTreeIndex',
	'mergeTreeProjection',
]);
const remoteTableFunctions: ReadonlySet<string> = new Set(['remote', 'remoteSecure', 'cluster', 'clusterAllReplicas']);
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
	const sql: string = table.createCommand;
	const tokens: Token[] = tokenize(sql);
	const engineName: string = canonicalText(table.engineFull || table.engine);

	if (!statement) {
		return {
			engine: engineName,
			ttl: '',
			query: canonicalText(table.asSelect ?? ''),
			clauses: '',
			elements: [],
			columnOptions: new Map(),
			comment: '',
			columnComments: new Map(),
			whole: render(tokens, []),
		};
	}

	const { columns, storage, dictionary, query, comment } = statement;
	const context: Context = { options, placeholders: canonicalPlaceholders };
	const nameEdits: Edit[] = findNameEdits(definition, statement, sql, context);
	const edits: Edit[] = [
		...nameEdits,
		...(options.maskEnvironment ? findMasks(statement) : []),
		...(options.ignoreReplication ? findReplicationEdits(storage?.engine ?? null) : []),
	];
	const renderRange = (range: SourceRange | null | undefined): string => (range ? render(tokens, edits, range) : '');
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
		query: query ? render(tokens, nameEdits, query) : canonicalText(table.asSelect ?? ''),
		clauses: render(tokens, [...edits, ...settings, ...separateParts.flatMap(removal)], statement),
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
		whole: render(tokens, [...edits, ...settings, ...[commentRange, ...columnComments].flatMap(removal)], statement),
	};
}

export function canonicalExpression(sql: string, options: Normalization): string {
	const expressions: Expression[] = parseExpressions(sql)?.value ?? [];
	const context: Context = { options, placeholders: canonicalPlaceholders };

	return render(tokenize(sql), [
		...editNames(findExpressionNames(expressions), context),
		...editCalls((visitor) => walkExpressions(expressions, visitor), context),
	]);
}

export function canonicalText(sql: string): string {
	return render(tokenize(sql), []);
}

export function withoutDatabaseNames({ table, definition }: DefinedTable, options: Normalization): string {
	const sql: string = table.createCommand;

	return definition.statement
		? applyEdits(
				sql,
				findNameEdits(definition, definition.statement, sql, { options, placeholders: readablePlaceholders }),
			)
		: sql;
}

function findNameEdits(
	{ names, loading }: ObjectDefinition,
	statement: CreateStatement,
	sql: string,
	context: Context,
): Edit[] {
	const { name, target, asTable, refresh, storage, dictionary } = statement;

	return [
		...[name, target, asTable, ...(refresh?.dependencies ?? [])].flatMap((table) =>
			table ? editTableName(table.database, table.table, context) : [],
		),
		...editNames(names, context),
		...editCalls((visitor) => walkStatement(statement, visitor), context),
		...editEngine(storage?.engine ?? null, context),
		...(loading?.sourceType === 'CLICKHOUSE' && dictionary?.source?.arguments
			? editSource(dictionary.source.arguments, loading, sql, context)
			: []),
	];
}

function editNames(names: readonly NameUse[], context: Context): Edit[] {
	const { tableNames, columnNames } = context.options;
	const tables: Set<string> = new Set(
		names.flatMap((use) =>
			use.kind === 'table' && use.node.database ? [`${use.node.database.text}.${use.node.table.text}`] : [],
		),
	);

	return names.flatMap((use): Edit[] => {
		switch (use.kind) {
			case 'table':
				return editTableName(use.node.database, use.node.table, context);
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
			case 'join-table':
				return editQualifiedName(use.node, context);
			default:
				return [];
		}
	});
}

function editTableName(database: Name | null, table: Name, { options, placeholders }: Context): Edit[] {
	const renamed: string | undefined = options.objectNames.get(table.text);
	const edits: Edit[] = renamed === undefined ? [] : [replaceRange(table, quoteIdentifier(renamed))];

	return database && options.databases.has(database.text)
		? [{ start: database.start, end: table.start, text: placeholders.qualifier }, ...edits]
		: edits;
}

function editCalls(walk: (visitor: Visitor) => void, context: Context): Edit[] {
	const edits: Edit[] = [];

	walk({
		visitExpression: (expression) => {
			if (expression.kind !== 'function') {
				return;
			}

			const args: Expression[] = expression.arguments ?? [];

			if (leadingDatabaseFunctions.has(expression.name) && args.length > 1) {
				edits.push(...editDatabaseArgument(args[0], context));
			} else if (expression.name === 'loop') {
				edits.push(...editQualifiedName(args[0], context));
			} else if (remoteTableFunctions.has(expression.name)) {
				edits.push(
					...editQualifiedName(args[1], context),
					...(args.length > 2 ? editDatabaseArgument(args[1], context) : []),
				);
			}
		},
	});

	return edits;
}

function editEngine(engine: FunctionCall | null, context: Context): Edit[] {
	const [first, second] = engine?.arguments ?? [];

	switch (engine?.name) {
		case 'Distributed':
			return editDatabaseArgument(second, context);
		case 'Buffer':
		case 'Merge':
			return editDatabaseArgument(first, context);
		case 'Dictionary':
			return editQualifiedString(first, context);
		case 'File':
			return editPath(second, context);
		default:
			return engine && findBaseEngine(engine.name) ? editPath(first, context) : [];
	}
}

function editDatabaseArgument(argument: Expression | undefined, { options, placeholders }: Context): Edit[] {
	const name: string | null =
		argument?.kind === 'string'
			? argument.value
			: argument?.kind === 'identifier' && argument.parts.length === 1
				? argument.parts[0].text
				: null;

	return argument && name !== null && options.databases.has(name)
		? [replaceRange(argument, quoteString(placeholders.database))]
		: [];
}

function editQualifiedName(argument: Expression | undefined, context: Context): Edit[] {
	return argument?.kind === 'identifier' && argument.parts.length === 2
		? editTableName(argument.parts[0], argument.parts[1], context)
		: editQualifiedString(argument, context);
}

function editQualifiedString(argument: Expression | undefined, { options, placeholders }: Context): Edit[] {
	const dot: number = argument?.kind === 'string' ? argument.value.indexOf('.') : -1;

	return argument?.kind === 'string' && dot > 0 && options.databases.has(argument.value.slice(0, dot))
		? [replaceRange(argument, quoteString(`${placeholders.database}${argument.value.slice(dot)}`))]
		: [];
}

function editPath(argument: Expression | undefined, { options, placeholders }: Context): Edit[] {
	if (argument?.kind !== 'string' || !argument.value.includes('/')) {
		return [];
	}

	const path: string = argument.value
		.split('/')
		.map((segment) => (options.databases.has(segment) ? placeholders.database : segment))
		.join('/');

	return path === argument.value ? [] : [replaceRange(argument, quoteString(path))];
}

function editSource(
	{ pairs }: KeyValueList,
	{ queryText, names }: DictionaryLoading,
	sql: string,
	{ options, placeholders }: Context,
): Edit[] {
	return pairs.flatMap(({ key, value }): Edit[] => {
		if (key === 'db') {
			const name: string = value.kind === 'string' ? value.value : textOf(sql, value);

			return options.databases.has(name) ? [replaceRange(value, quoteString(placeholders.database))] : [];
		}

		if (key !== 'query' || queryText === null) {
			return [];
		}

		const query: string = applyEdits(
			queryText,
			editNames(names, { options, placeholders: { ...placeholders, qualifier: `${placeholders.database}.` } }),
		);

		return query === queryText ? [] : [replaceRange(value, quoteString(query))];
	});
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
	const args: Expression[] = engine?.arguments ?? [];
	const maskArguments = (...positions: number[]): Edit[] => positions.flatMap((position) => maskRange(args[position]));

	switch (engine?.name) {
		case 'Distributed':
			return maskArguments(0);
		case 'Kafka':
			return maskArguments(0, 2);
		case 'PostgreSQL':
		case 'MySQL':
			return maskArguments(0, 1, 3, 4);
		case 'URL':
			return maskUrlHost(args[0]);
		case 'S3': {
			const [url, access, third] = args;
			const isUnsigned: boolean =
				(access?.kind === 'identifier' && access.parts[0].text.toUpperCase() === 'NOSIGN') ||
				(access?.kind === 'string' && access.value.toUpperCase() === 'NOSIGN');
			const hasKeys: boolean = !isUnsigned && third?.kind === 'string' && !s3CompressionRegex.test(third.value);

			return [
				...(url?.kind === 'string' ? maskUrlHost(url) : maskArguments(0)),
				...(hasKeys ? maskArguments(1, 2) : []),
			];
		}
		default:
			return [];
	}
}

function maskUrlHost(url: Expression | undefined): Edit[] {
	return url?.kind === 'string' ? [replaceRange(url, quoteString(url.value.replace(/^\w+:\/\/[^/]*/, mask)))] : [];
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

function findReplicationEdits(engine: FunctionCall | null): Edit[] {
	const baseEngine: string | null = engine && findBaseEngine(engine.name);

	if (!engine || baseEngine === null) {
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
	range: SourceRange = { start: 0, end: Infinity },
): string {
	const widest: Map<number, Edit> = new Map();
	const parts: string[] = [];
	let position: number = range.start;

	edits.forEach((edit) => {
		if (edit.end > (widest.get(edit.start)?.end ?? -1)) {
			widest.set(edit.start, edit);
		}
	});

	const pending: Edit[] = [...widest.values()].sort((a, b) => a.start - b.start);
	let next: number = 0;

	tokens.forEach((token) => {
		if (token.kind === 'end' || token.start < position || token.start >= range.end) {
			return;
		}

		while (pending[next] && pending[next].start < token.start) {
			next++;
		}

		const edit: Edit | undefined = pending[next];

		if (edit && token.end > edit.start) {
			position = edit.end;
			parts.push(edit.text);
		} else {
			parts.push(renderToken(token));
		}
	});

	return parts.filter(Boolean).join(' ');
}

function renderToken({ kind, text }: Token): string {
	if (kind !== 'quoted') {
		return text;
	}

	const name: string = unquote(text);

	return plainIdentifierRegex.test(name) ? name : quoteIdentifier(name);
}
