/**
 * Finds the columns that an expression is made from.
 *
 *   lower(name)                         name, derive
 *   sum(price * count)                  price and count, aggregate
 *   rank() OVER (ORDER BY price)        price, aggregate
 *   dictGet('shop.countries', 'name', country_id)    country_id, and the column `name` of the dictionary
 *   (SELECT max(price) FROM shop.goods)              price of shop.goods
 *   id IN goods                         id, and all columns of `goods`: a table, or a name from FROM or WITH
 *   arrayMap(x -> x + rate, prices)     rate and prices, but not x
 *   count(*), EXISTS (SELECT * ...)     nothing: only the number of rows matters
 *
 * timeAttribute() and windowStart() of a STREAM come from the column of its WATERMARK. We do not follow them: a gap.
 *
 * arrayJoin(tags) repeats the row for every tag, so `tags` is also an influence. unnest is another name for it.
 *
 * A result is kept in the SELECT or the lambda where the expression is resolved. Without that, the work doubles with
 * every alias that is used twice: WITH a + a AS b, b + b AS c, c + c AS d ...
 *
 * `outerArguments` hide a gap, see lambdas.ts, so a result is kept with them. It is used again only where all of them are
 * hidden too.
 *
 * Some queries still take too long, because an alias means something else in every subquery and in every lambda that calls
 * it. After `maxSteps` expressions the rest is not resolved: a gap.
 */
import { textOf, type Expression, type FunctionCall, type Name, type WindowDefinition } from '@/app/schema/parser';
import { findTableArgumentRule, readTableArgument, type TableArgument } from '@/app/schema/tableArguments';
import { isAggregateFunction } from './aggregates';
import { findCommonTable } from './commonTables';
import {
	addGap,
	scopeAround,
	type Context,
	type Environment,
	type Relation,
	type Resolved,
	type Scope,
} from './context';
import { explainNames } from './explanations';
import { findName, readParts, resolveIdentifier } from './identifiers';
import { addInfluences } from './influences';
import { expandMatcher } from './items';
import { enterLambda, findNamedLambda, isLambda, type LambdaCall } from './lambdas';
import { resolveQuery } from './queries';
import { mergeSources, strengthen } from './sources';
import type { CatalogColumn, ColumnSource, OutputColumn } from './types';

const streamTimeFunctions: ReadonlySet<string> = new Set(['timeAttribute', 'rowTime', 'windowStart', 'windowEnd']);
const setFunctionRegex = /^(?:global)?(?:not)?(?:null)?in(?:ignoreset)?$/i;
const lookupFunctionRegex = /^(?:dictGet(?!Hierarchy|Children|Descendants)|joinGet)/;

export function evaluate(context: Context, expression: Expression, environment: Environment): ColumnSource[] {
	const { scope, lambdas, outerArguments, resolving }: Environment = environment;
	const { resolved }: Pick<Scope, 'resolved'> = lambdas[0] ?? scope;
	const canKeep = !resolving.has(expression);
	const known: Resolved | undefined = canKeep ? resolved.get(expression) : undefined;

	if (known && [...known.outerArguments].every((name) => outerArguments.has(name))) {
		return known.sources;
	}

	if (context.steps >= context.maxSteps) {
		addGap(context, 'too-complex', String(context.maxSteps));

		return [];
	}

	context.steps += 1;

	const sources: ColumnSource[] = evaluateNew(
		context,
		expression,
		expression.alias ? { ...environment, resolving: new Set([...resolving, expression]) } : environment,
	);

	if (canKeep) {
		resolved.set(expression, {
			sources,
			outerArguments: known
				? new Set([...known.outerArguments].filter((name) => outerArguments.has(name)))
				: outerArguments,
		});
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

	if (!isLambda(expression)) {
		listParts(expression).forEach((part) => collectAliases(part, aliases));
	}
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
				resolveQuery(context, expression.query, scopeAround(environment)).flatMap(({ sources }) => sources),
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

	if (isLambda(call)) {
		return evaluate(context, call.arguments[1], enterLambda(call, environment));
	}

	if (call.name.toLowerCase() === 'exists' && args[0]?.kind === 'subquery') {
		resolveQuery(context, args[0].query, scopeAround(environment));

		return [];
	}

	const { scope, resolving }: Environment = environment;
	const namedLambda: LambdaCall | null = findNamedLambda(call.name, environment);

	if (namedLambda && !resolving.has(namedLambda)) {
		return strengthen(
			evaluateAll(context, [...args, namedLambda], environment),
			hasAggregate(namedLambda) ? 'aggregate' : 'derive',
		);
	}

	if (isStreamTime(call)) {
		addGap(context, 'unsupported', textOf(context.sql, call));
	}

	const set: ColumnSource[] | null = findSetSources(context, call, environment);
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
		...(set ?? []),
	];

	if (isArrayJoin(call)) {
		addInfluences(context, sources, 'multiply', {
			clause: null,
			range: { start: call.start, end: call.end },
			...explainNames(call, environment),
		});
	}

	return strengthen(sources, call.window || isAggregateFunction(call.name) ? 'aggregate' : 'derive');
}

function isStreamTime({ name, arguments: args }: FunctionCall): boolean {
	return streamTimeFunctions.has(name) && args?.length === 0;
}

function isArrayJoin({ name }: FunctionCall): boolean {
	return name === 'arrayJoin' || name.toLowerCase() === 'unnest';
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

function findSetSources(
	context: Context,
	{ name, arguments: args }: FunctionCall,
	environment: Environment,
): ColumnSource[] | null {
	const set: Expression | undefined = args?.[1];

	if (
		!setFunctionRegex.test(name) ||
		set?.kind !== 'identifier' ||
		set.parts.length > 2 ||
		findName(set, environment) !== null
	) {
		return null;
	}

	const { scope }: Environment = environment;
	const parts: string[] = readParts(set);
	const isWord: boolean = parts.length === 1;
	const relation: Relation | undefined = isWord
		? scope.relations.find((joined) => joined.relation.names.includes(parts[0]))?.relation
		: undefined;

	if (relation?.hasUnknownColumns) {
		return null;
	}

	const columns: readonly OutputColumn[] | null =
		relation?.columns.filter(({ isInAsterisk }) => isInAsterisk) ??
		(isWord ? findCommonTable(context, parts[0], scope) : null);

	if (columns) {
		return strengthen(
			columns.flatMap(({ sources }) => sources),
			'derive',
		);
	}

	const table: string = isWord ? `${context.databases.table}.${parts[0]}` : parts.join('.');
	const known: readonly CatalogColumn[] | null = context.catalog(table);

	return known && listTableSources(table, known);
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
