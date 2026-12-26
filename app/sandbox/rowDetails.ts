import { parseType } from './columnTypes';
import { quoteIdentifier } from '@/app/schema/parser';
import type { SandboxCell, SandboxColumn, SandboxInputRow } from './session';
import {
	composeBlankValue,
	describeShape,
	formatCellValue,
	fromItems,
	parseCellValue,
	toItems,
	type CellValue,
	type ValueField,
	type ValueShape,
} from './cellValues';

type DetailPlace = {
	position: number;
	span: number;
};

export type TextDetail = DetailPlace & {
	kind: 'text';
	name: string;
	type: string;
	text: string;
};

export type ItemsDetail = DetailPlace & {
	kind: 'items';
	name: string;
	type: string;
	fields: ValueField[];
	items: CellValue[][];
	isList: boolean;
	toCells: (items: CellValue[][]) => SandboxInputRow;
};

export type RowDetail = TextDetail | ItemsDetail;

export type DetailCell = {
	position: number;
	column: SandboxColumn;
	value: SandboxCell | undefined;
};

export function hasItems(type: string): boolean {
	return describeShape(type) !== null;
}

export function composeRowDetails(cells: readonly DetailCell[]): RowDetail[] {
	const groups: DetailCell[][] = [];

	cells.forEach((cell, index) => {
		const previous: DetailCell | undefined = cells[index - 1];
		const nestedName: string | null = findNestedName(cell.column);
		const isSameNested: boolean =
			nestedName !== null && previous?.position === cell.position - 1 && findNestedName(previous.column) === nestedName;

		if (isSameNested) {
			groups[groups.length - 1].push(cell);
		} else {
			groups.push([cell]);
		}
	});

	return groups.flatMap((group): RowDetail[] => {
		const nestedName: string | null = findNestedName(group[0].column);
		const detail: ItemsDetail | null = nestedName === null ? composeItems(group[0]) : composeNested(nestedName, group);

		return detail ? [detail] : composeTexts(group);
	});
}

function findNestedName({ name, type }: SandboxColumn): string | null {
	const dot: number = name.indexOf('.');

	return dot > 0 && parseType(type).name === 'Array' && hasItems(type) ? name.slice(0, dot) : null;
}

function composeItems({ position, column, value }: DetailCell): ItemsDetail | null {
	const { name, type } = column;
	const shape: ValueShape | null = describeShape(type);
	const parsed: CellValue | null = value == null ? composeBlankValue(type) : parseCellValue(value, type);

	if (!shape || !Array.isArray(parsed)) {
		return null;
	}

	return {
		kind: 'items',
		position,
		span: 1,
		name,
		type,
		...shape,
		items: toItems(parsed, type),
		toCells: (items) => ({ [name]: formatCellValue(fromItems(items, type), type) }),
	};
}

function composeNested(name: string, group: readonly DetailCell[]): ItemsDetail | null {
	const values: (CellValue[] | null)[] = group.map(({ column, value }) =>
		value == null ? [] : parseCellValue(value, column.type),
	);

	if (!values.every((value) => value !== null)) {
		return null;
	}

	const fields: ValueField[] = group.map(({ column }) => ({
		name: column.name.slice(name.length + 1),
		type: parseType(column.type).args[0],
	}));
	const length: number = Math.max(...values.map((value) => value.length));
	const nestedType: string = `Array(Tuple(${fields.map((field) => `${quoteIdentifier(field.name)} ${field.type}`).join(', ')}))`;
	const parts: CellValue[] = Array.from({ length }, (_, index) =>
		values.map((value, position) => (index < value.length ? value[index] : composeBlankValue(fields[position].type))),
	);

	return {
		kind: 'items',
		position: group[0].position,
		span: group.length,
		name,
		type: 'Nested',
		fields: (describeShape(nestedType) as ValueShape).fields,
		items: toItems(parts, nestedType),
		isList: true,
		toCells: (items) => {
			const changed: CellValue[][] = fromItems(items, nestedType) as CellValue[][];

			return Object.fromEntries(
				group.map(({ column }, position) => [
					column.name,
					formatCellValue(
						changed.map((item) => item[position]),
						column.type,
					),
				]),
			);
		},
	};
}

function composeTexts(group: readonly DetailCell[]): TextDetail[] {
	return group.flatMap(({ position, column, value }): TextDetail[] =>
		value != null && hasItems(column.type)
			? [{ kind: 'text', position, span: 1, name: column.name, type: column.type, text: value }]
			: [],
	);
}
