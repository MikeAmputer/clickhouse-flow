/**
 * Expressions of ClickHouse SQL, after src/Parsers/ExpressionListParsers.cpp and ExpressionElementParsers.cpp
 * (Copyright 2016-2026 ClickHouse, Inc., Apache License 2.0). Operators, from the weakest to the strongest:
 *
 *   ->                          1     || (concat)                 10
 *   ? :                         2, 3  + -                         11
 *   OR                          3     * / % MOD DIV               12
 *   AND                         4     AT TIME ZONE, AT LOCAL      13
 *   NOT                         5     - (one operand)             13
 *   IS NULL, IS DISTINCT FROM   6     . [ ] ::                    14
 *   BETWEEN                     7
 *   |                           8
 *   = < > LIKE IN ~ REGEXP      9
 *
 * Forms that are not plain calls:
 *
 *   CAST(x AS Type), TRY_CAST, x::Type              EXTRACT(DAY FROM x), TRIM(BOTH 'a' FROM x)
 *   SUBSTRING(x FROM 1 FOR 2), OVERLAY(...)         EXISTS(SELECT ...), view(SELECT ...)
 *   INTERVAL 1 DAY, INTERVAL '1 HOUR'               CASE x WHEN 1 THEN 2 ELSE 3 END
 *   DATE '2020-01-01', TIMESTAMP '...'              *, t.*, COLUMNS('regexp') APPLY f EXCEPT a REPLACE (1 AS a)
 *   f(parameters)(DISTINCT arguments) FILTER (WHERE x) RESPECT NULLS OVER (PARTITION BY a ORDER BY b ROWS ...)
 */

import type {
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
import { parseQuery, parseValuesOrExplain } from './queries';

export type AliasMode = 'none' | 'explicit' | 'any';

type OperatorKind = 'binary' | 'merged' | 'postfix' | 'lambda' | 'ternary' | 'between' | 'cast' | 'element' | 'member';

type Operator = {
	phrase: string;
	name: string;
	priority: number;
	kind: OperatorKind;
};

type Boundary = () => boolean;

const notPriority = 5;
const betweenPriority = 7;
const negatePriority = 13;

const operators: readonly Operator[] = [
	...listOperators('lambda', 1, [['->', 'lambda']]),
	...listOperators('ternary', 2, [['?', 'if']]),
	...listOperators('merged', 3, [['OR', 'or']]),
	...listOperators('merged', 4, [['AND', 'and']]),
	...listOperators('binary', 6, [
		['IS NOT DISTINCT FROM', 'isNotDistinctFrom'],
		['IS DISTINCT FROM', 'isDistinctFrom'],
	]),
	...listOperators('postfix', 6, [
		['IS NOT UNKNOWN', 'isNotUnknownPredicate'],
		['IS UNKNOWN', 'isUnknownPredicate'],
		['IS NOT FALSE', 'isNotFalsePredicate'],
		['IS FALSE', 'isFalsePredicate'],
		['IS NOT TRUE', 'isNotTruePredicate'],
		['IS TRUE', 'isTruePredicate'],
		['IS NOT NULL', 'isNotNull'],
		['IS NULL', 'isNull'],
	]),
	...listOperators('between', betweenPriority, [
		['BETWEEN', 'between'],
		['NOT BETWEEN', 'notBetween'],
	]),
	...listOperators('binary', 8, [['|', '__compose']]),
	...listOperators('binary', 9, [
		['==', 'equals'],
		['=', 'equals'],
		['!=', 'notEquals'],
		['<>', 'notEquals'],
		['<=>', 'isNotDistinctFrom'],
		['<=', 'lessOrEquals'],
		['>=', 'greaterOrEquals'],
		['<', 'less'],
		['>', 'greater'],
		['LIKE', 'like'],
		['ILIKE', 'ilike'],
		['NOT LIKE', 'notLike'],
		['NOT ILIKE', 'notILike'],
		['REGEXP', 'match'],
		['~', 'match'],
		['~*', 'matchCaseInsensitive'],
		['!~', 'notMatch'],
		['!~*', 'notMatchCaseInsensitive'],
		['IN', 'in'],
		['NOT IN', 'notIn'],
		['GLOBAL IN', 'globalIn'],
		['GLOBAL NOT IN', 'globalNotIn'],
		['SIMILAR TO', 'similarTo'],
		['NOT SIMILAR TO', 'notSimilarTo'],
	]),
	...listOperators('merged', 10, [['||', 'concat']]),
	...listOperators('binary', 11, [
		['+', 'plus'],
		['-', 'minus'],
	]),
	...listOperators('binary', 12, [
		['*', 'multiply'],
		['/', 'divide'],
		['%', 'modulo'],
		['MOD', 'modulo'],
		['DIV', 'intDiv'],
	]),
	...listOperators('binary', 13, [['AT TIME ZONE', 'toTimeZone']]),
	...listOperators('postfix', 13, [['AT LOCAL', 'toTimeZone']]),
	...listOperators('member', 14, [['.', 'tupleElement']]),
	...listOperators('element', 14, [['[', 'arrayElement']]),
	...listOperators('cast', 14, [['::', 'CAST']]),
];

const operatorsByStart: ReadonlyMap<string, Operator[]> = groupByStart(operators);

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
	['extract', ['FROM']],
	['substring', ['FROM', 'FOR']],
	['overlay', ['PLACING', 'FROM', 'FOR']],
	['overlayutf8', ['PLACING', 'FROM', 'FOR']],
	['trim', ['FROM']],
	['viewifpermitted', ['ELSE']],
]);
const trimSides: readonly string[] = ['BOTH', 'LEADING', 'TRAILING'];
const queryStarts: readonly string[] = ['SELECT', 'WITH', 'FROM'];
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

export const intervalUnits: ReadonlySet<string> = new Set([
	...'NANOSECOND MICROSECOND MILLISECOND SECOND MINUTE HOUR DAY WEEK MONTH QUARTER YEAR'
		.split(' ')
		.flatMap((unit) => [unit, `${unit}S`, `SQL_TSI_${unit}`]),
	...'NS MS SS S MI N HH H DD D WK WW MM M QQ Q YYYY YY'.split(' '),
]);

export function parseExpression(cursor: Cursor, aliasMode: AliasMode = 'none', minPriority: number = 0): Expression {
	const start: number = cursor.position;
	const expression: Expression = continueExpression(cursor, parseOperand(cursor), start, minPriority);
	const alias: Name | null = aliasMode === 'none' ? null : takeAlias(cursor, aliasMode);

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
	const items: Expression[] = [];

	do {
		items.push(parseItemOrSkip(cursor, parseItem, isBoundary));
	} while (cursor.takeSymbol(','));

	return items;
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
			depth += ['(', '[', '{'].includes(cursor.current.text) ? 1 : isGroupEnd(cursor) && depth > 0 ? -1 : 0;
			cursor.advance();
		}
	}

	const range: SourceRange = cursor.rangeFrom(start);

	cursor.reportUnreadable(range);

	return { kind: 'unreadable', parts, ...range };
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
	const settings: Setting[] = [];

	do {
		const start: number = cursor.position;
		const name: string = parseCompoundIdentifier(cursor)
			.parts.map(({ text }) => text)
			.join('.');
		const value: Expression | null = cursor.takeSymbol('=') ? parseExpression(cursor, 'none', negatePriority) : null;

		settings.push({ name, value, ...cursor.rangeFrom(start) });
	} while (cursor.takeSymbol(','));

	return settings;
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

		cursor.advance();

		const query: Query = parseValuesOrExplain(cursor) ?? parseQuery(cursor);

		cursor.expectSymbol(')');

		return { kind: 'subquery', query, ...cursor.rangeFrom(start) };
	});
}

export function takeAlias(cursor: Cursor, aliasMode: AliasMode): Name | null {
	if (cursor.takeKeyword('AS')) {
		return cursor.takeName() ?? fail();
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

function listOperators(kind: OperatorKind, priority: number, list: readonly [string, string][]): Operator[] {
	return list.map(([phrase, name]) => ({ phrase, name, priority, kind }));
}

function groupByStart(list: readonly Operator[]): Map<string, Operator[]> {
	const result: Map<string, Operator[]> = new Map();

	list.forEach((operator) => {
		const [start] = operator.phrase.split(' ');

		result.set(start, [...(result.get(start) ?? []), operator]);
	});

	return result;
}

function startsJoin(cursor: Cursor, offset: number): boolean {
	const isArrayJoin: boolean =
		cursor.isKeyword('LEFT ARRAY JOIN', offset) ||
		cursor.isKeyword('INNER ARRAY JOIN', offset) ||
		cursor.isKeyword('ARRAY JOIN', offset);

	return !isArrayJoin && joinKeywords.has(cursor.peek(offset).keyword);
}

function isFinalComment(cursor: Cursor): boolean {
	return cursor.peek(1).kind === 'string' && (cursor.peek(2).kind === 'end' || cursor.isSymbol(';', 2));
}

function isColumnsMatcher(cursor: Cursor, offset: number = 0): boolean {
	return cursor.isKeyword('COLUMNS', offset) && cursor.isSymbol('(', offset + 1);
}

function findOperator(cursor: Cursor): Operator | null {
	const { kind, text, keyword }: Token = cursor.current;

	if (kind !== 'word' && kind !== 'symbol') {
		return null;
	}

	const candidates: Operator[] = operatorsByStart.get(kind === 'word' ? keyword : text) ?? [];

	return candidates.find(({ phrase }) => kind === 'symbol' || cursor.isKeyword(phrase)) ?? null;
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
		: parseNumber(cursor);

	return createCall('tupleElement', nameRange, [left, member], cursor.rangeFrom(start), true);
}

function parseQuantified(cursor: Cursor, operator: string, priority: number): Expression | null {
	const canStart: boolean = priority === 9 || operator.endsWith('istinctFrom');
	const isQuantifier: boolean =
		canStart && ['ANY', 'SOME', 'ALL'].some((word) => cursor.isKeyword(word)) && cursor.isSymbol('(', 1);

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

		cursor.advance();

		const array: Expression = parseExpression(cursor);

		cursor.expectSymbol(')');

		return array;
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
		do {
			parseExpression(cursor);
			cursor.expectSymbol(':');
			parseExpression(cursor);
		} while (cursor.takeSymbol(','));
	}

	cursor.expectSymbol('}');

	return createLiteral(cursor, start);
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
	const amount: Expression = hasUnitInText ? parseStringLiteral(cursor) : parseExpression(cursor, 'explicit');

	if (!hasUnitInText) {
		takeIntervalUnit(cursor);

		if (cursor.isKeyword('TO') && intervalUnits.has(cursor.peek(1).keyword)) {
			cursor.advance(2);
		}
	}

	return createCall('interval', nameRange, [amount], cursor.rangeFrom(start), true);
}

function takeIntervalUnit(cursor: Cursor): void {
	if (!intervalUnits.has(cursor.current.keyword)) {
		fail();
	}

	cursor.advance();
}

function parseCase(cursor: Cursor, start: number, nameRange: SourceRange): Expression {
	cursor.advance();

	const args: Expression[] = cursor.isKeyword('WHEN') ? [] : [parseExpression(cursor)];

	while (cursor.takeKeyword('WHEN')) {
		args.push(parseExpression(cursor));
		cursor.expectKeyword('THEN');
		args.push(parseExpression(cursor));
	}

	if (args.length < 2) {
		fail();
	}

	if (cursor.takeKeyword('ELSE')) {
		args.push(parseExpression(cursor));
	}

	cursor.expectKeyword('END');

	return createCall('case', nameRange, args, cursor.rangeFrom(start), true);
}

function parseMatcher(cursor: Cursor, source: Expression | null, start: number): Expression {
	let columns: Expression[] = [];

	if (!cursor.takeSymbol('*')) {
		cursor.advance(2);
		columns = parseExpressionList(cursor);
		cursor.expectSymbol(')');
	}

	const transformers: Expression[] = [];

	for (;;) {
		const transformer: Expression[] | null = cursor.attempt(() => parseTransformer(cursor));

		if (!transformer) {
			return { kind: 'columns', source, columns, transformers, ...cursor.rangeFrom(start) };
		}

		transformers.push(...transformer);
	}
}

function parseTransformer(cursor: Cursor): Expression[] {
	const keyword: string = cursor.expectAnyKeyword(['APPLY', 'EXCEPT', 'REPLACE']);

	if (keyword === 'EXCEPT' && (cursor.isKeyword('SELECT') || cursor.isKeyword('ALL') || cursor.isKeyword('DISTINCT'))) {
		fail();
	}

	if (keyword !== 'APPLY') {
		cursor.takeKeyword('STRICT');
	}

	const aliasMode: AliasMode = keyword === 'REPLACE' ? 'explicit' : 'none';

	if (!cursor.takeSymbol('(')) {
		return [parseExpression(cursor, aliasMode)];
	}

	const items: Expression[] = parseExpressionList(cursor, aliasMode);

	cursor.expectSymbol(')');

	return items;
}

function parseCall(cursor: Cursor, identifier: Identifier, start: number): Expression {
	const name: string = identifier.parts.map(({ text }) => text).join('.');
	const nameRange: SourceRange = { start: identifier.start, end: identifier.end };

	const cast: Expression | null = castFunctions.has(name.toLowerCase())
		? cursor.attempt(() => parseCast(cursor, name, nameRange, start))
		: null;

	if (cast) {
		return cast;
	}

	cursor.expectSymbol('(');

	const first: Expression[] = parseArguments(cursor, name);
	const hasParameters: boolean = cursor.takeSymbol('(');
	const args: Expression[] = hasParameters ? parseArguments(cursor, name) : first;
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
		nameRange,
		isOperator: false,
		parameters: hasParameters ? first : null,
		arguments: args,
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

		const type: Expression = parseExpression(cursor, 'explicit');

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

function parseArguments(cursor: Cursor, name: string): Expression[] {
	const canBeQuery: boolean =
		queryStarts.some((word) => cursor.isKeyword(word)) ||
		(cursor.isSymbol('(') && queryFunctions.has(name.toLowerCase()));
	const query: Expression | null = canBeQuery ? cursor.attempt(() => parseQueryArgument(cursor)) : null;

	if (query) {
		const alternative: Expression[] = cursor.takeKeyword('ELSE') ? [parseExpression(cursor)] : [];

		cursor.expectSymbol(')');

		return [query, ...alternative];
	}

	const items: Expression[] = [];
	const separators: readonly string[] = argumentKeywords.get(name.toLowerCase()) ?? [];

	if (name.toLowerCase() === 'trim') {
		cursor.takeAnyKeyword(trimSides);
	}

	const isQualified: boolean =
		(cursor.isKeyword('DISTINCT') || cursor.isKeyword('ALL')) && !cursor.isSymbol(',', 1) && !cursor.isSymbol(')', 1);

	if (isQualified) {
		cursor.advance();
	}

	while (!cursor.isSymbol(')')) {
		items.push(
			parseItemOrSkip(
				cursor,
				() => parseArgument(cursor),
				() => separators.some((word) => cursor.isKeyword(word)),
			),
		);

		if (!cursor.takeSymbol(',') && !cursor.takeAnyKeyword(separators)) {
			break;
		}
	}

	cursor.expectSymbol(')');

	return items;
}

function parseQueryArgument(cursor: Cursor): Expression {
	const start: number = cursor.position;
	const query: Query = parseQuery(cursor);

	if (!cursor.isSymbol(')') && !cursor.isKeyword('ELSE')) {
		fail();
	}

	return { kind: 'subquery', query, ...cursor.rangeFrom(start) };
}

function parseArgument(cursor: Cursor): Expression {
	const start: number = cursor.position;

	if (cursor.isKeyword('SETTINGS') && cursor.isName(1) && cursor.isSymbol('=', 2)) {
		cursor.advance();

		return { kind: 'settings', settings: parseSettings(cursor), ...cursor.rangeFrom(start) };
	}

	if (cursor.takeSymbol('->')) {
		return parseExpression(cursor);
	}

	return parseExpression(cursor, 'explicit');
}

function parseFilter(cursor: Cursor): Expression {
	cursor.advance(2);
	cursor.expectKeyword('WHERE');

	const condition: Expression = parseExpression(cursor);

	cursor.expectSymbol(')');

	return condition;
}

export function parseWindow(cursor: Cursor): WindowDefinition {
	const start: number = cursor.position;
	const expressions: Expression[] = [];
	const isClause = (): boolean =>
		cursor.isKeyword('PARTITION BY') || cursor.isKeyword('ORDER BY') || cursor.isSymbol(')') || isFrame();
	const isFrame = (): boolean => ['ROWS', 'RANGE', 'GROUPS'].some((word) => cursor.isKeyword(word));

	cursor.expectSymbol('(');

	if (!isClause()) {
		cursor.expectName();
	}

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

	return { kind: 'window', expressions, ...cursor.rangeFrom(start) };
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

	return { kind: 'literal', text: cursor.sql.slice(range.start, range.end), ...range };
}

function createCall(
	name: string,
	nameRange: SourceRange,
	args: Expression[],
	range: SourceRange,
	isOperator: boolean,
): FunctionCall {
	return {
		kind: 'function',
		name,
		nameRange,
		isOperator,
		parameters: null,
		arguments: args,
		filter: null,
		window: null,
		...range,
	};
}
