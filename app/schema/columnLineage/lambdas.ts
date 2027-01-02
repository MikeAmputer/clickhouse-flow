/**
 * Lambdas, and which names are visible in them.
 *
 * A lambda is a level of its own, inside its SELECT. Its arguments and the aliases of its body are visible only there:
 *
 *   arrayMap(x -> (x * 2 AS d) + d, prices), id AS d      the `d` of the lambda is not the output column `d`
 *
 * Inside one SELECT, an alias sees the names of the place where it is written, not of the place where it is used. Here
 * `id` in `a` is the column, and not the argument:
 *
 *   id + 1 AS a, arrayMap(id -> id + a, prices)
 *
 * But if nothing else has that name, it does mean the argument. `outerArguments` of an Environment are such names:
 *
 *   WITH t = 'a' AS isFirst SELECT arrayFilter(t -> isFirst, tags)
 *
 * This follows hideLambdaArgumentsShadowingAliasExpression in src/Analyzer/Resolve/QueryAnalyzer.cpp. Older versions of
 * ClickHouse take the argument in both cases.
 *
 * An argument that is a function may also be written without `->`. `_` and `_1` are then the arguments of a lambda:
 *
 *   arrayMap(lower, names)            x -> lower(x)
 *   arrayMap(plus(_, id), prices)     x -> plus(x, id)
 *   arrayMap(negate | abs, prices)    x -> abs(negate(x))
 *
 * An alias or a column with such a name comes first, as in resolveFunction.cpp. If the columns are not known, it is a
 * function, because ClickHouse refuses a query that passes a column there.
 */
import type { Expression, Identifier } from '@/app/schema/parser';
import { isLambda, listLambdaArguments, listParts, type LambdaCall } from '@/app/schema/rules/expressions';
import { listScopes, type Environment } from './context';
import { collectAliases } from './expressions';
import { findName, type FoundName } from './identifiers';

const placeholderRegex = /^_([1-9]\d*)?$/;

export function enterLambda(lambda: LambdaCall, environment: Environment): Environment {
	const [, body]: Expression[] = lambda.arguments;
	const aliases: Map<string, Expression> = new Map();

	collectAliases(body, aliases);

	return {
		...environment,
		lambdas: [
			{ arguments: new Set(listLambdaArguments(lambda)), aliases, resolved: new Map() },
			...environment.lambdas,
		],
	};
}

export function enterFunction(value: Expression, environment: Environment): Environment {
	const isFree = (name: Identifier): boolean => {
		const found: FoundName | null = findName(name, environment);

		return !found || found.kind === 'hidden';
	};
	const names: Identifier[] =
		value.kind === 'identifier' && value.parts.length === 1 ? [value] : isLambda(value) ? [] : listPlaceholders(value);
	const free: string[] = names.filter(isFree).map(({ parts }) => parts[0].text);

	return free.length === 0
		? environment
		: {
				...environment,
				lambdas: [{ arguments: new Set(free), aliases: new Map(), resolved: new Map() }, ...environment.lambdas],
			};
}

export function leaveLambdas(environment: Environment, count: number): Environment {
	const left: string[] = environment.lambdas.slice(0, count).flatMap((lambda) => [...lambda.arguments]);

	return {
		...environment,
		lambdas: environment.lambdas.slice(count),
		outerArguments: new Set([...environment.outerArguments, ...left]),
	};
}

export function findNamedLambda(name: string, { scope, lambdas }: Environment): LambdaCall | null {
	const found: Expression | undefined = [...lambdas, ...listScopes(scope)].flatMap(
		({ aliases }) => aliases.get(name) ?? [],
	)[0];

	return isLambda(found) ? found : null;
}

function listPlaceholders(expression: Expression): Identifier[] {
	return expression.kind === 'identifier'
		? placeholderRegex.test(expression.parts[0].text)
			? [expression]
			: []
		: listParts(expression).flatMap(listPlaceholders);
}
