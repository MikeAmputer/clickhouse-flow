import type { EdgeBox, EdgePoint } from '@/app/utils/floatingEdge';
import type { EdgeEnd, EdgeEnds, HandleSide } from '@/app/utils/tableLayout';

export type EdgeRole = keyof EdgeEnds;

export type SidePoint = {
	side: HandleSide;
	ratio: number;
};

export type TableLink = {
	id: string;
	source: string;
	target: string;
	ends: EdgeEnds;
};

type LinkEnd = {
	id: string;
	role: EdgeRole;
	end: EdgeEnd;
};

const sides: HandleSide[] = ['left', 'right', 'top', 'bottom'];
const roles: EdgeRole[] = ['source', 'target'];

const sideStickiness = 10;
const sameSideBulge = 40;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

const isVertical = (side: HandleSide): boolean => side === 'left' || side === 'right';

const sameEnd = (a: EdgeEnd, b: EdgeEnd): boolean => a.side === b.side && a.slot === b.slot && a.total === b.total;

export const toSidePoint = ({ side, slot, total }: EdgeEnd): SidePoint => ({ side, ratio: (slot + 1) / (total + 1) });

export function placeOnSide(box: EdgeBox, { side, ratio }: SidePoint, outset: number = 0): EdgePoint {
	switch (side) {
		case 'left':
			return { x: box.x - outset, y: box.y + box.height * ratio };
		case 'right':
			return { x: box.x + box.width + outset, y: box.y + box.height * ratio };
		case 'top':
			return { x: box.x + box.width * ratio, y: box.y - outset };
		case 'bottom':
			return { x: box.x + box.width * ratio, y: box.y + box.height + outset };
	}
}

export const slotSpacing = (box: EdgeBox, { side, total }: EdgeEnd): number =>
	(isVertical(side) ? box.height : box.width) / (total + 1);

export function getSameSidePath(start: EdgePoint, end: EdgePoint, side: HandleSide): string {
	const direction: number = side === 'left' || side === 'top' ? -1 : 1;
	const outermost = (a: number, b: number): number =>
		direction * (Math.max(direction * a, direction * b) + sameSideBulge);
	const pull = (point: EdgePoint): EdgePoint =>
		isVertical(side) ? { x: outermost(start.x, end.x), y: point.y } : { x: point.x, y: outermost(start.y, end.y) };
	const [from, pulledFrom, pulledTo, to] = [start, pull(start), pull(end), end].map(({ x, y }) => `${x},${y}`);

	return `M${from} C${pulledFrom} ${pulledTo} ${to}`;
}

export function findNearestSide(box: EdgeBox, point: EdgePoint, current: HandleSide): SidePoint {
	const project = (side: HandleSide): SidePoint & { distance: number } => {
		const ratio: number = isVertical(side)
			? clamp((point.y - box.y) / box.height, 0, 1)
			: clamp((point.x - box.x) / box.width, 0, 1);
		const border: EdgePoint = placeOnSide(box, { side, ratio });

		return { side, ratio, distance: Math.hypot(point.x - border.x, point.y - border.y) };
	};

	const kept = project(current);
	const nearest = sides.map(project).reduce((best, next) => (next.distance < best.distance ? next : best), kept);
	const { side, ratio } = nearest.distance + sideStickiness < kept.distance ? nearest : kept;

	return { side, ratio };
}

export function moveEdgeEnd(links: TableLink[], id: string, role: EdgeRole, to: SidePoint): Map<string, EdgeEnds> {
	const moved: TableLink | undefined = links.find((link) => link.id === id);

	if (!moved) {
		return new Map();
	}

	const others: LinkEnd[] = links
		.flatMap((link) => roles.map((linkRole) => ({ link, linkRole })))
		.filter(({ link, linkRole }) => link[linkRole] === moved[role] && !(link.id === id && linkRole === role))
		.map(({ link, linkRole }): LinkEnd => ({ id: link.id, role: linkRole, end: link.ends[linkRole] }))
		.sort((a, b) => a.end.slot - b.end.slot);

	const changed: Map<string, EdgeEnds> = new Map();
	const endsOf: Map<string, EdgeEnds> = new Map(links.map((link): [string, EdgeEnds] => [link.id, link.ends]));

	sides.forEach((side) => {
		const ordered: LinkEnd[] = others.filter(({ end }) => end.side === side);

		if (side === to.side) {
			const slot: number = ordered.filter(({ end }) => toSidePoint(end).ratio < to.ratio).length;

			ordered.splice(slot, 0, { id, role, end: moved.ends[role] });
		}

		ordered.forEach((entry, slot) => {
			const end: EdgeEnd = { side, slot, total: ordered.length };

			if (!sameEnd(entry.end, end)) {
				changed.set(entry.id, { ...(changed.get(entry.id) ?? (endsOf.get(entry.id) as EdgeEnds)), [entry.role]: end });
			}
		});
	});

	return changed;
}
