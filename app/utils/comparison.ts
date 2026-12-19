import type { ComparisonSideInfo } from '@/app/actions';
import { withoutDatabaseNames } from '@/app/schema/ChDdl';
import {
	compareSchemas,
	type ColumnDiff,
	type SchemaDiff,
	type EdgeDiff,
	type ObjectChange,
	type ObjectDiff,
	type SchemaDiffResult,
	type SchemaSide,
} from '@/app/schema/ChDiff';
import type { TableEntry } from '@/app/schema/ChModel';
import type { ChTableProps, ChTableDefinitions, ChTableDiffProps } from '@/app/components/ChTable';
import type { ChColumnProps } from '@/app/components/ChColumn';
import type { ChTableNodeProps } from '@/app/components/ChTableNode';
import type { EngineArgumentsStyle, MaterializedViewsConfig } from '@/app/config';
import { toColumnProps, toRetypedColumnProps, withStatus } from './columnProps';
import { getEngineRepresentation, stripOuterParentheses } from './engine';
import { toTableProps } from './tableProps';

type Transition = [source: string, target: string];

export type EdgeStatus = EdgeDiff['status'];

export type ComparisonStatus = Exclude<ObjectDiff['status'], 'same'>;

export type ComparisonSummary = Record<ComparisonStatus, number>;

export type ComparisonFlow = {
	tableNodes: ChTableNodeProps[];
	transitions: Transition[];
	joinTransitions: Transition[];
	distributedTransitions: Transition[];
	edgeStatuses: Map<string, EdgeStatus>;
	summary: ComparisonSummary;
};

export type ComparisonFlowResult = { ok: true; flow: ComparisonFlow } | { ok: false; error: string };

const changeLabels: Record<ObjectChange, string> = {
	columns: 'columns',
	columnOrder: 'column order',
	engine: 'engine',
	sortingKey: 'sorting key',
	primaryKey: 'primary key',
	partitionKey: 'partition key',
	samplingKey: 'sampling key',
	ttl: 'TTL',
	query: 'query',
	definition: 'definition',
	comments: 'comments',
};

const keyRowNames = {
	sortingKey: 'ORDER BY',
	partitionKey: 'PARTITION BY',
	primaryKey: 'PRIMARY KEY',
	samplingKey: 'SAMPLE BY',
} as const;

export function buildComparisonFlow(
	base: ComparisonSideInfo,
	target: ComparisonSideInfo,
	materializedViewsConfig: MaterializedViewsConfig,
): ComparisonFlowResult {
	const result: SchemaDiffResult = compareSchemas(toSchemaSide(base), toSchemaSide(target), {
		respectJoins: base.info.respectJoins,
		linkDistributed: base.info.distributedEdgeStyle !== 'NONE',
		ignoreReplication: false,
	});

	if (!result.ok) {
		return result;
	}

	const { objects, edges, normalization } = result.diff;
	const toTransitions = (selected: EdgeDiff[]): Transition[] => selected.map((edge) => [edge.from, edge.to]);
	const kindOf = (edge: EdgeDiff): EdgeDiff['base'] => edge.target ?? edge.base;

	return {
		ok: true,
		flow: {
			tableNodes: objects.map((object) => ({
				table: toComparedTableProps(object, normalization, base.info.engineArgumentsStyle, materializedViewsConfig),
			})),
			transitions: toTransitions(edges),
			joinTransitions: toTransitions(edges.filter((edge) => kindOf(edge) === 'join')),
			distributedTransitions: toTransitions(edges.filter((edge) => kindOf(edge) === 'distributed')),
			edgeStatuses: new Map(edges.map((edge) => [JSON.stringify([edge.from, edge.to]), edge.status])),
			summary: summarize(objects),
		},
	};
}

function toSchemaSide(side: ComparisonSideInfo): SchemaSide {
	return { databases: side.databases, tables: side.info.tables, columns: side.info.columns };
}

function summarize(objects: ObjectDiff[]): ComparisonSummary {
	const summary: ComparisonSummary = { added: 0, removed: 0, changed: 0, environment: 0 };

	objects.forEach((object) => {
		if (object.status !== 'same') {
			summary[object.status]++;
		}
	});

	return summary;
}

function toComparedTableProps(
	object: ObjectDiff,
	normalization: SchemaDiff['normalization'],
	engineArgumentsStyle: EngineArgumentsStyle,
	materializedViewsConfig: MaterializedViewsConfig,
): ChTableProps {
	const entry: TableEntry = object.target ?? object.base;
	const props: ChTableProps = toTableProps(entry, {
		presentationName: object.key,
		engineArgumentsStyle,
		materializedViewsConfig,
	});
	const comparesColumns: boolean = object.status === 'changed' || object.status === 'environment';

	return {
		...props,
		fullName: object.key,
		hasStats: false,
		columns: comparesColumns ? object.columns.map(toComparedColumn) : props.columns,
		diff: toTableDiff(object, normalization),
	};
}

function toDefinitions(object: ObjectDiff, normalization: SchemaDiff['normalization']): ChTableDefinitions {
	return {
		base: object.base && withoutDatabaseNames(object.base.table.createCommand, normalization.base),
		target: object.target && withoutDatabaseNames(object.target.table.createCommand, normalization.target),
	};
}

function toTableDiff(object: ObjectDiff, normalization: SchemaDiff['normalization']): ChTableDiffProps {
	switch (object.status) {
		case 'changed':
		case 'environment': {
			const changes: string = object.changes.map((change) => changeLabels[change]).join(', ');

			return {
				status: object.status,
				label: `${object.status === 'changed' ? 'changed' : 'environment only'}: ${changes}`,
				changedRows: findChangedRows(object.base, object.target, object.changes),
				definitions: toDefinitions(object, normalization),
			};
		}
		case 'same':
			return { status: 'same', label: null, changedRows: {}, definitions: null };
		default:
			return {
				status: object.status,
				label: object.status,
				changedRows: {},
				definitions: toDefinitions(object, normalization),
			};
	}
}

function describeChange(previous: string, value: string): string {
	return `${previous || '—'} → ${value || '—'}`;
}

function findChangedRows(base: TableEntry, target: TableEntry, changes: ObjectChange[]): Record<string, string> {
	const result: Record<string, string> = {};

	(['sortingKey', 'partitionKey', 'primaryKey', 'samplingKey'] as const).forEach((key) => {
		if (changes.includes(key)) {
			result[keyRowNames[key]] = describeChange(
				stripOuterParentheses(base.table[key]),
				stripOuterParentheses(target.table[key]),
			);
		}
	});

	if (changes.includes('engine')) {
		const describe = (entry: TableEntry): string =>
			getEngineRepresentation(entry.table.engine, entry.table.engineFull, 'FULL').label;

		if (describe(base) !== describe(target)) {
			result.ENGINE = describeChange(describe(base), describe(target));
		}
	}

	return result;
}

function toComparedColumn(diff: ColumnDiff, index: number): ChColumnProps {
	const column = diff.target ?? diff.base;
	const props: ChColumnProps = toColumnProps(column, index + 1);

	switch (diff.status) {
		case 'same':
			return props;
		case 'changed': {
			const changed: ChColumnProps = diff.changes.includes('type')
				? toRetypedColumnProps(diff.base.type, column, index + 1)
				: props;

			return {
				...changed,
				diff: {
					status: 'changed',
					previousType: changed.diff?.previousType ?? null,
					hint: diff.changes.includes('default')
						? `${describeDefault(diff.base)} → ${describeDefault(diff.target)}`
						: (changed.diff?.hint ?? null),
				},
			};
		}
		default:
			return withStatus(props, diff.status);
	}
}

function describeDefault(column: { defaultKind: string; defaultExpression: string }): string {
	return `${column.defaultKind} ${column.defaultExpression}`.trim() || 'none';
}
