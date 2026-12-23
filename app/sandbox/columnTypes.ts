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

import { unquote } from '@/app/schema/ChQuoting';
import { splitFields } from '@/app/schema/ChNested';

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

const typeRegex = /^(\w+)(?:\(([\s\S]*)\))?$/;
const tupleFieldRegex = /^(`(?:[^`\\]|\\.|``)*`|\w+)\s+(\S[\s\S]*)$/;

export function parseType(type: string): ParsedType {
	const match: RegExpExecArray | null = typeRegex.exec(type.trim());

	if (!match) {
		return { name: type, args: [], isNullable: false };
	}

	const [, name, body] = match;

	if (name === 'Nullable') {
		return { ...parseType(body), isNullable: true };
	}

	if (name === 'LowCardinality') {
		return parseType(body);
	}

	if (name === 'Nested') {
		return { name: 'Array', args: [`Tuple(${body})`], isNullable: false };
	}

	const args: string[] = body ? splitFields(body) : [];
	const sameType: string | undefined = name === 'SimpleAggregateFunction' ? args[1] : geoTypes.get(name);

	return sameType === undefined
		? { name, args, isNullable: name === 'Variant' || name === 'Dynamic' }
		: parseType(sameType);
}

export function parseTupleField(text: string): TupleField {
	const match: RegExpExecArray | null = tupleFieldRegex.exec(text);

	if (!match) {
		return { name: null, type: text };
	}

	const [, name, type] = match;

	return { name: name.startsWith('`') ? unquote(name) : name, type };
}
