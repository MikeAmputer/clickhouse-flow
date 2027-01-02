/**
 * Finds the columns that a table function returns. functions.ts says how to find them for each function:
 *
 *   fixed       always the same: `number` of numbers(10)
 *   structure   the first argument, counted from `from`, that is a list of columns, or an argument with this name:
 *               url('https://example.com', 'CSV', 'id UInt64, name String'), s3(files, structure = 'id UInt64')
 *   values      a list of columns, if it is the first of two or more arguments. If not, the columns are c1, c2 ...:
 *               values('id UInt8', 1, 2) has `id`, values((1, 'a'), (2, 'b')) has `c1` and `c2`
 *
 * `argumentCount` is for format(): in format(CSV, 'id UInt8', '1') the second argument is a list of columns, but in
 * format(CSV, 'some text') it is the data.
 *
 * The result is null if the server finds the columns by reading the data: url('https://example.com/a.csv').
 */
import { parseColumnList, type ColumnDefinition, type Expression, type FunctionCall } from '@/app/schema/parser';

export type FunctionColumnsRule =
	| { kind: 'fixed'; names: readonly string[] }
	| { kind: 'structure'; from: number; argumentCount?: number }
	| { kind: 'values'; canHaveStructure: boolean };

export type FunctionColumn = {
	name: string;
	defaultKind: string | null;
};

export function readFunctionColumns(
	{ arguments: args }: FunctionCall,
	rule: FunctionColumnsRule,
): FunctionColumn[] | null {
	const items: readonly Expression[] = args ?? [];

	switch (rule.kind) {
		case 'fixed':
			return rule.names.map(createColumn);
		case 'structure':
			return rule.argumentCount === undefined || rule.argumentCount === items.length
				? findStructure(items, rule.from)
				: null;
		case 'values':
			return (rule.canHaveStructure && items.length > 1 ? readStructure(items[0]) : null) ?? nameValues(items);
	}
}

function findStructure(items: readonly Expression[], from: number): FunctionColumn[] | null {
	return items.reduce<FunctionColumn[] | null>(
		(found, item, index) => found ?? readNamedStructure(item) ?? (index >= from ? readStructure(item) : null),
		null,
	);
}

function readNamedStructure(item: Expression): FunctionColumn[] | null {
	const [name, value] = (item.kind === 'function' && item.name === 'equals' && item.arguments) || [];

	return name?.kind === 'identifier' && name.parts[0].text === 'structure' ? readStructure(value) : null;
}

function readStructure(item: Expression): FunctionColumn[] | null {
	return item.kind === 'string' ? (parseColumnList(item.value)?.flatMap(toFunctionColumns) ?? null) : null;
}

function toFunctionColumns({ name: { text }, type, default: value }: ColumnDefinition): FunctionColumn[] {
	const defaultKind: string | null = value?.kind ?? null;

	return type?.name === 'Nested'
		? (type.arguments ?? []).flatMap((item) =>
				item.kind === 'type' && item.name ? [{ name: `${text}.${item.name.text}`, defaultKind }] : [],
			)
		: [{ name: text, defaultKind }];
}

function nameValues([first]: readonly Expression[]): FunctionColumn[] | null {
	const count: number = first?.kind === 'function' && first.name === 'tuple' ? (first.arguments ?? []).length : 1;

	return first ? Array.from({ length: count }, (_, index) => createColumn(`c${index + 1}`)) : null;
}

function createColumn(name: string): FunctionColumn {
	return { name, defaultKind: null };
}
