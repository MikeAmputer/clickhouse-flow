import React from 'react';
import SideNodeFrame, { rowsUnderlayColor } from './SideNodeFrame';
import SqlTableInfo from './SqlTableInfo';
import { Table, TableBody } from '@mui/material';
import type { Node, NodeProps } from '@xyflow/react';
import { queryNodeMaxWidth } from '../canvas/querySize';

export type QueryNodeData = {
	title: string;
	sql: string;
};

export type QueryNode = Node<QueryNodeData, 'ch-query'>;

const QueryNode: React.FC<NodeProps<QueryNode>> = ({ id, data }) => (
	<SideNodeFrame nodeId={id} title={data.title} closeLabel="close-query" maxWidth={queryNodeMaxWidth}>
		<Table
			size="small"
			aria-label="query-info"
			style={{ borderCollapse: 'separate', borderSpacing: 0, background: rowsUnderlayColor }}
		>
			<TableBody>
				<SqlTableInfo sqlText={data.sql} />
			</TableBody>
		</Table>
	</SideNodeFrame>
);

export default QueryNode;
