import type { ChTableProps } from '@/app/components/ChTable';
import type { TableEntry } from '@/app/schema/ChModel';
import { formatRefreshStrategy } from '@/app/schema/ChRefresh';
import type { EngineArgumentsStyle, MaterializedViewsConfig } from '@/app/config';
import { toColumnProps } from './columnProps';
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
		columns: entry.columns.map((column) => toColumnProps(column, column.position)),
		primaryKey: stripOuterParentheses(table.primaryKey),
		sortingKey: stripOuterParentheses(table.sortingKey),
		partitionKey: stripOuterParentheses(table.partitionKey),
		samplingKey: stripOuterParentheses(table.samplingKey),
		projections: table.projections ?? [],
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
