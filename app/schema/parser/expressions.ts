/**
 * Reads expressions, after src/Parsers/ExpressionListParsers.cpp and ExpressionElementParsers.cpp of ClickHouse
 * (Copyright 2016-2026 ClickHouse, Inc., Apache License 2.0).
 *
 * `parseExpression` reads one operand: a name, a number, a call. Then it continues while the next operator is stronger
 * than the one before the operand. The operators are in operators.ts.
 *
 * Some operands have their own syntax:
 *
 *   CAST(x AS Type), x::Type                        CASE x WHEN 1 THEN 2 ELSE 3 END
 *   EXTRACT(DAY FROM x), TRIM(BOTH 'a' FROM x)      INTERVAL 1 DAY, INTERVAL '1 HOUR'
 *   dateDiff(DAY, x, y), POSITION(x IN y)           ARRAY[1, 2]
 *   SUBSTRING(x FROM 1 FOR 2), OVERLAY(...)         DATE '2020-01-01', TIMESTAMP '...'
 *   EXISTS(SELECT ...), view(SELECT ...)            *, t.*, COLUMNS('regexp') APPLY f EXCEPT a REPLACE (1 AS a)
 *                                                   * LIKE 'a%', * ILIKE 'a%'
 *   f(parameters)(DISTINCT arguments) FILTER (WHERE x) RESPECT NULLS OVER (PARTITION BY a ORDER BY b ROWS ...)
 *
 * These functions also accept an alias without AS: `substring(name n FROM 2)`. A unit such as DAY becomes a literal.
 *
 * `ARRAY[x]` with one item reads an item of a column named `array`. ClickHouse decides later if it creates an array.
 *
 * The brackets after `OVER` may start with the name of another window, and it may be a keyword: in `OVER (rows)` it is
 * a name, in `OVER (rows 1 PRECEDING)` it is not. As ClickHouse, we first read the brackets without a name.
 */

import type {
	ColumnsLike,
	ColumnTransformer,
	Expression,
	FunctionCall,
	Identifier,
	Name,
	Query,
	Setting,
	SourceRange,
	SubqueryExpression,
	WindowDefinition,
} from './ast';
import { Cursor, fail } from './Cursor';
import type { Token } from './lexer';
import { parseDataType } from './dataTypes';
import { findIntervalUnit, isExtractUnit } from './intervals';
import { createCall, readName, textOf } from './nodes';
import { comparisonPriority, findOperator, negatePriority, notPriority, type Operator } from './operators';
import { parseQuery, parseValuesOrExplain } from './queries';

export type AliasMode = 'none' | 'explicit' | 'any';

type Boundary = () => boolean;

type CallArguments = {
	items: Expression[];
	isDistinct: boolean;
};

const literalKeywords: ReadonlySet<string> = new Set(['NULL', 'TRUE', 'FALSE', 'INF', 'INFINITY', 'NAN']);
const escapedOperators: ReadonlySet<string> = new Set([
	'like',
	'ilike',
	'notLike',
	'notILike',
	'similarTo',
	'notSimilarTo',
]);
const castFunctions: ReadonlySet<string> = new Set(['cast', 'try_cast']);
const argumentKeywords: ReadonlyMap<string, readonly string[]> = new Map([
	['substring', ['FROM', 'FOR']],
	['overlay', ['PLACING', 'FROM', 'FOR']],
	['overlayutf8', ['PLACING', 'FROM', 'FOR']],
	['trim', ['FROM']],
	['viewifpermitted', ['ELSE']],
]);
const dateUnitFunctions: ReadonlySet<string> = new Set(
	(
		'dateadd date_add timestampadd timestamp_add datesub date_sub timestampsub timestamp_sub ' +
		'datediff date_diff timestampdiff timestamp_diff'
	).split(' '),
);
const bareAliasFunctions: ReadonlySet<string> = new Set([
	...dateUnitFunctions,
	...'extract date_part datepart substring overlay overlayutf8 position trim ltrim rtrim'.split(' '),
]);
const trimSides: readonly string[] = ['BOTH', 'LEADING', 'TRAILING'];
export const queryStarts: readonly string[] = ['SELECT', 'WITH', 'FROM'];
const queryFunctions: ReadonlySet<string> = new Set(['exists', 'view', 'viewifpermitted', 'eval', 'obfuscate']);
const subqueryStarts: ReadonlySet<string> = new Set([...queryStarts, 'EXPLAIN', 'VALUES']);
const intervalTextRegex = /[a-z]/i;

const restrictedAliases: ReadonlySet<string> = new Set(
	(
		'ALL ANTI ANY ARRAY ASOF BETWEEN CROSS PASTE FETCH FINAL FORMAT FROM FULL GLOBAL GROUP HAVING ILIKE INNER INTO ' +
		'JOIN LEFT LIKE LIMIT NATURAL NOT OFFSET ON ONLY ORDER PARALLEL PREWHERE RIGHT SAMPLE SEMI SETTINGS SHUFFLE ' +
		'SIMILAR STREAM UNION USING WHERE WINDOW QUALIFY WITH INTERSECT EXCEPT ELSE'
	).split(' '),
);
const joinKeywords: ReadonlySet<string> = new Set(
	'NATURAL ANY ALL ASOF SEMI ANTI ONLY INNER LEFT RIGHT FULL CROSS PASTE JOIN'.split(' '),
);

export function parseExpression(
	cursor: Cursor,
	aliasMode: AliasMode = 'none',
	minPriority = 0,
	isBoundary: Boundary = () => false,
): Expression {
	const start: number = cursor.position;
	const expression: Expression = continueExpression(cursor, parseOperand(cursor), start, minPriority);
	const alias: Name | null = aliasMode === 'none' || isBoundary() ? null : takeAlias(cursor, aliasMode);

	if (!alias) {
		return expression;
	}

	expression.alias = alias;

	return continueExpression(cursor, expression, start, minPriority);
}

export function parseExpressionList(
	cursor: Cursor,
	aliasMode: AliasMode = 'none',
	isBoundary: Boundary = () => false,
): Expression[] {
	return parseList(cursor, () => parseExpression(cursor, aliasMode), isBoundary);
}

export function parseList(cursor: Cursor, parseItem: () => Expression, isBoundary: Boundary): Expression[] {
	return cursor.list(() => parseItemOrSkip(cursor, parseItem, isBoundary));
}

export function parseItemOrSkip(cursor: Cursor, parseItem: () => Expression, isBoundary: Boundary): Expression {
	const isItemEnd: Boundary = () => cursor.isSymbol(',') || isGroupEnd(cursor) || isBoundary();

	if (!cursor.isTolerant) {
		return parseItem();
	}

	const start: number = cursor.position;
	const item: Expression | null = cursor.attempt(parseItem);

	return item && isItemEnd() ? item : readFragments(cursor, isItemEnd, start, item ? [item] : []);
}

export function readFragments(
	cursor: Cursor,
	isBoundary: Boundary,
	start: number = cursor.position,
	parts: Expression[] = [],
): Expression {
	let depth = 0;

	while (!cursor.isAtEnd && (depth > 0 || !isBoundary())) {
		const part: Expression | null = isGroupEnd(cursor)
			? null
			: (cursor.attempt(() => parseExpression(cursor)) ?? cursor.attempt(() => parseOperand(cursor)));

		if (part) {
			parts.push(part);
		} else {
			depth += isGroupStart(cursor) ? 1 : isGroupEnd(cursor) && depth > 0 ? -1 : 0;
			cursor.advance();
		}
	}

	const range: SourceRange = cursor.rangeFrom(start);

	cursor.reportUnreadable(range);

	return { kind: 'unreadable', parts, ...range };
}

function isGroupStart(cursor: Cursor): boolean {
	return cursor.isSymbol('(') || cursor.isSymbol('[') || cursor.isSymbol('{');
}

export function isGroupEnd(cursor: Cursor): boolean {
	return cursor.isAtEnd || cursor.isSymbol(')') || cursor.isSymbol(']') || cursor.isSymbol('}');
}

export function parseCompoundIdentifier(cursor: Cursor): Identifier {
	const start: number = cursor.position;
	const parts: Name[] = [parseIdentifierPart(cursor)];

	while (cursor.isSymbol('.')) {
		const isJsonPath: boolean = [':', '^', '@'].some((mark) => cursor.isSymbol(mark, 1));

		if (isJsonPath && cursor.isName(2)) {
			const mark: string = cursor.peek(1).text;

			cursor.advance(2);

			const name: Name = cursor.expectName();

			parts.push({ ...name, text: `${mark}\`${name.text}\`` });
		} else if ((cursor.isName(1) && !isColumnsMatcher(cursor, 1)) || cursor.isSymbol('{', 1)) {
			cursor.advance();
			parts.push(parseIdentifierPart(cursor));
			skipJsonArrayMarks(cursor);
		} else {
			break;
		}
	}

	return { kind: 'identifier', parts, ...cursor.rangeFrom(start) };
}

export function parseSettings(cursor: Cursor): Setting[] {
	return cursor.list(() => {
		const start: number = cursor.position;
		const name: string = readName(parseCompoundIdentifier(cursor));
		const value: Expression | null = cursor.takeSymbol('=') ? parseExpression(cursor, 'none', negatePriority) : null;

		return { name, value, ...cursor.rangeFrom(start) };
	});
}

export function parseFunction(cursor: Cursor): FunctionCall {
	const start: number = cursor.position;
	const identifier: Identifier = parseCompoundIdentifier(cursor);
	const expression: Expression = cursor.isSymbol('(') ? parseCall(cursor, identifier, start) : fail();

	return expression.kind === 'function' ? expression : fail();
}

export function parseSubquery(cursor: Cursor): SubqueryExpression | null {
	const canStart: boolean =
		cursor.isSymbol('(') && (cursor.isSymbol('(', 1) || subqueryStarts.has(cursor.peek(1).keyword));

	if (!canStart) {
		return null;
	}

	return cursor.remember(cursor.subqueries, () => {
		const start: number = cursor.position;

		if (cursor.isKeyword('FROM', 1) && holdsColumnNamedFrom(cursor)) {
			fail();
		}

		const query: Query = cursor.parenthesized(() => parseValuesOrExplain(cursor) ?? parseQuery(cursor));

		return { kind: 'subquery', query, ...cursor.rangeFrom(start) };
	});
}

export function takeAlias(cursor: Cursor, aliasMode: AliasMode): Name | null {
	if (cursor.takeKeyword('AS')) {
		return parseIdentifierPart(cursor);
	}

	if (aliasMode === 'any' && cursor.isSymbol('{')) {
		return cursor.attempt(() => parseIdentifierPart(cursor));
	}

	const { kind, keyword }: Token = cursor.current;
	const canStart: boolean =
		aliasMode === 'any' &&
		cursor.isName() &&
		(kind === 'quoted' ||
			!(
				restrictedAliases.has(keyword) ||
				(keyword === 'LOCAL' && startsJoin(cursor, 1)) ||
				(keyword === 'COMMENT' && isFinalComment(cursor))
			));

	return canStart ? cursor.takeName() : null;
}

function holdsColumnNamedFrom(cursor: Cursor): boolean {
	const start: number = cursor.position;

	cursor.advance(2);

	const isOperand: boolean = findOperator(cursor) !== null;

	cursor.position = start;

	const isExpression: boolean = isOperand && cursor.attempt(() => parseParenthesized(cursor, start)) !== null;

	cursor.position = start;

	return isExpression;
}

function startsJoin(cursor: Cursor, offset: number): boolean {
	const isArrayJoin: boolean = cursor.isAnyKeyword(['LEFT ARRAY JOIN', 'INNER ARRAY JOIN', 'ARRAY JOIN'], offset);

	return !isArrayJoin && joinKeywords.has(cursor.peek(offset).keyword);
}

function isFinalComment(cursor: Cursor): boolean {
	return cursor.peek(1).kind === 'string' && (cursor.peek(2).kind === 'end' || cursor.isSymbol(';', 2));
}

function isColumnsMatcher(cursor: Cursor, offset = 0): boolean {
	return cursor.isKeyword('COLUMNS', offset) && cursor.isSymbol('(', offset + 1);
}

function continueExpression(cursor: Cursor, first: Expression, start: number, minPriority: number): Expression {
	let left: Expression = first;
	let mergedName: string | null = null;

	for (;;) {
		const operator: Operator | null = findOperator(cursor);

		if (!operator || operator.priority <= minPriority) {
			return left;
		}

		const nameRange: SourceRange = { start: cursor.current.start, end: cursor.current.end };
		const { name, kind, priority }: Operator = operator;

		if (kind === 'lambda' && !isLambdaArgument(left)) {
			return left;
		}

		cursor.advance(operator.phrase.split(' ').length);

		if (kind === 'merged' && mergedName === name && left.kind === 'function' && left.arguments) {
			left.arguments.push(parseExpression(cursor, 'none', priority));
			left.end = cursor.rangeFrom(start).end;
			continue;
		}

		left = applyOperator(cursor, operator, left, start, nameRange);
		mergedName = kind === 'merged' ? name : null;
	}
}

function applyOperator(
	cursor: Cursor,
	{ name, kind, priority }: Operator,
	left: Expression,
	start: number,
	nameRange: SourceRange,
): Expression {
	const call = (...args: Expression[]): FunctionCall =>
		createCall(name, nameRange, args, cursor.rangeFrom(start), true);

	switch (kind) {
		case 'postfix':
			return call(left);
		case 'lambda':
			return call(left, parseExpression(cursor));
		case 'ternary': {
			const whenTrue: Expression = parseExpression(cursor, 'none', priority);

			cursor.expectSymbol(':');

			return call(left, whenTrue, parseExpression(cursor, 'none', priority + 1));
		}
		case 'between': {
			const from: Expression = parseExpression(cursor, 'none', priority);

			cursor.expectKeyword('AND');

			return call(left, from, parseExpression(cursor, 'none', priority + 1));
		}
		case 'cast': {
			const type = parseDataType(cursor);

			return { kind: 'cast', value: left, type, ...cursor.rangeFrom(start) };
		}
		case 'element': {
			const index: Expression = parseExpression(cursor, 'explicit');

			cursor.expectSymbol(']');

			return call(left, index);
		}
		case 'member':
			return parseMember(cursor, left, start, nameRange);
		default: {
			const right: Expression = parseQuantified(cursor, name, priority) ?? parseExpression(cursor, 'none', priority);
			const escape: Expression[] =
				escapedOperators.has(name) && cursor.takeKeyword('ESCAPE') ? [parseStringLiteral(cursor)] : [];

			return call(left, right, ...escape);
		}
	}
}

function parseMember(cursor: Cursor, left: Expression, start: number, nameRange: SourceRange): Expression {
	if (cursor.isSymbol('*') || isColumnsMatcher(cursor)) {
		return parseMatcher(cursor, left, start);
	}

	const memberStart: number = cursor.position;
	const name: Name | null = cursor.takeName();
	const member: Expression = name
		? { kind: 'string', value: name.text, ...cursor.rangeFrom(memberStart) }
		: parseOperand(cursor);

	return createCall('tupleElement', nameRange, [left, member], cursor.rangeFrom(start), true);
}

function parseQuantified(cursor: Cursor, operator: string, priority: number): Expression | null {
	const canStart: boolean = priority === comparisonPriority || operator.endsWith('istinctFrom');
	const isQuantifier: boolean = canStart && cursor.isAnyKeyword(['ANY', 'SOME', 'ALL']) && cursor.isSymbol('(', 1);

	if (!isQuantifier || operator.toLowerCase().endsWith('in')) {
		return null;
	}

	const isAny: boolean = cursor.isKeyword('ANY');

	return cursor.attempt(() => {
		cursor.advance();

		const subquery: SubqueryExpression | null = parseSubquery(cursor);

		if (subquery || isAny) {
			return subquery ?? fail();
		}

		return cursor.parenthesized(() => parseExpression(cursor));
	});
}

function parseOperand(cursor: Cursor): Expression {
	while (cursor.takeSymbol('+'));

	const isGroup: boolean = cursor.isSymbol('(') || cursor.isSymbol('[') || cursor.isName();

	return isGroup
		? (cursor.remember(cursor.operands, () => parseNewOperand(cursor)) ?? fail())
		: parseNewOperand(cursor);
}

function parseNewOperand(cursor: Cursor): Expression {
	const start: number = cursor.position;
	const { kind, text, start: tokenStart, end: tokenEnd }: Token = cursor.current;
	const nameRange: SourceRange = { start: tokenStart, end: tokenEnd };

	if (kind === 'string') {
		return parseStringLiteral(cursor);
	}

	if (kind === 'number') {
		return parseNumber(cursor);
	}

	if (kind === 'word') {
		return parseKeywordOperand(cursor, start, nameRange) ?? parseNamedOperand(cursor, start);
	}

	if (kind === 'quoted') {
		return parseNamedOperand(cursor, start);
	}

	switch (kind === 'symbol' ? text : '') {
		case '-':
			return parseNegated(cursor, start, nameRange);
		case '*':
			return parseMatcher(cursor, null, start);
		case '(':
			return parseSubquery(cursor) ?? parseParenthesized(cursor, start);
		case '[':
			return parseArray(cursor, start, nameRange);
		case '{':
			return parseBraces(cursor, start);
		case '@@':
			cursor.advance();
			parseCompoundIdentifier(cursor);

			return createLiteral(cursor, start);
		default:
			return fail();
	}
}

function parseKeywordOperand(cursor: Cursor, start: number, nameRange: SourceRange): Expression | null {
	const { keyword }: Token = cursor.current;

	switch (keyword) {
		case 'NOT':
			cursor.advance();

			return createCall(
				'not',
				nameRange,
				[parseExpression(cursor, 'none', notPriority)],
				cursor.rangeFrom(start),
				true,
			);
		case 'INTERVAL':
			return cursor.attempt(() => parseInterval(cursor, start, nameRange));
		case 'CASE':
			return cursor.attempt(() => parseCase(cursor, start, nameRange));
		case 'ARRAY':
			if (!isArrayConstructor(cursor)) {
				return null;
			}

			cursor.advance();

			return parseArray(cursor, start, nameRange);
		case 'DATE':
		case 'TIMESTAMP':
			if (cursor.peek(1).kind !== 'string') {
				return null;
			}

			cursor.advance();

			return createCall(
				keyword === 'DATE' ? 'toDate' : 'toDateTime',
				nameRange,
				[parseStringLiteral(cursor)],
				cursor.rangeFrom(start),
				true,
			);
	}

	if (isColumnsMatcher(cursor)) {
		return parseMatcher(cursor, null, start);
	}

	if (literalKeywords.has(keyword) && !cursor.isSymbol('(', 1) && !cursor.isSymbol('.', 1)) {
		cursor.advance();

		return createLiteral(cursor, start);
	}

	return null;
}

function parseNamedOperand(cursor: Cursor, start: number): Expression {
	const identifier: Identifier = parseCompoundIdentifier(cursor);

	return cursor.isSymbol('(') ? parseCall(cursor, identifier, start) : identifier;
}

function parseIdentifierPart(cursor: Cursor): Name {
	const start: number = cursor.position;

	if (!cursor.takeSymbol('{')) {
		return cursor.expectName();
	}

	const { text }: Name = cursor.expectName();

	cursor.expectSymbol(':');
	cursor.expectKeyword('IDENTIFIER');
	cursor.expectSymbol('}');

	return { text: `{${text}:Identifier}`, isQuoted: true, ...cursor.rangeFrom(start) };
}

function skipJsonArrayMarks(cursor: Cursor): void {
	while (cursor.isSymbol('[') && cursor.isSymbol(']', 1)) {
		cursor.advance(2);
	}
}

function parseStringLiteral(cursor: Cursor): Expression {
	const start: number = cursor.position;

	return { kind: 'string', value: cursor.expectString(), ...cursor.rangeFrom(start) };
}

function parseNumber(cursor: Cursor): Expression {
	const start: number = cursor.position;

	if (cursor.current.kind !== 'number') {
		return fail();
	}

	cursor.advance();

	return createLiteral(cursor, start);
}

function parseNegated(cursor: Cursor, start: number, nameRange: SourceRange): Expression {
	cursor.advance();

	if (cursor.current.kind === 'number') {
		cursor.advance();

		return createLiteral(cursor, start);
	}

	return createCall(
		'negate',
		nameRange,
		[parseExpression(cursor, 'none', negatePriority)],
		cursor.rangeFrom(start),
		true,
	);
}

function parseBraces(cursor: Cursor, start: number): Expression {
	const identifier: Identifier | null = cursor.attempt(() => parseCompoundIdentifier(cursor));

	if (identifier) {
		return identifier;
	}

	cursor.advance();

	if (cursor.isName() && cursor.isSymbol(':', 1)) {
		cursor.advance(2);
		parseDataType(cursor);
	} else if (!cursor.isSymbol('}')) {
		cursor.list(() => {
			parseExpression(cursor);
			cursor.expectSymbol(':');
			parseExpression(cursor);
		});
	}

	cursor.expectSymbol('}');

	return createLiteral(cursor, start);
}

function isArrayConstructor(cursor: Cursor): boolean {
	const start: number = cursor.position;
	let depth = 0;
	let hasSeveralItems = false;

	cursor.advance();

	if (cursor.takeSymbol('[')) {
		hasSeveralItems = cursor.isSymbol(']');

		while (!hasSeveralItems && !cursor.isAtEnd && !(depth === 0 && isGroupEnd(cursor))) {
			hasSeveralItems = depth === 0 && cursor.isSymbol(',');
			depth += isGroupStart(cursor) ? 1 : isGroupEnd(cursor) ? -1 : 0;
			cursor.advance();
		}
	}

	cursor.position = start;

	return hasSeveralItems;
}

function parseArray(cursor: Cursor, start: number, nameRange: SourceRange): Expression {
	cursor.expectSymbol('[');

	const items: Expression[] = cursor.isSymbol(']') ? [] : parseExpressionList(cursor, 'explicit');

	cursor.expectSymbol(']');

	return createCall('array', nameRange, items, cursor.rangeFrom(start), true);
}

function parseParenthesized(cursor: Cursor, start: number): Expression {
	const nameRange: SourceRange = { start: cursor.current.start, end: cursor.current.end };

	cursor.expectSymbol('(');

	const items: Expression[] = [];
	let isTuple: boolean = cursor.isSymbol(')');

	while (!cursor.isSymbol(')')) {
		items.push(
			parseItemOrSkip(
				cursor,
				() => parseExpression(cursor, 'explicit'),
				() => false,
			),
		);

		if (!cursor.takeSymbol(',')) {
			break;
		}

		isTuple = true;
	}

	cursor.expectSymbol(')');

	return isTuple ? createCall('tuple', nameRange, items, cursor.rangeFrom(start), true) : items[0];
}

function parseInterval(cursor: Cursor, start: number, nameRange: SourceRange): Expression {
	cursor.advance();

	const { kind, text }: Token = cursor.current;
	const hasUnitInText: boolean = kind === 'string' && intervalTextRegex.test(text.slice(1, -1));
	const isUnit = (): boolean => findIntervalUnit(cursor.current.keyword) !== null;
	const amount: Expression = hasUnitInText ? parseStringLiteral(cursor) : parseExpression(cursor, 'any', 0, isUnit);

	if (!hasUnitInText) {
		expectIntervalUnit(cursor);

		if (cursor.isKeyword('TO') && findIntervalUnit(cursor.peek(1).keyword)) {
			cursor.advance(2);
		}
	}

	return createCall('interval', nameRange, [amount], cursor.rangeFrom(start), true);
}

function expectIntervalUnit(cursor: Cursor): void {
	if (!findIntervalUnit(cursor.current.keyword)) {
		fail();
	}

	cursor.advance();
}

function parseCase(cursor: Cursor, start: number, nameRange: SourceRange): Expression {
	cursor.advance();

	const parsePart = (): Expression =>
		parseExpression(cursor, 'any', 0, () => cursor.isAnyKeyword(['WHEN', 'THEN', 'ELSE', 'END']));
	const name: string = cursor.isKeyword('WHEN') ? 'case' : 'caseWithExpression';
	const args: Expression[] = name === 'case' ? [] : [parsePart()];

	while (cursor.takeKeyword('WHEN')) {
		args.push(parsePart());
		cursor.expectKeyword('THEN');
		args.push(parsePart());
	}

	if (args.length < 2) {
		fail();
	}

	if (cursor.takeKeyword('ELSE')) {
		args.push(parsePart());
	}

	cursor.expectKeyword('END');

	return createCall(name, nameRange, args, cursor.rangeFrom(start), true);
}

function parseMatcher(cursor: Cursor, source: Expression | null, start: number): Expression {
	let columns: Expression[] = [];
	let like: ColumnsLike | null = null;

	if (cursor.takeSymbol('*')) {
		like = parseColumnsLike(cursor);
	} else {
		cursor.advance();
		columns = cursor.parenthesized(() => parseExpressionList(cursor));
	}

	const transformers: ColumnTransformer[] = [];

	for (;;) {
		const transformer: ColumnTransformer | null = cursor.attempt(() => parseTransformer(cursor));

		if (!transformer) {
			return { kind: 'columns', source, columns, like, transformers, ...cursor.rangeFrom(start) };
		}

		transformers.push(transformer);
	}
}

function parseColumnsLike(cursor: Cursor): ColumnsLike | null {
	const ignoresCase: boolean = cursor.takeKeyword('ILIKE');

	return ignoresCase || cursor.takeKeyword('LIKE') ? { pattern: cursor.expectString(), ignoresCase } : null;
}

function parseTransformer(cursor: Cursor): ColumnTransformer {
	const keyword = cursor.expectAnyKeyword(['APPLY', 'EXCEPT', 'REPLACE'] as const);

	if (keyword === 'EXCEPT' && cursor.isAnyKeyword(['SELECT', 'ALL', 'DISTINCT'])) {
		fail();
	}

	if (keyword !== 'APPLY') {
		cursor.takeKeyword('STRICT');
	}

	const aliasMode: AliasMode = keyword === 'REPLACE' ? 'explicit' : 'none';

	const expressions: Expression[] = cursor.isSymbol('(')
		? cursor.parenthesized(() => parseExpressionList(cursor, aliasMode))
		: [parseExpression(cursor, aliasMode)];

	return { kind: keyword, expressions };
}

function parseCall(cursor: Cursor, identifier: Identifier, start: number): Expression {
	const name: string = readName(identifier);
	const nameRange: SourceRange = { start: identifier.start, end: identifier.end };

	const cast: Expression | null = castFunctions.has(name.toLowerCase())
		? cursor.attempt(() => parseCast(cursor, name, nameRange, start))
		: null;

	if (cast) {
		return cast;
	}

	cursor.expectSymbol('(');

	const first: CallArguments = parseArguments(cursor, name);
	const hasParameters: boolean = cursor.takeSymbol('(');
	const { items, isDistinct }: CallArguments = hasParameters ? parseArguments(cursor, name) : first;
	const filter: Expression | null = cursor.isKeyword('FILTER') && cursor.isSymbol('(', 1) ? parseFilter(cursor) : null;

	if (!cursor.takeKeyword('RESPECT NULLS')) {
		cursor.takeKeyword('IGNORE NULLS');
	}

	const window: WindowDefinition | Name | null = cursor.takeKeyword('OVER')
		? (cursor.takeName() ?? parseWindow(cursor))
		: null;

	return {
		kind: 'function',
		name,
		nameParts: identifier.parts,
		nameRange,
		isOperator: false,
		isDistinct,
		parameters: hasParameters ? first.items : null,
		arguments: items,
		filter,
		window,
		...cursor.rangeFrom(start),
	};
}

function parseCast(cursor: Cursor, name: string, nameRange: SourceRange, start: number): Expression {
	cursor.expectSymbol('(');

	const value: Expression = parseExpression(cursor);
	const asCall = (): Expression | null => {
		if (!cursor.takeSymbol(',')) {
			return null;
		}

		const type: Expression = parseExpression(cursor, 'any');

		cursor.expectSymbol(')');

		return createCall(name, nameRange, [value, type], cursor.rangeFrom(start), false);
	};
	const call: Expression | null = asCall();

	if (call) {
		return call;
	}

	const alias: Name | null = cursor.attempt(() => {
		cursor.takeKeyword('AS');

		const valueName: Name = cursor.expectName();

		return cursor.isKeyword('AS') || cursor.isSymbol(',') ? valueName : fail();
	});

	if (alias) {
		value.alias = alias;
	}

	const aliasedCall: Expression | null = asCall();

	if (aliasedCall) {
		return aliasedCall;
	}

	cursor.expectKeyword('AS');

	const type = parseDataType(cursor);

	cursor.expectSymbol(')');

	return { kind: 'cast', value, type, ...cursor.rangeFrom(start) };
}

function parseArguments(cursor: Cursor, name: string): CallArguments {
	const canBeQuery: boolean =
		cursor.isAnyKeyword(queryStarts) || (cursor.isSymbol('(') && queryFunctions.has(name.toLowerCase()));
	const query: Expression | null = canBeQuery ? cursor.attempt(() => parseQueryArgument(cursor)) : null;

	if (query) {
		const alternative: Expression[] = cursor.takeKeyword('ELSE') ? [parseExpression(cursor)] : [];

		cursor.expectSymbol(')');

		return { items: [query, ...alternative], isDistinct: false };
	}

	const lowerName: string = name.toLowerCase();
	const needleAndHaystack: Expression[] | null =
		lowerName === 'position' ? cursor.attempt(() => parsePositionArguments(cursor)) : null;

	if (needleAndHaystack) {
		return { items: needleAndHaystack, isDistinct: false };
	}

	const unit: Expression | null = takeDateUnit(cursor, lowerName);
	const items: Expression[] = unit ? [unit] : [];
	const separators: readonly string[] = argumentKeywords.get(lowerName) ?? [];
	const isSeparator = (): boolean => cursor.isAnyKeyword(separators);
	const aliasMode: AliasMode = bareAliasFunctions.has(lowerName) ? 'any' : 'explicit';

	if (lowerName === 'trim') {
		cursor.takeAnyKeyword(trimSides);
	}

	const isQualified: boolean =
		cursor.isAnyKeyword(['DISTINCT', 'ALL']) && !cursor.isSymbol(',', 1) && !cursor.isSymbol(')', 1);
	const isDistinct: boolean = isQualified && cursor.isKeyword('DISTINCT');

	if (isQualified) {
		cursor.advance();
	}

	while (!cursor.isSymbol(')')) {
		items.push(parseItemOrSkip(cursor, () => parseArgument(cursor, aliasMode, isSeparator), isSeparator));

		if (!cursor.takeSymbol(',') && !cursor.takeAnyKeyword(separators)) {
			break;
		}
	}

	cursor.expectSymbol(')');

	return { items, isDistinct };
}

function takeDateUnit(cursor: Cursor, functionName: string): Expression | null {
	const start: number = cursor.position;
	const { keyword }: Token = cursor.current;
	const hasUnit: boolean =
		functionName === 'extract'
			? isExtractUnit(keyword) && cursor.isKeyword('FROM', 1)
			: dateUnitFunctions.has(functionName) && findIntervalUnit(keyword) !== null && cursor.isSymbol(',', 1);

	if (!hasUnit) {
		return null;
	}

	cursor.advance();

	const unit: Expression = createLiteral(cursor, start);

	cursor.advance();

	return unit;
}

function parsePositionArguments(cursor: Cursor): Expression[] {
	const needle: Expression = parseExpression(cursor, 'any', comparisonPriority, () => cursor.isKeyword('IN'));

	cursor.expectKeyword('IN');

	const haystack: Expression = parseExpression(cursor, 'any');

	cursor.expectSymbol(')');

	return [needle, haystack];
}

function parseQueryArgument(cursor: Cursor): Expression {
	const start: number = cursor.position;
	const query: Query = parseQuery(cursor);

	if (!cursor.isSymbol(')') && !cursor.isKeyword('ELSE')) {
		fail();
	}

	return { kind: 'subquery', query, ...cursor.rangeFrom(start) };
}

function parseArgument(cursor: Cursor, aliasMode: AliasMode, isBoundary: Boundary): Expression {
	const start: number = cursor.position;

	if (cursor.isKeyword('SETTINGS') && cursor.isName(1) && cursor.isSymbol('=', 2)) {
		cursor.advance();

		return { kind: 'settings', settings: parseSettings(cursor), ...cursor.rangeFrom(start) };
	}

	if (cursor.takeSymbol('->')) {
		return parseExpression(cursor);
	}

	return parseExpression(cursor, aliasMode, 0, isBoundary);
}

function parseFilter(cursor: Cursor): Expression {
	cursor.advance();

	return cursor.parenthesized(() => {
		cursor.expectKeyword('WHERE');

		return parseExpression(cursor, 'explicit');
	});
}

export function parseWindow(cursor: Cursor): WindowDefinition {
	return (
		cursor.attempt(() => parseWindowDefinition(cursor, false)) ??
		cursor.attempt(() => parseWindowDefinition(cursor, true)) ??
		fail()
	);
}

function parseWindowDefinition(cursor: Cursor, hasParent: boolean): WindowDefinition {
	const start: number = cursor.position;
	const expressions: Expression[] = [];
	const isFrame = (): boolean => cursor.isAnyKeyword(['ROWS', 'RANGE', 'GROUPS']);
	const isClause = (): boolean => cursor.isKeyword('ORDER BY') || isFrame();

	cursor.expectSymbol('(');

	const parent: Name | null = hasParent ? cursor.expectName() : null;

	if (cursor.takeKeyword('PARTITION BY')) {
		expressions.push(...parseExpressionList(cursor, 'explicit', isClause));
	}

	if (cursor.takeKeyword('ORDER BY')) {
		expressions.push(...parseOrderList(cursor, isClause));
	}

	if (isFrame()) {
		cursor.advance();

		const hasTwoBounds: boolean = cursor.takeKeyword('BETWEEN');

		expressions.push(...parseFrameBound(cursor));

		if (hasTwoBounds) {
			cursor.expectKeyword('AND');
			expressions.push(...parseFrameBound(cursor));
		}
	}

	cursor.expectSymbol(')');

	return { kind: 'window', parent, expressions, ...cursor.rangeFrom(start) };
}

export function parseOrderList(cursor: Cursor, isBoundary: Boundary): Expression[] {
	return parseList(cursor, () => parseOrderElement(cursor), isBoundary);
}

function parseOrderElement(cursor: Cursor): Expression {
	const start: number = cursor.position;
	const expression: Expression = parseExpression(cursor, 'explicit');
	const fill: Expression[] = [];

	cursor.takeAnyKeyword(['ASC', 'DESC', 'ASCENDING', 'DESCENDING']);

	if (cursor.takeKeyword('NULLS')) {
		cursor.expectAnyKeyword(['FIRST', 'LAST']);
	}

	if (cursor.takeKeyword('COLLATE')) {
		cursor.expectString();
	}

	if (cursor.takeKeyword('WITH FILL')) {
		while (cursor.takeAnyKeyword(['FROM', 'TO', 'STEP', 'STALENESS'])) {
			fill.push(parseExpression(cursor));
		}
	}

	return fill.length === 0
		? expression
		: createCall(
				'fill',
				{ start: expression.end, end: expression.end },
				[expression, ...fill],
				cursor.rangeFrom(start),
				true,
			);
}

function parseFrameBound(cursor: Cursor): Expression[] {
	if (cursor.takeKeyword('CURRENT ROW')) {
		return [];
	}

	const offset: Expression[] = cursor.takeKeyword('UNBOUNDED') ? [] : [parseExpression(cursor, 'none', 4)];

	cursor.expectAnyKeyword(['PRECEDING', 'FOLLOWING']);

	return offset;
}

function isLambdaArgument(expression: Expression): boolean {
	return (
		expression.kind === 'identifier' ||
		(expression.kind === 'function' &&
			expression.name === 'tuple' &&
			(expression.arguments ?? []).every(({ kind }) => kind === 'identifier'))
	);
}

function createLiteral(cursor: Cursor, start: number): Expression {
	const range: SourceRange = cursor.rangeFrom(start);

	return { kind: 'literal', text: textOf(cursor.sql, range), ...range };
}
