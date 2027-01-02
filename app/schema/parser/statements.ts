/**
 * Reads CREATE statements, after ParserCreateQuery.cpp, ParserDictionary.cpp, ParserRefreshStrategy.cpp and
 * ParserViewTargets.cpp in src/Parsers of ClickHouse (Copyright 2016-2026 ClickHouse, Inc., Apache License 2.0).
 * [x] may be missing, a | b is one of the two:
 *
 *   CREATE | ATTACH | REPLACE [OR REPLACE] [TEMPORARY] TABLE name [(list)] [storage] [AS query | function(...) | table]
 *   CREATE [OR REPLACE] [MATERIALIZED] VIEW name [REFRESH ...] [TO table] [(list)] [storage] AS query
 *   CREATE LIVE | WINDOW VIEW name ..., on older servers
 *   CREATE DICTIONARY name (list) PRIMARY KEY a, b SOURCE(...) LIFETIME(...) LAYOUT(...) RANGE(...) SETTINGS(...)
 *
 *   list       name Type [NOT NULL] [DEFAULT | MATERIALIZED | ALIAS expression | EPHEMERAL] [COMMENT 'text']
 *              [CODEC(...)] [STATISTICS(...)] [TTL expression] [PRIMARY KEY] [SETTINGS (...)] ...
 *              INDEX name expression TYPE type [GRANULARITY n]
 *              CONSTRAINT name CHECK | ASSUME expression
 *              PROJECTION name (query) [WITH SETTINGS (...)] | PROJECTION name INDEX list TYPE type
 *   storage    ENGINE = name[(...)] [PARTITION BY] [PRIMARY KEY] [ORDER BY] [UNIQUE KEY] [SAMPLE BY] [TTL] [SETTINGS]
 *              After ENGINE = TimeSeries: SAMPLES | TAGS | METRICS | ... table, or SAMPLES INNER COLUMNS (list) and
 *              SAMPLES INNER ENGINE = name ... Each of them is one item of `timeSeriesTargets`
 *   REFRESH    AFTER | EVERY interval [OFFSET interval] [RANDOMIZE FOR interval] [DEPENDS ON table, ...]
 *              [SETTINGS ...] [APPEND [INCREMENTAL]]
 *   source     SOURCE(name(key value key value key (key value) ...)), without commas. A name means the same as a string:
 *              `valueText` is my-table for TABLE `my-table` and for TABLE 'my-table'
 *
 * After the name, we accept clauses in any order.
 *
 * `parameters` are the parameters of a view, such as {since:Date}. They may stand anywhere in its query, so we search the
 * whole statement for them, also the parts that we cannot read.
 */

import type {
	ColumnDefault,
	ColumnDefinition,
	ColumnModifier,
	CreateStatement,
	DataType,
	DictionaryDefinition,
	Expression,
	FunctionCall,
	Interval,
	ItemList,
	KeyValue,
	KeyValueCall,
	KeyValueList,
	ListItem,
	Name,
	OtherDefinition,
	QueryParameter,
	RefreshDefinition,
	Security,
	Select,
	Setting,
	SourceRange,
	StatementKind,
	Storage,
	StorageClause,
	StorageKeyword,
	TableName,
	TimeSeriesTarget,
} from './ast';
import { Cursor, fail } from './Cursor';
import { parseDataType } from './dataTypes';
import {
	parseCompoundIdentifier,
	parseExpression,
	parseExpressionList,
	parseFunction,
	parseSettings,
	queryStarts,
	readFragments,
} from './expressions';
import { findIntervalUnit, type IntervalUnit } from './intervals';
import { createCall, readName, textOf } from './nodes';
import { parseQuery, parseSelect, parseTableName } from './queries';

const storageKeywords = [
	'PARTITION BY',
	'PRIMARY KEY',
	'ORDER BY',
	'UNIQUE KEY',
	'SAMPLE BY',
	'TTL',
] as const satisfies readonly StorageKeyword[];
const statementKinds: readonly string[] = ['TABLE', 'VIEW', 'DICTIONARY'];
const defaultKeywords = ['DEFAULT', 'MATERIALIZED', 'ALIAS', 'EPHEMERAL', 'AUTO_INCREMENT'] as const;
const modifierKeywords = [
	'COLLATE',
	'COMMENT',
	'CODEC',
	'STATISTICS',
	'TTL',
	'PRIMARY KEY',
	'SETTINGS',
	'EXPRESSION',
] as const;
const modifierStarts: readonly string[] = [...modifierKeywords, 'NULL', 'NOT NULL'];
const attributeFlags: readonly string[] = ['HIERARCHICAL', 'BIDIRECTIONAL', 'INJECTIVE', 'IS_OBJECT_ID'];
const itemKeywords: readonly string[] = ['INDEX', 'CONSTRAINT', 'PROJECTION', 'PRIMARY KEY', 'FOREIGN KEY', 'CODEC'];
const timeSeriesTargetKeywords: readonly string[] = [
	'SAMPLES',
	'DATA',
	'RECENT SAMPLES',
	'TAGS',
	'TIME RANGES',
	'METRIC FAMILIES',
	'METRICS',
];

export function parseCreateStatement(cursor: Cursor): CreateStatement {
	const start: number = cursor.position;
	const security: Security = { definer: null, mode: null };
	const kind: StatementKind = parseStatementKind(cursor, security);

	cursor.takeKeyword('IF NOT EXISTS');

	const statement: CreateStatement = {
		kind,
		security,
		name: parseTableName(cursor),
		refresh: null,
		target: null,
		columns: null,
		storage: null,
		timeSeriesTargets: [],
		dictionary: kind === 'dictionary' ? createDictionary() : null,
		asTable: null,
		asFunction: null,
		query: null,
		parameters: [],
		comment: null,
		start: 0,
		end: 0,
	};

	while (!cursor.isAtEnd) {
		const position: number = cursor.position;
		const isParsed: boolean = cursor.attempt(() => (parseStatementPart(cursor, statement) ? true : fail())) !== null;

		if (!isParsed && !cursor.isTolerant) {
			fail();
		}

		if (!isParsed) {
			cursor.advance();
			cursor.reportUnreadable(cursor.rangeFrom(position));
		}
	}

	return { ...statement, parameters: findParameters(cursor, start), ...cursor.rangeFrom(start) };
}

export function parseFunctionStatement(cursor: Cursor): Expression {
	cursor.expectAnyKeyword(['CREATE OR REPLACE FUNCTION', 'CREATE FUNCTION']);
	cursor.takeKeyword('IF NOT EXISTS');
	cursor.expectName();

	if (cursor.takeKeyword('ON CLUSTER') && cursor.takeString() === null) {
		parseCompoundIdentifier(cursor);
	}

	cursor.expectKeyword('AS');

	return parseExpression(cursor, 'none');
}

export function parseStorage(cursor: Cursor): Storage {
	const start: number = cursor.position;
	const engine: FunctionCall | null = cursor.isAtEnd ? null : parseEngine(cursor);
	const storage: Storage = { engine, clauses: [], settings: null, start: 0, end: 0 };

	while (parseStoragePart(cursor, storage));

	return { ...storage, ...cursor.rangeFrom(start) };
}

function parseStatementKind(cursor: Cursor, security: Security): StatementKind {
	cursor.expectAnyKeyword(['CREATE OR REPLACE', 'CREATE', 'ATTACH', 'REPLACE']);

	while (parseSecurity(cursor, security));

	const isMaterialized: boolean = cursor.takeKeyword('MATERIALIZED');

	cursor.takeAnyKeyword(['TEMPORARY', 'LIVE', 'WINDOW']);

	if (cursor.isTolerant) {
		skipUnknownWords(cursor);
	}

	switch (cursor.takeAnyKeyword(['TABLE', 'VIEW', 'DICTIONARY'])) {
		case 'VIEW':
			return isMaterialized ? 'materialized-view' : 'view';
		case 'TABLE':
			return 'table';
		case 'DICTIONARY':
			return 'dictionary';
		default:
			return fail();
	}
}

function skipUnknownWords(cursor: Cursor): void {
	const start: number = cursor.position;

	while (cursor.current.kind === 'word' && !statementKinds.includes(cursor.current.keyword)) {
		cursor.advance();
	}

	if (cursor.position > start) {
		cursor.reportUnreadable(cursor.rangeFrom(start));
	}
}

function createDictionary(): DictionaryDefinition {
	return { primaryKey: null, source: null, layout: null, lifetime: null, range: null };
}

function parseStatementPart(cursor: Cursor, statement: CreateStatement): boolean {
	const start: number = cursor.position;

	if (statement.dictionary && parseDictionaryPart(cursor, statement.dictionary)) {
		return true;
	}

	if (parseSecurity(cursor, statement.security) || cursor.takeAnyKeyword(['POPULATE', 'EMPTY', 'CLONE'])) {
		return true;
	}

	if (cursor.takeKeyword('ON CLUSTER')) {
		return cursor.takeString() !== null || parseCompoundIdentifier(cursor) !== null;
	}

	if (cursor.takeKeyword('TO INNER UUID') || cursor.takeKeyword('FROM')) {
		return cursor.takeString() !== null;
	}

	if (cursor.takeKeyword('TO')) {
		statement.target = parseTableName(cursor);

		return true;
	}

	if (cursor.takeKeyword('REFRESH')) {
		statement.refresh = parseRefresh(cursor, start);

		return true;
	}

	if (cursor.isSymbol('(')) {
		const list: ItemList = parseItemList(cursor);

		statement.columns ??= list;

		return true;
	}

	if (cursor.isKeyword('COMMENT') && cursor.peek(1).kind === 'string') {
		cursor.advance();

		const valueStart: number = cursor.position;

		statement.comment = { kind: 'string', value: cursor.expectString(), ...cursor.rangeFrom(valueStart) };

		return true;
	}

	if (cursor.takeKeyword('AS')) {
		return parseStatementSource(cursor, statement);
	}

	return parseTimeSeriesTarget(cursor, statement) || parseStatementStorage(cursor, statement);
}

function parseStatementStorage(cursor: Cursor, statement: CreateStatement): boolean {
	const start: number = cursor.position;
	const storage: Storage = statement.storage ?? { engine: null, clauses: [], settings: null, start: 0, end: 0 };
	const hasEngine: boolean = cursor.takeKeyword('ENGINE');

	if (hasEngine) {
		cursor.takeSymbol('=');
		storage.engine = parseEngine(cursor);
	} else if (!parseStoragePart(cursor, storage)) {
		return false;
	}

	const { start: from, end } = cursor.rangeFrom(start);

	storage.start = statement.storage ? storage.start : from;
	storage.end = end;
	statement.storage = storage;

	return true;
}

function findParameters(cursor: Cursor, start: number): QueryParameter[] {
	const { position: end, unreadable }: Cursor = cursor;
	const parameters: Map<string, QueryParameter> = new Map();

	for (let position: number = start; position < end; position++) {
		cursor.position = position;

		const parameter: QueryParameter | null = cursor.isSymbol('{')
			? cursor.attempt(() => parseQueryParameter(cursor))
			: null;

		if (parameter && !parameters.has(parameter.name.text)) {
			parameters.set(parameter.name.text, parameter);
		}
	}

	cursor.position = end;
	cursor.unreadable = unreadable;

	return Array.from(parameters.values());
}

function parseQueryParameter(cursor: Cursor): QueryParameter {
	const start: number = cursor.position;

	cursor.expectSymbol('{');

	const name: Name = cursor.expectName();

	cursor.expectSymbol(':');

	const type: DataType = parseDataType(cursor);

	cursor.expectSymbol('}');

	return { name, type, ...cursor.rangeFrom(start) };
}

function parseStatementSource(cursor: Cursor, statement: CreateStatement): boolean {
	if (cursor.isSymbol('(') || cursor.isAnyKeyword(queryStarts)) {
		statement.query = parseQuery(cursor);
	} else if (cursor.isName() && cursor.isSymbol('(', 1)) {
		statement.asFunction = parseFunction(cursor);
	} else if (cursor.takeKeyword('NOT REPLICATED') || cursor.takeKeyword('REPLICATED')) {
		return true;
	} else {
		statement.asTable = parseTableName(cursor);
	}

	return true;
}

function parseTimeSeriesTarget(cursor: Cursor, statement: CreateStatement): boolean {
	const start: number = cursor.position;
	const add = (target: Partial<TimeSeriesTarget>): boolean => {
		statement.timeSeriesTargets.push({
			table: null,
			columns: null,
			storage: null,
			...target,
			...cursor.rangeFrom(start),
		});

		return true;
	};

	if (statement.storage?.engine?.name !== 'TimeSeries' || !cursor.takeAnyKeyword(timeSeriesTargetKeywords)) {
		return false;
	}

	if (cursor.takeKeyword('INNER UUID')) {
		return cursor.takeString() !== null;
	}

	if (cursor.takeKeyword('INNER COLUMNS')) {
		return add({ columns: parseItemList(cursor) });
	}

	if (cursor.isKeyword('INNER ENGINE') || cursor.isKeyword('ENGINE')) {
		cursor.takeKeyword('INNER');
		cursor.advance();
		cursor.takeSymbol('=');

		return add({ storage: parseStorage(cursor) });
	}

	return add({ table: parseTableName(cursor) });
}

function parseSecurity(cursor: Cursor, security: Security): boolean {
	const start: number = cursor.position;

	if (cursor.takeKeyword('SQL SECURITY')) {
		const name = cursor.expectAnyKeyword(['DEFINER', 'INVOKER', 'NONE'] as const);

		security.mode = { name, ...cursor.rangeFrom(start) };

		return true;
	}

	if (!cursor.takeKeyword('DEFINER')) {
		return false;
	}

	cursor.takeSymbol('=');

	const userStart: number = cursor.position;

	if (cursor.takeString() === null) {
		cursor.expectName();
	}

	if (cursor.takeSymbol('@') && cursor.takeString() === null) {
		parseCompoundIdentifier(cursor);
	}

	security.definer = { user: cursor.rangeFrom(userStart), ...cursor.rangeFrom(start) };

	return true;
}

function parseEngine(cursor: Cursor): FunctionCall {
	const start: number = cursor.position;

	if (cursor.isName() && cursor.isSymbol('(', 1)) {
		return parseFunction(cursor);
	}

	const { text }: Name = cursor.expectName();
	const nameRange: SourceRange = cursor.rangeFrom(start);

	return createCall(text, nameRange, null, nameRange, false);
}

function parseStoragePart(cursor: Cursor, storage: Storage): boolean {
	const start: number = cursor.position;

	if (cursor.takeKeyword('SETTINGS')) {
		const settings: Setting[] = parseSettings(cursor);

		storage.settings ??= { settings, ...cursor.rangeFrom(start) };

		return true;
	}

	const keyword: StorageKeyword | null = cursor.takeAnyKeyword(storageKeywords);

	if (!keyword) {
		return false;
	}

	const bodyStart: number = cursor.position;
	const expressions: Expression[] = parseStorageBody(cursor, keyword);
	const clause: StorageClause = {
		keyword,
		body: cursor.rangeFrom(bodyStart),
		expressions,
		...cursor.rangeFrom(start),
	};

	storage.clauses.push(clause);

	return true;
}

function parseStorageBody(cursor: Cursor, keyword: StorageKeyword): Expression[] {
	if (keyword === 'TTL') {
		return cursor.list(() => parseTtl(cursor)).flat();
	}

	if (keyword !== 'ORDER BY') {
		return [parseExpression(cursor)];
	}

	const key: Expression | null = cursor.attempt(() => parseSortingKey(cursor));

	if (key) {
		return [key];
	}

	cursor.takeKeyword('TUPLE');

	return cursor.parenthesized(() => cursor.list(() => parseSortingKey(cursor)));
}

function parseSortingKey(cursor: Cursor): Expression {
	const expression: Expression = parseExpression(cursor);

	cursor.takeAnyKeyword(['ASC', 'DESC', 'ASCENDING', 'DESCENDING']);

	return expression;
}

function parseTtl(cursor: Cursor): Expression[] {
	const expressions: Expression[] = [parseExpression(cursor)];

	if (cursor.takeAnyKeyword(['TO DISK', 'TO VOLUME'])) {
		cursor.takeKeyword('IF EXISTS');
		cursor.expectString();
	} else if (cursor.takeKeyword('RECOMPRESS')) {
		expressions.push(parseFunction(cursor));
	} else if (cursor.takeKeyword('GROUP BY')) {
		expressions.push(...parseGroupedTtl(cursor));
	} else {
		cursor.takeKeyword('DELETE');
	}

	if (cursor.takeKeyword('WHERE')) {
		expressions.push(parseExpression(cursor));
	}

	return expressions;
}

function parseGroupedTtl(cursor: Cursor): Expression[] {
	const expressions: Expression[] = parseExpressionList(cursor, 'explicit');

	if (!cursor.takeKeyword('SET')) {
		return expressions;
	}

	do {
		cursor.expectName();
		cursor.expectSymbol('=');
		expressions.push(parseExpression(cursor));
	} while (cursor.isSymbol(',') && cursor.isName(1) && cursor.isSymbol('=', 2) && cursor.takeSymbol(','));

	return expressions;
}

export function parseColumnDefinitions(cursor: Cursor): ColumnDefinition[] {
	return cursor.list(() => parseColumn(cursor));
}

function parseItemList(cursor: Cursor): ItemList {
	const start: number = cursor.position;
	const items: ListItem[] = [];

	cursor.expectSymbol('(');

	while (!cursor.isSymbol(')')) {
		items.push(parseListItem(cursor));

		if (!cursor.takeSymbol(',')) {
			break;
		}
	}

	cursor.expectSymbol(')');

	return { items, ...cursor.rangeFrom(start) };
}

function parseListItem(cursor: Cursor): ListItem {
	const isItemEnd = (): boolean => cursor.isSymbol(',') || cursor.isSymbol(')');
	const complete = <T>(parse: () => T): T | null =>
		cursor.attempt(() => {
			const item: T = parse();

			return isItemEnd() ? item : fail();
		});
	const item: ListItem | null =
		(cursor.isAnyKeyword(itemKeywords) ? complete(() => parseSpecialItem(cursor)) : null) ??
		complete(() => parseColumn(cursor)) ??
		complete(() => parseColumnAlias(cursor));

	if (item) {
		return item;
	}

	if (!cursor.isTolerant) {
		return fail();
	}

	const start: number = cursor.position;
	const name: Name | null = cursor.takeName();
	const type: DataType | null = name && cursor.attempt(() => parseDataType(cursor));
	const rest: Expression = readFragments(cursor, () => cursor.isSymbol(','));

	return name && type
		? {
				kind: 'column',
				name,
				type,
				default: null,
				modifiers: [{ keyword: 'FLAG', expressions: [rest], start: rest.start, end: rest.end }],
				...cursor.rangeFrom(start),
			}
		: { kind: 'unreadable', name, expressions: [rest], ...cursor.rangeFrom(start) };
}

function parseColumnAlias(cursor: Cursor): OtherDefinition {
	const start: number = cursor.position;
	const name: Name = cursor.expectName();

	return { kind: 'alias', name, expressions: [], ...cursor.rangeFrom(start) };
}

function parseSpecialItem(cursor: Cursor): ListItem {
	const start: number = cursor.position;
	const define = (kind: OtherDefinition['kind'], name: Name | null, expressions: Expression[]): OtherDefinition => ({
		kind,
		name,
		expressions,
		...cursor.rangeFrom(start),
	});

	if (cursor.takeKeyword('PROJECTION')) {
		return parseProjection(cursor, start);
	}

	if (cursor.takeKeyword('INDEX')) {
		const name: Name = cursor.expectName();
		const expression: Expression = parseExpression(cursor);

		cursor.expectKeyword('TYPE');

		const type: Expression = parseEngine(cursor);

		if (cursor.takeKeyword('GRANULARITY')) {
			parseExpression(cursor);
		}

		return define('index', name, [expression, type]);
	}

	if (cursor.takeKeyword('CONSTRAINT')) {
		const name: Name = cursor.expectName();

		cursor.expectAnyKeyword(['CHECK', 'ASSUME']);

		return define('constraint', name, [parseExpression(cursor)]);
	}

	if (cursor.takeKeyword('PRIMARY KEY')) {
		return define('primary-key', null, [parseExpression(cursor)]);
	}

	if (cursor.takeKeyword('CODEC')) {
		parseCompoundIdentifier(cursor);

		const codecs: Expression[] = cursor.parenthesized(() => parseExpressionList(cursor));

		return define('index', null, codecs);
	}

	cursor.expectKeyword('FOREIGN KEY');

	const key: Expression = parseExpression(cursor);

	cursor.expectKeyword('REFERENCES');
	parseExpression(cursor);

	while (cursor.takeAnyKeyword(['ON DELETE', 'ON UPDATE'])) {
		cursor.expectAnyKeyword(['RESTRICT', 'CASCADE', 'SET NULL', 'NO ACTION', 'SET DEFAULT']);
	}

	return define('foreign-key', null, [key]);
}

function parseProjection(cursor: Cursor, start: number): ListItem {
	const name: Name = cursor.expectName();
	const bodyStart: number = cursor.position;

	if (cursor.takeKeyword('INDEX')) {
		const expressions: Expression[] = parseExpressionList(cursor);

		cursor.expectKeyword('TYPE');
		expressions.push(parseEngine(cursor));
		skipProjectionSettings(cursor);

		return {
			kind: 'projection',
			name,
			query: null,
			body: cursor.rangeFrom(bodyStart),
			options: null,
			expressions,
			...cursor.rangeFrom(start),
		};
	}

	cursor.expectSymbol('(');

	const queryStart: number = cursor.position;
	const query: Select = parseSelect(cursor);
	const body: SourceRange = cursor.rangeFrom(queryStart);

	cursor.expectSymbol(')');

	const optionsStart: number = cursor.position;
	const hasOptions: boolean = skipProjectionSettings(cursor);

	return {
		kind: 'projection',
		name,
		query,
		body,
		options: hasOptions ? cursor.rangeFrom(optionsStart) : null,
		expressions: [],
		...cursor.rangeFrom(start),
	};
}

function skipProjectionSettings(cursor: Cursor): boolean {
	if (!cursor.takeKeyword('WITH SETTINGS')) {
		return false;
	}

	cursor.parenthesized(() => parseSettings(cursor));

	return true;
}

function parseColumn(cursor: Cursor): ColumnDefinition {
	const start: number = cursor.position;
	const name: Name = cursor.expectName();
	const startsModifier: boolean =
		cursor.isAnyKeyword([...defaultKeywords, ...modifierStarts]) && !cursor.isKeyword('EXPRESSION');
	const type: DataType | null = startsModifier ? null : parseDataType(cursor);
	const modifiers: ColumnModifier[] = [];
	let defaultValue: ColumnDefault | null = null;

	for (;;) {
		const partStart: number = cursor.position;
		const defaultKeyword: ColumnDefault['kind'] | null = defaultValue ? null : cursor.takeAnyKeyword(defaultKeywords);

		if (defaultKeyword) {
			const expression: Expression | null = parseDefaultValue(cursor, defaultKeyword);

			defaultValue = { kind: defaultKeyword, expression, ...cursor.rangeFrom(partStart) };
			continue;
		}

		const modifier: ColumnModifier | null = parseModifier(cursor);

		if (!modifier) {
			break;
		}

		modifiers.push(modifier);
	}

	return type || defaultValue
		? { kind: 'column', name, type, default: defaultValue, modifiers, ...cursor.rangeFrom(start) }
		: fail();
}

function parseDefaultValue(cursor: Cursor, keyword: ColumnDefault['kind']): Expression | null {
	if (keyword === 'AUTO_INCREMENT') {
		return null;
	}

	if (keyword !== 'EPHEMERAL') {
		return parseExpression(cursor);
	}

	return cursor.isAnyKeyword(modifierStarts) ? null : cursor.attempt(() => parseExpression(cursor));
}

function parseModifier(cursor: Cursor): ColumnModifier | null {
	const start: number = cursor.position;
	const create = (keyword: ColumnModifier['keyword'], expressions: Expression[]): ColumnModifier => ({
		keyword,
		expressions,
		...cursor.rangeFrom(start),
	});

	if (cursor.takeAnyKeyword(['NOT NULL', 'NULL'])) {
		return create('NULL', []);
	}

	if (cursor.takeAnyKeyword(attributeFlags)) {
		return create('FLAG', []);
	}

	const keyword = cursor.takeAnyKeyword(modifierKeywords);

	switch (keyword) {
		case null:
			return null;
		case 'PRIMARY KEY':
			return create(keyword, []);
		case 'COMMENT':
			cursor.expectString();

			return create(keyword, []);
		case 'COLLATE':
			if (cursor.takeString() === null) {
				cursor.expectName();
			}

			return create(keyword, []);
		case 'TTL':
		case 'EXPRESSION':
			return create(keyword, [parseExpression(cursor)]);
		case 'SETTINGS':
			cursor.parenthesized(() => parseSettings(cursor));

			return create(keyword, []);
		default:
			return create(
				keyword,
				cursor.parenthesized(() => parseExpressionList(cursor)),
			);
	}
}

function parseRefresh(cursor: Cursor, start: number): RefreshDefinition {
	const schedule: 'AFTER' | 'EVERY' | null = cursor.takeAnyKeyword(['AFTER', 'EVERY'] as const);
	const period: Interval[] = schedule ? parseIntervals(cursor) : [];
	const offset: Interval[] = cursor.takeKeyword('OFFSET') ? parseIntervals(cursor) : [];
	const randomize: Interval[] = cursor.takeKeyword('RANDOMIZE FOR') ? parseIntervals(cursor) : [];
	const dependencies: TableName[] = cursor.takeKeyword('DEPENDS ON') ? cursor.list(() => parseTableName(cursor)) : [];

	if (cursor.takeKeyword('SETTINGS')) {
		parseSettings(cursor);
	}

	const append: RefreshDefinition['append'] = cursor.takeKeyword('APPEND INCREMENTAL')
		? 'append incremental'
		: cursor.takeKeyword('APPEND')
			? 'append'
			: null;

	return schedule || dependencies.length > 0
		? { schedule, period, offset, randomize, dependencies, append, ...cursor.rangeFrom(start) }
		: fail();
}

function parseIntervals(cursor: Cursor): Interval[] {
	const intervals: Interval[] = [];
	const findUnit = (): IntervalUnit | null =>
		cursor.current.kind === 'number' ? findIntervalUnit(cursor.peek(1).keyword) : null;

	for (let unit = findUnit(); unit; unit = findUnit()) {
		intervals.push({ amount: cursor.current.text, unit });
		cursor.advance(2);
	}

	return intervals.length > 0 || cursor.isTolerant ? intervals : fail();
}

function parseDictionaryPart(cursor: Cursor, dictionary: DictionaryDefinition): boolean {
	const start: number = cursor.position;

	if (cursor.takeKeyword('PRIMARY KEY')) {
		const columns: Name[] = parseKeyColumns(cursor);

		dictionary.primaryKey = { columns, ...cursor.rangeFrom(start) };

		return true;
	}

	const keyword = cursor.isSymbol('(', 1)
		? cursor.takeAnyKeyword(['SOURCE', 'LAYOUT', 'LIFETIME', 'RANGE', 'SETTINGS'] as const)
		: null;

	if (!keyword) {
		return false;
	}

	if (cursor.isSymbol(')', 1)) {
		fail();
	}

	switch (keyword) {
		case 'SOURCE':
			dictionary.source = cursor.parenthesized(() => parseKeyValueCall(cursor));
			break;
		case 'LAYOUT':
			dictionary.layout = cursor.parenthesized(() => parseKeyValueCall(cursor));
			break;
		case 'LIFETIME':
			dictionary.lifetime = { ...cursor.parenthesized(() => parseLifetime(cursor)), ...cursor.rangeFrom(start) };
			break;
		case 'RANGE':
			dictionary.range = cursor.parenthesized(() => parseKeyValues(cursor));
			break;
		case 'SETTINGS':
			cursor.parenthesized(() => parseSettings(cursor));
			break;
	}

	return true;
}

function parseKeyColumns(cursor: Cursor): Name[] {
	const parse = (): Name[] => cursor.list(() => cursor.expectName());

	return cursor.isSymbol('(') ? cursor.parenthesized(parse) : parse();
}

function parseLifetime(cursor: Cursor): { minimum: string | null; maximum: string | null } {
	const { text, kind } = cursor.current;

	if (kind === 'number') {
		cursor.advance();

		return { minimum: null, maximum: text };
	}

	const { pairs }: KeyValueList = parseKeyValues(cursor);
	const find = (name: string): string | null => {
		const value: KeyValue['value'] | undefined = pairs.find(({ key }) => key === name)?.value;

		return value?.kind === 'literal' ? value.text : null;
	};

	return { minimum: find('min'), maximum: find('max') };
}

function parseKeyValueCall(cursor: Cursor): KeyValueCall {
	const start: number = cursor.position;
	const { text }: Name = cursor.expectName();

	const values: KeyValueList | null = cursor.isSymbol('(') ? cursor.parenthesized(() => parseKeyValues(cursor)) : null;

	return { name: text, arguments: values, ...cursor.rangeFrom(start) };
}

function parseKeyValues(cursor: Cursor): KeyValueList {
	const start: number = cursor.position;
	const pairs: KeyValue[] = [];

	while (cursor.isName()) {
		const pairStart: number = cursor.position;
		const { text }: Name = cursor.expectName();
		const value: KeyValue['value'] = parseKeyValue(cursor);

		pairs.push({
			key: text.toLowerCase(),
			value,
			valueText: value.kind === 'string' || value.kind === 'identifier' ? readName(value) : textOf(cursor.sql, value),
			...cursor.rangeFrom(pairStart),
		});
	}

	return { kind: 'pairs', pairs, ...cursor.rangeFrom(start) };
}

function parseKeyValue(cursor: Cursor): KeyValue['value'] {
	return cursor.isSymbol('(')
		? cursor.parenthesized(() => parseKeyValues(cursor))
		: parseExpression(cursor, 'none', 14);
}
