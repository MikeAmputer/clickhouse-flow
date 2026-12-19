import type { ChColumnProps } from '@/app/components/ChColumn';
import type { ChTableProps } from '@/app/components/ChTable';

export type SearchMatches = {
	tables: Set<string>;
	columns: Map<string, Set<number>>;
};

export type NodePosition = {
	x: number;
	y: number;
};

export function normalizeQuery(query: string): string {
	return query.trim().toLowerCase();
}

export function columnMatches(column: ChColumnProps, needle: string): boolean {
	return (
		column.name.toLowerCase().includes(needle) ||
		enumValueMatches(column, needle) ||
		(column.fields?.some((field) => columnMatches(field, needle)) ?? false)
	);
}

export function enumValueMatches(column: ChColumnProps, needle: string): boolean {
	return column.enumValues?.some((value) => value.toLowerCase().includes(needle)) ?? false;
}

export function findMatches(tables: ChTableProps[], query: string): SearchMatches | null {
	const needle: string = normalizeQuery(query);

	if (needle === '') {
		return null;
	}

	const result: SearchMatches = { tables: new Set(), columns: new Map() };

	tables.forEach((table) => {
		const nameMatches: boolean =
			table.presentationName.toLowerCase().includes(needle) || table.fullName.toLowerCase().includes(needle);

		const columnPositions: Set<number> = new Set();

		table.columns.forEach((column) => {
			if (columnMatches(column, needle)) {
				columnPositions.add(column.position);
			}
		});

		if (columnPositions.size > 0) {
			result.columns.set(table.fullName, columnPositions);
		}

		if (nameMatches || columnPositions.size > 0) {
			result.tables.add(table.fullName);
		}
	});

	return result;
}

export type Transition = [source: string, target: string];

type Lineage = {
	members: string[];
	top: number;
	left: number;
};

export function sortByLineage(
	ids: Iterable<string>,
	positions: Map<string, NodePosition>,
	transitions: Transition[],
): string[] {
	const wanted: Set<string> = new Set(ids);

	return traverseLineages(positions, transitions).filter((id) => wanted.has(id));
}

function traverseLineages(positions: Map<string, NodePosition>, transitions: Transition[]): string[] {
	const links = transitions.filter(
		([source, target]) => source !== target && positions.has(source) && positions.has(target),
	);
	const downstream = groupTargets(links);
	const neighbours = groupTargets([...links, ...links.map(([source, target]): Transition => [target, source])]);
	const hasUpstream: Set<string> = new Set(links.map(([, target]) => target));

	const byRow = (a: string, b: string): number => {
		const first = positions.get(a) as NodePosition;
		const second = positions.get(b) as NodePosition;

		return first.y - second.y || first.x - second.x;
	};

	const visited: Set<string> = new Set();
	const order: string[] = [];

	const visit = (id: string): void => {
		if (visited.has(id)) {
			return;
		}

		visited.add(id);
		order.push(id);
		[...(downstream.get(id) ?? [])].sort(byRow).forEach(visit);
	};

	findLineages(positions, neighbours).forEach((lineage) => {
		const members = lineage.members.sort(byRow);

		members.filter((id) => !hasUpstream.has(id)).forEach(visit);
		members.forEach(visit);
	});

	return order;
}

function groupTargets(transitions: Transition[]): Map<string, string[]> {
	const result: Map<string, string[]> = new Map();

	transitions.forEach(([source, target]) => {
		result.set(source, [...(result.get(source) ?? []), target]);
	});

	return result;
}

function findLineages(positions: Map<string, NodePosition>, neighbours: Map<string, string[]>): Lineage[] {
	const assigned: Set<string> = new Set();
	const lineages: Lineage[] = [];

	positions.forEach((rootPosition, root) => {
		if (assigned.has(root)) {
			return;
		}

		const lineage: Lineage = { members: [], top: rootPosition.y, left: rootPosition.x };
		const pending: string[] = [root];
		assigned.add(root);

		while (pending.length > 0) {
			const current = pending.pop() as string;
			const position = positions.get(current) as NodePosition;

			lineage.members.push(current);
			lineage.top = Math.min(lineage.top, position.y);
			lineage.left = Math.min(lineage.left, position.x);

			neighbours.get(current)?.forEach((next) => {
				if (!assigned.has(next)) {
					assigned.add(next);
					pending.push(next);
				}
			});
		}

		lineages.push(lineage);
	});

	return lineages.sort((a, b) => a.top - b.top || a.left - b.left);
}
