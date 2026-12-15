import { Divider, ListItemIcon, ListItemText, Menu, MenuItem } from '@mui/material';
import type { SxProps, Theme } from '@mui/material/styles';
import type { MouseEvent, ReactElement } from 'react';
import {
	resolveMenu,
	type MenuAction,
	type MenuContext,
	type MenuHandlers,
	type MenuItemModel,
} from '../utils/flowMenu';

export type ContextMenuState = {
	x: number;
	y: number;
	context: MenuContext;
};

export type ChContextMenuProps = {
	state: ContextMenuState | null;
	actions: readonly MenuAction[];
	handlers: MenuHandlers;
	onClose: () => void;
};

const menuSx: SxProps<Theme> = {
	'& .MuiPaper-root': {
		minWidth: 190,
		marginTop: '4px',
		borderRadius: '10px',
		border: '1px solid rgba(0, 0, 0, 0.08)',
		boxShadow: '0 8px 24px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.08)',
	},
	'& .MuiList-root': {
		padding: '4px',
	},
	'& .MuiMenuItem-root': {
		minHeight: 30,
		padding: '4px 10px',
		borderRadius: '6px',
		fontSize: 13.5,
		gap: '10px',
		'&:hover, &.Mui-focusVisible': {
			backgroundColor: 'rgba(25, 118, 210, 0.08)',
		},
	},
	'& .MuiListItemIcon-root': {
		minWidth: 0,
		color: '#455a64',
	},
	'& .MuiListItemIcon-root .MuiSvgIcon-root': {
		fontSize: 18,
	},
	'& .MuiListItemText-primary': {
		fontSize: 13.5,
	},
	'& .MuiDivider-root': {
		margin: '4px 0',
	},
};

const ChContextMenu: React.FC<ChContextMenuProps> = ({ state, actions, handlers, onClose }) => {
	const items: MenuItemModel[] = state ? resolveMenu(actions, state.context, handlers) : [];

	const children: ReactElement[] = items.flatMap((item, index): ReactElement[] => {
		const Icon = item.icon;

		const entry: ReactElement = (
			<MenuItem
				key={item.id}
				disabled={!item.enabled}
				onClick={() => {
					onClose();
					item.run();
				}}
			>
				<ListItemIcon>
					<Icon fontSize="small" />
				</ListItemIcon>
				<ListItemText>{item.label}</ListItemText>
			</MenuItem>
		);

		return index > 0 && items[index - 1].group !== item.group
			? [<Divider key={`${item.id}-divider`} />, entry]
			: [entry];
	});

	return (
		<Menu
			open={state != null && items.length > 0}
			onClose={onClose}
			anchorReference="anchorPosition"
			anchorPosition={state ? { top: state.y, left: state.x } : undefined}
			sx={menuSx}
			slotProps={{
				root: {
					onContextMenu: (event: MouseEvent) => {
						event.preventDefault();
						onClose();
					},
				},
			}}
		>
			{children}
		</Menu>
	);
};

export default ChContextMenu;
