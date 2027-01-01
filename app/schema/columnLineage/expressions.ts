/**
 * Finds the columns that an expression is made from.
 *
 *   lower(name)                         name, derive
 *   sum(price * count)                  price and count, aggregate
 *   rank() OVER (ORDER BY price)        price, aggregate
 *   dictGet('shop.countries', 'name', country_id)    country_id, and the column `name` of the dictionary
 *   dictGet(shop.countries, 'name', country_id)      the same: the first argument is a table or an alias, never a column
 *   (SELECT max(price) FROM shop.goods)              price of shop.goods
 *   id IN goods                         id, and all columns of `goods`: a table, or a name from FROM or WITH
 *   arrayMap(x -> x + rate, prices)     rate and prices, but not x
 *   arrayMap(lower, names)              names: `lower` is a function here, see lambdas.ts
 *   count(*), EXISTS (SELECT * ...)     nothing: only the number of rows matters
 *
 * timeAttribute() and windowStart() of a STREAM come from the column of its WATERMARK. We do not follow them: a gap.
 *
 * Some arguments only choose the value, such as `paid` in if(paid, price, 0), the key of dictGet, a FILTER or the ORDER BY of
 * a window. They are sources with `onlyChooses`, unless the same column also gives the value: if(price > 0, price, 0).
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
import {
	textOf,
	type Expression,
	type FunctionCall,
	type Identifier,
	type Name,
	type WindowDefinition,
} from '@/app/schema/parser';
import type { ArgumentUse } from '@/app/schema/names';
import { resolveArgument } from '@/app/schema/references';
import { isLambda, listLambdaArguments, listParts, type LambdaCall } from '@/app/schema/rules/expressions';
import {
	isAggregateFunction,
	readCall,
	type CallReading,
	type LookupRole,
	type LookupRule,
} from '@/app/schema/rules/functions';
import { isLookup } from '@/app/schema/rules/possibleTables';
import { findCommonTable } from './commonTables';
import {
	addGap,
	addSetMeaning,
	addTableMention,
	closeAllScopes,
	findArgumentUse,
	scopeAround,
	type Context,
	type Environment,
	type Relation,
	type Resolved,
	type Scope,
} from './context';
import { explainNames } from './explanations';
import { findName, hasKnownTable, type FoundName, readParts, resolveIdentifier } from './identifiers';
import { addInfluences } from './influences';
import { expandMatcher } from './items';
import { enterFunction, enterLambda, findNamedLambda } from './lambdas';
import { resolveQuery } from './queries';
import { mergeSources, strengthen, toChoosing } from './sources';
import type { CatalogColumn, ColumnSource, OutputColumn } from './types';
import { listAsteriskColumns } from './visibleColumns';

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
	return listKeys(expression, []);
}

function listKeys(expression: Expression, lambdaArguments: readonly string[]): Expression[] {
	if (isLambda(expression)) {
		return listKeys(expression.arguments[1], [...lambdaArguments, ...listLambdaArguments(expression)]);
	}

	const isNeverKey = (part: Expression): boolean =>
		(part.kind === 'function' && (part.window !== null || isAggregateFunction(part.name))) ||
		(part.kind === 'identifier' && lambdaArguments.includes(part.parts[0].text));
	const hasNeverKey = (part: Expression): boolean => isNeverKey(part) || listParts(part).some(hasNeverKey);

	if (isNeverKey(expression)) {
		return [];
	}

	return hasNeverKey(expression)
		? listParts(expression).flatMap((part) => listKeys(part, lambdaArguments))
		: [expression];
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
	if (isLambda(call)) {
		return evaluate(context, call.arguments[1], enterLambda(call, environment));
	}

	const reading: CallReading = readCall(call);

	if (reading.countedQuery) {
		resolveQuery(context, reading.countedQuery, scopeAround(environment));

		return [];
	}

	const { scope, resolving }: Environment = environment;
	const namedLambda: LambdaCall | null = findNamedLambda(call.name, environment);

	if (namedLambda && !resolving.has(namedLambda)) {
		return strengthen(
			evaluateAll(context, [...(call.arguments ?? []), namedLambda], environment),
			hasAggregate(namedLambda) ? 'aggregate' : 'derive',
		);
	}

	if (reading.isStreamTime) {
		addGap(context, 'unsupported', textOf(context.sql, call));
	}

	const environmentOf = (value: Expression): Environment =>
		value === reading.setQuery
			? { ...environment, scope: closeAllScopes(scope) }
			: reading.functions.includes(value)
				? enterFunction(value, environment)
				: environment;
	const evaluateValues = (values: readonly Expression[]): ColumnSource[] =>
		mergeSources(values.flatMap((value) => evaluate(context, value, environmentOf(value))));
	const setSources: ColumnSource[] | null = reading.set && findSetSources(context, reading.set, environment);
	const sources: ColumnSource[] = [
		...evaluateValues([
			...(call.parameters ?? []),
			...reading.values.filter((value) => !reading.choosers.includes(value)),
			...(reading.set && !setSources ? [reading.set] : []),
		]),
		...findLookupSources(context, call, reading),
		...(setSources ?? []),
		...toChoosing(
			evaluateValues([
				...reading.choosers,
				...(call.filter ? [call.filter] : []),
				...listWindowExpressions(call.window, scope),
			]),
		),
	];

	if (reading.multipliesRows) {
		addInfluences(context, sources, 'multiply', {
			clause: null,
			range: { start: call.start, end: call.end },
			...explainNames(call, environment),
		});
	}

	return strengthen(sources, call.window || isAggregateFunction(call.name) ? 'aggregate' : 'derive');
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

function findSetSources(context: Context, set: Identifier, environment: Environment): ColumnSource[] | null {
	const { scope }: Environment = environment;
	const name: FoundName | null = findName(set, environment);

	if (name) {
		const isOuterName: boolean =
			name.kind === 'hidden' ||
			(name.kind === 'columns' && !scope.relations.some(({ relation }) => relation === name.relation));

		addSetMeaning(context, set, isOuterName ? 'unknown' : 'local');

		return null;
	}

	const parts: string[] = readParts(set);
	const isWord: boolean = parts.length === 1;
	const relation: Relation | undefined = isWord
		? scope.relations.find((joined) => joined.relation.names.includes(parts[0]))?.relation
		: undefined;

	if (relation) {
		addTableMention(context, set, relation, parts.length);
	}

	if (relation?.hasUnknownColumns) {
		addSetMeaning(context, set, 'local');

		return null;
	}

	const columns: readonly OutputColumn[] | null =
		(relation && listAsteriskColumns(relation.columns)) ??
		(isWord ? findCommonTable(context, parts[0], closeAllScopes(scope)) : null);

	if (columns) {
		addSetMeaning(context, set, 'local');

		return strengthen(
			columns.flatMap(({ sources }) => sources),
			'derive',
		);
	}

	addSetMeaning(context, set, hasKnownTable(set, environment) ? 'unknown' : 'table');

	const table: string = isWord ? `${context.databases.table}.${parts[0]}` : parts.join('.');
	const known: readonly CatalogColumn[] | null = context.catalog(table);

	return known && listTableSources(table, known);
}

function listTableSources(table: string, columns: readonly CatalogColumn[]): ColumnSource[] {
	return listAsteriskColumns(columns).map(({ name }) => ({ table, column: name, transform: 'derive' }));
}

function findLookupSources(
	context: Context,
	call: FunctionCall,
	{ tableName, tableColumns, lookup }: CallReading,
): ColumnSource[] {
	const use: ArgumentUse | null = isLookup(call) ? findArgumentUse(context, tableName) : null;

	if (!use) {
		return [];
	}

	if (use.kind === 'computed-name') {
		addGap(context, 'computed-name', textOf(context.sql, use.node), {
			reads: [
				{
					call: use.call,
					columns: !lookup || tableColumns?.length === 0 ? null : new Set(tableColumns),
					lookupRoles: (['key', 'parent'] as const).filter((role) => lookup?.[role]),
				},
			],
		});

		return [];
	}

	const { node }: typeof use = use;
	const { dictionary, joinTable } = context.databases;
	const databases: readonly (string | null)[] = use.kind === 'join-table' ? joinTable : [dictionary];
	const candidates: string[] = databases.map((database) =>
		database || node.database ? resolveArgument(node, database ?? '') : `${node.table}`,
	);
	const table: string | undefined = candidates.find((name) => context.catalog(name));
	const columns: readonly CatalogColumn[] | null = table ? context.catalog(table) : null;

	if (!table || !columns) {
		addGap(context, 'missing-table', candidates[0] ?? textOf(context.sql, node));

		return [];
	}

	const compose = (column: string, part: LookupRule[LookupRole]): ColumnSource => ({
		table,
		column,
		transform: 'derive',
		...(part === 'chooser' && { onlyChooses: true }),
	});
	const sources: ColumnSource[] = [
		...(tableColumns ?? []).map((column) => compose(column, lookup?.named)),
		...columns.flatMap(({ name, lookupRole }) =>
			lookupRole && lookup?.[lookupRole] ? [compose(name, lookup[lookupRole])] : [],
		),
	];

	if (!lookup || tableColumns?.length === 0) {
		addGap(context, 'unsupported', textOf(context.sql, call), {
			columns: columns
				.filter(({ name }) => !sources.some(({ column }) => column === name))
				.map(({ name }) => ({ table, column: name })),
		});
	}

	return sources;
}
