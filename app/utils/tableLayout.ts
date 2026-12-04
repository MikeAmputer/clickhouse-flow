import { arrangeLayers, type LayeredLineage, type LayerLink } from './layerOrder';
import { placeLayers } from './layerPositions';
import type { NodePosition, Transition } from './search';

export type NodeSize = {
	width: number;
	height: number;
};

export type NodeBox = NodePosition & NodeSize;

export type TransitionHandles = {
	source: string;
	target: string;
	sourceIndex: number;
	targetIndex: number;
};

type Placement = {
	table: string;
	column: number;
	top: number;
};

const tableSpacing = 80;
const columnSpacing = 80;

export function layoutTables(
	sizes: Map<string, NodeSize>,
	transitions: Transition[],
	joinTransitions: Transition[],
): Map<string, NodeBox> {
	const joinKeys: Set<string> = new Set(joinTransitions.map((transition) => JSON.stringify(transition)));

	const links: LayerLink[] = transitions
		.filter(([source, target]) => source !== target)
		.map((transition) => ({
			source: transition[0],
			target: transition[1],
			isJoin: joinKeys.has(JSON.stringify(transition)),
		}));

	const groups: string[][] = groupLineages(Array.from(sizes.keys()), links);
	const heights: Map<string, number> = new Map(Array.from(sizes, ([table, size]) => [table, size.height]));

	const placements: Placement[] = [];
	let columnCount = 0;
	let bottom = 0;

	groups
		.filter((group) => group.length > 1)
		.forEach((group) => {
			const members: Set<string> = new Set(group);
			const lineage: LayeredLineage = arrangeLayers(
				group,
				links.filter((link) => members.has(link.source)),
			);
			const tops: Map<string, number> = placeLayers(lineage, heights);
			const highest: number = Math.min(...group.map((table) => tops.get(table) as number));

			const placed: Placement[] = group.map((table) => ({
				table,
				column: lineage.ranks.get(table) as number,
				top: bottom + (tops.get(table) as number) - highest,
			}));

			placements.push(...placed);
			columnCount = Math.max(columnCount, lineage.layers.length);
			bottom = Math.max(...placed.map((p) => p.top + (heights.get(p.table) as number))) + tableSpacing;
		});

	const singletons: string[] = groups.filter((group) => group.length === 1).map(([table]) => table);

	placements.push(...placeGrid(singletons, columnCount, bottom, heights));

	return toBoxes(placements, sizes);
}

function groupLineages(tables: string[], links: LayerLink[]): string[][] {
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

function placeGrid(tables: string[], minColumnCount: number, top: number, heights: Map<string, number>): Placement[] {
	const columnCount: number = Math.max(minColumnCount, Math.ceil(Math.sqrt(tables.length)));
	const result: Placement[] = [];
	let rowTop: number = top;

	for (let start = 0; start < tables.length; start += columnCount) {
		const row: string[] = tables.slice(start, start + columnCount);

		row.forEach((table, column) => {
			result.push({ table, column, top: rowTop });
		});

		rowTop += Math.max(...row.map((table) => heights.get(table) as number)) + tableSpacing;
	}

	return result;
}

function toBoxes(placements: Placement[], sizes: Map<string, NodeSize>): Map<string, NodeBox> {
	const widths: number[] = [];

	placements.forEach(({ table, column }) => {
		widths[column] = Math.max(widths[column] ?? 0, (sizes.get(table) as NodeSize).width);
	});

	const lefts: number[] = [];

	widths.reduce((left, width, column) => {
		lefts[column] = left;

		return left + width + columnSpacing;
	}, 0);

	return new Map(
		placements.map(({ table, column, top }): [string, NodeBox] => {
			const size = sizes.get(table) as NodeSize;

			return [table, { ...size, x: lefts[column] + (widths[column] - size.width) / 2, y: top }];
		}),
	);
}

export function assignHandles(boxes: Map<string, NodeBox>, transitions: Transition[]): TransitionHandles[] {
	const centerOf = (id: string): number => {
		const box = boxes.get(id) as NodeBox;

		return box.y + box.height / 2;
	};

	const sourceIndexes = numberWithinNode(
		transitions.toSorted((a, b) => centerOf(a[1]) - centerOf(b[1])),
		([source]) => source,
	);
	const targetIndexes = numberWithinNode(
		transitions.toSorted((a, b) => centerOf(a[0]) - centerOf(b[0])),
		([, target]) => target,
	);

	return transitions.map((transition) => ({
		source: transition[0],
		target: transition[1],
		sourceIndex: sourceIndexes.get(transition) as number,
		targetIndex: targetIndexes.get(transition) as number,
	}));
}

function numberWithinNode(
	transitions: Transition[],
	nodeOf: (transition: Transition) => string,
): Map<Transition, number> {
	const counts: Map<string, number> = new Map();
	const result: Map<Transition, number> = new Map();

	transitions.forEach((transition) => {
		const node: string = nodeOf(transition);
		const index: number = counts.get(node) ?? 0;

		counts.set(node, index + 1);
		result.set(transition, index);
	});

	return result;
}
