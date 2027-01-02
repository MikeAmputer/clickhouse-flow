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
 * `resolveQueryNames` returns only what the names mean. `tableMentions` are the places that write the name of a table which
 * the outer SELECT reads: `orders` in orders.id > 1. A name is left out if the table also has a column `orders`: if that is
 * a Tuple with an element `id`, ClickHouse takes the element, and we do not know the types.
 *
 * It follows the name rules of the analyzer of ClickHouse with its default settings, and is compared with a real server
 * by dev/tests/columnLineage. What it cannot follow is listed in `gaps`: it never guesses. An `ambiguous-name` is left out if
 * the query certainly uses these columns in another place.
 */
import { findExpressionNames, findQueryNames, type NameUse } from '@/app/schema/names';
import type { Expression, FunctionCall, Query } from '@/app/schema/parser';
import { readTableFunction } from '@/app/schema/rules/functions';
import { createContext, createEnvironment, createScope, type Context, type Relation, type Scope } from './context';
import { evaluate } from './expressions';
import { resolveQuery } from './queries';
import { createTableRelation } from './relations';
import { listOutsideReads } from './sources';
import type {
	Catalog,
	ColumnRef,
	ColumnSource,
	ExpressionLineage,
	Influence,
	LineageGap,
	NameDatabases,
	OutputColumn,
	QueryLineage,
	ResolvedNames,
} from './types';

export { readComputedKind } from './visibleColumns';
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

	const influences: Influence[] = [...context.influences.values()];

	return {
		columns,
		influences,
		outsideReads: listOutsideReads(
			[...columns.flatMap(({ sources }) => sources), ...influences],
			listRemoteCalls(context).filter((call) => !hasGap(context, call)),
		),
		gaps: listGaps(context, [...columns.flatMap(({ sources }) => sources), ...influences]),
	};
}

function listGaps({ gaps }: Context, used: readonly ColumnRef[]): LineageGap[] {
	const isUsed = ({ table, column }: ColumnRef): boolean =>
		used.some((known) => known.table === table && known.column === column);

	return [...gaps.values()].filter(({ kind, columns }) => kind !== 'ambiguous-name' || !columns?.every(isUsed));
}

function listRemoteCalls({ relations }: Context): FunctionCall[] {
	return [...relations.values()].flatMap(({ call }) =>
		call && readTableFunction(call).remoteQueries.length > 0 ? [call] : [],
	);
}

function hasGap({ gaps }: Context, call: FunctionCall): boolean {
	return [...gaps.values()].some(
		({ kind, reads }) => kind === 'unknown-columns' && reads?.some((read) => read.call === call),
	);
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

	return { sources, outsideReads: listOutsideReads(sources), gaps: [...context.gaps.values()] };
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

	const outer: ReadonlySet<Relation | undefined> = new Set(
		query.selects
			.flatMap((select) => (select.kind === 'query' ? [] : select.tables))
			.map(({ start }) => context.relations.get(start)),
	);

	return {
		sets: context.setMeanings,
		tableMentions: [...context.tableMentions.values()]
			.filter(({ relation }) => outer.has(relation))
			.map(({ range }) => range),
	};
}
