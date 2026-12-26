export type Link = {
	source: string;
	target: string;
};

export type LayerLink = Link & {
	isJoin: boolean;
};

export type Neighbours = Map<string, string[]>;

export type LayeredLineage = {
	ranks: Map<string, number>;
	layers: string[][];
	upstream: Neighbours;
	downstream: Neighbours;
};

type SegmentedLinks = {
	segments: LayerLink[];
	arrivals: LayerLink[];
};

type OrderRules = {
	joinOnly: Set<string>;
	mustFollow: Neighbours;
};

const sweepCount = 12;
const maxSwapPasses = 6;

export function arrangeLayers(tables: string[], links: LayerLink[]): LayeredLineage {
	const { forward } = breakCycles(tables, links);
	const ranks: Map<string, number> = rankTables(tables, forward);

	const layers: string[][] = [];
	const addToLayer = (id: string, rank: number): void => {
		(layers[rank] ??= []).push(id);
	};

	tables.forEach((table) => addToLayer(table, ranks.get(table) as number));

	const { segments, arrivals } = splitLongLinks(forward, ranks, addToLayer);

	const upstream: Neighbours = groupNeighbours(segments.map((segment) => [segment.target, segment.source]));
	const downstream: Neighbours = groupNeighbours(segments.map((segment) => [segment.source, segment.target]));
	const rules: OrderRules = composeOrderRules(forward, segments, arrivals);

	return { ranks, layers: orderLayers(layers, upstream, downstream, rules), upstream, downstream };
}

function groupNeighbours(pairs: string[][]): Neighbours {
	const result: Neighbours = new Map();

	pairs.forEach(([from, to]) => {
		const neighbours: string[] | undefined = result.get(from);

		if (neighbours) {
			neighbours.push(to);
		} else {
			result.set(from, [to]);
		}
	});

	return result;
}

type BrokenCycles = {
	forward: LayerLink[];
	returning: LayerLink[];
};

export function findReturningLinks(tables: string[], links: LayerLink[]): LayerLink[] {
	return breakCycles(
		tables,
		links.filter((link) => link.source !== link.target),
	).returning;
}

function breakCycles(tables: string[], links: LayerLink[]): BrokenCycles {
	const outgoing: Map<string, LayerLink[]> = new Map(tables.map((table): [string, LayerLink[]] => [table, []]));
	links.forEach((link) => outgoing.get(link.source)?.push(link));

	const visited: Set<string> = new Set();
	const path: Set<string> = new Set();
	const result: LayerLink[] = [];
	const returning: LayerLink[] = [];

	const visit = (table: string): void => {
		visited.add(table);
		path.add(table);

		outgoing.get(table)?.forEach((link) => {
			if (path.has(link.target)) {
				result.push({ source: link.target, target: link.source, isJoin: false });
				returning.push(link);
				return;
			}

			result.push(link);

			if (!visited.has(link.target)) {
				visit(link.target);
			}
		});

		path.delete(table);
	};

	tables.forEach((table) => {
		if (!visited.has(table)) {
			visit(table);
		}
	});

	return { forward: result, returning };
}

function rankTables(tables: string[], links: LayerLink[]): Map<string, number> {
	const upstream: Neighbours = groupNeighbours(links.map((link) => [link.target, link.source]));
	const downstream: Neighbours = groupNeighbours(links.map((link) => [link.source, link.target]));

	const pending: Map<string, number> = new Map(
		tables.map((table): [string, number] => [table, upstream.get(table)?.length ?? 0]),
	);
	const sorted: string[] = tables.filter((table) => pending.get(table) === 0);
	const ranks: Map<string, number> = new Map(tables.map((table): [string, number] => [table, 0]));

	for (let index = 0; index < sorted.length; index++) {
		const table: string = sorted[index];

		downstream.get(table)?.forEach((target) => {
			ranks.set(target, Math.max(ranks.get(target) as number, (ranks.get(table) as number) + 1));
			pending.set(target, (pending.get(target) as number) - 1);

			if (pending.get(target) === 0) {
				sorted.push(target);
			}
		});
	}

	sorted.toReversed().forEach((table) => {
		const targets: string[] = downstream.get(table) ?? [];

		if (targets.length > 0 && targets.length >= (upstream.get(table)?.length ?? 0)) {
			ranks.set(table, Math.min(...targets.map((target) => ranks.get(target) as number)) - 1);
		}
	});

	return ranks;
}

function splitLongLinks(
	links: LayerLink[],
	ranks: Map<string, number>,
	addToLayer: (id: string, rank: number) => void,
): SegmentedLinks {
	const segments: LayerLink[] = [];

	const arrivals: LayerLink[] = links.map((link, index) => {
		let previous: string = link.source;

		for (let rank = (ranks.get(link.source) as number) + 1; rank < (ranks.get(link.target) as number); rank++) {
			const waypoint = `\0${index}:${rank}`;

			addToLayer(waypoint, rank);
			segments.push({ source: previous, target: waypoint, isJoin: link.isJoin });
			previous = waypoint;
		}

		const arrival: LayerLink = { source: previous, target: link.target, isJoin: link.isJoin };
		segments.push(arrival);

		return arrival;
	});

	return { segments, arrivals };
}

function composeOrderRules(links: LayerLink[], segments: LayerLink[], arrivals: LayerLink[]): OrderRules {
	const feeding: Set<string> = new Set(segments.filter((segment) => !segment.isJoin).map((segment) => segment.source));
	const joinOnly: Set<string> = new Set(
		segments.map((segment) => segment.source).filter((source) => !feeding.has(source)),
	);

	const targetsOf: Neighbours = groupNeighbours(links.map((link) => [link.source, link.target]));
	const dataSources: Neighbours = groupNeighbours(
		arrivals.filter((arrival) => !arrival.isJoin).map((arrival) => [arrival.target, arrival.source]),
	);

	const mustFollow: Neighbours = new Map();

	arrivals.forEach((arrival, index) => {
		const isShared: boolean = (targetsOf.get(links[index].source) as string[]).length > 1;

		if (arrival.isJoin && !isShared) {
			mustFollow.set(arrival.source, dataSources.get(arrival.target) ?? []);
		}
	});

	return { joinOnly, mustFollow };
}

function orderLayers(initial: string[][], upstream: Neighbours, downstream: Neighbours, rules: OrderRules): string[][] {
	const positions: Map<string, number> = new Map();

	const number = (layer: string[]): void => {
		layer.forEach((id, index) => positions.set(id, index));
	};

	const positionOf = (id: string): number => positions.get(id) as number;

	const layers: string[][] = initial.map((layer) => {
		number(layer);

		return sortLayer(layer, rules, positionOf);
	});

	layers.forEach(number);

	let best: string[][] = layers;
	let fewestCrossings: number = Infinity;

	for (let sweep = 0; sweep < sweepCount; sweep++) {
		const isForward: boolean = sweep % 2 === 0;
		const neighbours: Neighbours = isForward ? upstream : downstream;
		const ranks: number[] = layers.map((_, rank) => rank);

		(isForward ? ranks : ranks.reverse()).forEach((rank) => {
			layers[rank] = sortLayer(layers[rank], rules, (id) => {
				const linked: string[] | undefined = neighbours.get(id);

				return linked ? linked.reduce((sum, other) => sum + positionOf(other), 0) / linked.length : positionOf(id);
			});
			number(layers[rank]);
		});

		swapAdjacent(layers, positions, [upstream, downstream], rules);

		const crossings: number = countCrossings(layers, positions, downstream);

		if (crossings < fewestCrossings) {
			fewestCrossings = crossings;
			best = layers.map((layer) => [...layer]);
		}
	}

	return best;
}

function sortLayer(layer: string[], rules: OrderRules, keyOf: (id: string) => number): string[] {
	const keys: Map<string, number> = new Map(
		layer.map((id): [string, number] => [id, Math.max(keyOf(id), ...(rules.mustFollow.get(id) ?? []).map(keyOf))]),
	);

	return layer.toSorted(
		(a, b) =>
			(keys.get(a) as number) - (keys.get(b) as number) ||
			Number(rules.joinOnly.has(a)) - Number(rules.joinOnly.has(b)),
	);
}

function swapAdjacent(
	layers: string[][],
	positions: Map<string, number>,
	directions: Neighbours[],
	rules: OrderRules,
): void {
	const crossingsBetween = (upper: string, lower: string): number => {
		let result = 0;

		directions.forEach((neighbours) => {
			neighbours.get(upper)?.forEach((first) => {
				neighbours.get(lower)?.forEach((second) => {
					if ((positions.get(first) as number) > (positions.get(second) as number)) {
						result++;
					}
				});
			});
		});

		return result;
	};

	const shouldSwap = (upper: string, lower: string): boolean => {
		if (rules.mustFollow.get(lower)?.includes(upper)) {
			return false;
		}

		const removed: number = crossingsBetween(upper, lower) - crossingsBetween(lower, upper);

		return removed > 0 || (removed === 0 && rules.joinOnly.has(upper) && !rules.joinOnly.has(lower));
	};

	let improved = true;

	for (let pass = 0; improved && pass < maxSwapPasses; pass++) {
		improved = false;

		layers.forEach((layer) => {
			for (let index = 0; index + 1 < layer.length; index++) {
				const upper: string = layer[index];
				const lower: string = layer[index + 1];

				if (shouldSwap(upper, lower)) {
					layer[index] = lower;
					layer[index + 1] = upper;
					positions.set(lower, index);
					positions.set(upper, index + 1);
					improved = true;
				}
			}
		});
	}
}

function countCrossings(layers: string[][], positions: Map<string, number>, downstream: Neighbours): number {
	return layers.reduce((total, layer) => {
		const spans: [from: number, to: number][] = layer.flatMap((id) =>
			(downstream.get(id) ?? []).map((target): [number, number] => [
				positions.get(id) as number,
				positions.get(target) as number,
			]),
		);

		let crossings = 0;

		spans.forEach(([from, to], index) => {
			for (let other = index + 1; other < spans.length; other++) {
				if ((from - spans[other][0]) * (to - spans[other][1]) < 0) {
					crossings++;
				}
			}
		});

		return total + crossings;
	}, 0);
}
