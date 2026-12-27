/**
 * Reads the fields of a Nested or a Tuple column, and writes long types on several lines:
 *
 *   Nested(name String, price Float64)   a column created with flatten_nested = 0
 *   Array(Nested(name String))           a Nested inside another Nested
 *   Map(String, Tuple(a UInt8, b Date))  a Tuple inside other types, if there is only one
 *   Tuple(UInt8, Date)                   the fields have no names, so they are 1 and 2, as in `column.1`
 *
 * `parseNestedType` and `parseTupleType` are for the canvas. `listFields` finds the fields of both kinds anywhere in a
 * type, also in `Variant(String, Tuple(a UInt8))`, for the search of MCP.
 *
 * `formatType` also splits Tuple, Enum, Variant and JSON, because they can be long too.
 */

import { parseDataType, textOf, type DataType, type TypeArgument } from './parser';

export type NestedField = {
	name: string;
	type: string;
};

export type NestedType = {
	label: string;
	fields: NestedField[];
};

export type TypeField = {
	name: string;
	member: TypeMember;
};

type TypeMember = Extract<TypeArgument, { kind: 'type' }>;

export const maxInlineTypeLength = 40;

const definitionIndent = '    ';
const listTypes: ReadonlySet<string> = new Set(['Nested', 'Tuple', 'Enum8', 'Enum16', 'Variant', 'JSON']);
const tupleWrappers: ReadonlySet<string> = new Set([
	'Array',
	'Nullable',
	'Map',
	'SimpleAggregateFunction',
	'AggregateFunction',
]);
const fieldListTypes: ReadonlySet<string> = new Set(['Nested', 'Tuple']);
const typesWithFields: ReadonlySet<string> = new Set(['Nested', 'Tuple', 'JSON', 'Object']);

export function parseNestedType(type: string): NestedType | null {
	const parsed: DataType | null = parseDataType(type);
	const members: TypeArgument[] = (parsed && findNestedMembers(parsed)) ?? [];
	const fields: NestedField[] = members.flatMap((member) =>
		member.kind === 'type' && member.name ? [{ name: member.name.text, type: textOf(type, member.type) }] : [],
	);

	return fields.length > 0 && fields.length === members.length ? { label: shortenList(type, members), fields } : null;
}

export function parseTupleType(type: string): NestedType | null {
	const parsed: DataType | null = parseDataType(type);
	const members: TypeArgument[] = (parsed && findTupleMembers(parsed)) ?? [];
	const fields: NestedField[] = members.flatMap((member, index) =>
		member.kind === 'type' ? [{ name: nameField(member, index), type: textOf(type, member.type) }] : [],
	);

	return fields.length > 0 && fields.length === members.length ? { label: shortenList(type, members), fields } : null;
}

export function listFields({ name, type }: NestedField): NestedField[] {
	const parsed: DataType | null = parseDataType(type);

	return (parsed ? findFields(parsed) : []).map((field) => ({
		name: `${name}.${field.name}`,
		type: textOf(type, field.member.type),
	}));
}

export function findFields({ name, arguments: args }: DataType): TypeField[] {
	return (args ?? []).flatMap((member, index): TypeField[] => {
		if (member.kind !== 'type') {
			return [];
		}

		return fieldListTypes.has(name) ? [{ name: nameField(member, index), member }] : findFields(member.type);
	});
}

export function hasFields(type: string): boolean {
	const parsed: DataType | null = parseDataType(type);

	return parsed !== null && containsType(parsed, typesWithFields);
}

export function formatType(type: string): string {
	const parsed: DataType | null = parseDataType(type);

	return parsed ? formatParsedType(type, parsed) : type;
}

function formatParsedType(sql: string, parsed: DataType): string {
	const { name, arguments: args }: DataType = parsed;
	const type: string = textOf(sql, parsed);

	if (!args || args.length === 0) {
		return type;
	}

	const items: string[] = args.map((argument) =>
		argument.kind === 'type'
			? `${sql.slice(argument.start, argument.type.start)}${formatParsedType(sql, argument.type)}`
			: textOf(sql, argument),
	);
	const hasLines: boolean = items.some((item) => item.includes('\n'));

	if (listTypes.has(name) && (hasLines || name === 'Nested' || type.length > maxInlineTypeLength)) {
		return `${name}(\n${items.join(',\n').replace(/^/gm, definitionIndent)}\n)`;
	}

	return hasLines ? `${name}(${items.join(', ')})` : type;
}

function findNestedMembers({ name, arguments: args }: DataType): TypeArgument[] | null {
	const [first] = args ?? [];

	if (name === 'Nested') {
		return args;
	}

	return name === 'Array' && first?.kind === 'type' ? findNestedMembers(first.type) : null;
}

function findTupleMembers({ name, arguments: args }: DataType): TypeArgument[] | null {
	if (name === 'Tuple') {
		return args;
	}

	const found: TypeArgument[][] = tupleWrappers.has(name)
		? (args ?? []).flatMap((argument) => {
				const members: TypeArgument[] | null = argument.kind === 'type' ? findTupleMembers(argument.type) : null;

				return members ? [members] : [];
			})
		: [];

	return found.length === 1 ? found[0] : null;
}

function nameField({ name }: TypeMember, index: number): string {
	return name?.text ?? String(index + 1);
}

function shortenList(type: string, members: TypeArgument[]): string {
	return `${type.slice(0, members[0].start)}…${type.slice(members[members.length - 1].end)}`;
}

function containsType({ name, arguments: args }: DataType, names: ReadonlySet<string>): boolean {
	return (
		names.has(name) || (args ?? []).some((argument) => argument.kind === 'type' && containsType(argument.type, names))
	);
}
