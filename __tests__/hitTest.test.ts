import { findBoxAt, type IdBox } from '../app/utils/hitTest';

const boxes: IdBox[] = [
	{ id: 'a', x: 0, y: 0, width: 100, height: 100 },
	{ id: 'b', x: 50, y: 50, width: 100, height: 100 },
];

describe('findBoxAt', () => {
	test('finds the box under the point', () => {
		expect(findBoxAt(boxes, { x: 10, y: 10 })).toBe('a');
	});

	test('prefers the box drawn last where boxes overlap', () => {
		expect(findBoxAt(boxes, { x: 75, y: 75 })).toBe('b');
	});

	test('returns null on empty space', () => {
		expect(findBoxAt(boxes, { x: 200, y: 200 })).toBeNull();
	});
});
