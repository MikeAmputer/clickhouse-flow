import type { LayeredLineage, Neighbours } from './layerOrder';

type Block = {
	total: number;
	members: [id: string, offset: number][];
};

const tableSpacing = 80;
const waypointSpacing = 20;
const settlePasses = 8;

export function placeLayers(lineage: LayeredLineage, heights: Map<string, number>): Map<string, number> {
	const heightOf = (id: string): number => heights.get(id) ?? 0;
	const spacingOf = (id: string): number => (heights.has(id) ? tableSpacing : waypointSpacing);
	const distance = (upper: string, lower: string): number =>
		heightOf(upper) + (spacingOf(upper) + spacingOf(lower)) / 2;

	const tops: Map<string, number> = new Map();
	const centerOf = (id: string): number => (tops.get(id) as number) + heightOf(id) / 2;

	lineage.layers.forEach((layer) => {
		let top = 0;

		layer.forEach((id, index) => {
			top += index === 0 ? 0 : distance(layer[index - 1], id);
			tops.set(id, top);
		});
	});

	const settle = (layer: string[], neighbours: Neighbours): void => {
		const blocks: Block[] = [];
		let offset = 0;

		layer.forEach((id, index) => {
			offset += index === 0 ? 0 : distance(layer[index - 1], id);

			const linked: string[] | undefined = neighbours.get(id);
			const wanted: number = linked
				? linked.reduce((sum, other) => sum + centerOf(other), 0) / linked.length - heightOf(id) / 2
				: (tops.get(id) as number);

			let block: Block = { total: wanted - offset, members: [[id, offset]] };
			let previous: Block | undefined = blocks.at(-1);

			while (previous && previous.total / previous.members.length > block.total / block.members.length) {
				block = { total: previous.total + block.total, members: [...previous.members, ...block.members] };
				blocks.pop();
				previous = blocks.at(-1);
			}

			blocks.push(block);
		});

		blocks.forEach((block) => {
			block.members.forEach(([id, memberOffset]) => {
				tops.set(id, block.total / block.members.length + memberOffset);
			});
		});
	};

	for (let pass = 0; pass < settlePasses; pass++) {
		if (pass % 2 === 0) {
			lineage.layers.forEach((layer) => settle(layer, lineage.upstream));
		} else {
			lineage.layers.toReversed().forEach((layer) => settle(layer, lineage.downstream));
		}
	}

	return tops;
}
