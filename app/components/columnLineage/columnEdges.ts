import { MarkerType, type Edge } from '@xyflow/react';
import type { CSSProperties } from 'react';
import type { DistributedEdgeStyle, InfluenceEdgeStyle } from '@/app/config';
import { lineStrokes } from '@/app/components/edges/lineStrokes';
import { handleId } from '@/app/components/TableNode';
import type { ColumnLineEdge } from './ColumnLine';
import { lineColors } from './colors';
import type { TraceLine } from './traceView';

const defaultStroke: CSSProperties = { strokeDasharray: '2 4' };

export type ColumnLineStyles = {
	influence: InfluenceEdgeStyle;
	distributed: DistributedEdgeStyle;
};

export function toColumnEdges(lines: readonly TraceLine[], { influence, distributed }: ColumnLineStyles): Edge[] {
	const composeStroke = ({ kind, isDefault, isLink, onlyChooses }: TraceLine): CSSProperties => {
		if (isDefault) {
			return defaultStroke;
		}

		if (onlyChooses) {
			return lineStrokes.DASHED;
		}

		return isLink ? lineStrokes[distributed] : kind === 'influence' ? lineStrokes[influence] : {};
	};

	return lines.map((line): ColumnLineEdge => {
		const { id, source, target, kind, isLink }: TraceLine = line;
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
				...composeStroke(line),
			},
			markerEnd: isLink ? undefined : { type: MarkerType.ArrowClosed, width: 14, height: 14, color },
		};
	});
}
