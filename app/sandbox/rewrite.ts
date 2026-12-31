/**
 * Rewriting of ClickHouse definitions for the sandbox. The original text is kept as it is, except for the replaced
 * parts.
 *
 * `renameTables` replaces the names of tables wherever a query or an expression refers to them:
 *
 *   FROM|JOIN database.table [AS alias]. Without an alias, `AS table` is added, so that columns qualified by the table
 *   name still resolve
 *   FROM database.view(min = 1), a view with parameters. It is reported if the server hides the values
 *   [NOT] IN database.table, in(expression, database.table). setNames.ts removes the names of columns before
 *   database.table.column, which becomes table.column
 *   dictGet*('database.dictionary', ...), dictHas(...), dictIsIn(...), dictionary(...), joinGet*('database.table', ...)
 *
 * A name may also be an alias of a string. Then the name of the copy replaces the alias where it is used, and not the
 * string, because the query may also return it. A name that is computed is reported, and so are the functions that are called.
 *
 *   loop(database.table), mergeTreeIndex('database', 'table') and the like. The name of the copy is written as two strings,
 *   because loop does not take a full name as one string
 *
 * The name given to joinGet may also be an identifier and may lack its database, as ClickHouse keeps it as written.
 *
 * A name that lacks its database is left as it is, unless it is an argument of a function or a view with parameters. Then
 * it is in `database`, and for joinGet in the first of `joinGetDatabases` that has it, see references.ts. A dictionary that
 * is not there may come from the config of the server, so it is reported as `countries`, without a database. The names in the
 * query of a dictionary get the database first, from `addDefaultDatabase` in references.ts.
 *
 * `renameInLoadedTable` is for WHERE and EXPRESSION of a dictionary. ClickHouse writes the query around them itself, see
 * schema/definition.ts, so the copy cannot get an alias there. `orders.id > 1` gets the full name of the copy instead.
 *
 * `rewriteDictionary` gets the new EXPRESSION of each attribute, and removes the ones that it does not get. The copy may
 * load from a table with the columns of the dictionary itself, and then they are already computed.
 *
 * `composeLocalEngine` takes the engine of a table and drops its replication, storage settings and TTL, unless it must
 * stay.
 */
import type { ChTable } from '@/app/db/tables';
import type { ObjectDefinition } from '@/app/schema/definition';
import { contains, listDistinctCalls, type CalledFunction, type FunctionUse, type NameUse } from '@/app/schema/names';
import { resolveArgument } from '@/app/schema/references';
import { findBaseEngine, removeReplicaArguments } from '@/app/schema/rules/engines';
import { applyEdits, findFirstFrom, replaceRange, type Edit } from '@/app/schema/edits';
import { hasHiddenValues } from '@/app/schema/rules/functions';
import type { TableArgument } from '@/app/schema/rules/tableArguments';
import {
	quoteIdentifier,
	quoteString,
	textOf,
	type ColumnDefinition,
	type CreateStatement,
	type FunctionCall,
	type Identifier,
	type ListItem,
	type SourceRange,
	type TableName,
} from '@/app/schema/parser';

export type QualifiedName = {
	database: string;
	table: string;
};

export type RenameOptions = {
	renames: ReadonlyMap<string, QualifiedName>;
	database: string;
	joinGetDatabases: readonly [string, ...string[]];
	calls: readonly FunctionUse[];
};

export type NamedSql = {
	sql: string;
	names: readonly NameUse[];
	range?: SourceRange;
};

export type RenamedSql = {
	sql: string;
	references: string[];
	hiddenCalls: string[];
	tableFunctions: string[];
	computedNames: string[];
	functions: CalledFunction[];
};

export type ColumnListElement = {
	kind: 'column' | 'alias' | 'attribute' | 'constraint' | 'index' | 'projection';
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
	expressions: ReadonlyMap<string, string>;
};

type RenameRange = (range: SourceRange) => RenamedSql;

type FindProblem = (renamed: RenamedSql, element: ColumnListElement) => string | null;

type Renaming = {
	edits: Edit[];
	reference?: string;
	hiddenCall?: string;
	tableFunction?: string;
	computedName?: SourceRange;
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
	return createRenamer({ sql, names }, options, otherEdits)(range);
}

export function renameInLoadedTable(
	{ sql, names, range }: Required<NamedSql>,
	options: RenameOptions,
	tableMentions: readonly SourceRange[],
	copy: QualifiedName,
): RenamedSql {
	const mentioned: ReadonlySet<number> = new Set(tableMentions.map(({ start }) => start));

	return renameTables(
		{ sql, names: names.filter(({ node }) => contains(range, node) && !mentioned.has(node.start)), range },
		options,
		tableMentions.map((mention) => replaceRange(mention, quoteTable(copy))),
	);
}

function createRenamer(
	{ sql, names }: Omit<NamedSql, 'range'>,
	options: RenameOptions,
	otherEdits: readonly Edit[] = [],
): RenameRange {
	const readTables: Set<string> = new Set(
		names.flatMap((use) =>
			(use.kind === 'table' || use.kind === 'view-call') && use.node.database ? [nameOf(use.node)] : [],
		),
	);
	const sortedNames: NameUse[] = [...names].sort((left, right) => left.node.start - right.node.start);
	const nodes: SourceRange[] = sortedNames.map(({ node }) => node);

	return (range) => {
		const renamings: Renaming[] = sortedNames
			.slice(findFirstFrom(nodes, range.start), findFirstFrom(nodes, range.end))
			.filter(({ node }) => node.end <= range.end)
			.map((use) => renameUse(use, readTables, options));
		const collect = (find: (renaming: Renaming) => string | undefined): string[] => [
			...new Set(renamings.flatMap((renaming) => find(renaming) ?? [])),
		];

		return {
			sql: applyEdits(sql, [...otherEdits, ...renamings.flatMap(({ edits }) => edits)], range),
			references: collect(({ reference }) => reference),
			hiddenCalls: collect(({ hiddenCall }) => hiddenCall),
			tableFunctions: collect(({ tableFunction }) => tableFunction),
			computedNames: collect(({ computedName }) => computedName && textOf(sql, computedName)),
			functions: listDistinctCalls(options.calls.filter((call) => contains(range, call))),
		};
	};
}

export function composeColumnList(
	createCommand: string,
	{ statement, names }: Pick<ObjectDefinition, 'statement' | 'names'>,
	options: RenameOptions,
	findProblem: FindProblem,
): RenamedColumnList | null {
	const items: ListItem[] | undefined = statement?.columns?.items;

	if (!items) {
		return null;
	}

	const replaced: ReplacedElement[] = [];
	const rename: RenameRange = createRenamer({ sql: createCommand, names }, options);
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
	{ storage, names }: Pick<ObjectDefinition, 'storage' | 'names'>,
	options: RenameOptions,
	addedSettings: Readonly<Record<string, string>>,
	keepsTtl = false,
): LocalEngine {
	const engine: FunctionCall | null = storage?.engine ?? null;

	if (!storage || !engine) {
		return {
			name: engineName,
			sql: engineName,
			references: [],
			hiddenCalls: [],
			tableFunctions: [],
			computedNames: [],
			functions: [],
		};
	}

	const clauses = storage.clauses.filter(({ keyword }) => keepsTtl || keyword !== 'TTL');
	const parts: RenamedSql[] = clauses.map(createRenamer({ sql: createCommand, names }, options));
	const settings: Map<string, string> = new Map(
		(storage.settings?.settings ?? [])
			.filter(({ name }) => !storageSettings.has(name))
			.flatMap(({ name, value }) => (value ? [[name, textOf(createCommand, value)]] : [])),
	);

	Object.entries(addedSettings).forEach(([name, value]) => settings.set(name, value));

	const assignments: string = Array.from(settings, ([name, value]) => `${name} = ${value}`).join(', ');
	const { sql, ...found }: RenamedSql = joinParts(parts, ' ');
	const name: string = findBaseEngine(engine.name) ?? engine.name;
	const engineArguments: string = applyEdits(createCommand, removeReplicaArguments(engine), {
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
	{ name, source, expressions }: DictionaryRewrite,
): RenamedSql {
	const { dictionary, columns } = statement;
	const layout: RegExpMatchArray | null = dictionary?.layout?.name.match(ssdCacheRegex) ?? null;
	const edits: Edit[] = [
		replaceRange(statement.name, name),
		...(dictionary?.source ? [replaceRange(dictionary.source, source)] : []),
		...(dictionary?.lifetime ? [replaceRange(dictionary.lifetime, 'LIFETIME(0)')] : []),
		...(dictionary?.layout && layout
			? [replaceRange(dictionary.layout, `${layout[1] ?? ''}CACHE(SIZE_IN_CELLS ${cacheSize})`)]
			: []),
		...(columns?.items ?? [])
			.filter((item) => item.kind === 'column')
			.flatMap(({ name: attribute, modifiers }) => {
				const expression: string | undefined = expressions.get(attribute.text);

				return modifiers
					.filter(({ keyword }) => keyword === 'EXPRESSION')
					.map((modifier) =>
						replaceRange(modifier, expression === undefined ? '' : `EXPRESSION ${quoteString(expression)}`),
					);
			}),
	];

	return renameTables({ sql: createCommand, names }, options, edits);
}

function composeColumn(
	sql: string,
	column: ColumnDefinition,
	rename: RenameRange,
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
	const emptyValue: string = type ? `defaultValueOfTypeName(${quoteString(textOf(sql, type))})` : '';

	return [
		joinParts(
			kept.map((part) =>
				problem !== null && defaultValue && part.start === defaultValue.start
					? {
							sql: `${defaultValue.kind} ${emptyValue}`,
							references: [],
							hiddenCalls: [],
							tableFunctions: [],
							computedNames: [],
							functions: [],
						}
					: rename(part),
			),
			' ',
		),
	];
}

function renameUse(use: NameUse, readTables: ReadonlySet<string>, options: RenameOptions): Renaming {
	switch (use.kind) {
		case 'table':
			return renameTable(use.node, use.alias !== null, options);
		case 'table-function':
			return { edits: [], tableFunction: use.node.name };
		case 'view-call':
			return renameViewCall(use, options);
		case 'set':
			return renameSet(use, options);
		case 'column':
			return renameQualifier(use.node, readTables, options);
		case 'join-table':
			return renameJoinTable(use.node, options);
		case 'function-table':
			return renameFunctionTable(use.node, options);
		case 'other-argument':
			return { edits: [] };
		case 'computed-name':
			return { edits: [], computedName: use.node };
		default:
			return renameDictionary(use.node, options);
	}
}

function renameTable(node: TableName, hasAlias: boolean, { renames }: RenameOptions): Renaming {
	if (!node.database) {
		return { edits: [] };
	}

	const reference: string = nameOf(node);
	const renamed: QualifiedName | undefined = renames.get(reference);
	const alias: string = hasAlias ? '' : ` AS ${quoteIdentifier(node.table.text)}`;

	return { edits: renamed ? [replaceRange(node, `${quoteTable(renamed)}${alias}`)] : [], reference };
}

function renameViewCall(
	{ node, call, alias }: NameUse & { kind: 'view-call' },
	{ renames, database }: RenameOptions,
): Renaming {
	const reference = `${node.database?.text ?? database}.${node.table.text}`;
	const renamed: QualifiedName | undefined = renames.get(reference);
	const aliasEdit: Edit[] = alias
		? []
		: [{ start: call.end, end: call.end, text: ` AS ${quoteIdentifier(node.table.text)}` }];

	return {
		edits: renamed ? [replaceRange(node, quoteTable(renamed)), ...aliasEdit] : [],
		reference,
		hiddenCall: hasHiddenValues(call) ? reference : undefined,
	};
}

function renameFunctionTable(node: TableArgument, { renames, database }: RenameOptions): Renaming {
	const reference: string = resolveArgument(node, database);
	const renamed: QualifiedName | undefined = renames.get(reference);

	return {
		edits: renamed ? [replaceRange(node, [renamed.database, renamed.table].map(quoteString).join(', '))] : [],
		reference,
	};
}

function renameSet({ node }: NameUse & { kind: 'set' }, { renames }: RenameOptions): Renaming {
	const [{ text: first }, second] = node.parts;

	if (!second) {
		return { edits: [] };
	}

	const reference = `${first}.${second.text}`;
	const renamed: QualifiedName | undefined = renames.get(reference);

	return { edits: renamed ? [replaceRange(node, quoteTable(renamed))] : [], reference };
}

function renameQualifier(
	{ parts: [database, table] }: Identifier,
	readTables: ReadonlySet<string>,
	{ renames }: RenameOptions,
): Renaming {
	const name = `${database.text}.${table?.text}`;

	return {
		edits:
			table && renames.has(name) && readTables.has(name)
				? [{ start: database.start, end: table.end, text: quoteIdentifier(table.text) }]
				: [],
	};
}

function renameJoinTable(node: TableArgument, { renames, joinGetDatabases }: RenameOptions): Renaming {
	const candidates: string[] = joinGetDatabases.map((database) => resolveArgument(node, database));

	return renameArgument(node, candidates.find((candidate) => renames.has(candidate)) ?? candidates[0], renames);
}

function renameDictionary(node: TableArgument, { renames, database }: RenameOptions): Renaming {
	const name: string = resolveArgument(node, database);

	const isUnknown: boolean = node.database === null && !renames.has(name);

	return renameArgument(node, isUnknown ? `${node.table}` : name, renames);
}

function renameArgument(node: SourceRange, reference: string, renames: RenameOptions['renames']): Renaming {
	const renamed: QualifiedName | undefined = renames.get(reference);

	return {
		edits: renamed ? [replaceRange(node, quoteString(`${renamed.database}.${renamed.table}`))] : [],
		reference,
	};
}

export function joinParts(parts: readonly RenamedSql[], separator: string): RenamedSql {
	const unite = (list: (part: RenamedSql) => string[]): string[] => [...new Set(parts.flatMap(list))];

	return {
		sql: parts.map(({ sql }) => sql).join(separator),
		references: unite(({ references }) => references),
		hiddenCalls: unite(({ hiddenCalls }) => hiddenCalls),
		tableFunctions: unite(({ tableFunctions }) => tableFunctions),
		computedNames: unite(({ computedNames }) => computedNames),
		functions: listDistinctCalls(parts.flatMap(({ functions }) => functions)),
	};
}

function nameOf({ database, table }: TableName): string {
	return `${database?.text}.${table.text}`;
}
