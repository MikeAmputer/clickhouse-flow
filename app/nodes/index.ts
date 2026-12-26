import type { BuiltInNode, EdgeTypes, NodeTypes } from '@xyflow/react';
import TableNode, { type TableNode as TableNodeType } from '../components/TableNode';
import StatsNode, { type StatsNode as StatsNodeType } from '../components/StatsNode';
import StatsEdge from '../components/StatsEdge';
import FlowTableEdge from '../components/edges/FlowTableEdge';

export const nodeTypes = {
	'ch-table': TableNode,
	'ch-stats': StatsNode,
} satisfies NodeTypes;

export const edgeTypes = {
	'ch-table': FlowTableEdge,
	'ch-stats': StatsEdge,
} satisfies EdgeTypes;

export type CustomNodeType = BuiltInNode | TableNodeType | StatsNodeType;
