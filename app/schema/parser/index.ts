import type { CreateStatement, DataType, Expression, Parsed, Query, Storage } from './ast';
import { Cursor, fail } from './Cursor';
import { parseDataType as parseTypeAt } from './dataTypes';
import { parseExpressionList } from './expressions';
import { parseQuery } from './queries';
import { parseCreateStatement, parseStorage } from './statements';

export * from './ast';
export { walkExpressions, walkQuery, walkStatement, type CommonTableNames, type Visitor } from './walk';
export { tokenize, type Token } from './lexer';
export { intervalUnits, type IntervalUnit } from './intervals';
export { readName, textOf } from './nodes';
export { quoteIdentifier, quoteString, unquote } from './text';

export function parseCreate(sql: string): Parsed<CreateStatement> | null {
	return run(sql, parseCreateStatement);
}

export function parseEngineDefinition(sql: string): Parsed<Storage> | null {
	return run(sql, parseStorage);
}

export function parseSelectQuery(sql: string): Parsed<Query> | null {
	return run(sql, parseQuery);
}

export function parseExpressions(sql: string): Parsed<Expression[]> | null {
	return run(sql, (cursor) => parseExpressionList(cursor, 'explicit'));
}

export function parseDataType(sql: string): DataType | null {
	return run(sql, parseTypeAt)?.value ?? null;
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
