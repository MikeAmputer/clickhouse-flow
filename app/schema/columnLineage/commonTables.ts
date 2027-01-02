/**
 * Resolves the names from WITH.
 *
 * Inside its own query, a name from WITH means something else: in WITH orders AS (SELECT * FROM orders) the second
 * `orders` is a table. With RECURSIVE it is the result so far, which starts as the first SELECT of the UNION. So such a
 * query is resolved again until nothing changes: in SELECT b, c, c + 1 FROM r the third column reaches the first one only
 * after two rounds.
 *
 * The place where the name is used decides which columns from outside its query may use. After FROM orders JOIN q there are
 * none, but in SELECT (SELECT m FROM q) FROM orders it may use the columns of orders.
 *
 * A query that used no name from outside means the same everywhere, so it is resolved only once. `usage` of the SELECTs
 * around it tells this: a name found outside marks every SELECT up to the one that has it. A name found nowhere, such as a
 * column of url(), marks only the open ones, because their tables may still have it.
 *
 * If all of them are closed, the result is right for a later place too, also if a table there has the name. ClickHouse
 * refuses the whole query if a name is not found in one place. So here `status` is certainly a column of url():
 *
 *   WITH q AS (SELECT max(status) AS m FROM url(...)) SELECT (SELECT m FROM q) FROM orders JOIN q ON ...
 *
 * Any other result is kept in the SELECT that declares the name, one for each combination of open and closed SELECTs around
 * it. A recursive query is a new SELECT in each round, so a name from its own WITH, as in WITH s AS (SELECT * FROM r), never
 * keeps the result of an earlier round.
 */
import type { CommonTable, Select, Query } from '@/app/schema/parser';
import { createScope, listScopes, markUsed, type CommonTableEntry, type Context, type Scope } from './context';
import { resolveQuery, resolveSelectOrQuery } from './queries';
import { strengths } from './sources';
import type { OutputColumn } from './types';

export function findCommonTable(context: Context, name: string, scope: Scope): OutputColumn[] | null {
	const scopes: Scope[] = listScopes(scope);

	for (const [index, owner] of scopes.entries()) {
		const recursive: OutputColumn[] | undefined = owner.recursiveColumns.get(name);

		if (recursive) {
			markUsed(scopes.slice(0, index + 1));

			return recursive;
		}

		const found = owner.commonTables.get(name);

		if (found && !context.openCommonTables.has(found.element)) {
			return context.commonTableColumns.get(found.element) ?? findColumns(context, found, scopes.slice(index));
		}
	}

	return null;
}

function findColumns(context: Context, entry: CommonTableEntry, scopes: readonly Scope[]): OutputColumn[] {
	const [owner]: readonly Scope[] = scopes;
	const visible: string = scopes.map(({ isClosed }) => (isClosed ? 'closed' : 'open')).join();
	const known: OutputColumn[] | undefined = entry.columns.get(visible);

	if (known) {
		markUsed(scopes);

		return known;
	}

	const { isUsed }: Scope['usage'] = owner.usage;

	owner.usage.isUsed = false;

	const columns: OutputColumn[] = resolveCommonTable(context, entry, owner);

	if (owner.usage.isUsed) {
		entry.columns.set(visible, columns);
	} else {
		context.commonTableColumns.set(entry.element, columns);
	}

	owner.usage.isUsed ||= isUsed;

	return columns;
}

function resolveCommonTable(
	context: Context,
	{ element, isRecursive }: CommonTableEntry,
	owner: Scope,
): OutputColumn[] {
	context.openCommonTables.add(element);

	const base: Select | Query | undefined = element.query.selects[0];
	const isRepeated: boolean = isRecursive && base !== undefined && element.query.selects.length > 1;
	const columns: OutputColumn[] = isRepeated
		? resolveRecursive(context, element, renameColumns(resolveSelectOrQuery(context, base, owner), element), owner)
		: renameColumns(resolveQuery(context, element.query, owner), element);

	context.openCommonTables.delete(element);

	return columns;
}

function resolveRecursive(
	context: Context,
	element: CommonTable,
	previous: OutputColumn[],
	owner: Scope,
): OutputColumn[] {
	const scope: Scope = createScope(owner);

	scope.recursiveColumns.set(element.name.text, previous);

	const next: OutputColumn[] = renameColumns(resolveQuery(context, element.query, scope), element);

	return countFindings(next) > countFindings(previous) ? resolveRecursive(context, element, next, owner) : next;
}

function countFindings(columns: readonly OutputColumn[]): number {
	return columns.reduce(
		(count, { sources, expressions, explanations }) =>
			count +
			sources.length +
			sources.filter(({ onlyChooses }) => !onlyChooses).length +
			sources.reduce((sum, { transform }) => sum + strengths[transform], 0) +
			expressions.length +
			explanations.length,
		0,
	);
}

function renameColumns(columns: readonly OutputColumn[], { columnNames }: CommonTable): OutputColumn[] {
	return columns.map((column, index) => {
		const name: string | undefined = columnNames[index]?.text;

		return name === undefined ? column : { ...column, name, isNameExact: true };
	});
}
