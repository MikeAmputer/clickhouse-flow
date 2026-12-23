import { Divider, ListItemIcon, ListItemText, Menu, MenuItem, MenuList, Paper, Popper } from '@mui/material';
import type { SxProps, Theme } from '@mui/material/styles';
import CheckIcon from '@mui/icons-material/Check';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import { useEffect, useRef, useState, type MouseEvent, type ReactElement } from 'react';
import { menuBorderColor, menuHighlightColor } from '../ui/menuColors';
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

type Submenu = {
	item: MenuItemModel;
	anchor: HTMLElement;
	byHover: boolean;
};

const submenuOpenDelay: number = 300;

const submenuCloseDelay: number = 250;

const menuSx = {
	'& .MuiPaper-root': {
		minWidth: 190,
		marginTop: '4px',
		borderRadius: '10px',
		border: `1px solid ${menuBorderColor}`,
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
		'&:hover, &.Mui-focusVisible, &.Mui-selected, &.Mui-selected:hover': {
			backgroundColor: menuHighlightColor,
		},
	},
	'& .MuiMenuItem-root .MuiListItemIcon-root': {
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
} satisfies SxProps<Theme>;

const submenuSx = {
	...menuSx,
	zIndex: 1400,
	'& .MuiPaper-root': {
		...menuSx['& .MuiPaper-root'],
		minWidth: 110,
		marginTop: 0,
	},
} satisfies SxProps<Theme>;

const ChContextMenu: React.FC<ChContextMenuProps> = ({ state, actions, handlers, onClose }) => {
	const [submenu, setSubmenu] = useState<Submenu | null>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const cancelTimer = (): void => {
		if (timer.current != null) {
			clearTimeout(timer.current);
			timer.current = null;
		}
	};

	const schedule = (action: () => void, delay: number): void => {
		cancelTimer();
		timer.current = setTimeout(action, delay);
	};

	useEffect(() => cancelTimer, []);

	const items: MenuItemModel[] = state ? resolveMenu(actions, state.context, handlers) : [];

	const close = (): void => {
		cancelTimer();
		setSubmenu(null);
		onClose();
	};

	const closeOnContextMenu = (event: MouseEvent): void => {
		event.preventDefault();
		close();
	};

	const children: ReactElement[] = items.flatMap((item, index): ReactElement[] => {
		const Icon = item.icon;

		const entry: ReactElement = (
			<MenuItem
				key={item.id}
				disabled={!item.enabled}
				selected={submenu?.item.id === item.id}
				onMouseEnter={(event) => {
					const anchor: HTMLElement = event.currentTarget;

					if (!item.choices) {
						if (submenu) {
							schedule(() => setSubmenu(null), submenuCloseDelay);
						}
					} else if (submenu?.item.id === item.id) {
						cancelTimer();
					} else {
						schedule(() => setSubmenu({ item, anchor, byHover: true }), submenuOpenDelay);
					}
				}}
				onMouseLeave={() => {
					if (item.choices && submenu?.item.id !== item.id) {
						cancelTimer();
					}
				}}
				onClick={(event) => {
					if (item.choices) {
						cancelTimer();
						setSubmenu({ item, anchor: event.currentTarget, byHover: false });
						return;
					}

					close();
					item.run();
				}}
			>
				<ListItemIcon>
					<Icon fontSize="small" />
				</ListItemIcon>
				<ListItemText>{item.label}</ListItemText>
				{item.choices && <ChevronRightIcon fontSize="small" sx={{ marginLeft: 'auto', color: '#78909c' }} />}
			</MenuItem>
		);

		return index > 0 && items[index - 1].group !== item.group
			? [<Divider key={`${item.id}-divider`} />, entry]
			: [entry];
	});

	return (
		<>
			<Menu
				open={state != null && items.length > 0}
				onClose={close}
				anchorReference="anchorPosition"
				anchorPosition={state ? { top: state.y, left: state.x } : undefined}
				sx={menuSx}
				disableEnforceFocus
				slotProps={{ root: { onContextMenu: closeOnContextMenu } }}
			>
				{children}
			</Menu>

			<Popper
				open={submenu != null}
				anchorEl={submenu?.anchor}
				placement="right-start"
				modifiers={[{ name: 'offset', options: { offset: [-4, 2] } }]}
				sx={submenuSx}
			>
				<Paper onMouseEnter={cancelTimer} onContextMenu={(event) => event.preventDefault()}>
					<MenuList
						autoFocusItem={submenu != null && !submenu.byHover}
						onKeyDown={(event) => {
							if (event.key === 'Escape') {
								close();
							} else if (event.key === 'ArrowLeft') {
								submenu?.anchor.focus();
								setSubmenu(null);
							}
						}}
					>
						{submenu?.item.choices?.map((choice) => (
							<MenuItem
								key={choice.id}
								role={choice.selected == null ? undefined : 'menuitemradio'}
								aria-checked={choice.selected ?? undefined}
								onClick={() => {
									close();
									choice.run();
								}}
							>
								{choice.selected != null && (
									<ListItemIcon sx={{ visibility: choice.selected ? 'visible' : 'hidden' }}>
										<CheckIcon fontSize="small" />
									</ListItemIcon>
								)}
								<ListItemText>{choice.label}</ListItemText>
							</MenuItem>
						))}
					</MenuList>
				</Paper>
			</Popper>
		</>
	);
};

export default ChContextMenu;
