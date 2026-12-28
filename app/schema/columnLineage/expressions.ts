/**
 * Finds the columns that an expression is made from.
 *
 *   lower(name)                         name, derive
 *   sum(price * count)                  price and count, aggregate
 *   rank() OVER (ORDER BY price)        price, aggregate
 *   dictGet('shop.countries', 'name', country_id)    country_id, and the column `name` of the dictionary
 *   (SELECT max(price) FROM shop.goods)              price of shop.goods
 *   arrayMap(x -> x + rate, prices)     rate and prices, but not x
 *   count(*), EXISTS (SELECT * ...)     nothing: only the number of rows matters
 *
 * The result does not depend on the place of an expression in its SELECT, so it is kept in the scope. Inside a lambda
 * it does, because a name may be an argument there.
 */
import { textOf, type Expression, type FunctionCall, type Name, type WindowDefinition } from '@/app/schema/parser';
import { findTableArgumentRule, readTableArgument, type TableArgument } from '@/app/schema/tableArguments';
import { isAggregateFunction } from './aggregates';
import { findCommonTable } from './commonTables';
import { addGap, listScopes, type Context, type Environment, type Scope } from './context';
import { readParts, resolveIdentifier } from './identifiers';
import { expandMatcher } from './items';
import { resolveQuery } from './queries';
import { mergeSources, strengthen } from './sources';
import type { CatalogColumn, ColumnSource } from './types';

const setFunctionRegex = /^(?:global)?(?:not)?(?:null)?in(?:ignoreset)?$/i;
const lookupFunctionRegex = /^(?:dictGet(?!Hierarchy|Children|Descendants)|joinGet)/;

export function evaluate(context: Context, expression: Expression, environment: Environment): ColumnSource[] {
	const { scope, lambdaArguments, resolving }: Environment = environment;
	const canKeep: boolean = lambdaArguments.size === 0 && !resolving.has(expression);
	const known: ColumnSource[] | undefined = canKeep ? scope.resolved.get(expression) : undefined;

	if (known) {
		return known;
	}

	const sources: ColumnSource[] = evaluateNew(
		context,
		expression,
		expression.alias ? { ...environment, resolving: new Set([...resolving, expression]) } : environment,
	);

	if (canKeep) {
		scope.resolved.set(expression, sources);
	}

	return sources;
}

export function evaluateAll(
	context: Context,
	expressions: readonly Expression[],
	environment: Environment,
): ColumnSource[] {
	return mergeSources(expressions.flatMap((item) => evaluate(context, item, environment)));
}

export function collectAliases(expression: Expression, aliases: Map<string, Expression>): void {
	if (expression.alias && !aliases.has(expression.alias.text)) {
		aliases.set(expression.alias.text, expression);
	}

	listParts(expression).forEach((part) => collectAliases(part, aliases));
}

export function hasAggregate(expression: Expression): boolean {
	return (
		(expression.kind === 'function' && !expression.window && isAggregateFunction(expression.name)) ||
		listParts(expression).some(hasAggregate)
	);
}

export function listGroupKeys(expression: Expression): Expression[] {
	if (!hasAggregate(expression)) {
		return [expression];
	}

	return expression.kind === 'function' && isAggregateFunction(expression.name)
		? []
		: listParts(expression).flatMap(listGroupKeys);
}

function listParts(expression: Expression): Expression[] {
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

function evaluateNew(context: Context, expression: Expression, environment: Environment): ColumnSource[] {
	switch (expression.kind) {
		case 'string':
		case 'literal':
		case 'settings':
			return [];
		case 'identifier':
			return resolveIdentifier(context, expression, environment);
		case 'cast':
			return strengthen(evaluate(context, expression.value, environment), 'derive');
		case 'subquery':
			return strengthen(
				resolveQuery(context, expression.query, environment.scope).flatMap(({ sources }) => sources),
				'derive',
			);
		case 'columns':
			return strengthen(
				expandMatcher(context, expression, environment).flatMap(({ sources }) => sources),
				'derive',
			);
		case 'unreadable':
			addGap(context, 'unreadable', textOf(context.sql, expression));

			return strengthen(evaluateAll(context, expression.parts, environment), 'derive');
		case 'function':
			return evaluateCall(context, expression, environment);
	}
}

function evaluateCall(context: Context, call: FunctionCall, environment: Environment): ColumnSource[] {
	const isCount: boolean = call.name.toLowerCase() === 'count';
	const args: Expression[] = (call.arguments ?? []).filter(({ kind }) => !isCount || kind !== 'columns');

	if (call.name === 'lambda' && args.length === 2) {
		return evaluate(context, args[1], {
			...environment,
			lambdaArguments: new Set([...environment.lambdaArguments, ...listLambdaArguments(args[0])]),
		});
	}

	if (call.name.toLowerCase() === 'exists' && args[0]?.kind === 'subquery') {
		resolveQuery(context, args[0].query, environment.scope);

		return [];
	}

	const { scope }: Environment = environment;
	const namedLambda: Expression | undefined = listScopes(scope).flatMap(
		({ aliases }) => aliases.get(call.name) ?? [],
	)[0];

	if (namedLambda?.kind === 'function' && namedLambda.name === 'lambda') {
		return strengthen(
			evaluateAll(context, [...args, namedLambda], environment),
			hasAggregate(namedLambda) ? 'aggregate' : 'derive',
		);
	}

	const set: string | null = findSetTable(context, call, scope);
	const sources: ColumnSource[] = [
		...evaluateAll(
			context,
			[
				...(call.parameters ?? []),
				...(set ? args.filter((_, index) => index !== 1) : args),
				...(call.filter ? [call.filter] : []),
				...listWindowExpressions(call.window, scope),
			],
			environment,
		),
		...evaluateLookup(context, call),
		...(set ? listTableSources(set, context.catalog(set) ?? []) : []),
	];

	return strengthen(sources, call.window || isAggregateFunction(call.name) ? 'aggregate' : 'derive');
}

function listLambdaArguments(argument: Expression): string[] {
	switch (argument.kind) {
		case 'identifier':
			return [argument.parts[0].text];
		case 'function':
			return (argument.arguments ?? []).flatMap(listLambdaArguments);
		default:
			return [];
	}
}

function listWindowExpressions(window: WindowDefinition | Name | null, scope: Scope): Expression[] {
	if (!window) {
		return [];
	}

	if (!('kind' in window)) {
		return listWindowExpressions(scope.windows.get(window.text) ?? null, scope);
	}

	const parent: WindowDefinition | undefined = window.parent ? scope.windows.get(window.parent.text) : undefined;

	return [...(parent && parent !== window ? listWindowExpressions(parent, scope) : []), ...window.expressions];
}

function findSetTable(context: Context, { name, arguments: args }: FunctionCall, scope: Scope): string | null {
	const set: Expression | undefined = args?.[1];

	if (!setFunctionRegex.test(name) || set?.kind !== 'identifier' || set.parts.length > 2) {
		return null;
	}

	const parts: string[] = readParts(set);
	const isAlias: boolean = scope.relations.some(({ relation: { names } }) => names.includes(parts[0]));
	const isCommonTable: boolean = parts.length === 1 && findCommonTable(context, parts[0], scope) !== null;
	const table: string = parts.length === 2 ? parts.join('.') : `${context.databases.table}.${parts[0]}`;

	return !isAlias && !isCommonTable && context.catalog(table) ? table : null;
}

function listTableSources(table: string, columns: readonly CatalogColumn[]): ColumnSource[] {
	return columns
		.filter(({ isInAsterisk }) => isInAsterisk)
		.map(({ name }) => ({ table, column: name, transform: 'derive' }));
}

function evaluateLookup(context: Context, call: FunctionCall): ColumnSource[] {
	const rule = findTableArgumentRule(call.name);
	const argument: TableArgument | null =
		rule && lookupFunctionRegex.test(call.name) ? readTableArgument(call, rule) : null;

	if (!argument) {
		return [];
	}

	const { dictionary, joinTable } = context.databases;
	const databases: readonly (string | null)[] = argument.database
		? [argument.database]
		: rule?.kind === 'join-table'
			? joinTable
			: [dictionary];
	const candidates: string[] = databases.map((database) => (database ? `${database}.` : '') + argument.table);
	const table: string | undefined = candidates.find((name) => context.catalog(name));
	const columns: string[] = readAttributes(call.arguments?.[1]);

	if (!table) {
		addGap(context, 'missing-table', candidates[0] ?? textOf(context.sql, argument));

		return [];
	}

	if (columns.length === 0) {
		addGap(context, 'unsupported', textOf(context.sql, call));
	}

	return columns.map((column) => ({ table, column, transform: 'derive' }));
}

function readAttributes(attributes: Expression | undefined): string[] {
	switch (attributes?.kind) {
		case 'string':
			return [attributes.value];
		case 'function':
			return attributes.name === 'tuple' ? (attributes.arguments ?? []).flatMap(readAttributes) : [];
		default:
			return [];
	}
}
