import { ChTable } from '@/app/db/tables';
import { ChColumn } from '@/app/db/columns';
import { parseRefreshStrategy, RefreshStrategy } from './ChRefresh';
import { findDictionaryLookups, findDictionarySource, findDistributedLocalTable } from './ChReferences';

export class ChModel {
	private tables: Map<string, TableEntry>;
	private transitions: TableTransition[];
	private distributedTransitions: [source: string, target: string][];

	constructor(tables: ChTable[], columns: ChColumn[], respectJoins: boolean, linkDistributed: boolean = true) {
		this.tables = new Map();
		this.transitions = [];
		this.distributedTransitions = [];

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
			const tableTransitions = [
				...composeTransitions(entry.table.createCommand, key, respectJoins),
				...composeReferenceTransitions(entry.table, key, respectJoins),
				...composeInnerTableTransitions(entry.table, key),
			];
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
			this.distributedTransitions = this.composeDistributedTransitions();
		}
	}

	public getTables<T>(mapper: (entry: TableEntry) => T): T[] {
		return Array.from(this.tables.values()).map(mapper);
	}

	public getTransitions(): [source: string, target: string][] {
		return [
			...this.transitions.map((t): [source: string, target: string] => [t.source, t.target]),
			...this.distributedTransitions,
		];
	}

	public getDistributedTransitions(): [source: string, target: string][] {
		return this.distributedTransitions;
	}

	public getJoinTransitions(): [source: string, target: string][] {
		return this.transitions.filter((t) => t.isJoin).map((t) => [t.source, t.target]);
	}

	private composeDistributedTransitions(): [source: string, target: string][] {
		const writtenByViews: Set<string> = new Set(
			this.transitions
				.filter((t) => this.tables.get(t.source)?.table.engine === 'MaterializedView')
				.map((t) => t.target),
		);

		return Array.from(this.tables.values()).flatMap(({ fullName, table }): [source: string, target: string][] => {
			const localName: string | null = findDistributedLocalTable(table);

			if (!localName || localName === fullName || !this.tables.has(localName)) {
				return [];
			}

			return [writtenByViews.has(fullName) ? [fullName, localName] : [localName, fullName]];
		});
	}
}

type TableEntryBase = {
	fullName: string;
	table: ChTable;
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
	const base: TableEntryBase = { fullName, table, columns: [] };

	if (table.engine !== 'MaterializedView') {
		return { ...base, kind: 'table' };
	}

	const refresh = parseRefreshStrategy(table.createCommand, table.database);

	return refresh ? { ...base, kind: 'refreshable-materialized-view', refresh } : { ...base, kind: 'materialized-view' };
}

type TableTransition = {
	source: string;
	target: string;
	isJoin: boolean;
};

function composeFullTableName(database: string, table: string): string {
	return `${database}.${table}`;
}

const quotedTokenRegex = /`(?:[^`\\]|\\.|``)*`|'(?:[^'\\]|\\.|'')*'/g;

function maskStringLiterals(sql: string): string {
	return sql.replace(quotedTokenRegex, (token) => (token.startsWith("'") ? "''" : token));
}

function composeTransitions(createCommand: string, fullName: string, respectJoins: boolean = false): TableTransition[] {
	const toRegex = /\bTO\s+(?:`([^`]+)`|([a-zA-Z0-9_]+))\.(?:`([^`]+)`|([a-zA-Z0-9_]+))\s+/gi;
	const fromRegex = /\bFROM\s+(?:`([^`]+)`|([a-zA-Z0-9_]+))\.(?:`([^`]+)`|([a-zA-Z0-9_]+))(?=[\s,)]|$)/gi;
	const commaJoinRegex =
		/\s*(?:(?:AS\s+)?(?:`[^`]+`|[a-zA-Z_][a-zA-Z0-9_]*)\s*)?(?:FINAL\s*)?,\s*(?:`([^`]+)`|([a-zA-Z0-9_]+))\.(?:`([^`]+)`|([a-zA-Z0-9_]+))(?=[\s,)]|$)/iy;
	const joinRegex = /\bJOIN\s+(?:`([^`]+)`|([a-zA-Z0-9_]+))\.(?:`([^`]+)`|([a-zA-Z0-9_]+))(?=[\s,)]|$)/gi;

	const inTableRegex = /\bIN\s+(?:`([^`]+)`|([a-zA-Z0-9_]+))\.(?:`([^`]+)`|([a-zA-Z0-9_]+))(?=[\s,)]|$)/gi;
	const inParenthesizedTableRegex = /\bIN\s*\(\s*(?:`([^`]+)`|([a-zA-Z0-9_]+))\.(?:`([^`]+)`|([a-zA-Z0-9_]+))\s*\)/gi;

	const sql = maskStringLiterals(createCommand);

	const result: TableTransition[] = [];

	matchTransitions(sql, fullName, true, toRegex).forEach((t) => {
		result.push(t);
	});

	matchTransitions(sql, fullName, false, fromRegex).forEach((t) => {
		result.push(t);
	});

	if (respectJoins) {
		matchCommaJoinTransitions(sql, fullName, fromRegex, commaJoinRegex).forEach((t) => {
			result.push({ ...t, isJoin: true });
		});

		[joinRegex, inTableRegex, inParenthesizedTableRegex].forEach((regex) => {
			matchTransitions(sql, fullName, false, regex).forEach((t) => {
				result.push({ ...t, isJoin: true });
			});
		});
	}

	return result;
}

function composeReferenceTransitions(table: ChTable, fullName: string, respectJoins: boolean): TableTransition[] {
	const source: string | null = findDictionarySource(table);
	const result: TableTransition[] = source ? [{ source, target: fullName, isJoin: false }] : [];

	if (respectJoins) {
		findDictionaryLookups(table).forEach((dictionary) => {
			result.push({ source: dictionary, target: fullName, isJoin: true });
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

function toTransition(match: RegExpMatchArray, fullName: string, isSource: boolean): TableTransition {
	const databaseName = match[1] || match[2];
	const tableName = match[3] || match[4];

	const fullMatchedName = composeFullTableName(databaseName, tableName).replace('\\\\', '\\');

	const [source, target] = isSource ? [fullName, fullMatchedName] : [fullMatchedName, fullName];

	return { source, target, isJoin: false };
}

function matchTransitions(
	createCommand: string,
	fullName: string,
	isSource: boolean,
	regex: RegExp,
): TableTransition[] {
	return [...createCommand.matchAll(regex)].map((match) => toTransition(match, fullName, isSource));
}

function matchCommaJoinTransitions(
	createCommand: string,
	fullName: string,
	fromRegex: RegExp,
	commaJoinRegex: RegExp,
): TableTransition[] {
	const result: TableTransition[] = [];

	for (const fromMatch of createCommand.matchAll(fromRegex)) {
		commaJoinRegex.lastIndex = fromMatch.index + fromMatch[0].length;

		let next: RegExpExecArray | null = commaJoinRegex.exec(createCommand);

		while (next) {
			result.push(toTransition(next, fullName, false));
			next = commaJoinRegex.exec(createCommand);
		}
	}

	return result;
}
