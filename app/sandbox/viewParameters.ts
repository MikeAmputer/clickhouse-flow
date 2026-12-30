/**
 * Values for the parameters of a view, such as {since:Date} in its query. ClickHouse takes them in the FROM of a query:
 *
 *   SELECT * FROM shop.recent_orders(since = {since:Date})
 *
 * Values are sent as query parameters, so no value becomes a part of the SQL. Two kinds need another form:
 *
 *   Array, Map, Tuple     sent as a String and converted by CAST, because the client escapes the quotes inside the value.
 *                         CAST does not read a Map on its own, so the value is read as a tuple with one item
 *   Identifier            the name of a column, which a view takes as a String
 */
import type { ViewParameter } from '@/app/schema/definition';
import { quoteIdentifier, quoteString } from '@/app/schema/parser';
import { composeBlankValue, describeShape, formatCellValue, listEnumNames } from './cellValues';
import { parseType } from './columnTypes';
import type { SandboxCell, SandboxInputRow } from './session';

export type ViewCall = {
	arguments: string;
	params: Record<string, SandboxCell>;
};

const textTypes: ReadonlySet<string> = new Set(['String', 'FixedString']);
const identifierType = 'Identifier';

export function composeStartValue(type: string): SandboxCell | undefined {
	const { name, isNullable } = parseType(type);

	if (isNullable) {
		return null;
	}

	if (describeShape(type)) {
		return formatCellValue(composeBlankValue(type), type);
	}

	return listEnumNames(type)?.[0] ?? (textTypes.has(name) ? '' : undefined);
}

export function composeStartValues(parameters: readonly ViewParameter[]): SandboxInputRow {
	return Object.fromEntries(
		parameters.flatMap(({ name, type }): [string, SandboxCell][] => {
			const value: SandboxCell | undefined = composeStartValue(type);

			return value === undefined ? [] : [[name, value]];
		}),
	);
}

export function listMissingValues(parameters: readonly ViewParameter[], values: SandboxInputRow): string[] {
	return parameters.flatMap(({ name }) => (Object.hasOwn(values, name) ? [] : [name]));
}

export function composeViewCall(parameters: readonly ViewParameter[], values: SandboxInputRow): ViewCall {
	return {
		arguments: parameters
			.map(({ name, type }) => `${quoteIdentifier(name)} = ${composeArgument(name, type, values[name])}`)
			.join(', '),
		params: Object.fromEntries(parameters.map(({ name }) => [name, values[name]])),
	};
}

function composeArgument(name: string, type: string, value: SandboxCell): string {
	if (type === identifierType) {
		return `{${name}:String}`;
	}

	return value !== null && describeShape(type)
		? `tupleElement(CAST(concat('(', {${name}:String}, ')'), ${quoteString(`Tuple(${type})`)}), 1)`
		: `{${name}:${type}}`;
}
