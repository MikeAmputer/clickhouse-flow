import React, { createContext, useEffect, useState } from 'react';
import { CircularProgress, Dialog, IconButton } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import { diffColors } from '../ui/diffColors';
import { diffLines, type DiffLine, type DiffRow } from '../utils/textDiff';
import type { ChTableDefinitions, ChTableProps } from './ChTable';

export type OpenDiffPanel = (tableId: string) => void;

export const DiffPanelContext = createContext<OpenDiffPanel | null>(null);

export type ComparedNames = {
	base: string;
	target: string;
};

type CellStyle = {
	row: string | undefined;
	segment: string | undefined;
};

const emptyCellColor = '#f3f3f3';

const baseStyles: Record<DiffRow['status'], CellStyle> = {
	same: { row: undefined, segment: undefined },
	added: { row: emptyCellColor, segment: undefined },
	removed: { row: diffColors.removed.tint, segment: undefined },
	changed: { row: '#fbeaea', segment: '#efb3b3' },
};

const targetStyles: Record<DiffRow['status'], CellStyle> = {
	same: { row: undefined, segment: undefined },
	added: { row: diffColors.added.tint, segment: undefined },
	removed: { row: emptyCellColor, segment: undefined },
	changed: { row: '#e9f4e8', segment: '#b4dab1' },
};

export async function formatDefinition(sql: string | null): Promise<string | null> {
	if (sql == null) {
		return null;
	}

	try {
		const { format } = await import('sql-formatter');

		return format(sql, { language: 'clickhouse', expressionWidth: 40 });
	} catch (error) {
		console.error('Failed to format a definition for comparison:', error);

		return sql;
	}
}

type DiffCellProps = {
	line: DiffLine | null;
	style: CellStyle;
	side: 'base' | 'target';
};

const DiffCell: React.FC<DiffCellProps> = ({ line, style, side }) => (
	<>
		<div
			style={{
				backgroundColor: style.row,
				color: '#999',
				textAlign: 'right',
				padding: '0 8px',
				userSelect: 'none',
				borderLeft: side === 'target' ? '1px solid #ddd' : undefined,
			}}
		>
			{line?.number}
		</div>
		<div
			data-side={side}
			style={{
				backgroundColor: style.row,
				whiteSpace: 'pre-wrap',
				overflowWrap: 'anywhere',
				paddingRight: 8,
				minWidth: 0,
			}}
		>
			{line?.segments.map((segment, index) =>
				segment.changed ? (
					<mark key={index} style={{ backgroundColor: style.segment, color: 'inherit', padding: 0 }}>
						{segment.text}
					</mark>
				) : (
					<span key={index}>{segment.text}</span>
				),
			)}
		</div>
	</>
);

export type ChDiffPanelProps = {
	table: ChTableProps;
	definitions: ChTableDefinitions;
	names: ComparedNames;
	onClose: () => void;
};

const ChDiffPanel: React.FC<ChDiffPanelProps> = ({ table, definitions, names, onClose }) => {
	const [rows, setRows] = useState<DiffRow[] | null>(null);

	useEffect(() => {
		let outdated: boolean = false;

		Promise.all([formatDefinition(definitions.base), formatDefinition(definitions.target)]).then(([base, target]) => {
			if (!outdated) {
				setRows(diffLines(base, target));
			}
		});

		return () => {
			outdated = true;
		};
	}, [definitions]);

	const status = table.diff?.status;
	const sideTitle = (name: string, definition: string | null): string =>
		definition == null ? `${name} (does not exist)` : name;

	return (
		<Dialog open onClose={onClose} fullWidth maxWidth="xl" className="nokey" aria-labelledby="ch-diff-title">
			<div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 8px 10px 16px', color: '#000' }}>
				<span id="ch-diff-title" style={{ fontSize: 16, fontWeight: 500, overflowWrap: 'anywhere' }}>
					{table.presentationName}
				</span>
				{status && status !== 'same' && (
					<span
						style={{
							backgroundColor: diffColors[status].strong,
							color: '#fff',
							borderRadius: 3,
							padding: '2px 8px',
							fontSize: 12,
							fontWeight: 500,
						}}
					>
						{table.diff?.label}
					</span>
				)}
				<IconButton size="small" aria-label="close-diff" onClick={onClose} style={{ marginLeft: 'auto' }}>
					<CloseIcon fontSize="small" />
				</IconButton>
			</div>

			<div
				style={{
					display: 'grid',
					gridTemplateColumns: '1fr 1fr',
					borderTop: '1px solid #ddd',
					borderBottom: '1px solid #ddd',
					backgroundColor: '#fafafa',
					color: '#000',
					fontSize: 13,
					fontWeight: 500,
				}}
			>
				<div style={{ padding: '6px 16px' }}>{sideTitle(names.base, definitions.base)}</div>
				<div style={{ padding: '6px 16px', borderLeft: '1px solid #ddd' }}>
					{sideTitle(names.target, definitions.target)}
				</div>
			</div>

			<div style={{ overflowY: 'auto', minHeight: 120 }}>
				{rows == null ? (
					<div style={{ display: 'flex', justifyContent: 'center', padding: 40 }}>
						<CircularProgress size={28} aria-label="Loading diff" style={{ color: '#000' }} />
					</div>
				) : (
					<div
						aria-label="ch-diff"
						style={{
							display: 'grid',
							gridTemplateColumns: 'minmax(36px, auto) minmax(0, 1fr) minmax(36px, auto) minmax(0, 1fr)',
							fontFamily: 'var(--font-jb-mono-regular), monospace',
							fontSize: 13,
							lineHeight: 1.45,
							color: '#000',
							padding: '6px 0',
						}}
					>
						{rows.map((row, index) => (
							<React.Fragment key={index}>
								<DiffCell line={row.base} style={baseStyles[row.status]} side="base" />
								<DiffCell line={row.target} style={targetStyles[row.status]} side="target" />
							</React.Fragment>
						))}
					</div>
				)}
			</div>

			<div style={{ padding: '6px 16px', fontSize: 12, color: '#777', borderTop: '1px solid #ddd' }}>
				The name of the compared database is left out, or shown as {'{db}'}.
			</div>
		</Dialog>
	);
};

export default ChDiffPanel;
