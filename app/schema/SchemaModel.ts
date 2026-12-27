/**
 * The whole schema: all tables, views and dictionaries of the configured databases, and the edges between them. An edge
 * goes where the data goes:
 *
 *   data          from a table to the view that reads it, and from a view or a Buffer to the table it writes to
 *   join          the same, but the table is only looked up: JOIN, IN, dictGet, joinGet
 *   distributed   between a Distributed table and its local table. It starts at the Distributed table if a view or a
 *                 Buffer writes there, and at the local table otherwise
 *
 * If a view reads one table in both ways, the edge is `data`. If a table is not loaded, there is no edge to it, but an
 * unresolved reference. There is none if the name may mean something else: a column, a table on another server, or a
 * dictionary from the config of the server.
 */
import { ChTable } from '@/app/db/tables';
import { ChColumn } from '@/app/db/columns';
import type { RefreshStrategy } from './refresh';
import { readDefinition, type ObjectDefinition } from './definition';
import type { CreateStatement } from './parser';
import { findLookups, findReads, serverDefaultDatabase, type TableRead } from './references';

export class SchemaModel {
	private tables: Map<string, TableEntry>;
	private transitions: TableTransition[];
	private distributedEdges: TableEdge[];
	private unresolvedReferences: Map<string, UnresolvedReference>;

	constructor(tables: ChTable[], columns: ChColumn[], respectJoins: boolean, linkDistributed: boolean = true) {
		this.tables = new Map();
		this.transitions = [];
		this.distributedEdges = [];
		this.unresolvedReferences = new Map();

		tables.forEach((table) => {
			const fullName = composeFullTableName(table.database, table.name);

			this.tables.set(fullName, createEntry(fullName, table));
		});

		columns.forEach((column) => {
			const key = composeFullTableName(column.database, column.table);
			const entry = this.tables.get(key);

			if (entry) {
				entry.columns.push(column);
			}
		});

		const seenTransitions: Map<string, TableTransition> = new Map();

		this.tables.forEach((entry, key) => {
			entry.columns.sort((a, b) => a.position - b.position);
			const declaredTransitions: TableTransition[] = [
				...composeStatementTransitions(entry, respectJoins),
				...composeReferenceTransitions(entry, respectJoins, this.tables),
			];
			const tableTransitions = [...declaredTransitions, ...composeInnerTableTransitions(entry.table, key)];

			declaredTransitions.forEach((transition) => {
				if (transition.mayBeColumn || transition.mayBeRemote || transition.mayBeInConfig) {
					return;
				}

				const writes: boolean = transition.source === key;

				this.addUnresolvedReference({
					table: key,
					reference: writes ? transition.target : transition.source,
					direction: writes ? 'writes' : 'reads',
					type: transition.isJoin ? 'join' : 'data',
				});
			});

			const { distributed }: ObjectDefinition = entry.definition;

			if (distributed) {
				this.addUnresolvedReference({
					table: key,
					reference: distributed.localTable,
					direction: 'reads',
					type: 'distributed',
				});
			}

			if (entry.kind === 'refreshable-materialized-view') {
				entry.refresh.dependsOn.forEach((dependency) => {
					this.addUnresolvedReference({ table: key, reference: dependency, direction: 'reads', type: 'refresh' });
				});
			}

			tableTransitions.forEach((transition) => {
				const transitionKey = JSON.stringify([transition.source, transition.target]);

				if (!this.tables.has(transition.source) || !this.tables.has(transition.target)) {
					return;
				}

				const seen: TableTransition | undefined = seenTransitions.get(transitionKey);

				if (seen) {
					seen.isJoin &&= transition.isJoin;
					return;
				}

				seenTransitions.set(transitionKey, transition);
				this.transitions.push(transition);
			});
		});

		if (linkDistributed) {
			this.distributedEdges = this.composeDistributedEdges();
		}
	}

	public getTables<T>(mapper: (entry: TableEntry) => T): T[] {
		return Array.from(this.tables.values()).map(mapper);
	}

	public getEdges(): TableEdge[] {
		return [
			...this.transitions.map(({ source, target, isJoin }): TableEdge => ({
				source,
				target,
				type: isJoin ? 'join' : 'data',
			})),
			...this.distributedEdges,
		];
	}

	public getUnresolvedReferences(): UnresolvedReference[] {
		return Array.from(this.unresolvedReferences.values());
	}

	private addUnresolvedReference(reference: UnresolvedReference): void {
		if (this.tables.has(reference.reference)) {
			return;
		}

		const key = JSON.stringify([reference.table, reference.reference, reference.direction]);

		if (this.unresolvedReferences.get(key)?.type === 'data') {
			return;
		}

		this.unresolvedReferences.set(key, reference);
	}

	private composeDistributedEdges(): TableEdge[] {
		const written: Set<string> = new Set(
			this.transitions
				.filter((t) => writingEngines.has(this.tables.get(t.source)?.table.engine ?? ''))
				.map((t) => t.target),
		);

		return Array.from(this.tables.values()).flatMap(({ fullName, definition }): TableEdge[] => {
			const localName: string | undefined = definition.distributed?.localTable;

			if (!localName || localName === fullName || !this.tables.has(localName)) {
				return [];
			}

			return written.has(fullName)
				? [{ source: fullName, target: localName, type: 'distributed' }]
				: [{ source: localName, target: fullName, type: 'distributed' }];
		});
	}
}

export type EdgeType = 'data' | 'join' | 'distributed';

export type TableEdge = {
	source: string;
	target: string;
	type: EdgeType;
};

export type UnresolvedReference = {
	table: string;
	reference: string;
	direction: 'reads' | 'writes';
	type: EdgeType | 'refresh';
};

type TableEntryBase = {
	fullName: string;
	table: ChTable;
	definition: ObjectDefinition;
	columns: ChColumn[];
};

export type PlainTableEntry = TableEntryBase & { kind: 'table' };

export type MaterializedViewEntry = TableEntryBase & { kind: 'materialized-view' };

export type RefreshableMaterializedViewEntry = TableEntryBase & {
	kind: 'refreshable-materialized-view';
	refresh: RefreshStrategy;
};

export type TableEntry = PlainTableEntry | MaterializedViewEntry | RefreshableMaterializedViewEntry;

function createEntry(fullName: string, table: ChTable): TableEntry {
	const definition: ObjectDefinition = readDefinition(table);
	const base: TableEntryBase = { fullName, table, definition, columns: [] };

	if (table.engine !== 'MaterializedView') {
		return { ...base, kind: 'table' };
	}

	const { refresh }: ObjectDefinition = definition;

	return refresh ? { ...base, kind: 'refreshable-materialized-view', refresh } : { ...base, kind: 'materialized-view' };
}

type TableTransition = {
	source: string;
	target: string;
	isJoin: boolean;
	mayBeColumn?: boolean;
	mayBeRemote?: boolean;
	mayBeInConfig?: boolean;
};

const writingEngines: ReadonlySet<string> = new Set(['MaterializedView', 'Buffer']);

function composeFullTableName(database: string, table: string): string {
	return `${database}.${table}`;
}

function composeStatementTransitions(
	{ fullName, table, definition }: TableEntry,
	respectJoins: boolean,
): TableTransition[] {
	const { statement, names }: ObjectDefinition = definition;

	if (!statement) {
		return [];
	}

	const { target }: CreateStatement = statement;
	const targets: TableTransition[] = target
		? [
				{
					source: fullName,
					target: composeFullTableName(target.database?.text ?? table.database, target.table.text),
					isJoin: false,
				},
			]
		: [];

	return [...targets, ...composeReadTransitions(findReads(names, table.database, null), fullName, respectJoins)];
}

function composeReadTransitions(reads: TableRead[], fullName: string, respectJoins: boolean): TableTransition[] {
	return reads
		.filter(({ isJoin }) => respectJoins || !isJoin)
		.map(({ name, isJoin, mayBeColumn, mayBeInConfig }) => ({
			source: name,
			target: fullName,
			isJoin,
			mayBeColumn,
			mayBeInConfig,
		}));
}

function composeReferenceTransitions(
	{ fullName, table, definition }: TableEntry,
	respectJoins: boolean,
	tables: ReadonlyMap<string, TableEntry>,
): TableTransition[] {
	const { names, bufferTarget, dictionarySource, mayBeInConfig, loading }: ObjectDefinition = definition;
	const mayBeRemote: boolean = loading?.isRemote ?? false;
	const result: TableTransition[] = dictionarySource
		? [{ source: dictionarySource, target: fullName, isJoin: false, mayBeRemote, mayBeInConfig }]
		: [];

	if (bufferTarget && bufferTarget !== fullName) {
		result.push({ source: fullName, target: bufferTarget, isJoin: false });
	}

	if (loading?.query) {
		const reads: TableRead[] = findReads(
			loading.names,
			table.database,
			serverDefaultDatabase,
			(name, column) => tables.get(name)?.columns.some((known) => known.name === column) ?? false,
		);

		result.push(
			...composeReadTransitions(reads, fullName, respectJoins).map((transition) => ({ ...transition, mayBeRemote })),
		);
	}

	if (respectJoins) {
		findLookups(names, table).forEach(({ candidates, mayBeInConfig }) => {
			result.push({
				source: candidates.find((name) => tables.has(name)) ?? candidates[0],
				target: fullName,
				isJoin: true,
				mayBeInConfig,
			});
		});
	}

	return result;
}

function composeInnerTableTransitions(table: ChTable, fullName: string): TableTransition[] {
	if (table.engine !== 'MaterializedView') {
		return [];
	}

	return [`.inner_id.${table.uuid}`, `.inner.${table.name}`].map((innerName) => ({
		source: fullName,
		target: composeFullTableName(table.database, innerName),
		isJoin: false,
	}));
}
