import { Select, MenuItem, type SelectChangeEvent } from '@mui/material';
import React, { useRef, useState } from 'react';
import { menuBorderColor, menuHighlightColor, menuSelectedColor, menuSelectedHoverColor } from '../ui/menuColors';

const MIN_WIDTH = 150;

export type DatabaseSelectorProps = {
	databases: string[];
	selected: string;
	placeholder?: string;
	callback: (dbConfigName: string) => void;
};

const DatabaseSelector: React.FC<DatabaseSelectorProps> = (props) => {
	const placeholder: string = props.placeholder ?? 'Database';
	const trigger = useRef<HTMLElement | null>(null);
	const selectRef = useRef<HTMLDivElement | null>(null);
	const [menuMinWidth, setMenuMinWidth] = useState<number>(MIN_WIDTH);

	const handleSelectChange = (event: SelectChangeEvent<string>): void => {
		props.callback(event.target.value);
	};

	const handleOpen = (): void => {
		setMenuMinWidth(Math.max(MIN_WIDTH, selectRef.current?.getBoundingClientRect().width ?? 0));
		trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		trigger.current?.blur();
	};

	const handleClose = (): void => {
		if (document.activeElement instanceof HTMLElement) {
			document.activeElement.blur();
		}
	};

	const handleMenuExited = (): void => {
		trigger.current?.focus();
		trigger.current = null;
	};

	return (
		<Select
			ref={selectRef}
			// id='database-selector'
			name="database-selector"
			value={props.selected}
			onChange={handleSelectChange}
			onOpen={handleOpen}
			onClose={handleClose}
			MenuProps={{
				disableRestoreFocus: true,
				sx: { '&[aria-hidden="true"] .MuiMenu-paper': { pointerEvents: 'none' } },
				slotProps: {
					transition: { onExited: handleMenuExited },
					paper: {
						style: { minWidth: menuMinWidth },
						sx: {
							whiteSpace: 'nowrap',
							marginTop: '4px',
							borderRadius: '4px',
							border: `1px solid ${menuBorderColor}`,
							boxShadow: '0 4px 16px rgba(0, 0, 0, 0.12)',
							'& .MuiList-root': { padding: '3px' },
							'& .MuiMenuItem-root': {
								minHeight: 26,
								padding: '3px 8px',
								fontSize: 14,
								borderRadius: '3px',
								'&:hover, &.Mui-focusVisible': { backgroundColor: menuHighlightColor },
								'&.Mui-selected': { backgroundColor: menuSelectedColor, fontWeight: 500 },
								'&.Mui-selected:hover, &.Mui-selected.Mui-focusVisible': { backgroundColor: menuSelectedHoverColor },
							},
						},
					},
				},
			}}
			displayEmpty
			SelectDisplayProps={{ 'aria-label': placeholder }}
			style={{
				backgroundColor: '#fff',
				height: 30,
				minWidth: MIN_WIDTH,
			}}
			renderValue={(selected) => {
				if (!selected) {
					return <span style={{ color: 'gray', fontStyle: 'italic' }}>{placeholder}</span>;
				}
				return selected;
			}}
			sx={{
				'& .MuiSelect-select.MuiSelect-select': {
					paddingTop: 0,
					paddingBottom: 0,
					paddingLeft: '10px',
					display: 'flex',
					alignItems: 'center',
					height: '100%',
					boxSizing: 'border-box',
					fontSize: 14,
				},
				'& .MuiSelect-icon': {
					right: 4,
				},
				'& .MuiOutlinedInput-notchedOutline': {
					borderColor: '#000',
					borderWidth: 0,
				},
				'&:hover .MuiOutlinedInput-notchedOutline': {
					borderColor: '#000',
					borderWidth: 0,
				},
				'&.Mui-focused .MuiOutlinedInput-notchedOutline': {
					borderColor: '#000',
					borderWidth: 0,
				},
			}}
		>
			{props.databases.map((db) => (
				<MenuItem key={`dropdown-menu-item-${db}`} value={db}>
					{db}
				</MenuItem>
			))}
		</Select>
	);
};

export default DatabaseSelector;
