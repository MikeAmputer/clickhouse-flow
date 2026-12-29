import React from 'react';
import { Table, TableCell, TableRow } from '@mui/material';
import { rowColors } from './colors';
import TransformExpression from './TransformExpression';
import type { ColumnMark } from './traceView';

export type TracedColumnsProps = {
	columns: ReadonlyMap<string, ColumnMark>;
	underlayColor: string;
};

const TracedColumns: React.FC<TracedColumnsProps> = ({ columns, underlayColor }) => (
	<TableRow>
		<TableCell style={{ padding: 0, borderWidth: 0 }} colSpan={2}>
			<Table
				size="small"
				aria-label="traced-columns"
				style={{ borderCollapse: 'separate', borderSpacing: 0, background: underlayColor }}
			>
				{[...columns].map(([name, { role, origin }]) => (
					<tbody key={name} data-column={name}>
						<tr className="ch-column" export-trim="true" style={{ backgroundColor: rowColors[role] }}>
							<td className="ch-column-name" export-trim="true" style={{ backgroundColor: rowColors[role] }}>
								{name}
								<TransformExpression origin={origin} />
							</td>
						</tr>
					</tbody>
				))}
			</Table>
		</TableCell>
	</TableRow>
);

export default TracedColumns;
