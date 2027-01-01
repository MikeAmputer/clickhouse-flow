/**
 * Resolves a whole query: its output columns, and the influences on its rows.
 *
 * UNION matches columns by position and takes the names of the first SELECT. The other SELECTs of EXCEPT and INTERSECT
 * only filter its rows. If another SELECT of a UNION has more columns than the first one, because we do not know how many
 * untuple() or `*` returns, the rest of them cannot be matched and is a gap. WITH of the first SELECT is copied into the others, see parser/walk.ts. So `id` in WITH id + 1 AS
 * next is the `id` of the SELECT that uses it.
 *
 *   filter   WHERE, PREWHERE, HAVING, QUALIFY, LIMIT 1 BY name, DISTINCT ON
 *   join     ON, USING
 *   group    GROUP BY
 *   sort     ORDER BY
 *
 * INTERPOLATE computes a column of the rows that WITH FILL adds, so what it reads is a source of this column. Its own name is
 * the value in the row before, as the argument of a lambda: INTERPOLATE (total AS total + step) adds only `step`.
 *
 * ARRAY JOIN and arrayJoin() multiply the rows. See relations.ts and expressions.ts.
 *
 * A number in GROUP BY, ORDER BY, LIMIT BY and DISTINCT ON is the position of an output column: 1, or -1 for the last one.
 * ALL means something else in each of them, for example in SELECT a, concat(b, max(c)):
 *
 *   ORDER BY ALL     all items             a, concat(b, max(c))
 *   GROUP BY ALL     without aggregates    a, b
 *   LIMIT 1 BY ALL   items without any     a
 */
import {
	findSharedSelect,
	listWithExpressions,
	textOf,
	type Clause,
	type ClauseKeyword,
	type Expression,
	type Name,
	type Query,
	type Select,
	type SetOperator,
	type TableElement,
} from '@/app/schema/parser';
import { readPosition } from '@/app/schema/rules/expressions';
import {
	addCommonTables,
	addGap,
	createEnvironment,
	createScope,
	takeStep,
	type Context,
	type Environment,
	type Scope,
} from './context';
import { explainNames, mergeExplanations } from './explanations';
import { collectAliases, evaluate, hasAggregate, listGroupKeys } from './expressions';
import { addCondition, addInfluences } from './influences';
import { projectItems } from './items';
import { addRelations, expandAsterisk } from './relations';
import { mergeSources, strengthen } from './sources';
import type { ColumnExpression, ColumnSource, InfluenceClause, InfluenceKind, OutputColumn } from './types';

type ClauseInfluence = {
	kind: InfluenceKind;
	clause: InfluenceClause;
};

const clauseInfluences: Partial<Record<ClauseKeyword, ClauseInfluence>> = {
	PREWHERE: { kind: 'filter', clause: 'PREWHERE' },
	WHERE: { kind: 'filter', clause: 'WHERE' },
	HAVING: { kind: 'filter', clause: 'HAVING' },
	QUALIFY: { kind: 'filter', clause: 'QUALIFY' },
	LIMIT: { kind: 'filter', clause: 'LIMIT' },
	'LIMIT BY': { kind: 'filter', clause: 'LIMIT BY' },
	'LIMIT AFTER': { kind: 'filter', clause: 'LIMIT AFTER' },
	'LIMIT UNTIL': { kind: 'filter', clause: 'LIMIT UNTIL' },
	'DISTINCT ON': { kind: 'filter', clause: 'DISTINCT ON' },
	'GROUP BY': { kind: 'group', clause: 'GROUP BY' },
	'ORDER BY': { kind: 'sort', clause: 'ORDER BY' },
};

const positionClauses: ReadonlySet<ClauseKeyword> = new Set(['GROUP BY', 'ORDER BY', 'LIMIT BY', 'DISTINCT ON']);

export function resolveQuery(
	context: Context,
	query: Query,
	parent: Scope | null,
	copied: readonly Select[] = [],
): OutputColumn[] {
	const [first, ...others] = query.selects;

	if (!first || query.pipes.length > 0) {
		addGap(context, 'unsupported', textOf(context.sql, query.pipes[0] ?? query));
	}

	if (!first) {
		return [];
	}

	const shared: Select | null = findSharedSelect(query);
	const copiedToOthers: readonly Select[] = shared ? [...copied, shared] : copied;

	return others.reduce(
		(columns, select, index) => {
			const right: OutputColumn[] = resolveSelectOrQuery(context, select, parent, copiedToOthers);
			const operator: SetOperator = query.operators[index];

			if (operator === 'UNION') {
				const unmatched: ColumnSource[] = right.slice(columns.length).flatMap(({ sources }) => sources);

				if (unmatched.length > 0) {
					addGap(context, 'unsupported', textOf(context.sql, select), { columns: unmatched });
				}

				return columns.map((column, position) => (right[position] ? uniteColumns(column, right[position]) : column));
			}

			right.forEach(({ sources }) =>
				addInfluences(context, sources, 'filter', { clause: operator, range: select, explanations: [], nameUses: [] }),
			);

			return columns;
		},
		resolveSelectOrQuery(context, first, parent, copied),
	);
}

function uniteColumns(left: OutputColumn, right: OutputColumn): OutputColumn {
	return {
		...left,
		sources: mergeSources([...left.sources, ...right.sources]),
		expressions: [...left.expressions, ...right.expressions],
		explanations: mergeExplanations([...left.explanations, ...right.explanations]),
	};
}

export function resolveSelectOrQuery(
	context: Context,
	select: Select | Query,
	parent: Scope | null,
	copied: readonly Select[] = [],
): OutputColumn[] {
	return select.kind === 'query'
		? resolveQuery(context, select, parent, copied)
		: resolveSelect(context, select, parent, copied);
}

function resolveSelect(
	context: Context,
	select: Select,
	parent: Scope | null,
	copied: readonly Select[],
): OutputColumn[] {
	if (!takeStep(context)) {
		return [];
	}

	const scope: Scope = createScope(parent);
	const environment: Environment = createEnvironment(scope);
	const items: Expression[] = select.clauses
		.filter(({ keyword }) => keyword === 'SELECT')
		.flatMap(({ expressions }) => expressions);

	[...copied, select].forEach((declaring) => addCommonTables(scope, declaring));
	addWithAliases(scope, select);
	[...select.clauses.flatMap(({ expressions }) => expressions), ...listTableExpressions(select.tables)].forEach(
		(expression) => collectAliases(expression, scope.aliases),
	);
	listWithAliases(copied).forEach((expression, name) => {
		if (!scope.aliases.has(name)) {
			scope.aliases.set(name, expression);
			scope.withAliases.add(expression);
		}
	});
	select.windows.forEach(({ name, definition }) => scope.windows.set(name.text, definition));
	addRelations(context, scope, select.tables);

	const columns: OutputColumn[] = items.length > 0 ? projectItems(context, items, environment) : expandAsterisk(scope);

	if (items.length === 0) {
		context.steps += columns.length;
	}

	select.clauses.forEach((clause) => {
		const influence: ClauseInfluence | undefined = clauseInfluences[clause.keyword];

		if (influence) {
			addClause(context, clause, influence, items, columns, environment);
		}
	});

	return select.clauses
		.filter(({ keyword }) => keyword === 'INTERPOLATE')
		.flatMap(({ expressions }) => expressions)
		.reduce(
			(filled, expression, index) =>
				addInterpolated(context, filled, select.interpolatedNames[index], expression, environment),
			columns,
		);
}

function addInterpolated(
	context: Context,
	columns: OutputColumn[],
	target: Name | null,
	expression: Expression,
	outer: Environment,
): OutputColumn[] {
	const name: string = target?.text ?? '';
	const environment: Environment = {
		...outer,
		lambdas: [{ arguments: new Set([name]), aliases: new Map(), resolved: new Map() }],
	};
	const sources: ColumnSource[] = strengthen(evaluate(context, expression, environment), 'derive');

	if (sources.length === 0) {
		return columns;
	}

	if (!columns.some((column) => column.name === name)) {
		addGap(context, 'unsupported', textOf(context.sql, expression), { columns: sources });
	}

	return columns.map((column) =>
		column.name === name
			? {
					...column,
					sources: mergeSources([...column.sources, ...sources]),
					explanations: mergeExplanations([
						...column.explanations,
						{ name, range: expression, clause: 'INTERPOLATE' },
						...explainNames(expression, environment).explanations,
					]),
				}
			: column,
	);
}

function addWithAliases(scope: Scope, select: Select): void {
	listWithExpressions(select).forEach((expression) => collectAliases(expression, scope.aliases));
	scope.aliases.forEach((expression) => scope.withAliases.add(expression));
}

function listWithAliases(selects: readonly Select[]): Map<string, Expression> {
	const aliases: Map<string, Expression> = new Map();

	selects
		.toReversed()
		.forEach((select) => listWithExpressions(select).forEach((expression) => collectAliases(expression, aliases)));

	return aliases;
}

function addClause(
	context: Context,
	{ keyword, expressions }: Clause,
	{ kind, clause }: ClauseInfluence,
	items: readonly Expression[],
	columns: readonly OutputColumn[],
	environment: Environment,
): void {
	const all: Expression[] | null = findAllItems(keyword, expressions, items, environment.scope);

	(all ?? expressions).forEach((expression) => {
		const position: number | null =
			all || !positionClauses.has(keyword) ? null : readPosition(expression, columns.length);

		if (position === null) {
			return addCondition(context, expression, kind, clause, environment);
		}

		const column: OutputColumn | undefined = columns[position - 1];

		if (column) {
			const [shown = { expression, nameUses: [] }, ...others]: ColumnExpression[] = column.expressions;
			const { expression: range, nameUses }: ColumnExpression =
				others.length > 0 ? { expression, nameUses: [] } : shown;

			addInfluences(context, column.sources, kind, { clause, range, explanations: column.explanations, nameUses });
		}
	});
}

function findAllItems(
	keyword: ClauseKeyword,
	expressions: readonly Expression[],
	items: readonly Expression[],
	scope: Scope,
): Expression[] | null {
	switch (keyword) {
		case 'ORDER BY':
			return isWordAll(expressions, scope) ? [...items] : null;
		case 'GROUP BY':
			return expressions.length === 0 ? items.flatMap(listGroupKeys) : null;
		case 'LIMIT BY':
			return expressions.length === 0 ? items.filter((item) => !hasAggregate(item)) : null;
		default:
			return null;
	}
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
					...(element.source.kind === 'function' ? (element.source.arguments ?? []) : []),
					...(element.isUsing ? [] : element.conditions),
				],
	);
}
