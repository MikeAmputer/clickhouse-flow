/**
 * State of one resolution.
 *
 *   Context       everything found so far for the whole query
 *   Scope         one SELECT: what it reads, its aliases and its WITH. `parent` is the SELECT around it
 *   Relation      something in FROM: a table, a table function, a subquery or a name from WITH. `names` may stand in
 *                 front of its columns, `qualifiers` are put in front of a column in a result
 *   Environment   where an expression is: its scope, the arguments of the lambdas around it, and the expressions with
 *                 an alias that are being resolved. Their aliases are not visible, as in sum(amount) AS amount
 */
import type { CommonTable, Expression, Select, WindowDefinition } from '@/app/schema/parser';
import type {
	Catalog,
	ColumnSource,
	GapKind,
	Influence,
	InfluenceKind,
	LineageGap,
	NameDatabases,
	OutputColumn,
} from './types';

export type RelationColumn = OutputColumn & { isInAsterisk: boolean };

export type Relation = {
	names: string[];
	qualifiers: string[];
	table: string | null;
	columns: RelationColumn[];
	hasUnknownColumns: boolean;
};

export type JoinSide = 'left' | 'right' | 'full';

export type JoinedRelation = {
	relation: Relation;
	side: JoinSide;
	using: string[];
};

export type Scope = {
	parent: Scope | null;
	relations: JoinedRelation[];
	aliases: Map<string, Expression>;
	commonTables: Map<string, { element: CommonTable; isRecursive: boolean }>;
	recursiveColumns: Map<string, OutputColumn[]>;
	windows: Map<string, WindowDefinition>;
	resolved: Map<Expression, ColumnSource[]>;
};

export type Environment = {
	scope: Scope;
	lambdaArguments: ReadonlySet<string>;
	resolving: ReadonlySet<Expression>;
};

export type Context = {
	sql: string;
	catalog: Catalog;
	databases: NameDatabases;
	influences: Map<string, Influence>;
	gaps: Map<string, LineageGap>;
	openCommonTables: Set<CommonTable>;
	commonTableColumns: Map<CommonTable, OutputColumn[]>;
};

export function createContext(sql: string, catalog: Catalog, databases: NameDatabases): Context {
	return {
		sql,
		catalog,
		databases,
		influences: new Map(),
		gaps: new Map(),
		openCommonTables: new Set(),
		commonTableColumns: new Map(),
	};
}

export function createScope(parent: Scope | null): Scope {
	return {
		parent,
		relations: [],
		aliases: new Map(),
		commonTables: new Map(),
		recursiveColumns: new Map(),
		windows: new Map(),
		resolved: new Map(),
	};
}

export function createEnvironment(scope: Scope, resolving: ReadonlySet<Expression> = new Set()): Environment {
	return { scope, lambdaArguments: new Set(), resolving };
}

export function addCommonTables(scope: Scope, { with: elements, isRecursive }: Select): void {
	elements.forEach((element) => {
		if (element.kind === 'common-table') {
			scope.commonTables.set(element.name.text, { element, isRecursive });
		}
	});
}

export function listScopes(scope: Scope): Scope[] {
	return scope.parent ? [scope, ...listScopes(scope.parent)] : [scope];
}

export function addGap(context: Context, kind: GapKind, name: string): void {
	context.gaps.set(JSON.stringify([kind, name]), { kind, name });
}

export function addInfluences(context: Context, sources: readonly ColumnSource[], kind: InfluenceKind): void {
	sources.forEach(({ table, column }) => {
		context.influences.set(JSON.stringify([table, column, kind]), { table, column, kind });
	});
}
