import type { SchemaModel, EdgeType, TableEdge, TableEntry } from '@/app/schema/SchemaModel';

export type LineageEdgeType = EdgeType | 'refresh';

export type Edge = {
	from: string;
	to: string;
	type: LineageEdgeType;
};

export type Direction = 'upstream' | 'downstream';

export type ReachedTable = {
	table: string;
	depth: number;
};

export type Walk = {
	tables: ReachedTable[];
	edges: Edge[];
	truncated: boolean;
	waitedOn: Set<string>;
};

export function getEdges(model: SchemaModel): Edge[] {
	const tableEdges: TableEdge[] = model.getEdges();
	const edges: Map<string, Edge> = new Map();
	const entries: Map<string, TableEntry> = new Map(
		model.getTables((entry): [string, TableEntry] => [entry.fullName, entry]),
	);
	const add = (from: string, to: string, type: LineageEdgeType): void => {
		const key: string = JSON.stringify([from, to]);

		if (from !== to && entries.has(from) && entries.has(to) && !edges.has(key)) {
			edges.set(key, { from, to, type });
		}
	};

	tableEdges.forEach(({ source, target, type }) => add(source, target, type));

	tableEdges.forEach(({ source, target, type }) => {
		if (type === 'distributed' && entries.get(source)?.definition.distributed?.localTable === target) {
			add(target, source, type);
		}
	});

	entries.forEach((entry) => {
		if (entry.kind === 'refreshable-materialized-view') {
			entry.refresh.dependsOn.forEach((dependency) => add(dependency, entry.fullName, 'refresh'));
		}
	});

	return [...edges.values()];
}

export function walk(edges: Edge[], start: string, direction: Direction, maxDepth: number = Infinity): Walk {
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
