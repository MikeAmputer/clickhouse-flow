/**
 * Rewriting of ClickHouse DDL for the sandbox. The original text is kept as it is, except for the replaced parts.
 *
 * `renameTables` replaces the names of tables wherever a query or an expression refers to them:
 *
 *   FROM|JOIN database.table [AS alias], also in comma lists and subqueries. Without an alias, `AS table` is added,
 *   so that columns qualified by the table name still resolve
 *   [NOT] IN database.table, [NOT] IN (database.table), where a column of the same shape is left alone
 *   in|notIn|globalIn|nullIn|...(expression, database.table), the same operators written as functions
 *   database.table.column, which becomes table.column
 *   dictGet*('database.dictionary', ...), dictHas(...), dictIsIn(...), dictionary(...), joinGet*('database.table', ...)
 *
 * The name given to joinGet may also be an identifier and may lack its database, as ClickHouse keeps it as written.
 *
 * JOIN is read as a keyword only after the FROM of its query, so that a column named `join` stays a column.
 *
 * A query may start with FROM, before SELECT or without it, so every FROM starts a table list, except in
 * IS [NOT] DISTINCT FROM, in ORDER BY ... WITH FILL FROM and in extract(), substring(), trim() and overlay().
 *
 * Comments are skipped. A name that stands for a table and lacks its database is reported as bare, unless it is a
 * column, an alias or a common table expression.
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
	expressionKeywords,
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
	tableElements,
	tokenize,
	type SourceToken,
	type TokenRange,
} from '@/app/schema/ChDdl';
import { blankComments } from '@/app/schema/ChQuoting';

export type QualifiedName = {
	database: string;
	table: string;
};

export type RenameOptions = {
	renames: ReadonlyMap<string, QualifiedName>;
	defaultDatabase: string;
	otherJoinGetDatabases?: readonly string[];
	columnNames: ReadonlySet<string>;
};

export type RenamedSql = {
	sql: string;
	references: string[];
	tableFunctions: string[];
	bareNames: string[];
};

export type ColumnListElement = {
	kind: 'column' | 'alias' | 'constraint' | 'index' | 'projection';
	name: string;
};

export type ReplacedElement = ColumnListElement & {
	problem: string;
};

export type IsolatedColumnList = {
	sql: string;
	replaced: ReplacedElement[];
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
	takesFromOperand: boolean;
	hasFrom: boolean;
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
const columnExpectedAfter: ReadonlySet<string> = new Set([
	'AND',
	'BY',
	'HAVING',
	'NOT',
	'ON',
	'OR',
	'PREWHERE',
	'QUALIFY',
	'USING',
	'WHERE',
]);
const fromOperandFunctions: ReadonlySet<string> = new Set(['extract', 'overlay', 'substring', 'trim']);
const inFunctionRegex =
	/^(?:in|notIn|nullIn|notNullIn|globalIn|globalNotIn|globalNullIn|globalNotNullIn)(?:IgnoreSet)?$/;
const literalWords: ReadonlySet<string> = new Set(['FALSE', 'INF', 'NAN', 'NULL', 'TRUE']);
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

export function renameTables(sql: string, options: RenameOptions): RenamedSql {
	const { renames, defaultDatabase, otherJoinGetDatabases = [], columnNames } = options;
	const tokens: SourceToken[] = tokenize(blankComments(sql));
	const aliases: Set<string> = findAliases(tokens);
	const references: Set<string> = new Set();
	const tableFunctions: Set<string> = new Set();
	const bareNames: Set<string> = new Set();
	const edits: Edit[] = [];
	const scopes: QueryScope[] = [{ takesFromOperand: false, hasFrom: false, inFromList: false, expectsTable: false }];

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

	const reportBareSet = (index: number): void => {
		const token: SourceToken | undefined = tokens[index];

		if (!token || !isName(token) || isSymbol(tokens[index + 1], '.') || isSymbol(tokens[index + 1], '(')) {
			return;
		}

		const isLiteral: boolean =
			token.kind === 'word' && (literalWords.has(token.value.toUpperCase()) || /^\p{N}/u.test(token.value));
		const isKnown: boolean =
			columnNames.has(token.value) || aliases.has(token.value) || isCommonTableExpression(tokens, index);

		if (!isLiteral && !isKnown) {
			bareNames.add(token.value);
		}
	};

	const renameInOperand = (index: number): void => {
		const parenthesized: boolean = isSymbol(tokens[index + 1], '(') && isSymbol(tokens[index + 5], ')');
		const start: number = parenthesized ? index + 2 : index + 1;

		if (isSymbol(tokens[index + 1], '(') && isSymbol(tokens[index + 3], ')')) {
			reportBareSet(index + 2);
		} else {
			reportBareSet(index + 1);
		}

		if (!isTableName(tokens, start) || isSymbol(tokens[start + 3], '.') || isSymbol(tokens[start + 3], '(')) {
			return;
		}

		renameSet(start);
	};

	const renameInArgument = (index: number): void => {
		const args: TokenRange[] = splitArguments(tokens, index + 1);
		const set: TokenRange | undefined = args[1];

		if (args.length !== 2 || !set) {
			return;
		}

		if (set.end - set.start === 1) {
			reportBareSet(set.start);
		} else if (set.end - set.start === 3 && isTableName(tokens, set.start)) {
			renameSet(set.start);
		}
	};

	const renameSet = (start: number): void => {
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

		const isJoinGet: boolean = tokens[index].value.startsWith('joinGet');
		let name: string;

		if (length === 1 && (argument.kind === 'string' || isName(argument)) && !argument.value.includes('.')) {
			bareNames.add(argument.value);
		}

		if (length === 1 && (argument.kind === 'string' || (isJoinGet && isName(argument)))) {
			const isQualified: boolean = argument.value.includes('.');

			name = isQualified ? argument.value : `${defaultDatabase}.${argument.value}`;

			if (!isQualified && !isJoinGet && !renames.has(name)) {
				return;
			}

			if (!isQualified && isJoinGet && !renames.has(name)) {
				const other: string | undefined = otherJoinGetDatabases.find((database) =>
					renames.has(`${database}.${argument.value}`),
				);

				name = other === undefined ? name : `${other}.${argument.value}`;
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
			scopes.push({
				takesFromOperand: fromOperandFunctions.has(tokens[index - 1]?.value.toLowerCase() ?? ''),
				hasFrom: scope.expectsTable,
				inFromList: scope.expectsTable,
				expectsTable: scope.expectsTable,
			});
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
			} else if (isCall && inFunctionRegex.test(token.value)) {
				renameInArgument(index);
			}

			if (scope.expectsTable && !['FROM', 'SELECT', 'WITH'].some((word) => isWord(token, word))) {
				scope.expectsTable = false;

				if (isCall) {
					tableFunctions.add(token.value);
				} else if (isTableName(tokens, index)) {
					renameTable(index, true);
					index += 2;
				} else if (!isCommonTableExpression(tokens, index)) {
					bareNames.add(token.value);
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
		bareNames: Array.from(bareNames),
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

export function isolateColumnList(
	columnList: string,
	findProblem: (expression: string, element: ColumnListElement) => string | null,
): IsolatedColumnList {
	const list: string = `(${columnList})`;
	const tokens: SourceToken[] = tokenize(list);
	const replaced: ReplacedElement[] = [];

	const elements: string[] = splitArguments(tokens, 0).flatMap((range): string[] => {
		const definition: SourceToken[] = tokens.slice(range.start, range.end);
		const text = (start: number, end: number): string => list.slice(definition[start].start, definition[end - 1].end);
		const whole: string = text(0, definition.length);
		const first: SourceToken = definition[0];
		const isTableElement: boolean = first.kind === 'word' && tableElements.has(first.value);
		const keyword: number = isTableElement
			? 1
			: findAtTopLevel(
					definition,
					1,
					definition.length,
					(index) => definition[index].kind === 'word' && expressionKeywords.has(definition[index].value),
				);

		if (keyword < 0 || keyword === definition.length - 1) {
			return [whole];
		}

		const next: number = isTableElement
			? -1
			: findAtTopLevel(definition, keyword + 1, definition.length, (index) => isColumnOptionAt(definition, index));
		const end: number = next < 0 ? definition.length : next;
		const element: ColumnListElement = isTableElement
			? { kind: first.value.toLowerCase() as ColumnListElement['kind'], name: definition[1].value }
			: { kind: isWord(definition[keyword], 'ALIAS') ? 'alias' : 'column', name: first.value };
		const problem: string | null = findProblem(text(keyword + 1, end), element);

		if (problem === null) {
			return [whole];
		}

		replaced.push({ ...element, problem });

		if (isTableElement) {
			return [];
		}

		const emptyValue: string = `defaultValueOfTypeName(${quoteString(text(1, keyword))})`;
		const options: string = list.slice(definition[end - 1].end, definition[definition.length - 1].end);

		return [`${text(0, keyword + 1)} ${emptyValue}${options}`];
	});

	return { sql: replaced.length > 0 ? elements.join(', ') : columnList, replaced };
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
		scope.hasFrom = false;
		scope.inFromList = false;
		scope.expectsTable = false;
	} else if (word === 'FROM' && !scope.takesFromOperand && !isFromOperand(tokens, index)) {
		scope.hasFrom = true;
		scope.inFromList = true;
		scope.expectsTable = true;
	} else if (word === 'JOIN' && scope.hasFrom && !isColumnPosition(tokens, index)) {
		const isTableJoin: boolean = !isWord(tokens[index - 1], 'ARRAY') || isWord(tokens[index - 2], 'AS');

		scope.inFromList = isTableJoin;
		scope.expectsTable = isTableJoin;
	} else if (fromListEndWords.has(word)) {
		scope.inFromList = false;
		scope.expectsTable = false;
	}
}

function isColumnPosition(tokens: SourceToken[], index: number): boolean {
	const previous: SourceToken = tokens[index - 1];

	if (previous.kind === 'symbol') {
		return !isSymbol(previous, ')') && !isSymbol(previous, ']');
	}

	return (
		previous.kind === 'word' &&
		columnExpectedAfter.has(previous.value.toUpperCase()) &&
		!isSymbol(tokens[index - 2], '.')
	);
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

function isCommonTableExpression(tokens: SourceToken[], index: number): boolean {
	const name: string = tokens[index].value;

	return tokens.slice(0, index).some((token, declaration) => {
		const isDeclaration: boolean =
			token.value === name &&
			isWord(tokens[declaration + 1], 'AS') &&
			isSymbol(tokens[declaration + 2], '(') &&
			(isWord(tokens[declaration - 1], 'WITH') || isSymbol(tokens[declaration - 1], ','));

		return (
			isDeclaration &&
			index > findClosingParenthesis(tokens, declaration + 2) &&
			index < findScopeEnd(tokens, declaration)
		);
	});
}

function findScopeEnd(tokens: SourceToken[], index: number): number {
	let depth: number = 0;

	for (let current = index; current < tokens.length; current++) {
		if (isSymbol(tokens[current], '(')) {
			depth++;
		} else if (isSymbol(tokens[current], ')') && --depth < 0) {
			return current;
		}
	}

	return tokens.length;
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
