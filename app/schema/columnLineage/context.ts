/**
 * State of one resolution.
 *
 *   Context       everything found so far for the whole query, and the number of steps taken for it.
 *                 `argumentUses` are the names of dictionaries and Join tables in arguments, as names.ts read them, by
 *                 the start of the argument. `relations` are found by their start in FROM
 *   Scope         one SELECT: what it reads, its aliases and its WITH. `withAliases` are the aliases that come from WITH,
 *                 and `parent` is the SELECT around it. If this is `isClosed`, ClickHouse lets nobody use its columns
 *                 from here, because the subquery is in FROM, JOIN or IN, without LATERAL. `commonTables` keep
 *                 the `columns` of a name from WITH once it is resolved, see commonTables.ts. `usage` says if the result of a
 *                 query inside depends on this SELECT, and all copies of a Scope share it. `columnStarts` keep the first
 *                 parts of the names of all columns of a Relation: `items` of items.sku
 *   Relation      something in FROM: a table, a table function, a subquery or a name from WITH. `names` may stand in
 *                 front of its columns, `qualifiers` are put in front of a column in a result. `call` is the table function
 *   Environment   where an expression is: its scope, the lambdas around it from the inside out, see lambdas.ts, and the
 *                 expressions with an alias that are being resolved. Their aliases are not visible, as in sum(amount) AS amount.
 *                 A subquery keeps them in its scope: in WITH (SELECT day FROM days) AS day the inner `day` is a column.
 *                 For `hasOnlyConstants`, see constants.ts
 *   Resolved      a result that a Scope or a LambdaLevel keeps, see expressions.ts
 *   TableMention  a place where the query writes the name of a Relation: `orders` in orders.id and in id IN orders
 */
import type { ArgumentUse, NameUse } from '@/app/schema/names';
import type {
	CommonTable,
	Expression,
	FunctionCall,
	Identifier,
	Select,
	SourceRange,
	WindowDefinition,
} from '@/app/schema/parser';
import type {
	Catalog,
	CatalogColumn,
	ColumnRef,
	ColumnSource,
	GapKind,
	Influence,
	LineageGap,
	NameDatabases,
	OutputColumn,
	SetMeaning,
} from './types';

export type RelationColumn = OutputColumn & Pick<CatalogColumn, 'computedKind'>;

export type Relation = {
	names: string[];
	qualifiers: string[];
	table: string | null;
	call?: FunctionCall;
	columns: RelationColumn[];
	hasUnknownColumns: boolean;
};

export type JoinSide = 'left' | 'right' | 'full';

export type SharedName = { name: string; rightName: string };

export type JoinedRelation = {
	relation: Relation;
	side: JoinSide;
	using: SharedName[];
};

export type Resolved = {
	sources: ColumnSource[];
	outerArguments: ReadonlySet<string>;
};

export type CommonTableEntry = {
	element: CommonTable;
	isRecursive: boolean;
	columns: Map<string, OutputColumn[]>;
};

export type Scope = {
	parent: Scope | null;
	relations: JoinedRelation[];
	aliases: Map<string, Expression>;
	withAliases: Set<Expression>;
	arrayJoined: Set<Expression>;
	commonTables: Map<string, CommonTableEntry>;
	recursiveColumns: Map<string, OutputColumn[]>;
	windows: Map<string, WindowDefinition>;
	resolved: Map<Expression, Resolved>;
	resolving: ReadonlySet<Expression>;
	columnStarts: Map<Relation, ReadonlySet<string>>;
	usage: { isUsed: boolean };
	isClosed?: boolean;
};

export type LambdaLevel = {
	arguments: ReadonlySet<string>;
	aliases: ReadonlyMap<string, Expression>;
	resolved: Map<Expression, Resolved>;
};

export type Environment = {
	scope: Scope;
	lambdas: readonly LambdaLevel[];
	outerArguments: ReadonlySet<string>;
	resolving: ReadonlySet<Expression>;
	hasOnlyConstants?: boolean;
};

export type TableMention = {
	relation: Relation;
	range: SourceRange;
};

export type Context = {
	sql: string;
	catalog: Catalog;
	databases: NameDatabases;
	argumentUses: ReadonlyMap<number, ArgumentUse>;
	maxSteps: number;
	steps: number;
	influences: Map<string, Influence>;
	gaps: Map<string, LineageGap>;
	openCommonTables: Set<CommonTable>;
	commonTableColumns: Map<CommonTable, OutputColumn[]>;
	setMeanings: Map<number, SetMeaning>;
	tableMentions: Map<number, TableMention>;
	relations: Map<number, Relation>;
};

const setMeaningOrder: readonly SetMeaning[] = ['local', 'unknown', 'table'];

export function createContext(
	sql: string,
	names: readonly NameUse[],
	catalog: Catalog,
	databases: NameDatabases,
	maxSteps: number,
): Context {
	return {
		sql,
		catalog,
		databases,
		argumentUses: new Map(names.filter(isArgumentUse).map((use) => [use.node.start, use])),
		maxSteps,
		steps: 0,
		influences: new Map(),
		gaps: new Map(),
		openCommonTables: new Set(),
		commonTableColumns: new Map(),
		setMeanings: new Map(),
		tableMentions: new Map(),
		relations: new Map(),
	};
}

export function takeSteps(context: Context, count = 1): boolean {
	if (context.steps + count > context.maxSteps) {
		addGap(context, 'too-complex', String(context.maxSteps));
		context.steps = context.maxSteps;

		return false;
	}

	context.steps += count;

	return true;
}

export function findArgumentUse({ argumentUses }: Context, argument: Expression | null): ArgumentUse | null {
	return (argument && argumentUses.get(argument.start)) ?? null;
}

export function createScope(parent: Scope | null): Scope {
	return {
		parent,
		relations: [],
		aliases: new Map(),
		withAliases: new Set(),
		arrayJoined: new Set(),
		commonTables: new Map(),
		recursiveColumns: new Map(),
		windows: new Map(),
		resolved: new Map(),
		resolving: parent?.resolving ?? new Set(),
		columnStarts: new Map(),
		usage: { isUsed: false },
	};
}

export function createEnvironment(scope: Scope, resolving: ReadonlySet<Expression> = scope.resolving): Environment {
	return { scope, lambdas: [], outerArguments: new Set(), resolving };
}

export function scopeAround({ scope, resolving }: Environment): Scope {
	return { ...scope, resolving };
}

export function closeScope(scope: Scope): Scope {
	return { ...scope, isClosed: true };
}

export function closeAllScopes(scope: Scope): Scope {
	return closeScope({ ...scope, parent: scope.parent && closeAllScopes(scope.parent) });
}

export function addCommonTables(scope: Scope, { with: elements, isRecursive }: Select): void {
	elements.forEach((element) => {
		if (element.kind === 'common-table') {
			scope.commonTables.set(element.name.text, { element, isRecursive, columns: new Map() });
		}
	});
}

export function listScopes(scope: Scope): Scope[] {
	return scope.parent ? [scope, ...listScopes(scope.parent)] : [scope];
}

export function markUsed(scopes: readonly Scope[]): void {
	scopes.forEach(({ usage }) => {
		usage.isUsed = true;
	});
}

export function addGap(
	{ gaps }: Context,
	kind: GapKind,
	name: string,
	{ reads, columns, from }: Pick<LineageGap, 'reads' | 'columns' | 'from'> = {},
): void {
	const key: string = JSON.stringify([kind, name, reads?.map(({ call }) => call.start)]);
	const known: LineageGap | undefined = gaps.get(key);
	const all: ColumnRef[] | undefined = known ? columns && known.columns && [...known.columns, ...columns] : columns;

	gaps.set(key, {
		kind,
		name,
		...(reads && { reads }),
		...(all && { columns: listUniqueColumns(all) }),
		...(from && { from }),
	});
}

function listUniqueColumns(columns: readonly ColumnRef[]): ColumnRef[] {
	return [
		...new Map(columns.map(({ table, column }) => [JSON.stringify([table, column]), { table, column }])).values(),
	];
}

export function addSetMeaning({ setMeanings }: Context, { start }: Identifier, meaning: SetMeaning): void {
	const known: SetMeaning | undefined = setMeanings.get(start);

	if (!known || setMeaningOrder.indexOf(meaning) > setMeaningOrder.indexOf(known)) {
		setMeanings.set(start, meaning);
	}
}

export function addTableMention(
	{ tableMentions }: Context,
	{ start, parts }: Identifier,
	relation: Relation,
	partCount: number,
): void {
	if (partCount > 0 && !relation.columns.some(({ name }) => name === parts[0].text)) {
		tableMentions.set(start, { relation, range: { start, end: parts[partCount - 1].end } });
	}
}

function isArgumentUse(use: NameUse): use is ArgumentUse {
	return !['table', 'table-function', 'view-call', 'set', 'column'].includes(use.kind);
}
