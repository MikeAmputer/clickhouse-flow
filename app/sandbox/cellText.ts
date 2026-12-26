import { parseTupleField, parseType, type ParsedType } from './columnTypes';
import { quoteString } from '@/app/schema/parser';
import type { SandboxCell } from './session';

type JsonObject = Record<string, unknown>;

const numericTypeRegex = /^(?:U?Int\d+|B?Float\d+|Decimal\d*|Interval\w+)$/;
const textTypeRegex = /^(?:String|FixedString|Enum\d*|Variant|Dynamic)$/;
const shortTypeRegex = /^(?:Date|Time|UUID$|IPv[46]$)/;
const containerTypes: ReadonlySet<string> = new Set(['Array', 'Map', 'Tuple']);
const isoDateRegex = /^\d{4}-\d{2}-\d{2}(?=[T ]\d)/;
const untypedNames: ReadonlySet<string> = new Set(['Variant', 'Dynamic']);

export function toCell(value: unknown, type: string): SandboxCell {
	if (value === null || value === undefined) {
		return null;
	}

	const parsed: ParsedType = parseType(type);

	if (typeof value !== 'object') {
		return toScalar(value, parsed);
	}

	return containerTypes.has(parsed.name) || (untypedNames.has(parsed.name) && Array.isArray(value))
		? toLiteral(value, type)
		: JSON.stringify(value);
}

export function isNullWord(text: string, type: string): boolean {
	const { name, isNullable } = parseType(type);

	return text === 'NULL' && isNullable && !textTypeRegex.test(name);
}

function toLiteral(value: unknown, type: string): string {
	if (value === null || value === undefined) {
		return 'NULL';
	}

	const parsed: ParsedType = parseType(type);
	const { name, args } = parsed;

	if (untypedNames.has(name)) {
		return toUntypedLiteral(value);
	}

	if (typeof value !== 'object') {
		const text: string = toScalar(value, parsed);

		return isWrittenBare(name) ? text : quoteString(text);
	}

	if (name === 'Array' && Array.isArray(value)) {
		return `[${value.map((item) => toLiteral(item, args[0])).join(',')}]`;
	}

	if (name === 'Map') {
		const pairs: string[] = Object.entries(value).map(
			([key, item]) => `${toLiteral(key, args[0])}:${toLiteral(item, args[1])}`,
		);

		return `{${pairs.join(',')}}`;
	}

	if (name === 'Tuple') {
		const items: string[] = args.map(parseTupleField).map((field, index) => {
			const item: unknown = Array.isArray(value)
				? (value as unknown[])[index]
				: (value as JsonObject)[field.name ?? String(index + 1)];

			return toLiteral(item, field.type);
		});

		return `(${items.join(',')})`;
	}

	return quoteString(JSON.stringify(value));
}

function toUntypedLiteral(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => toLiteral(item, 'Dynamic')).join(',')}]`;
	}

	if (typeof value === 'object') {
		return quoteString(JSON.stringify(value));
	}

	const text: string = String(value);

	return typeof value === 'string' && text === value ? quoteString(text) : text;
}

function toScalar(value: unknown, { name }: ParsedType): string {
	if (typeof value === 'boolean' && numericTypeRegex.test(name)) {
		return value ? '1' : '0';
	}

	const text: string = String(value);

	return name === 'Date' || name === 'Date32' ? (isoDateRegex.exec(text)?.[0] ?? text) : text;
}

export function isWrittenBare(name: string): boolean {
	return numericTypeRegex.test(name) || name === 'Bool';
}

export function canBeLong(type: string): boolean {
	const { name } = parseType(type);

	return !isWrittenBare(name) && !shortTypeRegex.test(name);
}
