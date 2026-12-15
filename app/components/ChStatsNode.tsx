import React, { useContext } from 'react';
import { SearchContext } from './ChSearch';
import ChEngineRow from './ChEngineRow';
import {
	CircularProgress,
	IconButton,
	Paper,
	Table,
	TableBody,
	TableCell,
	TableContainer,
	TableRow,
} from '@mui/material';
import { styled } from '@mui/material/styles';
import CloseIcon from '@mui/icons-material/Close';
import { Handle, Position, useReactFlow } from '@xyflow/react';
import type { Node, NodeProps } from '@xyflow/react';
import type { StatLine } from '../utils/tableStats';

export type ChStatsNodeData = {
	title: string;
	status: 'loading' | 'ready' | 'empty' | 'error';
	lines: StatLine[];
	error: string | null;
};

export type ChStatsNode = Node<ChStatsNodeData, 'ch-stats'>;

export const statsInputHandleId: string = 'stats-in';

const headerColor = '#455a64';
const headerHoverColor = '#263238';
const rowsUnderlayColor = '#ebebeb';
const headerPadding = '3px 5px 4px';
const horizontalPadding = '4px';
const rowVerticalPadding = '3px';
const rowLineHeight = '16.5px';
const rowLabelFontSize = 11;
const rowValueFontSize = 12;

const StyledTable = styled(Table)(() => ({
	borderCollapse: 'separate',
	borderSpacing: 0,
	background: headerColor,
	minWidth: 250,
	borderStyle: 'solid',
	borderWidth: 0,
	borderColor: headerColor,
	whiteSpace: 'nowrap',
	'& td:first-of-type': {
		paddingRight: 24,
	},
}));

const HeaderRow = styled(TableRow)(() => ({
	backgroundColor: headerColor,
}));

const TitleCell = styled(TableCell)(() => ({
	backgroundColor: headerColor,
	color: '#fff',
	fontSize: 14,
	textAlign: 'left',
	padding: headerPadding,
	border: 0,
	paddingLeft: horizontalPadding,
}));

const CloseCell = styled(TableCell)(() => ({
	backgroundColor: headerColor,
	textAlign: 'right',
	padding: headerPadding,
	border: 0,
	paddingRight: horizontalPadding,
}));

const CloseButton = styled(IconButton)(() => ({
	height: 25,
	width: 25,
	color: '#fff',
	'&:hover': {
		backgroundColor: headerHoverColor,
	},
	'&:active': {
		transform: 'scale(0.9)',
	},
}));

const MessageCell = styled(TableCell)(() => ({
	fontSize: 12,
	textAlign: 'left',
	padding: '5px 8px',
	backgroundColor: rowsUnderlayColor,
	border: 0,
}));

const ChStatsNode: React.FC<NodeProps<ChStatsNode>> = ({ id, data }) => {
	const { deleteElements } = useReactFlow();
	const search = useContext(SearchContext);

	const message = (text: React.ReactNode, color: string): React.ReactNode => (
		<TableRow export-trim="true">
			<MessageCell export-trim="true" colSpan={2} style={{ color }}>
				{text}
			</MessageCell>
		</TableRow>
	);

	return (
		<>
			<Handle
				id={statsInputHandleId}
				type="target"
				position={Position.Left}
				style={{ transform: 'scale(0)' }}
				isConnectable={false}
			/>

			<TableContainer
				component={Paper}
				elevation={5}
				aria-label="ch-stats-container"
				style={{ width: 'max-content', opacity: search.matches != null ? 0.25 : 1, transition: 'opacity 0.15s' }}
			>
				<StyledTable size="small" aria-label="ch-stats">
					<TableBody>
						<HeaderRow export-trim="true">
							<TitleCell export-trim="true">{data.title}</TitleCell>
							<CloseCell export-trim="true">
								<CloseButton
									className="nodrag"
									export-hide="true"
									aria-label="close-stats"
									size="small"
									onClick={() => deleteElements({ nodes: [{ id }] })}
								>
									<CloseIcon fontSize="small" />
								</CloseButton>
							</CloseCell>
						</HeaderRow>

						<TableRow>
							<TableCell style={{ padding: 0, borderWidth: 0 }} colSpan={2}>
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
												<ChEngineRow
													key={line.label}
													position={index + 1}
													name={line.label}
													value={line.value}
													hint={line.hint}
												/>
											))}
									</TableBody>
								</Table>
							</TableCell>
						</TableRow>
					</TableBody>
				</StyledTable>
			</TableContainer>
		</>
	);
};

export default ChStatsNode;
