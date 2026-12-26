/**
 * Rewriting of ClickHouse definitions for the sandbox. The original text is kept as it is, except for the replaced
 * parts.
 *
 * `renameTables` replaces the names of tables wherever a query or an expression refers to them:
 *
 *   FROM|JOIN database.table [AS alias]. Without an alias, `AS table` is added, so that columns qualified by the table
 *   name still resolve
 *   [NOT] IN database.table, in(expression, database.table), where a column of the same shape is left alone
 *   database.table.column, which becomes table.column
 *   dictGet*('database.dictionary', ...), dictHas(...), dictIsIn(...), dictionary(...), joinGet*('database.table', ...)
 *
 * The name given to joinGet may also be an identifier and may lack its database, as ClickHouse keeps it as written.
 *
 * A name that stands for a table and lacks its database is reported as bare, unless it is a column, an alias or a
 * common table expression.
 *
 * `composeLocalEngine` takes the engine of a table and drops its replication, TTL and storage settings.
 */
import type { ChTable } from '@/app/db/tables';
import type { ChDefinition } from '@/app/schema/ChDefinition';
import { findBaseEngine } from '@/app/schema/ChCanonical';
import type { NameUse } from '@/app/schema/ChNames';
import { applyEdits, type Edit } from '@/app/schema/edits';
import {
	quoteIdentifier,
	quoteString,
	type ColumnDefinition,
	type CreateStatement,
	type FunctionCall,
	type Identifier,
	type ListItem,
	type SourceRange,
	type StringLiteral,
	type TableName,
} from '@/app/schema/parser';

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

export type NamedSql = {
	sql: string;
	names: readonly NameUse[];
	range?: SourceRange;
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

export type RenamedColumnList = RenamedSql & {
	replaced: ReplacedElement[];
};

export type LocalEngine = RenamedSql & {
	name: string;
};

export type DictionaryRewrite = {
	name: string;
	source: string;
};

type FindProblem = (renamed: RenamedSql, element: ColumnListElement) => string | null;

type Renaming = {
	edits: Edit[];
	reference?: string;
	tableFunction?: string;
	bareName?: string;
};

export const storageSettings: ReadonlySet<string> = new Set(['storage_policy', 'disk', 'table_disk']);
const isolatedKinds: ReadonlySet<ListItem['kind']> = new Set<ListItem['kind']>(['constraint', 'index', 'projection']);
const ssdCacheRegex = /^(COMPLEX_KEY_)?SSD_CACHE$/i;
const cacheSize = 1000000;

export function quoteTable({ database, table }: QualifiedName): string {
	return `${quoteIdentifier(database)}.${quoteIdentifier(table)}`;
}

export function renameTables(
	{ sql, names, range = { start: 0, end: sql.length } }: NamedSql,
	options: RenameOptions,
	otherEdits: readonly Edit[] = [],
): RenamedSql {
	const readTables: Set<string> = new Set(
		names.flatMap((use) => (use.kind === 'table' && use.node.database ? [nameOf(use.node)] : [])),
	);
	const renamings: Renaming[] = names
		.filter(({ node }) => node.start >= range.start && node.end <= range.end)
		.map((use) => renameUse(use, readTables, options));
	const collect = (find: (renaming: Renaming) => string | undefined): string[] => [
		...new Set(renamings.flatMap((renaming) => find(renaming) ?? [])),
	];

	return {
		sql: applyEdits(sql, [...otherEdits, ...renamings.flatMap(({ edits }) => edits)], range),
		references: collect(({ reference }) => reference),
		tableFunctions: collect(({ tableFunction }) => tableFunction),
		bareNames: collect(({ bareName }) => bareName),
	};
}

export function composeColumnList(
	createCommand: string,
	{ statement, names }: Pick<ChDefinition, 'statement' | 'names'>,
	options: RenameOptions,
	findProblem: FindProblem,
): RenamedColumnList | null {
	const items: ListItem[] | undefined = statement?.columns?.items;

	if (!items) {
		return null;
	}

	const replaced: ReplacedElement[] = [];
	const rename = (range: SourceRange): RenamedSql => renameTables({ sql: createCommand, names, range }, options);
	const parts: RenamedSql[] = items.flatMap((item): RenamedSql[] => {
		if (item.kind === 'column') {
			return composeColumn(createCommand, item, rename, (renamed, element) => {
				const problem: string | null = findProblem(renamed, element);

				if (problem !== null) {
					replaced.push({ ...element, problem });
				}

				return problem;
			});
		}

		const renamed: RenamedSql = rename(item);
		const element: ColumnListElement | null =
			isolatedKinds.has(item.kind) && item.name
				? { kind: item.kind as ColumnListElement['kind'], name: item.name.text }
				: null;
		const problem: string | null = element && findProblem(renamed, element);

		if (element && problem !== null) {
			replaced.push({ ...element, problem });

			return [];
		}

		return [renamed];
	});

	return { ...joinParts(parts, ', '), replaced };
}

export function composeLocalEngine(
	{ engine: engineName, createCommand }: Pick<ChTable, 'engine' | 'createCommand'>,
	{ storage, names }: Pick<ChDefinition, 'storage' | 'names'>,
	options: RenameOptions,
	addedSettings: Readonly<Record<string, string>>,
): LocalEngine {
	const engine: FunctionCall | null = storage?.engine ?? null;

	if (!storage || !engine) {
		return { name: engineName, sql: engineName, references: [], tableFunctions: [], bareNames: [] };
	}

	const clauses = storage.clauses.filter(({ keyword }) => keyword !== 'TTL');
	const parts: RenamedSql[] = clauses.map((range) => renameTables({ sql: createCommand, names, range }, options));
	const settings: Map<string, string> = new Map(
		(storage.settings?.settings ?? [])
			.filter(({ name }) => !storageSettings.has(name))
			.flatMap(({ name, value }) => (value ? [[name, createCommand.slice(value.start, value.end)]] : [])),
	);

	Object.entries(addedSettings).forEach(([name, value]) => settings.set(name, value));

	const assignments: string = Array.from(settings, ([name, value]) => `${name} = ${value}`).join(', ');
	const { sql, ...found }: RenamedSql = joinParts(parts, ' ');
	const name: string = findBaseEngine(engine.name) ?? engine.name;
	const engineArguments: string = applyEdits(createCommand, removeReplication(engine), {
		start: engine.nameRange.end,
		end: engine.end,
	});

	return {
		...found,
		name,
		sql: [`${name}${engineArguments}`, sql, assignments && `SETTINGS ${assignments}`].filter(Boolean).join(' '),
	};
}

export function rewriteDictionary(
	createCommand: string,
	{ statement, names }: { statement: CreateStatement; names: readonly NameUse[] },
	options: RenameOptions,
	{ name, source }: DictionaryRewrite,
): RenamedSql {
	const { dictionary } = statement;
	const layout: RegExpMatchArray | null = dictionary?.layout?.name.match(ssdCacheRegex) ?? null;
	const edits: Edit[] = [
		{ ...rangeOf(statement.name), text: name },
		...(dictionary?.source ? [{ ...rangeOf(dictionary.source), text: source }] : []),
		...(dictionary?.lifetime ? [{ ...rangeOf(dictionary.lifetime), text: 'LIFETIME(0)' }] : []),
		...(dictionary?.layout && layout
			? [{ ...rangeOf(dictionary.layout), text: `${layout[1] ?? ''}CACHE(SIZE_IN_CELLS ${cacheSize})` }]
			: []),
	];

	return renameTables({ sql: createCommand, names }, options, edits);
}

function composeColumn(
	sql: string,
	column: ColumnDefinition,
	rename: (range: SourceRange) => RenamedSql,
	findProblem: FindProblem,
): RenamedSql[] {
	const { name, type, default: defaultValue, modifiers } = column;
	const expression: SourceRange | null = defaultValue?.expression ?? null;
	const kept: SourceRange[] = [name, ...(type ? [type] : []), ...(defaultValue ? [defaultValue] : []), ...modifiers]
		.filter((part) => !('keyword' in part && part.keyword === 'TTL'))
		.sort((a, b) => a.start - b.start);
	const problem: string | null =
		defaultValue && expression
			? findProblem(rename(expression), { kind: defaultValue.kind === 'ALIAS' ? 'alias' : 'column', name: name.text })
			: null;
	const emptyValue: string = type ? `defaultValueOfTypeName(${quoteString(sql.slice(type.start, type.end))})` : '';

	return [
		joinParts(
			kept.map((part) =>
				problem !== null && defaultValue && part.start === defaultValue.start
					? { sql: `${defaultValue.kind} ${emptyValue}`, references: [], tableFunctions: [], bareNames: [] }
					: rename(part),
			),
			' ',
		),
	];
}

function renameUse(use: NameUse, readTables: ReadonlySet<string>, options: RenameOptions): Renaming {
	switch (use.kind) {
		case 'table':
			return renameTable(use.node, use.alias !== null, use.isCommonTable, options);
		case 'table-function':
			return { edits: [], tableFunction: use.node.name };
		case 'set':
			return renameSet(use, options);
		case 'column':
			return renameQualifier(use.node, readTables, options);
		case 'join-table':
			return renameJoinTable(use.node, options);
		default:
			return renameDictionary(use.node, options);
	}
}

function renameTable(node: TableName, hasAlias: boolean, isCommonTable: boolean, { renames }: RenameOptions): Renaming {
	if (!node.database) {
		return isCommonTable ? { edits: [] } : { edits: [], bareName: node.table.text };
	}

	const reference: string = nameOf(node);
	const renamed: QualifiedName | undefined = renames.get(reference);
	const alias: string = hasAlias ? '' : ` AS ${quoteIdentifier(node.table.text)}`;

	return { edits: renamed ? [{ ...rangeOf(node), text: `${quoteTable(renamed)}${alias}` }] : [], reference };
}

function renameSet(
	{ node, isCommonTable, mayBeColumn }: NameUse & { kind: 'set' },
	{ renames, columnNames }: RenameOptions,
): Renaming {
	const [{ text: first }, second] = node.parts;

	if (!second) {
		return isCommonTable || mayBeColumn || columnNames.has(first) ? { edits: [] } : { edits: [], bareName: first };
	}

	const reference: string = `${first}.${second.text}`;
	const renamed: QualifiedName | undefined = renames.get(reference);

	if (!renamed) {
		return mayBeColumn || columnNames.has(first) || columnNames.has(reference)
			? { edits: [] }
			: { edits: [], reference };
	}

	return { edits: [{ ...rangeOf(node), text: quoteTable(renamed) }], reference };
}

function renameQualifier(
	{ parts: [database, table] }: Identifier,
	readTables: ReadonlySet<string>,
	{ renames }: RenameOptions,
): Renaming {
	const name: string = `${database.text}.${table?.text}`;

	return {
		edits:
			table && renames.has(name) && readTables.has(name)
				? [{ start: database.start, end: table.end, text: quoteIdentifier(table.text) }]
				: [],
	};
}

function renameJoinTable(
	node: StringLiteral | Identifier,
	{ renames, defaultDatabase, otherJoinGetDatabases = [] }: RenameOptions,
): Renaming {
	const name: string = textOf(node);

	if (name.includes('.')) {
		return renameArgument(node, name, renames);
	}

	const candidates: string[] = [defaultDatabase, ...otherJoinGetDatabases].map((database) => `${database}.${name}`);

	return {
		...renameArgument(node, candidates.find((candidate) => renames.has(candidate)) ?? candidates[0], renames),
		bareName: name,
	};
}

function renameDictionary(node: StringLiteral | Identifier, { renames, defaultDatabase }: RenameOptions): Renaming {
	const name: string = textOf(node);

	if (name.includes('.')) {
		return renameArgument(node, name, renames);
	}

	const qualified: string = `${defaultDatabase}.${name}`;

	return {
		...(node.kind === 'string' && renames.has(qualified) ? renameArgument(node, qualified, renames) : { edits: [] }),
		bareName: name,
	};
}

function renameArgument(node: SourceRange, reference: string, renames: RenameOptions['renames']): Renaming {
	const renamed: QualifiedName | undefined = renames.get(reference);

	return {
		edits: renamed ? [{ ...rangeOf(node), text: quoteString(`${renamed.database}.${renamed.table}`) }] : [],
		reference,
	};
}

function removeReplication(engine: FunctionCall): Edit[] {
	const baseEngine: string | null = findBaseEngine(engine.name);
	const [path, replica, next] = engine.arguments ?? [];

	if (baseEngine === null) {
		return [];
	}

	const hasReplicaArguments: boolean = path?.kind === 'string' && replica?.kind === 'string';

	return [
		{ ...rangeOf(engine.nameRange), text: baseEngine },
		...(hasReplicaArguments ? [{ start: path.start, end: next?.start ?? engine.end - 1, text: '' }] : []),
	];
}

function joinParts(parts: readonly RenamedSql[], separator: string): RenamedSql {
	const unite = (list: (part: RenamedSql) => string[]): string[] => [...new Set(parts.flatMap(list))];

	return {
		sql: parts.map(({ sql }) => sql).join(separator),
		references: unite(({ references }) => references),
		tableFunctions: unite(({ tableFunctions }) => tableFunctions),
		bareNames: unite(({ bareNames }) => bareNames),
	};
}

function nameOf({ database, table }: TableName): string {
	return `${database?.text}.${table.text}`;
}

function textOf(node: StringLiteral | Identifier): string {
	return node.kind === 'string' ? node.value : node.parts.map(({ text }) => text).join('.');
}

function rangeOf({ start, end }: SourceRange): SourceRange {
	return { start, end };
}
