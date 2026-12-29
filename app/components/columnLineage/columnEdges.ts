import { MarkerType, type Edge } from '@xyflow/react';
import type { CSSProperties } from 'react';
import type { InfluenceEdgeStyle } from '@/app/config';
import { handleId } from '@/app/components/TableNode';
import type { ColumnLineEdge } from './ColumnLine';
import { lineColors } from './colors';
import type { TraceLine } from './traceView';

const defaultStroke: CSSProperties = { strokeDasharray: '2 4' };

const influenceStrokes: Record<InfluenceEdgeStyle, CSSProperties> = {
	NONE: {},
	COMMON: {},
	DASHED: { strokeDasharray: '6 4' },
	DOTTED: { strokeDasharray: '1 6', strokeLinecap: 'round' },
};

export function toColumnEdges(lines: readonly TraceLine[], influenceStyle: InfluenceEdgeStyle): Edge[] {
	return lines.map(({ id, source, target, kind, isDefault }): ColumnLineEdge => {
		const color: string = lineColors[kind];

		return {
			id,
			type: 'ch-column',
			source: source.table,
			sourceHandle: handleId(source.table, 'source'),
			target: target.table,
			targetHandle: handleId(target.table, 'target'),
			data: { sourceColumn: source.column, targetColumn: target.column },
			selectable: false,
			focusable: false,
			interactionWidth: 0,
			zIndex: 1,
			style: {
				stroke: color,
				strokeWidth: 2,
				...(isDefault ? defaultStroke : kind === 'influence' ? influenceStrokes[influenceStyle] : {}),
			},
			markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color },
		};
	});
}
