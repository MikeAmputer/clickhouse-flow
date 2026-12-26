/**
 * Reads the values of an Enum column. The type may be inside Array, Nullable or LowCardinality:
 *
 *   Enum8('new' = 1, 'paid' = 2)
 *   Array(Nullable(Enum16('new' = 1, 'paid' = 2)))
 *
 * For long types it also gives a short label, Enum8(…), and a definition with one value per line.
 */

import { parseDataType, textOf, type DataType, type TypeArgument } from './parser';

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
	const lines: string = members.map((member) => `${definitionIndent}${textOf(type, member)}`).join(',\n');

	return { label: `${opening}…${closing}`, definition: `${opening}\n${lines}\n${closing}`, values };
}

function findMembers({ name, arguments: args }: DataType): TypeArgument[] | null {
	const [first] = args ?? [];

	if (enumNames.has(name)) {
		return args;
	}

	return wrappers.has(name) && first?.kind === 'type' ? findMembers(first.type) : null;
}
