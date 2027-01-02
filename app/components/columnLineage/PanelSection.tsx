import React from 'react';
import { Tooltip } from '@mui/material';
import { sectionColors, type SectionKind } from './colors';
import { InfoIcon, WarningIcon } from './SectionIcons';

export type PanelSectionProps = {
	kind: SectionKind;
	title: string;
	hint: string;
	count: number;
	children: React.ReactNode;
};

const PanelSection: React.FC<PanelSectionProps> = ({ kind, title, hint, count, children }) => {
	const { heading, bar } = sectionColors[kind];

	return (
		<section aria-label={title}>
			<div
				style={{
					position: 'sticky',
					top: 0,
					zIndex: 1,
					display: 'flex',
					alignItems: 'center',
					gap: 6,
					padding: '5px 12px',
					backgroundColor: heading,
					fontSize: 13,
					fontWeight: 600,
				}}
			>
				{kind === 'gap' && <WarningIcon style={{ fontSize: 16, color: bar }} />}
				{title}
				<Tooltip title={hint}>
					<InfoIcon export-remove="true" style={{ fontSize: 16, color: 'rgba(0, 0, 0, 0.45)', cursor: 'help' }} />
				</Tooltip>
				{count > 0 && (
					<span style={{ marginLeft: 'auto', color: 'rgba(0, 0, 0, 0.6)', fontSize: 12, fontWeight: 500 }}>
						{count}
					</span>
				)}
			</div>
			<div style={{ margin: '6px 0 8px 12px', borderLeft: `3px solid ${bar}` }}>{children}</div>
		</section>
	);
};

export default PanelSection;
