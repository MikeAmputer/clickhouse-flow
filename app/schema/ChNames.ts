/**
 * Names of other ClickHouse objects in a parsed definition:
 *
 *   FROM database.table, JOIN database.table, x IN database.table, in(x, database.table)
 *   dictionary('database.dictionary'), where the name may also be an identifier
 *   dictGet*('database.dictionary', ...), dictHas(...), dictIsIn(...)
 *   joinGet*('database.table', ...), where the name may also be an identifier
 *   database.table.column, database.table.*
 *
 * A name after IN may also belong to a column, a common table or an alias. ClickHouse reads it as a table first.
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
	| { kind: 'dictionary'; node: StringLiteral }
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
	const localNames: Set<string> = new Set();

	walk({
		visitTable: ({ source, alias }: TableSource, join, commonTables) => {
			if (alias) {
				localNames.add(alias.text);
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
					localNames.add(source.table.text);
				}
			}
		},
		visitCommonTable: ({ name }) => {
			localNames.add(name.text);
		},
		visitExpression: (expression, commonTables) => {
			if (expression.alias) {
				localNames.add(expression.alias.text);
			}

			if (expression.kind === 'identifier' && expression.parts.length > 2) {
				names.push({ kind: 'column', node: expression });
			} else if (expression.kind === 'columns' && expression.source?.kind === 'identifier') {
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
						mayBeColumn: set.parts.length === 1,
					});
				}

				if (lookup) {
					names.push(lookup);
				}
			}
		},
	});

	return names
		.map((use) =>
			use.kind === 'set' ? { ...use, mayBeColumn: use.mayBeColumn || localNames.has(use.node.parts[0].text) } : use,
		)
		.sort((a, b) => a.node.start - b.node.start);
}

function findSet({ name, arguments: args }: FunctionCall): Identifier | null {
	const set: Expression | null = setFunctionRegex.test(name) && args?.length === 2 ? args[1] : null;

	return set?.kind === 'identifier' && set.parts.length <= 2 ? set : null;
}

function findLookup({ name, arguments: args }: FunctionCall): NameUse | null {
	const [target] = args ?? [];

	if (dictionaryFunctionRegex.test(name)) {
		return target?.kind === 'string' ? { kind: 'dictionary', node: target } : null;
	}

	const isTable: boolean =
		target?.kind === 'string' || (target?.kind === 'identifier' && (target as Identifier).parts.length <= 2);

	return joinFunctionRegex.test(name) && isTable
		? { kind: 'join-table', node: target as StringLiteral | Identifier }
		: null;
}

function findDictionaryTable({ name, arguments: args }: FunctionCall): StringLiteral | Identifier | null {
	const [target] = args ?? [];

	return name.toLowerCase() === 'dictionary' &&
		args?.length === 1 &&
		(target.kind === 'string' || target.kind === 'identifier')
		? target
		: null;
}
