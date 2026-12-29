import { findReturningLinks, type LayerLink } from '../app/canvas/layerOrder';

const link = (source: string, target: string): LayerLink => ({ source, target, isJoin: false });

describe('findReturningLinks', () => {
	test('finds the link that closes a cycle', () => {
		expect(findReturningLinks(['a', 'b', 'c'], [link('a', 'b'), link('b', 'c'), link('c', 'a')])).toEqual([
			link('c', 'a'),
		]);
	});

	test('finds nothing in an acyclic lineage or in a self-reference', () => {
		expect(
			findReturningLinks(['a', 'b', 'c'], [link('a', 'b'), link('a', 'c'), link('b', 'c'), link('c', 'c')]),
		).toEqual([]);
	});

	test('finds one of the two links between a pair of tables', () => {
		expect(findReturningLinks(['a', 'b'], [link('a', 'b'), link('b', 'a')])).toEqual([link('b', 'a')]);
	});
});
