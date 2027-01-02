import React, { useState } from 'react';
import { IconButton, Tooltip } from '@mui/material';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import { expressionTooltipProps, OriginText } from './ExpressionText';
import TransformMark from './TransformMark';
import { describeOrigin, type ColumnOrigin } from './traceView';

export type TransformExpressionProps = {
	origin: ColumnOrigin | null;
};

const maxExpressionWidth = 300;

const expressionStyle: React.CSSProperties = {
	width: 'max-content',
	maxWidth: maxExpressionWidth,
	marginLeft: 4,
	color: '#444',
	fontFamily: 'var(--font-jb-mono-regular), monospace',
	fontSize: 11,
	whiteSpace: 'normal',
	overflowWrap: 'anywhere',
};

const buttonStyle = {
	alignSelf: 'flex-start',
	width: 20,
	height: 20,
	color: '#000',
	'&:hover': { backgroundColor: 'rgba(0, 0, 0, 0.12)' },
	'&:active': { transform: 'scale(0.9)' },
};

const TransformExpression: React.FC<TransformExpressionProps> = ({ origin }) => {
	const [open, setOpen] = useState(false);

	if (!origin || origin.expressions.length === 0) {
		return <TransformMark origin={origin} />;
	}

	return (
		<div
			data-expression-open={open || undefined}
			style={{ display: 'inline-flex', alignItems: 'baseline', whiteSpace: 'nowrap' }}
		>
			<Tooltip
				title={
					open
						? ''
						: describeOrigin(origin).map((parts, index) => (
								<div key={index}>{parts.map(({ text }) => text).join('')}</div>
							))
				}
				slotProps={expressionTooltipProps}
			>
				<span style={{ cursor: open ? undefined : 'help' }}>
					<TransformMark origin={origin} />
				</span>
			</Tooltip>
			<IconButton
				export-hide="true"
				export-move-last="true"
				aria-label="expand-expression"
				aria-expanded={open}
				size="small"
				onClick={() => setOpen(!open)}
				sx={buttonStyle}
			>
				{open ? <ChevronLeftIcon fontSize="small" /> : <ChevronRightIcon fontSize="small" />}
			</IconButton>
			{open && (
				<div export-mono="true" style={expressionStyle}>
					<OriginText origin={origin} />
				</div>
			)}
		</div>
	);
};

export default TransformExpression;
