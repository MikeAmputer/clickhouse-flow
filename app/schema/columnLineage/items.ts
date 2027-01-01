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
 *   * APPLY(toString, 's_')             s_price
 *   * ILIKE 'price%'                    the same as COLUMNS('(?i)^price')
 *
 * After a prefix, the next APPLY uses the name of the expression again: * APPLY(toString, 's_') APPLY(length) gives
 * length(toString(price)). Only a lambda that returns its argument passes the prefix on: * APPLY(x -> x, 's_')
 * APPLY(length) gives length(s_price). `argument` of a column is the name that the next APPLY uses.
 *
 * An alias inside the lambda is the name of the column: * APPLY(x -> (x AS a)) gives a. After a lambda with a name from
 * WITH, the next APPLY sees the body of the lambda, and we do not know the name that the server makes from it.
 *
 * MATERIALIZED and ALIAS columns are not in `*`, but a pattern finds them, see visibleColumns.ts.
 */
import { textOf, type ColumnsMatcher, type ColumnTransformer, type Expression } from '@/app/schema/parser';
import { createLikeTest, createRegexTest, type TextTest } from '@/app/schema/patterns';
import { isLambda, listLambdaArguments, type LambdaCall } from '@/app/schema/rules/expressions';
import { findFunctionRule, isAggregateFunction, readCall } from '@/app/schema/rules/functions';
import { addGap, type Context, type Environment, type JoinedRelation, type Relation } from './context';
import { explainColumn, explainNames, type ExplainedNames } from './explanations';
import { evaluate } from './expressions';
import { nameColumn, readParts, squeeze } from './identifiers';
import { findNamedLambda } from './lambdas';
import { expandAsterisk, expandRelation, type ListColumns, type MatchedColumn } from './relations';
import { mergeSources, strengthen } from './sources';
import type { ColumnRef, ColumnSource, OutputColumn } from './types';
import { listAsteriskColumns, listPatternColumns } from './visibleColumns';

type ColumnText = Pick<OutputColumn, 'expressions' | 'explanations'>;

type ColumnName = Pick<OutputColumn, 'name' | 'isNameExact'>;

type TransformedColumn = MatchedColumn & { argument: ColumnName };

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

	const chosen: MatchedColumn[] = chooseColumns(context, matcher, relations, environment);

	context.steps += chosen.length;

	return matcher.transformers
		.reduce<TransformedColumn[]>(
			(columns, transformer) => transformColumns(context, columns, transformer, environment),
			chosen.map((column) => ({ ...column, argument: column })),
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

	const sources: ColumnSource[] = evaluate(context, item, environment);

	addManyColumnsGap(context, item, sources);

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

function addManyColumnsGap(context: Context, expression: Expression, columns: ColumnRef[]): void {
	if (expression.kind === 'function' && readCall(expression).hasManyColumns) {
		addGap(context, 'unsupported', textOf(context.sql, expression), { columns });
	}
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
		.forEach(({ table, names, call }) =>
			addGap(context, 'unknown-columns', table ?? names[0] ?? '*', { reads: call && [{ call, columns: null }] }),
		);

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

function filterMatching<Column extends MatchedColumn>(
	context: Context,
	columns: readonly Column[],
	pattern: string,
	test: TextTest | null,
): Column[] {
	if (!test) {
		addGap(context, 'unsupported', pattern);

		return [];
	}

	return columns.filter(({ originalName }) => test(originalName));
}

function transformColumns(
	context: Context,
	columns: TransformedColumn[],
	{ kind, expressions }: ColumnTransformer,
	environment: Environment,
): TransformedColumn[] {
	const [first, second] = expressions;
	const prefix: string = second?.kind === 'string' ? second.value : '';

	switch (kind) {
		case 'EXCEPT': {
			if (expressions.length === 1 && first.kind === 'string') {
				const removed: TransformedColumn[] = filterMatching(
					context,
					columns,
					first.value,
					createRegexTest(first.value),
				);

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

				if (!replacement) {
					return column;
				}

				const sources: ColumnSource[] = evaluate(context, replacement, inner);

				addManyColumnsGap(context, replacement, sources);

				return {
					...column,
					name: column.originalName,
					argument: { name: column.originalName, isNameExact: false },
					sources,
					...describeItem(replacement, inner),
				};
			});
		}
		case 'APPLY':
			return first ? columns.map((column) => applyFunction(context, column, first, prefix, environment)) : columns;
	}
}

function applyFunction(
	context: Context,
	column: TransformedColumn,
	applied: Expression,
	prefix: string,
	environment: Environment,
): TransformedColumn {
	const lambda: LambdaCall | null = isLambda(applied) ? applied : null;
	const name: string =
		applied.kind === 'identifier' ? readParts(applied).join('.') : applied.kind === 'function' ? applied.name : '';
	const body: Expression | undefined = lambda?.arguments[1];
	const isAggregate: boolean = body?.kind === 'function' ? isAggregateFunction(body.name) : isAggregateFunction(name);
	const isUnchanged: boolean =
		lambda !== null && body?.kind === 'identifier' && readParts(body).join('.') === listLambdaArguments(lambda)[0];
	const hasManyColumns: boolean =
		findFunctionRule(body?.kind === 'function' ? body.name : name)?.hasManyColumns ?? false;
	const isNamedLambda: boolean = lambda === null && findNamedLambda(name, environment) !== null;

	const sources: ColumnSource[] = mergeSources(
		strengthen(
			[...column.sources, ...(lambda ? evaluate(context, lambda, environment) : [])],
			isAggregate ? 'aggregate' : 'derive',
		),
	);

	if (hasManyColumns) {
		addGap(context, 'unsupported', textOf(context.sql, applied), { columns: sources });
	}

	const ownName: ColumnName = body?.alias
		? { name: body.alias.text, isNameExact: true }
		: isUnchanged
			? column.argument
			: {
					name: lambda ? column.argument.name : `${name}(${column.argument.name})`,
					isNameExact: applied.kind === 'identifier' && column.argument.isNameExact,
				};
	const { name: shownName, isNameExact }: ColumnName = prefix
		? { name: `${prefix}${column.name}`, isNameExact: column.isNameExact && !hasManyColumns }
		: ownName;

	return {
		...column,
		name: shownName,
		isNameExact,
		argument: isUnchanged
			? { name: shownName, isNameExact }
			: { ...ownName, isNameExact: ownName.isNameExact && !isNamedLambda },
		sources,
	};
}
