import React, { useState } from 'react';
import { Collapse, IconButton, Table, TableBody, TableCell, TableRow } from '@mui/material';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import KeyboardArrowUpIcon from '@mui/icons-material/KeyboardArrowUp';
import type { ChProjection } from '../schema/ChProjection';

const oddColor = '#dbdbdb';
const evenColor = '#ebebeb';
const separator = '1px solid #cfcfcf';

const labelStyle: React.CSSProperties = { fontSize: 12, color: '#555', padding: '5px 8px', border: 0 };
const buttonCellStyle: React.CSSProperties = { textAlign: 'right', padding: '0 4px', border: 0 };
const queryStyle: React.CSSProperties = {
	whiteSpace: 'pre-wrap',
	fontFamily: 'var(--font-jb-mono-regular)',
	fontSize: 13,
	lineHeight: 1.3,
	padding: '2px 16px 7px 24px',
};
const nameStyle: React.CSSProperties = {
	fontSize: 12,
	color: '#555',
	padding: '4px 8px 4px 16px',
	overflowWrap: 'anywhere',
	border: 0,
	borderTop: separator,
};
const expandButtonStyle = {
	height: 20,
	width: 20,
	color: '#000',
	'&:hover': { backgroundColor: 'rgba(0, 0, 0, 0.12)' },
	'&:active': { transform: 'scale(0.9)' },
};

const Projection: React.FC<ChProjection> = ({ name, query, options }) => {
	const [open, setOpen] = useState(false);

	return (
		<>
			<TableRow export-trim="true">
				<TableCell style={nameStyle}>{name}</TableCell>
				<TableCell style={{ ...buttonCellStyle, borderTop: separator }}>
					<IconButton
						export-hide="true"
						aria-label={`expand-projection ${name}`}
						aria-expanded={open}
						size="small"
						onClick={() => setOpen(!open)}
						sx={expandButtonStyle}
					>
						{open ? <KeyboardArrowUpIcon fontSize="small" /> : <KeyboardArrowDownIcon fontSize="small" />}
					</IconButton>
				</TableCell>
			</TableRow>
			<TableRow>
				<TableCell colSpan={2} style={{ padding: 0, border: 0 }}>
					<Collapse in={open} timeout="auto" unmountOnExit>
						<div {...{ 'sql-text': 'true' }} style={queryStyle}>
							{options ? `${query}\n${options}` : query}
						</div>
					</Collapse>
				</TableCell>
			</TableRow>
		</>
	);
};

export type ChProjectionsProps = {
	position: number;
	projections: ChProjection[];
};

const ChProjections: React.FC<ChProjectionsProps> = ({ position, projections }) => {
	const [open, setOpen] = useState(false);
	const background: string = position % 2 === 1 ? oddColor : evenColor;

	return (
		<>
			<TableRow export-trim="true" style={{ backgroundColor: background }}>
				<TableCell export-trim="true" style={labelStyle}>
					PROJECTIONS
				</TableCell>
				<TableCell export-trim="true" style={buttonCellStyle}>
					<IconButton
						export-hide="true"
						aria-label="expand-projections"
						aria-expanded={open}
						size="small"
						onClick={() => setOpen(!open)}
						sx={expandButtonStyle}
					>
						{open ? <KeyboardArrowUpIcon fontSize="small" /> : <KeyboardArrowDownIcon fontSize="small" />}
					</IconButton>
				</TableCell>
			</TableRow>
			<TableRow>
				<TableCell colSpan={2} style={{ padding: 0, border: 0 }}>
					<Collapse in={open} timeout="auto" unmountOnExit>
						<Table size="small" aria-label="projections" style={{ borderCollapse: 'separate', borderSpacing: 0 }}>
							<TableBody>
								{projections.map((projection) => (
									<Projection key={projection.name} {...projection} />
								))}
							</TableBody>
						</Table>
					</Collapse>
				</TableCell>
			</TableRow>
		</>
	);
};

export default ChProjections;
