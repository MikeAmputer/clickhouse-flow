/**
 * Column types that contain a Nested, as system.columns reports them:
 *
 *   Nested(name Type, `quoted name` Type, ...)  a column created with flatten_nested = 0
 *   Array(Nested(name Type, ...))               a Nested inside a flattened Nested
 *
 * The type of a field may contain commas, parentheses and quoted text (Decimal(10, 2), Enum8('a, b' = 1))
 * or another Nested. Other types with a list of fields or values, which can be long and contain each other:
 *
 *   Enum8('name' = number, ...), Enum16('name' = number, ...)
 *   Tuple(Type, ...), Tuple(name Type, ...)
 *   Variant(Type, ...)
 *   JSON(parameter=number, `path` Type, SKIP `path`, SKIP REGEXP 'text')
 *
 * A name is quoted unless it consists of letters, digits and underscores.
 */

import { blankQuoted, unquote } from './ChQuoting';

export type NestedField = {
	name: string;
	type: string;
};

export type NestedType = {
	label: string;
	fields: NestedField[];
};

type NestedParts = {
	opening: string;
	fields: string[];
	closing: string;
};

export const maxInlineTypeLength = 40;

const definitionIndent = '    ';
const nestedOpeningRegex = /^(?:Array\()*Nested\(/;
const nestedFieldRegex = /^(`(?:[^`\\]|\\.|``)*`|\w+)\s+(\S[\s\S]*)$/;
const typeCallRegex = /^(\w+)\(([\s\S]*)\)$/;
const listTypeRegex = /^(?:Nested|Tuple|Enum8|Enum16|Variant|JSON)$/;

export function parseNestedType(type: string): NestedType | null {
	const parts: NestedParts | null = splitNestedType(type);

	if (!parts) {
		return null;
	}

	const fields: (NestedField | null)[] = parts.fields.map(parseField);

	return fields.every((field) => field !== null) ? { label: `${parts.opening}…${parts.closing}`, fields } : null;
}

export function listNestedFields(column: NestedField): NestedField[] {
	return (parseNestedType(column.type)?.fields ?? []).map(({ name, type }) => ({
		name: `${column.name}.${name}`,
		type,
	}));
}

export function formatType(type: string): string {
	const match: RegExpExecArray | null = typeCallRegex.exec(type);

	if (!match) {
		return type;
	}

	const [, name, body] = match;
	const items: string[] = splitFields(body).map(formatField);
	const hasLines: boolean = items.some((item) => item.includes('\n'));

	if (listTypeRegex.test(name) && (hasLines || name === 'Nested' || type.length > maxInlineTypeLength)) {
		return `${name}(\n${items.join(',\n').replace(/^/gm, definitionIndent)}\n)`;
	}

	return hasLines ? `${name}(${items.join(', ')})` : type;
}

function splitNestedType(type: string): NestedParts | null {
	const opening: string | undefined = nestedOpeningRegex.exec(type)?.[0];

	if (opening === undefined) {
		return null;
	}

	const closing: string = ')'.repeat(opening.split('(').length - 1);

	return { opening, fields: splitFields(type.slice(opening.length, -closing.length)), closing };
}

export function splitFields(text: string): string[] {
	const result: string[] = [];
	let depth: number = 0;
	let start: number = 0;

	Array.from(blankQuoted(text).matchAll(/[(),]/g)).forEach(({ 0: character, index }) => {
		if (character === '(') {
			depth++;
		} else if (character === ')') {
			depth--;
		} else if (depth === 0) {
			result.push(text.slice(start, index));
			start = index + 1;
		}
	});

	return [...result, text.slice(start)].map((field) => field.trim());
}

function formatField(text: string): string {
	const match: RegExpExecArray | null = nestedFieldRegex.exec(text);

	return match ? `${match[1]} ${formatType(match[2])}` : formatType(text);
}

function parseField(text: string): NestedField | null {
	const match: RegExpExecArray | null = nestedFieldRegex.exec(text);

	if (!match) {
		return null;
	}

	const [, name, type] = match;

	return { name: name.startsWith('`') ? unquote(name) : name, type };
}
