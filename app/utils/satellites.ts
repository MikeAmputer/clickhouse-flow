import type { Transition } from './search';

export type SatelliteCandidate = {
	id: string;
	engine: string;
};

export function findSatelliteAnchors(
	tables: SatelliteCandidate[],
	distributedTransitions: Transition[],
): Map<string, string> {
	const anchors: Map<string, string> = new Map();

	tables
		.filter(({ engine }) => engine === 'Distributed')
		.forEach(({ id }) => {
			const pair: Transition | undefined = distributedTransitions.find(
				([source, target]) => source === id || target === id,
			);

			if (pair) {
				anchors.set(id, pair[0] === id ? pair[1] : pair[0]);
			}
		});

	return anchors;
}
