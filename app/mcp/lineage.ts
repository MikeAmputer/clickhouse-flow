import { listPossibleReads } from '@/app/schema/possibleReads';
import type { SchemaModel, EdgeType, TableEntry } from '@/app/schema/SchemaModel';

export type LineageEdgeType = EdgeType | 'refresh';

export type Edge = {
	from: string;
	to: string;
	type: LineageEdgeType;
	through?: string;
};

export type Direction = 'upstream' | 'downstream';

export type ReachedTable = {
	table: string;
	depth: number;
};

export type PossibleReader = {
	table: string;
	through: string[];
	mayRead: string[];
};

export type Walk = {
	tables: ReachedTable[];
	edges: Edge[];
	truncated: boolean;
	waitedOn: Set<string>;
};

export function getEdges(model: SchemaModel): Edge[] {
	const edges: Map<string, Edge> = new Map();
	const entries: ReadonlyMap<string, TableEntry> = model.getEntries();
	const add = (from: string, to: string, type: LineageEdgeType, through?: string): void => {
		const key: string = JSON.stringify([from, to]);

		if (from !== to && entries.has(from) && entries.has(to) && !edges.has(key)) {
			edges.set(key, { from, to, type, ...(through && { through }) });
		}
	};

	model.getDataFlow().forEach(({ source, target, type, through }) => add(source, target, type, through));

	entries.forEach((entry) => {
		if (entry.kind === 'refreshable-materialized-view') {
			entry.refresh.dependsOn.forEach((dependency) => add(dependency, entry.fullName, 'refresh'));
		}
	});

	return [...edges.values()];
}

export function findPossibleReaders(
	{ model, edges }: { model: SchemaModel; edges: readonly Edge[] },
	names: readonly string[],
	known: ReadonlySet<string>,
): PossibleReader[] {
	const entries: ReadonlyMap<string, TableEntry> = model.getEntries();
	const linked: ReadonlySet<string> = new Set(edges.map(({ from, to }) => JSON.stringify([from, to])));
	const read: TableEntry[] = names.flatMap((name) => entries.get(name) ?? []);

	return [...entries.values()]
		.filter(({ fullName }) => !known.has(fullName))
		.flatMap((entry): PossibleReader[] => {
			const candidates: TableEntry[] = read.filter(
				({ fullName }) => !linked.has(JSON.stringify([fullName, entry.fullName])),
			);
			const found = listPossibleReads(entry)
				.map(({ through, isPossible }) => ({
					through,
					tables: candidates.filter(({ table }) => isPossible(table.database, table.name)),
				}))
				.filter(({ tables }) => tables.length > 0);

			return found.length > 0
				? [
						{
							table: entry.fullName,
							through: [...new Set(found.map(({ through }) => through))],
							mayRead: [...new Set(found.flatMap(({ tables }) => tables.map(({ fullName }) => fullName)))],
						},
					]
				: [];
		});
}

export function walk(edges: Edge[], start: string, direction: Direction, maxDepth = Infinity): Walk {
	const [near, far]: ['from' | 'to', 'from' | 'to'] = direction === 'downstream' ? ['from', 'to'] : ['to', 'from'];

	const adjacent: Map<string, Edge[]> = new Map();

	edges.forEach((edge) => {
		const list: Edge[] = adjacent.get(edge[near]) ?? [];
		list.push(edge);
		adjacent.set(edge[near], list);
	});

	const continuesPast = (edge: Edge): boolean => direction === 'downstream' || edge.type !== 'refresh';

	const depths: Map<string, number> = new Map([[start, 0]]);
	const expandAt: Map<string, number> = new Map([[start, 0]]);
	const walked: Edge[] = [];
	const queue: string[] = [start];
	let truncated = false;

	const leadsFurther = (edge: Edge): boolean =>
		!depths.has(edge[far]) ||
		(continuesPast(edge) &&
			!expandAt.has(edge[far]) &&
			(adjacent.get(edge[far]) ?? []).some((beyond) => !depths.has(beyond[far])));

	for (const current of queue) {
		const depth = expandAt.get(current) as number;
		const next: Edge[] = adjacent.get(current) ?? [];

		if (depth >= maxDepth) {
			truncated ||= next.some(leadsFurther);
			continue;
		}

		next.forEach((edge) => {
			walked.push(edge);

			if (!depths.has(edge[far])) {
				depths.set(edge[far], depth + 1);
			}

			if (continuesPast(edge) && !expandAt.has(edge[far])) {
				expandAt.set(edge[far], depth + 1);
				queue.push(edge[far]);
			}
		});
	}

	const reached: string[] = [...depths.keys()].slice(1);

	return {
		tables: reached.map((table) => ({ table, depth: depths.get(table) as number })),
		edges: walked,
		truncated,
		waitedOn: new Set(reached.filter((table) => !expandAt.has(table))),
	};
}
