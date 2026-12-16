import type { ChColumn } from '@/app/db/columns';
import type { ChTable } from '@/app/db/tables';
import { normalizeDdl, normalizeEngine, splitDefinition, type DdlDefinition, type DdlNormalization } from './ChDdl';
import { ChModel, type TableEntry } from './ChModel';

export type SchemaSide = {
	databases: string[];
	tables: ChTable[];
	columns: ChColumn[];
};

export type DiffOptions = {
	respectJoins: boolean;
	linkDistributed: boolean;
	ignoreReplication: boolean;
};

export type ObjectChange =
	| 'columns'
	| 'columnOrder'
	| 'engine'
	| 'sortingKey'
	| 'primaryKey'
	| 'partitionKey'
	| 'samplingKey'
	| 'ttl'
	| 'query'
	| 'definition'
	| 'comments';

export type ColumnChange = 'type' | 'default';

export type ColumnDiff =
	| { name: string; status: 'added'; base: null; target: ChColumn }
	| { name: string; status: 'removed'; base: ChColumn; target: null }
	| { name: string; status: 'same'; base: ChColumn; target: ChColumn }
	| { name: string; status: 'changed'; base: ChColumn; target: ChColumn; changes: ColumnChange[] };

export type ObjectDiff =
	| { key: string; status: 'added'; base: null; target: TableEntry; columns: ColumnDiff[] }
	| { key: string; status: 'removed'; base: TableEntry; target: null; columns: ColumnDiff[] }
	| { key: string; status: 'same'; base: TableEntry; target: TableEntry; columns: ColumnDiff[] }
	| {
			key: string;
			status: 'changed' | 'environment';
			base: TableEntry;
			target: TableEntry;
			columns: ColumnDiff[];
			changes: ObjectChange[];
	  };

export type EdgeKind = 'data' | 'join' | 'distributed';

export type EdgeDiff =
	| { from: string; to: string; status: 'added'; base: null; target: EdgeKind }
	| { from: string; to: string; status: 'removed'; base: EdgeKind; target: null }
	| { from: string; to: string; status: 'same' | 'changed'; base: EdgeKind; target: EdgeKind };

export type SchemaDiff = {
	objects: ObjectDiff[];
	edges: EdgeDiff[];
	normalization: {
		base: DdlNormalization;
		target: DdlNormalization;
	};
};

export type SchemaDiffResult = { ok: true; diff: SchemaDiff } | { ok: false; error: string };

type PreparedSide = {
	entries: Map<string, TableEntry>;
	edges: Map<string, PreparedEdge>;
	normalization: DdlNormalization;
};

type PreparedEdge = {
	from: string;
	to: string;
	kind: EdgeKind;
};

const compositeTypeRegex = /\b(?:Nested|Tuple|JSON|Object)\b/;
const temporaryInnerTableRegex = /^\.tmp\.inner(?:_id)?\./;

export function compareSchemas(base: SchemaSide, target: SchemaSide, options: DiffOptions): SchemaDiffResult {
	const singleDatabase: boolean = base.databases.length === 1 && target.databases.length === 1;

	if (!singleDatabase && !haveSameNames(base.databases, target.databases)) {
		return {
			ok: false,
			error: 'Configurations with several target databases can only be compared when the database names match.',
		};
	}

	const baseSide: PreparedSide = prepareSide(base, singleDatabase, options);
	const targetSide: PreparedSide = prepareSide(target, singleDatabase, options);

	return {
		ok: true,
		diff: {
			normalization: { base: baseSide.normalization, target: targetSide.normalization },
			objects: unionKeys(baseSide.entries, targetSide.entries).map((key) => diffObject(key, baseSide, targetSide)),
			edges: unionKeys(baseSide.edges, targetSide.edges).map((key) =>
				diffEdge(baseSide.edges.get(key) ?? null, targetSide.edges.get(key) ?? null),
			),
		},
	};
}

function haveSameNames(base: string[], target: string[]): boolean {
	const baseNames: Set<string> = new Set(base);
	const targetNames: Set<string> = new Set(target);

	return baseNames.size === targetNames.size && base.every((name) => targetNames.has(name));
}

function unionKeys(base: Map<string, unknown>, target: Map<string, unknown>): string[] {
	return Array.from(new Set([...base.keys(), ...target.keys()])).sort();
}

function prepareSide(side: SchemaSide, singleDatabase: boolean, options: DiffOptions): PreparedSide {
	const tables: ChTable[] = side.tables.filter((table) => !temporaryInnerTableRegex.test(table.name));
	const innerNames: Map<string, string> = new Map(
		tables
			.filter((table) => table.engine === 'MaterializedView')
			.map((view): [string, string] => [`.inner_id.${view.uuid}`, `.inner.${view.name}`]),
	);

	const model = new ChModel(tables, side.columns, options.respectJoins, options.linkDistributed);
	const entries: Map<string, TableEntry> = new Map();
	const keysByFullName: Map<string, string> = new Map();

	model
		.getTables((entry) => entry)
		.forEach((entry) => {
			const name: string = innerNames.get(entry.table.name) ?? entry.table.name;
			const key: string = singleDatabase ? name : `${entry.table.database}.${name}`;

			entries.set(key, entry);
			keysByFullName.set(entry.fullName, key);
		});

	return {
		entries,
		edges: collectEdges(model, keysByFullName),
		normalization: {
			databases: new Set(singleDatabase ? side.databases : []),
			tableNames: new Set(tables.map((table) => table.name)),
			columnNames: new Set(
				side.columns
					.filter((column) => column.name.includes('.') || compositeTypeRegex.test(column.type))
					.map((column) => column.name),
			),
			objectNames: innerNames,
			maskEnvironment: false,
			ignoreReplication: options.ignoreReplication,
		},
	};
}

function collectEdges(model: ChModel, keysByFullName: Map<string, string>): Map<string, PreparedEdge> {
	const toSet = (transitions: [source: string, target: string][]): Set<string> =>
		new Set(transitions.map((transition) => JSON.stringify(transition)));

	const joins: Set<string> = toSet(model.getJoinTransitions());
	const distributed: Set<string> = toSet(model.getDistributedTransitions());
	const result: Map<string, PreparedEdge> = new Map();

	model.getTransitions().forEach((transition) => {
		const transitionKey: string = JSON.stringify(transition);
		const from = keysByFullName.get(transition[0]) as string;
		const to = keysByFullName.get(transition[1]) as string;
		const kind: EdgeKind = distributed.has(transitionKey) ? 'distributed' : joins.has(transitionKey) ? 'join' : 'data';

		result.set(JSON.stringify([from, to]), { from, to, kind });
	});

	return result;
}

function diffEdge(base: PreparedEdge | null, target: PreparedEdge | null): EdgeDiff {
	if (!base) {
		const { from, to, kind } = target as PreparedEdge;

		return { from, to, status: 'added', base: null, target: kind };
	}

	const { from, to } = base;

	if (!target) {
		return { from, to, status: 'removed', base: base.kind, target: null };
	}

	return { from, to, status: base.kind === target.kind ? 'same' : 'changed', base: base.kind, target: target.kind };
}

function diffObject(key: string, baseSide: PreparedSide, targetSide: PreparedSide): ObjectDiff {
	const base: TableEntry | undefined = baseSide.entries.get(key);
	const target: TableEntry | undefined = targetSide.entries.get(key);

	if (!base) {
		const added = target as TableEntry;

		return {
			key,
			status: 'added',
			base: null,
			target: added,
			columns: added.columns.map((column) => ({ name: column.name, status: 'added', base: null, target: column })),
		};
	}

	if (!target) {
		return {
			key,
			status: 'removed',
			base,
			target: null,
			columns: base.columns.map((column) => ({ name: column.name, status: 'removed', base: column, target: null })),
		};
	}

	const columns: ColumnDiff[] = diffColumns(base.columns, target.columns, baseSide, targetSide);
	const changes: ObjectChange[] = findChanges(base, target, columns, baseSide.normalization, targetSide.normalization);

	if (changes.length === 0) {
		return { key, status: 'same', base, target, columns };
	}

	const significantChanges: ObjectChange[] = findChanges(
		base,
		target,
		columns,
		{ ...baseSide.normalization, maskEnvironment: true },
		{ ...targetSide.normalization, maskEnvironment: true },
	);

	return significantChanges.length === 0
		? { key, status: 'environment', base, target, columns, changes }
		: { key, status: 'changed', base, target, columns, changes: significantChanges };
}

function findChanges(
	base: TableEntry,
	target: TableEntry,
	columns: ColumnDiff[],
	baseNormalization: DdlNormalization,
	targetNormalization: DdlNormalization,
): ObjectChange[] {
	const differs = (baseSql: string | null, targetSql: string | null): boolean =>
		normalizeDdl(baseSql ?? '', baseNormalization) !== normalizeDdl(targetSql ?? '', targetNormalization);

	const changes: ObjectChange[] = [];

	if (columns.some((column) => column.status !== 'same')) {
		changes.push('columns');
	}

	if (hasDifferentColumnOrder(base.columns, target.columns)) {
		changes.push('columnOrder');
	}

	if (
		normalizeEngine(base.table.engineFull || base.table.engine, baseNormalization) !==
		normalizeEngine(target.table.engineFull || target.table.engine, targetNormalization)
	) {
		changes.push('engine');
	}

	(['sortingKey', 'primaryKey', 'partitionKey', 'samplingKey'] as const).forEach((key) => {
		if (differs(base.table[key], target.table[key])) {
			changes.push(key);
		}
	});

	const baseDefinition: DdlDefinition = splitDefinition(base.table.createCommand, baseNormalization);
	const targetDefinition: DdlDefinition = splitDefinition(target.table.createCommand, targetNormalization);

	if (baseDefinition.ttl !== targetDefinition.ttl) {
		changes.push('ttl');
	}

	if (
		normalizeDdl(base.table.asSelect ?? '', { ...baseNormalization, maskEnvironment: false }) !==
		normalizeDdl(target.table.asSelect ?? '', { ...targetNormalization, maskEnvironment: false })
	) {
		changes.push('query');
	}

	if (
		(areComparableEngines(base.table.engine, target.table.engine) &&
			hasDifferentDetails(baseDefinition, targetDefinition)) ||
		(changes.length === 0 && baseDefinition.whole !== targetDefinition.whole)
	) {
		changes.push('definition');
	}

	if (
		baseDefinition.comment !== targetDefinition.comment ||
		hasDifferentValues(baseDefinition.columnComments, targetDefinition.columnComments)
	) {
		changes.push('comments');
	}

	return changes;
}

function hasDifferentValues(base: ReadonlyMap<string, string>, target: ReadonlyMap<string, string>): boolean {
	return Array.from(base).some(([name, value]) => {
		const targetValue: string | undefined = target.get(name);

		return targetValue !== undefined && targetValue !== value;
	});
}

function areComparableEngines(base: string, target: string): boolean {
	return base === target || (base.endsWith('MergeTree') && target.endsWith('MergeTree'));
}

function hasDifferentDetails(base: DdlDefinition, target: DdlDefinition): boolean {
	return (
		base.clauses !== target.clauses ||
		base.elements.join('\n') !== target.elements.join('\n') ||
		hasDifferentValues(base.columnOptions, target.columnOptions)
	);
}

function diffColumns(
	base: ChColumn[],
	target: ChColumn[],
	baseSide: PreparedSide,
	targetSide: PreparedSide,
): ColumnDiff[] {
	const baseByName: Map<string, ChColumn> = new Map(base.map((column) => [column.name, column]));
	const targetNames: Set<string> = new Set(target.map((column) => column.name));
	const result: ColumnDiff[] = target.map((column): ColumnDiff => {
		const { name } = column;
		const before: ChColumn | undefined = baseByName.get(name);

		if (!before) {
			return { name, status: 'added', base: null, target: column };
		}

		const changes: ColumnChange[] = [];

		if (normalizeDdl(before.type, baseSide.normalization) !== normalizeDdl(column.type, targetSide.normalization)) {
			changes.push('type');
		}

		if (
			before.defaultKind !== column.defaultKind ||
			normalizeDdl(before.defaultExpression, baseSide.normalization) !==
				normalizeDdl(column.defaultExpression, targetSide.normalization)
		) {
			changes.push('default');
		}

		return changes.length === 0
			? { name, status: 'same', base: before, target: column }
			: { name, status: 'changed', base: before, target: column, changes };
	});

	base.forEach((column, index) => {
		if (targetNames.has(column.name)) {
			return;
		}

		const previous: string | undefined = base[index - 1]?.name;
		const insertAt: number = previous === undefined ? 0 : result.findIndex((diff) => diff.name === previous) + 1;

		result.splice(insertAt, 0, { name: column.name, status: 'removed', base: column, target: null });
	});

	return result;
}

function hasDifferentColumnOrder(base: ChColumn[], target: ChColumn[]): boolean {
	const commonNames = (columns: ChColumn[], other: ChColumn[]): string[] => {
		const otherNames: Set<string> = new Set(other.map((column) => column.name));

		return columns.map((column) => column.name).filter((name) => otherNames.has(name));
	};
	const targetOrder: string[] = commonNames(target, base);

	return commonNames(base, target).some((name, index) => name !== targetOrder[index]);
}
