import React, { useRef } from 'react';
import { IconButton, InputBase } from '@mui/material';
import CancelIcon from '@mui/icons-material/Cancel';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import KeyboardArrowUpIcon from '@mui/icons-material/KeyboardArrowUp';
import SearchIcon from '@mui/icons-material/Search';
import { normalizeQuery } from '@/app/canvas/search';
import type { PanelSearch } from './usePanelSearch';

export type PanelSearchFieldProps = {
	search: PanelSearch;
	onClose: () => void;
};

const PanelSearchField: React.FC<PanelSearchFieldProps> = ({ search, onClose }) => {
	const inputRef = useRef<HTMLInputElement>(null);
	const { query, matchCount, activeIndex, changeQuery, step } = search;
	const hasMatches: boolean = matchCount > 0;

	const clear = (): void => {
		changeQuery('');
		inputRef.current?.focus();
	};

	const onKeyDown = (event: React.KeyboardEvent): void => {
		if (event.key === 'Enter') {
			event.preventDefault();
			step(event.shiftKey ? -1 : 1);
		} else if (event.key === 'Escape' && query !== '') {
			changeQuery('');
		} else if (event.key === 'Escape') {
			onClose();
		}
	};

	return (
		<div
			export-remove="true"
			style={{
				display: 'flex',
				flexShrink: 0,
				alignItems: 'center',
				height: 32,
				padding: '0 4px 0 12px',
				borderBottom: '1px solid #ddd',
			}}
		>
			<SearchIcon style={{ fontSize: 16, color: '#777' }} />
			<InputBase
				className="nokey"
				inputRef={inputRef}
				value={query}
				onChange={(event) => changeQuery(event.target.value)}
				onKeyDown={onKeyDown}
				placeholder="Find table, column or alias"
				inputProps={{ 'aria-label': 'column-lineage-search' }}
				style={{ flexGrow: 1, marginLeft: 6, fontSize: 13 }}
			/>
			{normalizeQuery(query) !== '' && (
				<>
					<span
						aria-label="column-lineage-search-count"
						style={{ marginLeft: 6, whiteSpace: 'nowrap', color: hasMatches ? '#555' : '#c62828', fontSize: 12 }}
					>
						{hasMatches ? `${activeIndex + 1} / ${matchCount}` : 'No matches'}
					</span>
					<IconButton size="small" aria-label="previous-lineage-match" disabled={!hasMatches} onClick={() => step(-1)}>
						<KeyboardArrowUpIcon fontSize="small" />
					</IconButton>
					<IconButton size="small" aria-label="next-lineage-match" disabled={!hasMatches} onClick={() => step(1)}>
						<KeyboardArrowDownIcon fontSize="small" />
					</IconButton>
				</>
			)}
			{query !== '' && (
				<IconButton size="small" aria-label="clear-lineage-search" onClick={clear}>
					<CancelIcon style={{ fontSize: 16 }} />
				</IconButton>
			)}
		</div>
	);
};

export default PanelSearchField;
