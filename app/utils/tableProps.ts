import type { ChTableProps } from '@/app/components/ChTable';
import type { TableEntry } from '@/app/classes/ChModel';
import { formatRefreshStrategy } from '@/app/classes/ChRefresh';
import type { EngineArgumentsStyle, MaterializedViewsConfig } from '@/app/config';
import { getEngineRepresentation, stripOuterParentheses } from './engine';

export type TablePropsOptions = {
	presentationName: string;
	engineArgumentsStyle: EngineArgumentsStyle;
	materializedViewsConfig: MaterializedViewsConfig;
};

export function toTableProps(entry: TableEntry, options: TablePropsOptions): ChTableProps {
	const table = entry.table;
	const engine = getEngineRepresentation(table.engine, table.engineFull, options.engineArgumentsStyle);

	return {
		fullName: entry.fullName,
		presentationName: options.presentationName,
		engine: engine.label,
		engineArguments: engine.hiddenArguments,
		engineRowArguments: engine.rowArguments,
		hasOwnData: table.hasOwnData,
		hasStats: Boolean(table.hasStats) || entry.kind === 'refreshable-materialized-view',
		columns: entry.columns.map((column) => ({
			position: column.position,
			name: column.name,
			type: column.type,
			defaultKind: column.defaultKind,
			defaultExpression: column.defaultExpression,
		})),
		primaryKey: stripOuterParentheses(table.primaryKey),
		sortingKey: stripOuterParentheses(table.sortingKey),
		partitionKey: stripOuterParentheses(table.partitionKey),
		samplingKey: stripOuterParentheses(table.samplingKey),
		refreshable:
			entry.kind === 'refreshable-materialized-view'
				? {
						description: formatRefreshStrategy(entry.refresh),
						hasSchedule: entry.refresh.schedule !== null,
					}
				: null,
		asSelect: table.asSelect,
		createCommand: table.createCommand,
		materializedViewsConfig: options.materializedViewsConfig,
	};
}
