import { findCycles, type CycleLink } from '../app/utils/cycles';

describe('findCycles', () => {
	test('finds nothing in an acyclic graph', () => {
		expect(
			findCycles([
				['a', 'b'],
				['a', 'c'],
				['b', 'd'],
				['c', 'd'],
			]),
		).toEqual([]);
	});

	test('finds a loop of tables', () => {
		expect(
			findCycles([
				['b', 'c'],
				['a', 'b'],
				['c', 'a'],
				['c', 'd'],
			]),
		).toEqual([['a', 'b', 'c']]);
	});

	test('finds a pair of tables that feed each other', () => {
		expect(
			findCycles([
				['local', 'dist'],
				['dist', 'local'],
			]),
		).toEqual([['dist', 'local']]);
	});

	test('keeps separate cycles apart and sorts them', () => {
		expect(
			findCycles([
				['y', 'z'],
				['z', 'y'],
				['a', 'b'],
				['b', 'a'],
				['b', 'y'],
			]),
		).toEqual([
			['a', 'b'],
			['y', 'z'],
		]);
	});

	test('joins cycles that share a table into one group', () => {
		expect(
			findCycles([
				['a', 'b'],
				['b', 'a'],
				['b', 'c'],
				['c', 'b'],
			]),
		).toEqual([['a', 'b', 'c']]);
	});

	test('does not treat a table that reads itself as a cycle', () => {
		expect(findCycles([['a', 'a']])).toEqual([]);
	});

	test('handles a long chain that closes on itself', () => {
		const size: number = 50000;
		const links: CycleLink[] = Array.from({ length: size }, (_, index): CycleLink => [
			`t${index}`,
			`t${(index + 1) % size}`,
		]);

		expect(findCycles(links)).toHaveLength(1);
		expect(findCycles(links)[0]).toHaveLength(size);
	});
});
