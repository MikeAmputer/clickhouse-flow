/**
 * Types of the syntax tree:
 *
 *   CreateStatement           a whole CREATE statement
 *     ItemList                columns, indexes, constraints and projections
 *     Storage                 engine, keys, TTL and settings
 *     RefreshDefinition       REFRESH of a materialized view
 *     DictionaryDefinition    SOURCE, LAYOUT, LIFETIME, RANGE and the key of a dictionary
 *     Query                   one or more Select with UNION, EXCEPT or INTERSECT between them
 *   Expression                any value. An operator is a function call too: a + b is plus(a, b)
 *   DataType                  a type of a column
 *
 * `start` and `end` of a node are its place in the source text. `Unreadable` is text that the parser skipped, with the
 * parts that it could read.
 *
 * `interpolatedNames` of a Select are the columns that INTERPOLATE (a AS a + 1, b) computes, in the order of the expressions
 * of this clause: `a` and `b`. For text that was skipped it is null.
 */
import type { IntervalUnit } from './intervals';

export type SourceRange = {
	start: number;
	end: number;
};

export type Name = SourceRange & {
	text: string;
	isQuoted: boolean;
};

export type Identifier = SourceRange & {
	kind: 'identifier';
	parts: Name[];
	alias?: Name;
};

export type StringLiteral = SourceRange & {
	kind: 'string';
	value: string;
	alias?: Name;
};

export type Literal = SourceRange & {
	kind: 'literal';
	text: string;
	alias?: Name;
};

export type FunctionCall = SourceRange & {
	kind: 'function';
	name: string;
	nameParts: Name[];
	nameRange: SourceRange;
	isOperator: boolean;
	isDistinct: boolean;
	parameters: Expression[] | null;
	arguments: Expression[] | null;
	filter: Expression | null;
	window: WindowDefinition | Name | null;
	alias?: Name;
};

export type Cast = SourceRange & {
	kind: 'cast';
	value: Expression;
	type: DataType;
	alias?: Name;
};

export type SubqueryExpression = SourceRange & {
	kind: 'subquery';
	query: Query;
	alias?: Name;
};

export type ColumnsMatcher = SourceRange & {
	kind: 'columns';
	source: Expression | null;
	columns: Expression[];
	like: ColumnsLike | null;
	transformers: ColumnTransformer[];
	alias?: Name;
};

export type ColumnsLike = {
	pattern: string;
	ignoresCase: boolean;
};

export type ColumnTransformer = {
	kind: 'APPLY' | 'EXCEPT' | 'REPLACE';
	expressions: Expression[];
};

export type SettingsExpression = SourceRange & {
	kind: 'settings';
	settings: Setting[];
	alias?: Name;
};

export type Unreadable = SourceRange & {
	kind: 'unreadable';
	parts: Expression[];
	alias?: Name;
};

export type Expression =
	| Identifier
	| StringLiteral
	| Literal
	| FunctionCall
	| Cast
	| SubqueryExpression
	| ColumnsMatcher
	| SettingsExpression
	| Unreadable;

export type WindowDefinition = SourceRange & {
	kind: 'window';
	parent: Name | null;
	expressions: Expression[];
};

export type Setting = SourceRange & {
	name: string;
	value: Expression | null;
};

export type DataType = SourceRange & {
	name: string;
	arguments: TypeArgument[] | null;
};

export type TypeArgument = SourceRange &
	(
		| { kind: 'type'; name: Name | null; type: DataType }
		| { kind: 'value'; value: Expression }
		| { kind: 'enum'; name: string; value: string | null }
		| { kind: 'option' }
	);

export type TableName = SourceRange & {
	kind: 'table';
	database: Name | null;
	table: Name;
	isString: boolean;
};

export type TableSource = SourceRange & {
	source: TableName | FunctionCall | SubqueryExpression | JoinedTables | Unreadable;
	alias: Name | null;
	columnNames: Name[];
};

export type JoinedTables = SourceRange & {
	kind: 'tables';
	tables: TableElement[];
};

export type JoinKind = 'first' | 'comma' | 'join';

export type TableElement =
	| (TableSource & {
			kind: 'source';
			join: JoinKind;
			joinModifiers: string[];
			isUsing: boolean;
			conditions: Expression[];
			streamExpressions: Expression[];
	  })
	| (SourceRange & { kind: 'array-join'; expressions: Expression[] });

export type CommonTable = SourceRange & {
	kind: 'common-table';
	name: Name;
	columnNames: Name[];
	query: Query;
};

export type ClauseKeyword =
	| 'DISTINCT ON'
	| 'SELECT'
	| 'PREWHERE'
	| 'WHERE'
	| 'GROUP BY'
	| 'HAVING'
	| 'WINDOW'
	| 'QUALIFY'
	| 'ORDER BY'
	| 'INTERPOLATE'
	| 'LIMIT'
	| 'LIMIT BY'
	| 'LIMIT AFTER'
	| 'LIMIT UNTIL'
	| 'OFFSET'
	| 'FETCH'
	| 'SETTINGS';

export type Clause = SourceRange & {
	keyword: ClauseKeyword;
	expressions: Expression[];
};

export type Select = SourceRange & {
	kind: 'select';
	isRecursive: boolean;
	with: (CommonTable | Expression)[];
	tables: TableElement[];
	clauses: Clause[];
	windows: NamedWindow[];
	interpolatedNames: (Name | null)[];
};

export type NamedWindow = {
	name: Name;
	definition: WindowDefinition;
};

export type SetOperator = 'UNION' | 'EXCEPT' | 'INTERSECT';

export type Query = SourceRange & {
	kind: 'query';
	selects: (Select | Query)[];
	operators: SetOperator[];
	pipes: Pipe[];
};

export type Pipe = SourceRange & {
	expressions: Expression[];
	tables: TableElement[];
	queries: (Select | Query)[];
};

export type ColumnDefault = SourceRange & {
	kind: 'DEFAULT' | 'MATERIALIZED' | 'ALIAS' | 'EPHEMERAL' | 'AUTO_INCREMENT';
	expression: Expression | null;
};

export type ColumnModifier = SourceRange & {
	keyword:
		| 'NULL'
		| 'COLLATE'
		| 'COMMENT'
		| 'CODEC'
		| 'STATISTICS'
		| 'TTL'
		| 'PRIMARY KEY'
		| 'SETTINGS'
		| 'EXPRESSION'
		| 'FLAG';
	expressions: Expression[];
};

export type ColumnDefinition = SourceRange & {
	kind: 'column';
	name: Name;
	type: DataType | null;
	default: ColumnDefault | null;
	modifiers: ColumnModifier[];
};

export type ProjectionDefinition = SourceRange & {
	kind: 'projection';
	name: Name;
	query: Select | null;
	body: SourceRange;
	options: SourceRange | null;
	expressions: Expression[];
};

export type OtherDefinition = SourceRange & {
	kind: 'index' | 'constraint' | 'primary-key' | 'foreign-key' | 'alias' | 'unreadable';
	name: Name | null;
	expressions: Expression[];
};

export type ListItem = ColumnDefinition | ProjectionDefinition | OtherDefinition;

export type ItemList = SourceRange & {
	items: ListItem[];
};

export type StorageKeyword = 'PARTITION BY' | 'PRIMARY KEY' | 'ORDER BY' | 'UNIQUE KEY' | 'SAMPLE BY' | 'TTL';

export type StorageClause = SourceRange & {
	keyword: StorageKeyword;
	body: SourceRange;
	expressions: Expression[];
};

export type StorageSettings = SourceRange & {
	settings: Setting[];
};

export type Storage = SourceRange & {
	engine: FunctionCall | null;
	clauses: StorageClause[];
	settings: StorageSettings | null;
};

export type Interval = {
	amount: string;
	unit: IntervalUnit;
};

export type RefreshDefinition = SourceRange & {
	schedule: 'AFTER' | 'EVERY' | null;
	period: Interval[];
	offset: Interval[];
	randomize: Interval[];
	dependencies: TableName[];
	append: 'append' | 'append incremental' | null;
};

export type KeyValue = SourceRange & {
	key: string;
	value: Expression | KeyValueList;
	valueText: string;
};

export type KeyValueList = SourceRange & {
	kind: 'pairs';
	pairs: KeyValue[];
};

export type KeyValueCall = SourceRange & {
	name: string;
	arguments: KeyValueList | null;
};

export type DictionaryDefinition = {
	primaryKey: (SourceRange & { columns: Name[] }) | null;
	source: KeyValueCall | null;
	layout: KeyValueCall | null;
	lifetime: (SourceRange & { minimum: string | null; maximum: string | null }) | null;
	range: KeyValueList | null;
};

export type StatementKind = 'table' | 'view' | 'materialized-view' | 'dictionary';

export type Security = {
	definer: (SourceRange & { user: SourceRange }) | null;
	mode: (SourceRange & { name: 'DEFINER' | 'INVOKER' | 'NONE' }) | null;
};

export type TimeSeriesTarget = SourceRange & {
	table: TableName | null;
	columns: ItemList | null;
	storage: Storage | null;
};

export type CreateStatement = SourceRange & {
	kind: StatementKind;
	security: Security;
	name: TableName;
	refresh: RefreshDefinition | null;
	target: TableName | null;
	columns: ItemList | null;
	storage: Storage | null;
	timeSeriesTargets: TimeSeriesTarget[];
	dictionary: DictionaryDefinition | null;
	asTable: TableName | null;
	asFunction: FunctionCall | null;
	query: Query | null;
	parameters: QueryParameter[];
	comment: StringLiteral | null;
};

export type QueryParameter = SourceRange & {
	name: Name;
	type: DataType;
};

export type Parsed<T> = {
	value: T;
	unreadable: SourceRange[];
};
