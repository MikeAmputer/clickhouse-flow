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
 * It follows the name rules of the analyzer of ClickHouse with its default settings, and is compared with a real server
 * by dev/check-columns.mjs. What it cannot follow is listed in `gaps`: it never guesses.
 */
import { findExpressionNames, findQueryNames } from '@/app/schema/names';
import type { Expression, Query } from '@/app/schema/parser';
import { createContext, createEnvironment, createScope, type Context, type Scope } from './context';
import { evaluate } from './expressions';
import { resolveQuery } from './queries';
import { createTableRelation } from './relations';
import type { Catalog, ColumnSource, ExpressionLineage, NameDatabases, OutputColumn, QueryLineage } from './types';

export type * from './types';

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
