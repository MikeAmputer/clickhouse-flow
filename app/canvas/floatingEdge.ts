export type EdgeBox = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export type EdgePoint = {
	x: number;
	y: number;
};

export type FloatingEdgeEnds = {
	source: EdgePoint;
	target: EdgePoint;
};

const center = (box: EdgeBox): EdgePoint => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

function borderPoint(from: EdgeBox, towards: EdgeBox): EdgePoint {
	const { x: cx, y: cy } = center(from);
	const { x: tx, y: ty } = center(towards);

	const dx: number = tx - cx;
	const dy: number = ty - cy;

	if (dx === 0 && dy === 0) {
		return { x: cx, y: cy };
	}

	const scale: number = Math.min(
		dx === 0 ? Infinity : from.width / 2 / Math.abs(dx),
		dy === 0 ? Infinity : from.height / 2 / Math.abs(dy),
	);

	return { x: cx + dx * scale, y: cy + dy * scale };
}

export function getFloatingEdgeEnds(source: EdgeBox, target: EdgeBox): FloatingEdgeEnds {
	return { source: borderPoint(source, target), target: borderPoint(target, source) };
}
