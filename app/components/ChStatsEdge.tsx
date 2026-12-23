import React from 'react';
import { BaseEdge, getStraightPath, useInternalNodes } from '@xyflow/react';
import type { Edge, EdgeProps, InternalNode } from '@xyflow/react';
import { getFloatingEdgeEnds, type EdgeBox } from '../utils/floatingEdge';

export type ChStatsEdge = Edge<Record<string, never>, 'ch-stats'>;

export const statsEdgeStyle: React.CSSProperties = { stroke: '#000', strokeOpacity: 0.2, strokeWidth: 1 };

export const toBox = (node: InternalNode): EdgeBox => ({
	x: node.internals.positionAbsolute.x,
	y: node.internals.positionAbsolute.y,
	width: node.measured.width ?? 0,
	height: node.measured.height ?? 0,
});

const ChStatsEdge: React.FC<EdgeProps<ChStatsEdge>> = ({ id, source, target }) => {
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

	return <BaseEdge id={id} path={path} style={statsEdgeStyle} />;
};

export default ChStatsEdge;
