/**
 * ObjectDefinition is what one CREATE statement means for ch-flow. The parser returns a syntax tree, which says how the
 * statement is written. ObjectDefinition keeps that tree and adds answers to the questions that features ask:
 *
 *   statement         the syntax tree itself, null if the parser could not read the statement
 *   names             every name in the statement that may belong to another object. references.ts resolves them
 *   storage           engine, keys, TTL and settings of a table
 *   refresh           when a refreshable materialized view runs, and what it waits for
 *   viewTarget        table after TO, where a materialized view writes. Null if the view has an inner table
 *   triggerTable      table whose inserts run a materialized view. Null for a refreshable one, see triggerTable.ts
 *   distributed       cluster and local table of ENGINE = Distributed('cluster', 'database', 'table', ...)
 *   bufferTarget      table that ENGINE = Buffer('database', 'table', ...) writes to
 *   dictionarySource  the dictionary of ENGINE = Dictionary('database.name'), or the TABLE that a dictionary loads
 *   mayBeInConfig     true if that dictionary has no database, so it may come from the config of the server
 *   lookup            columns that dictGet() and joinGet() read without naming them. `keys` are the PRIMARY KEY and the RANGE of
 *                     a dictionary, or `id` in ENGINE = Join(ANY, LEFT, id). `parents` are HIERARCHICAL attributes
 *   loading           how a dictionary loads its data: SOURCE(...), LAYOUT(...) and LIFETIME(...). `query` is the query that
 *                     ClickHouse runs for it
 *   projections       projections of a table, as text
 *   parameters        parameters of a view: {since:Date} is a parameter named since of the type Date
 *   computedNames     expressions that give the name of a dictionary or a table: concat('shop', '.countries'). The name
 *                     is known only when the query runs, so there is no link to that table
 *   unreadable        parts of the statement that the parser could not read, usually none
 *
 * For example, CREATE TABLE shop.orders (...) ENGINE = Distributed('main', '', 'orders_local') gives
 * distributed = { cluster: 'main', localTable: 'shop.orders_local' }.
 *
 * ClickHouse rules for a missing database or table:
 *
 *   Distributed, Buffer, Dictionary     the database of the object itself
 *   Buffer with an empty table          no target, the rows are dropped
 *   SOURCE(CLICKHOUSE(TABLE 'name'))    the database of the dictionary, unless DB is given
 *   SOURCE(CLICKHOUSE(QUERY '...'))     the default database of the server, even if DB is given. The same in WHERE '...'
 *                                       and in EXPRESSION of an attribute
 *
 * For a dictionary with a TABLE, ClickHouse writes the query itself (src/Dictionaries/ExternalQueryBuilder.cpp):
 *
 *   id UInt64, big UInt64 EXPRESSION amount * 2 ... TABLE 'orders' WHERE 'big > 5'
 *   SELECT `id`, (amount * 2) AS `big` FROM `shop`.`orders` WHERE big > 5
 *
 * So `big` in WHERE is the attribute. `query` has the same text, and `expressions` and `condition` are the ranges in it.
 * EXPRESSION may be a string with SQL in it, and ClickHouse ignores it if there is a QUERY.
 */
import type { ChTable } from '@/app/db/tables';
import {
	parseCreate,
	parseEngineDefinition,
	parseSelectQuery,
	quoteIdentifier,
	textOf,
	type ColumnDefinition,
	type CreateStatement,
	type ColumnModifier,
	type DictionaryDefinition,
	type Expression,
	type FunctionCall,
	type KeyValue,
	type ListItem,
	type Parsed,
	type Query,
	type Setting,
	type SourceRange,
	type Storage,
	type TableName,
} from './parser';
import { findQueryNames, findStatementNames, type NameUse } from './names';
import { resolveArgument } from './references';
import { readRefreshStrategy, type RefreshStrategy } from './refresh';
import { readEngineLink, readJoinKeys, type EngineLink } from './rules/engines';
import type { LookupRole } from './rules/functions';
import { findTriggerTable } from './triggerTable';

export type Projection = {
	name: string;
	query: string;
	options: string;
};

export type ViewParameter = {
	name: string;
	type: string;
};

export type SourceParameter = {
	name: string;
	value: string;
	text: string;
};

export type DictionaryLifetime = {
	min: number;
	max: number;
};

export type AttributeExpression = {
	attribute: string;
	original: Expression;
	range: SourceRange;
};

export type LoadingQuery = {
	text: string;
	tree: Query | null;
	names: NameUse[];
	expressions: AttributeExpression[];
	condition: SourceRange | null;
};

export type DictionaryLoading = {
	sourceType: string | null;
	parameters: SourceParameter[];
	table: string | null;
	query: LoadingQuery | null;
	unreadable: string[];
	isRemote: boolean;
	layout: string | null;
	lifetime: DictionaryLifetime | null;
};

export type LookupColumns = {
	keys: string[];
	parents: string[];
};

export type ObjectDefinition = {
	statement: CreateStatement | null;
	names: NameUse[];
	storage: Storage | null;
	refresh: RefreshStrategy | null;
	viewTarget: string | null;
	triggerTable: string | null;
	distributed: { cluster: string; localTable: string } | null;
	bufferTarget: string | null;
	loading: DictionaryLoading | null;
	dictionarySource: string | null;
	mayBeInConfig: boolean;
	lookup: LookupColumns | null;
	projections: Projection[];
	parameters: ViewParameter[];
	computedNames: string[];
	unreadable: string[];
};

type ComposedQuery = Omit<LoadingQuery, 'tree' | 'names'>;

export type DefinitionText = Pick<ChTable, 'database' | 'createCommand'>;

const loopbackHostRegex = /^(?:localhost|127(?:\.\d+){3}|::1)$/i;

export function listUnreadable({ unreadable, loading }: ObjectDefinition): string[] {
	return [...unreadable, ...(loading?.unreadable ?? [])];
}

export function readLookupRole(lookup: LookupColumns | null, column: string): LookupRole | null {
	if (lookup?.keys.includes(column)) {
		return 'key';
	}

	return lookup?.parents.includes(column) ? 'parent' : null;
}

export function readEngineSettings(engineFull: string): Map<string, string> {
	const settings: Setting[] = parseEngineDefinition(engineFull)?.value.settings?.settings ?? [];

	return new Map(settings.flatMap(({ name, value }) => (value ? [[name, textOf(engineFull, value)]] : [])));
}

export function withPlainEngineName(engineFull: string): string {
	const engine: FunctionCall | null = parseEngineDefinition(engineFull)?.value.engine ?? null;

	return engine ? `${engine.name}${engineFull.slice(engine.nameRange.end)}` : engineFull;
}

export function readDefinition({ database, createCommand }: DefinitionText): ObjectDefinition {
	const parsed: Parsed<CreateStatement> | null = parseCreate(createCommand);
	const statement: CreateStatement | null = parsed?.value ?? null;
	const target: TableName | null = statement?.target ?? null;
	const storage: Storage | null = statement?.kind === 'table' ? statement.storage : null;
	const engine: FunctionCall | null = storage?.engine ?? null;
	const names: NameUse[] = statement ? findStatementNames(statement) : [];
	const loading: DictionaryLoading | null = readLoading(statement, createCommand, database);
	const link: EngineLink | null = engine && readEngineLink(engine);
	const linkedTable: string | null = link?.table.table
		? resolveArgument({ ...link.table, database: link.table.database || null }, database)
		: null;

	return {
		statement,
		names,
		storage,
		refresh: statement?.refresh ? readRefreshStrategy(statement.refresh, database) : null,
		viewTarget: target ? `${target.database?.text ?? database}.${target.table.text}` : null,
		triggerTable:
			statement?.kind === 'materialized-view' && !statement.refresh && statement.query
				? findTriggerTable(statement.query, database)
				: null,
		distributed:
			link?.kind === 'distributed' && link.cluster && linkedTable
				? { cluster: link.cluster, localTable: linkedTable }
				: null,
		bufferTarget: link?.kind === 'buffer' ? linkedTable : null,
		loading,
		dictionarySource: link?.kind === 'dictionary' ? linkedTable : (loading?.table ?? null),
		mayBeInConfig: link?.kind === 'dictionary' && link.table.database === null,
		lookup: readLookup(statement, createCommand),
		projections: (statement?.columns?.items ?? []).flatMap((item) => readProjection(item, createCommand)),
		parameters: (statement?.parameters ?? []).map(({ name, type }) => ({
			name: name.text,
			type: textOf(createCommand, type),
		})),
		computedNames: [
			...new Set([
				...listComputedNames(createCommand, names),
				...listComputedNames(loading?.query?.text ?? '', loading?.query?.names ?? []),
			]),
		],
		unreadable: findUnreadable(createCommand, parsed),
	};
}

function readLookup(statement: CreateStatement | null, createCommand: string): LookupColumns | null {
	if (!statement?.dictionary) {
		const keys: string[] | null = statement?.storage?.engine ? readJoinKeys(statement.storage.engine) : null;

		return keys && { keys, parents: [] };
	}

	const { primaryKey, range }: DictionaryDefinition = statement.dictionary;
	const isParent = (modifier: ColumnModifier): boolean =>
		modifier.keyword === 'FLAG' && textOf(createCommand, modifier).toUpperCase() === 'HIERARCHICAL';

	return {
		keys: [
			...(primaryKey?.columns ?? []).map(({ text }) => text),
			...(range?.pairs ?? []).map(({ valueText }) => valueText),
		],
		parents: (statement.columns?.items ?? []).flatMap((item) =>
			item.kind === 'column' && item.modifiers.some(isParent) ? [item.name.text] : [],
		),
	};
}

function listComputedNames(sql: string, names: readonly NameUse[]): string[] {
	return names.flatMap((use) => (use.kind === 'computed-name' ? [textOf(sql, use.node)] : []));
}

function findUnreadable(sql: string, parsed: Parsed<unknown> | null): string[] {
	if (!parsed) {
		return [sql];
	}

	const joined: SourceRange[] = [];

	parsed.unreadable.forEach(({ start, end }) => {
		const previous: SourceRange | undefined = joined.at(-1);

		if (previous && sql.slice(previous.end, start).trim() === '') {
			previous.end = end;
		} else {
			joined.push({ start, end });
		}
	});

	return joined.map((range) => textOf(sql, range));
}

function readLoading(
	statement: CreateStatement | null,
	createCommand: string,
	database: string,
): DictionaryLoading | null {
	if (!statement?.dictionary) {
		return null;
	}

	const { source, layout, lifetime }: DictionaryDefinition = statement.dictionary;
	const sourceType: string | null = source?.name.toUpperCase() ?? null;
	const parameters: SourceParameter[] =
		sourceType === 'CLICKHOUSE'
			? (source?.arguments?.pairs ?? []).map((pair) => readParameter(pair, createCommand))
			: [];
	const values: Map<string, string> = new Map(parameters.map(({ name, value }) => [name, value]));
	const table: string | undefined = values.get('TABLE');
	const tableDatabase: string = values.get('DB') || database;
	const written: string | undefined = values.get('QUERY');
	const composed: ComposedQuery | null = written
		? { text: written, expressions: [], condition: null }
		: table
			? composeTableQuery(statement, createCommand, tableDatabase, table, values.get('WHERE') ?? '')
			: null;
	const parsed: Parsed<Query> | null = composed && parseSelectQuery(composed.text);
	const tree: Query | null = parsed?.value ?? null;
	const host: string | undefined = values.get('HOST');

	return {
		sourceType,
		parameters,
		table: table ? `${tableDatabase}.${table}` : null,
		query: composed && { ...composed, tree, names: tree ? findQueryNames(tree) : [] },
		unreadable: composed ? findUnreadable(composed.text, parsed) : [],
		isRemote: host !== undefined && !loopbackHostRegex.test(host),
		layout: layout?.name.toUpperCase() ?? null,
		lifetime: lifetime?.maximum
			? { min: Number(lifetime.minimum ?? lifetime.maximum), max: Number(lifetime.maximum) }
			: null,
	};
}

function composeTableQuery(
	{ columns }: CreateStatement,
	createCommand: string,
	database: string,
	table: string,
	condition: string,
): ComposedQuery {
	const attributes: ColumnDefinition[] = (columns?.items ?? []).filter((item) => item.kind === 'column');
	const expressions: AttributeExpression[] = [];
	let text = 'SELECT ';

	attributes.forEach(({ name, modifiers }, index) => {
		const original: Expression | undefined = modifiers.find(({ keyword }) => keyword === 'EXPRESSION')?.expressions[0];

		text += index > 0 ? ', ' : '';

		if (original) {
			const sql: string = original.kind === 'string' ? original.value : textOf(createCommand, original);
			const start: number = text.length + 1;

			expressions.push({ attribute: name.text, original, range: { start, end: start + sql.length } });
			text += `(${sql}) AS `;
		}

		text += quoteIdentifier(name.text);
	});

	text += ` FROM ${quoteIdentifier(database)}.${quoteIdentifier(table)}`;

	if (!condition) {
		return { text, expressions, condition: null };
	}

	text += ' WHERE ';

	return {
		text: text + condition,
		expressions,
		condition: { start: text.length, end: text.length + condition.length },
	};
}

function readParameter(pair: KeyValue, createCommand: string): SourceParameter {
	return { name: pair.key.toUpperCase(), value: pair.valueText, text: textOf(createCommand, pair) };
}

function readProjection(item: ListItem, createCommand: string): Projection[] {
	return item.kind === 'projection'
		? [
				{
					name: item.name.text,
					query: textOf(createCommand, item.body),
					options: item.options ? textOf(createCommand, item.options) : '',
				},
			]
		: [];
}
