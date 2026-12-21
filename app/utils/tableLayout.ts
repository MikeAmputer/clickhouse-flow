import { arrangeLayers, findReturningLinks, type LayeredLineage, type LayerLink } from './layerOrder';
import { placeLayers } from './layerPositions';
import type { NodePosition, Transition } from './search';

export type NodeSize = {
	width: number;
	height: number;
};

export type NodeBox = NodePosition & NodeSize;

export type HandleSide = 'left' | 'right' | 'top' | 'bottom';

export type HandleSlots = Record<HandleSide, number>;

export type EdgeRoute = {
	sourceSide: HandleSide;
	targetSide: HandleSide;
	returning: boolean;
};

export type TransitionHandles = EdgeRoute & {
	source: string;
	target: string;
	sourceIndex: number;
	targetIndex: number;
};

type ReducedTransitions = {
	transitions: Transition[];
	joinTransitions: Transition[];
};

type HandleEnd = {
	index: number;
	role: 'source' | 'target';
	node: string;
	side: HandleSide;
	along: number;
};

type Placement = {
	table: string;
	column: number;
	top: number;
};

const tableSpacing = 80;
const columnSpacing = 80;
const satelliteGap = 40;

const forwardRoute: EdgeRoute = { sourceSide: 'right', targetSide: 'left', returning: false };

export function layoutTables(
	sizes: Map<string, NodeSize>,
	transitions: Transition[],
	joinTransitions: Transition[],
	anchors: Map<string, string> = new Map(),
): Map<string, NodeBox> {
	const satellites: Map<string, string> = usableAnchors(new Set(sizes.keys()), anchors);

	if (satellites.size === 0) {
		return layoutLineages(sizes, transitions, joinTransitions);
	}

	const stacked: Map<string, string[]> = new Map();

	satellites.forEach((anchor, satellite) => {
		stacked.set(anchor, [...(stacked.get(anchor) ?? []), satellite]);
	});

	const compoundSizes: Map<string, NodeSize> = new Map(
		Array.from(sizes)
			.filter(([table]) => !satellites.has(table))
			.map(([table, size]): [string, NodeSize] => {
				const members: NodeSize[] = (stacked.get(table) ?? []).map((member) => sizes.get(member) as NodeSize);

				return [
					table,
					{
						width: Math.max(size.width, ...members.map((member) => member.width)),
						height: members.reduce((total, member) => total + satelliteGap + member.height, size.height),
					},
				];
			}),
	);

	const reduced: ReducedTransitions = reduceTransitions(transitions, joinTransitions, satellites);
	const compound: Map<string, NodeBox> = layoutLineages(compoundSizes, reduced.transitions, reduced.joinTransitions);
	const placed: Map<string, NodeBox> = new Map();

	compound.forEach((box, table) => {
		const centered = (size: NodeSize): number => box.x + (box.width - size.width) / 2;
		const size = sizes.get(table) as NodeSize;
		let top: number = box.y + size.height + satelliteGap;

		placed.set(table, { ...size, x: centered(size), y: box.y });

		(stacked.get(table) ?? []).forEach((member) => {
			const memberSize = sizes.get(member) as NodeSize;

			placed.set(member, { ...memberSize, x: centered(memberSize), y: top });
			top += memberSize.height + satelliteGap;
		});
	});

	return new Map(Array.from(sizes.keys(), (table): [string, NodeBox] => [table, placed.get(table) as NodeBox]));
}

export function usableAnchors(tables: Set<string>, anchors: Map<string, string>): Map<string, string> {
	const candidates: [string, string][] = Array.from(anchors).filter(
		([satellite, anchor]) => satellite !== anchor && tables.has(satellite) && tables.has(anchor),
	);
	const satellites: Set<string> = new Set(candidates.map(([satellite]) => satellite));

	return new Map(candidates.filter(([, anchor]) => !satellites.has(anchor)));
}

function reduceTransitions(
	transitions: Transition[],
	joinTransitions: Transition[],
	satellites: Map<string, string>,
): ReducedTransitions {
	const joinKeys: Set<string> = new Set(joinTransitions.map((transition) => JSON.stringify(transition)));
	const representative = (table: string): string => satellites.get(table) ?? table;
	const reduced: Map<string, { pair: Transition; isJoin: boolean }> = new Map();

	transitions.forEach((transition) => {
		const pair: Transition = [representative(transition[0]), representative(transition[1])];

		if (pair[0] === pair[1]) {
			return;
		}

		const key: string = JSON.stringify(pair);
		const isJoin: boolean = joinKeys.has(JSON.stringify(transition)) && (reduced.get(key)?.isJoin ?? true);

		reduced.set(key, { pair, isJoin });
	});

	const entries = Array.from(reduced.values());

	return {
		transitions: entries.map((entry) => entry.pair),
		joinTransitions: entries.filter((entry) => entry.isJoin).map((entry) => entry.pair),
	};
}

function layoutLineages(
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

export function groupLineages(tables: string[], links: LayerLink[]): string[][] {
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

export function findReturningTransitions(tables: string[], transitions: Transition[]): Transition[] {
	const links: LayerLink[] = transitions.map(([source, target]) => ({ source, target, isJoin: false }));

	return findReturningLinks(tables, links).map((link): Transition => [link.source, link.target]);
}

export function routeTransitions(
	tables: string[],
	transitions: Transition[],
	anchors: Map<string, string>,
): EdgeRoute[] {
	const satellites: Map<string, string> = usableAnchors(new Set(tables), anchors);
	const representative = (table: string): string => satellites.get(table) ?? table;
	const reduced: ReducedTransitions = reduceTransitions(transitions, [], satellites);
	const returning: Set<string> = new Set(
		findReturningTransitions(
			tables.filter((table) => !satellites.has(table)),
			reduced.transitions,
		).map((transition) => JSON.stringify(transition)),
	);

	return transitions.map(([source, target]): EdgeRoute => {
		if (satellites.get(target) === source) {
			return { sourceSide: 'bottom', targetSide: 'top', returning: false };
		}

		if (satellites.get(source) === target) {
			return { sourceSide: 'top', targetSide: 'bottom', returning: false };
		}

		if (!returning.has(JSON.stringify([representative(source), representative(target)]))) {
			return forwardRoute;
		}

		return { sourceSide: 'left', targetSide: 'right', returning: true };
	});
}

export function countHandleSlots(transitions: Transition[], routes: EdgeRoute[]): Map<string, HandleSlots> {
	const slots: Map<string, HandleSlots> = new Map();

	const add = (node: string, side: HandleSide): void => {
		const entry: HandleSlots = slots.get(node) ?? { left: 0, right: 0, top: 0, bottom: 0 };

		entry[side]++;
		slots.set(node, entry);
	};

	transitions.forEach(([source, target], index) => {
		add(source, routes[index].sourceSide);
		add(target, routes[index].targetSide);
	});

	return slots;
}

export function assignHandles(
	boxes: Map<string, NodeBox>,
	transitions: Transition[],
	routes: EdgeRoute[] = [],
): TransitionHandles[] {
	const routeOf = (index: number): EdgeRoute => routes[index] ?? forwardRoute;

	const coordinateOf = (id: string, side: HandleSide): number => {
		const box = boxes.get(id) as NodeBox;

		return side === 'left' || side === 'right' ? box.y + box.height / 2 : box.x + box.width / 2;
	};

	const ends: HandleEnd[] = transitions
		.flatMap(([source, target], index): HandleEnd[] => {
			const route: EdgeRoute = routeOf(index);

			return [
				{ index, role: 'source', node: source, side: route.sourceSide, along: coordinateOf(target, route.sourceSide) },
				{ index, role: 'target', node: target, side: route.targetSide, along: coordinateOf(source, route.targetSide) },
			];
		})
		.sort((a, b) => a.along - b.along);

	const counts: Map<string, number> = new Map();
	const slots: Map<string, number> = new Map();

	ends.forEach((end) => {
		const counter: string = `${end.node}\0${end.side}`;
		const slot: number = counts.get(counter) ?? 0;

		counts.set(counter, slot + 1);
		slots.set(`${end.index}\0${end.role}`, slot);
	});

	return transitions.map((transition, index) => ({
		...routeOf(index),
		source: transition[0],
		target: transition[1],
		sourceIndex: slots.get(`${index}\0source`) as number,
		targetIndex: slots.get(`${index}\0target`) as number,
	}));
}
