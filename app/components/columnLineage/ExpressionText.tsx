import React from 'react';
import { Tooltip } from '@mui/material';
import { describeOrigin, type ColumnOrigin, type ExpressionPart } from './traceView';

export type ExpressionTextProps = {
	parts: ExpressionPart[];
};

export type OriginTextProps = {
	origin: ColumnOrigin;
};

export const expressionTooltipProps = {
	tooltip: {
		sx: {
			maxWidth: 480,
			maxHeight: '60vh',
			overflowY: 'auto',
			backgroundColor: '#424242',
			fontFamily: 'var(--font-jb-mono-regular), monospace',
			overflowWrap: 'anywhere',
		},
	},
};

const ExpressionText: React.FC<ExpressionTextProps> = ({ parts }) => (
	<>
		{parts.map(({ text, explanations }, index) =>
			explanations.length === 0 ? (
				<React.Fragment key={index}>{text}</React.Fragment>
			) : (
				<Tooltip
					key={index}
					slotProps={expressionTooltipProps}
					title={explanations.map((explanation) => (
						<div key={`${explanation.name} ${explanation.text}`}>{`${explanation.name} = ${explanation.text}`}</div>
					))}
				>
					<span style={{ textDecoration: 'underline', cursor: 'help' }}>{text}</span>
				</Tooltip>
			),
		)}
	</>
);

export const OriginText: React.FC<OriginTextProps> = ({ origin }) =>
	describeOrigin(origin).map((parts, index) => (
		<div key={index}>
			<ExpressionText parts={parts} />
		</div>
	));

export default ExpressionText;
