import React, { SetStateAction, Dispatch } from 'react';
import { styled } from '@mui/material/styles';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import KeyboardArrowUpIcon from '@mui/icons-material/KeyboardArrowUp';
import { TableCell, TableRow, IconButton, Tooltip } from '@mui/material';
import { WarningIcon } from './columnLineage/SectionIcons';
import { HighlightedText } from './SearchPanel';
import { ownDataStyling } from '@/app/ui/ownDataStyling';

const padding = '3px 5px 4px';
const horizontalPadding = '4px';

const ownDataHeaderColor = '#000';
const viewHeaderColor = '#383838';

interface TableStyledHeaderProps {
	hasowndata?: boolean;
}

const TableHeadRow = styled(
	TableRow,
	ownDataStyling,
)<TableStyledHeaderProps>(({ hasowndata }) => ({
	backgroundColor: hasowndata ? ownDataHeaderColor : viewHeaderColor,
}));

const TableNameCell = styled(
	TableCell,
	ownDataStyling,
)<TableStyledHeaderProps>(({ hasowndata }) => ({
	backgroundColor: hasowndata ? ownDataHeaderColor : viewHeaderColor,
	color: '#fff',
	fontSize: 14,
	textAlign: 'left',
	padding: padding,
	border: 0,
	paddingLeft: horizontalPadding,
}));

const ExpandCell = styled(
	TableCell,
	ownDataStyling,
)<TableStyledHeaderProps>(({ hasowndata }) => ({
	backgroundColor: hasowndata ? ownDataHeaderColor : viewHeaderColor,
	textAlign: 'right',
	padding: padding,
	border: 0,
	paddingRight: horizontalPadding,
}));

const ExpandButton = styled(
	IconButton,
	ownDataStyling,
)<TableStyledHeaderProps>(({ hasowndata }) => ({
	height: 25,
	width: 25,
	color: '#fff',
	'&:hover': {
		backgroundColor: hasowndata ? viewHeaderColor : ownDataHeaderColor,
	},
	'&:active': {
		transform: 'scale(0.9)',
	},
}));

export type TableHeaderProps = {
	name: string;
	hasOwnData: boolean;
	openState: [boolean, Dispatch<SetStateAction<boolean>>];
	highlight?: string | null;
	computedNames: string[];
	note?: string | null;
};

const TableHeader: React.FC<TableHeaderProps> = (props) => {
	const [open, setOpen] = props.openState;

	return (
		<TableHeadRow export-trim="true" hasowndata={props.hasOwnData}>
			<TableNameCell export-trim="true" hasowndata={props.hasOwnData}>
				<span data-table-name="true">
					<HighlightedText text={props.name} query={props.highlight ?? null} />
				</span>
				{props.computedNames.length > 0 && (
					<Tooltip
						title={`A link may be missing, because the name of a dictionary or a Join table is computed: ${props.computedNames.join(', ')}`}
					>
						<span
							export-remove="true"
							aria-label="computed-names"
							style={{ display: 'inline-flex', verticalAlign: 'text-bottom', marginLeft: 6, color: '#ffd54f' }}
						>
							<WarningIcon style={{ fontSize: 16 }} />
						</span>
					</Tooltip>
				)}
				{props.note && (
					<span style={{ marginLeft: 8, fontSize: 11, color: '#ffd54f', whiteSpace: 'nowrap' }}>{props.note}</span>
				)}
			</TableNameCell>
			<ExpandCell export-trim="true" hasowndata={props.hasOwnData}>
				<ExpandButton
					export-hide="true"
					hasowndata={props.hasOwnData}
					aria-label={'expand-table'}
					size={'small'}
					onClick={() => setOpen(!open)}
				>
					{open ? <KeyboardArrowUpIcon /> : <KeyboardArrowDownIcon />}
				</ExpandButton>
			</ExpandCell>
		</TableHeadRow>
	);
};

export default TableHeader;
