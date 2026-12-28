/**
 * What the resolver takes and returns.
 *
 *   ColumnSource   a column whose value gets into an output column. `copy` takes it as it is, `derive` computes from
 *                  it, `aggregate` computes from many rows
 *   Influence      a column that only chooses, joins, groups or sorts rows. It counts for the whole result
 *   LineageGap     something that could not be followed. A result without gaps is complete
 *
 * Kinds of gaps, and what `name` is:
 *
 *   missing-table     a table that is not loaded
 *   unknown-columns   a table function read with `*`, whose columns are not known: s3()
 *   external-source   a column of a table function
 *   unresolved-name   a name in the query that is not a known column
 *   unsupported       text that the resolver does not follow, or an engine
 *   unmatched-column  a column of a view that its query does not return
 *   unreadable        text that the parser could not read
 *
 * An item without an alias gets its name from ClickHouse: `price + 1` becomes `plus(price, 1)`. ch-flow keeps the text
 * without spaces, and `isNameExact` is false.
 *
 * `Catalog` returns the columns of a table by its full name, or null if it is not loaded.
 *
 * `NameDatabases` are the databases of names that are written without one. See references.ts.
 */
import type { SourceRange } from '@/app/schema/parser';

export type Transform = 'copy' | 'derive' | 'aggregate';

export type InfluenceKind = 'filter' | 'join' | 'group' | 'sort';

export type ColumnRef = {
	table: string;
	column: string;
};

export type ColumnSource = ColumnRef & {
	transform: Transform;
};

export type Influence = ColumnRef & {
	kind: InfluenceKind;
};

export type GapKind =
	| 'missing-table'
	| 'unknown-columns'
	| 'external-source'
	| 'unresolved-name'
	| 'unsupported'
	| 'unmatched-column'
	| 'unreadable';

export type LineageGap = {
	kind: GapKind;
	name: string;
};

export type OutputColumn = {
	name: string;
	isNameExact: boolean;
	sources: ColumnSource[];
	expression: SourceRange | null;
};

export type QueryLineage = {
	columns: OutputColumn[];
	influences: Influence[];
	gaps: LineageGap[];
};

export type ExpressionLineage = {
	sources: ColumnSource[];
	gaps: LineageGap[];
};

export type CatalogColumn = {
	name: string;
	isInAsterisk: boolean;
};

export type Catalog = (table: string) => readonly CatalogColumn[] | null;

export type NameDatabases = {
	table: string | null;
	dictionary: string | null;
	joinTable: readonly string[];
};
