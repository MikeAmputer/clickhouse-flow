/**
 * Data types, after src/Parsers/ParserDataType.cpp of ClickHouse
 * (Copyright 2016-2026 ClickHouse, Inc., Apache License 2.0):
 *
 *   Name, Name(argument, ...)                             the name may be `quoted`
 *   DOUBLE PRECISION, CHAR VARYING, INT(11) UNSIGNED      names of several words
 *   Enum8('name' = number, ...)                           the number may be missing
 *   Tuple(Type, ...), Tuple(name Type, ...), Nested(name Type, ...)
 *   JSON(parameter=number, path Type, SHARED path Type, SKIP path, SKIP REGEXP 'text'), Dynamic(max_types=number)
 *   AggregateFunction([version,] function[(parameters)], Type, ...)
 */

import type { DataType, Name, SourceRange, TypeArgument } from './ast';
import { Cursor, fail } from './Cursor';
import { parseCompoundIdentifier, parseExpression, parseFunction } from './expressions';

const typeNameRegex = /^[A-Za-z_$][\w$]*$/;
const reservedNames: ReadonlySet<string> = new Set(
	(
		'NOT NULL DEFAULT MATERIALIZED EPHEMERAL ALIAS AUTO PRIMARY TTL COMMENT CODEC SETTINGS STATISTICS ' +
		'TRUE FALSE INF INFINITY NAN'
	).split(' '),
);
const integerNames: ReadonlySet<string> = new Set(
	(
		'INT8 INT16 INT32 INT64 INT128 INT256 INT512 UINT8 UINT16 UINT32 UINT64 UINT128 UINT256 UINT512 ' +
		'TINYINT SMALLINT MEDIUMINT INT INTEGER BIGINT INT1'
	).split(' '),
);
const characterNames: ReadonlySet<string> = new Set(['BINARY', 'CHARACTER', 'CHAR', 'NCHAR']);
const nationalSuffixes: readonly string[] = [
	'CHARACTER LARGE OBJECT',
	'CHARACTER VARYING',
	'CHAR VARYING',
	'CHARACTER',
	'CHAR',
];
const aggregateNames: ReadonlySet<string> = new Set(['AggregateFunction', 'SimpleAggregateFunction']);

export function parseDataType(cursor: Cursor): DataType {
	const start: number = cursor.position;
	const { text, isQuoted }: Name = cursor.expectName();

	if (!typeNameRegex.test(text) || reservedNames.has(text.toUpperCase())) {
		return fail();
	}

	const suffix: string | null = isQuoted ? null : takeSuffix(cursor, text.toUpperCase());
	const name: string = suffix ? `${text.toUpperCase()} ${suffix}` : text;

	return { name, arguments: parseTypeArguments(cursor, name), ...cursor.rangeFrom(start) };
}

function takeSuffix(cursor: Cursor, name: string): string | null {
	if (name === 'NATIONAL') {
		return cursor.takeAnyKeyword(nationalSuffixes);
	}

	if (characterNames.has(name)) {
		return cursor.takeAnyKeyword(['LARGE OBJECT', 'VARYING']);
	}

	if (name === 'DOUBLE') {
		return cursor.takeAnyKeyword(['PRECISION']);
	}

	if (!integerNames.has(name)) {
		return null;
	}

	if (cursor.takeSymbol('(')) {
		if (cursor.current.kind === 'number') {
			cursor.advance();
		}

		cursor.expectSymbol(')');
	}

	return cursor.takeAnyKeyword(['SIGNED', 'UNSIGNED']);
}

function parseTypeArguments(cursor: Cursor, name: string): TypeArgument[] | null {
	if (!cursor.takeSymbol('(')) {
		return null;
	}

	const result: TypeArgument[] = [];

	while (!cursor.isSymbol(')')) {
		result.push(parseTypeArgument(cursor, name, result));

		if (!cursor.takeSymbol(',')) {
			break;
		}
	}

	cursor.expectSymbol(')');

	return result;
}

function parseTypeArgument(cursor: Cursor, typeName: string, previous: TypeArgument[]): TypeArgument {
	const start: number = cursor.position;

	if (aggregateNames.has(typeName)) {
		return parseAggregateArgument(cursor, previous);
	}

	if (cursor.current.kind === 'string') {
		const name: string = cursor.expectString();
		const value: string | null = cursor.takeSymbol('=') ? takeSignedNumber(cursor) : null;

		return { kind: 'enum', name, value, ...cursor.rangeFrom(start) };
	}

	if (typeName.toUpperCase() === 'JSON' || typeName === 'Dynamic') {
		return parseJsonArgument(cursor);
	}

	const isNamed: boolean = (typeName === 'Tuple' || typeName === 'Nested') && cursor.isName(1);

	if (!isNamed && (cursor.current.kind === 'number' || cursor.isSymbol('-') || cursor.isKeyword('NULL'))) {
		return { kind: 'value', value: parseExpression(cursor), ...cursor.rangeFrom(start) };
	}

	const name: Name | null = isNamed ? cursor.takeName() : null;

	return { kind: 'type', name, type: parseDataType(cursor), ...cursor.rangeFrom(start) };
}

function parseAggregateArgument(cursor: Cursor, previous: TypeArgument[]): TypeArgument {
	const start: number = cursor.position;
	const hasFunction: boolean = previous.some(
		(argument) => argument.kind === 'value' && argument.value.kind !== 'literal',
	);

	if (hasFunction) {
		return { kind: 'type', name: null, type: parseDataType(cursor), ...cursor.rangeFrom(start) };
	}

	const isCall: boolean = cursor.isName() && cursor.isSymbol('(', 1);

	return {
		kind: 'value',
		value: isCall ? parseFunction(cursor) : parseExpression(cursor),
		...cursor.rangeFrom(start),
	};
}

function parseJsonArgument(cursor: Cursor): TypeArgument {
	const start: number = cursor.position;
	const path: TypeArgument | null = cursor.attempt(() => parseJsonPath(cursor, start));

	if (path) {
		return path;
	}

	if (cursor.takeKeyword('SKIP')) {
		if (cursor.takeKeyword('REGEXP')) {
			cursor.expectString();
		} else {
			parseCompoundIdentifier(cursor);
		}

		return { kind: 'option', ...cursor.rangeFrom(start) };
	}

	if (cursor.isKeyword('SHARED') && !cursor.isSymbol('=', 1)) {
		cursor.advance();

		return parseJsonPath(cursor, start);
	}

	parseCompoundIdentifier(cursor);
	cursor.expectSymbol('=');
	takeSignedNumber(cursor);

	return { kind: 'option', ...cursor.rangeFrom(start) };
}

function parseJsonPath(cursor: Cursor, start: number): TypeArgument {
	const { parts, start: nameStart, end: nameEnd } = parseCompoundIdentifier(cursor);

	if (parts.length === 1 && parts[0].text.toUpperCase() === 'SKIP' && !parts[0].isQuoted) {
		return fail();
	}

	const name: Name = {
		text: parts.map(({ text }) => text).join('.'),
		isQuoted: parts.some(({ isQuoted }) => isQuoted),
		start: nameStart,
		end: nameEnd,
	};
	const type: DataType = parseDataType(cursor);
	const range: SourceRange = cursor.rangeFrom(start);

	return cursor.isSymbol(',') || cursor.isSymbol(')') ? { kind: 'type', name, type, ...range } : fail();
}

function takeSignedNumber(cursor: Cursor): string {
	const start: number = cursor.position;

	cursor.takeSymbol('-');

	if (cursor.current.kind !== 'number') {
		fail();
	}

	cursor.advance();

	const { start: from, end }: SourceRange = cursor.rangeFrom(start);

	return cursor.sql.slice(from, end).replace(/\s/g, '');
}
