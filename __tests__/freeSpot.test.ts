import type { EdgeBox } from '../app/utils/floatingEdge';
import { findFreeSpot } from '../app/utils/freeSpot';

const anchor: EdgeBox = { x: 0, y: 0, width: 100, height: 100 };
const size = { width: 50, height: 30 };

describe('findFreeSpot', () => {
	test('prefers the right side of the anchor', () => {
		expect(findFreeSpot(anchor, size, [anchor], 20)).toEqual({ x: 120, y: 0 });
	});

	test('goes below when the right side is taken', () => {
		const blocker: EdgeBox = { x: 110, y: -10, width: 100, height: 50 };

		expect(findFreeSpot(anchor, size, [anchor, blocker], 20)).toEqual({ x: 0, y: 120 });
	});

	test('goes left, then above, when the other sides are taken', () => {
		const right: EdgeBox = { x: 110, y: -10, width: 100, height: 50 };
		const below: EdgeBox = { x: -10, y: 110, width: 100, height: 50 };

		expect(findFreeSpot(anchor, size, [anchor, right, below], 20)).toEqual({ x: -70, y: 0 });

		const left: EdgeBox = { x: -100, y: -10, width: 100, height: 50 };

		expect(findFreeSpot(anchor, size, [anchor, right, below, left], 20)).toEqual({ x: 0, y: -50 });
	});

	const sides: EdgeBox[] = [
		anchor,
		{ x: 110, y: -10, width: 30, height: 50 },
		{ x: -10, y: 110, width: 50, height: 30 },
		{ x: -60, y: -10, width: 50, height: 50 },
		{ x: -10, y: -40, width: 50, height: 30 },
	];
	const bottomRight: EdgeBox = { x: 120, y: 120, width: 50, height: 30 };
	const bottomLeft: EdgeBox = { x: -70, y: 120, width: 50, height: 30 };
	const topLeft: EdgeBox = { x: -70, y: -50, width: 50, height: 30 };
	const topRight: EdgeBox = { x: 120, y: -50, width: 50, height: 30 };

	test('uses a corner before moving further away when every side is taken', () => {
		expect(findFreeSpot(anchor, size, sides, 20)).toEqual({ x: 120, y: 120 });
	});

	test('tries the corners clockwise from the bottom right', () => {
		expect(findFreeSpot(anchor, size, [...sides, bottomRight], 20)).toEqual({ x: -70, y: 120 });
		expect(findFreeSpot(anchor, size, [...sides, bottomRight, bottomLeft], 20)).toEqual({ x: -70, y: -50 });
		expect(findFreeSpot(anchor, size, [...sides, bottomRight, bottomLeft, topLeft], 20)).toEqual({ x: 120, y: -50 });
	});

	test('moves further away when every side and corner is taken', () => {
		const around: EdgeBox[] = [...sides, bottomRight, bottomLeft, topLeft, topRight];

		expect(findFreeSpot(anchor, size, around, 20)).toEqual({ x: 140, y: 0 });
	});

	test('falls back to the right side when the space is full', () => {
		const everything: EdgeBox = { x: -10000, y: -10000, width: 20000, height: 20000 };

		expect(findFreeSpot(anchor, size, [everything], 20)).toEqual({ x: 120, y: 0 });
	});
});
