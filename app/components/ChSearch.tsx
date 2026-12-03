import React, { createContext } from 'react';
import { IconButton, InputBase, Paper, Typography } from '@mui/material';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import KeyboardArrowUpIcon from '@mui/icons-material/KeyboardArrowUp';
import CloseIcon from '@mui/icons-material/Close';
import { normalizeQuery, type SearchMatches } from '../utils/search';

export type SearchContextValue = {
	query: string;
	matches: SearchMatches | null;
	activeTable: string | null;
};

export const SearchContext = createContext<SearchContextValue>({ query: '', matches: null, activeTable: null });

const markStyle: React.CSSProperties = { backgroundColor: '#ffd54f', color: '#000', padding: 0 };

export type HighlightedTextProps = {
	text: string;
	query: string | null;
};

export const HighlightedText: React.FC<HighlightedTextProps> = ({ text, query }) => {
	if (!query) {
		return <>{text}</>;
	}

	const lowerText: string = text.toLowerCase();
	const needle: string = query.toLowerCase();
	const parts: React.ReactNode[] = [];

	let cursor: number = 0;
	let index: number = lowerText.indexOf(needle);

	while (index !== -1) {
		if (index > cursor) {
			parts.push(text.slice(cursor, index));
		}

		parts.push(
			<mark key={index} style={markStyle}>
				{text.slice(index, index + needle.length)}
			</mark>,
		);

		cursor = index + needle.length;
		index = lowerText.indexOf(needle, cursor);
	}

	if (cursor < text.length) {
		parts.push(text.slice(cursor));
	}

	return <>{parts}</>;
};

export type ChSearchProps = {
	query: string;
	onQueryChange: (query: string) => void;
	matchCount: number;
	activeIndex: number;
	onNext: () => void;
	onPrevious: () => void;
	onClose: () => void;
	inputRef: React.RefObject<HTMLInputElement | null>;
};

const ChSearch: React.FC<ChSearchProps> = (props) => {
	const hasQuery: boolean = normalizeQuery(props.query) !== '';
	const hasMatches: boolean = props.matchCount > 0;

	const onKeyDown = (event: React.KeyboardEvent): void => {
		if (event.key === 'Enter') {
			event.preventDefault();

			if (event.shiftKey) {
				props.onPrevious();
			} else {
				props.onNext();
			}
		} else if (event.key === 'Escape') {
			event.preventDefault();
			props.onClose();
		}
	};

	return (
		<Paper
			elevation={5}
			aria-label="ch-search"
			style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '2px 4px 2px 12px', color: '#000' }}
		>
			<InputBase
				autoFocus
				inputRef={props.inputRef}
				value={props.query}
				onChange={(event) => props.onQueryChange(event.target.value)}
				onKeyDown={onKeyDown}
				placeholder="Find table or column"
				inputProps={{ 'aria-label': 'search-input' }}
				style={{ width: 200, fontSize: 14 }}
			/>

			{hasQuery && (
				<Typography
					variant="caption"
					aria-label="search-count"
					style={{ minWidth: 60, textAlign: 'right', color: hasMatches ? '#555' : '#c62828' }}
				>
					{hasMatches ? `${props.activeIndex + 1} / ${props.matchCount}` : 'No matches'}
				</Typography>
			)}

			<IconButton size="small" aria-label="previous-match" disabled={!hasMatches} onClick={props.onPrevious}>
				<KeyboardArrowUpIcon fontSize="small" />
			</IconButton>

			<IconButton size="small" aria-label="next-match" disabled={!hasMatches} onClick={props.onNext}>
				<KeyboardArrowDownIcon fontSize="small" />
			</IconButton>

			<IconButton size="small" aria-label="close-search" onClick={props.onClose}>
				<CloseIcon fontSize="small" />
			</IconButton>
		</Paper>
	);
};

export default ChSearch;
