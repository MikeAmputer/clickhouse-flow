import ChTable, { ChTableProps } from './ChTable';
import { Handle, Position } from '@xyflow/react';
import type { Node, NodeProps } from '@xyflow/react';
import type { CSSProperties } from 'react';
import type { HandleSide, HandleSlots } from '../utils/tableLayout';

export type ChTableNodeProps = {
	table: ChTableProps;
	handleSlots?: HandleSlots | null;
};

export type ChTableNode = Node<ChTableNodeProps>;

export const statsHandleId = (tableId: string): string => `${tableId}-stats`;

type HandleType = 'source' | 'target';

const handleSides: HandleSide[] = ['left', 'right', 'top', 'bottom'];

const handlePositions: Record<HandleSide, Position> = {
	left: Position.Left,
	right: Position.Right,
	top: Position.Top,
	bottom: Position.Bottom,
};

export const handleId = (tableId: string, side: HandleSide, type: HandleType, slot: number): string =>
	`${tableId}-${side}-${type}-${slot}`;

export default function ChTableNode({ data }: NodeProps<ChTableNode>) {
	const tableId: string = data.table.fullName;

	return (
		<>
			{handleSides.flatMap((side) =>
				Array.from({ length: data.handleSlots?.[side] ?? 0 }).flatMap((_, slot) =>
					(['source', 'target'] as const).map((type) => (
						<Handle
							key={handleId(tableId, side, type, slot)}
							id={handleId(tableId, side, type, slot)}
							type={type}
							position={handlePositions[side]}
							style={calculateHandleStyle(side, type, slot, data.handleSlots?.[side] ?? 0)}
							isConnectable={false}
						/>
					)),
				),
			)}

			<Handle
				id={statsHandleId(tableId)}
				type="source"
				position={Position.Right}
				style={{ transform: 'scale(0)' }}
				isConnectable={false}
			/>

			<ChTable {...data.table} />
		</>
	);
}

const handleOffsets: Record<HandleSide, Record<HandleType, number>> = {
	left: { source: -3, target: -4 },
	top: { source: -3, target: -4 },
	right: { source: 3, target: 2 },
	bottom: { source: 3, target: 2 },
};

const calculateHandleStyle = (side: HandleSide, type: HandleType, slot: number, total: number): CSSProperties => {
	const along: string = `${(slot + 1) * (100 / (total + 1))}%`;
	const offset: number = handleOffsets[side][type];

	switch (side) {
		case 'left':
			return { top: along, left: offset, transform: 'scale(0)' };
		case 'right':
			return { top: along, right: offset, transform: 'scale(0)' };
		case 'top':
			return { left: along, top: offset, transform: 'scale(0)' };
		case 'bottom':
			return { left: along, bottom: offset, transform: 'scale(0)' };
	}
};
