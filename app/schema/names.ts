/**
 * Finds the names in a parsed definition that may belong to other objects. Each name has a kind:
 *
 *   table              FROM shop.orders, JOIN shop.orders
 *   table-function     FROM numbers(10)
 *   dictionary-table   FROM dictionary('shop.countries')
 *   set                x IN shop.orders, in(x, shop.orders)
 *   dictionary         dictGet('shop.countries', ...), dictHas(...), dictIsIn(...)
 *   join-table         joinGet('shop.prices', ...)
 *   other-argument     remote('host', shop.orders), ENGINE = Buffer('shop', 'orders', ...)
 *   column             shop.orders.id, shop.orders.*
 *
 * It only finds names. references.ts decides which tables they are. tableArguments.ts knows which functions and engines
 * get a table in their arguments.
 *
 * After IN, a name may also be a column: `x IN o.ids`. `mayBeColumn` is true if the query itself declares `o`.
 */
import {
	walkExpressions,
	walkQuery,
	walkStatement,
	type CreateStatement,
	type Expression,
	type FunctionCall,
	type Identifier,
	type JoinKind,
	type Name,
	type Query,
	type TableName,
	type TableSource,
	type Visitor,
} from './parser';
import { findTableArgumentRule, readTableArgument, type TableArgument, type TableArgumentRule } from './tableArguments';

export type NameUse =
	| { kind: 'table'; node: TableName; alias: Name | null; join: JoinKind; isCommonTable: boolean }
	| { kind: 'table-function'; node: FunctionCall }
	| { kind: 'dictionary-table'; node: TableArgument; join: JoinKind }
	| { kind: 'set'; node: Identifier; isOperator: boolean; isCommonTable: boolean; mayBeColumn: boolean }
	| { kind: 'dictionary'; node: TableArgument }
	| { kind: 'join-table'; node: TableArgument }
	| { kind: 'other-argument'; node: TableArgument }
	| { kind: 'column'; node: Identifier };

const setFunctionRegex =
	/^(?:in|notIn|nullIn|notNullIn|globalIn|globalNotIn|globalNullIn|globalNotNullIn)(?:IgnoreSet)?$/;

export function findStatementNames(statement: CreateStatement): NameUse[] {
	return findNames((visitor) => walkStatement(statement, visitor));
}

export function findQueryNames(query: Query): NameUse[] {
	return findNames((visitor) => walkQuery(query, visitor));
}

export function findExpressionNames(expressions: readonly (Expression | null)[]): NameUse[] {
	return findNames((visitor) => walkExpressions(expressions, visitor));
}

function findNames(walk: (visitor: Visitor) => void): NameUse[] {
	const names: NameUse[] = [];
	const aliases: Set<string> = new Set();
	const readTables: Set<string> = new Set();
	const joins: Map<FunctionCall, JoinKind> = new Map();

	walk({
		visitTable: ({ source, alias }: TableSource, join, commonTables) => {
			if (alias) {
				aliases.add(alias.text);
			}

			if (source.kind === 'function') {
				joins.set(source, join);
				names.push({ kind: 'table-function', node: source });
			}

			if (source.kind === 'table' && !source.isString) {
				const isCommonTable: boolean = !source.database && commonTables.has(source.table.text);

				names.push({ kind: 'table', node: source, alias, join, isCommonTable });

				if (source.database) {
					readTables.add(source.table.text);
				}
			}
		},
		visitCommonTable: ({ name }) => {
			aliases.add(name.text);
		},
		visitExpression: (expression, commonTables) => {
			if (expression.alias) {
				aliases.add(expression.alias.text);
			}

			if (expression.kind === 'identifier' && expression.parts.length > 2) {
				names.push({ kind: 'column', node: expression });
			} else if (
				expression.kind === 'columns' &&
				expression.source?.kind === 'identifier' &&
				expression.source.parts.length === 2
			) {
				names.push({ kind: 'column', node: expression.source });
			} else if (expression.kind === 'function') {
				const set: Identifier | null = findSet(expression);
				const tableArgument: NameUse | null = findTableArgument(expression, joins.get(expression) ?? null);

				if (set) {
					names.push({
						kind: 'set',
						node: set,
						isOperator: expression.isOperator,
						isCommonTable: set.parts.length === 1 && commonTables.has(set.parts[0].text),
						mayBeColumn: false,
					});
				}

				if (tableArgument) {
					names.push(tableArgument);
				}
			}
		},
	});

	const mayBeColumn = ({ parts: [first, second] }: Identifier): boolean =>
		aliases.has(first.text) || (second !== undefined && readTables.has(first.text));

	return names
		.map((use) => (use.kind === 'set' ? { ...use, mayBeColumn: mayBeColumn(use.node) } : use))
		.sort((a, b) => a.node.start - b.node.start);
}

export function findMentionedNames(query: Query): Set<string> {
	const names: Set<string> = new Set();

	walkQuery(query, {
		visitExpression: (expression) => {
			if (expression.kind === 'identifier') {
				expression.parts.forEach(({ text }, index) => {
					const next: Name | undefined = expression.parts[index + 1];

					names.add(text);

					if (next) {
						names.add(`${text}.${next.text}`);
					}
				});
			}
		},
	});

	return names;
}

function findSet({ name, arguments: args }: FunctionCall): Identifier | null {
	const set: Expression | null = setFunctionRegex.test(name) && args?.length === 2 ? args[1] : null;

	return set?.kind === 'identifier' && set.parts.length <= 2 ? set : null;
}

function findTableArgument(call: FunctionCall, join: JoinKind | null): NameUse | null {
	const rule: TableArgumentRule | null = findTableArgumentRule(call.name);
	const node: TableArgument | null = rule && readTableArgument(call, rule);

	if (!rule || !node) {
		return null;
	}

	switch (rule.kind) {
		case 'dictionary':
		case 'join-table':
			return { kind: rule.kind, node };
		case 'dictionary-table':
			return join === null ? { kind: 'other-argument', node } : { kind: 'dictionary-table', node, join };
		case 'other':
			return { kind: 'other-argument', node };
	}
}
