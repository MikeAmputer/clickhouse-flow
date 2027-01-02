import React, { useContext } from 'react';
import { SearchContext } from './SearchPanel';
import { IconButton, Paper, Table, TableBody, TableCell, TableContainer, TableRow } from '@mui/material';
import { styled } from '@mui/material/styles';
import CloseIcon from '@mui/icons-material/Close';
import { Handle, Position, useReactFlow } from '@xyflow/react';

export const sideInputHandleId = 'side-in';

export const rowsUnderlayColor = '#ebebeb';

const headerColor = '#455a64';
const headerHoverColor = '#263238';
const headerPadding = '3px 5px 4px';
const horizontalPadding = '4px';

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

export type SideNodeFrameProps = {
	nodeId: string;
	title: string;
	closeLabel: string;
	maxWidth?: number;
	children: React.ReactNode;
};

const SideNodeFrame: React.FC<SideNodeFrameProps> = ({ nodeId, title, closeLabel, maxWidth, children }) => {
	const { deleteElements } = useReactFlow();
	const search = useContext(SearchContext);

	return (
		<>
			<Handle
				id={sideInputHandleId}
				type="target"
				position={Position.Left}
				style={{ transform: 'scale(0)' }}
				isConnectable={false}
			/>

			<TableContainer
				component={Paper}
				elevation={5}
				aria-label="ch-side-container"
				style={{
					width: 'max-content',
					maxWidth,
					opacity: search.matches != null ? 0.25 : 1,
					transition: 'opacity 0.15s',
				}}
			>
				<StyledTable size="small" aria-label="ch-side">
					<TableBody>
						<HeaderRow export-trim="true">
							<TitleCell export-trim="true">{title}</TitleCell>
							<CloseCell export-trim="true">
								<CloseButton
									className="nodrag"
									export-hide="true"
									aria-label={closeLabel}
									size="small"
									onClick={() => deleteElements({ nodes: [{ id: nodeId }] })}
								>
									<CloseIcon fontSize="small" />
								</CloseButton>
							</CloseCell>
						</HeaderRow>

						<TableRow>
							<TableCell style={{ padding: 0, borderWidth: 0 }} colSpan={2}>
								{children}
							</TableCell>
						</TableRow>
					</TableBody>
				</StyledTable>
			</TableContainer>
		</>
	);
};

export default SideNodeFrame;
