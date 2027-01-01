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
 * Results are kept in the SELECT that declares the name, one for each combination of open and closed SELECTs around it. A
 * recursive query is a new SELECT in each round, so a name from its own WITH, as in WITH s AS (SELECT * FROM r), never keeps
 * the result of an earlier round.
 */
import type { CommonTable, Select, Query } from '@/app/schema/parser';
import { createScope, listScopes, type CommonTableEntry, type Context, type Scope } from './context';
import { resolveQuery, resolveSelectOrQuery } from './queries';
import { strengths } from './sources';
import type { OutputColumn } from './types';

export function findCommonTable(context: Context, name: string, scope: Scope): OutputColumn[] | null {
	for (const owner of listScopes(scope)) {
		const recursive: OutputColumn[] | undefined = owner.recursiveColumns.get(name);

		if (recursive) {
			return recursive;
		}

		const found = owner.commonTables.get(name);

		if (found && !context.openCommonTables.has(found.element)) {
			const visible: string = listScopes(owner)
				.map(({ isClosed }) => (isClosed ? 'closed' : 'open'))
				.join();
			const columns: OutputColumn[] = found.columns.get(visible) ?? resolveCommonTable(context, found, owner);

			found.columns.set(visible, columns);

			return columns;
		}
	}

	return null;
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
