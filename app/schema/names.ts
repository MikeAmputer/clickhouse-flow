/**
 * Finds the names in a parsed definition that may belong to other objects. Each name has a kind:
 *
 *   table              FROM shop.orders, JOIN shop.orders
 *   table-function     FROM numbers(10)
 *   view-call          FROM shop.pv(min = 1). A view with parameters
 *   dictionary-table   FROM dictionary('shop.countries')
 *   function-table     FROM loop(shop.orders), FROM mergeTreeIndex('shop', 'orders')
 *   set                x IN shop.orders, in(x, shop.orders)
 *   dictionary         dictGet('shop.countries', ...), dictHas(...), dictIsIn(...)
 *   join-table         joinGet('shop.prices', ...)
 *   other-argument     remote('host', shop.orders), ENGINE = Buffer('shop', 'orders', ...)
 *   computed-name      dictGet(concat('shop', '.countries'), ...), FROM loop(currentDatabase(), 'orders'). It is some
 *                      dictionary or table, we don't know which. An alias in `call` is replaced by what it stands for
 *   column             shop.orders.id, shop.orders.*
 *
 * It only finds names. references.ts decides which tables they are. The files in `rules` know which functions and engines
 * get a table in their arguments.
 *
 * The name of a dictionary or a Join table may be an alias: WITH 'shop.countries' AS d SELECT dictGet(d, ...). An alias is
 * visible in its SELECT, also in the subqueries there. An alias inside a lambda is visible only in that lambda. An alias
 * from WITH of the first SELECT of a UNION is visible in all of them, see parser/walk.ts.
 *
 * An alias may stand for another alias. Each one is looked for from the place where the name is used.
 *
 * `findCalls` finds the functions that are called, also when only their name is written: * APPLY(lower), arrayMap(lower, a),
 * arrayMap(lower | trim, a).
 *
 * `passedNames` has an element for each argument of such a call: the name if the argument is only a name, or null. The
 * argument of a lambda around the call is a value, so it is null too:
 *
 *   f(id, shop.orders, [1])        id, shop.orders, null
 *
 * After IN, a name may also be a column: `x IN o.ids`. `mayBeColumn` is true if the query itself declares `o`.
 */
import {
	findSharedSelect,
	listWithExpressions,
	walkExpressions,
	walkQuery,
	readName,
	walkStatement,
	type CreateStatement,
	type Expression,
	type FunctionCall,
	type Identifier,
	type JoinKind,
	type Name,
	type Query,
	type Select,
	type SourceRange,
	type TableName,
	type TableSource,
	type Visitor,
} from './parser';
import { findEngineRule } from './rules/engines';
import { isArray, isLambda, listLambdaArguments, type LambdaCall } from './rules/expressions';
import {
	findFunctionRule,
	isSetName,
	listTableFunctions,
	readCall,
	readTableFunction,
	readViewCall,
	type CallReading,
} from './rules/functions';
import {
	findNameArgument,
	listNameParts,
	readArgumentText,
	readNameArgument,
	readTableArgument,
	type TableArgument,
	type TableArgumentRule,
} from './rules/tableArguments';

export type NameUse =
	| { kind: 'table'; node: TableName; alias: Name | null; join: JoinKind; isCommonTable: boolean }
	| { kind: 'table-function'; node: FunctionCall }
	| { kind: 'view-call'; node: TableName; call: FunctionCall; alias: Name | null; join: JoinKind }
	| { kind: 'dictionary-table'; node: TableArgument; join: JoinKind }
	| { kind: 'function-table'; node: TableArgument; join: JoinKind }
	| { kind: 'set'; node: Identifier; isOperator: boolean; isCommonTable: boolean; mayBeColumn: boolean }
	| { kind: 'dictionary'; node: TableArgument }
	| { kind: 'join-table'; node: TableArgument }
	| { kind: 'other-argument'; node: TableArgument }
	| { kind: 'computed-name'; node: Expression; call: FunctionCall }
	| { kind: 'column'; node: Identifier };

export type CalledFunction = {
	name: string;
	passedNames: readonly (string | null)[];
};

export type FunctionUse = SourceRange & CalledFunction;

export type ArgumentUse = Extract<
	NameUse,
	{ kind: 'dictionary' | 'join-table' | 'dictionary-table' | 'function-table' | 'other-argument' | 'computed-name' }
>;

type SharedWith = {
	expressions: readonly Expression[];
	query: Query;
};

type FindAlias = (name: Identifier, place: Expression, passed: ReadonlySet<Expression>) => Expression | null;

export function findStatementNames(statement: CreateStatement): NameUse[] {
	return findNames((visitor) => walkStatement(statement, visitor));
}

export function findQueryNames(query: Query): NameUse[] {
	return findNames((visitor) => walkQuery(query, visitor));
}

export function findExpressionNames(
	expressions: readonly (Expression | null)[],
	readTable: string | null = null,
): NameUse[] {
	return findNames((visitor) => walkExpressions(expressions, visitor), readTable);
}

function findNames(walk: (visitor: Visitor) => void, readTable: string | null = null): NameUse[] {
	const names: NameUse[] = [];
	const aliases: Set<string> = new Set();
	const readTables: Set<string> = new Set(readTable === null ? [] : [readTable]);
	const joins: Map<FunctionCall, JoinKind> = new Map();
	const calls: FunctionCall[] = [];
	const aliased: Expression[] = [];
	const scopes: SourceRange[] = [];
	const shared: Map<SourceRange, SharedWith> = new Map();

	walk({
		visitTable: ({ source, alias }: TableSource, join, commonTables) => {
			if (alias) {
				aliases.add(alias.text);
			}

			if (source.kind === 'function') {
				const view: TableName | null = readViewCall(source);

				listTableFunctions(source).forEach((call) => {
					joins.set(call, join);
					names.push(
						view ? { kind: 'view-call', node: view, call, alias, join } : { kind: 'table-function', node: call },
					);
				});
			}

			if (source.kind === 'table' && !source.isString) {
				const isCommonTable: boolean = !source.database && commonTables.has(source.table.text);

				names.push({ kind: 'table', node: source, alias, join, isCommonTable });
				readTables.add(source.table.text);
			}
		},
		visitCommonTable: ({ name }) => {
			aliases.add(name.text);
		},
		visitSelect: (select) => {
			scopes.push(select);
		},
		visitQuery: (query) => {
			const first: Select | null = findSharedSelect(query);

			if (first && !shared.has(first)) {
				shared.set(first, { expressions: listWithExpressions(first), query });
			}
		},
		visitExpression: (expression, commonTables) => {
			if (expression.alias) {
				aliases.add(expression.alias.text);
				aliased.push(expression);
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
				const { set }: CallReading = readCall(expression);

				calls.push(expression);

				if (isLambda(expression)) {
					scopes.push(expression);
				}

				if (set) {
					names.push({
						kind: 'set',
						node: set,
						isOperator: expression.isOperator,
						isCommonTable: set.parts.length === 1 && commonTables.has(set.parts[0].text),
						mayBeColumn: false,
					});
				}
			}
		},
	});

	const findAlias: FindAlias = createAliasSearch(aliased, scopes, shared);

	names.push(...calls.flatMap((call) => findTableArgument(call, joins.get(call) ?? null, findAlias) ?? []));

	const mayBeColumn = ({ parts: [first, second] }: Identifier): boolean =>
		aliases.has(first.text) || (second !== undefined && readTables.has(first.text));

	return names
		.map((use) => (use.kind === 'set' ? { ...use, mayBeColumn: mayBeColumn(use.node) } : use))
		.sort((a, b) => a.node.start - b.node.start);
}

export function findStatementCalls(statement: CreateStatement): FunctionUse[] {
	return collectCalls((visitor) => walkStatement(statement, visitor));
}

export function findQueryCalls(query: Query): FunctionUse[] {
	return collectCalls((visitor) => walkQuery(query, visitor));
}

export function findCalls(expressions: readonly Expression[]): FunctionUse[] {
	return collectCalls((visitor) => walkExpressions(expressions, visitor));
}

function collectCalls(walk: (visitor: Visitor) => void): FunctionUse[] {
	const calls: FunctionUse[] = [];
	const lambdas: LambdaCall[] = [];

	const readPassedName = (argument: Expression): string | null =>
		isSetName(argument) && !(argument.parts.length === 1 && isLambdaArgument(argument, lambdas))
			? readName(argument)
			: null;

	const addName = (expression: Expression | undefined): void => {
		if (expression?.kind === 'identifier' && expression.parts.length === 1) {
			calls.push({ name: readName(expression), passedNames: [], start: expression.start, end: expression.end });
		}
	};

	walk({
		visitExpression: (expression) => {
			if (expression.kind === 'columns') {
				expression.transformers
					.filter(({ kind }) => kind === 'APPLY')
					.forEach(({ expressions }) => expressions.forEach(addName));
			}

			if (isLambda(expression)) {
				lambdas.push(expression);
			}

			if (expression.kind !== 'function') {
				return;
			}

			const { name, nameRange, arguments: args, isOperator }: FunctionCall = expression;

			if (!isOperator) {
				calls.push({ name, passedNames: (args ?? []).map(readPassedName), ...nameRange });
			}

			readCall(expression).functions.forEach(addName);
		},
	});

	return calls;
}

export function listDistinctCalls(calls: readonly CalledFunction[]): CalledFunction[] {
	return [
		...new Map(
			calls.map(({ name, passedNames }) => [JSON.stringify([name, ...passedNames]), { name, passedNames }]),
		).values(),
	];
}

export function isLambdaArgument(name: Identifier, lambdas: readonly LambdaCall[]): boolean {
	return lambdas.some((lambda) => contains(lambda, name) && listLambdaArguments(lambda).includes(name.parts[0].text));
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

function createAliasSearch(
	aliased: readonly Expression[],
	scopes: readonly SourceRange[],
	shared: ReadonlyMap<SourceRange, SharedWith>,
): FindAlias {
	const findScope = (expression: Expression): SourceRange | null => {
		const owner: SourceRange | null = findInnermost(
			scopes.filter((scope) => scope !== expression && contains(scope, expression)),
		);
		const sharedWith: SharedWith | undefined = owner ? shared.get(owner) : undefined;

		return sharedWith?.expressions.some((element) => contains(element, expression)) ? sharedWith.query : owner;
	};

	return (name, place, passed) => {
		const text: string = readName(name);
		const visible = aliased
			.filter((expression) => expression.alias?.text === text)
			.filter((expression) => !contains(expression, place) && !passed.has(expression))
			.map((expression) => ({ expression, scope: findScope(expression) }))
			.filter(({ scope }) => !scope || contains(scope, place));
		const scope: SourceRange | null = findInnermost(visible.flatMap((found) => found.scope ?? []));

		return visible.find((found) => found.scope === scope)?.expression ?? null;
	};
}

export function findInnermost(ranges: readonly SourceRange[]): SourceRange | null {
	return ranges.reduce<SourceRange | null>(
		(inner, range) => (!inner || range.end - range.start < inner.end - inner.start ? range : inner),
		null,
	);
}

export function contains(outer: SourceRange, inner: SourceRange): boolean {
	return outer.start <= inner.start && outer.end >= inner.end;
}

function followAlias(name: Expression, findAlias: FindAlias): Expression {
	const passed: Set<Expression> = new Set();
	let value: Expression = name;

	while (value.kind === 'identifier') {
		const next: Expression | null = findAlias(value, name, passed);

		if (!next) {
			break;
		}

		passed.add(next);
		value = next;
	}

	return value;
}

function findTableArgument(call: FunctionCall, join: JoinKind | null, findAlias: FindAlias): ArgumentUse | null {
	const rule: TableArgumentRule | null = findFunctionRule(call.name)?.table ?? findEngineRule(call.name)?.table ?? null;

	if (!rule) {
		return null;
	}

	const name: Expression | null = findNameArgument(call, rule);
	const value: Expression | null = name && followAlias(name, findAlias);

	if (value && rule.mayBeArray && isArray(value)) {
		return null;
	}

	if (rule.kind === 'table' && join !== null) {
		return findFunctionTable(call, rule, join);
	}

	const node: TableArgument | null =
		name && value ? readNameArgument(call, rule, name, value) : readTableArgument(call, rule);

	if (!node) {
		return (
			name && {
				kind: 'computed-name',
				node: name,
				call: {
					...call,
					arguments: call.arguments?.map((argument) => (argument === name && value ? value : argument)) ?? null,
				},
			}
		);
	}

	switch (rule.kind) {
		case 'dictionary':
		case 'join-table':
			return { kind: rule.kind, node };
		case 'dictionary-table':
			return join === null ? { kind: 'other-argument', node } : { kind: 'dictionary-table', node, join };
		case 'table':
		case 'other':
			return { kind: 'other-argument', node };
	}
}

function findFunctionTable(call: FunctionCall, rule: TableArgumentRule, join: JoinKind): ArgumentUse | null {
	const node: TableArgument | null = readTableArgument(call, rule);

	if (node && node.table !== null) {
		return { kind: 'function-table', node, join };
	}

	const parts: Expression[] = readTableFunction(call).returnedCall ? [] : listNameParts(call, rule);
	const unknown: Expression | undefined = parts.find((part) => readArgumentText(part) === null) ?? parts[0];

	return unknown ? { kind: 'computed-name', node: unknown, call } : null;
}
