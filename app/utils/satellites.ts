import type { TableEdge } from '@/app/schema/SchemaModel';

export type SatelliteCandidate = {
	id: string;
	engine: string;
};

export function findSatelliteAnchors(tables: SatelliteCandidate[], edges: TableEdge[]): Map<string, string> {
	const anchors: Map<string, string> = new Map();

	tables
		.filter(({ engine }) => engine === 'Distributed')
		.forEach(({ id }) => {
			const edge: TableEdge | undefined = edges.find(
				({ source, target, type }) => type === 'distributed' && (source === id || target === id),
			);

			if (edge) {
				anchors.set(id, edge.source === id ? edge.target : edge.source);
			}
		});

	return anchors;
}
