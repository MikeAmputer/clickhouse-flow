/**
 * The whole schema: all tables, views and dictionaries of the configured databases, and the edges between them. An edge
 * goes where the data goes:
 *
 *   data          from a table to the view that reads it, from a view or a Buffer to the table it writes to, and from a
 *                 view or a TimeSeries table to its inner tables
 *   join          the same, but the table is only looked up: JOIN, IN, dictGet, joinGet
 *   distributed   between a Distributed table and its local table. It starts at the Distributed table if something writes
 *                 there: a view, a Buffer, or an insert that runs a materialized view. It starts at the local table
 *                 otherwise
 *
 * Some objects only pass their rows on: a materialized view with TO, a Buffer, and a Distributed table that is written.
 * Who reads them gets all rows of the table behind them, its storage, also those that something else has written there:
 *
 *   orders_mv > orders, orders_mv > report    adds    orders > report, through orders_mv
 *
 * `through` names the object that the definition of the reader mentions. `distributed` is set if the storage is the local
 * table of a Distributed table, and names this one. `listReturnedTables` finds the storages of an object that is read.
 *
 * `getDataFlow` has these edges too. Use it to follow data. The canvas draws only the edges of `getEdges`. A materialized
 * view that runs on inserts into such an object gets only the inserted rows, see triggerTable.ts, so it has no such edge.
 *
 * `kind` of an entry tells a dictionary from a table with ENGINE = Dictionary, which only shows the rows of one.
 * LiveView and WindowView are views too.
 *
 * If a view reads one table in both ways, the edge is `data`. If a table is not loaded, there is no edge to it, but an
 * unresolved reference. There is none if the name may mean something else: a column, a table on another server, or a
 * dictionary from the config of the server.
 *
 * The server lists no columns for a view with parameters. viewColumns.ts adds them, without types.
 */
import { ChTable } from '@/app/db/tables';
import { ChColumn } from '@/app/db/columns';
import type { RefreshStrategy } from './refresh';
import { readDefinition, type ObjectDefinition } from './definition';
import type { NameUse } from './names';
import { isTemporaryInnerTable, listInnerTablePatterns, listPossiblePatterns } from './innerTables';
import {
	findJoinGetDatabases,
	findLookups,
	findReads,
	serverDefaultDatabase,
	type Lookup,
	type TableRead,
} from './references';
import { listStatementNames, resolveSourceNames, type SourceNames } from './setNames';
import { createCatalog } from './catalog';
import type { Catalog } from './columnLineage';
import { addViewColumns } from './viewColumns';

export class SchemaModel {
	private tables: Map<string, TableEntry>;
	private transitions: TableTransition[];
	private distributedEdges: TableEdge[];
	private writtenDistributed: ReadonlySet<string>;
	private linkDistributed: boolean;
	private unresolvedReferences: Map<string, UnresolvedReference>;

	constructor(tables: ChTable[], columns: ChColumn[], respectJoins: boolean, linkDistributed = true) {
		this.tables = new Map();
		this.transitions = [];
		this.distributedEdges = [];
		this.unresolvedReferences = new Map();
		this.linkDistributed = linkDistributed;

		const owners: Map<string, string> = new Map();

		tables.forEach((table) => {
			if (isTemporaryInnerTable(table.name)) {
				return;
			}

			const fullName = composeFullTableName(table.database, table.name);

			const entry: TableEntry = createEntry(fullName, table);

			this.tables.set(fullName, entry);
			listInnerTablePatterns(entry).forEach((pattern) => {
				owners.set(composeFullTableName(table.database, pattern), fullName);
			});
		});

		this.tables.forEach((entry) => {
			entry.createdBy = findOwner(entry.table, owners);
		});

		columns.forEach((column) => {
			const key = composeFullTableName(column.database, column.table);
			const entry = this.tables.get(key);

			if (entry) {
				entry.columns.push(column);
			}
		});

		const seenTransitions: Map<string, TableTransition> = new Map();

		this.tables.forEach((entry) => {
			entry.columns.sort((a, b) => a.position - b.position);
		});
		addViewColumns(this.tables);

		const catalog: Catalog = createCatalog(this.tables);

		this.tables.forEach((entry, key) => {
			const declaredTransitions: TableTransition[] = [
				...composeStatementTransitions(entry, respectJoins, catalog),
				...composeReferenceTransitions(entry, respectJoins, this.tables, catalog),
			];
			const tableTransitions: TableTransition[] = entry.createdBy
				? [...declaredTransitions, { source: entry.createdBy, target: key, isJoin: false }]
				: declaredTransitions;

			declaredTransitions.forEach((transition) => {
				if (
					transition.mayBeColumn ||
					transition.mayBeRemote ||
					transition.mayBeInConfig ||
					transition.mayBeInOtherDatabase
				) {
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

		this.writtenDistributed = this.findWrittenDistributed();
		this.tables.forEach(({ definition: { distributed } }, table) => {
			if (distributed) {
				this.addUnresolvedReference({
					table,
					reference: distributed.localTable,
					direction: this.writtenDistributed.has(table) ? 'writes' : 'reads',
					type: 'distributed',
				});
			}
		});

		if (linkDistributed) {
			this.distributedEdges = this.composeDistributedEdges();
		}
	}

	public getTables<T>(mapper: (entry: TableEntry) => T): T[] {
		return Array.from(this.tables.values()).map(mapper);
	}

	public getEntries(): ReadonlyMap<string, TableEntry> {
		return this.tables;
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

	public getDataFlow(): FlowEdge[] {
		const edges: TableEdge[] = this.getEdges();
		const reads: FlowEdge[] = edges.flatMap((edge) =>
			this.listStorageReads(edge.source, edge.target)
				.filter(({ table }) => this.tables.has(table))
				.map(({ table, distributed }) => ({
					...edge,
					source: table,
					through: edge.source,
					...(distributed && { distributed }),
				})),
		);

		return [...edges, ...reads];
	}

	public listStorageReads(source: string, reader: string): StorageRead[] {
		return this.findStorage(source) === reader || this.tables.get(reader)?.definition.triggerTable === source
			? []
			: this.listStorages(source).filter(({ table }) => table !== reader);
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

	private listStorages(name: string): StorageRead[] {
		const storages: Map<string, StorageRead> = new Map();
		let previous: string = name;
		let next: string | null = this.findStorage(name);

		while (next !== null && next !== name && !storages.has(next)) {
			const { distributed }: Partial<ObjectDefinition> = this.tables.get(previous)?.definition ?? {};

			storages.set(next, { table: next, distributed: distributed ? previous : null });
			previous = next;
			next = this.findStorage(next);
		}

		return [...storages.values()];
	}

	private findStorage(name: string): string | null {
		const { viewTarget, bufferTarget, distributed }: Partial<ObjectDefinition> =
			this.tables.get(name)?.definition ?? {};

		const isLinked = this.linkDistributed && this.writtenDistributed.has(name);

		return viewTarget ?? bufferTarget ?? (distributed && isLinked ? distributed.localTable : null);
	}

	private findWrittenDistributed(): Set<string> {
		return new Set([
			...this.transitions
				.filter((t) => writingEngines.has(this.tables.get(t.source)?.table.engine ?? ''))
				.map((t) => t.target),
			...[...this.tables.values()].flatMap(({ definition: { triggerTable } }) => triggerTable ?? []),
		]);
	}

	private composeDistributedEdges(): TableEdge[] {
		return Array.from(this.tables.values()).flatMap(({ fullName, definition }): TableEdge[] => {
			const localName: string | undefined = definition.distributed?.localTable;

			if (!localName || localName === fullName || !this.tables.has(localName)) {
				return [];
			}

			return this.writtenDistributed.has(fullName)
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

export type FlowEdge = TableEdge & {
	through?: string;
	distributed?: string;
};

export type StorageRead = {
	table: string;
	distributed: string | null;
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
	createdBy: string | null;
};

type PlainKind = 'table' | 'view' | 'dictionary';

export type PlainTableEntry = TableEntryBase & { kind: PlainKind };

export type MaterializedViewEntry = TableEntryBase & { kind: 'materialized-view' };

export type RefreshableMaterializedViewEntry = TableEntryBase & {
	kind: 'refreshable-materialized-view';
	refresh: RefreshStrategy;
};

export type TableEntry = PlainTableEntry | MaterializedViewEntry | RefreshableMaterializedViewEntry;

export function listReturnedTables(edges: readonly FlowEdge[], name: string): string[] {
	return [
		...new Set(
			edges.filter(({ through, distributed }) => through === name && !distributed).map(({ source }) => source),
		),
	];
}

function createEntry(fullName: string, table: ChTable): TableEntry {
	const definition: ObjectDefinition = readDefinition(table);
	const base: TableEntryBase = { fullName, table, definition, columns: [], createdBy: null };

	if (table.engine !== 'MaterializedView') {
		return { ...base, kind: readPlainKind(table) };
	}

	const { refresh }: ObjectDefinition = definition;

	return refresh ? { ...base, kind: 'refreshable-materialized-view', refresh } : { ...base, kind: 'materialized-view' };
}

function readPlainKind({ engine, engineFull }: ChTable): PlainKind {
	if (viewEngines.has(engine)) {
		return 'view';
	}

	return engine === 'Dictionary' && !engineFull ? 'dictionary' : 'table';
}

type TableTransition = {
	source: string;
	target: string;
	isJoin: boolean;
	mayBeColumn?: boolean;
	mayBeRemote?: boolean;
	mayBeInConfig?: boolean;
	mayBeInOtherDatabase?: boolean;
};

const viewEngines: ReadonlySet<string> = new Set(['View', 'LiveView', 'WindowView']);
const writingEngines: ReadonlySet<string> = new Set(['MaterializedView', 'Buffer']);

function composeFullTableName(database: string, table: string): string {
	return `${database}.${table}`;
}

function composeStatementTransitions(entry: TableEntry, respectJoins: boolean, catalog: Catalog): TableTransition[] {
	const { fullName, table, definition }: TableEntry = entry;
	const { viewTarget }: ObjectDefinition = definition;
	const names: NameUse[] = listStatementNames(entry, catalog);
	const targets: TableTransition[] = viewTarget ? [{ source: fullName, target: viewTarget, isJoin: false }] : [];

	return [...targets, ...composeReadTransitions(findReads(names, table.database, null), fullName, respectJoins)];
}

function composeReadTransitions(reads: TableRead[], fullName: string, respectJoins: boolean): TableTransition[] {
	return reads
		.filter(({ isJoin }) => respectJoins || !isJoin)
		.map(({ name, ...read }) => ({ source: name, target: fullName, ...read }));
}

function composeReferenceTransitions(
	entry: TableEntry,
	respectJoins: boolean,
	tables: ReadonlyMap<string, TableEntry>,
	catalog: Catalog,
): TableTransition[] {
	const { fullName, table, definition }: TableEntry = entry;
	const { names, bufferTarget, dictionarySource, mayBeInConfig, loading }: ObjectDefinition = definition;
	const mayBeRemote: boolean = loading?.isRemote ?? false;
	const { names: sourceNames }: SourceNames = resolveSourceNames(entry, catalog);
	const result: TableTransition[] = dictionarySource
		? [{ source: dictionarySource, target: fullName, isJoin: false, mayBeRemote, mayBeInConfig }]
		: [];

	if (bufferTarget && bufferTarget !== fullName) {
		result.push({ source: fullName, target: bufferTarget, isJoin: false });
	}

	const reads: TableRead[] = findReads(sourceNames, serverDefaultDatabase, serverDefaultDatabase);

	result.push(
		...composeReadTransitions(reads, fullName, respectJoins).map((transition) => ({ ...transition, mayBeRemote })),
	);

	if (respectJoins) {
		const composeLookup = ({ candidates, mayBeInConfig }: Lookup): TableTransition => ({
			source: candidates.find((name) => tables.has(name)) ?? candidates[0],
			target: fullName,
			isJoin: true,
			mayBeInConfig,
		});

		result.push(
			...findLookups(names, table.database, findJoinGetDatabases(table)).map(composeLookup),
			...findLookups(sourceNames, serverDefaultDatabase, [serverDefaultDatabase]).map((lookup) => ({
				...composeLookup(lookup),
				mayBeRemote,
			})),
		);
	}

	return result;
}

function findOwner({ database, name }: ChTable, owners: ReadonlyMap<string, string>): string | null {
	return (
		listPossiblePatterns(name)
			.map((pattern) => owners.get(composeFullTableName(database, pattern)))
			.find((owner) => owner !== undefined) ?? null
	);
}
