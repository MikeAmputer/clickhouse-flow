/**
 * How to read the expressions that the parser writes as calls, but that are not normal functions:
 *
 *   x -> x + 1                     lambda(x, x + 1)
 *   (x, y) -> x + y                lambda(tuple(x, y), x + y)
 *   a > 1 AND b > 2                and(a > 1, b > 2)
 *   ('title', 'code')              tuple('title', 'code')
 *   [1, 2]                         array(1, 2)
 *   min_time = 1                   equals(min_time, 1), as an argument with a name
 *
 * functions.ts has the rules for functions, engines.ts for engines. No other file decides how to read a call by its name.
 */
import type { Expression, FunctionCall } from '@/app/schema/parser';

export type LambdaCall = FunctionCall & { arguments: Expression[] };

export function isLambda(expression: Expression | undefined): expression is LambdaCall {
	return expression?.kind === 'function' && expression.name === 'lambda' && expression.arguments?.length === 2;
}

export function listLambdaArguments({ arguments: [names] }: LambdaCall): string[] {
	return readArgumentNames(names);
}

export function splitAnd(expression: Expression): Expression[] {
	return expression.kind === 'function' && expression.name === 'and' && !expression.alias && expression.arguments
		? expression.arguments.flatMap(splitAnd)
		: [expression];
}

export function readStrings(expression: Expression | undefined): string[] {
	switch (expression?.kind) {
		case 'string':
			return [expression.value];
		case 'function':
			return expression.name === 'tuple' ? (expression.arguments ?? []).flatMap(readStrings) : [];
		default:
			return [];
	}
}

export function isArray(expression: Expression): boolean {
	return expression.kind === 'cast'
		? isArray(expression.value) || expression.type.name === 'Array'
		: expression.kind === 'function' && expression.name === 'array';
}

export function isNamedArgument(argument: Expression): boolean {
	return (
		argument.kind === 'settings' ||
		(argument.kind === 'function' && argument.name === 'equals' && argument.arguments?.[0]?.kind === 'identifier')
	);
}

export function listParts(expression: Expression): Expression[] {
	switch (expression.kind) {
		case 'function':
			return [...(expression.parameters ?? []), ...(expression.arguments ?? [])];
		case 'cast':
			return [expression.value];
		case 'unreadable':
			return expression.parts;
		case 'columns':
			return expression.transformers.flatMap(({ kind, expressions }) => (kind === 'REPLACE' ? expressions : []));
		default:
			return [];
	}
}

function readArgumentNames(names: Expression): string[] {
	switch (names.kind) {
		case 'identifier':
			return [names.parts[0].text];
		case 'function':
			return (names.arguments ?? []).flatMap(readArgumentNames);
		default:
			return [];
	}
}
