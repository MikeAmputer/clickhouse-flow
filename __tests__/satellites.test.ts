import { findSatelliteAnchors, type SatelliteCandidate } from '../app/utils/satellites';
import type { Transition } from '../app/utils/search';

const table = (id: string, engine: string): SatelliteCandidate => ({ id, engine });

describe('findSatelliteAnchors', () => {
	test.each([
		['the local table is first', [['local', 'dist']] as Transition[]],
		['the Distributed table is first', [['dist', 'local']] as Transition[]],
	])('anchors a Distributed table to its local table when %s', (_, distributed) => {
		expect(findSatelliteAnchors([table('local', 'MergeTree'), table('dist', 'Distributed')], distributed)).toEqual(
			new Map([['dist', 'local']]),
		);
	});

	test('anchors every Distributed table over the same local table', () => {
		expect(
			findSatelliteAnchors(
				[table('local', 'MergeTree'), table('by_user', 'Distributed'), table('by_rand', 'Distributed')],
				[
					['local', 'by_user'],
					['local', 'by_rand'],
				],
			),
		).toEqual(
			new Map([
				['by_user', 'local'],
				['by_rand', 'local'],
			]),
		);
	});

	test('leaves a Distributed table without a local table where it is', () => {
		expect(findSatelliteAnchors([table('dist', 'Distributed')], [])).toEqual(new Map());
	});

	test('leaves dictionaries and other engines where they are', () => {
		expect(
			findSatelliteAnchors(
				[table('source', 'MergeTree'), table('dict', 'Dictionary')],
				[
					['source', 'dict'],
					['dict', 'source'],
				],
			),
		).toEqual(new Map());
	});
});
