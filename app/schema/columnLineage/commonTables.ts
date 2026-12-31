/**
 * Resolves the names from WITH.
 *
 * Inside its own query, a name from WITH means something else: in WITH orders AS (SELECT * FROM orders) the second
 * `orders` is a table. With RECURSIVE it is the result so far, which starts as the first SELECT of the UNION. So such a
 * query is resolved again until it finds no new sources and expressions.
 */
import type { CommonTable, Select, Query } from '@/app/schema/parser';
import { createScope, listScopes, type Context, type Scope } from './context';
import { resolveQuery, resolveSelectOrQuery } from './queries';
import type { OutputColumn } from './types';

export function findCommonTable(context: Context, name: string, scope: Scope): OutputColumn[] | null {
	for (const owner of listScopes(scope)) {
		const recursive: OutputColumn[] | undefined = owner.recursiveColumns.get(name);

		if (recursive) {
			return recursive;
		}

		const found = owner.commonTables.get(name);

		if (found && !context.openCommonTables.has(found.element)) {
			return resolveCommonTable(context, found.element, found.isRecursive, owner);
		}
	}

	return null;
}

function resolveCommonTable(
	context: Context,
	element: CommonTable,
	isRecursive: boolean,
	owner: Scope,
): OutputColumn[] {
	const known: OutputColumn[] | undefined = context.commonTableColumns.get(element);

	if (known) {
		return known;
	}

	context.openCommonTables.add(element);

	const base: Select | Query | undefined = element.query.selects[0];
	const isRepeated: boolean = isRecursive && base !== undefined && element.query.selects.length > 1;
	const columns: OutputColumn[] = isRepeated
		? resolveRecursive(context, element, renameColumns(resolveSelectOrQuery(context, base, owner), element), owner)
		: renameColumns(resolveQuery(context, element.query, owner), element);

	context.openCommonTables.delete(element);
	context.commonTableColumns.set(element, columns);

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

	return countOrigins(next) > countOrigins(previous) ? resolveRecursive(context, element, next, owner) : next;
}

function countOrigins(columns: readonly OutputColumn[]): number {
	return columns.reduce(
		(count, { sources, expressions }) =>
			count + sources.length + sources.filter(({ onlyChooses }) => !onlyChooses).length + expressions.length,
		0,
	);
}

function renameColumns(columns: readonly OutputColumn[], { columnNames }: CommonTable): OutputColumn[] {
	return columns.map((column, index) => {
		const name: string | undefined = columnNames[index]?.text;

		return name === undefined ? column : { ...column, name, isNameExact: true };
	});
}
