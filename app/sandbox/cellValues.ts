/**
 * Values with several parts, as ClickHouse writes them in a cell:
 *
 *   ['a','b']              Array
 *   [('a',1),('b',2)]      Nested, an Array of Tuple
 *   ('a',1)                Tuple, with one field also as ('a',)
 *   {'a':1,'b':2}          Map
 *
 * Inside them numbers, true, false and NULL are bare. Everything else is quoted, with \' and '' escapes.
 */

import { parseEnumType } from '@/app/schema/ChEnum';
import { unquote } from '@/app/schema/ChQuoting';
import { quoteString } from './rewrite';
import { parseTupleField, parseType, type ParsedType } from './columnTypes';
import { isWrittenBare } from './pasteRows';
import type { SandboxCell } from './session';

export type CellValue = string | null | CellValue[];

export type ValueField = {
	name: string;
	type: string;
};

export type ValueShape = {
	fields: ValueField[];
	isList: boolean;
};

export type EmptyValue = {
	text: 'default' | 'NULL' | 'empty';
	value: SandboxCell | undefined;
};

type SpreadField = ValueField & {
	path: number[];
};

type TokenReader = {
	tokens: string[];
	position: number;
};

type ReadValue = (reader: TokenReader) => CellValue;

const tokenRegex = /\s*('(?:[^'\\]|\\[\s\S]|'')*'|[[\](){},:]|[^\s[\](){},:']+)\s*/gy;
const punctuationRegex = /^[[\](){},:]$/;
const bareValueRegex = /^[\w.+-]+$/;
const unsupportedTypeRegex = /^(?:Variant|Dynamic|Object|AggregateFunction|Geometry|QBit)$/;

const blankValues: Record<string, string> = {
	Bool: 'false',
	Date: '1970-01-01',
	Date32: '1970-01-01',
	DateTime: '1970-01-01 00:00:00',
	DateTime64: '1970-01-01 00:00:00',
	Time: '00:00:00',
	Time64: '00:00:00',
	UUID: '00000000-0000-0000-0000-000000000000',
	IPv4: '0.0.0.0',
	IPv6: '::',
	JSON: '{}',
};

export function describeShape(type: string): ValueShape | null {
	const shape: ValueShape | null = describeParts(type);

	return shape && { ...shape, fields: spreadFields(shape.fields).map(({ name, type }) => ({ name, type })) };
}

export function toItems(value: CellValue[], type: string): CellValue[][] {
	const fields: SpreadField[] = spreadFields((describeParts(type) as ValueShape).fields);

	return toParts(value, type).map((part) => fields.map(({ path }) => readAt(part, path)));
}

export function fromItems(items: CellValue[][], type: string): CellValue[] {
	const fields: SpreadField[] = spreadFields((describeParts(type) as ValueShape).fields);

	return fromParts(
		items.map((item) => {
			const part: CellValue[] = [];

			fields.forEach(({ path }, position) => writeAt(part, path, item[position]));

			return part;
		}),
		type,
	);
}

export function spreadFields(fields: readonly ValueField[], path: readonly number[] = []): SpreadField[] {
	return fields.flatMap((field, index): SpreadField[] => {
		const parsed: ParsedType = parseType(field.type);
		const fieldPath: number[] = [...path, index];

		if (parsed.name !== 'Tuple') {
			return [{ ...field, path: fieldPath }];
		}

		return spreadFields(listTupleFields(parsed), fieldPath).map((inner) => ({
			...inner,
			name: field.name ? `${field.name}.${inner.name}` : inner.name,
		}));
	});
}

function describeParts(type: string): ValueShape | null {
	const { name, args } = parseType(type);

	if (!isSupported(type)) {
		return null;
	}

	switch (name) {
		case 'Array': {
			const item: ParsedType = parseType(args[0]);

			return { fields: item.name === 'Tuple' ? listTupleFields(item) : [{ name: '', type: args[0] }], isList: true };
		}
		case 'Map':
			return {
				fields: [
					{ name: 'key', type: args[0] },
					{ name: 'value', type: args[1] },
				],
				isList: true,
			};
		case 'Tuple':
			return { fields: listTupleFields({ name, args, isNullable: false }), isList: false };
		default:
			return null;
	}
}

function toParts(value: CellValue[], type: string): CellValue[][] {
	const { name, args } = parseType(type);

	if (name === 'Tuple') {
		return [value];
	}

	return name === 'Map' || parseType(args[0]).name === 'Tuple' ? (value as CellValue[][]) : value.map((item) => [item]);
}

function fromParts(items: CellValue[][], type: string): CellValue[] {
	const { name, args } = parseType(type);

	if (name === 'Tuple') {
		return items[0];
	}

	return name === 'Map' || parseType(args[0]).name === 'Tuple' ? items : items.map(([item]) => item);
}

export function parseCellValue(text: string, type: string): CellValue[] | null {
	const matches: RegExpExecArray[] = Array.from(text.matchAll(tokenRegex));
	const readLength: number = matches.reduce((sum, [match]) => sum + match.length, 0);
	const reader: TokenReader = { tokens: matches.map(([, token]) => token), position: 0 };

	if (readLength !== text.length) {
		return null;
	}

	try {
		const value: CellValue = composeReader(type)(reader);

		return Array.isArray(value) && reader.position === reader.tokens.length ? value : null;
	} catch {
		return null;
	}
}

export function formatCellValue(value: CellValue, type: string): string {
	if (value === null) {
		return 'NULL';
	}

	const { name, args } = parseType(type);

	if (!Array.isArray(value)) {
		return isWrittenBare(name) && bareValueRegex.test(value) ? value : quoteString(value);
	}

	if (name === 'Map') {
		const pairs: string[] = (value as CellValue[][]).map(
			([key, item]) => `${formatCellValue(key, args[0])}:${formatCellValue(item, args[1])}`,
		);

		return `{${pairs.join(',')}}`;
	}

	if (name === 'Tuple') {
		return `(${args.map((arg, index) => formatCellValue(value[index], parseTupleField(arg).type)).join(',')})`;
	}

	return `[${value.map((item) => formatCellValue(item, args[0])).join(',')}]`;
}

export function composeBlankValue(type: string): CellValue {
	const { name, args, isNullable } = parseType(type);

	if (isNullable) {
		return null;
	}

	if (name === 'Array' || name === 'Map') {
		return [];
	}

	if (name === 'Tuple') {
		return args.map((arg) => composeBlankValue(parseTupleField(arg).type));
	}

	return listEnumNames(type)?.[0] ?? blankValues[name] ?? (isWrittenBare(name) ? '0' : '');
}

export function listEmptyValues(type: string, defaultKind: string | null): EmptyValue[] {
	const { name, isNullable } = parseType(type);
	const isText: boolean = name === 'String' || name === 'FixedString';
	const isNullByDefault: boolean = isNullable && defaultKind === '';
	const values: EmptyValue[] = [];

	if (defaultKind !== null) {
		values.push({ text: isNullByDefault ? 'NULL' : 'default', value: undefined });
	}

	if (isNullable && !isNullByDefault) {
		values.push({ text: 'NULL', value: null });
	}

	if (isText && (isNullable || defaultKind !== '')) {
		values.push({ text: 'empty', value: '' });
	}

	return values;
}

export function listEnumNames(type: string): string[] | null {
	const { name, args } = parseType(type);

	return name.startsWith('Enum')
		? (parseEnumType(`${name}(${args.join(', ')})`)?.values.map((value) => value.name.slice(1, -1)) ?? null)
		: null;
}

function readAt(value: CellValue[], path: readonly number[]): CellValue {
	return path.reduce<CellValue>((inner, index) => (inner as CellValue[])[index], value);
}

function writeAt(value: CellValue[], path: readonly number[], written: CellValue): void {
	const parent: CellValue[] = path.slice(0, -1).reduce<CellValue[]>((inner, index) => {
		inner[index] ??= [];

		return inner[index] as CellValue[];
	}, value);

	parent[path[path.length - 1]] = written;
}

function listTupleFields({ args }: ParsedType): ValueField[] {
	return args.map((arg, index) => {
		const { name, type } = parseTupleField(arg);

		return { name: name ?? String(index + 1), type };
	});
}

function isSupported(type: string): boolean {
	const { name, args } = parseType(type);

	switch (name) {
		case 'Array':
		case 'Map':
			return args.every(isSupported);
		case 'Tuple':
			return args.every((arg) => isSupported(parseTupleField(arg).type));
		default:
			return !unsupportedTypeRegex.test(name);
	}
}

function composeReader(type: string): ReadValue {
	const { name, args } = parseType(type);

	switch (name) {
		case 'Array': {
			const readItem: ReadValue = composeReader(args[0]);

			return (reader) => readItems(reader, '[', ']', () => readItem(reader));
		}
		case 'Map': {
			const [readKey, readItem] = args.map(composeReader);

			return (reader) =>
				readItems(reader, '{', '}', () => {
					const key: CellValue = readKey(reader);

					expectToken(reader, ':');

					return [key, readItem(reader)];
				});
		}
		case 'Tuple': {
			const readFields: ReadValue[] = args.map((arg) => composeReader(parseTupleField(arg).type));

			return (reader) => {
				const items: CellValue[] = readItems(reader, '(', ')', (index) => {
					if (index >= readFields.length) {
						throw new Error('There are too many fields.');
					}

					return readFields[index](reader);
				});

				if (items.length !== readFields.length) {
					throw new Error('A field is missing.');
				}

				return items;
			};
		}
		default:
			return readScalar;
	}
}

function readItems(
	reader: TokenReader,
	opening: string,
	closing: string,
	readItem: (index: number) => CellValue,
): CellValue[] {
	const items: CellValue[] = [];

	expectToken(reader, opening);

	while (reader.tokens[reader.position] !== closing) {
		items.push(readItem(items.length));

		if (reader.tokens[reader.position] !== closing) {
			expectToken(reader, ',');
		}
	}

	reader.position++;

	return items;
}

function readScalar(reader: TokenReader): CellValue {
	const token: string | undefined = reader.tokens[reader.position++];

	if (token === undefined || punctuationRegex.test(token)) {
		throw new Error('A value is missing.');
	}

	if (token === 'NULL') {
		return null;
	}

	return token.startsWith("'") ? unquote(token) : token;
}

function expectToken(reader: TokenReader, expected: string): void {
	if (reader.tokens[reader.position++] !== expected) {
		throw new Error(`"${expected}" is missing.`);
	}
}
