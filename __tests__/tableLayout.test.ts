import { findReturningTransitions } from '../app/utils/tableLayout';

describe('findReturningTransitions', () => {
	test('finds the transition that closes a cycle', () => {
		expect(
			findReturningTransitions(
				['a', 'b', 'c'],
				[
					['a', 'b'],
					['b', 'c'],
					['c', 'a'],
				],
			),
		).toEqual([['c', 'a']]);
	});

	test('finds nothing in an acyclic lineage or in a self-reference', () => {
		expect(
			findReturningTransitions(
				['a', 'b', 'c'],
				[
					['a', 'b'],
					['a', 'c'],
					['b', 'c'],
					['c', 'c'],
				],
			),
		).toEqual([]);
	});

	test('finds one of the two transitions between a pair of tables', () => {
		expect(
			findReturningTransitions(
				['a', 'b'],
				[
					['a', 'b'],
					['b', 'a'],
				],
			),
		).toEqual([['b', 'a']]);
	});
});
