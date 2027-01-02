import { listPossibleReads } from '@/app/schema/possibleReads';
import type { ColumnRef } from '@/app/schema/columnLineage';
import { keyOfColumn, type ColumnPath } from '@/app/schema/columnTrace';
import type { SchemaModel, EdgeType, TableEntry } from '@/app/schema/SchemaModel';

export type LineageEdgeType = EdgeType | 'refresh';

export type Edge = {
	from: string;
	to: string;
	type: LineageEdgeType;
	through?: string;
};

export type TableRead = {
	reader: string;
	table: string;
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

export type TableUse = 'reads' | 'joins' | 'writes' | 'distributes' | 'waits_for' | 'may_read';

export type RowEffects = {
	affected: string[];
	tables: string[];
	truncated: boolean;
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
					tables: candidates.filter(isPossible),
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

function nameUse(entry: TableEntry, owner: TableEntry, { from, type }: Edge): TableUse | null {
	const isReader: boolean = from === owner.fullName;

	if (type === 'refresh') {
		return isReader ? 'waits_for' : null;
	}

	if (type === 'distributed') {
		return entry.definition.distributed ? 'distributes' : null;
	}

	if (isReader) {
		return type === 'join' ? 'joins' : entry.kind === 'table' ? null : 'reads';
	}

	const isWriter: boolean =
		entry.kind === 'materialized-view' ||
		entry.kind === 'refreshable-materialized-view' ||
		entry.definition.bufferTarget !== null;

	return owner.kind === 'table' && type === 'data' && isWriter ? 'writes' : null;
}

export function findTableUses(
	schema: { model: SchemaModel; edges: readonly Edge[] },
	owners: readonly TableEntry[],
): Map<string, TableUse[]> {
	const entries: ReadonlyMap<string, TableEntry> = schema.model.getEntries();
	const names: ReadonlySet<string> = new Set(owners.map(({ fullName }) => fullName));
	const uses: Map<string, TableUse[]> = new Map();

	owners.forEach((owner) =>
		schema.edges
			.filter(({ from, to }) => from === owner.fullName || to === owner.fullName)
			.forEach((edge) => {
				const other: TableEntry | undefined = entries.get(edge.from === owner.fullName ? edge.to : edge.from);
				const use: TableUse | null = other && !names.has(other.fullName) ? nameUse(other, owner, edge) : null;

				if (other && use) {
					uses.set(other.fullName, [...new Set([...(uses.get(other.fullName) ?? []), use])]);
				}
			}),
	);

	findPossibleReaders(schema, [...names], new Set([...names, ...uses.keys()])).forEach(({ table }) =>
		uses.set(table, ['may_read']),
	);

	return uses;
}

function measureColumnDepths(path: ColumnPath, start: ColumnRef): Map<string, number> {
	const targets: Map<string, string[]> = new Map();

	path.edges.forEach(({ source, target }) => {
		const key: string = keyOfColumn(source);

		targets.set(key, [...(targets.get(key) ?? []), keyOfColumn(target)]);
	});

	const depths: Map<string, number> = new Map([[keyOfColumn(start), 0]]);

	for (const [key, depth] of depths) {
		(targets.get(key) ?? []).filter((target) => !depths.has(target)).forEach((target) => depths.set(target, depth + 1));
	}

	return depths;
}

export function findRowEffects(edges: Edge[], path: ColumnPath, start: ColumnRef, maxDepth = Infinity): RowEffects {
	const depths: ReadonlyMap<string, number> = measureColumnDepths(path, start);
	const dataEdges: Edge[] = edges.filter(({ type }) => type !== 'refresh');
	const affected: Map<string, number> = new Map();

	path.influences.forEach(({ source, target }) => {
		const depth: number = (depths.get(keyOfColumn(source)) ?? 0) + 1;

		affected.set(target, Math.min(depth, affected.get(target) ?? Infinity));
	});

	const walks: Walk[] = [...affected].map(([target, depth]) =>
		walk(dataEdges, target, 'downstream', Math.max(maxDepth - depth, 0)),
	);
	const reached: Set<string> = new Set(walks.flatMap(({ tables }) => tables.map(({ table }) => table)));

	return {
		affected: [...affected.keys()],
		tables: [...reached].filter((table) => table !== start.table && !affected.has(table)),
		truncated: walks.some(({ truncated }) => truncated),
	};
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
