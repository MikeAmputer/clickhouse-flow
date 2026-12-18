import React, { memo } from 'react';
import { Tooltip } from '@mui/material';
import { HighlightedText } from './ChSearch';
import { diffColors } from '../ui/diffColors';

export type ChColumnDiffProps = {
	status: 'added' | 'removed' | 'changed';
	previousType: string | null;
	hint: string | null;
};

export type ChColumnProps = {
	position: number;
	name: string;
	type: string;
	defaultKind: string;
	defaultExpression: string;
	diff?: ChColumnDiffProps;
};

export type ChColumnViewProps = ChColumnProps & {
	highlight?: string | null;
	flat?: boolean;
};

const highlightedStyle: React.CSSProperties = { backgroundColor: '#ffe082' };
const flatStyle: React.CSSProperties = { backgroundColor: '#ebebeb' };

const ChColumn: React.FC<ChColumnViewProps> = ({ highlight, flat, ...column }) => {
	const stripe: string = column.position % 2 === 1 ? 'ch-column-odd' : 'ch-column-even';
	const { diff } = column;
	const tooltip: string =
		diff?.hint ??
		(column.defaultKind || column.defaultExpression ? `${column.defaultKind} ${column.defaultExpression}` : '');
	const background: React.CSSProperties | undefined = highlight ? highlightedStyle : flat ? flatStyle : undefined;
	const textDecoration: string | undefined = diff?.status === 'removed' ? 'line-through' : undefined;
	const typeText: string = diff?.previousType ? `${diff.previousType} → ${column.type}` : column.type;

	return (
		<tr className="ch-column" export-trim="true" style={background} data-diff={diff?.status}>
			<td
				className={`ch-column-name ${stripe}`}
				export-trim="true"
				style={{ ...background, textDecoration, position: diff ? 'relative' : undefined }}
			>
				{diff && (
					<span
						aria-hidden="true"
						data-diff-ribbon={diff.status}
						style={{
							position: 'absolute',
							left: 2,
							top: 8,
							bottom: 8,
							width: 3,
							borderRadius: 2,
							backgroundColor: diffColors[diff.status].strong,
						}}
					/>
				)}
				<HighlightedText text={column.name} query={highlight ?? null} />
			</td>
			<td className={`ch-column-type ${stripe}`} export-trim="true" style={{ ...background, textDecoration }}>
				{tooltip ? (
					<Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{tooltip}</span>}>
						<span style={{ textDecoration: 'underline', cursor: 'help' }}>{typeText}</span>
					</Tooltip>
				) : (
					<span>{typeText}</span>
				)}
			</td>
		</tr>
	);
};

export default memo(ChColumn);
