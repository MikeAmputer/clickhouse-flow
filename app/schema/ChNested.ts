/**
 * Column types that contain a Nested, as system.columns reports them:
 *
 *   Nested(name Type, `quoted name` Type, ...)  a column created with flatten_nested = 0
 *   Array(Nested(name Type, ...))               a Nested inside a flattened Nested
 *
 * The type of a field may contain commas, parentheses and quoted text (Decimal(10, 2), Enum8('a, b' = 1))
 * or another Nested.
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

const definitionIndent = '    ';
const nestedOpeningRegex = /^(?:Array\()*Nested\(/;
const nestedFieldRegex = /^(`(?:[^`\\]|\\.|``)*`|[^\s`]+)\s+(\S[\s\S]*)$/;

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

export function formatNestedType(type: string): string {
	const parts: NestedParts | null = splitNestedType(type);

	if (!parts) {
		return type;
	}

	const fields: string = parts.fields.map(formatField).join(',\n').replace(/^/gm, definitionIndent);

	return `${parts.opening}\n${fields}\n${parts.closing}`;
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

	return match ? `${match[1]} ${formatNestedType(match[2])}` : text;
}

function parseField(text: string): NestedField | null {
	const match: RegExpExecArray | null = nestedFieldRegex.exec(text);

	if (!match) {
		return null;
	}

	const [, name, type] = match;

	return { name: name.startsWith('`') ? unquote(name) : name, type };
}
