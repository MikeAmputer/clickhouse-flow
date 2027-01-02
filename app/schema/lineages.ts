/**
 * Splits tables into lineages: groups that are connected by edges, in any direction. The canvas places each of them on
 * its own, and the sandbox copies one. A table without edges is a lineage of its own.
 */
import type { TableEdge } from './SchemaModel';

export function groupLineages(tables: string[], links: readonly Pick<TableEdge, 'source' | 'target'>[]): string[][] {
	const parents: Map<string, string> = new Map(tables.map((table): [string, string] => [table, table]));

	const findRoot = (table: string): string => {
		const parent = parents.get(table) as string;

		if (parent === table) {
			return table;
		}

		const root: string = findRoot(parent);
		parents.set(table, root);

		return root;
	};

	links.forEach((link) => {
		parents.set(findRoot(link.source), findRoot(link.target));
	});

	const groups: Map<string, string[]> = new Map();

	tables.forEach((table) => {
		const root: string = findRoot(table);

		groups.set(root, [...(groups.get(root) ?? []), table]);
	});

	return Array.from(groups.values());
}
