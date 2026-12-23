/**
 * Rewriting of ClickHouse DDL for the sandbox. The original text is kept as it is, except for the replaced parts.
 *
 * `renameTables` replaces the names of tables wherever a query or an expression refers to them:
 *
 *   FROM|JOIN database.table [AS alias], also in comma lists and subqueries. Without an alias, `AS table` is added,
 *   so that columns qualified by the table name still resolve
 *   [NOT] IN database.table, [NOT] IN (database.table), where a column of the same shape is left alone
 *   database.table.column, which becomes table.column
 *   dictGet*('database.dictionary', ...), dictHas(...), dictIsIn(...), dictionary(...), joinGet*('database.table', ...)
 *
 * FROM does not start a table list in IS [NOT] DISTINCT FROM and in ORDER BY ... WITH FILL FROM.
 *
 * `composeLocalEngine` takes an engine as `system.tables.engine_full` has it:
 *
 *   [Replicated|Shared]...MergeTree[('path', 'replica', ...)] [PARTITION BY ...] [PRIMARY KEY ...] [ORDER BY ...]
 *   [SAMPLE BY ...] [TTL ...] [SETTINGS name = value, ...]
 *
 * `rewriteDictionary` takes a whole statement:
 *
 *   CREATE DICTIONARY database.name (...) PRIMARY KEY ... SOURCE(...) LIFETIME(...) LAYOUT(...) ...
 */
import {
	clauseAt,
	findAtTopLevel,
	findClosingParenthesis,
	isColumnOptionAt,
	isName,
	isQualifier,
	isSymbol,
	isWord,
	qualifiedNameFunctionRegex,
	replicatedEngineRegex,
	splitArguments,
	tokenize,
	type SourceToken,
	type TokenRange,
} from '@/app/schema/ChDdl';

export type QualifiedName = {
	database: string;
	table: string;
};

export type RenameOptions = {
	renames: ReadonlyMap<string, QualifiedName>;
	defaultDatabase: string;
	columnNames: ReadonlySet<string>;
};

export type RenamedSql = {
	sql: string;
	references: string[];
	tableFunctions: string[];
};

export type DictionaryRewrite = {
	name: string;
	source: string;
};

type Edit = {
	start: number;
	end: number;
	text: string;
};

type QueryScope = {
	selects: boolean;
	inFromList: boolean;
	expectsTable: boolean;
};

const fromListEndWords: ReadonlySet<string> = new Set([
	'EXCEPT',
	'FORMAT',
	'GROUP',
	'HAVING',
	'INTERSECT',
	'INTO',
	'LIMIT',
	'ORDER',
	'PREWHERE',
	'QUALIFY',
	'SETTINGS',
	'UNION',
	'USING',
	'WHERE',
	'WINDOW',
	'WITH',
]);
const storageSettings: ReadonlySet<string> = new Set(['storage_policy', 'disk', 'table_disk']);
const ssdCacheRegex = /^(COMPLEX_KEY_)?SSD_CACHE$/i;
const cacheSize = 1000000;

export function quoteIdentifier(name: string): string {
	return `\`${name.replace(/[\\`]/g, '\\$&')}\``;
}

export function quoteString(value: string): string {
	return `'${value.replace(/[\\']/g, '\\$&')}'`;
}

export function quoteTable({ database, table }: QualifiedName): string {
	return `${quoteIdentifier(database)}.${quoteIdentifier(table)}`;
}

export function renameTables(sql: string, { renames, defaultDatabase, columnNames }: RenameOptions): RenamedSql {
	const tokens: SourceToken[] = tokenize(sql);
	const aliases: Set<string> = findAliases(tokens);
	const references: Set<string> = new Set();
	const tableFunctions: Set<string> = new Set();
	const edits: Edit[] = [];
	const scopes: QueryScope[] = [{ selects: false, inFromList: false, expectsTable: false }];

	const renameTable = (index: number, keepsName: boolean): void => {
		const table: string = tokens[index + 2].value;
		const name: string = fullNameAt(tokens, index);
		const renamed: QualifiedName | undefined = renames.get(name);

		references.add(name);

		if (renamed) {
			const alias: string = keepsName && !isWord(tokens[index + 3], 'AS') ? ` AS ${quoteIdentifier(table)}` : '';

			edits.push({
				start: tokens[index].start,
				end: tokens[index + 2].end,
				text: `${quoteTable(renamed)}${alias}`,
			});
		}
	};

	const renameInOperand = (index: number): void => {
		const parenthesized: boolean = isSymbol(tokens[index + 1], '(') && isSymbol(tokens[index + 5], ')');
		const start: number = parenthesized ? index + 2 : index + 1;

		if (!isTableName(tokens, start) || isSymbol(tokens[start + 3], '.') || isSymbol(tokens[start + 3], '(')) {
			return;
		}

		const qualifier: string = tokens[start].value;
		const name: string = fullNameAt(tokens, start);
		const isColumn: boolean =
			aliases.has(qualifier) ||
			columnNames.has(qualifier) ||
			columnNames.has(name) ||
			isUnaliasedTable(tokens, qualifier);

		if (renames.has(name) || !isColumn) {
			renameTable(start, false);
		}
	};

	const renameFunctionArgument = (index: number): void => {
		const first: TokenRange | undefined = splitArguments(tokens, index + 1)[0];
		const argument: SourceToken | undefined = first && tokens[first.start];
		const length: number = first ? first.end - first.start : 0;

		if (!argument) {
			return;
		}

		let name: string;

		if (length === 1 && argument.kind === 'string') {
			const isQualified: boolean = argument.value.includes('.');

			name = isQualified ? argument.value : `${defaultDatabase}.${argument.value}`;

			if (!isQualified && !renames.has(name)) {
				return;
			}
		} else if (length === 3 && isTableName(tokens, first.start)) {
			name = fullNameAt(tokens, first.start);
		} else {
			return;
		}

		const renamed: QualifiedName | undefined = renames.get(name);

		references.add(name);

		if (renamed) {
			edits.push({
				start: argument.start,
				end: tokens[first.end - 1].end,
				text: quoteString(`${renamed.database}.${renamed.table}`),
			});
		}
	};

	for (let index = 0; index < tokens.length; index++) {
		const token: SourceToken = tokens[index];
		const scope: QueryScope = scopes[scopes.length - 1];

		if (isSymbol(token, '(')) {
			scopes.push({ selects: false, inFromList: scope.expectsTable, expectsTable: scope.expectsTable });
			scope.expectsTable = false;
		} else if (isSymbol(token, ')')) {
			if (scopes.length > 1) {
				scopes.pop();
			}
		} else if (isSymbol(token, ',')) {
			scope.expectsTable = scope.inFromList;
		} else if (isName(token)) {
			const isCall: boolean = token.kind === 'word' && isSymbol(tokens[index + 1], '(');

			if (isCall && qualifiedNameFunctionRegex.test(token.value)) {
				renameFunctionArgument(index);
			}

			if (scope.expectsTable && !isWord(token, 'SELECT') && !isWord(token, 'WITH')) {
				scope.expectsTable = false;

				if (isCall) {
					tableFunctions.add(token.value);
				} else if (isTableName(tokens, index)) {
					renameTable(index, true);
					index += 2;
				}
			} else if (isTableName(tokens, index)) {
				const isKnownTable: boolean = renames.has(fullNameAt(tokens, index)) && !aliases.has(token.value);

				if (isKnownTable && isSymbol(tokens[index + 3], '.')) {
					edits.push({
						start: token.start,
						end: tokens[index + 2].end,
						text: quoteIdentifier(tokens[index + 2].value),
					});
					index += 2;
				}
			} else if (token.kind === 'word' && !isSymbol(tokens[index - 1], '.') && !isWord(tokens[index - 1], 'AS')) {
				if (isWord(token, 'IN')) {
					renameInOperand(index);
				} else {
					updateScope(scope, tokens, index);
				}
			}
		}
	}

	return {
		sql: applyEdits(sql, edits),
		references: Array.from(references),
		tableFunctions: Array.from(tableFunctions),
	};
}

export function extractColumnList(createCommand: string): string | null {
	const tokens: SourceToken[] = tokenize(createCommand);
	const open: number = isQualifier(tokens, 2) ? 5 : -1;

	if (!isSymbol(tokens[open], '(')) {
		return null;
	}

	const edits: Edit[] = splitArguments(tokens, open).flatMap((range): Edit[] => {
		const definition: SourceToken[] = tokens.slice(range.start, range.end);
		const ttl: number = findAtTopLevel(
			definition,
			1,
			definition.length,
			(index) => isWord(definition[index], 'TTL') && isColumnOptionAt(definition, index),
		);

		if (ttl < 0) {
			return [];
		}

		const next: number = findAtTopLevel(definition, ttl + 1, definition.length, (index) =>
			isColumnOptionAt(definition, index),
		);

		return [
			{
				start: definition[ttl - 1].end,
				end: next < 0 ? definition[definition.length - 1].end : definition[next - 1].end,
				text: '',
			},
		];
	});

	const close: number = findClosingParenthesis(tokens, open);
	const list: string = applyEdits(createCommand.slice(0, tokens[close]?.start), edits);

	return list.slice(tokens[open].end);
}

export function composeLocalEngine(engineFull: string, addedSettings: Readonly<Record<string, string>>): string {
	const tokens: SourceToken[] = tokenize(engineFull);
	const edits: Edit[] = removeReplication(tokens);
	const clauses: number[] = [];

	findAtTopLevel(tokens, 1, tokens.length, (index) => {
		if (clauseAt(tokens, index) !== null) {
			clauses.push(index);
		}

		return false;
	});

	const settings: Map<string, string> = new Map();

	clauses.forEach((start, position) => {
		const isSettings: boolean = isWord(tokens[start], 'SETTINGS');
		const end: number = clauses[position + 1] ?? tokens.length;

		if (isSettings) {
			parseSettings(engineFull, tokens.slice(start + 1, end)).forEach((value, name) => settings.set(name, value));
		}

		if (isSettings || isWord(tokens[start], 'TTL')) {
			edits.push({ start: tokens[start - 1].end, end: tokens[end - 1].end, text: '' });
		}
	});

	storageSettings.forEach((name) => settings.delete(name));
	Object.entries(addedSettings).forEach(([name, value]) => settings.set(name, value));

	const assignments: string = Array.from(settings, ([name, value]) => `${name} = ${value}`).join(', ');

	return `${applyEdits(engineFull, edits)}${assignments && ` SETTINGS ${assignments}`}`;
}

export function rewriteDictionary(createCommand: string, { name, source }: DictionaryRewrite): string {
	const tokens: SourceToken[] = tokenize(createCommand);
	const edits: Edit[] = [{ start: tokens[2].start, end: tokens[4].end, text: name }];

	const replaceClause = (keyword: string, text: string): void => {
		const start: number = findAtTopLevel(
			tokens,
			5,
			tokens.length,
			(index) => isWord(tokens[index], keyword) && isSymbol(tokens[index + 1], '('),
		);

		if (start >= 0) {
			edits.push({
				start: tokens[start].start,
				end: tokens[findClosingParenthesis(tokens, start + 1)].end,
				text,
			});
		}
	};

	replaceClause('SOURCE', source);
	replaceClause('LIFETIME', 'LIFETIME(0)');

	const layout: number = findAtTopLevel(
		tokens,
		5,
		tokens.length,
		(index) => isWord(tokens[index], 'LAYOUT') && isSymbol(tokens[index + 1], '('),
	);
	const ssdCache: RegExpMatchArray | null = layout < 0 ? null : tokens[layout + 2].value.match(ssdCacheRegex);

	if (ssdCache) {
		replaceClause('LAYOUT', `LAYOUT(${ssdCache[1] ?? ''}CACHE(SIZE_IN_CELLS ${cacheSize}))`);
	}

	return applyEdits(createCommand, edits);
}

export function mentionsName(sql: string, name: string): boolean {
	const parts: string[] = name.split('.');

	return tokenize(sql).some(
		(token, index, tokens) =>
			isName(token) &&
			(token.value === name ||
				(parts.length === 2 &&
					token.value === parts[0] &&
					isSymbol(tokens[index + 1], '.') &&
					tokens[index + 2]?.value === parts[1])),
	);
}

function updateScope(scope: QueryScope, tokens: SourceToken[], index: number): void {
	const word: string = tokens[index].value.toUpperCase();

	if (word === 'SELECT') {
		scope.selects = true;
		scope.inFromList = false;
		scope.expectsTable = false;
	} else if (word === 'FROM' && scope.selects && !isFromOperand(tokens, index)) {
		scope.inFromList = true;
		scope.expectsTable = true;
	} else if (word === 'JOIN') {
		const isTableJoin: boolean = !isWord(tokens[index - 1], 'ARRAY') || isWord(tokens[index - 2], 'AS');

		scope.inFromList = isTableJoin;
		scope.expectsTable = isTableJoin;
	} else if (fromListEndWords.has(word)) {
		scope.inFromList = false;
		scope.expectsTable = false;
	}
}

function isFromOperand(tokens: SourceToken[], index: number): boolean {
	const isComparison: boolean =
		isWord(tokens[index - 1], 'DISTINCT') && (isWord(tokens[index - 2], 'IS') || isWord(tokens[index - 2], 'NOT'));

	return isComparison || (isWord(tokens[index - 1], 'FILL') && isWord(tokens[index - 2], 'WITH'));
}

function findAliases(tokens: SourceToken[]): Set<string> {
	const aliases: Set<string> = new Set();

	tokens.forEach((token, index) => {
		if (!isName(token)) {
			return;
		}

		const isAlias: boolean = isWord(tokens[index - 1], 'AS');
		const isSubquery: boolean = isWord(tokens[index + 1], 'AS') && isSymbol(tokens[index + 2], '(');

		if (isAlias || isSubquery) {
			aliases.add(token.value);
		}
	});

	return aliases;
}

function isUnaliasedTable(tokens: SourceToken[], name: string): boolean {
	return tokens.some(
		(_, index) =>
			isTableName(tokens, index) &&
			tokens[index + 2].value === name &&
			(isWord(tokens[index - 1], 'FROM') || isWord(tokens[index - 1], 'JOIN') || isSymbol(tokens[index - 1], ',')),
	);
}

function isTableName(tokens: SourceToken[], index: number): boolean {
	return (
		tokens[index] !== undefined &&
		isQualifier(tokens, index) &&
		[tokens[index], tokens[index + 2]].every((token) => token.kind === 'identifier' || !/^\p{N}/u.test(token.value))
	);
}

function fullNameAt(tokens: SourceToken[], index: number): string {
	return `${tokens[index].value}.${tokens[index + 2].value}`;
}

function removeReplication(tokens: SourceToken[]): Edit[] {
	const match: RegExpMatchArray | null = tokens[0]?.value.match(replicatedEngineRegex) ?? null;

	if (!match) {
		return [];
	}

	const edits: Edit[] = [{ start: tokens[0].start, end: tokens[0].end, text: match[1] }];

	if (!isSymbol(tokens[1], '(')) {
		return edits;
	}

	const args: TokenRange[] = splitArguments(tokens, 1);
	const hasReplicaArguments: boolean = [args[0], args[1]].every(
		(range) => range !== undefined && range.end - range.start === 1 && tokens[range.start].kind === 'string',
	);

	if (hasReplicaArguments) {
		const firstKept: number = args[2]?.start ?? findClosingParenthesis(tokens, 1);

		edits.push({ start: tokens[1].end, end: tokens[firstKept].start, text: '' });
	}

	return edits;
}

function parseSettings(engineFull: string, tokens: SourceToken[]): Map<string, string> {
	const settings: Map<string, string> = new Map();
	let start: number = 0;

	while (start < tokens.length) {
		const comma: number = findAtTopLevel(tokens, start, tokens.length, (index) => isSymbol(tokens[index], ','));
		const end: number = comma < 0 ? tokens.length : comma;

		if (end - start > 2) {
			settings.set(tokens[start].value, engineFull.slice(tokens[start + 2].start, tokens[end - 1].end));
		}

		start = end + 1;
	}

	return settings;
}

function applyEdits(sql: string, edits: Edit[]): string {
	return [...edits]
		.sort((left, right) => right.start - left.start)
		.reduce((text: string, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), sql);
}
