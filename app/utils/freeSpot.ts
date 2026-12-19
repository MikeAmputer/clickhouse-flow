import type { EdgeBox, EdgePoint } from './floatingEdge';

export type BoxSize = {
	width: number;
	height: number;
};

const maxRings: number = 6;

const overlaps = (a: EdgeBox, b: EdgeBox): boolean =>
	a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

export function findFreeSpot(anchor: EdgeBox, size: BoxSize, obstacles: EdgeBox[], gap: number): EdgePoint {
	const candidatesAt = (distance: number): EdgePoint[] => [
		{ x: anchor.x + anchor.width + distance, y: anchor.y },
		{ x: anchor.x, y: anchor.y + anchor.height + distance },
		{ x: anchor.x - size.width - distance, y: anchor.y },
		{ x: anchor.x, y: anchor.y - size.height - distance },
		{ x: anchor.x + anchor.width + distance, y: anchor.y + anchor.height + distance },
		{ x: anchor.x - size.width - distance, y: anchor.y + anchor.height + distance },
		{ x: anchor.x - size.width - distance, y: anchor.y - size.height - distance },
		{ x: anchor.x + anchor.width + distance, y: anchor.y - size.height - distance },
	];

	for (let ring: number = 1; ring <= maxRings; ring++) {
		const free: EdgePoint | undefined = candidatesAt(gap * ring).find((point) =>
			obstacles.every((obstacle) => !overlaps({ ...point, ...size }, obstacle)),
		);

		if (free) {
			return free;
		}
	}

	return candidatesAt(gap)[0];
}
