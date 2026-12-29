import React from 'react';
import { ButtonBase, IconButton } from '@mui/material';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import KeyboardArrowUpIcon from '@mui/icons-material/KeyboardArrowUp';
import CloseIcon from '@mui/icons-material/Close';
import { diffColors } from '../ui/diffColors';
import type { ComparisonStatus, ComparisonSummary as Summary } from '../canvas/comparison';

type SummaryItem = {
	status: ComparisonStatus;
	text: string;
};

export type ComparisonSummaryProps = {
	summary: Summary;
	focusedStatus: ComparisonStatus | null;
	matchCount: number;
	activeIndex: number;
	onSelect: (status: ComparisonStatus) => void;
	onNext: () => void;
	onPrevious: () => void;
	onClose: () => void;
};

const ComparisonSummary: React.FC<ComparisonSummaryProps> = (props) => {
	const { summary } = props;
	const items: SummaryItem[] = [
		{ status: 'added', text: `${summary.added} added` },
		{ status: 'removed', text: `${summary.removed} removed` },
		{ status: 'changed', text: `${summary.changed} changed` },
	];

	if (summary.environment > 0) {
		items.push({ status: 'environment', text: `${summary.environment} environment only` });
	}

	const hasDifferences: boolean = summary.added + summary.removed + summary.changed + summary.environment > 0;

	return (
		<div
			aria-label="comparison-summary"
			style={{
				display: 'flex',
				alignItems: 'center',
				gap: 2,
				height: 30,
				padding: '0 4px',
				borderRadius: 4,
				backgroundColor: '#fff',
				fontSize: 13,
				whiteSpace: 'nowrap',
			}}
		>
			{hasDifferences ? (
				items.map(({ status, text }) => {
					const color: string = diffColors[status].strong;
					const isFocused: boolean = props.focusedStatus === status;

					return (
						<ButtonBase
							key={status}
							disabled={summary[status] === 0}
							aria-pressed={isFocused}
							onClick={() => props.onSelect(status)}
							sx={{
								height: 24,
								padding: '0 6px',
								borderRadius: '4px',
								font: 'inherit',
								fontWeight: 500,
								color,
								backgroundColor: isFocused ? `${color}1f` : 'transparent',
								'&:hover': { backgroundColor: `${color}14` },
							}}
						>
							{text}
						</ButtonBase>
					);
				})
			) : (
				<span style={{ color: '#000', padding: '0 6px' }}>No differences</span>
			)}

			{props.focusedStatus && (
				<>
					<span aria-label="focus-count" style={{ minWidth: 48, textAlign: 'right', color: '#555', fontSize: 12 }}>
						{props.matchCount > 0 ? `${props.activeIndex + 1} / ${props.matchCount}` : '0 / 0'}
					</span>

					<IconButton size="small" aria-label="previous-table" onClick={props.onPrevious}>
						<KeyboardArrowUpIcon fontSize="small" />
					</IconButton>

					<IconButton size="small" aria-label="next-table" onClick={props.onNext}>
						<KeyboardArrowDownIcon fontSize="small" />
					</IconButton>

					<IconButton size="small" aria-label="close-focus" onClick={props.onClose}>
						<CloseIcon fontSize="small" />
					</IconButton>
				</>
			)}
		</div>
	);
};

export default ComparisonSummary;
