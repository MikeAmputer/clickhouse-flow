/**
 * Queries, after ParserSelectQuery.cpp, ParserTablesInSelectQuery.cpp, ParserWithElement.cpp and ParserPipeOperators.cpp
 * in src/Parsers of ClickHouse (Copyright 2016-2026 ClickHouse, Inc., Apache License 2.0):
 *
 *   query          select or (query), separated by UNION | EXCEPT | INTERSECT [ALL | DISTINCT], then |> operator ...
 *   select         [WITH [RECURSIVE] element, ...] [FROM tables] SELECT [ALL | DISTINCT [ON (...)]] [TOP n] list
 *                  [FROM tables] [PREWHERE] [WHERE] [GROUP BY] [WITH ROLLUP | CUBE | TOTALS] [HAVING] [WINDOW]
 *                  [QUALIFY] [ORDER BY | SHUFFLE] [LIMIT ... BY] [LIMIT] [OFFSET] [FETCH] [SETTINGS]
 *                  FROM may come first, and then SELECT may be missing
 *   WITH element   name [(aliases)] [USING KEY (...)] AS [MATERIALIZED] (query)  or  expression AS name
 *   tables         source, then: , source | [LEFT | INNER] ARRAY JOIN list | [GLOBAL | LOCAL] [NATURAL] [ANY ...]
 *                  [INNER | LEFT ...] [OUTER] JOIN [LATERAL] source [ON expression | USING list]
 *   source         [db.]table | 'table' | function(...) | (query) | (tables with a join)
 *                  [[AS] alias] [(aliases)] [FINAL] [SAMPLE a [OFFSET b]] [STREAM]
 *
 * Clauses are accepted in any order.
 */

import type {
	Clause,
	ClauseKeyword,
	CommonTable,
	Expression,
	FunctionCall,
	Identifier,
	JoinedTables,
	Name,
	Pipe,
	Query,
	Select,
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
const setOperators: readonly string[] = ['UNION', 'EXCEPT', 'INTERSECT'];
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
const groupingKeywords: readonly string[] = ['ROLLUP', 'CUBE', 'GROUPING SETS'];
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

export function parseQuery(cursor: Cursor): Query {
	const start: number = cursor.position;
	const selects: (Select | Query)[] = [parseQueryElement(cursor)];
	const pipes: Pipe[] = [];

	while (cursor.takeAnyKeyword(setOperators)) {
		cursor.takeAnyKeyword(['ALL', 'DISTINCT']);
		selects.push(parseQueryElement(cursor));
	}

	while (cursor.takeSymbol('|>')) {
		pipes.push(parsePipe(cursor));
	}

	return { kind: 'query', selects, pipes, ...cursor.rangeFrom(start) };
}

export function parseValuesOrExplain(cursor: Cursor): Query | null {
	const start: number = cursor.position;

	if (cursor.isKeyword('VALUES') && cursor.isSymbol('(', 1)) {
		cursor.advance();

		const expressions: Expression[] = parseExpressionList(cursor);
		const range = cursor.rangeFrom(start);
		const select: Select = {
			kind: 'select',
			isRecursive: false,
			with: [],
			tables: [],
			clauses: [{ keyword: 'SELECT', expressions, ...range }],
			...range,
		};

		return { kind: 'query', selects: [select], pipes: [], ...range };
	}

	if (!cursor.takeKeyword('EXPLAIN')) {
		return null;
	}

	while (explainKinds.has(cursor.current.keyword)) {
		cursor.advance();
	}

	if (cursor.isName() && cursor.isSymbol('=', 1)) {
		parseSettings(cursor);
	}

	return isGroupEnd(cursor)
		? { kind: 'query', selects: [], pipes: [], ...cursor.rangeFrom(start) }
		: parseQuery(cursor);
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
				database: joinParts(parts.slice(0, -1)),
				table: parts[parts.length - 1],
				isString: false,
				...range,
			};
}

export function parseProjectionQuery(cursor: Cursor): Select {
	return parseSelect(cursor);
}

function parseQueryElement(cursor: Cursor): Select | Query {
	return parseSubquery(cursor)?.query ?? parseSelect(cursor);
}

function parseSelect(cursor: Cursor): Select {
	const start: number = cursor.position;
	const select: Select = { kind: 'select', isRecursive: false, with: [], tables: [], clauses: [], start: 0, end: 0 };

	if (cursor.takeKeyword('WITH')) {
		select.isRecursive = cursor.takeKeyword('RECURSIVE');
		select.with = parseWithElements(cursor);
	}

	if (!cursor.isKeyword('SELECT') && !cursor.isKeyword('FROM')) {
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
		clauseStarts.some((keyword) => cursor.isKeyword(keyword)) ||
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
					() => {
						const expression: Expression = parseExpression(cursor, 'explicit');

						return expression.alias ? expression : fail();
					},
					() => cursor.isKeyword('SELECT') || cursor.isKeyword('FROM'),
				),
		);
	} while (cursor.takeSymbol(','));

	return elements;
}

function parseCommonTable(cursor: Cursor): CommonTable {
	const start: number = cursor.position;
	const name: Name = cursor.expectName();

	skipNames(cursor);

	if (cursor.takeKeyword('USING KEY') && !skipNames(cursor)) {
		fail();
	}

	cursor.expectKeyword('AS');
	cursor.takeKeyword('MATERIALIZED');

	const subquery: SubqueryExpression = parseSubquery(cursor) ?? fail();

	return { kind: 'common-table', name, query: subquery.query, ...cursor.rangeFrom(start) };
}

function skipNames(cursor: Cursor): boolean {
	if (!cursor.takeSymbol('(')) {
		return false;
	}

	do {
		cursor.expectName();
	} while (cursor.takeSymbol(','));

	cursor.expectSymbol(')');

	return true;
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
		return skipNames(cursor);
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
		return add('WINDOW', parseWindows(cursor));
	}

	if (cursor.takeKeyword('ORDER BY')) {
		return add('ORDER BY', parseOrderBy(cursor, isBoundary));
	}

	if (cursor.takeKeyword('LIMIT')) {
		return add('LIMIT', parseLimit(cursor, isBoundary));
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
		if (items.length > 0 && (isGroupEnd(cursor) || cursor.isKeyword('FROM'))) {
			break;
		}

		items.push(parseItemOrSkip(cursor, () => parseExpression(cursor, 'any'), isBoundary));
	} while (cursor.takeSymbol(','));

	return items;
}

function parseGroupBy(cursor: Cursor, isBoundary: () => boolean): Expression[] {
	const isGrouped: boolean = groupingKeywords.some((keyword) => cursor.isKeyword(keyword));

	if (isGrouped) {
		cursor.takeAnyKeyword(groupingKeywords);
		cursor.expectSymbol('(');

		const items: Expression[] = parseExpressionList(cursor, 'explicit');

		cursor.expectSymbol(')');

		return items;
	}

	return cursor.takeKeyword('ALL') ? [] : parseExpressionList(cursor, 'explicit', isBoundary);
}

function parseWindows(cursor: Cursor): Expression[] {
	const expressions: Expression[] = [];

	do {
		cursor.expectName();
		cursor.expectKeyword('AS');
		expressions.push(...parseWindow(cursor).expressions);
	} while (cursor.takeSymbol(','));

	return expressions;
}

function parseOrderBy(cursor: Cursor, isBoundary: () => boolean): Expression[] {
	const items: Expression[] = parseOrderList(cursor, () => isBoundary() || cursor.isKeyword('INTERPOLATE'));

	if (!cursor.takeKeyword('INTERPOLATE') || !cursor.takeSymbol('(')) {
		return items;
	}

	const interpolated: Expression[] = cursor.isSymbol(')')
		? []
		: parseList(
				cursor,
				() => {
					const column: Expression = parseCompoundIdentifier(cursor);

					return cursor.takeKeyword('AS') ? parseExpression(cursor) : column;
				},
				() => false,
			);

	cursor.expectSymbol(')');

	return [...items, ...interpolated];
}

function parseLimit(cursor: Cursor, isBoundary: () => boolean): Expression[] {
	const expressions: Expression[] = parseLimitRange(cursor);
	const parseOne = (): Expression => parseItemOrSkip(cursor, () => parseExpression(cursor, 'explicit'), isBoundary);

	if (expressions.length > 0) {
		return expressions;
	}

	expressions.push(parseOne());

	if (cursor.takeSymbol(',') || cursor.takeKeyword('OFFSET')) {
		expressions.push(parseOne());
	}

	cursor.takeKeyword('WITH TIES');

	if (cursor.takeKeyword('BY') && !cursor.takeKeyword('ALL')) {
		expressions.push(...parseExpressionList(cursor, 'explicit', isBoundary));
	}

	return [...expressions, ...parseLimitRange(cursor)];
}

function parseLimitRange(cursor: Cursor): Expression[] {
	const isCount: boolean = limitFollowers.some((keyword) => cursor.isKeyword(keyword, 1));

	if (isCount || (!cursor.isKeyword('AFTER') && !cursor.isKeyword('UNTIL'))) {
		return [];
	}

	return (
		cursor.attempt(() => {
			const expressions: Expression[] = [];

			if (cursor.takeKeyword('AFTER')) {
				expressions.push(parseExpression(cursor, 'explicit'));
				cursor.takeKeyword('ALL');
			}

			if (cursor.takeKeyword('UNTIL')) {
				expressions.push(parseExpression(cursor, 'explicit'));
			}

			return expressions;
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

	while (cursor.takeAnyKeyword(joinModifiers));

	if (!cursor.takeKeyword('JOIN')) {
		cursor.position = start;

		return null;
	}

	if (cursor.isKeyword('LATERAL') && cursor.isSymbol('(', 1)) {
		cursor.advance();
	}

	return parseSourceOrSkip(cursor, 'join', aliasMode);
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

function parseSourceOrSkip(cursor: Cursor, join: 'first' | 'comma' | 'join', aliasMode: AliasMode): TableElement {
	const parse = (): TableElement => {
		const start: number = cursor.position;
		const source: TableSource = parseSource(cursor, aliasMode);
		const streamExpressions: Expression[] = cursor.takeKeyword('STREAM') ? parseStreamSettings(cursor) : [];
		const conditions: Expression[] = join === 'join' ? parseJoinCondition(cursor) : [];

		return {
			...source,
			kind: 'source',
			join,
			conditions: [...streamExpressions, ...conditions],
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

		return { kind: 'source', join, source, alias: null, conditions: [], start: source.start, end: source.end };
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

	cursor.attempt(() => (skipNames(cursor) && !cursor.isKeyword('SELECT') ? true : fail()));
	cursor.takeKeyword('FINAL');

	if (cursor.takeKeyword('SAMPLE')) {
		skipRatio(cursor);

		if (cursor.takeKeyword('OFFSET')) {
			skipRatio(cursor);
		}
	}

	return { source, alias, ...cursor.rangeFrom(start) };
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

	cursor.expectSymbol('(');

	const tables: TableElement[] = parseTables(cursor, 'explicit');

	cursor.expectSymbol(')');

	return tables.length > 1 ? { kind: 'tables', tables, ...cursor.rangeFrom(start) } : fail();
}

function parsePipe(cursor: Cursor): Pipe {
	const start: number = cursor.position;
	const pipe: Pipe = { expressions: [], tables: [], queries: [], start: 0, end: 0 };

	if (cursor.takeAnyKeyword(setOperators)) {
		cursor.takeAnyKeyword(['ALL', 'DISTINCT']);

		do {
			pipe.queries.push(parseQueryElement(cursor));
		} while (cursor.takeSymbol(','));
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

	return { ...pipe, ...cursor.rangeFrom(start) };
}

function parsePipeClause(cursor: Cursor, pipe: Pipe): void {
	const table: TableElement | null = parseNextTable(cursor, 'any');

	if (table) {
		pipe.tables.push(table);

		return;
	}

	const select: Select = { kind: 'select', isRecursive: false, with: [], tables: [], clauses: [], start: 0, end: 0 };

	if (!parseClause(cursor, select)) {
		fail();
	}

	pipe.expressions.push(...select.clauses.flatMap(({ expressions }: Clause) => expressions));
}

function joinParts(parts: Name[]): Name {
	return {
		text: parts.map(({ text }) => text).join('.'),
		isQuoted: parts.some(({ isQuoted }) => isQuoted),
		start: parts[0].start,
		end: parts[parts.length - 1].end,
	};
}
