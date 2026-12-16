import React from 'react';
import { IconButton, Tooltip } from '@mui/material';

export type ToolbarButtonProps = {
	label: string;
	disabled?: boolean;
	onClick: () => void;
	children: React.ReactNode;
};

const ToolbarButton: React.FC<ToolbarButtonProps> = (props) => (
	<Tooltip title={props.label} disableInteractive>
		<span style={{ display: 'flex' }}>
			<IconButton
				aria-label={props.label}
				disabled={props.disabled}
				onClick={props.onClick}
				sx={{
					width: 30,
					height: 30,
					padding: 0,
					borderRadius: '4px',
					color: '#000',
					backgroundColor: '#fff',
					'&:hover': { backgroundColor: '#f0f0f0' },
					'&.Mui-disabled': { color: 'rgba(0, 0, 0, 0.26)', backgroundColor: '#fff' },
					'& .MuiSvgIcon-root': { fontSize: 20 },
				}}
			>
				{props.children}
			</IconButton>
		</span>
	</Tooltip>
);

export default ToolbarButton;
