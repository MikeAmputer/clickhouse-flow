import type { BuiltInNode, EdgeTypes, NodeTypes } from '@xyflow/react';
import TableNode, { type TableNode as TableNodeType } from '../components/TableNode';
import StatsNode, { type StatsNode as StatsNodeType } from '../components/StatsNode';
import QueryNode, { type QueryNode as QueryNodeType } from '../components/QueryNode';
import SideEdge from '../components/SideEdge';
import ColumnLine from '../components/columnLineage/ColumnLine';
import FlowTableEdge from '../components/edges/FlowTableEdge';

export const nodeTypes = {
	'ch-table': TableNode,
	'ch-stats': StatsNode,
	'ch-query': QueryNode,
} satisfies NodeTypes;

export const edgeTypes = {
	'ch-table': FlowTableEdge,
	'ch-side': SideEdge,
	'ch-column': ColumnLine,
} satisfies EdgeTypes;

export type CustomNodeType = BuiltInNode | TableNodeType | StatsNodeType | QueryNodeType;
