/**
 * Finds the names in a parsed definition that may belong to other objects. Each name has a kind:
 *
 *   table              FROM shop.orders, JOIN shop.orders
 *   table-function     FROM numbers(10)
 *   dictionary-table   FROM dictionary('shop.countries')
 *   set                x IN shop.orders, in(x, shop.orders)
 *   dictionary         dictGet('shop.countries', ...), dictHas(...), dictIsIn(...)
 *   join-table         joinGet('shop.prices', ...)
 *   column             shop.orders.id, shop.orders.*
 *
 * It only finds names. references.ts decides which tables they are.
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
	type StringLiteral,
	type TableName,
	type TableSource,
	type Visitor,
} from './parser';

export type NameUse =
	| { kind: 'table'; node: TableName; alias: Name | null; join: JoinKind; isCommonTable: boolean }
	| { kind: 'table-function'; node: FunctionCall }
	| { kind: 'dictionary-table'; node: StringLiteral | Identifier; join: JoinKind }
	| { kind: 'set'; node: Identifier; isOperator: boolean; isCommonTable: boolean; mayBeColumn: boolean }
	| { kind: 'dictionary'; node: StringLiteral | Identifier }
	| { kind: 'join-table'; node: StringLiteral | Identifier }
	| { kind: 'column'; node: Identifier };

const setFunctionRegex =
	/^(?:in|notIn|nullIn|notNullIn|globalIn|globalNotIn|globalNullIn|globalNotNullIn)(?:IgnoreSet)?$/;
const dictionaryFunctionRegex = /^dict(?:Get\w*|Has|IsIn)$/;
const joinFunctionRegex = /^joinGet/;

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

	walk({
		visitTable: ({ source, alias }: TableSource, join, commonTables) => {
			if (alias) {
				aliases.add(alias.text);
			}

			if (source.kind === 'function') {
				const dictionary: StringLiteral | Identifier | null = findDictionaryTable(source);

				names.push({ kind: 'table-function', node: source });

				if (dictionary) {
					names.push({ kind: 'dictionary-table', node: dictionary, join });
				}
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
				const lookup: NameUse | null = findLookup(expression);

				if (set) {
					names.push({
						kind: 'set',
						node: set,
						isOperator: expression.isOperator,
						isCommonTable: set.parts.length === 1 && commonTables.has(set.parts[0].text),
						mayBeColumn: false,
					});
				}

				if (lookup) {
					names.push(lookup);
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

function findLookup({ name, arguments: args }: FunctionCall): NameUse | null {
	const [target] = args ?? [];

	if (target?.kind !== 'string' && (target?.kind !== 'identifier' || target.parts.length > 2)) {
		return null;
	}

	if (dictionaryFunctionRegex.test(name)) {
		return { kind: 'dictionary', node: target };
	}

	return joinFunctionRegex.test(name) ? { kind: 'join-table', node: target } : null;
}

function findDictionaryTable({ name, arguments: args }: FunctionCall): StringLiteral | Identifier | null {
	const [target] = args ?? [];

	return name.toLowerCase() === 'dictionary' &&
		args?.length === 1 &&
		(target.kind === 'string' || target.kind === 'identifier')
		? target
		: null;
}
