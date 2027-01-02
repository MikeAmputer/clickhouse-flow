/**
 * Reads SELECT queries, after ParserSelectQuery.cpp, ParserTablesInSelectQuery.cpp, ParserWithElement.cpp and
 * ParserPipeOperators.cpp in src/Parsers of ClickHouse (Copyright 2016-2026 ClickHouse, Inc., Apache License 2.0).
 * [x] may be missing, a | b is one of the two:
 *
 *   statement      query [SETTINGS]
 *   query          select or (query), separated by UNION | EXCEPT | INTERSECT [ALL | DISTINCT],
 *                  then |> operator [SETTINGS] ...
 *   select         [WITH [RECURSIVE] element, ...] [FROM tables] SELECT [ALL | DISTINCT [ON (...)]] [TOP n] list
 *                  [FROM tables] [PREWHERE] [WHERE] [GROUP BY] [WITH ROLLUP | CUBE | TOTALS] [HAVING] [WINDOW]
 *                  [QUALIFY] [ORDER BY | SHUFFLE] [LIMIT ... BY] [LIMIT] [OFFSET] [FETCH] [SETTINGS]
 *   WITH element   name [(aliases)] [USING KEY (...)] AS [MATERIALIZED] (query)  or  expression AS name
 *   tables         source, then: , source | [LEFT | INNER] ARRAY JOIN list | [GLOBAL | LOCAL] [NATURAL] [ANY ...]
 *                  [INNER | LEFT ...] [OUTER] JOIN [LATERAL] source [ON expression | USING list]
 *   source         [db.]table | 'table' | function(...) | (query) | (tables with a join)
 *                  [[AS] alias] [(aliases)] [FINAL] [SAMPLE a [OFFSET b]] [STREAM]
 *
 * Two kinds of subqueries are read as a call of a table function. ClickHouse saves them in this way too:
 *
 *   (VALUES (1, 'a'), (2, 'b'))   SELECT * FROM SQLStandardValues((1, 'a'), (2, 'b'))
 *   (EXPLAIN SELECT a FROM t)     SELECT * FROM viewExplain((SELECT a FROM t)). The server also has the kind and settings
 *
 * We accept clauses in any order. A query may start with FROM, and then it may have no SELECT.
 *
 * `SELECT a, FROM t` has a comma too many, but `SELECT a, from FROM t` reads a column named `from`.
 */

import type {
	Clause,
	ClauseKeyword,
	CommonTable,
	Expression,
	FunctionCall,
	Identifier,
	JoinedTables,
	JoinKind,
	Name,
	NamedWindow,
	Pipe,
	Query,
	Select,
	SetOperator,
	Setting,
	SourceRange,
	SubqueryExpression,
	TableElement,
	TableName,
	TableSource,
} from './ast';
import { Cursor, fail } from './Cursor';
import {
	isGroupEnd,
	parseCompoundIdentifier,
	parseExpression,
	parseExpressionList,
	parseFunction,
	parseItemOrSkip,
	parseList,
	parseOrderList,
	parseSettings,
	parseSubquery,
	parseWindow,
	readFragments,
	takeAlias,
	type AliasMode,
} from './expressions';
import { createCall, createSelect, joinNames } from './nodes';
import { findOperator } from './operators';

const clauseStarts: readonly string[] = [
	'SELECT',
	'FROM',
	'PREWHERE',
	'WHERE',
	'GROUP BY',
	'WITH ROLLUP',
	'WITH CUBE',
	'WITH TOTALS',
	'HAVING',
	'WINDOW',
	'QUALIFY',
	'ORDER BY',
	'SHUFFLE',
	'LIMIT',
	'OFFSET',
	'FETCH',
	'SETTINGS',
	'UNION',
	'EXCEPT',
	'INTERSECT',
];
const setOperators: readonly SetOperator[] = ['UNION', 'EXCEPT', 'INTERSECT'];
const joinModifiers: readonly string[] = [
	'GLOBAL',
	'LOCAL',
	'NATURAL',
	'ANY',
	'ALL',
	'ASOF',
	'SEMI',
	'ANTI',
	'ONLY',
	'INNER',
	'LEFT',
	'RIGHT',
	'FULL',
	'CROSS',
	'PASTE',
	'OUTER',
];
const limitFollowers: readonly string[] = [
	'AS',
	'BY',
	'OFFSET',
	'WITH TIES',
	'AFTER',
	'UNTIL',
	'FETCH',
	'SETTINGS',
	'UNION',
	'EXCEPT',
	'INTERSECT',
];
const explainKinds: ReadonlySet<string> = new Set(
	'AST SYNTAX QUERY TREE PLAN PIPELINE ANALYZE ESTIMATE TABLE OVERRIDE CURRENT TRANSACTION WHATIF SUBSTRAIT'.split(' '),
);

export function parseQueryStatement(cursor: Cursor): Query {
	const query: Query = parseQuery(cursor);

	if (cursor.takeKeyword('SETTINGS')) {
		parseSettings(cursor);
	}

	return query;
}

export function parseQuery(cursor: Cursor): Query {
	const start: number = cursor.position;
	const selects: (Select | Query)[] = [parseQueryElement(cursor)];
	const operators: SetOperator[] = [];
	const pipes: Pipe[] = [];

	for (;;) {
		const operator: SetOperator | null = cursor.takeAnyKeyword(setOperators);

		if (!operator) {
			break;
		}

		operators.push(operator);
		cursor.takeAnyKeyword(['ALL', 'DISTINCT']);
		selects.push(parseQueryElement(cursor));
	}

	while (cursor.takeSymbol('|>')) {
		pipes.push(parsePipe(cursor));
	}

	return { kind: 'query', selects, operators, pipes, ...cursor.rangeFrom(start) };
}

export function parseValuesOrExplain(cursor: Cursor): Query | null {
	const start: number = cursor.position;

	if (cursor.isKeyword('VALUES') && cursor.isSymbol('(', 1)) {
		cursor.advance();

		const nameRange: SourceRange = cursor.rangeFrom(start);

		return selectFromCall(cursor, start, 'SQLStandardValues', nameRange, parseExpressionList(cursor));
	}

	if (!cursor.takeKeyword('EXPLAIN')) {
		return null;
	}

	const nameRange: SourceRange = cursor.rangeFrom(start);

	while (explainKinds.has(cursor.current.keyword) && !cursor.isSymbol('=', 1)) {
		cursor.advance();
	}

	if (cursor.isName() && cursor.isSymbol('=', 1)) {
		parseSettings(cursor);
	}

	if (isGroupEnd(cursor)) {
		return selectFromCall(cursor, start, 'viewExplain', nameRange, []);
	}

	const query: Query = parseQuery(cursor);
	const { start: queryStart, end }: SourceRange = query;

	return selectFromCall(cursor, start, 'viewExplain', nameRange, [{ kind: 'subquery', query, start: queryStart, end }]);
}

function selectFromCall(
	cursor: Cursor,
	start: number,
	name: string,
	nameRange: SourceRange,
	expressions: Expression[],
): Query {
	const range: SourceRange = cursor.rangeFrom(start);
	const source: TableElement = {
		kind: 'source',
		join: 'first',
		joinModifiers: [],
		isUsing: false,
		source: createCall(name, nameRange, expressions, range, false),
		alias: null,
		columnNames: [],
		conditions: [],
		streamExpressions: [],
		...range,
	};
	const select: Select = { ...createSelect(), tables: [source], ...range };

	return { kind: 'query', selects: [select], operators: [], pipes: [], ...range };
}

export function parseTableName(cursor: Cursor): TableName {
	const start: number = cursor.position;
	const { parts }: Identifier = parseCompoundIdentifier(cursor);

	if (cursor.takeKeyword('UUID')) {
		cursor.expectString();
	}

	const range = cursor.rangeFrom(start);

	return parts.length === 1
		? { kind: 'table', database: null, table: parts[0], isString: false, ...range }
		: {
				kind: 'table',
				database: joinNames(parts.slice(0, -1)),
				table: parts[parts.length - 1],
				isString: false,
				...range,
			};
}

function parseQueryElement(cursor: Cursor): Select | Query {
	return parseSubquery(cursor)?.query ?? parseSelect(cursor);
}

export function parseSelect(cursor: Cursor): Select {
	const start: number = cursor.position;
	const select: Select = createSelect();

	if (cursor.takeKeyword('WITH')) {
		select.isRecursive = cursor.takeKeyword('RECURSIVE');
		select.with = parseWithElements(cursor);
	}

	if (!cursor.isAnyKeyword(['SELECT', 'FROM'])) {
		fail();
	}

	while (parseClause(cursor, select)) {
		if (cursor.isTolerant && !isQueryPartEnd(cursor)) {
			const rest: Expression = readFragments(cursor, () => isQueryPartEnd(cursor));

			select.clauses.push({ keyword: 'WHERE', expressions: [rest], start: rest.start, end: rest.end });
		}
	}

	return { ...select, ...cursor.rangeFrom(start) };
}

function isQueryPartEnd(cursor: Cursor): boolean {
	return (
		isGroupEnd(cursor) ||
		cursor.isSymbol('|>') ||
		cursor.isAnyKeyword(clauseStarts) ||
		(cursor.isKeyword('COMMENT') && cursor.peek(1).kind === 'string' && cursor.peek(2).kind === 'end')
	);
}

function parseWithElements(cursor: Cursor): (CommonTable | Expression)[] {
	const elements: (CommonTable | Expression)[] = [];

	do {
		if (cursor.isKeyword('SELECT')) {
			break;
		}

		const element: CommonTable | null = cursor.attempt(() => parseCommonTable(cursor));

		elements.push(
			element ??
				parseItemOrSkip(
					cursor,
					() => parseExpression(cursor, 'explicit'),
					() => cursor.isAnyKeyword(['SELECT', 'FROM']),
				),
		);
	} while (cursor.takeSymbol(','));

	return elements;
}

function parseCommonTable(cursor: Cursor): CommonTable {
	const start: number = cursor.position;
	const name: Name = cursor.expectName();
	const columnNames: Name[] = takeNames(cursor) ?? [];

	if (cursor.takeKeyword('USING KEY') && !takeNames(cursor)) {
		fail();
	}

	cursor.expectKeyword('AS');
	cursor.takeKeyword('MATERIALIZED');

	const subquery: SubqueryExpression = parseSubquery(cursor) ?? fail();

	return { kind: 'common-table', name, columnNames, query: subquery.query, ...cursor.rangeFrom(start) };
}

function takeNames(cursor: Cursor): Name[] | null {
	return cursor.isSymbol('(') ? cursor.parenthesized(() => cursor.list(() => cursor.expectName())) : null;
}

function parseClause(cursor: Cursor, select: Select): boolean {
	const start: number = cursor.position;
	const isBoundary = (): boolean => isQueryPartEnd(cursor);
	const add = (keyword: ClauseKeyword, expressions: Expression[]): boolean => {
		select.clauses.push({ keyword, expressions, ...cursor.rangeFrom(start) });

		return true;
	};
	const parseOne = (): Expression[] => [parseItemOrSkip(cursor, () => parseExpression(cursor, 'explicit'), isBoundary)];

	if (cursor.takeKeyword('SELECT')) {
		return parseSelectClause(cursor, add);
	}

	if (cursor.takeKeyword('FROM')) {
		select.tables.push(...parseFrom(cursor, select.clauses.length === 0));

		return true;
	}

	if (select.tables.length > 0 && cursor.isSymbol('(')) {
		return takeNames(cursor) !== null;
	}

	const condition: ClauseKeyword | null = cursor.takeAnyKeyword(['PREWHERE', 'WHERE', 'HAVING', 'QUALIFY'] as const);

	if (condition) {
		return add(condition, parseOne());
	}

	if (cursor.takeKeyword('GROUP BY')) {
		return add('GROUP BY', parseGroupBy(cursor, isBoundary));
	}

	if (cursor.takeAnyKeyword(['WITH ROLLUP', 'WITH CUBE', 'WITH TOTALS', 'SHUFFLE'])) {
		return true;
	}

	if (cursor.takeKeyword('WINDOW')) {
		select.windows.push(...parseWindows(cursor));

		return add(
			'WINDOW',
			select.windows.flatMap(({ definition }) => definition.expressions),
		);
	}

	if (cursor.takeKeyword('ORDER BY')) {
		add(
			'ORDER BY',
			parseOrderList(cursor, () => isBoundary() || cursor.isKeyword('INTERPOLATE')),
		);

		if (!cursor.takeKeyword('INTERPOLATE')) {
			return true;
		}

		return add('INTERPOLATE', parseInterpolate(cursor, select.interpolatedNames));
	}

	if (cursor.takeKeyword('LIMIT')) {
		select.clauses.push(...parseLimit(cursor, start, isBoundary));

		return true;
	}

	if (cursor.takeKeyword('OFFSET')) {
		const offset: Expression[] = parseOne();

		cursor.takeAnyKeyword(['ROWS', 'ROW']);

		return add('OFFSET', offset);
	}

	if (cursor.takeKeyword('FETCH')) {
		cursor.expectAnyKeyword(['FIRST', 'NEXT']);

		const count: Expression[] = parseOne();

		cursor.expectAnyKeyword(['ROWS', 'ROW']);
		cursor.expectAnyKeyword(['ONLY', 'WITH TIES']);

		return add('FETCH', count);
	}

	if (cursor.takeKeyword('SETTINGS')) {
		const settings = parseSettings(cursor);

		return add('SETTINGS', [{ kind: 'settings', settings, ...cursor.rangeFrom(start) }]);
	}

	return false;
}

function parseSelectClause(
	cursor: Cursor,
	add: (keyword: ClauseKeyword, expressions: Expression[]) => boolean,
): boolean {
	const isBoundary = (): boolean => isQueryPartEnd(cursor);

	cursor.takeKeyword('ALL');

	if (cursor.isKeyword('DISTINCT ON') && cursor.isSymbol('(', 2)) {
		cursor.advance(3);
		add('DISTINCT ON', parseExpressionList(cursor, 'explicit'));
		cursor.expectSymbol(')');
	} else if (!isColumn(cursor, 'DISTINCT')) {
		cursor.takeKeyword('DISTINCT');
	}

	if (cursor.isKeyword('TOP') && (cursor.peek(1).kind === 'number' || cursor.isSymbol('(', 1))) {
		cursor.advance();

		const isParenthesized: boolean = cursor.takeSymbol('(');

		cursor.advance();

		if (isParenthesized) {
			cursor.expectSymbol(')');
		}

		cursor.takeKeyword('WITH TIES');
	}

	return add('SELECT', parseSelectList(cursor, isBoundary));
}

function isColumn(cursor: Cursor, keyword: string): boolean {
	return cursor.isKeyword(keyword) && (cursor.isSymbol(',', 1) || cursor.isKeyword('FROM', 1));
}

function parseSelectList(cursor: Cursor, isBoundary: () => boolean): Expression[] {
	const items: Expression[] = [];

	do {
		if (items.length > 0 && isAfterLastComma(cursor)) {
			break;
		}

		items.push(parseItemOrSkip(cursor, () => parseExpression(cursor, 'any'), isBoundary));
	} while (cursor.takeSymbol(','));

	return items;
}

function isAfterLastComma(cursor: Cursor): boolean {
	if (!cursor.isKeyword('FROM')) {
		return isGroupEnd(cursor) || cursor.isSymbol('|>');
	}

	const start: number = cursor.position;

	cursor.advance();

	const isColumnName: boolean =
		cursor.isSymbol(',') || cursor.isAnyKeyword(['FROM', 'AS']) || findOperator(cursor) !== null;

	cursor.position = start;

	return !isColumnName;
}

function parseGroupBy(cursor: Cursor, isBoundary: () => boolean): Expression[] {
	if (cursor.takeAnyKeyword(['ROLLUP', 'CUBE'])) {
		return cursor.parenthesized(() => parseExpressionList(cursor, 'explicit'));
	}

	if (cursor.takeKeyword('GROUPING SETS')) {
		return cursor.parenthesized(() => parseExpressionList(cursor, 'explicit')).flatMap(readGroupingSet);
	}

	return cursor.takeKeyword('ALL') ? [] : parseExpressionList(cursor, 'explicit', isBoundary);
}

function readGroupingSet(set: Expression): Expression[] {
	const items: Expression[] =
		set.kind === 'function' && set.isOperator && set.name === 'tuple' ? (set.arguments ?? []) : [];

	return items.length > 0 ? items : [set];
}

function parseWindows(cursor: Cursor): NamedWindow[] {
	return cursor.list(() => {
		const name: Name = cursor.expectName();

		cursor.expectKeyword('AS');

		return { name, definition: parseWindow(cursor) };
	});
}

function parseInterpolate(cursor: Cursor, columnNames: (Name | null)[]): Expression[] {
	if (!cursor.takeSymbol('(')) {
		return [];
	}

	const names: Map<Expression, Name> = new Map();
	const expressions: Expression[] = cursor.isSymbol(')')
		? []
		: parseList(
				cursor,
				() => {
					const column: Identifier = parseCompoundIdentifier(cursor);
					const expression: Expression = cursor.takeKeyword('AS') ? parseExpression(cursor) : column;

					names.set(expression, joinNames(column.parts));

					return expression;
				},
				() => false,
			);

	cursor.expectSymbol(')');

	columnNames.push(...expressions.map((expression) => names.get(expression) ?? null));

	return expressions;
}

function parseLimit(cursor: Cursor, start: number, isBoundary: () => boolean): Clause[] {
	const range: Clause[] = parseLimitRange(cursor);
	const isCountEnd = (): boolean => cursor.isSymbol(',') || cursor.isAnyKeyword(limitFollowers) || isBoundary();
	const parseOne = (): Expression => parseItemOrSkip(cursor, () => parseExpression(cursor, 'explicit'), isCountEnd);

	if (range.length > 0) {
		return range;
	}

	const counts: Expression[] = [parseOne()];

	if (cursor.takeSymbol(',') || cursor.takeKeyword('OFFSET')) {
		counts.push(parseOne());
	}

	cursor.takeKeyword('WITH TIES');

	const clauses: Clause[] = [{ keyword: 'LIMIT', expressions: counts, ...cursor.rangeFrom(start) }];
	const byStart: number = cursor.position;

	if (cursor.takeKeyword('BY')) {
		const expressions: Expression[] = cursor.takeKeyword('ALL')
			? []
			: parseExpressionList(cursor, 'explicit', isBoundary);

		clauses.push({ keyword: 'LIMIT BY', expressions, ...cursor.rangeFrom(byStart) });
	}

	return [...clauses, ...parseLimitRange(cursor)];
}

function parseLimitRange(cursor: Cursor): Clause[] {
	const isCount: boolean = cursor.isAnyKeyword(limitFollowers, 1);

	if (isCount || !cursor.isAnyKeyword(['AFTER', 'UNTIL'])) {
		return [];
	}

	return (
		cursor.attempt(() => {
			const clauses: Clause[] = [];
			const afterStart: number = cursor.position;

			if (cursor.takeKeyword('AFTER')) {
				const expressions: Expression[] = [parseExpression(cursor, 'explicit')];

				cursor.takeKeyword('ALL');
				clauses.push({ keyword: 'LIMIT AFTER', expressions, ...cursor.rangeFrom(afterStart) });
			}

			const untilStart: number = cursor.position;

			if (cursor.takeKeyword('UNTIL')) {
				const expressions: Expression[] = [parseExpression(cursor, 'explicit')];

				clauses.push({ keyword: 'LIMIT UNTIL', expressions, ...cursor.rangeFrom(untilStart) });
			}

			return clauses;
		}) ?? []
	);
}

function parseFrom(cursor: Cursor, isFirst: boolean): TableElement[] {
	if (!isFirst) {
		return parseTables(cursor, 'any');
	}

	const start: number = cursor.position;
	const tables: TableElement[] | null = cursor.attempt(() => parseTables(cursor, 'any'));
	const last: TableElement | undefined = tables?.at(-1);
	const hasSwallowedSelect: boolean =
		last?.kind === 'source' &&
		last.alias?.text.toUpperCase() === 'SELECT' &&
		!last.alias.isQuoted &&
		last.alias.end === last.end &&
		!cursor.isKeyword('SELECT');

	if (tables && !hasSwallowedSelect) {
		return tables;
	}

	cursor.position = start;

	return parseTables(cursor, 'explicit');
}

function parseTables(cursor: Cursor, aliasMode: AliasMode): TableElement[] {
	const tables: TableElement[] = [parseSourceOrSkip(cursor, 'first', aliasMode)];

	for (;;) {
		const element: TableElement | null = parseNextTable(cursor, aliasMode);

		if (!element) {
			return tables;
		}

		tables.push(element);
	}
}

function parseNextTable(cursor: Cursor, aliasMode: AliasMode): TableElement | null {
	const start: number = cursor.position;

	if (cursor.takeSymbol(',')) {
		return parseSourceOrSkip(cursor, 'comma', aliasMode);
	}

	if (cursor.takeAnyKeyword(['LEFT ARRAY JOIN', 'INNER ARRAY JOIN', 'ARRAY JOIN'])) {
		const expressions: Expression[] = parseExpressionList(cursor, 'explicit', () => isTablesPartEnd(cursor));

		return { kind: 'array-join', expressions, ...cursor.rangeFrom(start) };
	}

	const modifiers: string[] = [];

	for (;;) {
		const modifier: string | null = cursor.takeAnyKeyword(joinModifiers);

		if (!modifier) {
			break;
		}

		modifiers.push(modifier);
	}

	if (!cursor.takeKeyword('JOIN')) {
		cursor.position = start;

		return null;
	}

	if (cursor.isKeyword('LATERAL') && cursor.isSymbol('(', 1)) {
		cursor.advance();
		modifiers.push('LATERAL');
	}

	return parseSourceOrSkip(cursor, 'join', aliasMode, modifiers);
}

function startsNextTable(cursor: Cursor): boolean {
	let offset = 0;

	while (joinModifiers.includes(cursor.peek(offset).keyword)) {
		offset++;
	}

	return cursor.isKeyword('JOIN', offset) || cursor.isKeyword('ARRAY JOIN', offset);
}

function isTablesPartEnd(cursor: Cursor): boolean {
	return cursor.isSymbol(',') || startsNextTable(cursor) || isQueryPartEnd(cursor);
}

function parseSourceOrSkip(
	cursor: Cursor,
	join: JoinKind,
	aliasMode: AliasMode,
	modifiers: string[] = [],
): TableElement {
	const parse = (): TableElement => {
		const start: number = cursor.position;
		const source: TableSource = parseSource(cursor, aliasMode);
		const streamExpressions: Expression[] = cursor.takeKeyword('STREAM') ? parseStreamSettings(cursor) : [];
		const isUsing: boolean = join === 'join' && cursor.isKeyword('USING');
		const conditions: Expression[] = join === 'join' ? parseJoinCondition(cursor) : [];

		return {
			...source,
			kind: 'source',
			join,
			joinModifiers: modifiers,
			isUsing,
			conditions,
			streamExpressions,
			...cursor.rangeFrom(start),
		};
	};

	if (!cursor.isTolerant) {
		return parse();
	}

	const element: TableElement | null = cursor.attempt(parse);
	const rest: Expression | null =
		element && isTablesPartEnd(cursor) ? null : readFragments(cursor, () => isTablesPartEnd(cursor));

	if (!element) {
		const source = rest?.kind === 'unreadable' ? rest : fail();

		return {
			kind: 'source',
			join,
			joinModifiers: modifiers,
			isUsing: false,
			source,
			alias: null,
			columnNames: [],
			conditions: [],
			streamExpressions: [],
			start: source.start,
			end: source.end,
		};
	}

	return element.kind === 'source' && rest
		? { ...element, conditions: [...element.conditions, rest], end: rest.end }
		: element;
}

function parseJoinCondition(cursor: Cursor): Expression[] {
	if (cursor.takeKeyword('ON')) {
		return [parseExpression(cursor)];
	}

	if (!cursor.takeKeyword('USING')) {
		return [];
	}

	const isParenthesized: boolean = cursor.takeSymbol('(');
	const columns: Expression[] = parseExpressionList(cursor, 'explicit', () => isTablesPartEnd(cursor));

	if (isParenthesized) {
		cursor.expectSymbol(')');
	}

	return columns;
}

function parseSource(cursor: Cursor, aliasMode: AliasMode): TableSource {
	const start: number = cursor.position;
	const source: TableSource['source'] =
		parseSubquery(cursor) ?? parseStringTable(cursor) ?? parseTableFunctionOrName(cursor) ?? parseJoinedTables(cursor);
	const alias: Name | null = takeAlias(cursor, aliasMode);

	const columnNames: Name[] =
		cursor.attempt(() => {
			const names: Name[] | null = takeNames(cursor);

			return names && !cursor.isKeyword('SELECT') ? names : fail();
		}) ?? [];
	cursor.takeKeyword('FINAL');

	if (cursor.takeKeyword('SAMPLE')) {
		skipRatio(cursor);

		if (cursor.takeKeyword('OFFSET')) {
			skipRatio(cursor);
		}
	}

	return { source, alias, columnNames, ...cursor.rangeFrom(start) };
}

function parseStreamSettings(cursor: Cursor): Expression[] {
	const expressions: Expression[] = [];

	cursor.takeKeyword('BOUNDED');
	cursor.takeKeyword('UNORDERED');

	if (cursor.takeKeyword('CURSOR')) {
		skipBraces(cursor);
	} else {
		cursor.takeKeyword('TAIL');
	}

	if (cursor.takeKeyword('WATERMARK')) {
		cursor.expectKeyword('FOR');
		cursor.expectName();
		cursor.expectKeyword('AS');
		expressions.push(parseExpression(cursor));

		if (cursor.takeKeyword('IDLE TIMEOUT')) {
			expressions.push(parseExpression(cursor));
		}
	}

	if (cursor.takeKeyword('TUMBLE')) {
		expressions.push(parseExpression(cursor));
	} else if (cursor.takeKeyword('HOP')) {
		expressions.push(parseExpression(cursor));
		cursor.expectKeyword('EVERY');
		expressions.push(parseExpression(cursor));
	}

	return expressions;
}

function skipBraces(cursor: Cursor): void {
	let depth = 0;

	if (!cursor.isSymbol('{')) {
		fail();
	}

	do {
		depth += cursor.isSymbol('{') ? 1 : cursor.isSymbol('}') ? -1 : 0;
		cursor.advance();
	} while (depth > 0 && !cursor.isAtEnd);
}

function skipRatio(cursor: Cursor): void {
	do {
		if (cursor.current.kind !== 'number') {
			fail();
		}

		cursor.advance();
	} while (cursor.takeSymbol('/'));
}

function parseStringTable(cursor: Cursor): TableName | null {
	if (cursor.current.kind !== 'string') {
		return null;
	}

	const start: number = cursor.position;
	const text: string = cursor.expectString();
	const range = cursor.rangeFrom(start);

	return { kind: 'table', database: null, table: { text, isQuoted: true, ...range }, isString: true, ...range };
}

function parseTableFunctionOrName(cursor: Cursor): FunctionCall | TableName | null {
	if (cursor.isSymbol('(')) {
		return null;
	}

	return cursor.attempt(() => parseFunction(cursor)) ?? parseTableName(cursor);
}

function parseJoinedTables(cursor: Cursor): JoinedTables {
	const start: number = cursor.position;

	const tables: TableElement[] = cursor.parenthesized(() => parseTables(cursor, 'explicit'));

	return tables.length > 1 ? { kind: 'tables', tables, ...cursor.rangeFrom(start) } : fail();
}

function parsePipe(cursor: Cursor): Pipe {
	const start: number = cursor.position;
	const pipe: Pipe = { expressions: [], tables: [], queries: [], start: 0, end: 0 };

	if (cursor.takeAnyKeyword(setOperators)) {
		cursor.takeAnyKeyword(['ALL', 'DISTINCT']);
		pipe.queries = cursor.list(() => parseQueryElement(cursor));
	} else if (cursor.takeKeyword('AS')) {
		cursor.expectName();
	} else if (cursor.takeKeyword('DISTINCT')) {
		return { ...pipe, ...cursor.rangeFrom(start) };
	} else if (cursor.takeKeyword('AGGREGATE')) {
		pipe.expressions.push(...parseExpressionList(cursor, 'any'));

		if (cursor.takeKeyword('GROUP BY')) {
			pipe.expressions.push(...parseExpressionList(cursor, 'any'));
		}
	} else if (cursor.takeAnyKeyword(['EXTEND', 'SET', 'DROP'])) {
		pipe.expressions.push(...parseSelectList(cursor, () => cursor.isSymbol('|>')));
	} else {
		parsePipeClause(cursor, pipe);
	}

	const settingsStart: number = cursor.position;

	if (pipe.queries.length === 0 && cursor.takeKeyword('SETTINGS')) {
		const settings: Setting[] = parseSettings(cursor);

		pipe.expressions.push({ kind: 'settings', settings, ...cursor.rangeFrom(settingsStart) });
	}

	return { ...pipe, ...cursor.rangeFrom(start) };
}

function parsePipeClause(cursor: Cursor, pipe: Pipe): void {
	const table: TableElement | null = parseNextTable(cursor, 'any');

	if (table) {
		pipe.tables.push(table);

		return;
	}

	const select: Select = createSelect();

	if (!parseClause(cursor, select)) {
		fail();
	}

	pipe.expressions.push(...select.clauses.flatMap(({ expressions }: Clause) => expressions));
}
