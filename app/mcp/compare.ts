import type { ChColumn } from '@/app/db/columns';
import { formatSql } from '@/app/schema/format';
import type { ColumnDiff, EdgeDiff, ObjectChange, ObjectDiff, SchemaDiff } from '@/app/schema/diff';
import type { EdgeType } from '@/app/schema/SchemaModel';

type DifferingStatus = 'added' | 'removed' | 'changed' | 'environment_only';

type ObjectStatus = DifferingStatus | 'same';

type EdgeChange = {
	source: string;
	target: string;
	status: Exclude<EdgeDiff['status'], 'same'>;
	fromType: EdgeType | null;
	toType: EdgeType | null;
};

type ColumnSide = {
	type: string;
	default?: string;
};

type ChangedColumn = {
	name: string;
	from: ColumnSide | null;
	to: ColumnSide | null;
};

type ColumnChanges = {
	added?: string[];
	removed?: string[];
	changed?: ChangedColumn[];
};

type TableKey = (typeof tableKeys)[number];

type KeyChange = {
	from: string;
	to: string;
};

type ObjectSummary = {
	name: string;
	status: ObjectStatus;
	changes?: ObjectChange[];
	columns?: ColumnChanges;
	keys?: Partial<Record<TableKey, KeyChange>>;
};

type ColumnDetail = {
	name: string;
	status: ColumnDiff['status'];
	from: ColumnSide | null;
	to: ColumnSide | null;
};

export type ComparisonSummary = {
	summary: Record<ObjectStatus, number>;
	objects: ObjectSummary[];
	totalEdgeChanges: number;
	edges: EdgeChange[];
};

export type ComparisonDetail = {
	name: string;
	status: ObjectStatus;
	changes?: ObjectChange[];
	columns: ColumnDetail[];
	definitions: {
		from: string | null;
		to: string | null;
	};
	edges: EdgeChange[];
};

const tableKeys = ['sortingKey', 'primaryKey', 'partitionKey', 'samplingKey'] as const;

function statusOf(object: ObjectDiff): ObjectStatus {
	return object.status === 'environment' ? 'environment_only' : object.status;
}

function changedEdges(diff: SchemaDiff): EdgeChange[] {
	return diff.edges.flatMap((edge): EdgeChange[] =>
		edge.status === 'same'
			? []
			: [{ source: edge.from, target: edge.to, status: edge.status, fromType: edge.base, toType: edge.target }],
	);
}

function summarizeColumns(columns: ColumnDiff[]): ColumnChanges {
	const namesWith = (status: ColumnDiff['status']): string[] =>
		columns.filter((column) => column.status === status).map((column) => column.name);

	const added: string[] = namesWith('added');
	const removed: string[] = namesWith('removed');
	const changed: ChangedColumn[] = columns
		.filter((column) => column.status === 'changed')
		.map(({ name, base, target }) => ({ name, from: describeColumn(base), to: describeColumn(target) }));

	return {
		...(added.length > 0 && { added }),
		...(removed.length > 0 && { removed }),
		...(changed.length > 0 && { changed }),
	};
}

function summarizeObject(object: ObjectDiff): ObjectSummary {
	if (object.status !== 'changed' && object.status !== 'environment') {
		return { name: object.key, status: statusOf(object) };
	}

	const { base, target, changes }: typeof object = object;
	const columns: ColumnChanges = summarizeColumns(object.columns);
	const keys: [TableKey, KeyChange][] = tableKeys
		.filter((key) => changes.includes(key))
		.map((key) => [key, { from: base.table[key], to: target.table[key] }]);

	return {
		name: object.key,
		status: statusOf(object),
		changes,
		...(Object.keys(columns).length > 0 && { columns }),
		...(keys.length > 0 && { keys: Object.fromEntries(keys) }),
	};
}

export function summarizeDiff(diff: SchemaDiff, limit: number): ComparisonSummary {
	const summary: Record<ObjectStatus, number> = { added: 0, removed: 0, changed: 0, environment_only: 0, same: 0 };

	diff.objects.forEach((object) => {
		summary[statusOf(object)]++;
	});

	const edges: EdgeChange[] = changedEdges(diff);

	return {
		summary,
		objects: diff.objects
			.filter((object) => object.status !== 'same')
			.slice(0, limit)
			.map(summarizeObject),
		totalEdgeChanges: edges.length,
		edges: edges.slice(0, limit),
	};
}

export function findObject(diff: SchemaDiff, name: string): ObjectDiff[] {
	const exact: ObjectDiff[] = diff.objects.filter((object) => object.key === name);

	if (exact.length > 0) {
		return exact;
	}

	return diff.objects.filter((object) =>
		[object.base, object.target].some((entry) => entry?.fullName === name || entry?.table.name === name),
	);
}

function describeColumn(column: ChColumn | null): ColumnSide | null {
	if (!column) {
		return null;
	}

	const { type, defaultKind, defaultExpression } = column;

	return { type, ...(defaultKind && { default: `${defaultKind} ${defaultExpression}`.trim() }) };
}

export function detailDiff(diff: SchemaDiff, object: ObjectDiff): ComparisonDetail {
	return {
		name: object.key,
		status: statusOf(object),
		...((object.status === 'changed' || object.status === 'environment') && { changes: object.changes }),
		columns: object.columns
			.filter((column) => column.status !== 'same')
			.map((column) => ({
				name: column.name,
				status: column.status,
				from: describeColumn(column.base),
				to: describeColumn(column.target),
			})),
		definitions: {
			from: object.base && formatSql(object.base.table.createCommand),
			to: object.target && formatSql(object.target.table.createCommand),
		},
		edges: changedEdges(diff).filter((edge) => edge.source === object.key || edge.target === object.key),
	};
}
