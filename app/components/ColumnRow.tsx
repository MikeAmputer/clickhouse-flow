import React, { memo, useState } from 'react';
import { Collapse, IconButton, Table, TableBody, Tooltip } from '@mui/material';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import KeyboardArrowUpIcon from '@mui/icons-material/KeyboardArrowUp';
import { HighlightedText } from './SearchPanel';
import { rowColors } from './columnLineage/colors';
import type { ColumnMark } from './columnLineage/traceView';
import TransformExpression from './columnLineage/TransformExpression';
import { diffColors } from '../ui/diffColors';
import { columnMatches, enumValueMatches, normalizeQuery } from '../canvas/search';

export type ColumnDiffProps = {
	status: 'added' | 'removed' | 'changed';
	previousType: string | null;
	hint: string | null;
};

export type ColumnProps = {
	position: number;
	name: string;
	type: string;
	defaultKind: string;
	defaultExpression: string;
	diff?: ColumnDiffProps;
	definition?: string;
	fields?: ColumnProps[];
	enumValues?: string[];
};

export type ColumnRowProps = ColumnProps & {
	highlight?: string | null;
	flat?: boolean;
	depth?: number;
	mark?: ColumnMark;
};

const namePadding = 8;
const fieldIndent = 10;

const highlightedStyle: React.CSSProperties = { backgroundColor: '#ffe082' };
const flatStyle: React.CSSProperties = { backgroundColor: '#ebebeb' };
const fieldsTableStyle: React.CSSProperties = { borderCollapse: 'separate', borderSpacing: 0 };
const guideStyle: React.CSSProperties = {
	position: 'absolute',
	top: -1,
	bottom: 0,
	width: 1,
	backgroundColor: '#999',
};
const definitionStyle: React.CSSProperties = {
	fontFamily: 'monospace',
	whiteSpace: 'pre-wrap',
	overflowWrap: 'anywhere',
};
const tooltipSlotProps = {
	tooltip: { sx: { backgroundColor: '#424242', maxWidth: 480, maxHeight: '60vh', overflowY: 'auto' } },
};
const expandButtonStyle = {
	height: 20,
	width: 20,
	marginLeft: '2px',
	marginRight: '-4px',
	color: '#000',
	'&:hover': { backgroundColor: 'rgba(0, 0, 0, 0.12)' },
	'&:active': { transform: 'scale(0.9)' },
};

const ColumnRow: React.FC<ColumnRowProps> = ({ highlight, flat, depth = 0, mark, ...column }) => {
	const fields: ColumnProps[] = column.fields ?? [];
	const [open, setOpen] = useState(column.diff?.status === 'changed' && fields.some((field) => field.diff));
	const needle: string = normalizeQuery(highlight ?? '');
	const matchingFields: ColumnProps[] = needle ? fields.filter((field) => columnMatches(field, needle)) : [];
	const isHighlighted: boolean =
		Boolean(highlight) && (!open || matchingFields.length === 0 || column.name.toLowerCase().includes(needle));
	const isField: boolean = depth > 0;
	const stripe: string = isField ? '' : column.position % 2 === 1 ? 'ch-column-odd' : 'ch-column-even';
	const { diff } = column;
	const tooltip: string =
		diff?.hint ??
		(column.defaultKind || column.defaultExpression ? `${column.defaultKind} ${column.defaultExpression}` : '');
	const background: React.CSSProperties | undefined = mark
		? { backgroundColor: rowColors[mark.role] }
		: isHighlighted
			? highlightedStyle
			: flat
				? flatStyle
				: undefined;
	const textDecoration: string | undefined = diff?.status === 'removed' ? 'line-through' : undefined;
	const typeText: string = diff?.previousType ? `${diff.previousType} → ${column.type}` : column.type;
	const fieldNoun: string = column.enumValues ? 'value' : 'field';
	const isTypeMatch: boolean = needle !== '' && fields.length === 0 && enumValueMatches(column, needle);
	const typeContent: React.ReactElement = (
		<HighlightedText text={typeText} query={isTypeMatch ? (highlight ?? null) : null} />
	);

	const row: React.ReactElement = (
		<tr
			className={isField ? 'ch-nested-field' : `ch-column ${stripe}`}
			export-trim={isField ? undefined : 'true'}
			style={background}
			data-diff={diff?.status}
		>
			<td
				className={`ch-column-name ${stripe}`}
				export-trim={isField ? undefined : 'true'}
				style={{
					...background,
					textDecoration,
					position: diff || isField ? 'relative' : undefined,
					paddingLeft: isField ? namePadding + depth * fieldIndent : undefined,
				}}
			>
				{diff && (
					<span
						aria-hidden="true"
						data-diff-ribbon={diff.status}
						style={{
							position: 'absolute',
							left: 2,
							top: isField ? 5 : 8,
							bottom: isField ? 5 : 8,
							width: 3,
							borderRadius: 2,
							backgroundColor: diffColors[diff.status].strong,
						}}
					/>
				)}
				{Array.from({ length: depth }).map((_, level) => (
					<span
						key={level}
						aria-hidden="true"
						data-nested-guide="true"
						style={{ ...guideStyle, left: namePadding + level * fieldIndent + 2 }}
					/>
				))}
				<HighlightedText text={column.name} query={highlight ?? null} />
				<TransformExpression origin={mark?.origin ?? null} />
				{!open && matchingFields.length > 0 && (
					<span style={{ marginLeft: 8, fontSize: 11, color: '#555', whiteSpace: 'nowrap' }}>
						{`${matchingFields.length} ${fieldNoun}${matchingFields.length === 1 ? ' matches' : 's match'}`}
					</span>
				)}
			</td>
			<td
				className={`ch-column-type ${stripe}`}
				export-trim={isField ? undefined : 'true'}
				style={{ ...background, textDecoration }}
			>
				{tooltip || column.definition ? (
					<Tooltip
						slotProps={column.definition ? tooltipSlotProps : undefined}
						title={
							<>
								{tooltip && <div style={{ whiteSpace: 'pre-line' }}>{tooltip}</div>}
								{column.definition && <div style={definitionStyle}>{column.definition}</div>}
							</>
						}
					>
						<span style={{ textDecoration: 'underline', cursor: 'help' }}>{typeContent}</span>
					</Tooltip>
				) : (
					<span>{typeContent}</span>
				)}
				{fields.length > 0 && (
					<IconButton
						export-hide="true"
						export-move-first="true"
						aria-label="expand-nested"
						aria-expanded={open}
						size="small"
						onClick={() => setOpen(!open)}
						sx={expandButtonStyle}
					>
						{open ? <KeyboardArrowUpIcon fontSize="small" /> : <KeyboardArrowDownIcon fontSize="small" />}
					</IconButton>
				)}
			</td>
		</tr>
	);

	const rows: React.ReactElement =
		fields.length === 0 ? (
			row
		) : (
			<>
				{row}
				<tr>
					<td colSpan={2} style={{ padding: 0 }}>
						<Collapse in={open} timeout="auto" unmountOnExit>
							<Table size="small" aria-label="nested-fields" style={fieldsTableStyle}>
								<TableBody>
									{fields.map((field) => (
										<MemoizedColumn
											key={field.position}
											{...field}
											highlight={matchingFields.includes(field) ? highlight : null}
											depth={depth + 1}
										/>
									))}
								</TableBody>
							</Table>
						</Collapse>
					</td>
				</tr>
			</>
		);

	return isField ? rows : <tbody data-column={column.name}>{rows}</tbody>;
};

const MemoizedColumn = memo(ColumnRow);

export default MemoizedColumn;
