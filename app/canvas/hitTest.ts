import type { EdgeBox } from './floatingEdge';

export type IdBox = EdgeBox & { id: string };

export type Point = { x: number; y: number };

export function findBoxAt(boxes: readonly IdBox[], point: Point): string | null {
	const hit: IdBox | undefined = boxes.findLast(
		(box) => point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height,
	);

	return hit?.id ?? null;
}
