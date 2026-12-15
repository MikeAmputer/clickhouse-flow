import { getFloatingEdgeEnds, type EdgeBox, type FloatingEdgeEnds } from '../app/utils/floatingEdge';

const box = (x: number, y: number, width: number = 100, height: number = 50): EdgeBox => ({ x, y, width, height });

describe('getFloatingEdgeEnds', () => {
	test('connects the facing sides of boxes placed side by side', () => {
		const ends: FloatingEdgeEnds = getFloatingEdgeEnds(box(0, 0), box(300, 0));

		expect(ends.source).toEqual({ x: 100, y: 25 });
		expect(ends.target).toEqual({ x: 300, y: 25 });
	});

	test('connects the facing sides of boxes stacked vertically', () => {
		const ends: FloatingEdgeEnds = getFloatingEdgeEnds(box(0, 0), box(0, 200));

		expect(ends.source).toEqual({ x: 50, y: 50 });
		expect(ends.target).toEqual({ x: 50, y: 200 });
	});

	test('follows the box when it moves to the other side', () => {
		const ends: FloatingEdgeEnds = getFloatingEdgeEnds(box(400, 0), box(0, 0));

		expect(ends.source).toEqual({ x: 400, y: 25 });
		expect(ends.target).toEqual({ x: 100, y: 25 });
	});

	test('ends on the border along the diagonal between centers', () => {
		const ends: FloatingEdgeEnds = getFloatingEdgeEnds(box(0, 0, 100, 100), box(200, 200, 100, 100));

		expect(ends.source).toEqual({ x: 100, y: 100 });
		expect(ends.target).toEqual({ x: 200, y: 200 });
	});

	test('does not fail for boxes sharing a center', () => {
		const ends: FloatingEdgeEnds = getFloatingEdgeEnds(box(0, 0), box(0, 0));

		expect(ends.source).toEqual({ x: 50, y: 25 });
	});
});
