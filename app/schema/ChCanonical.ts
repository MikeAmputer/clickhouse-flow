/**
 * Canonical form of ClickHouse definitions, for comparing definitions taken from different databases.
 * Whitespace, comments and identifier quoting never matter. The name of the compared database is replaced
 * wherever ClickHouse stores it:
 *
 *   database.name of a table, database.table.column
 *   merge('database', 'regexp'), loop('database', 'table'), hasColumnInTable('database', 'table', 'column')
 *   mergeTreeIndex('database', 'table'), mergeTreeProjection('database', 'table', 'projection')
 *   remote|remoteSecure('host', 'database', 'table', ...), remote|remoteSecure('host', 'database.table', ...)
 *   cluster|clusterAllReplicas('cluster', 'database', 'table'), cluster|clusterAllReplicas('cluster', 'database.table')
 *   ENGINE = Distributed('cluster', 'database', 'table', ...)
 *   ENGINE = Buffer('database', 'table', ...), ENGINE = Merge('database', 'regexp')
 *   ENGINE = Dictionary('database.dictionary')
 *   ENGINE = Replicated*MergeTree('/path/with/database/segment', 'replica', ...)
 *   ENGINE = File('format', 'path/with/database/segment')
 *   SOURCE(CLICKHOUSE(DB 'database' ...)), SOURCE(CLICKHOUSE(QUERY 'SELECT ... FROM database.name'))
 *   dictionary('database.dictionary'), dictGet*('database.dictionary', ...), dictHas(...), dictIsIn(...),
 *   joinGet*('database.table', ...)
 *
 * With `maskEnvironment`, values that normally differ between deployments of one schema are masked too:
 *
 *   DEFINER = user SQL SECURITY ... For a materialized view the whole DEFINER = user SQL SECURITY DEFINER clause is
 *   dropped, since it is that view's default and is not always stored
 *   ENGINE = Distributed('cluster', ...)
 *   ENGINE = Kafka('brokers', 'topic', 'group', ...), SETTINGS kafka_broker_list, kafka_group_name of a table
 *   ENGINE = RabbitMQ SETTINGS rabbitmq_host_port, rabbitmq_address, rabbitmq_username, rabbitmq_password, rabbitmq_vhost
 *   ENGINE = NATS SETTINGS nats_url, nats_server_list, nats_username, nats_password, nats_token,
 *     nats_credential_file, nats_queue_group
 *   ENGINE = PostgreSQL|MySQL('host:port', 'database', 'table', 'user', 'password', ...)
 *   ENGINE = URL('scheme://host:port/path', ...), except the path
 *   ENGINE = S3('scheme://host:port/path'[, NOSIGN | 'key', 'secret'][, 'format'[, 'compression']], ...), only the scheme
 *     and host, the key and the secret, and ENGINE = S3(named_collection, ...), only the name
 *   SOURCE(<type>(HOST ... PORT ... USER ... PASSWORD ...)), and DB for sources other than CLICKHOUSE
 *
 * With `ignoreReplication`, Replicated* and Shared* MergeTree engines are reduced to their base engine
 * by dropping the prefix together with the leading path and replica arguments.
 *
 * `withoutDatabaseNames` applies the same rules to text meant for reading: the original SQL is kept as it is,
 * except that qualifiers of the compared database are dropped and its name inside arguments becomes {db}.
 */
import type { ChTable } from '@/app/db/tables';
import type { ChDefinition, DictionaryLoading } from './ChDefinition';
import { findExpressionNames, type NameUse } from './ChNames';
import { applyEdits, type Edit } from './edits';
import {
	parseExpressions,
	quoteIdentifier,
	quoteString,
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
	type Storage,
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
	definition: ChDefinition;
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
	const engine: string = canonicalizeEngine(table, definition.storage, options);

	if (!statement) {
		return {
			engine,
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
		? [{ ...rangeOf(storage.settings), text: sortSettings(storage.settings.settings, renderRange) }]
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
		engine,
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

function canonicalizeEngine(
	{ engine, engineFull }: DefinedTable['table'],
	storage: Storage | null,
	options: Normalization,
): string {
	const call: FunctionCall | null = storage?.engine ?? null;

	if (!call) {
		return canonicalText(engineFull || engine);
	}

	const context: Context = { options, placeholders: canonicalPlaceholders };

	return render(
		tokenize(engineFull),
		[
			...editNames(findExpressionNames([call]), context),
			...editCalls((visitor) => walkExpressions([call], visitor), context),
			...editEngine(call, context),
			...(options.maskEnvironment ? maskEngine(call) : []),
			...(options.ignoreReplication ? findReplicationEdits(call) : []),
		],
		call,
	);
}

function findNameEdits(
	{ names, loading }: ChDefinition,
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
			case 'join-table': {
				const { node } = use;

				return node.kind === 'string'
					? editQualifiedString(node, context)
					: node.parts.length === 2
						? editTableName(node.parts[0], node.parts[1], context)
						: [];
			}
			default:
				return [];
		}
	});
}

function editTableName(database: Name | null, table: Name, { options, placeholders }: Context): Edit[] {
	const renamed: string | undefined = options.objectNames.get(table.text);
	const edits: Edit[] = renamed === undefined ? [] : [{ ...rangeOf(table), text: quoteIdentifier(renamed) }];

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
			} else if (remoteTableFunctions.has(expression.name)) {
				edits.push(
					...(args.length > 2 ? editDatabaseArgument(args[1], context) : editQualifiedString(args[1], context)),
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
		? [{ ...rangeOf(argument), text: quoteString(placeholders.database) }]
		: [];
}

function editQualifiedString(argument: Expression | undefined, { options, placeholders }: Context): Edit[] {
	const dot: number = argument?.kind === 'string' ? argument.value.indexOf('.') : -1;

	return argument?.kind === 'string' && dot > 0 && options.databases.has(argument.value.slice(0, dot))
		? [{ ...rangeOf(argument), text: quoteString(`${placeholders.database}${argument.value.slice(dot)}`) }]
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

	return path === argument.value ? [] : [{ ...rangeOf(argument), text: quoteString(path) }];
}

function editSource(
	{ pairs }: KeyValueList,
	{ queryText, names }: DictionaryLoading,
	sql: string,
	{ options, placeholders }: Context,
): Edit[] {
	return pairs.flatMap(({ key, value }): Edit[] => {
		if (key === 'db') {
			const name: string = value.kind === 'string' ? value.value : sql.slice(value.start, value.end);

			return options.databases.has(name) ? [{ ...rangeOf(value), text: quoteString(placeholders.database) }] : [];
		}

		if (key !== 'query' || queryText === null) {
			return [];
		}

		const query: string = applyEdits(
			queryText,
			editNames(names, { options, placeholders: { ...placeholders, qualifier: `${placeholders.database}.` } }),
		);

		return query === queryText ? [] : [{ ...rangeOf(value), text: quoteString(query) }];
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
		: [{ ...rangeOf(definer.user), text: mask }];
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
	return url?.kind === 'string'
		? [{ ...rangeOf(url), text: quoteString(url.value.replace(/^\w+:\/\/[^/]*/, mask)) }]
		: [];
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
	return range ? [{ ...rangeOf(range), text: mask }] : [];
}

function findReplicationEdits(engine: FunctionCall | null): Edit[] {
	const baseEngine: string | null = engine && findBaseEngine(engine.name);

	if (!engine || baseEngine === null) {
		return [];
	}

	const args: Expression[] = engine.arguments ?? [];
	const hasReplicaArguments: boolean = args[0]?.kind === 'string' && args[1]?.kind === 'string';
	const kept: Expression[] = hasReplicaArguments ? args.slice(2) : args;

	return [
		{ ...rangeOf(engine.nameRange), text: baseEngine },
		...(kept.length === 0
			? removal({ start: engine.nameRange.end, end: engine.end })
			: hasReplicaArguments
				? removal({ start: args[0].start, end: kept[0].start })
				: []),
	];
}

export function findBaseEngine(engine: string): string | null {
	return engine.match(/^(?:Replicated|Shared)(\w*MergeTree)$/)?.[1] ?? null;
}

function sortSettings(settings: readonly Setting[], renderRange: (range: SourceRange) => string): string {
	return `SETTINGS ${settings.map(renderRange).sort().join(' , ')}`;
}

function withKeyword(tokens: readonly Token[], { start, end }: SourceRange): SourceRange {
	const position: number = tokens.findIndex((token) => token.start === start);

	return { start: tokens[position - 1].start, end };
}

function removal(range: SourceRange | null | undefined): Edit[] {
	return range && range.end > range.start ? [{ ...rangeOf(range), text: '' }] : [];
}

function rangeOf({ start, end }: SourceRange): SourceRange {
	return { start, end };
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
