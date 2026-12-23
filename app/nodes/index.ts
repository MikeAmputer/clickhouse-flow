import type { BuiltInNode, EdgeTypes, NodeTypes } from '@xyflow/react';
import ChTableNode, { type ChTableNode as ChTableNodeType } from '../components/ChTableNode';
import ChStatsNode, { type ChStatsNode as ChStatsNodeType } from '../components/ChStatsNode';
import ChStatsEdge from '../components/ChStatsEdge';
import ChTableEdge from '../components/edges/ChTableEdge';

export const nodeTypes = {
	'ch-table': ChTableNode,
	'ch-stats': ChStatsNode,
} satisfies NodeTypes;

export const edgeTypes = {
	'ch-table': ChTableEdge,
	'ch-stats': ChStatsEdge,
} satisfies EdgeTypes;

export type CustomNodeType = BuiltInNode | ChTableNodeType | ChStatsNodeType;
