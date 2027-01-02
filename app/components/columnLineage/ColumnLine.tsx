import React from 'react';
import { BaseEdge, getBezierPath, Position, useInternalNodes } from '@xyflow/react';
import type { Edge, EdgeProps } from '@xyflow/react';
import { getSameSidePath } from '@/app/components/edges/edgeEnds';
import { toBox } from '@/app/components/StatsEdge';
import type { EdgeBox, EdgePoint } from '@/app/canvas/floatingEdge';
import { useColumnOffset } from './columnRows';

export type ColumnLineEdge = Edge<{ sourceColumn: string; targetColumn: string | null }, 'ch-column'>;

type LineEnds = {
	sourceY: number;
	targetY: number;
};

const arrowGap = 1;

function composePath(from: EdgeBox, to: EdgeBox, { sourceY, targetY }: LineEnds, isInside: boolean): string {
	const start = (side: 'left' | 'right'): EdgePoint => ({
		x: side === 'left' ? from.x : from.x + from.width,
		y: sourceY,
	});
	const end = (side: 'left' | 'right'): EdgePoint => ({
		x: side === 'left' ? to.x - arrowGap : to.x + to.width + arrowGap,
		y: targetY,
	});

	if (isInside) {
		return getSameSidePath(start('left'), end('left'), 'left');
	}

	const isForward: boolean = to.x >= from.x + from.width;
	const isBackward: boolean = to.x + to.width <= from.x;

	if (!isForward && !isBackward) {
		return getSameSidePath(start('right'), end('right'), 'right');
	}

	const source: EdgePoint = start(isForward ? 'right' : 'left');
	const target: EdgePoint = end(isForward ? 'left' : 'right');
	const [path] = getBezierPath({
		sourceX: source.x,
		sourceY: source.y,
		sourcePosition: isForward ? Position.Right : Position.Left,
		targetX: target.x,
		targetY: target.y,
		targetPosition: isForward ? Position.Left : Position.Right,
	});

	return path;
}

const ColumnLine: React.FC<EdgeProps<ColumnLineEdge>> = ({ id, source, target, data, style, markerEnd }) => {
	const isInside: boolean = source === target;
	const [sourceNode, otherNode] = useInternalNodes([source, target]);
	const targetNode = isInside ? sourceNode : otherNode;
	const from: EdgeBox | null = sourceNode ? toBox(sourceNode) : null;
	const to: EdgeBox | null = targetNode ? toBox(targetNode) : null;
	const sourceOffset: number = useColumnOffset(source, data?.sourceColumn ?? null, from?.height ?? 0);
	const targetOffset: number = useColumnOffset(target, data?.targetColumn ?? null, to?.height ?? 0);

	if (!from || !to) {
		return null;
	}

	const ends: LineEnds = { sourceY: from.y + sourceOffset, targetY: to.y + targetOffset };

	return (
		<BaseEdge
			id={id}
			path={composePath(from, to, ends, isInside)}
			style={style}
			markerEnd={markerEnd}
			interactionWidth={0}
		/>
	);
};

export default ColumnLine;
