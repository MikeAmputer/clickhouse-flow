/**
 * Operators and their priorities, after src/Parsers/ExpressionListParsers.cpp of ClickHouse
 * (Copyright 2016-2026 ClickHouse, Inc., Apache License 2.0). A higher number is stronger: a + b * c is a + (b * c).
 *
 *   ->                          1     || (concat)                 10
 *   ? :                         2     + -                         11
 *   OR                          3     * / % MOD DIV               12
 *   AND                         4     AT TIME ZONE, AT LOCAL      13
 *   NOT                         5     - (one operand)             13
 *   IS NULL, IS DISTINCT FROM   6     . [ ] ::                    14
 *   BETWEEN                     7
 *   |                           8
 *   = < > LIKE IN ~ REGEXP      9
 */

import type { Cursor } from './Cursor';
import type { Token } from './lexer';

type OperatorKind = 'binary' | 'merged' | 'postfix' | 'lambda' | 'ternary' | 'between' | 'cast' | 'element' | 'member';

export type Operator = {
	phrase: string;
	name: string;
	priority: number;
	kind: OperatorKind;
};

export const notPriority = 5;
const betweenPriority = 7;
export const comparisonPriority = 9;
export const negatePriority = 13;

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
	...listOperators('binary', comparisonPriority, [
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

export function findOperator(cursor: Cursor): Operator | null {
	const { kind, text, keyword }: Token = cursor.current;

	if (kind !== 'word' && kind !== 'symbol') {
		return null;
	}

	const candidates: Operator[] = operatorsByStart.get(kind === 'word' ? keyword : text) ?? [];

	return candidates.find(({ phrase }) => kind === 'symbol' || cursor.isKeyword(phrase)) ?? null;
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
