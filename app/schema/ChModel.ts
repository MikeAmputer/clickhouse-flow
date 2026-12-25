import { ChTable } from '@/app/db/tables';
import { ChColumn } from '@/app/db/columns';
import { parseRefreshStrategy, RefreshStrategy } from './ChRefresh';
import { maskSql, MaskedSql } from './ChQuoting';
import {
	findBufferTarget,
	findDictionarySource,
	findDictionarySourceQuery,
	findDistributedLocalTable,
	findLookups,
	loadsFromAnotherServer,
	serverDefaultDatabase,
} from './ChReferences';

export class ChModel {
	private tables: Map<string, TableEntry>;
	private transitions: TableTransition[];
	private distributedTransitions: [source: string, target: string][];
	private unresolvedReferences: Map<string, UnresolvedReference>;

	constructor(tables: ChTable[], columns: ChColumn[], respectJoins: boolean, linkDistributed: boolean = true) {
		this.tables = new Map();
		this.transitions = [];
		this.distributedTransitions = [];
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
				...composeTransitions(entry.table.createCommand, key, respectJoins),
				...composeReferenceTransitions(entry.table, key, respectJoins, (name) => this.tables.has(name)),
			];
			const tableTransitions = [...declaredTransitions, ...composeInnerTableTransitions(entry.table, key)];

			declaredTransitions.forEach((transition) => {
				if (transition.mayBeColumn || transition.mayBeRemote) {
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

			const localName: string | null = findDistributedLocalTable(entry.table);

			if (localName) {
				this.addUnresolvedReference({ table: key, reference: localName, direction: 'reads', type: 'distributed' });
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

	private composeDistributedTransitions(): [source: string, target: string][] {
		const written: Set<string> = new Set(
			this.transitions
				.filter((t) => writingEngines.has(this.tables.get(t.source)?.table.engine ?? ''))
				.map((t) => t.target),
		);

		return Array.from(this.tables.values()).flatMap(({ fullName, table }): [source: string, target: string][] => {
			const localName: string | null = findDistributedLocalTable(table);

			if (!localName || localName === fullName || !this.tables.has(localName)) {
				return [];
			}

			return [written.has(fullName) ? [fullName, localName] : [localName, fullName]];
		});
	}
}

export type UnresolvedReference = {
	table: string;
	reference: string;
	direction: 'reads' | 'writes';
	type: 'data' | 'join' | 'distributed' | 'refresh';
};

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
	mayBeColumn?: boolean;
	mayBeRemote?: boolean;
};

const writingEngines: ReadonlySet<string> = new Set(['MaterializedView', 'Buffer']);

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

const inFunctionCall =
	'(?<![.\\w])(?:in|notIn|nullIn|notNullIn|globalIn|globalNotIn|globalNullIn|globalNotNullIn)(?:IgnoreSet)?\\s*\\(';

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

	let qualifiers: Set<string> | null = null;

	const isLocalQualifier = (qualifier: string): boolean => {
		qualifiers ??= findLocalQualifiers(sql);

		return qualifiers.has(qualifier);
	};

	const readIn = (pattern: string): TableTransition[] => {
		return [...sql.text.matchAll(new RegExp(pattern, 'gi'))].map((match) => {
			const isQualified: boolean = match[3] !== undefined || match[4] !== undefined;

			return {
				source: resolveName(match, 1, sql, defaultDatabase),
				target: fullName,
				isJoin: true,
				mayBeColumn: isQualified && isLocalQualifier(namePartValue(match, 1, sql) as string),
			};
		});
	};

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
			...readIn(`\\bIN\\s+${name}`),
			...readIn(`\\bIN\\s*\\(\\s*${namePart}\\.${namePart}\\s*\\)`),
			...matchInFunctionTransitions(sql, fullName, name, defaultDatabase, isLocalQualifier),
		);
	}

	return result;
}

function composeReferenceTransitions(
	table: ChTable,
	fullName: string,
	respectJoins: boolean,
	exists: (name: string) => boolean,
): TableTransition[] {
	const mayBeRemote: boolean = loadsFromAnotherServer(table);
	const source: string | null = findDictionarySource(table);
	const result: TableTransition[] = source ? [{ source, target: fullName, isJoin: false, mayBeRemote }] : [];
	const bufferTarget: string | null = findBufferTarget(table);
	const sourceQuery: string | null = findDictionarySourceQuery(table);

	if (bufferTarget && bufferTarget !== fullName) {
		result.push({ source: fullName, target: bufferTarget, isJoin: false });
	}

	if (sourceQuery) {
		result.push(
			...composeReadTransitions(maskSql(sourceQuery), fullName, respectJoins, serverDefaultDatabase).map(
				(transition) => ({ ...transition, mayBeRemote }),
			),
		);
	}

	if (respectJoins) {
		findLookups(table).forEach((candidates) => {
			result.push({ source: candidates.find(exists) ?? candidates[0], target: fullName, isJoin: true });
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

function findLocalQualifiers(sql: MaskedSql): Set<string> {
	const patterns: [pattern: string, group: number][] = [
		[`\\bAS\\s+${namePart}`, 1],
		[`${namePart}\\s+AS\\s*\\(`, 1],
		[`(?:${from}|${join})\\s+${namePart}\\.${namePart}`, 3],
	];

	return new Set(
		patterns.flatMap(([pattern, group]) =>
			[...sql.text.matchAll(new RegExp(pattern, 'gi'))].map((match) => namePartValue(match, group, sql) as string),
		),
	);
}

function namePartValue(match: RegExpMatchArray, index: number, sql: MaskedSql): string | undefined {
	return match[index] !== undefined ? sql.values[Number(match[index])] : match[index + 1];
}

function resolveName(match: RegExpMatchArray, group: number, sql: MaskedSql, defaultDatabase: string | null): string {
	const first = namePartValue(match, group, sql) as string;
	const second: string | undefined = namePartValue(match, group + 2, sql);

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

function matchInFunctionTransitions(
	sql: MaskedSql,
	fullName: string,
	name: string,
	defaultDatabase: string | null,
	isLocalQualifier: (qualifier: string) => boolean,
): TableTransition[] {
	const setRegex = new RegExp(`\\s*${name}\\s*\\)`, 'iy');

	return [...sql.text.matchAll(new RegExp(inFunctionCall, 'g'))].flatMap((call): TableTransition[] => {
		const comma: number = findArgumentComma(sql.text, call.index + call[0].length);

		setRegex.lastIndex = comma + 1;

		const set: RegExpExecArray | null = comma < 0 ? null : setRegex.exec(sql.text);

		if (!set) {
			return [];
		}

		const isQualified: boolean = set[3] !== undefined || set[4] !== undefined;

		return [
			{
				source: resolveName(set, 1, sql, defaultDatabase),
				target: fullName,
				isJoin: true,
				mayBeColumn: !isQualified || isLocalQualifier(namePartValue(set, 1, sql) as string),
			},
		];
	});
}

function findArgumentComma(text: string, start: number): number {
	let depth: number = 0;

	for (let index = start; index < text.length && depth >= 0; index++) {
		if (text[index] === '(' || text[index] === '[') {
			depth++;
		} else if (text[index] === ')' || text[index] === ']') {
			depth--;
		} else if (text[index] === ',' && depth === 0) {
			return index;
		}
	}

	return -1;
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
