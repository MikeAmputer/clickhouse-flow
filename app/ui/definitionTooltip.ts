import type { CSSProperties } from 'react';

export const definitionStyle: CSSProperties = {
	fontFamily: 'monospace',
	whiteSpace: 'pre-wrap',
	overflowWrap: 'anywhere',
};

export const definitionTooltipProps = {
	tooltip: { sx: { backgroundColor: '#424242', maxWidth: 480, maxHeight: '60vh', overflowY: 'auto' } },
};
