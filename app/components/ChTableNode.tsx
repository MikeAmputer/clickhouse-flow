import ChTable, { ChTableProps } from './ChTable';
import { Handle, Position } from '@xyflow/react';
import type { Node, NodeProps } from '@xyflow/react';
import type { EdgeRole } from '../utils/edgeEnds';

export type ChTableNodeProps = {
	table: ChTableProps;
};

export type ChTableNode = Node<ChTableNodeProps>;

export const statsHandleId = (tableId: string): string => `${tableId}-stats`;

export const handleId = (tableId: string, role: EdgeRole): string => `${tableId}-${role}`;

export default function ChTableNode({ data }: NodeProps<ChTableNode>) {
	const tableId: string = data.table.fullName;

	return (
		<>
			<Handle
				id={handleId(tableId, 'source')}
				type="source"
				position={Position.Right}
				style={{ transform: 'scale(0)' }}
				isConnectable={false}
			/>

			<Handle
				id={handleId(tableId, 'target')}
				type="target"
				position={Position.Left}
				style={{ transform: 'scale(0)' }}
				isConnectable={false}
			/>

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
