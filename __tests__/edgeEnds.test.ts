import { findNearestSide, moveEdgeEnd, type TableLink } from '../app/components/edges/edgeEnds';
import type { EdgeBox } from '../app/canvas/floatingEdge';
import type { EdgeEnd, EdgeEnds, HandleSide } from '../app/canvas/tableLayout';

const end = (side: HandleSide, slot: number, total: number): EdgeEnd => ({ side, slot, total });

const only = (side: HandleSide): EdgeEnd => end(side, 0, 1);

function applyMove(links: TableLink[], changed: Map<string, EdgeEnds>): Record<string, EdgeEnds> {
	return Object.fromEntries(links.map((link) => [link.id, changed.get(link.id) ?? link.ends]));
}

describe('moveEdgeEnd', () => {
	const inputs: TableLink[] = ['a', 'b', 'c'].map((name, slot) => ({
		id: name,
		source: name,
		target: 'view',
		ends: { source: only('right'), target: end('left', slot, 3) },
	}));

	test('keeps the order in which the ends were dropped', () => {
		const moved = applyMove(inputs, moveEdgeEnd(inputs, 'a', 'target', { side: 'left', ratio: 0.7 }));

		expect(moved.b.target).toEqual(end('left', 0, 3));
		expect(moved.a.target).toEqual(end('left', 1, 3));
		expect(moved.c.target).toEqual(end('left', 2, 3));
	});

	test('changes nothing when the end passes no other, however close it gets', () => {
		expect(moveEdgeEnd(inputs, 'a', 'target', { side: 'left', ratio: 0.49 }).size).toBe(0);
		expect(moveEdgeEnd(inputs, 'c', 'target', { side: 'left', ratio: 0.51 }).size).toBe(0);
	});

	test('takes the place between the ends it was dropped between on another side', () => {
		const links: TableLink[] = [
			...inputs,
			{ id: 'out', source: 'view', target: 'd', ends: { source: only('right'), target: only('left') } },
		];
		const moved = applyMove(links, moveEdgeEnd(links, 'out', 'source', { side: 'left', ratio: 0.3 }));

		expect(moved.out.source).toEqual(end('left', 1, 4));
		expect(['a', 'b', 'c'].map((id) => moved[id].target.slot)).toEqual([0, 2, 3]);
	});

	test('spreads both sides again when the end moves to another side', () => {
		const moved = applyMove(inputs, moveEdgeEnd(inputs, 'b', 'target', { side: 'top', ratio: 0.9 }));

		expect(moved.a.target).toEqual(end('left', 0, 2));
		expect(moved.c.target).toEqual(end('left', 1, 2));
		expect(moved.b.target).toEqual(only('top'));
	});

	test('orders incoming and outgoing ends together on a shared side', () => {
		const links: TableLink[] = [
			...inputs,
			{ id: 'out', source: 'view', target: 'd', ends: { source: only('right'), target: only('left') } },
		];
		const moved = applyMove(links, moveEdgeEnd(links, 'out', 'source', { side: 'left', ratio: 0 }));

		expect(moved.out).toEqual({ source: end('left', 0, 4), target: only('left') });
		expect(['a', 'b', 'c'].map((id) => moved[id].target)).toEqual([1, 2, 3].map((slot) => end('left', slot, 4)));
	});

	test('keeps the ends of other tables and the other end of the edge', () => {
		const changed = moveEdgeEnd(inputs, 'a', 'source', { side: 'bottom', ratio: 0.5 });

		expect(Array.from(changed)).toEqual([['a', { source: only('bottom'), target: end('left', 0, 3) }]]);
	});

	test('moves one end of a self-reference next to the other', () => {
		const links: TableLink[] = [
			{ id: 'self', source: 'view', target: 'view', ends: { source: only('right'), target: only('left') } },
		];

		expect(moveEdgeEnd(links, 'self', 'source', { side: 'left', ratio: 1 }).get('self')).toEqual({
			source: end('left', 1, 2),
			target: end('left', 0, 2),
		});
	});

	test('closes the gaps that deleted edges left', () => {
		const links: TableLink[] = inputs.filter((link) => link.id !== 'b');
		const moved = applyMove(links, moveEdgeEnd(links, 'c', 'target', { side: 'left', ratio: 0 }));

		expect(moved.c.target).toEqual(end('left', 0, 2));
		expect(moved.a.target).toEqual(end('left', 1, 2));
	});
});

describe('findNearestSide', () => {
	const box: EdgeBox = { x: 100, y: 100, width: 200, height: 400 };

	test('keeps the end on the table however far the cursor is', () => {
		expect(findNearestSide(box, { x: -500, y: 200 }, 'left')).toEqual({ side: 'left', ratio: 0.25 });
		expect(findNearestSide(box, { x: 50, y: 900 }, 'left')).toEqual({ side: 'left', ratio: 1 });
	});

	test('switches to the side the cursor is next to', () => {
		expect(findNearestSide(box, { x: 200, y: 80 }, 'left')).toEqual({ side: 'top', ratio: 0.5 });
		expect(findNearestSide(box, { x: 290, y: 300 }, 'left')).toEqual({ side: 'right', ratio: 0.5 });
	});

	test('does not switch when another side is only slightly closer', () => {
		expect(findNearestSide(box, { x: 112, y: 108 }, 'left').side).toBe('left');
		expect(findNearestSide(box, { x: 112, y: 108 }, 'top').side).toBe('top');
	});
});
