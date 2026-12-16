import { ChTable } from '@/app/db/tables';
import { ChColumn } from '@/app/db/columns';
import { parseRefreshStrategy, RefreshStrategy } from './ChRefresh';
import { maskSql, MaskedSql } from './ChQuoting';
import {
	findDictionaryLookups,
	findDictionarySource,
	findDictionarySourceQuery,
	findDistributedLocalTable,
	SourceQuery,
} from './ChReferences';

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

const namePart = '(?:`(\\d+)`|([a-zA-Z0-9_]+))';
const qualifiedName = `${namePart}\\.${namePart}(?=[\\s,);]|$)`;
const optionallyQualifiedName = `${namePart}(?:\\.${namePart})?(?=[\\s,);]|$)(?!\\s*\\()`;
const dictionaryCall = `dictionary\\s*\\(\\s*(?:'(\\d+)'|${namePart}(?:\\.${namePart})?)\\s*\\)`;

const from = '(?<!\\bIS\\s+(?:NOT\\s+)?DISTINCT\\s+)\\bFROM';
const join = '(?<!(?:^|[^.\\w])(?<!\\bAS\\s+)ARRAY\\s+)\\bJOIN';

const fromListTokenRegex = /[(),]|(?<![.\w])[a-zA-Z_]\w*/g;

const fromListEndKeywords: Set<string> = new Set([
	'ARRAY',
	'EXCEPT',
	'FORMAT',
	'FROM',
	'GROUP',
	'HAVING',
	'INTERSECT',
	'INTO',
	'LIMIT',
	'ON',
	'ORDER',
	'PREWHERE',
	'QUALIFY',
	'SELECT',
	'SETTINGS',
	'UNION',
	'USING',
	'WHERE',
	'WINDOW',
	'WITH',
]);

function composeTransitions(createCommand: string, fullName: string, respectJoins: boolean): TableTransition[] {
	const sql = maskSql(createCommand);
	const toRegex = new RegExp(`\\bTO\\s+${namePart}\\.${namePart}\\s+`, 'gi');

	const targets: TableTransition[] = [...sql.text.matchAll(toRegex)].map((match) => ({
		source: fullName,
		target: resolveName(match, 1, sql, null),
		isJoin: false,
	}));

	return [...targets, ...composeReadTransitions(sql, fullName, respectJoins, null)];
}

function composeReadTransitions(
	sql: MaskedSql,
	fullName: string,
	respectJoins: boolean,
	defaultDatabase: string | null,
): TableTransition[] {
	const name = defaultDatabase === null ? qualifiedName : optionallyQualifiedName;

	const read = (pattern: string, isJoin: boolean): TableTransition[] =>
		[...sql.text.matchAll(new RegExp(pattern, 'gi'))].map((match) => ({
			source: resolveName(match, 1, sql, defaultDatabase),
			target: fullName,
			isJoin,
		}));

	const readDictionaries = (keyword: string, isJoin: boolean): TableTransition[] =>
		[...sql.text.matchAll(new RegExp(`${keyword}\\s+${dictionaryCall}`, 'gi'))].map((match) => ({
			source: resolveDictionary(match, sql, fullName),
			target: fullName,
			isJoin,
		}));

	const result: TableTransition[] = [...read(`${from}\\s+${name}`, false), ...readDictionaries(from, false)];

	if (respectJoins) {
		result.push(
			...matchCommaJoinTransitions(sql, fullName, name, defaultDatabase),
			...read(`${join}\\s+${name}`, true),
			...readDictionaries(join, true),
			...read(`\\bIN\\s+${name}`, true),
			...read(`\\bIN\\s*\\(\\s*${namePart}\\.${namePart}\\s*\\)`, true),
		);
	}

	return result;
}

function composeReferenceTransitions(table: ChTable, fullName: string, respectJoins: boolean): TableTransition[] {
	const source: string | null = findDictionarySource(table);
	const result: TableTransition[] = source ? [{ source, target: fullName, isJoin: false }] : [];
	const sourceQuery: SourceQuery | null = findDictionarySourceQuery(table);

	if (sourceQuery) {
		result.push(...composeReadTransitions(maskSql(sourceQuery.query), fullName, respectJoins, sourceQuery.database));
	}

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

function resolveName(match: RegExpMatchArray, group: number, sql: MaskedSql, defaultDatabase: string | null): string {
	const part = (index: number): string | undefined =>
		match[index] !== undefined ? sql.values[Number(match[index])] : match[index + 1];

	const first = part(group) as string;
	const second: string | undefined = part(group + 2);

	return second === undefined
		? composeFullTableName(defaultDatabase as string, first)
		: composeFullTableName(first, second);
}

function resolveDictionary(match: RegExpMatchArray, sql: MaskedSql, fullName: string): string {
	const database = fullName.slice(0, fullName.indexOf('.'));

	if (match[1] === undefined) {
		return resolveName(match, 2, sql, database);
	}

	const name = sql.values[Number(match[1])];

	return name.includes('.') ? name : composeFullTableName(database, name);
}

function matchCommaJoinTransitions(
	sql: MaskedSql,
	fullName: string,
	name: string,
	defaultDatabase: string | null,
): TableTransition[] {
	const itemRegex = new RegExp(`\\s*${name}`, 'iy');
	const dictionaryRegex = new RegExp(`\\s*${dictionaryCall}`, 'iy');
	const result: TableTransition[] = [];

	const addItem = (index: number): void => {
		itemRegex.lastIndex = index;
		dictionaryRegex.lastIndex = index;

		const dictionary = dictionaryRegex.exec(sql.text);
		const table = itemRegex.exec(sql.text);

		if (dictionary) {
			result.push({ source: resolveDictionary(dictionary, sql, fullName), target: fullName, isJoin: true });
		} else if (table) {
			result.push({ source: resolveName(table, 1, sql, defaultDatabase), target: fullName, isJoin: true });
		}
	};

	for (const fromMatch of sql.text.matchAll(new RegExp(`${from}\\b`, 'gi'))) {
		findFromListCommas(sql.text, fromMatch.index + fromMatch[0].length).forEach(addItem);
	}

	return result;
}

function findFromListCommas(text: string, start: number): number[] {
	const commas: number[] = [];
	const tokens = new RegExp(fromListTokenRegex);
	tokens.lastIndex = start;

	let depth = 0;
	let previous = '';

	for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
		const value = token[0].toUpperCase();

		if (value === '(') {
			depth++;
		} else if (value === ')') {
			if (depth === 0) {
				break;
			}

			depth--;
		} else if (depth === 0) {
			if (value === ',') {
				commas.push(token.index + 1);
			} else if (fromListEndKeywords.has(value) && previous !== 'AS') {
				break;
			}
		}

		previous = value;
	}

	return commas;
}
