/**
 * Turns the items of a SELECT into output columns.
 *
 *   price AS p                          p
 *   o.price                             price, or `o.price` if another table has this column too
 *   sum(price)                          `sum(price)`
 *   *, o.*, COLUMNS('^price')           all columns that match
 *   * EXCEPT(id)                        without `id`
 *   * REPLACE(price / 100 AS price)     with another expression
 *   * APPLY(sum)                        each column in the function: `sum(price)`
 *   * ILIKE 'price%'                  the same as COLUMNS('(?i)^price')
 *
 * MATERIALIZED and ALIAS columns are not in `*`, but a pattern finds them, see visibleColumns.ts.
 */
import { textOf, type ColumnsMatcher, type ColumnTransformer, type Expression } from '@/app/schema/parser';
import { createLikeTest, createRegexTest, type TextTest } from '@/app/schema/patterns';
import { isLambda, type LambdaCall } from '@/app/schema/rules/expressions';
import { isAggregateFunction, readCall } from '@/app/schema/rules/functions';
import { addGap, type Context, type Environment, type JoinedRelation, type Relation } from './context';
import { explainColumn, explainNames, type ExplainedNames } from './explanations';
import { evaluate } from './expressions';
import { nameColumn, readParts, squeeze } from './identifiers';
import { expandAsterisk, expandRelation, type ListColumns, type MatchedColumn } from './relations';
import { mergeSources, strengthen } from './sources';
import type { ColumnSource, OutputColumn } from './types';
import { listAsteriskColumns, listPatternColumns } from './visibleColumns';

type ColumnText = Pick<OutputColumn, 'expressions' | 'explanations'>;

export function projectItems(context: Context, items: readonly Expression[], environment: Environment): OutputColumn[] {
	return items.flatMap((item) => projectItem(context, item, environment));
}

export function expandMatcher(context: Context, matcher: ColumnsMatcher, environment: Environment): OutputColumn[] {
	const relations: Relation[] | null = findRelations(matcher, environment);

	if (!relations) {
		addGap(context, 'unsupported', textOf(context.sql, matcher));

		return [
			{
				name: squeeze(textOf(context.sql, matcher)),
				isNameExact: false,
				sources: matcher.source ? strengthen(evaluate(context, matcher.source, environment), 'derive') : [],
				expressions: [{ expression: matcher, nameUses: [] }],
				explanations: [],
			},
		];
	}

	return matcher.transformers
		.reduce(
			(columns, transformer) => transformColumns(context, columns, transformer, environment),
			chooseColumns(context, matcher, relations, environment),
		)
		.map(({ name, isNameExact, sources, expressions, explanations }) => ({
			name,
			isNameExact,
			sources,
			expressions,
			explanations,
		}));
}

function projectItem(context: Context, item: Expression, environment: Environment): OutputColumn[] {
	if (item.kind === 'columns') {
		return expandMatcher(context, item, environment);
	}

	if (item.kind === 'function' && readCall(item).hasManyColumns) {
		addGap(context, 'unsupported', textOf(context.sql, item));
	}

	const sources: ColumnSource[] = evaluate(context, item, environment);
	const text: ColumnText = describeItem(item, environment);

	if (item.alias) {
		return [{ name: item.alias.text, isNameExact: true, sources, ...text }];
	}

	if (item.kind !== 'identifier') {
		return [{ name: squeeze(textOf(context.sql, item)), isNameExact: false, sources, ...text }];
	}

	const parts: string[] = readParts(item);

	return [
		{
			name: nameColumn(environment.scope, parts),
			isNameExact: removeQuotes(textOf(context.sql, item)) === removeQuotes(parts.join('.')),
			sources,
			...text,
		},
	];
}

function describeItem(expression: Expression, environment: Environment): ColumnText {
	const { explanations, nameUses }: ExplainedNames = explainNames(expression, environment);

	return { expressions: [{ expression, nameUses }], explanations };
}

function removeQuotes(text: string): string {
	return text.replace(/[`"\s]/g, '');
}

function findRelations({ source }: ColumnsMatcher, { scope }: Environment): Relation[] | null {
	const relations: Relation[] = scope.relations.map(({ relation }: JoinedRelation) => relation);

	if (!source) {
		return relations;
	}

	const qualifier: string | null = source.kind === 'identifier' ? readParts(source).join('.') : null;
	const owner: Relation | undefined = relations.find(
		({ names, table }) => qualifier !== null && (names.includes(qualifier) || table === qualifier),
	);

	return owner ? [owner] : null;
}

function chooseColumns(
	context: Context,
	{ source, columns, like }: ColumnsMatcher,
	relations: readonly Relation[],
	environment: Environment,
): MatchedColumn[] {
	const [first] = columns;
	const regex: string | null = first?.kind === 'string' ? first.value : null;

	if (first && regex === null) {
		return columns
			.flatMap((column) => projectItem(context, column, environment))
			.map((column) => ({ ...column, originalName: column.name }));
	}

	relations
		.filter(({ hasUnknownColumns }) => hasUnknownColumns)
		.forEach(({ table, names }) => addGap(context, 'unknown-columns', table ?? names[0] ?? '*'));

	const listColumns: ListColumns = regex !== null || like ? listPatternColumns : listAsteriskColumns;
	const matched: MatchedColumn[] = source
		? relations.flatMap((relation) => expandRelation(environment.scope, relation, listColumns))
		: expandAsterisk(environment.scope, listColumns);
	const all: MatchedColumn[] = matched.map((column) => ({
		...column,
		expressions: [],
		explanations: explainColumn(column.originalName, column),
	}));

	if (regex !== null) {
		return filterMatching(context, all, regex, createRegexTest(regex));
	}

	return like ? filterMatching(context, all, like.pattern, createLikeTest(like.pattern, like.ignoresCase)) : all;
}

function filterMatching(
	context: Context,
	columns: readonly MatchedColumn[],
	pattern: string,
	test: TextTest | null,
): MatchedColumn[] {
	if (!test) {
		addGap(context, 'unsupported', pattern);

		return [];
	}

	return columns.filter(({ originalName }) => test(originalName));
}

function transformColumns(
	context: Context,
	columns: MatchedColumn[],
	{ kind, expressions }: ColumnTransformer,
	environment: Environment,
): MatchedColumn[] {
	const [first] = expressions;

	switch (kind) {
		case 'EXCEPT': {
			if (expressions.length === 1 && first.kind === 'string') {
				const removed: MatchedColumn[] = filterMatching(context, columns, first.value, createRegexTest(first.value));

				return columns.filter((column) => !removed.includes(column));
			}

			const removed: Set<string> = new Set(
				expressions.flatMap((item) => (item.kind === 'identifier' ? [readParts(item).join('.')] : [])),
			);

			return columns.filter(({ originalName }) => !removed.has(originalName));
		}
		case 'REPLACE': {
			const inner: Environment = {
				...environment,
				resolving: new Set([...environment.resolving, ...expressions]),
			};

			return columns.map((column) => {
				const replacement: Expression | undefined = expressions.find(
					({ alias }) => alias?.text === column.originalName,
				);

				return replacement
					? {
							...column,
							name: column.originalName,
							sources: evaluate(context, replacement, inner),
							...describeItem(replacement, inner),
						}
					: column;
			});
		}
		case 'APPLY':
			return first ? columns.map((column) => applyFunction(context, column, first, environment)) : columns;
	}
}

function applyFunction(
	context: Context,
	column: MatchedColumn,
	applied: Expression,
	environment: Environment,
): MatchedColumn {
	const lambda: LambdaCall | null = isLambda(applied) ? applied : null;
	const name: string =
		applied.kind === 'identifier' ? readParts(applied).join('.') : applied.kind === 'function' ? applied.name : '';
	const body: Expression | undefined = lambda?.arguments[1];
	const isAggregate: boolean = body?.kind === 'function' ? isAggregateFunction(body.name) : isAggregateFunction(name);

	return {
		...column,
		name: lambda ? column.name : `${name}(${column.name})`,
		isNameExact: applied.kind === 'identifier' && column.expressions.length === 0 && column.isNameExact,
		sources: mergeSources(
			strengthen(
				[...column.sources, ...(lambda ? evaluate(context, lambda, environment) : [])],
				isAggregate ? 'aggregate' : 'derive',
			),
		),
	};
}
