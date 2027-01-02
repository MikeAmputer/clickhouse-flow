/**
 * The parser of ClickHouse SQL. Other code imports only from this file.
 *
 *   1. lexer.ts splits the text into tokens.
 *   2. statements.ts, queries.ts, expressions.ts and dataTypes.ts read the tokens with a Cursor.
 *   3. The result is a syntax tree. Its types are in ast.ts, and walk.ts visits its nodes.
 *
 * The first pass is strict and stops at unknown syntax. Then a second, tolerant pass skips what it cannot read and
 * lists it in `unreadable`. The result is null if the second pass fails too.
 */
import type { ColumnDefinition, CreateStatement, DataType, Expression, Parsed, Query, Storage } from './ast';
import { Cursor, fail } from './Cursor';
import { parseDataType as parseTypeAt } from './dataTypes';
import { parseExpressionList } from './expressions';
import { parseQueryStatement } from './queries';
import { parseColumnDefinitions, parseCreateStatement, parseFunctionStatement, parseStorage } from './statements';

export * from './ast';
export {
	findSharedSelect,
	listWithExpressions,
	walkExpressions,
	walkQuery,
	walkStatement,
	type CommonTableNames,
	type Visitor,
} from './walk';
export { tokenize, type Token } from './lexer';
export { intervalUnits, type IntervalUnit } from './intervals';
export { readName, textOf } from './nodes';
export { quoteIdentifier, quoteString, unquote } from './text';

export function parseCreate(sql: string): Parsed<CreateStatement> | null {
	return run(sql, parseCreateStatement);
}

export function parseCreateFunction(sql: string): Parsed<Expression> | null {
	return run(sql, parseFunctionStatement);
}

export function parseEngineDefinition(sql: string): Parsed<Storage> | null {
	return run(sql, parseStorage);
}

export function parseSelectQuery(sql: string): Parsed<Query> | null {
	return run(sql, parseQueryStatement);
}

export function parseExpressions(sql: string): Parsed<Expression[]> | null {
	return run(sql, (cursor) => parseExpressionList(cursor, 'explicit'));
}

export function parseDataType(sql: string): DataType | null {
	return run(sql, parseTypeAt)?.value ?? null;
}

export function parseColumnList(sql: string): ColumnDefinition[] | null {
	const columns: ColumnDefinition[] | null = runOnce(new Cursor(sql, false), parseColumnDefinitions)?.value ?? null;

	return columns?.every(({ type }) => type !== null) ? columns : null;
}

function run<T>(sql: string, parse: (cursor: Cursor) => T): Parsed<T> | null {
	return runOnce(new Cursor(sql, false), parse) ?? runOnce(new Cursor(sql, true), parse);
}

function runOnce<T>(cursor: Cursor, parse: (cursor: Cursor) => T): Parsed<T> | null {
	try {
		const value: T | null = cursor.attempt(() => {
			const result: T = parse(cursor);

			return cursor.isAtEnd ? result : fail();
		});

		return value === null ? null : { value, unreadable: cursor.unreadable };
	} catch (error) {
		if (error instanceof RangeError) {
			return null;
		}

		throw error;
	}
}
