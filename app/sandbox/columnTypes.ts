/**
 * Column types as system.columns reports them:
 *
 *   Name                                     String, Date, JSON
 *   Name(argument, ...)                      Decimal(10, 2), DateTime64(3, 'UTC'), Enum8('a' = 1)
 *   Nullable(Type), LowCardinality(Type)     wrappers that do not change how a value is written
 *   Array(Type), Map(Type, Type)
 *   Tuple(Type, ...), Tuple(name Type, ...)
 *   Nested(name Type, ...)                   the same values as Array(Tuple(name Type, ...))
 *   SimpleAggregateFunction(function, Type)  the same values as Type
 *   Point, Ring, Polygon, ...                the same values as Tuple(Float64, Float64) and arrays of it
 *   Variant(Type, ...), Dynamic              any of several types, or NULL
 */

import { parseDataType, type DataType, type TypeArgument } from '@/app/schema/parser';

export type ParsedType = {
	name: string;
	args: string[];
	isNullable: boolean;
};

export type TupleField = {
	name: string | null;
	type: string;
};

const geoTypes: ReadonlyMap<string, string> = new Map([
	['Point', 'Tuple(x Float64, y Float64)'],
	['MultiPoint', 'Array(Point)'],
	['Ring', 'Array(Point)'],
	['LineString', 'Array(Point)'],
	['MultiLineString', 'Array(LineString)'],
	['Polygon', 'Array(Ring)'],
	['MultiPolygon', 'Array(Polygon)'],
]);

export function parseType(type: string): ParsedType {
	const parsed: DataType | null = parseDataType(type);

	return parsed ? readType(type, parsed) : { name: type, args: [], isNullable: false };
}

export function parseTupleField(text: string): TupleField {
	const tuple: string = `Tuple(${text})`;
	const field: TypeArgument | undefined = parseDataType(tuple)?.arguments?.[0];

	return field?.kind === 'type' && field.name
		? { name: field.name.text, type: tuple.slice(field.type.start, field.type.end) }
		: { name: null, type: text };
}

function readType(sql: string, { name, arguments: typeArguments }: DataType): ParsedType {
	const [first] = typeArguments ?? [];

	if (first?.kind === 'type' && name === 'Nullable') {
		return { ...readType(sql, first.type), isNullable: true };
	}

	if (first?.kind === 'type' && name === 'LowCardinality') {
		return readType(sql, first.type);
	}

	const args: string[] = (typeArguments ?? []).map(({ start, end }) => sql.slice(start, end));

	if (name === 'Nested') {
		return { name: 'Array', args: [`Tuple(${args.join(', ')})`], isNullable: false };
	}

	const sameType: string | undefined = name === 'SimpleAggregateFunction' ? args[1] : geoTypes.get(name);

	return sameType === undefined
		? { name, args, isNullable: name === 'Variant' || name === 'Dynamic' }
		: parseType(sameType);
}
