/**
 * Resolves a whole query: its output columns, and the influences on its rows.
 *
 * UNION matches columns by position and takes the names of the first SELECT. The other SELECTs of EXCEPT and INTERSECT
 * only filter its rows. WITH of the first SELECT is visible in the others.
 *
 *   filter   WHERE, PREWHERE, HAVING, QUALIFY, LIMIT 1 BY name, DISTINCT ON
 *   join     ON, USING, ARRAY JOIN
 *   group    GROUP BY
 *   sort     ORDER BY
 *
 * A number in GROUP BY and ORDER BY is the position of an output column. ALL in GROUP BY means everything outside of
 * aggregate functions, in ORDER BY it means all items.
 */
import {
	textOf,
	type Clause,
	type ClauseKeyword,
	type Expression,
	type Query,
	type Select,
	type TableElement,
} from '@/app/schema/parser';
import {
	addCommonTables,
	addGap,
	addInfluences,
	createEnvironment,
	createScope,
	type Context,
	type Environment,
	type Scope,
} from './context';
import { collectAliases, evaluate, listGroupKeys } from './expressions';
import { projectItems } from './items';
import { addRelations, expandAsterisk } from './relations';
import { mergeSources } from './sources';
import type { ColumnSource, InfluenceKind, OutputColumn } from './types';

const influenceKinds: Partial<Record<ClauseKeyword, InfluenceKind>> = {
	PREWHERE: 'filter',
	WHERE: 'filter',
	HAVING: 'filter',
	QUALIFY: 'filter',
	LIMIT: 'filter',
	'DISTINCT ON': 'filter',
	'GROUP BY': 'group',
	'ORDER BY': 'sort',
};

export function resolveQuery(context: Context, query: Query, parent: Scope | null): OutputColumn[] {
	const [first, ...others] = query.selects;

	if (!first || query.pipes.length > 0) {
		addGap(context, 'unsupported', textOf(context.sql, query.pipes[0] ?? query));
	}

	if (!first) {
		return [];
	}

	const shared: Scope = createScope(parent);

	if (first.kind === 'select') {
		addCommonTables(shared, first);
	}

	return others.reduce(
		(columns, select, index) => {
			const right: OutputColumn[] = resolveSelectOrQuery(context, select, shared);

			if (query.operators[index] === 'UNION') {
				return columns.map((column, position) => ({
					...column,
					sources: mergeSources([...column.sources, ...(right[position]?.sources ?? [])]),
				}));
			}

			right.forEach(({ sources }) => addInfluences(context, sources, 'filter'));

			return columns;
		},
		resolveSelectOrQuery(context, first, parent),
	);
}

export function resolveSelectOrQuery(context: Context, select: Select | Query, parent: Scope | null): OutputColumn[] {
	return select.kind === 'query' ? resolveQuery(context, select, parent) : resolveSelect(context, select, parent);
}

function resolveSelect(context: Context, select: Select, parent: Scope | null): OutputColumn[] {
	const scope: Scope = createScope(parent);
	const environment: Environment = createEnvironment(scope);
	const items: Expression[] = select.clauses
		.filter(({ keyword }) => keyword === 'SELECT')
		.flatMap(({ expressions }) => expressions);

	addCommonTables(scope, select);
	[
		...select.with.flatMap((element) => (element.kind === 'common-table' ? [] : [element])),
		...select.clauses.flatMap(({ expressions }) => expressions),
		...listTableExpressions(select.tables),
	].forEach((expression) => collectAliases(expression, scope.aliases));
	select.windows.forEach(({ name, definition }) => scope.windows.set(name.text, definition));
	addRelations(context, scope, select.tables);

	const columns: OutputColumn[] = items.length > 0 ? projectItems(context, items, environment) : expandAsterisk(scope);

	select.clauses.forEach((clause) => {
		const kind: InfluenceKind | undefined = influenceKinds[clause.keyword];

		if (kind) {
			addInfluences(context, evaluateClause(context, clause, items, columns, environment), kind);
		}
	});

	return columns;
}

function evaluateClause(
	context: Context,
	{ keyword, expressions }: Clause,
	items: readonly Expression[],
	columns: readonly OutputColumn[],
	environment: Environment,
): ColumnSource[] {
	const isOrder: boolean = keyword === 'ORDER BY';
	const canUsePosition: boolean = isOrder || keyword === 'GROUP BY';
	const isAll: boolean = isOrder ? isWordAll(expressions, environment.scope) : expressions.length === 0;

	if (canUsePosition && isAll) {
		return (isOrder ? items : items.flatMap(listGroupKeys)).flatMap((item) => evaluate(context, item, environment));
	}

	return expressions.flatMap((expression) =>
		canUsePosition && expression.kind === 'literal'
			? (columns[Number(expression.text) - 1]?.sources ?? [])
			: evaluate(context, expression, environment),
	);
}

function isWordAll([first, ...others]: readonly Expression[], { aliases }: Scope): boolean {
	return (
		others.length === 0 &&
		first?.kind === 'identifier' &&
		first.parts.length === 1 &&
		first.parts[0].text.toUpperCase() === 'ALL' &&
		!aliases.has(first.parts[0].text)
	);
}

function listTableExpressions(tables: readonly TableElement[]): Expression[] {
	return tables.flatMap((element) =>
		element.kind === 'array-join'
			? element.expressions
			: [
					...(element.source.kind === 'tables' ? listTableExpressions(element.source.tables) : []),
					...(element.isUsing ? [] : element.conditions),
				],
	);
}
