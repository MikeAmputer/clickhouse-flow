import React, { useState, type CSSProperties } from 'react';
import { Button, Menu, MenuItem, Tooltip } from '@mui/material';
import type { SvgIconComponent } from '@mui/icons-material';
import ArrowDropDownIcon from '@mui/icons-material/ArrowDropDown';

export const dialogButtonStyle: CSSProperties = { textTransform: 'none' };

const hintSlotProps = { tooltip: { sx: { maxWidth: 400, whiteSpace: 'pre-line' } } } as const;

export type PanelButtonProps = {
	label: string;
	icon: SvgIconComponent;
	disabled?: boolean;
	hint?: string;
	isHighlighted?: boolean;
	isPressed?: boolean;
	hasMenu?: boolean;
	onClick: (event: React.MouseEvent<HTMLElement>) => void;
};

export const PanelButton: React.FC<PanelButtonProps> = (props) => {
	const Icon: SvgIconComponent = props.icon;

	return (
		<Tooltip title={props.hint ?? ''} disableInteractive slotProps={hintSlotProps}>
			<span>
				<Button
					size="small"
					color={props.isHighlighted || props.isPressed ? 'primary' : 'inherit'}
					disabled={props.disabled}
					aria-pressed={props.isPressed}
					aria-haspopup={props.hasMenu ? 'menu' : undefined}
					startIcon={<Icon />}
					endIcon={props.hasMenu ? <ArrowDropDownIcon /> : undefined}
					onClick={props.onClick}
					sx={{
						minWidth: 0,
						height: 26,
						padding: '0 8px',
						fontSize: 13,
						lineHeight: '26px',
						textTransform: 'none',
						backgroundColor: props.isPressed ? 'rgba(25, 118, 210, 0.12)' : undefined,
						'& .MuiButton-startIcon': { marginRight: '4px', marginLeft: 0 },
						'& .MuiButton-endIcon': { marginLeft: 0, marginRight: '-6px' },
						'& .MuiButton-startIcon .MuiSvgIcon-root': { fontSize: 16 },
					}}
				>
					<span style={{ position: 'relative', top: 1 }}>{props.label}</span>
				</Button>
			</span>
		</Tooltip>
	);
};

export type PanelSeparatorProps = {
	style?: CSSProperties;
};

export const PanelSeparator: React.FC<PanelSeparatorProps> = ({ style }) => (
	<span aria-hidden="true" style={{ width: 1, height: 16, margin: '0 6px', backgroundColor: '#d0d0d0', ...style }} />
);

export type PanelChoice = {
	label: string;
	disabled?: boolean;
	hint?: string;
	run: () => void;
};

export type PanelMenuProps = {
	label: string;
	icon: SvgIconComponent;
	disabled: boolean;
	hint?: string;
	choices: readonly PanelChoice[];
};

export const PanelMenu: React.FC<PanelMenuProps> = ({ label, icon, disabled, hint, choices }) => {
	const [anchor, setAnchor] = useState<HTMLElement | null>(null);

	return (
		<>
			<PanelButton
				label={label}
				icon={icon}
				disabled={disabled}
				hint={hint}
				hasMenu
				onClick={(event) => setAnchor(event.currentTarget)}
			/>
			<Menu open={anchor !== null} anchorEl={anchor} onClose={() => setAnchor(null)}>
				{choices.map((choice) => {
					const item = (
						<MenuItem
							key={choice.label}
							dense
							disabled={choice.disabled}
							onClick={() => {
								if (!choice.disabled) {
									setAnchor(null);
									choice.run();
								}
							}}
							sx={choice.hint ? { '&.Mui-disabled': { pointerEvents: 'auto' } } : undefined}
						>
							{choice.label}
						</MenuItem>
					);

					return choice.hint ? (
						<Tooltip
							key={choice.label}
							title={choice.hint}
							placement="right"
							describeChild
							disableInteractive
							slotProps={hintSlotProps}
						>
							{item}
						</Tooltip>
					) : (
						item
					);
				})}
			</Menu>
		</>
	);
};
