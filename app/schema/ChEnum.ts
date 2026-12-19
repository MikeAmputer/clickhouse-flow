/**
 * Enum column types, as system.columns reports them (always sized, numbered and sorted by number):
 *
 *   Enum8('name' = number, ...)
 *   Enum16('name' = number, ...)
 *
 * An Enum may be wrapped in Array, Nullable and LowCardinality. A name may contain commas, parentheses
 * and quotes escaped as \' or ''.
 */

import { unquote } from './ChQuoting';

export type EnumValue = {
	name: string;
	number: string;
};

export type EnumType = {
	label: string;
	definition: string;
	values: EnumValue[];
};

const definitionIndent = '    ';
const enumTypeRegex =
	/^((?:(?:Array|Nullable|LowCardinality)\()*Enum(?:8|16)\()('(?:[^'\\]|\\.|'')*' = -?\d+(?:, '(?:[^'\\]|\\.|'')*' = -?\d+)*)(\)+)$/;
const enumValueRegex = /('(?:[^'\\]|\\.|'')*') = (-?\d+)/g;

export function parseEnumType(type: string): EnumType | null {
	const match: RegExpExecArray | null = enumTypeRegex.exec(type);

	if (!match) {
		return null;
	}

	const [, opening, body, closing] = match;
	const tokens: RegExpExecArray[] = Array.from(body.matchAll(enumValueRegex));
	const lines: string = tokens.map(([token]) => `${definitionIndent}${token}`).join(',\n');
	const values: EnumValue[] = tokens.map(([, name, number]) => ({ name: `'${unquote(name)}'`, number }));

	return { label: `${opening}…${closing}`, definition: `${opening}\n${lines}\n${closing}`, values };
}
