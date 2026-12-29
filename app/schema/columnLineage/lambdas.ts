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
 */
import type { Expression, FunctionCall } from '@/app/schema/parser';
import { listScopes, type Environment } from './context';
import { collectAliases } from './expressions';

export type LambdaCall = FunctionCall & { arguments: Expression[] };

export function isLambda(expression: Expression | undefined): expression is LambdaCall {
	return expression?.kind === 'function' && expression.name === 'lambda' && expression.arguments?.length === 2;
}

export function enterLambda({ arguments: [names, body] }: LambdaCall, environment: Environment): Environment {
	const aliases: Map<string, Expression> = new Map();

	collectAliases(body, aliases);

	return {
		...environment,
		lambdas: [{ arguments: new Set(listArguments(names)), aliases, resolved: new Map() }, ...environment.lambdas],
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

function listArguments(names: Expression): string[] {
	switch (names.kind) {
		case 'identifier':
			return [names.parts[0].text];
		case 'function':
			return (names.arguments ?? []).flatMap(listArguments);
		default:
			return [];
	}
}
