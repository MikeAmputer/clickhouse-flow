import type { TableProps } from '@/app/components/TableCard';
import type { TableEntry } from '@/app/schema/SchemaModel';
import { formatRefreshStrategy } from '@/app/schema/refresh';
import type { StylingConfig } from '@/app/config';
import { toColumnProps } from './columnProps';
import { getEngineRepresentation, stripOuterParentheses } from './engine';

export type TablePropsOptions = {
	presentationName: string;
	stylingConfig: StylingConfig;
};

export function toTableProps(entry: TableEntry, options: TablePropsOptions): TableProps {
	const table = entry.table;
	const engine = getEngineRepresentation(entry, options.stylingConfig.engineArgumentsStyle);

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
		computedNames: entry.definition.computedNames,
		parameters: entry.definition.parameters,
		refreshable:
			entry.kind === 'refreshable-materialized-view'
				? {
						description: formatRefreshStrategy(entry.refresh),
						hasSchedule: entry.refresh.schedule !== null,
					}
				: null,
		asSelect: table.asSelect,
		createCommand: table.createCommand,
		materializedViewStyle: options.stylingConfig.materializedViewStyle,
	};
}
