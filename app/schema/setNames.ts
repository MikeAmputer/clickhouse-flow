/**
 * Decides what the names after IN are, so that the links and the sandbox get only names of other tables:
 *
 *   SELECT id FROM shop.orders WHERE id IN ids                         ids is a column of shop.orders: left out
 *   SELECT id FROM (SELECT id FROM shop.orders) WHERE id IN ids        ids is a table
 *
 * Column lineage knows the order in which ClickHouse looks for a name, see columnLineage/identifiers.ts. If it cannot
 * tell, the name stays as names.ts found it. The links then use its `mayBeColumn`: such a table is not called missing. The
 * sandbox takes every name that is left for a table, so that it never reads a real one by mistake.
 *
 * Outside of a query, for example in a DEFAULT, such a name may only be a column of the table itself.
 */
import { resolveConditionNames, resolveQueryNames, type Catalog, type ResolvedNames } from './columnLineage';
import { findQueryDatabases, sourceTextDatabases } from './catalog';
import type { DictionaryLoading, ObjectDefinition, SourceText } from './definition';
import { contains, type NameUse } from './names';
import type { Query, SourceRange } from './parser';
import type { TableEntry } from './SchemaModel';

export type SourceNames = {
	names: NameUse[];
	tableMentions: SourceRange[];
};

type SetUse = Extract<NameUse, { kind: 'set' }>;

const maxSteps = 10_000;

export function listStatementNames({ table, definition, columns }: TableEntry, catalog: Catalog): NameUse[] {
	const { statement, names }: ObjectDefinition = definition;
	const query: Query | null = statement?.query ?? null;

	if (!names.some(isOpenSet)) {
		return names;
	}

	const { sets }: Pick<ResolvedNames, 'sets'> = query
		? resolveQueryNames(table.createCommand, query, names, catalog, findQueryDatabases(table), maxSteps)
		: { sets: new Map() };
	const isOwnColumn = ({ node: { parts } }: SetUse): boolean =>
		columns.some(({ name }) => name === parts[0].text || name === parts.map(({ text }) => text).join('.'));
	const isInQuery = ({ node }: SetUse): boolean => query !== null && contains(query, node);

	return settleSets(
		names.filter((use) => !isOpenSet(use) || isInQuery(use) || !(use.mayBeColumn || isOwnColumn(use))),
		sets,
	);
}

export function resolveSourceNames({ definition: { loading } }: TableEntry, catalog: Catalog): SourceNames {
	const { sourceText, query, table }: Partial<DictionaryLoading> = loading ?? {};

	if (!sourceText) {
		return { names: [], tableMentions: [] };
	}

	const { sets, tableMentions }: ResolvedNames = resolveSourceText(sourceText, query ?? null, table ?? null, catalog);

	return { names: settleSets(sourceText.names, sets), tableMentions };
}

function resolveSourceText(
	{ text, names, conditions }: SourceText,
	query: Query | null,
	table: string | null,
	catalog: Catalog,
): ResolvedNames {
	if (query) {
		return resolveQueryNames(text, query, names, catalog, sourceTextDatabases, maxSteps);
	}

	return table === null
		? { sets: new Map(), tableMentions: [] }
		: resolveConditionNames(text, conditions, names, table, catalog, sourceTextDatabases, maxSteps);
}

function settleSets(names: readonly NameUse[], sets: ResolvedNames['sets']): NameUse[] {
	return names.flatMap((use): NameUse[] => {
		if (!isOpenSet(use)) {
			return [use];
		}

		switch (sets.get(use.node.start)) {
			case 'local':
				return [];
			case 'table':
				return [{ ...use, mayBeColumn: false }];
			case 'unknown':
				return [{ ...use, mayBeColumn: true }];
			default:
				return [use];
		}
	});
}

function isOpenSet(use: NameUse): use is SetUse {
	return use.kind === 'set' && !use.isCommonTable;
}
