import React, { useState } from 'react';
import { BaseEdge, getBezierPath, Position, useInternalNodes, useReactFlow } from '@xyflow/react';
import type { Edge, EdgeProps } from '@xyflow/react';
import { toBox } from '@/app/components/StatsEdge';
import {
	findNearestSide,
	getSameSidePath,
	moveEdgeEnd,
	placeOnSide,
	slotSpacing,
	toSidePoint,
	type EdgeRole,
	type SidePoint,
	type TableLink,
} from './edgeEnds';
import type { EdgeBox, EdgePoint } from '@/app/canvas/floatingEdge';
import type { EdgeEnds, HandleSide } from '@/app/canvas/tableLayout';

export type FlowTableEdge = Edge<EdgeEnds, 'ch-table'>;

type DraggedEnd = {
	role: EdgeRole;
	point: SidePoint;
};

type GripProps = {
	box: EdgeBox;
	point: SidePoint;
	spacing: number;
	dragged: boolean;
	onDrag: (event: React.PointerEvent<SVGGElement>) => void;
	onDrop: () => void;
	onCancel: () => void;
};

const roles: EdgeRole[] = ['source', 'target'];

const positions: Record<HandleSide, Position> = {
	left: Position.Left,
	right: Position.Right,
	top: Position.Top,
	bottom: Position.Bottom,
};

const outsets: Record<EdgeRole, number> = { source: 0, target: 1 };

const gripOutset = 5;
const gripRadius = 5;
const maxGripArea = 12;

const isTableEdge = (edge: Edge): edge is FlowTableEdge => edge.type === 'ch-table' && edge.data !== undefined;

const toTableLink = ({ id, source, target, data }: FlowTableEdge): TableLink => ({
	id,
	source,
	target,
	ends: data as EdgeEnds,
});

const EdgeGrip: React.FC<GripProps> = ({ box, point, spacing, dragged, onDrag, onDrop, onCancel }) => {
	const { x, y } = placeOnSide(box, point, gripOutset);

	return (
		<g
			className="ch-edge-grip nopan"
			data-dragged={dragged || undefined}
			onPointerDown={(event) => {
				if (event.button === 0) {
					event.currentTarget.setPointerCapture(event.pointerId);
				}
			}}
			onPointerMove={(event) => {
				if (event.currentTarget.hasPointerCapture(event.pointerId)) {
					onDrag(event);
				}
			}}
			onPointerUp={onDrop}
			onPointerCancel={onCancel}
			onClick={(event) => event.stopPropagation()}
		>
			<circle cx={x} cy={y} r={Math.min(maxGripArea, Math.max(gripRadius, spacing / 2))} fill="transparent" />
			<circle cx={x} cy={y} r={gripRadius} fill="#1976d2" stroke="#fff" />
		</g>
	);
};

const FlowTableEdge: React.FC<EdgeProps<FlowTableEdge>> = ({
	id,
	source,
	target,
	data,
	style,
	markerEnd,
	selectable,
}) => {
	const [sourceNode, targetNode] = useInternalNodes([source, target]);
	const { setEdges, screenToFlowPosition } = useReactFlow();
	const [dragged, setDragged] = useState<DraggedEnd | null>(null);

	if (!sourceNode || !targetNode || !data) {
		return null;
	}

	const boxes: Record<EdgeRole, EdgeBox> = { source: toBox(sourceNode), target: toBox(targetNode) };

	const pointOf = (role: EdgeRole): SidePoint => (dragged?.role === role ? dragged.point : toSidePoint(data[role]));

	const points: Record<EdgeRole, SidePoint> = { source: pointOf('source'), target: pointOf('target') };
	const start: EdgePoint = placeOnSide(boxes.source, points.source, outsets.source);
	const end: EdgePoint = placeOnSide(boxes.target, points.target, outsets.target);

	const [curve] = getBezierPath({
		sourceX: start.x,
		sourceY: start.y,
		sourcePosition: positions[points.source.side],
		targetX: end.x,
		targetY: end.y,
		targetPosition: positions[points.target.side],
	});
	const path: string =
		points.source.side === points.target.side ? getSameSidePath(start, end, points.source.side) : curve;

	const drag = (role: EdgeRole, event: React.PointerEvent<SVGGElement>): void => {
		const cursor: EdgePoint = screenToFlowPosition({ x: event.clientX, y: event.clientY }, { snapToGrid: false });

		setDragged({ role, point: findNearestSide(boxes[role], cursor, points[role].side) });
	};

	const drop = (): void => {
		if (!dragged) {
			return;
		}

		setEdges((current) => {
			const changed = moveEdgeEnd(current.filter(isTableEdge).map(toTableLink), id, dragged.role, dragged.point);

			return current.map((edge) => (changed.has(edge.id) ? { ...edge, data: changed.get(edge.id) } : edge));
		});
		setDragged(null);
	};

	return (
		<>
			<BaseEdge id={id} path={path} style={style} markerEnd={markerEnd} />

			{selectable &&
				roles.map((role) => (
					<EdgeGrip
						key={role}
						box={boxes[role]}
						point={points[role]}
						spacing={slotSpacing(boxes[role], data[role])}
						dragged={dragged?.role === role}
						onDrag={(event) => drag(role, event)}
						onDrop={drop}
						onCancel={() => setDragged(null)}
					/>
				))}
		</>
	);
};

export default FlowTableEdge;
