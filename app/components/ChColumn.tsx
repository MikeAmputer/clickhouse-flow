import React from 'react';
import { TableCell, TableRow, Tooltip } from '@mui/material';
import { styled } from '@mui/material/styles';
import { HighlightedText } from './ChSearch';
import { diffColors } from '../ui/diffColors';

const padding = '5px';
const horizontalPadding = '8px';

const oddColor = '#fffbd4';
const evenColor = '#ebebeb';

const StyledTableRow = styled(TableRow)(() => ({
	'&:nth-of-type(even)': {
		backgroundColor: evenColor,
	},
	'&:nth-of-type(odd)': {
		backgroundColor: oddColor,
	},
}));

const OddNameTableCell = styled(TableCell)(() => ({
	fontSize: 14,
	color: '#000',
	textAlign: 'left',
	padding: padding,
	backgroundColor: oddColor,
	border: 0,
	paddingLeft: horizontalPadding,
}));

const EvenNameTableCell = styled(TableCell)(() => ({
	fontSize: 14,
	color: '#000',
	textAlign: 'left',
	padding: padding,
	backgroundColor: evenColor,
	border: 0,
	paddingLeft: horizontalPadding,
}));

const OddTypeTableCell = styled(TableCell)(() => ({
	fontSize: 12,
	color: '#777',
	textAlign: 'right',
	padding: padding,
	border: 0,
	backgroundColor: oddColor,
	paddingRight: horizontalPadding,
}));

const EvenTypeTableCell = styled(TableCell)(() => ({
	fontSize: 12,
	color: '#777',
	textAlign: 'right',
	padding: padding,
	border: 0,
	backgroundColor: evenColor,
	paddingRight: horizontalPadding,
}));

export type ChColumnDiffProps = {
	status: 'added' | 'removed' | 'changed';
	previousType: string | null;
	hint: string | null;
};

export type ChColumnProps = {
	position: number;
	name: string;
	type: string;
	defaultKind: string;
	defaultExpression: string;
	diff?: ChColumnDiffProps;
};

export type ChColumnViewProps = ChColumnProps & {
	highlight?: string | null;
	flat?: boolean;
};

const highlightedCellStyle = { backgroundColor: '#ffe082' };
const flatCellStyle = { backgroundColor: evenColor };

const ChColumn: React.FC<ChColumnViewProps> = ({ highlight, flat, ...column }) => {
	const isOdd = column.position % 2 === 1;
	const NameCell = isOdd ? OddNameTableCell : EvenNameTableCell;
	const TypeCell = isOdd ? OddTypeTableCell : EvenTypeTableCell;

	const { diff } = column;
	const tooltip: string =
		diff?.hint ??
		(column.defaultKind || column.defaultExpression ? `${column.defaultKind} ${column.defaultExpression}` : '');
	const cellSx = highlight ? highlightedCellStyle : flat ? flatCellStyle : undefined;
	const rowSx = cellSx ? { '&&&': cellSx } : undefined;
	const textDecoration: string | undefined = diff?.status === 'removed' ? 'line-through' : undefined;
	const typeText: string = diff?.previousType ? `${diff.previousType} → ${column.type}` : column.type;

	return (
		<StyledTableRow export-trim="true" sx={rowSx} data-diff={diff?.status}>
			<NameCell export-trim="true" sx={cellSx} style={{ textDecoration, position: diff ? 'relative' : undefined }}>
				{diff && (
					<span
						aria-hidden="true"
						data-diff-ribbon={diff.status}
						style={{
							position: 'absolute',
							left: 2,
							top: 8,
							bottom: 8,
							width: 3,
							borderRadius: 2,
							backgroundColor: diffColors[diff.status].strong,
						}}
					/>
				)}
				<HighlightedText text={column.name} query={highlight ?? null} />
			</NameCell>
			<TypeCell export-trim="true" sx={cellSx} style={{ textDecoration }}>
				{tooltip ? (
					<Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{tooltip}</span>}>
						<span style={{ textDecoration: 'underline', cursor: 'help' }}>{typeText}</span>
					</Tooltip>
				) : (
					<span>{typeText}</span>
				)}
			</TypeCell>
		</StyledTableRow>
	);
};

export default ChColumn;
