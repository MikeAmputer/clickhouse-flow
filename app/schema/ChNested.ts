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

import { parseDataType, type DataType, type TypeArgument } from './parser';

export type NestedField = {
	name: string;
	type: string;
};

export type NestedType = {
	label: string;
	fields: NestedField[];
};

export const maxInlineTypeLength = 40;

const definitionIndent = '    ';
const listTypes: ReadonlySet<string> = new Set(['Nested', 'Tuple', 'Enum8', 'Enum16', 'Variant', 'JSON']);
const typesWithFields: ReadonlySet<string> = new Set(['Nested', 'Tuple', 'JSON', 'Object']);

export function parseNestedType(type: string): NestedType | null {
	const parsed: DataType | null = parseDataType(type);
	const members: TypeArgument[] = (parsed && findNestedMembers(parsed)) ?? [];
	const fields: NestedField[] = members.flatMap((member) =>
		member.kind === 'type' && member.name
			? [{ name: member.name.text, type: type.slice(member.type.start, member.type.end) }]
			: [],
	);

	return fields.length > 0 && fields.length === members.length
		? { label: `${type.slice(0, members[0].start)}…${type.slice(members[members.length - 1].end)}`, fields }
		: null;
}

export function listNestedFields(column: NestedField): NestedField[] {
	return (parseNestedType(column.type)?.fields ?? []).map(({ name, type }) => ({
		name: `${column.name}.${name}`,
		type,
	}));
}

export function hasFields(type: string): boolean {
	const parsed: DataType | null = parseDataType(type);

	return parsed !== null && containsType(parsed, typesWithFields);
}

export function formatType(type: string): string {
	const parsed: DataType | null = parseDataType(type);

	return parsed ? formatParsedType(type, parsed) : type;
}

function formatParsedType(sql: string, { name, arguments: args, start, end }: DataType): string {
	const type: string = sql.slice(start, end);

	if (!args || args.length === 0) {
		return type;
	}

	const items: string[] = args.map((argument) =>
		argument.kind === 'type'
			? `${sql.slice(argument.start, argument.type.start)}${formatParsedType(sql, argument.type)}`
			: sql.slice(argument.start, argument.end),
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

function containsType({ name, arguments: args }: DataType, names: ReadonlySet<string>): boolean {
	return (
		names.has(name) || (args ?? []).some((argument) => argument.kind === 'type' && containsType(argument.type, names))
	);
}
