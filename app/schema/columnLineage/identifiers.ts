/**
 * Finds the column that a name means. ClickHouse looks for it in this order (tryResolveIdentifier in
 * src/Analyzer/Resolve/QueryAnalyzer.cpp), first in the SELECT itself and then in the ones around it:
 *
 *   1. an argument of a lambda, which is not a column
 *   2. an alias of the same SELECT
 *   3. a column of what the SELECT reads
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
 *
 * A name that is not found may still belong to a table: `_file` is a virtual column, and the columns of a table
 * function are not known. If two tables are possible, the name stays unresolved.
 */
import type { Expression, Identifier } from '@/app/schema/parser';
import {
	addGap,
	createEnvironment,
	listScopes,
	type Context,
	type Environment,
	type Relation,
	type RelationColumn,
	type Scope,
} from './context';
import { evaluate } from './expressions';
import { mergeSources, strengthen } from './sources';
import type { ColumnSource } from './types';

export function readParts({ parts }: Identifier): string[] {
	return parts.map(({ text }) => text);
}

export function squeeze(text: string): string {
	return text.replace(/\s+/g, '');
}

export function resolveIdentifier(context: Context, identifier: Identifier, environment: Environment): ColumnSource[] {
	const parts: string[] = readParts(identifier);

	if (environment.lambdaArguments.has(parts[0])) {
		return [];
	}

	const scopes: Scope[] = listScopes(environment.scope);

	for (const scope of scopes) {
		const inner: Environment =
			scope === environment.scope ? environment : createEnvironment(scope, environment.resolving);
		const found: ColumnSource[] | null =
			resolveAlias(context, identifier, parts, inner) ?? findInRelations(scope, parts);

		if (found) {
			return found;
		}
	}

	for (const scope of scopes) {
		const found: ColumnSource | null = guessTable(scope, parts);

		if (found) {
			return [found];
		}
	}

	addGap(context, 'unresolved-name', parts.join('.'));

	return [];
}

export function nameColumn(scope: Scope, parts: readonly string[]): string {
	const all: Relation[] = scope.relations.map(({ relation }) => relation);
	const owner: Relation | undefined = all.some(({ columns }) => findExact(columns, parts))
		? undefined
		: all.find((relation) => countOwnQualifiers(relation, parts) > 0);
	const column: string = parts.slice(owner ? countOwnQualifiers(owner, parts) : 0).join('.');
	const isFromRight: boolean = scope.relations.some(({ side, using }) => side === 'right' && using.includes(column));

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

export function findInRelation(relation: Relation, parts: readonly string[]): ColumnSource[] | null {
	const qualifiers: number = countOwnQualifiers(relation, parts);

	return (
		findExact(relation.columns, parts)?.sources ??
		(qualifiers > 0 ? findColumn(relation.columns, parts.slice(qualifiers)) : null) ??
		findColumn(relation.columns, parts)
	);
}

function isAmbiguous({ relations, aliases }: Scope, owner: Relation, parts: readonly string[]): boolean {
	const [first] = parts;
	const isLeftOfOneJoin: boolean = relations.length === 2 && relations[0].relation === owner;
	const others: Relation[] = isLeftOfOneJoin
		? []
		: relations.map(({ relation }) => relation).filter((relation) => relation !== owner);

	return (
		aliases.has(first) ||
		others.some(
			({ names, table, columns }) =>
				names.includes(first) ||
				table?.endsWith(`.${first}`) ||
				columns.some(({ name }) => name.split('.', 1)[0] === first),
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

function resolveAlias(
	context: Context,
	identifier: Identifier,
	parts: readonly string[],
	environment: Environment,
): ColumnSource[] | null {
	const { scope, resolving }: Environment = environment;
	const isVisible = (expression: Expression | undefined): expression is Expression =>
		expression !== undefined && expression !== identifier && !resolving.has(expression);
	const whole: Expression | undefined = scope.aliases.get(parts.join('.'));

	if (isVisible(whole)) {
		return evaluate(context, whole, environment);
	}

	const start: Expression | undefined = scope.aliases.get(parts[0]);
	const isTable: boolean = scope.relations.some(({ relation: { names } }) => names.includes(parts[0]));

	return parts.length > 1 && !isTable && isVisible(start)
		? strengthen(evaluate(context, start, environment), 'derive')
		: null;
}

function findInRelations({ relations }: Scope, parts: readonly string[]): ColumnSource[] | null {
	const qualified: ColumnSource[] | undefined = relations
		.filter(({ relation }) => countOwnQualifiers(relation, parts) > 0)
		.flatMap(({ relation }) => {
			const sources: ColumnSource[] | null = findInRelation(relation, parts);

			return sources ? [sources] : [];
		})[0];

	return (
		qualified ??
		relations.reduce<ColumnSource[] | null>((found, { relation, side, using }) => {
			const here: ColumnSource[] | null = findInRelation(relation, parts);

			if (!found || !here || parts.length > 1 || !using.includes(parts[0]) || side === 'left') {
				return found ?? here;
			}

			return side === 'right' ? here : strengthen([...found, ...here], 'derive');
		}, null)
	);
}

function guessTable({ relations }: Scope, parts: readonly string[]): ColumnSource | null {
	const tables: Relation[] = relations.map(({ relation }) => relation).filter(({ table }) => table !== null);
	const owner: Relation | undefined = tables.find((relation) => countOwnQualifiers(relation, parts) > 0);
	const column: string[] = parts.slice(owner ? countOwnQualifiers(owner, parts) : 0);
	const isVirtual: boolean = column[0].startsWith('_');
	const possible: Relation[] = (owner ? [owner] : tables).filter(
		({ hasUnknownColumns }) => hasUnknownColumns || isVirtual,
	);
	const table: string | null = possible[0]?.table ?? null;

	return table && (possible.length === 1 || isVirtual) ? { table, column: column.join('.'), transform: 'copy' } : null;
}

function findExact(columns: readonly RelationColumn[], parts: readonly string[]): RelationColumn | undefined {
	const path: string = parts.join('.');

	return columns.find(({ name }) => name === path) ?? columns.find(({ name }) => squeeze(name) === squeeze(path));
}

function findColumn(columns: readonly RelationColumn[], parts: readonly string[]): ColumnSource[] | null {
	const exact: RelationColumn | undefined = findExact(columns, parts);

	if (exact) {
		return exact.sources;
	}

	const owner: RelationColumn | undefined = parts
		.map((_, index) => parts.slice(0, parts.length - index).join('.'))
		.flatMap((prefix) => columns.find(({ name }) => name === prefix) ?? [])[0];

	if (owner) {
		return strengthen(owner.sources, 'derive');
	}

	const nested: RelationColumn[] = columns.filter(({ name }) => name.startsWith(`${parts.join('.')}.`));

	return nested.length > 0
		? mergeSources(
				strengthen(
					nested.flatMap(({ sources }) => sources),
					'derive',
				),
			)
		: null;
}
