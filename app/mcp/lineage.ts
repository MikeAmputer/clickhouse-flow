import { ChModel } from '@/app/schema/ChModel';

export type EdgeType = 'data' | 'join' | 'distributed';

export type Edge = {
	from: string;
	to: string;
	type: EdgeType;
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
};

export function getEdges(model: ChModel): Edge[] {
	const keyOf = ([source, target]: [string, string]): string => JSON.stringify([source, target]);

	const joins: Set<string> = new Set(model.getJoinTransitions().map(keyOf));
	const distributed: Set<string> = new Set(model.getDistributedTransitions().map(keyOf));
	const edges: Map<string, Edge> = new Map();

	model.getTransitions().forEach((transition) => {
		const key = keyOf(transition);
		const [from, to] = transition;

		if (from === to || edges.has(key)) {
			return;
		}

		const type: EdgeType = joins.has(key) ? 'join' : distributed.has(key) ? 'distributed' : 'data';

		edges.set(key, { from, to, type });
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

	const depths: Map<string, number> = new Map([[start, 0]]);
	const walked: Edge[] = [];
	const queue: string[] = [start];
	let truncated = false;

	for (const current of queue) {
		const depth = depths.get(current) as number;
		const next: Edge[] = adjacent.get(current) ?? [];

		if (depth >= maxDepth) {
			truncated ||= next.some((edge) => !depths.has(edge[far]));
			continue;
		}

		next.forEach((edge) => {
			walked.push(edge);

			if (!depths.has(edge[far])) {
				depths.set(edge[far], depth + 1);
				queue.push(edge[far]);
			}
		});
	}

	return {
		tables: queue.slice(1).map((table) => ({ table, depth: depths.get(table) as number })),
		edges: walked,
		truncated,
	};
}
