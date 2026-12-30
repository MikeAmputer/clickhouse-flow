/**
 * Column lineage of one query or expression: which columns its output is made from. Other code imports only from this
 * folder's index. columnEdges.ts uses it for a whole schema.
 *
 *   SELECT id, sum(amount) AS total FROM shop.orders WHERE status = 'paid' GROUP BY id
 *
 *   columns       id      from shop.orders.id, copy
 *                 total   from shop.orders.amount, aggregate
 *   influences    shop.orders.status, filter
 *                 shop.orders.id, group
 *
 * `resolveConditionColumns` finds the influences of the WHERE of a dictionary, which has no query around it.
 *
 * `resolveQueryNames` and `resolveConditionNames` return only what the names mean. `tableMentions` are the places where a
 * condition writes the name of its table: `orders` in orders.id > 1. A name is left out if the table also has a column
 * `orders`: if that is a Tuple with an element `id`, ClickHouse takes the element, and we do not know the types.
 *
 * It follows the name rules of the analyzer of ClickHouse with its default settings, and is compared with a real server
 * by dev/tests/columnLineage. What it cannot follow is listed in `gaps`: it never guesses.
 */
import { findExpressionNames, findQueryNames, type NameUse } from '@/app/schema/names';
import type { Expression, Query } from '@/app/schema/parser';
import { createContext, createEnvironment, createScope, type Context, type Relation, type Scope } from './context';
import { collectAliases, evaluate, evaluateAll } from './expressions';
import { addCondition } from './influences';
import { resolveQuery } from './queries';
import { createTableRelation } from './relations';
import type {
	Catalog,
	ColumnSource,
	ExpressionLineage,
	NameDatabases,
	OutputColumn,
	QueryLineage,
	ResolvedNames,
} from './types';

export { readComputedKind } from './visibleColumns';
export type * from './types';

type ConditionScope = {
	scope: Scope;
	relation: Relation;
};

export function resolveQueryColumns(
	sql: string,
	query: Query,
	catalog: Catalog,
	databases: NameDatabases,
	maxSteps = Infinity,
): QueryLineage {
	const context: Context = createContext(sql, findQueryNames(query), catalog, databases, maxSteps);
	const columns: OutputColumn[] = resolveQuery(context, query, null);

	return { columns, influences: [...context.influences.values()], gaps: [...context.gaps.values()] };
}

export function resolveExpressionColumns(
	sql: string,
	expression: Expression,
	table: string,
	catalog: Catalog,
	databases: NameDatabases,
	maxSteps = Infinity,
): ExpressionLineage {
	const context: Context = createContext(sql, findExpressionNames([expression]), catalog, databases, maxSteps);
	const scope: Scope = createScope(null);

	scope.relations.push({ relation: createTableRelation(context, table, null), side: 'left', using: [] });

	const sources: ColumnSource[] = evaluate(context, expression, createEnvironment(scope));

	return { sources, gaps: [...context.gaps.values()] };
}

export function resolveConditionColumns(
	sql: string,
	conditions: readonly Expression[],
	table: string,
	catalog: Catalog,
	databases: NameDatabases,
	maxSteps = Infinity,
): Pick<QueryLineage, 'influences' | 'gaps'> {
	const context: Context = createContext(sql, findExpressionNames(conditions, table), catalog, databases, maxSteps);
	const { scope }: ConditionScope = createConditionScope(context, conditions, table);

	conditions.forEach((condition) => addCondition(context, condition, 'filter', 'WHERE', createEnvironment(scope)));

	return { influences: [...context.influences.values()], gaps: [...context.gaps.values()] };
}

function createConditionScope(context: Context, conditions: readonly Expression[], table: string): ConditionScope {
	const scope: Scope = createScope(null);
	const relation: Relation = createTableRelation(context, table, null);

	scope.relations.push({ relation, side: 'left', using: [] });
	conditions.forEach((condition) => collectAliases(condition, scope.aliases));

	return { scope, relation };
}

export function resolveQueryNames(
	sql: string,
	query: Query,
	names: readonly NameUse[],
	catalog: Catalog,
	databases: NameDatabases,
	maxSteps: number,
): ResolvedNames {
	const context: Context = createContext(sql, names, catalog, databases, maxSteps);

	resolveQuery(context, query, null);

	return { sets: context.setMeanings, tableMentions: [] };
}

export function resolveConditionNames(
	sql: string,
	conditions: readonly Expression[],
	names: readonly NameUse[],
	table: string,
	catalog: Catalog,
	databases: NameDatabases,
	maxSteps: number,
): ResolvedNames {
	const context: Context = createContext(sql, names, catalog, databases, maxSteps);
	const { scope, relation }: ConditionScope = createConditionScope(context, conditions, table);

	evaluateAll(context, conditions, createEnvironment(scope));

	return {
		sets: context.setMeanings,
		tableMentions: [...context.tableMentions.values()]
			.filter((mention) => mention.relation === relation)
			.map(({ range }) => range),
	};
}
