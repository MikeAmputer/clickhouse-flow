import { ChModel, type TableEntry } from '@/app/schema/ChModel';
import { findDistributedLocalTable } from '@/app/schema/ChReferences';

export type EdgeType = 'data' | 'join' | 'distributed' | 'refresh';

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
	waitedOn: Set<string>;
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

	const entries: Map<string, TableEntry> = new Map(
		model.getTables((entry): [string, TableEntry] => [entry.fullName, entry]),
	);
	const add = (from: string, to: string, type: EdgeType): void => {
		const key = keyOf([from, to]);

		if (from !== to && entries.has(from) && entries.has(to) && !edges.has(key)) {
			edges.set(key, { from, to, type });
		}
	};

	model.getDistributedTransitions().forEach(([source, target]) => {
		const entry: TableEntry | undefined = entries.get(source);

		if (entry && findDistributedLocalTable(entry.table) === target) {
			add(target, source, 'distributed');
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
