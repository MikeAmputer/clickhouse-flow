import { Select, MenuItem, type SelectChangeEvent } from '@mui/material';
import React, { useRef } from 'react';

export type DatabaseSelectorProps = {
	databases: string[];
	selected: string;
	callback: (dbConfigName: string) => void;
};

const DatabaseSelector: React.FC<DatabaseSelectorProps> = (props) => {
	const trigger = useRef<HTMLElement | null>(null);

	const handleSelectChange = (event: SelectChangeEvent<string>): void => {
		props.callback(event.target.value);
	};

	const handleOpen = (): void => {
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
			// id='database-selector'
			name="database-selector"
			value={props.selected}
			onChange={handleSelectChange}
			onOpen={handleOpen}
			onClose={handleClose}
			MenuProps={{ slotProps: { transition: { onExited: handleMenuExited } } }}
			displayEmpty
			style={{
				position: 'absolute',
				top: 10,
				left: 10,
				zIndex: 10,
				backgroundColor: '#fff',
				height: 30,
				minWidth: 120,
			}}
			renderValue={(selected) => {
				if (!selected) {
					return <span style={{ color: 'gray', fontStyle: 'italic' }}>Database</span>;
				}
				return selected;
			}}
			sx={{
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
			<MenuItem value="" style={{ display: 'none' }}>
				Database
			</MenuItem>

			{props.databases.map((db) => (
				<MenuItem key={`dropdown-menu-item-${db}`} value={db}>
					{db}
				</MenuItem>
			))}
		</Select>
	);
};

export default DatabaseSelector;
