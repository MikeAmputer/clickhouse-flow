/**
 * Canonical form of ClickHouse DDL, for comparing definitions taken from different databases.
 * Whitespace and identifier quoting never matter. The name of the compared database is replaced
 * wherever ClickHouse stores it:
 *
 *   database.name, but a column of the same shape (a Nested or Tuple column named like the database,
 *   or a column qualified by an `AS database` alias or a `WITH database AS (...)` query)
 *   is told apart by its position: a table follows FROM, JOIN (not ARRAY JOIN), IN, TO, ...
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
 *   DEFINER = user SQL SECURITY ..., before the query of a view. For a materialized view the whole
 *   DEFINER = user SQL SECURITY DEFINER clause is dropped, since it is that view's default and is not always stored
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
export type DdlNormalization = {
	databases: ReadonlySet<string>;
	tableNames?: ReadonlySet<string>;
	columnNames?: ReadonlySet<string>;
	objectNames: ReadonlyMap<string, string>;
	maskEnvironment: boolean;
	ignoreReplication: boolean;
};

export type DdlDefinition = {
	ttl: string;
	clauses: string;
	elements: string[];
	columnOptions: ReadonlyMap<string, string>;
	comment: string;
	columnComments: ReadonlyMap<string, string>;
	whole: string;
};

type Clause = {
	name: string;
	tokens: Token[];
};

type TokenKind = 'word' | 'identifier' | 'string' | 'symbol';

export type Token = {
	kind: TokenKind;
	value: string;
};

export type SourceToken = Token & {
	start: number;
	end: number;
};

export type TokenRange = {
	start: number;
	end: number;
};

const tablePositionWords: ReadonlySet<string> = new Set([
	'FROM',
	'JOIN',
	'IN',
	'TO',
	'INTO',
	'TABLE',
	'VIEW',
	'DICTIONARY',
	'EXISTS',
	'AS',
]);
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
const s3CompressionRegex = /^(?:auto|none|gzip|gz|deflate|brotli|br|xz|lzma|zstd|zst|lz4|bz2|snappy)$/i;
const databasePlaceholder = '{compared_database}';
const maskedValue: Token = { kind: 'symbol', value: '?' };

const tokenRegex = /'(?:[^'\\]|\\.|'')*'|`(?:[^`\\]|\\.|``)*`|"(?:[^"\\]|\\.|"")*"|[\p{L}\p{N}_$]+|\S/gu;
const plainIdentifierRegex = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
export const replicatedEngineRegex = /^(?:Replicated|Shared)(\w*MergeTree)$/;
export const qualifiedNameFunctionRegex = /^(?:[Dd]ictionary|dictGet\w*|dictHas|dictIsIn|joinGet\w*)$/;
const leadingDatabaseFunctions: ReadonlySet<string> = new Set([
	'merge',
	'loop',
	'hasColumnInTable',
	'mergeTreeIndex',
	'mergeTreeProjection',
]);
const remoteTableFunctions: ReadonlySet<string> = new Set(['remote', 'remoteSecure', 'cluster', 'clusterAllReplicas']);
const singleWordClauses: ReadonlySet<string> = new Set([
	'ENGINE',
	'TTL',
	'SETTINGS',
	'SOURCE',
	'LAYOUT',
	'LIFETIME',
	'RANGE',
]);
const twoWordClauses: ReadonlyMap<string, string> = new Map([
	['PARTITION', 'BY'],
	['PRIMARY', 'KEY'],
	['ORDER', 'BY'],
	['SAMPLE', 'BY'],
]);
const separatelyComparedClauses: ReadonlySet<string> = new Set([
	'ENGINE',
	'TTL',
	'PARTITION',
	'PRIMARY',
	'ORDER',
	'SAMPLE',
]);
export const expressionKeywords: ReadonlySet<string> = new Set(['DEFAULT', 'MATERIALIZED', 'ALIAS', 'EPHEMERAL']);
export const tableElements: ReadonlySet<string> = new Set(['INDEX', 'PROJECTION', 'CONSTRAINT']);
const columnOptionWords: ReadonlySet<string> = new Set([
	'COMMENT',
	'CODEC',
	'TTL',
	'STATISTICS',
	'SETTINGS',
	'PRIMARY',
	'HIERARCHICAL',
	'INJECTIVE',
	'IS_OBJECT_ID',
	'BIDIRECTIONAL',
]);

export function normalizeDdl(sql: string, options: DdlNormalization): string {
	return render(normalizeTokens(tokenize(sql), options));
}

export function splitDefinition(sql: string, options: DdlNormalization): DdlDefinition {
	const tokens: Token[] = normalizeTokens(tokenize(sql), options);
	const queryStart: number = findQueryStart(tokens);
	const end: number = queryStart < 0 ? tokens.length : queryStart;
	const trailingComment: Token[] =
		queryStart >= 0 && isCommentClause(tokens, tokens.length - 2) ? tokens.slice(-2) : [];

	const firstClause: number = findAtTopLevel(tokens, 0, end, (index) => clauseAt(tokens, index) !== null);
	const listLimit: number = firstClause < 0 ? end : firstClause;
	const listStart: number = tokens.findIndex((token, index) => index < listLimit && isSymbol(token, '('));
	const listEnd: number = listStart < 0 ? -1 : findClosingParenthesis(tokens, listStart);

	const elements: string[] = [];
	const columnOptions: Map<string, string> = new Map();
	const columnComments: Map<string, string> = new Map();

	if (listStart >= 0) {
		splitArguments(tokens, listStart).forEach((range) => {
			const definition: Token[] = tokens.slice(range.start, range.end);
			const first: Token = definition[0];

			if (first.kind === 'word' && tableElements.has(first.value)) {
				elements.push(render(definition));

				return;
			}

			const commentStart: number = findAtTopLevel(definition, 1, definition.length, (index) =>
				isCommentClause(definition, index),
			);
			const element: Token[] =
				commentStart < 0
					? definition
					: definition.filter((_, index) => index !== commentStart && index !== commentStart + 1);

			columnComments.set(first.value, commentStart < 0 ? '' : render([definition[commentStart + 1]]));

			const optionsStart: number = findAtTopLevel(element, 1, element.length, (index) =>
				isColumnOptionAt(element, index),
			);

			columnOptions.set(first.value, optionsStart < 0 ? '' : render(element.slice(optionsStart)));
		});
	}

	const outsideList: Token[] =
		listStart < 0 ? tokens.slice(0, end) : [...tokens.slice(0, listStart), ...tokens.slice(listEnd + 1, end)];
	const clauses: Clause[] = splitClauses(outsideList);
	const renderClauses = (selected: Clause[]): string => selected.map((clause) => render(clause.tokens)).join(' ');

	return {
		ttl: renderClauses(clauses.filter((clause) => clause.name === 'TTL')),
		clauses: renderClauses(
			clauses.filter((clause) => clause.name !== 'COMMENT' && !separatelyComparedClauses.has(clause.name)),
		),
		elements: elements.sort(),
		columnOptions,
		comment: [renderClauses(clauses.filter((clause) => clause.name === 'COMMENT')), render(trailingComment)]
			.join(' ')
			.trim(),
		columnComments,
		whole: render([
			...withoutComments(splitClauses(tokens.slice(0, end)).flatMap((clause) => clause.tokens)),
			...tokens.slice(end, tokens.length - trailingComment.length),
		]),
	};
}

export function withoutDatabaseNames(sql: string, options: DdlNormalization): string {
	const original: SourceToken[] = tokenize(sql);
	const normalized: Token[] = normalizeTokens(original, {
		...options,
		maskEnvironment: false,
		ignoreReplication: false,
	});

	let result: string = '';
	let copied: number = 0;

	original.forEach((token, index) => {
		const replacement: Token = normalized[index];

		if (replacement === token || token.start < copied) {
			return;
		}

		const isDroppedQualifier: boolean = replacement.kind === 'identifier' && replacement.value === databasePlaceholder;

		result += sql.slice(copied, token.start);

		if (isDroppedQualifier) {
			copied = original[index + 1].end;
		} else {
			const value: string = replacement.value.replaceAll(databasePlaceholder, '{db}');

			result += replacement.kind === 'string' ? `'${value}'` : `\`${value}\``;
			copied = token.end;
		}
	});

	return result + sql.slice(copied);
}

export function normalizeEngine(engineFull: string, options: DdlNormalization): string {
	const tokens: Token[] = normalizeTokens(tokenize(engineFull), options);

	if (tokens.length === 0) {
		return '';
	}

	const end: number = isSymbol(tokens[1], '(') ? findClosingParenthesis(tokens, 1) + 1 : 1;

	return render(tokens.slice(0, end));
}

export function tokenize(sql: string): SourceToken[] {
	return Array.from(sql.matchAll(tokenRegex), (match): SourceToken => {
		const text: string = match[0];
		const position = { start: match.index, end: match.index + text.length };

		if (text.length > 1 && text.startsWith("'")) {
			return { kind: 'string', value: text.slice(1, -1), ...position };
		}

		if (text.length > 1 && (text.startsWith('`') || text.startsWith('"'))) {
			return { kind: 'identifier', value: text.slice(1, -1), ...position };
		}

		return { kind: /[\p{L}\p{N}_$]/u.test(text) ? 'word' : 'symbol', value: text, ...position };
	});
}

function render(tokens: Token[]): string {
	return tokens
		.map((token) => {
			switch (token.kind) {
				case 'string':
					return `'${token.value}'`;
				case 'identifier':
					return plainIdentifierRegex.test(token.value) ? token.value : `\`${token.value}\``;
				default:
					return token.value;
			}
		})
		.join(' ');
}

export function findAtTopLevel(
	tokens: Token[],
	start: number,
	end: number,
	matches: (index: number) => boolean,
): number {
	let depth: number = 0;

	for (let index = start; index < end; index++) {
		if (isSymbol(tokens[index], '(')) {
			depth++;
		} else if (isSymbol(tokens[index], ')')) {
			depth--;
		} else if (depth === 0 && matches(index)) {
			return index;
		}
	}

	return -1;
}

function findQueryStart(tokens: Token[]): number {
	return findAtTopLevel(tokens, 0, tokens.length, (index) => {
		const next: Token | undefined = tokens[index + 1];

		return isWord(tokens[index], 'AS') && (isWord(next, 'SELECT') || isWord(next, 'WITH') || isSymbol(next, '('));
	});
}

function isCommentClause(tokens: Token[], index: number): boolean {
	return tokens[index]?.kind === 'word' && tokens[index].value === 'COMMENT' && tokens[index + 1]?.kind === 'string';
}

function withoutComments(tokens: Token[]): Token[] {
	return tokens.filter((_, index) => !isCommentClause(tokens, index) && !isCommentClause(tokens, index - 1));
}

export function isColumnOptionAt(tokens: Token[], index: number): boolean {
	const token: Token = tokens[index];
	const previous: Token = tokens[index - 1];

	if (token.kind !== 'word' || !columnOptionWords.has(token.value) || isOperator(previous)) {
		return false;
	}

	return previous.kind !== 'word' || !expressionKeywords.has(previous.value);
}

function isOperator(token: Token): boolean {
	return token.kind === 'symbol' && token !== maskedValue && !isSymbol(token, ')') && !isSymbol(token, ']');
}

function startsClauseExpression(tokens: Token[], index: number): boolean {
	if (index >= 1 && clauseAt(tokens, index - 1) === 'TTL') {
		return true;
	}

	if (index < 2) {
		return false;
	}

	const clause: string | null = clauseAt(tokens, index - 2);

	return clause !== null && twoWordClauses.get(clause) === tokens[index - 1].value;
}

export function clauseAt(tokens: Token[], index: number): string | null {
	const token: Token = tokens[index];
	const previous: Token | undefined = tokens[index - 1];

	if (token.kind !== 'word' || (previous && isOperator(previous)) || startsClauseExpression(tokens, index)) {
		return null;
	}

	if (singleWordClauses.has(token.value) || isCommentClause(tokens, index)) {
		return token.value;
	}

	const second: string | undefined = twoWordClauses.get(token.value);

	return second !== undefined && tokens[index + 1]?.value === second ? token.value : null;
}

function splitClauses(tokens: Token[]): Clause[] {
	const clauses: Clause[] = [{ name: '', tokens: [] }];
	let depth: number = 0;

	tokens.forEach((token, index) => {
		if (isSymbol(token, '(')) {
			depth++;
		} else if (isSymbol(token, ')')) {
			depth--;
		}

		const name: string | null = depth === 0 ? clauseAt(tokens, index) : null;

		if (name !== null) {
			clauses.push({ name, tokens: [] });
		}

		clauses[clauses.length - 1].tokens.push(token);
	});

	return clauses.map((clause) => (clause.name === 'SETTINGS' ? sortSettings(clause) : clause));
}

function sortSettings(clause: Clause): Clause {
	const assignments: Token[][] = [[]];
	let depth: number = 0;

	clause.tokens.slice(1).forEach((token) => {
		if (isSymbol(token, '(') || isSymbol(token, '[')) {
			depth++;
		} else if (isSymbol(token, ')') || isSymbol(token, ']')) {
			depth--;
		}

		if (depth === 0 && isSymbol(token, ',')) {
			assignments.push([]);
		} else {
			assignments[assignments.length - 1].push(token);
		}
	});

	assignments.sort((left, right) => (render(left) < render(right) ? -1 : 1));

	const comma: Token = { kind: 'symbol', value: ',' };

	return {
		name: clause.name,
		tokens: [
			clause.tokens[0],
			...assignments.flatMap((assignment, index) => (index === 0 ? assignment : [comma, ...assignment])),
		],
	};
}

function normalizeTokens(input: Token[], options: DdlNormalization): Token[] {
	const tokens: Token[] = options.ignoreReplication ? removeReplication(input) : [...input];

	tokens.forEach((token, index) => {
		if (token.kind === 'identifier') {
			const renamed: string | undefined = options.objectNames.get(token.value);

			if (renamed !== undefined) {
				tokens[index] = { kind: 'identifier', value: renamed };
			}
		}

		if (isDatabaseQualifier(tokens, index, options)) {
			tokens[index] = { kind: 'identifier', value: databasePlaceholder };
		}

		if (token.kind === 'word' && isSymbol(tokens[index + 1], '(')) {
			normalizeCall(tokens, token.value, splitArguments(tokens, index + 1), options);
		}

		if (isWord(token, 'SOURCE') && isSymbol(tokens[index + 1], '(') && isSymbol(tokens[index + 3], '(')) {
			normalizeSource(tokens, index + 2, options);
		}
	});

	if (!options.maskEnvironment) {
		return tokens;
	}

	maskHeaderAssignments(tokens);

	return removeMaterializedViewDefiner(tokens);
}

function removeMaterializedViewDefiner(tokens: Token[]): Token[] {
	if (!isWord(tokens[1], 'MATERIALIZED') || !isWord(tokens[2], 'VIEW')) {
		return tokens;
	}

	const queryStart: number = findQueryStart(tokens);
	const start: number = findAtTopLevel(
		tokens,
		0,
		queryStart < 0 ? tokens.length : queryStart,
		(index) =>
			isWord(tokens[index], 'DEFINER') && tokens[index + 2] === maskedValue && isWord(tokens[index + 5], 'DEFINER'),
	);

	return start < 0 ? tokens : [...tokens.slice(0, start), ...tokens.slice(start + 6)];
}

function normalizeCall(tokens: Token[], name: string, args: TokenRange[], options: DdlNormalization): void {
	const { databases, maskEnvironment } = options;

	if (qualifiedNameFunctionRegex.test(name)) {
		replaceQualifiedString(tokens, args[0], databases);
	} else if (name === 'Distributed') {
		replaceDatabaseArgument(tokens, args[1], databases);

		if (maskEnvironment) {
			maskArgument(tokens, args[0]);
		}
	} else if (name === 'Buffer' || name === 'Merge' || (leadingDatabaseFunctions.has(name) && args.length > 1)) {
		replaceDatabaseArgument(tokens, args[0], databases);
	} else if (remoteTableFunctions.has(name)) {
		replaceQualifiedString(tokens, args[1], databases);

		if (args.length > 2) {
			replaceDatabaseArgument(tokens, args[1], databases);
		}
	} else if (name === 'File') {
		replacePathSegments(tokens, args[1], databases);
	} else if (name === 'ReplicatedMergeTree' || replicatedEngineRegex.test(name)) {
		replacePathSegments(tokens, args[0], databases);
	} else if (maskEnvironment && name === 'Kafka') {
		[0, 2].forEach((position) => maskArgument(tokens, args[position]));
	} else if (maskEnvironment && (name === 'PostgreSQL' || name === 'MySQL')) {
		[0, 1, 3, 4].forEach((position) => maskArgument(tokens, args[position]));
	} else if (maskEnvironment && name === 'URL') {
		maskUrlHost(tokens, args[0]);
	} else if (maskEnvironment && name === 'S3') {
		maskS3Connection(tokens, args);
	}
}

function normalizeSource(tokens: Token[], typeIndex: number, options: DdlNormalization): void {
	const isClickHouse: boolean = tokens[typeIndex].value.toUpperCase() === 'CLICKHOUSE';
	const end: number = findClosingParenthesis(tokens, typeIndex + 1);

	for (let index = typeIndex + 2; index < end; index++) {
		const key: string = tokens[index].value.toUpperCase();
		const value: Token = tokens[index + 1];

		if (tokens[index].kind !== 'word' || (value.kind !== 'string' && value.kind !== 'word')) {
			continue;
		}

		if (key === 'DB' && isClickHouse) {
			if (options.databases.has(value.value)) {
				tokens[index + 1] = { kind: 'string', value: databasePlaceholder };
			}
		} else if (key === 'QUERY' && isClickHouse && value.kind === 'string') {
			const query: string = replaceQualifiersInText(value.value, options);

			if (query !== value.value) {
				tokens[index + 1] = { kind: 'string', value: query };
			}
		} else if (options.maskEnvironment && ['HOST', 'PORT', 'USER', 'PASSWORD', 'DB'].includes(key)) {
			tokens[index + 1] = maskedValue;
		}
	}
}

function replaceQualifiersInText(sql: string, options: DdlNormalization): string {
	const tokens: SourceToken[] = tokenize(sql);

	return tokens.reduceRight(
		(text: string, token, index) =>
			isDatabaseQualifier(tokens, index, options)
				? text.slice(0, token.start) + databasePlaceholder + text.slice(token.end)
				: text,
		sql,
	);
}

function maskHeaderAssignments(tokens: Token[]): void {
	const queryStart: number = findQueryStart(tokens);
	const end: number = queryStart < 0 ? tokens.length : queryStart;
	let depth: number = 0;
	let clause: string | null = null;

	for (let index = 0; index < end; index++) {
		const token: Token = tokens[index];

		if (isSymbol(token, '(')) {
			depth++;
		} else if (isSymbol(token, ')')) {
			depth--;
		}

		if (depth !== 0 || token.kind !== 'word') {
			continue;
		}

		clause = clauseAt(tokens, index) ?? clause;

		const isDefiner: boolean =
			isWord(token, 'DEFINER') && isWord(tokens[index + 3], 'SQL') && isWord(tokens[index + 4], 'SECURITY');
		const isSetting: boolean = clause === 'SETTINGS' && environmentSettings.has(token.value);

		if ((isDefiner || isSetting) && isSymbol(tokens[index + 1], '=') && index + 2 < end) {
			tokens[index + 2] = maskedValue;
		}
	}
}

function removeReplication(input: Token[]): Token[] {
	const tokens: Token[] = [...input];

	for (let index = 0; index < tokens.length; index++) {
		const token: Token = tokens[index];
		const match: RegExpMatchArray | null = token.kind === 'word' ? token.value.match(replicatedEngineRegex) : null;
		const inEnginePosition: boolean = index === 0 || isSymbol(tokens[index - 1], '=');

		if (!match || !inEnginePosition) {
			continue;
		}

		tokens[index] = { kind: 'word', value: match[1] };

		if (!isSymbol(tokens[index + 1], '(')) {
			continue;
		}

		const args: TokenRange[] = splitArguments(tokens, index + 1);
		const close: number = findClosingParenthesis(tokens, index + 1);
		const hasReplicaArguments: boolean =
			singleToken(tokens, args[0])?.kind === 'string' && singleToken(tokens, args[1])?.kind === 'string';
		const firstKept: number = hasReplicaArguments ? 2 : 0;

		if (args.length <= firstKept) {
			tokens.splice(index + 1, close - index);
		} else if (firstKept > 0) {
			tokens.splice(index + 2, args[firstKept].start - index - 2);
		}
	}

	return tokens;
}

function replaceDatabaseArgument(tokens: Token[], range: TokenRange | undefined, databases: ReadonlySet<string>): void {
	const token: Token | undefined = singleToken(tokens, range);

	if (range && token && token.kind !== 'symbol' && databases.has(token.value)) {
		tokens[range.start] = { kind: 'string', value: databasePlaceholder };
	}
}

function replaceQualifiedString(tokens: Token[], range: TokenRange | undefined, databases: ReadonlySet<string>): void {
	const token: Token | undefined = singleToken(tokens, range);

	if (!range || token?.kind !== 'string') {
		return;
	}

	const dot: number = token.value.indexOf('.');

	if (dot > 0 && databases.has(token.value.slice(0, dot))) {
		tokens[range.start] = { kind: 'string', value: `${databasePlaceholder}${token.value.slice(dot)}` };
	}
}

function replacePathSegments(tokens: Token[], range: TokenRange | undefined, databases: ReadonlySet<string>): void {
	const token: Token | undefined = singleToken(tokens, range);

	if (!range || token?.kind !== 'string' || !token.value.includes('/')) {
		return;
	}

	const path: string = token.value
		.split('/')
		.map((segment) => (databases.has(segment) ? databasePlaceholder : segment))
		.join('/');

	tokens[range.start] = { kind: 'string', value: path };
}

function maskArgument(tokens: Token[], range: TokenRange | undefined): void {
	if (range && singleToken(tokens, range)) {
		tokens[range.start] = maskedValue;
	}
}

function maskUrlHost(tokens: Token[], range: TokenRange | undefined): void {
	const url: Token | undefined = singleToken(tokens, range);

	if (range && url?.kind === 'string') {
		tokens[range.start] = { kind: 'string', value: url.value.replace(/^\w+:\/\/[^/]*/, '?') };
	}
}

function maskS3Connection(tokens: Token[], args: TokenRange[]): void {
	if (singleToken(tokens, args[0])?.kind === 'string') {
		maskUrlHost(tokens, args[0]);
	} else {
		maskArgument(tokens, args[0]);
	}

	const isUnsigned: boolean = singleToken(tokens, args[1])?.value.toUpperCase() === 'NOSIGN';
	const third: Token | undefined = singleToken(tokens, args[2]);

	if (!isUnsigned && third?.kind === 'string' && !s3CompressionRegex.test(third.value)) {
		[1, 2].forEach((position) => maskArgument(tokens, args[position]));
	}
}

function singleToken(tokens: Token[], range: TokenRange | undefined): Token | undefined {
	return range && range.end - range.start === 1 ? tokens[range.start] : undefined;
}

export function splitArguments(tokens: Token[], openIndex: number): TokenRange[] {
	const close: number = findClosingParenthesis(tokens, openIndex);
	const result: TokenRange[] = [];
	let depth: number = 0;
	let start: number = openIndex + 1;

	for (let index = openIndex + 1; index < close; index++) {
		if (isSymbol(tokens[index], '(') || isSymbol(tokens[index], '[')) {
			depth++;
		} else if (isSymbol(tokens[index], ')') || isSymbol(tokens[index], ']')) {
			depth--;
		} else if (depth === 0 && isSymbol(tokens[index], ',')) {
			result.push({ start, end: index });
			start = index + 1;
		}
	}

	if (start < close) {
		result.push({ start, end: close });
	}

	return result;
}

export function findClosingParenthesis(tokens: Token[], openIndex: number): number {
	let depth: number = 0;

	for (let index = openIndex; index < tokens.length; index++) {
		if (isSymbol(tokens[index], '(')) {
			depth++;
		} else if (isSymbol(tokens[index], ')') && --depth === 0) {
			return index;
		}
	}

	return tokens.length;
}

function isDatabaseQualifier(tokens: Token[], index: number, options: DdlNormalization): boolean {
	const name: string = tokens[index].value;

	if (!isQualifier(tokens, index) || !options.databases.has(name)) {
		return false;
	}

	const mayBeColumn: boolean =
		options.columnNames?.has(name) ||
		options.columnNames?.has(`${name}.${tokens[index + 2].value}`) ||
		declaresAlias(tokens, name);

	if (mayBeColumn && !isTablePosition(tokens, index)) {
		return false;
	}

	return (
		!options.tableNames?.has(name) ||
		options.tableNames.has(tokens[index + 2].value) ||
		isSymbol(tokens[index + 3], '.')
	);
}

function declaresAlias(tokens: Token[], name: string): boolean {
	return tokens.some((token, index) => {
		if (!isName(token) || token.value !== name || isSymbol(tokens[index + 1], '.')) {
			return false;
		}

		const previous: Token | undefined = tokens[index - 1];

		return (
			isWord(previous, 'AS') ||
			(isWord(tokens[index + 1], 'AS') &&
				isSymbol(tokens[index + 2], '(') &&
				(isWord(previous, 'WITH') || isSymbol(previous, ',')))
		);
	});
}

function isTablePosition(tokens: Token[], index: number): boolean {
	let first: number = index;

	while (isSymbol(tokens[first - 1], ',') && isSymbol(tokens[first - 3], '.')) {
		first -= 4;
	}

	const previous: Token | undefined = tokens[first - 1];

	if (previous?.kind !== 'word') {
		return false;
	}

	const word: string = previous.value.toUpperCase();

	if (word === 'JOIN') {
		return !isWord(tokens[first - 2], 'ARRAY');
	}

	if (word === 'ON') {
		return isWord(tokens[first - 2], 'DEPENDS');
	}

	return tablePositionWords.has(word);
}

export function isQualifier(tokens: Token[], index: number): boolean {
	return (
		isName(tokens[index]) &&
		isSymbol(tokens[index + 1], '.') &&
		isName(tokens[index + 2]) &&
		!isSymbol(tokens[index - 1], '.')
	);
}

export function isName(token: Token | undefined): boolean {
	return token?.kind === 'word' || token?.kind === 'identifier';
}

export function isWord(token: Token | undefined, value: string): boolean {
	return token?.kind === 'word' && token.value.toUpperCase() === value;
}

export function isSymbol(token: Token | undefined, value: string): boolean {
	return token?.kind === 'symbol' && token.value === value;
}
