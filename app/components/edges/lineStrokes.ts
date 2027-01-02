import type { CSSProperties } from 'react';
import type { DistributedEdgeStyle, InfluenceEdgeStyle } from '@/app/config';

export const lineStrokes: Record<DistributedEdgeStyle | InfluenceEdgeStyle, CSSProperties> = {
	NONE: {},
	COMMON: {},
	DASHED: { strokeDasharray: '6 4' },
	DOTTED: { strokeDasharray: '1 6', strokeLinecap: 'round', strokeWidth: 2 },
};
