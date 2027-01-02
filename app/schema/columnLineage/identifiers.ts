/**
 * Finds the column that a name means. ClickHouse looks for it in this order (tryResolveIdentifier in
 * src/Analyzer/Resolve/QueryAnalyzer.cpp), first in the SELECT itself and then in the ones around it:
 *
 *   1. an argument of a lambda, which is not a column, or an alias inside of that lambda. See lambdas.ts
 *   2. an alias of the same SELECT
 *   3. a column of what the SELECT reads
 *
 * An alias of a SELECT around it is resolved in the SELECT that uses it. Here `amount` is a column of refunds:
 *
 *   WITH amount > 5 AS big SELECT id FROM orders WHERE id IN (SELECT id FROM refunds WHERE big)
 *
 * An alias of ARRAY JOIN is a column of its own SELECT, so it is resolved there.
 *
 * The search does not go past a SELECT that reads a table with unknown columns, because this table comes first:
 *
 *   SELECT (SELECT max(amount) FROM merge('shop', '^refunds')) FROM orders       amount of merge(), not of orders
 *   SELECT (SELECT max(orders.amount) FROM merge('shop', '^refunds')) FROM orders      amount of orders
 *   WITH today() AS day SELECT (SELECT max(id) FROM merge(...) WHERE day > 5)    the name from WITH, and maybe merge()
 *
 * Such a name is `hidden`, if a SELECT around it has it too. `unknown` is the SELECT that may have it. If it does not, the
 * name is a column of the SELECT around it, `outside`. We do not know which one it is, so this is a gap with the columns from
 * outside.
 *
 * A subquery in FROM, JOIN or IN cannot use a column of the SELECT around it, or an alias of its ARRAY JOIN: ClickHouse
 * refuses it, except after JOIN LATERAL. So such a name is not found there, and in
 * FROM orders AS t JOIN (SELECT t.status FROM s3(...)), `t` is a column of s3() and not the table. Other aliases are
 * visible, and their columns are looked for in the subquery:
 *
 *   SELECT id + 1 AS next FROM orders JOIN (SELECT next FROM refunds) AS r ON ...      refunds.id + 1
 *
 * In one table, a name with dots is tried as the whole name of a column, then without the table in front of it, and
 * then as a part of a column: payload.user of a JSON column `payload`, or `items` of the Nested columns `items.sku`.
 *
 * An output column gets the short name, unless it may also mean an alias or a column of another table, or the join is a
 * RIGHT JOIN with USING:
 *
 *   SELECT o.id, c.id, c.city FROM orders AS o JOIN customers AS c ON ...     id, c.id, city
 *
 * With one JOIN, the left table never needs its name in front. With more of them it does.
 *
 * With USING, the value comes from the left table. For RIGHT JOIN it comes from the right one, for FULL JOIN from both.
 * The column must be there, so we also know that a table function has it: `id` in url(...) AS u JOIN customers USING (id).
 *
 * The name of a part may be in quotes as a whole: `payload.user` is the same as payload.user, unless a column has this
 * name. A table in front of it is not in the quotes: e.`payload.user`.
 *
 * A name that is not found may still belong to a table: `_file` is a virtual column, and the columns of a table
 * function are not known. If two tables are possible, the name stays unresolved, and its gap names the
 * functions that may have it.
 */
import type { Expression, Identifier } from '@/app/schema/parser';
import {
	addGap,
	addTableMention,
	createEnvironment,
	listScopes,
	markUsed,
	type Context,
	type Environment,
	type JoinedRelation,
	type Relation,
	type RelationColumn,
	type Scope,
	type SharedName,
} from './context';
import { evaluate } from './expressions';
import { leaveLambdas } from './lambdas';
import { createSource, listOutsideReads, mergeSources, strengthen } from './sources';
import type { ColumnSource, OutsideRead } from './types';

export type UsedColumn = {
	name: string;
	column: RelationColumn;
};

export type FoundColumns = {
	sources: ColumnSource[];
	columns: UsedColumn[];
	relation: Relation;
	qualifiers: number;
};

type FoundAlias = {
	kind: 'alias';
	name: string;
	expression: Expression;
	isPart: boolean;
	environment: Environment;
	unknown?: Scope;
};

type FoundOutside = FoundAlias | ({ kind: 'columns' } & FoundColumns);

type HiddenName = {
	kind: 'hidden';
	unknown: Scope;
	outside: FoundOutside | null;
};

export type FoundName = { kind: 'lambda-argument' } | FoundOutside | HiddenName;

export function readParts({ parts }: Identifier): string[] {
	return parts.map(({ text }) => text);
}

export function squeeze(text: string): string {
	return text.replace(/\s+/g, '');
}

export function resolveIdentifier(context: Context, identifier: Identifier, environment: Environment): ColumnSource[] {
	const name: FoundName | null = findName(identifier, environment);

	switch (name?.kind) {
		case 'lambda-argument':
			return [];
		case 'alias': {
			const sources: ColumnSource[] = evaluate(context, name.expression, name.environment);

			return mergeSources([
				...(name.isPart ? strengthen(sources, 'derive') : sources),
				...(name.unknown ? listPossibleSources(name.unknown, readParts(identifier)) : []),
			]);
		}
		case 'columns':
			addTableMention(context, identifier, name.relation, name.qualifiers);

			return name.sources;
		case 'hidden':
			addAmbiguousName(context, identifier, name);
	}

	const parts: string[] = readParts(identifier);
	const scopes: Scope[] = name ? [name.unknown] : listScopes(environment.scope).filter(({ isClosed }) => !isClosed);
	const owner: Scope | undefined = scopes.find(({ relations }) =>
		relations.some(({ relation }) => countOwnQualifiers(relation, parts) > 0),
	);

	owner?.relations.forEach(({ relation }) =>
		addTableMention(context, identifier, relation, countOwnQualifiers(relation, parts)),
	);

	const possible: ColumnSource[] =
		(owner ? [owner] : scopes).map((scope) => listPossibleSources(scope, parts)).find(({ length }) => length > 0) ?? [];

	if (possible.length === 1) {
		return possible;
	}

	if (!environment.hasOnlyConstants && !environment.outerArguments.has(parts[0])) {
		const reads: OutsideRead[] = listOutsideReads(possible);

		addGap(context, 'unresolved-name', parts.join('.'), reads.length > 0 ? { reads, from: listTables(possible) } : {});
	}

	return [];
}

function addAmbiguousName(context: Context, identifier: Identifier, { unknown, outside }: HiddenName): void {
	if (!outside) {
		return;
	}

	const parts: string[] = readParts(identifier);
	const possible: ColumnSource[] = listPossibleSources(unknown, parts);

	addGap(context, 'ambiguous-name', parts.join('.'), {
		columns: outside.kind === 'alias' ? evaluate(context, outside.expression, outside.environment) : outside.sources,
		reads: listOutsideReads(possible),
		from: listTables(possible),
	});
}

function listTables(sources: readonly ColumnSource[]): string[] {
	return [...new Set(sources.map(({ table }) => table))];
}

export function findName(identifier: Identifier, environment: Environment): FoundName | null {
	const parts: string[] = readParts(identifier);

	for (const [index, lambda] of environment.lambdas.entries()) {
		const alias: FoundName | null = lambda.arguments.has(parts[0])
			? { kind: 'lambda-argument' }
			: findAlias(identifier, parts, lambda.aliases, environment.scope, leaveLambdas(environment, index));

		if (alias) {
			return alias;
		}
	}

	const outsideLambdas: Environment = leaveLambdas(environment, environment.lambdas.length);

	const scopes: Scope[] = listScopes(environment.scope);

	let unknown: Scope | null = null;

	for (const [index, scope] of scopes.entries()) {
		const alias: FoundAlias | null = findAlias(identifier, parts, scope.aliases, scope, outsideLambdas);

		if (alias) {
			markUsed(scopes.slice(0, index + 1));

			return !unknown || scope.withAliases.has(alias.expression)
				? { ...alias, ...(unknown && { unknown }) }
				: { kind: 'hidden', unknown, outside: scope.isClosed ? null : alias };
		}

		if (scope.isClosed) {
			continue;
		}

		const found: FoundColumns | null = findInRelations(scope, parts);

		if (found) {
			markUsed(scopes.slice(0, index + 1));

			const columns: FoundOutside = { kind: 'columns', ...found };

			return unknown && found.qualifiers === 0 ? { kind: 'hidden', unknown, outside: columns } : columns;
		}

		unknown ??= scope.relations.some(({ relation }) => relation.hasUnknownColumns) ? scope : null;
	}

	markUsed(scopes.filter(({ isClosed }) => !isClosed));

	return null;
}

export function hasKnownTable(identifier: Identifier, { scope }: Environment): boolean {
	const parts: string[] = readParts(identifier);

	return listScopes(scope)
		.flatMap(({ relations }) => relations)
		.some(({ relation }) => countOwnQualifiers(relation, parts) > 0);
}

export function nameColumn(scope: Scope, parts: readonly string[]): string {
	const all: Relation[] = scope.relations.map(({ relation }) => relation);
	const owner: Relation | undefined = all.some(({ columns }) => findExact(columns, parts))
		? undefined
		: all.find((relation) => countOwnQualifiers(relation, parts) > 0);
	const column: string = parts.slice(owner ? countOwnQualifiers(owner, parts) : 0).join('.');
	const isFromRight: boolean = scope.relations.some(
		({ side, using }) => side === 'right' && using.some(({ name }) => name === column),
	);

	return owner && !isFromRight ? shortenName(scope, owner, parts, countOwnQualifiers(owner, parts)) : parts.join('.');
}

export function shortenName(
	scope: Scope,
	owner: Relation,
	parts: readonly string[],
	qualifiers: number = parts.length - 1,
): string {
	const names: string[][] = Array.from({ length: qualifiers + 1 }, (_, index) => parts.slice(qualifiers - index));

	return (names.find((name) => !isAmbiguous(scope, owner, name)) ?? parts).join('.');
}

export function findShared(relations: readonly JoinedRelation[], name: string): FoundColumns | null {
	const known: FoundColumns | null = relations.reduce<FoundColumns | null>(
		(found, { relation }) => found ?? findInRelation(relation, [name]),
		null,
	);
	const possible: Relation[] = relations
		.map(({ relation }) => relation)
		.filter(({ hasUnknownColumns }) => hasUnknownColumns);

	return known ?? (possible.length === 1 ? createSharedColumn(possible[0], name) : null);
}

export function findInRelation(relation: Relation, parts: readonly string[]): FoundColumns | null {
	const qualifiers: number = countOwnQualifiers(relation, parts);
	const isWhole: boolean = findExact(relation.columns, parts) !== undefined;

	return (
		(qualifiers > 0 && !isWhole ? findColumn(relation, parts, qualifiers) : null) ?? findColumn(relation, parts, 0)
	);
}

function listColumnStarts({ columnStarts }: Scope, relation: Relation): ReadonlySet<string> {
	const starts: ReadonlySet<string> =
		columnStarts.get(relation) ?? new Set(relation.columns.map(({ name }) => name.split('.', 1)[0]));

	columnStarts.set(relation, starts);

	return starts;
}

function isAmbiguous(scope: Scope, owner: Relation, parts: readonly string[]): boolean {
	const { relations, aliases }: Scope = scope;
	const [first] = parts;
	const isLeftOfOneJoin: boolean = relations.length === 2 && relations[0].relation === owner;
	const others: Relation[] = isLeftOfOneJoin
		? []
		: relations.map(({ relation }) => relation).filter((relation) => relation !== owner);

	return (
		aliases.has(first) ||
		others.some(
			(relation) =>
				relation.names.includes(first) ||
				relation.table?.endsWith(`.${first}`) ||
				listColumnStarts(scope, relation).has(first),
		)
	);
}

function countOwnQualifiers({ names, table }: Relation, parts: readonly string[]): number {
	const [first, second] = parts;

	if (parts.length > 1 && (names.includes(first) || table?.endsWith(`.${first}`))) {
		return 1;
	}

	return parts.length > 2 && table === `${first}.${second}` ? 2 : 0;
}

function findAlias(
	identifier: Identifier,
	parts: readonly string[],
	aliases: ReadonlyMap<string, Expression>,
	owner: Scope,
	user: Environment,
): FoundAlias | null {
	const { scope, resolving }: Environment = user;
	const environmentOf = (expression: Expression): Environment =>
		owner !== scope && owner.arrayJoined.has(expression) ? createEnvironment(owner, resolving) : user;
	const isVisible = (expression: Expression | undefined): expression is Expression =>
		expression !== undefined &&
		expression !== identifier &&
		!resolving.has(expression) &&
		!(owner.isClosed && owner.arrayJoined.has(expression));
	const name: string = parts.join('.');
	const whole: Expression | undefined = aliases.get(name);

	if (isVisible(whole)) {
		return { kind: 'alias', name, expression: whole, isPart: false, environment: environmentOf(whole) };
	}

	const start: Expression | undefined = aliases.get(parts[0]);
	const isTable: boolean = owner.relations.some(({ relation: { names } }) => names.includes(parts[0]));

	return parts.length > 1 && !isTable && isVisible(start)
		? { kind: 'alias', name: parts[0], expression: start, isPart: true, environment: environmentOf(start) }
		: null;
}

function findInRelations({ relations }: Scope, parts: readonly string[]): FoundColumns | null {
	const qualified: FoundColumns | undefined = relations
		.filter(({ relation }) => countOwnQualifiers(relation, parts) > 0)
		.flatMap(({ relation }) => {
			const found: FoundColumns | null = findInRelation(relation, parts);

			return found ? [found] : [];
		})[0];

	if (qualified) {
		return qualified;
	}

	let found: FoundColumns | null = null;

	for (const [index, joined] of relations.entries()) {
		const { relation, side, using }: JoinedRelation = joined;

		const shared: SharedName | undefined = parts.length > 1 ? undefined : using.find(({ name }) => name === parts[0]);

		if (!shared) {
			found ??= findInRelation(relation, parts);
			continue;
		}

		const left: FoundColumns | null = found ?? findShared(relations.slice(0, index), parts[0]);
		const right: FoundColumns | null = findShared([joined], shared.rightName);

		found = side === 'left' ? left : side === 'right' ? right : left && right && uniteFound(left, right);

		if (!found) {
			return null;
		}
	}

	return found;
}

function uniteFound(left: FoundColumns, right: FoundColumns): FoundColumns {
	return {
		...left,
		sources: strengthen([...left.sources, ...right.sources], 'derive'),
		columns: [...left.columns, ...right.columns],
	};
}

function createSharedColumn(relation: Relation, name: string): FoundColumns | null {
	const source: ColumnSource | null = createSource(relation, name);

	if (!source) {
		return null;
	}

	const column: RelationColumn = {
		name,
		isNameExact: true,
		computedKind: null,
		sources: [source],
		expressions: [],
		explanations: [],
	};

	return { sources: column.sources, columns: [{ name, column }], relation, qualifiers: 0 };
}

function listPossibleSources({ relations }: Scope, parts: readonly string[]): ColumnSource[] {
	const tables: Relation[] = relations.map(({ relation }) => relation).filter(({ table }) => table !== null);
	const owner: Relation | undefined = tables.find((relation) => countOwnQualifiers(relation, parts) > 0);
	const column: string[] = parts.slice(owner ? countOwnQualifiers(owner, parts) : 0);
	const isVirtual: boolean = column[0].startsWith('_');
	const possible: Relation[] = (owner ? [owner] : tables).filter(
		({ hasUnknownColumns }) => hasUnknownColumns || isVirtual,
	);

	return (isVirtual ? possible.slice(0, 1) : possible)
		.map((relation) => createSource(relation, column.join('.')))
		.filter((source) => source !== null);
}

function findExact(columns: readonly RelationColumn[], parts: readonly string[]): RelationColumn | undefined {
	const path: string = parts.join('.');

	return columns.find(({ name }) => name === path) ?? columns.find(({ name }) => squeeze(name) === squeeze(path));
}

function findColumn(relation: Relation, allParts: readonly string[], qualifiers: number): FoundColumns | null {
	const { columns }: Relation = relation;
	const place: Pick<FoundColumns, 'relation' | 'qualifiers'> = { relation, qualifiers };
	const parts: string[] = allParts.slice(qualifiers);
	const toUsed = (column: RelationColumn): UsedColumn => ({
		name: [...allParts.slice(0, qualifiers), column.name].join('.'),
		column,
	});
	const exact: RelationColumn | undefined = findExact(columns, parts);

	if (exact) {
		return { ...place, sources: exact.sources, columns: [toUsed(exact)] };
	}

	const words: string[] = parts.join('.').split('.');
	const owner: RelationColumn | undefined = words
		.map((_, index) => words.slice(0, words.length - index).join('.'))
		.flatMap((prefix) => columns.find(({ name }) => name === prefix) ?? [])[0];

	if (owner) {
		return { ...place, sources: strengthen(owner.sources, 'derive'), columns: [toUsed(owner)] };
	}

	const nested: RelationColumn[] = columns.filter(({ name }) => name.startsWith(`${parts.join('.')}.`));

	return nested.length > 0
		? {
				...place,
				sources: mergeSources(
					strengthen(
						nested.flatMap(({ sources }) => sources),
						'derive',
					),
				),
				columns: nested.map(toUsed),
			}
		: null;
}
