import React from 'react';
import { BaseEdge, getStraightPath, useInternalNodes } from '@xyflow/react';
import type { Edge, EdgeProps, InternalNode } from '@xyflow/react';
import { getFloatingEdgeEnds, type EdgeBox } from '../canvas/floatingEdge';

export type SideEdge = Edge<Record<string, never>, 'ch-side'>;

export const sideEdgeStyle: React.CSSProperties = { stroke: '#000', strokeOpacity: 0.2, strokeWidth: 1 };

export const toBox = (node: InternalNode): EdgeBox => ({
	x: node.internals.positionAbsolute.x,
	y: node.internals.positionAbsolute.y,
	width: node.measured.width ?? 0,
	height: node.measured.height ?? 0,
});

const SideEdge: React.FC<EdgeProps<SideEdge>> = ({ id, source, target }) => {
	const [sourceNode, targetNode] = useInternalNodes([source, target]);

	if (!sourceNode || !targetNode) {
		return null;
	}

	const ends = getFloatingEdgeEnds(toBox(sourceNode), toBox(targetNode));
	const [path] = getStraightPath({
		sourceX: ends.source.x,
		sourceY: ends.source.y,
		targetX: ends.target.x,
		targetY: ends.target.y,
	});

	return <BaseEdge id={id} path={path} style={sideEdgeStyle} />;
};

export default SideEdge;
