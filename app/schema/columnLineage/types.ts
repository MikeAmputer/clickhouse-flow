/**
 * What the resolver takes and returns.
 *
 *   ColumnSource   a column whose value gets into an output column. `copy` takes it as it is, `derive` computes from
 *                  it, `aggregate` computes from many rows. A column of a table function has its `call`, because a query
 *                  may read merge() twice, with other tables each time. `onlyChooses` means that the value itself never
 *                  gets there, it only decides which one does: `paid` in if(paid, price, 0)
 *   OutsideRead    a table function and the columns of it that get into the result, or null if they are not known. A function
 *                  with a query for another server is returned also without columns, because that query reads some.
 *                  `lookupRoles` are the columns that a dictGet() reads without naming them
 *   Influence      a column that chooses, joins, multiplies, groups or sorts rows. It counts for the whole result
 *   Condition      where the query uses it so: a clause and the text after it. NATURAL JOIN has no text,
 *                  arrayJoin(tags) has no clause. FROM is for the arguments of a table function: FROM numbers(top)
 *   LineageGap     something that could not be followed. A result without gaps is complete
 *
 *   ExplainedName  a name in an expression and the text it stands for, after a `clause` if it comes from one. See
 *                  explanations.ts
 *   NameUse        where such a name stands in the expression, with everything needed to understand it
 *
 *   ColumnExpression   how a SELECT computes the column. A UNION has one for each SELECT, a column of `*` has none
 *
 * `columns` of a gap are the only columns that it may hide, if they are known. In untuple(tuple(id, status)) we do not know
 * which output column is `status`, but no other column of the table goes in.
 *
 * Kinds of gaps, and what `name` is:
 *
 *   missing-table     a table that is not loaded
 *   unknown-columns   a table function read with `*`, whose columns are not known: s3(). `reads` has that function
 *   unresolved-name   a name in the query that is not a known column. `reads` and `from` have the table functions that may
 *                     have it, if there are more than one
 *   ambiguous-name    a name in a subquery that may be a column of the SELECT around it. `from` are the tables and
 *                     functions in the subquery that may have it too, and come first. See identifiers.ts
 *   computed-name     an expression that gives the name of a dictionary or a Join table: dictGet(concat('shop', '.countries'),
 *                     ...). `reads` has that call
 *   unsupported       text that the resolver does not follow, or an engine
 *   unmatched-column  a column of a view that its query does not return
 *   unreadable        text that the parser could not read
 *   too-complex       the number of steps after which the resolver stopped
 *
 * An item without an alias gets its name from ClickHouse: `price + 1` becomes `plus(price, 1)`. ch-flow keeps the text
 * without spaces, and `isNameExact` is false.
 *
 *   SetMeaning     what a name after IN is. `local`: a column, an alias, an argument of a lambda or something in FROM or
 *                  WITH. `table`: another table. `unknown`: `o.ids` where `o` is in FROM, but has no column `ids`, or a
 *                  column of the SELECT around it, which only the new analyzer of ClickHouse sees
 *
 * If a name after IN means different things in different places, because it is in an alias, `table` wins.
 *
 * `Catalog` returns the columns of a table by its full name, or null if it is not loaded. `lookupRole` marks the key of a
 * dictionary or a Join table and the parent column of a hierarchy.
 *
 * `NameDatabases` are the databases of names that are written without one. See references.ts.
 */
import type { Expression, FunctionCall, SourceRange } from '@/app/schema/parser';
import type { LookupRole } from '@/app/schema/rules/functions';

export type Transform = 'copy' | 'derive' | 'aggregate';

export type InfluenceKind = 'filter' | 'join' | 'multiply' | 'group' | 'sort';

export type ColumnRef = {
	table: string;
	column: string;
};

export type ReadColumn = ColumnRef & {
	call?: FunctionCall;
};

export type ColumnSource = ReadColumn & {
	transform: Transform;
	onlyChooses?: boolean;
};

export type OutsideRead = {
	call: FunctionCall;
	columns: ReadonlySet<string> | null;
	lookupRoles?: readonly LookupRole[];
};

export type GapKind =
	| 'missing-table'
	| 'unknown-columns'
	| 'unresolved-name'
	| 'ambiguous-name'
	| 'computed-name'
	| 'unsupported'
	| 'unmatched-column'
	| 'unreadable'
	| 'too-complex';

export type LineageGap = {
	kind: GapKind;
	name: string;
	reads?: OutsideRead[];
	columns?: ColumnRef[];
	from?: string[];
};

export type ExplainedClause = 'ARRAY JOIN' | 'INTERPOLATE';

export type ExplainedName = {
	name: string;
	range: SourceRange;
	clause: ExplainedClause | null;
};

export type NameUse = {
	range: SourceRange;
	explanations: ExplainedName[];
};

export type InfluenceClause =
	| 'FROM'
	| 'PREWHERE'
	| 'WHERE'
	| 'HAVING'
	| 'QUALIFY'
	| 'LIMIT'
	| 'LIMIT BY'
	| 'LIMIT AFTER'
	| 'LIMIT UNTIL'
	| 'DISTINCT ON'
	| 'EXCEPT'
	| 'INTERSECT'
	| 'ON'
	| 'USING'
	| 'NATURAL JOIN'
	| 'ARRAY JOIN'
	| 'GROUP BY'
	| 'ORDER BY';

export type Condition = {
	clause: InfluenceClause | null;
	range: SourceRange | null;
	explanations: ExplainedName[];
	nameUses: NameUse[];
};

export type Influence = ReadColumn & {
	kind: InfluenceKind;
	conditions: Condition[];
};

export type ColumnExpression = {
	expression: Expression;
	nameUses: NameUse[];
};

export type OutputColumn = {
	name: string;
	isNameExact: boolean;
	sources: ColumnSource[];
	expressions: ColumnExpression[];
	explanations: ExplainedName[];
};

export type QueryLineage = {
	columns: OutputColumn[];
	influences: Influence[];
	outsideReads: OutsideRead[];
	gaps: LineageGap[];
};

export type ExpressionLineage = {
	sources: ColumnSource[];
	outsideReads: OutsideRead[];
	gaps: LineageGap[];
};

export type SetMeaning = 'local' | 'unknown' | 'table';

export type ResolvedNames = {
	sets: ReadonlyMap<number, SetMeaning>;
	tableMentions: SourceRange[];
};

export type ComputedKind = 'MATERIALIZED' | 'ALIAS' | 'EPHEMERAL';

export type CatalogColumn = {
	name: string;
	computedKind: ComputedKind | null;
	lookupRole?: LookupRole | null;
};

export type Catalog = (table: string) => readonly CatalogColumn[] | null;

export type NameDatabases = {
	table: string | null;
	dictionary: string | null;
	joinTable: readonly string[];
};
