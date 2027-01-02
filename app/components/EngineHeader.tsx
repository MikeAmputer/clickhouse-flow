import React, { SetStateAction, Dispatch } from 'react';
import { styled } from '@mui/material/styles';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import KeyboardArrowUpIcon from '@mui/icons-material/KeyboardArrowUp';
import { TableCell, TableRow, IconButton, Tooltip } from '@mui/material';
import AccessTimeIcon from '@mui/icons-material/AccessTime';
import AccountTreeOutlinedIcon from '@mui/icons-material/AccountTreeOutlined';
import DataObjectIcon from '@mui/icons-material/DataObject';
import type { ViewParameter } from '@/app/schema/definition';
import { formatType } from '@/app/schema/nestedType';
import { definitionStyle, definitionTooltipProps } from '@/app/ui/definitionTooltip';
import { ownDataStyling } from '@/app/ui/ownDataStyling';

const padding = '4px 5px';
const horizontalPadding = '4px';

const ownDataHeaderColor = '#000';
const viewHeaderColor = '#383838';

interface EngineStyledProps {
	hasowndata?: boolean;
}

const EngineHeaderRow = styled(
	TableRow,
	ownDataStyling,
)<EngineStyledProps>(({ hasowndata }) => ({
	backgroundColor: hasowndata ? ownDataHeaderColor : viewHeaderColor,
}));

const EngineNameCell = styled(
	TableCell,
	ownDataStyling,
)<EngineStyledProps>(({ hasowndata }) => ({
	backgroundColor: hasowndata ? ownDataHeaderColor : viewHeaderColor,
	color: '#fff',
	fontSize: 14,
	fontStyle: 'oblique',
	textAlign: 'left',
	padding: padding,
	border: 0,
	paddingLeft: horizontalPadding,
}));

const ExpandCell = styled(
	TableCell,
	ownDataStyling,
)<EngineStyledProps>(({ hasowndata }) => ({
	backgroundColor: hasowndata ? ownDataHeaderColor : viewHeaderColor,
	textAlign: 'right',
	padding: padding,
	border: 0,
	paddingRight: horizontalPadding,
}));

const ExpandButton = styled(
	IconButton,
	ownDataStyling,
)<EngineStyledProps>(({ hasowndata }) => ({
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

const RefreshableIcon = styled(AccessTimeIcon)<EngineStyledProps>({
	height: 20,
	width: 20,
	color: '#ddd',
	marginRight: 2,
});

const DependentIcon = styled(AccountTreeOutlinedIcon)<EngineStyledProps>({
	height: 20,
	width: 20,
	color: '#ddd',
	marginRight: 2,
});

const ParametersIcon = styled(DataObjectIcon)<EngineStyledProps>({
	height: 20,
	width: 20,
	color: '#ddd',
	marginRight: 2,
});

export type RefreshableProps = {
	description: string;
	hasSchedule: boolean;
};

const parameterListStyle: React.CSSProperties = {
	...definitionStyle,
	display: 'grid',
	gridTemplateColumns: 'auto 1fr',
	gap: '3px 12px',
};

export type EngineHeaderProps = {
	engineName: string;
	engineArguments: string[];
	hasOwnData: boolean;
	hasEngineKeys: boolean;
	openState: [boolean, Dispatch<SetStateAction<boolean>>];
	refreshable: RefreshableProps | null;
	parameters: ViewParameter[];
};

const EngineHeader: React.FC<EngineHeaderProps> = (props) => {
	const [open, setOpen] = props.openState;

	return (
		<EngineHeaderRow export-trim="true" hasowndata={props.hasOwnData}>
			<EngineNameCell export-trim="true" hasowndata={props.hasOwnData}>
				{props.engineName}
				{props.engineArguments.length > 0 ? (
					<>
						(
						<Tooltip
							title={
								<span style={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>
									{props.engineArguments.join('\n')}
								</span>
							}
						>
							<span style={{ cursor: 'help', padding: '0 2px' }}>…</span>
						</Tooltip>
						)
					</>
				) : null}
			</EngineNameCell>
			<ExpandCell export-trim="true" hasowndata={props.hasOwnData}>
				{props.parameters.length > 0 && (
					<Tooltip slotProps={definitionTooltipProps} title={<ParameterList parameters={props.parameters} />}>
						<ParametersIcon fontSize="small" sx={{ cursor: 'help' }} />
					</Tooltip>
				)}
				{props.hasEngineKeys ? (
					<ExpandButton
						export-hide="true"
						hasowndata={props.hasOwnData}
						aria-label={'expand-table'}
						size={'small'}
						onClick={() => setOpen(!open)}
					>
						{open ? <KeyboardArrowUpIcon /> : <KeyboardArrowDownIcon />}
					</ExpandButton>
				) : props.refreshable ? (
					<Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{props.refreshable.description}</span>}>
						{props.refreshable.hasSchedule ? (
							<RefreshableIcon fontSize="small" sx={{ cursor: 'help' }} />
						) : (
							<DependentIcon fontSize="small" sx={{ cursor: 'help' }} />
						)}
					</Tooltip>
				) : (
					<></>
				)}
			</ExpandCell>
		</EngineHeaderRow>
	);
};

type ParameterListProps = {
	parameters: readonly ViewParameter[];
};

const ParameterList: React.FC<ParameterListProps> = ({ parameters }) => (
	<>
		<div style={{ marginBottom: 4 }}>Parameters</div>
		<div style={parameterListStyle}>
			{parameters.map(({ name, type }) => (
				<React.Fragment key={name}>
					<span style={{ fontWeight: 700 }}>{name}</span>
					<span style={{ color: '#cfd8dc' }}>{formatType(type)}</span>
				</React.Fragment>
			))}
		</div>
	</>
);

export default EngineHeader;
