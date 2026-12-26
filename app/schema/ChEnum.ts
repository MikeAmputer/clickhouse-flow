/**
 * Enum column types, as system.columns reports them (always sized, numbered and sorted by number):
 *
 *   Enum8('name' = number, ...)
 *   Enum16('name' = number, ...)
 *
 * An Enum may be wrapped in Array, Nullable and LowCardinality. A name may contain commas, parentheses
 * and quotes escaped as \' or ''.
 */

import { parseDataType, type DataType, type TypeArgument } from './parser';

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
const wrappers: ReadonlySet<string> = new Set(['Array', 'Nullable', 'LowCardinality']);
const enumNames: ReadonlySet<string> = new Set(['Enum8', 'Enum16']);

export function parseEnumType(type: string): EnumType | null {
	const parsed: DataType | null = parseDataType(type);
	const members: TypeArgument[] = (parsed && findMembers(parsed)) ?? [];
	const values: EnumValue[] = members.flatMap((member) =>
		member.kind === 'enum' && member.value !== null ? [{ name: `'${member.name}'`, number: member.value }] : [],
	);

	if (values.length === 0 || values.length !== members.length) {
		return null;
	}

	const opening: string = type.slice(0, members[0].start);
	const closing: string = type.slice(members[members.length - 1].end);
	const lines: string = members.map(({ start, end }) => `${definitionIndent}${type.slice(start, end)}`).join(',\n');

	return { label: `${opening}…${closing}`, definition: `${opening}\n${lines}\n${closing}`, values };
}

function findMembers({ name, arguments: args }: DataType): TypeArgument[] | null {
	const [first] = args ?? [];

	if (enumNames.has(name)) {
		return args;
	}

	return wrappers.has(name) && first?.kind === 'type' ? findMembers(first.type) : null;
}
