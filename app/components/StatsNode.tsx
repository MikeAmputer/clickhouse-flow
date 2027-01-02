import React from 'react';
import EngineRow from './EngineRow';
import SideNodeFrame, { rowsUnderlayColor } from './SideNodeFrame';
import { CircularProgress, Table, TableBody, TableCell, TableRow } from '@mui/material';
import { styled } from '@mui/material/styles';
import type { Node, NodeProps } from '@xyflow/react';
import type { StatLine } from '../canvas/tableStats';

export type StatsNodeData = {
	title: string;
	status: 'loading' | 'ready' | 'empty' | 'error';
	lines: StatLine[];
	error: string | null;
};

export type StatsNode = Node<StatsNodeData, 'ch-stats'>;

const rowVerticalPadding = '3px';
const rowLineHeight = '16.5px';
const rowLabelFontSize = 11;
const rowValueFontSize = 12;

const MessageCell = styled(TableCell)(() => ({
	fontSize: 12,
	textAlign: 'left',
	padding: '5px 8px',
	backgroundColor: rowsUnderlayColor,
	border: 0,
}));

const StatsNode: React.FC<NodeProps<StatsNode>> = ({ id, data }) => {
	const message = (text: React.ReactNode, color: string): React.ReactNode => (
		<TableRow export-trim="true">
			<MessageCell export-trim="true" colSpan={2} style={{ color }}>
				{text}
			</MessageCell>
		</TableRow>
	);

	return (
		<SideNodeFrame nodeId={id} title={data.title} closeLabel="close-stats">
			<Table
				size="small"
				aria-label="stats-info"
				style={{ borderCollapse: 'separate', borderSpacing: 0, background: rowsUnderlayColor }}
				sx={{
					'& td': {
						paddingTop: rowVerticalPadding,
						paddingBottom: rowVerticalPadding,
						lineHeight: rowLineHeight,
					},
					'& td:first-of-type': { fontSize: rowLabelFontSize },
					'& td:last-of-type': { fontSize: rowValueFontSize },
				}}
			>
				<TableBody>
					{data.status === 'loading' &&
						message(<CircularProgress size={14} color="inherit" aria-label="Loading stats" />, '#555')}

					{data.status === 'error' && message(data.error, '#c62828')}

					{data.status === 'empty' && message('No stats are available for this table.', '#555')}

					{data.status === 'ready' &&
						data.lines.map((line, index) => (
							<EngineRow key={line.label} position={index + 1} name={line.label} value={line.value} hint={line.hint} />
						))}
				</TableBody>
			</Table>
		</SideNodeFrame>
	);
};

export default StatsNode;
