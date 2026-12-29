/**
 * Visits every expression and table in a syntax tree, also in subqueries. Use it to search the tree.
 *
 * `commonTables` are the names from WITH that are visible at this place. A table with such a name is not a real table:
 *
 *   WITH recent AS (SELECT * FROM shop.orders) SELECT * FROM recent
 */
import type {
	CommonTable,
	CreateStatement,
	Expression,
	ItemList,
	JoinKind,
	ListItem,
	Pipe,
	Query,
	Select,
	Storage,
	TableElement,
	TableSource,
} from './ast';

export type CommonTableNames = ReadonlySet<string>;

export type Visitor = {
	visitExpression?: (expression: Expression, commonTables: CommonTableNames) => void;
	visitTable?: (table: TableSource, join: JoinKind, commonTables: CommonTableNames) => void;
	visitCommonTable?: (table: CommonTable) => void;
};

const noNames: CommonTableNames = new Set();

export function walkStatement(statement: CreateStatement, visitor: Visitor): void {
	const { columns, storage, timeSeriesTargets, asFunction, query }: CreateStatement = statement;

	[{ columns, storage }, ...timeSeriesTargets].forEach((part) => {
		walkItems(part.columns, visitor);
		walkStorage(part.storage, visitor);
	});

	walkExpressions([asFunction], visitor, noNames);

	if (query) {
		walkQuery(query, visitor);
	}
}

function walkItems(list: ItemList | null, visitor: Visitor): void {
	list?.items.forEach((item) => walkExpressions(listItemExpressions(item), visitor, noNames));
	list?.items.forEach((item) => {
		if (item.kind === 'projection' && item.query) {
			walkSelect(item.query, visitor, noNames);
		}
	});
}

function walkStorage(storage: Storage | null, visitor: Visitor): void {
	if (storage) {
		walkExpressions([storage.engine, ...storage.clauses.flatMap(({ expressions }) => expressions)], visitor, noNames);
	}
}

export function walkQuery(query: Query, visitor: Visitor, commonTables: CommonTableNames = noNames): void {
	const [first] = query.selects;
	const shared: CommonTableNames = first?.kind === 'select' ? addCommonTables(commonTables, first) : commonTables;

	query.selects.forEach((select, index) => {
		walkSelectOrQuery(select, visitor, index === 0 ? commonTables : shared);
	});
	query.pipes.forEach((pipe: Pipe) => {
		walkExpressions(pipe.expressions, visitor, shared);
		walkTables(pipe.tables, visitor, shared);
		pipe.queries.forEach((select) => walkSelectOrQuery(select, visitor, shared));
	});
}

export function walkExpressions(
	expressions: readonly (Expression | null)[],
	visitor: Visitor,
	commonTables: CommonTableNames = noNames,
): void {
	expressions.forEach((expression) => {
		if (expression) {
			walkExpression(expression, visitor, commonTables);
		}
	});
}

function walkExpression(expression: Expression, visitor: Visitor, commonTables: CommonTableNames): void {
	visitor.visitExpression?.(expression, commonTables);

	switch (expression.kind) {
		case 'function': {
			const { parameters, arguments: args, filter, window } = expression;

			walkExpressions([...(parameters ?? []), ...(args ?? []), filter], visitor, commonTables);

			if (window && 'expressions' in window) {
				walkExpressions(window.expressions, visitor, commonTables);
			}

			break;
		}
		case 'cast':
			walkExpression(expression.value, visitor, commonTables);
			break;
		case 'subquery':
			walkQuery(expression.query, visitor, commonTables);
			break;
		case 'columns':
			walkExpressions(
				[
					expression.source,
					...expression.columns,
					...expression.transformers.flatMap(({ expressions }) => expressions),
				],
				visitor,
				commonTables,
			);
			break;
		case 'settings':
			walkExpressions(
				expression.settings.map(({ value }) => value),
				visitor,
				commonTables,
			);
			break;
		case 'unreadable':
			walkExpressions(expression.parts, visitor, commonTables);
			break;
	}
}

function walkSelectOrQuery(select: Select | Query, visitor: Visitor, commonTables: CommonTableNames): void {
	if (select.kind === 'query') {
		walkQuery(select, visitor, commonTables);
	} else {
		walkSelect(select, visitor, commonTables);
	}
}

function walkSelect(select: Select, visitor: Visitor, outerTables: CommonTableNames): void {
	const commonTables: CommonTableNames = addCommonTables(outerTables, select);

	select.with.forEach((element) => {
		if (element.kind !== 'common-table') {
			walkExpression(element, visitor, commonTables);

			return;
		}

		visitor.visitCommonTable?.(element);
		walkQuery(element.query, visitor, select.isRecursive ? commonTables : without(commonTables, element.name.text));
	});
	walkTables(select.tables, visitor, commonTables);
	select.clauses.forEach(({ expressions }) => walkExpressions(expressions, visitor, commonTables));
}

function walkTables(
	tables: readonly TableElement[],
	visitor: Visitor,
	commonTables: CommonTableNames,
	outerJoin: JoinKind = 'first',
): void {
	tables.forEach((element) => {
		if (element.kind === 'array-join') {
			walkExpressions(element.expressions, visitor, commonTables);

			return;
		}

		const { source, streamExpressions, conditions } = element;
		const join: JoinKind = element.join === 'first' ? outerJoin : element.join;

		visitor.visitTable?.(element, join, commonTables);

		if (source.kind === 'tables') {
			walkTables(source.tables, visitor, commonTables, join);
		} else if (source.kind !== 'table') {
			walkExpression(source, visitor, commonTables);
		}

		walkExpressions([...streamExpressions, ...conditions], visitor, commonTables);
	});
}

function listItemExpressions(item: ListItem): (Expression | null)[] {
	return item.kind === 'column'
		? [item.default?.expression ?? null, ...item.modifiers.flatMap(({ expressions }) => expressions)]
		: item.expressions;
}

function addCommonTables(names: CommonTableNames, select: Select): CommonTableNames {
	const added: string[] = select.with.flatMap((element) =>
		element.kind === 'common-table' ? [element.name.text] : [],
	);

	return added.length > 0 ? new Set([...names, ...added]) : names;
}

function without(names: CommonTableNames, name: string): CommonTableNames {
	return new Set([...names].filter((known) => known !== name));
}
