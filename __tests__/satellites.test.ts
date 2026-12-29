import { findSatelliteAnchors, type SatelliteCandidate } from '../app/canvas/satellites';
import type { TableEdge } from '../app/schema/SchemaModel';

const table = (id: string, engine: string): SatelliteCandidate => ({ id, engine });

const distributed = (source: string, target: string): TableEdge => ({ source, target, type: 'distributed' });

describe('findSatelliteAnchors', () => {
	test.each([
		['the local table is first', distributed('local', 'dist')],
		['the Distributed table is first', distributed('dist', 'local')],
	])('anchors a Distributed table to its local table when %s', (_, edge) => {
		expect(findSatelliteAnchors([table('local', 'MergeTree'), table('dist', 'Distributed')], [edge])).toEqual(
			new Map([['dist', 'local']]),
		);
	});

	test('anchors every Distributed table over the same local table', () => {
		expect(
			findSatelliteAnchors(
				[table('local', 'MergeTree'), table('by_user', 'Distributed'), table('by_rand', 'Distributed')],
				[distributed('local', 'by_user'), distributed('local', 'by_rand')],
			),
		).toEqual(
			new Map([
				['by_user', 'local'],
				['by_rand', 'local'],
			]),
		);
	});

	test('does not take a table that only feeds a Distributed table for its local table', () => {
		const tables = [table('buffer', 'Buffer'), table('local', 'MergeTree'), table('dist', 'Distributed')];
		const edges: TableEdge[] = [{ source: 'buffer', target: 'dist', type: 'data' }, distributed('dist', 'local')];

		expect(findSatelliteAnchors(tables, edges)).toEqual(new Map([['dist', 'local']]));
	});

	test('leaves a Distributed table without a local table where it is', () => {
		expect(findSatelliteAnchors([table('dist', 'Distributed')], [])).toEqual(new Map());
	});

	test('leaves dictionaries and other engines where they are', () => {
		expect(
			findSatelliteAnchors(
				[table('source', 'MergeTree'), table('dict', 'Dictionary')],
				[distributed('source', 'dict'), distributed('dict', 'source')],
			),
		).toEqual(new Map());
	});
});
