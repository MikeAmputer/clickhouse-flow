/**
 * What the definition of a ClickHouse object says, read once from system.tables:
 *
 *   ENGINE = Distributed('cluster', 'database', 'table'[, sharding_key[, 'policy']])
 *   ENGINE = Dictionary('database.dictionary')
 *   ENGINE = Buffer('database', 'table', num_layers, ...), where an empty table means that the rows are dropped
 *   SOURCE(CLICKHOUSE(DB 'database' TABLE 'table' ...))
 *   SOURCE(CLICKHOUSE(QUERY 'SELECT ...' ...)), and also HOST, PORT, USER, PASSWORD, WHERE, INVALIDATE_QUERY,
 *     UPDATE_FIELD, UPDATE_LAG, SECURE or NAME (a named collection)
 *   LAYOUT(HASHED()), LAYOUT(DIRECT()), LAYOUT(CACHE(SIZE_IN_CELLS n)), ...
 *   LIFETIME(seconds), LIFETIME(MIN seconds MAX seconds), where 0 means that it never reloads
 *
 * Without a database, a TABLE of a source is in the database of the dictionary, while a name in its QUERY is in the
 * default database of the server, whatever DB says.
 */
import type { ChTable } from '@/app/db/tables';
import {
	parseCreate,
	parseEngineDefinition,
	parseExpressions,
	parseSelectQuery,
	type CreateStatement,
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
} from './parser';
import { findExpressionNames, findQueryNames, findStatementNames, type NameUse } from './ChNames';
import { qualifyName } from './ChReferences';
import { readRefreshStrategy, type RefreshStrategy } from './ChRefresh';

export type ChProjection = {
	name: string;
	query: string;
	options: string;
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

export type DictionaryLoading = {
	sourceType: string | null;
	parameters: SourceParameter[];
	table: string | null;
	queryText: string | null;
	query: Query | null;
	names: NameUse[];
	readsInCondition: boolean;
	isPartial: boolean;
	isRemote: boolean;
	layout: string | null;
	lifetime: DictionaryLifetime | null;
};

export type ChDefinition = {
	statement: CreateStatement | null;
	names: NameUse[];
	storage: Storage | null;
	refresh: RefreshStrategy | null;
	distributed: { cluster: string; localTable: string } | null;
	bufferTarget: string | null;
	loading: DictionaryLoading | null;
	dictionarySource: string | null;
	projections: ChProjection[];
	isPartial: boolean;
};

export type DefinitionText = Pick<ChTable, 'database' | 'engineFull' | 'createCommand'>;

const loopbackHostRegex = /^(?:localhost|127(?:\.\d+){3}|::1)$/i;

export function isPartlyRead({ isPartial, loading }: ChDefinition): boolean {
	return isPartial || loading?.isPartial === true;
}

export function readEngineSettings(engineFull: string): Map<string, string> {
	const settings: Setting[] = parseEngineDefinition(engineFull)?.value.settings?.settings ?? [];

	return new Map(settings.flatMap(({ name, value }) => (value ? [[name, textOf(engineFull, value)]] : [])));
}

export function withPlainEngineName(engineFull: string): string {
	const engine: FunctionCall | null = parseEngineDefinition(engineFull)?.value.engine ?? null;

	return engine ? `${engine.name}${engineFull.slice(engine.nameRange.end)}` : engineFull;
}

export function readDefinition({ database, engineFull, createCommand }: DefinitionText): ChDefinition {
	const parsed: Parsed<CreateStatement> | null = parseCreate(createCommand);
	const statement: CreateStatement | null = parsed?.value ?? null;
	const storage: Parsed<Storage> | null = parseEngineDefinition(engineFull);
	const engine: FunctionCall | null = storage?.value.engine ?? null;
	const loading: DictionaryLoading | null = readLoading(statement, createCommand, database);
	const [first, second, third] = (engine?.arguments ?? []).map(readString);

	return {
		statement,
		names: statement ? findStatementNames(statement) : [],
		storage: storage?.value ?? null,
		refresh: statement?.refresh ? readRefreshStrategy(statement.refresh, database) : null,
		distributed:
			engine?.name === 'Distributed' && first && second !== undefined && third
				? { cluster: first, localTable: `${second || database}.${third}` }
				: null,
		bufferTarget: engine?.name === 'Buffer' && second ? `${first || database}.${second}` : null,
		loading,
		dictionarySource: engine?.name === 'Dictionary' && first ? qualifyName(first, database) : (loading?.table ?? null),
		projections: (statement?.columns?.items ?? []).flatMap((item) => readProjection(item, createCommand)),
		isPartial: !parsed || parsed.unreadable.length > 0 || !storage || storage.unreadable.length > 0,
	};
}

function readString(expression: Expression): string | undefined {
	return expression.kind === 'string' ? expression.value : undefined;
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
	const queryText: string | null = values.get('QUERY') || null;
	const parsedQuery: Parsed<Query> | null = queryText ? parseSelectQuery(queryText) : null;
	const query: Query | null = parsedQuery?.value ?? null;
	const condition: string | undefined = values.get('WHERE');
	const parsedCondition: Parsed<Expression[]> | null = condition ? parseExpressions(condition) : null;
	const host: string | undefined = values.get('HOST');

	return {
		sourceType,
		parameters,
		table: table ? `${values.get('DB') || database}.${table}` : null,
		queryText,
		query,
		names: query ? findQueryNames(query) : [],
		readsInCondition: findExpressionNames(parsedCondition?.value ?? []).some(({ kind }) => kind !== 'column'),
		isPartial:
			(queryText !== null && parsedQuery?.unreadable.length !== 0) ||
			(Boolean(condition) && parsedCondition?.unreadable.length !== 0),
		isRemote: host !== undefined && !loopbackHostRegex.test(host),
		layout: layout?.name.toUpperCase() ?? null,
		lifetime: lifetime?.maximum
			? { min: Number(lifetime.minimum ?? lifetime.maximum), max: Number(lifetime.maximum) }
			: null,
	};
}

function readParameter({ key, value, start, end }: KeyValue, createCommand: string): SourceParameter {
	return {
		name: key.toUpperCase(),
		value: value.kind === 'string' ? value.value : textOf(createCommand, value),
		text: createCommand.slice(start, end),
	};
}

function readProjection(item: ListItem, createCommand: string): ChProjection[] {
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

function textOf(sql: string, { start, end }: SourceRange): string {
	return sql.slice(start, end);
}
