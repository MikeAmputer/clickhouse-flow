import type { ChColumnDiffProps, ChColumnProps } from '@/app/components/ChColumn';
import { parseEnumType, type EnumType } from '@/app/schema/ChEnum';
import {
	formatType,
	maxInlineTypeLength,
	parseNestedType,
	type NestedField,
	type NestedType,
} from '@/app/schema/ChNested';

type ColumnSource = Pick<ChColumnProps, 'name' | 'type' | 'defaultKind' | 'defaultExpression'>;

type ShortenedType = Pick<ChColumnProps, 'type' | 'definition' | 'fields'>;

const fieldOrderHint = 'order of fields changed';

export function toColumnProps(column: ColumnSource, position: number): ChColumnProps {
	const { name, type, defaultKind, defaultExpression } = column;
	const enumType: EnumType | null = parseEnumType(type);

	return {
		position,
		name,
		defaultKind,
		defaultExpression,
		...shortenType(type),
		...(enumType && { enumValues: enumType.values.map((value) => value.name) }),
	};
}

export function toRetypedColumnProps(previousType: string, column: ColumnSource, position: number): ChColumnProps {
	const props: ChColumnProps = toColumnProps(column, position);
	const previousNested: NestedType | null = parseNestedType(previousType);
	const currentNested: NestedType | null = parseNestedType(column.type);

	if (previousNested && currentNested) {
		const fields: ChColumnProps[] = diffFields(previousNested.fields, currentNested.fields);

		return {
			...props,
			fields,
			diff: toFieldsDiff(previousNested.label, currentNested.label, fields, fieldOrderHint),
		};
	}

	const previousEnum: EnumType | null = parseEnumType(previousType);
	const currentEnum: EnumType | null = parseEnumType(column.type);

	const isShortChange: boolean = `${previousType} → ${column.type}`.length <= maxInlineTypeLength;

	if (previousEnum && currentEnum && !isShortChange) {
		const fields: ChColumnProps[] = diffEnumValues(toEnumFields(previousEnum), toEnumFields(currentEnum));

		return {
			...props,
			type: currentEnum.label,
			definition: currentEnum.definition,
			fields,
			diff: toFieldsDiff(previousEnum.label, currentEnum.label, fields, null),
		};
	}

	const previous: ShortenedType = shortenType(previousType);

	return {
		...props,
		...(previous.definition && {
			definition: `${previous.definition}\n→\n${props.definition ?? props.type}`,
		}),
		diff: { status: 'changed', previousType: previous.type, hint: null },
	};
}

function shortenType(type: string): ShortenedType {
	const nested: NestedType | null = parseNestedType(type);

	if (nested) {
		return { type: nested.label, definition: formatType(type), fields: nested.fields.map(toFieldProps) };
	}

	const enumType: EnumType | null = type.length > maxInlineTypeLength ? parseEnumType(type) : null;

	return enumType
		? {
				type: enumType.label,
				definition: enumType.definition,
				fields: toEnumFields(enumType).map(toFieldProps),
			}
		: { type };
}

function toEnumFields(enumType: EnumType): NestedField[] {
	return enumType.values.map(({ name, number }) => ({ name, type: number }));
}

function toFieldsDiff(
	previousLabel: string,
	currentLabel: string,
	fields: ChColumnProps[],
	orderHint: string | null,
): ChColumnDiffProps {
	const isRelabeled: boolean = previousLabel !== currentLabel;

	return {
		status: 'changed',
		previousType: isRelabeled ? previousLabel : null,
		hint: isRelabeled || fields.some((field) => field.diff) ? null : orderHint,
	};
}

function toFieldProps(field: NestedField, index: number): ChColumnProps {
	return toColumnProps({ ...field, defaultKind: '', defaultExpression: '' }, index + 1);
}

function diffFields(previous: NestedField[], current: NestedField[]): ChColumnProps[] {
	const previousTypes: Map<string, string> = new Map(previous.map((field) => [field.name, field.type]));
	const currentNames: Set<string> = new Set(current.map((field) => field.name));

	const result: ChColumnProps[] = current.map((field, index): ChColumnProps => {
		const previousType: string | undefined = previousTypes.get(field.name);

		if (previousType === undefined) {
			return withStatus(toFieldProps(field, index), 'added');
		}

		return previousType === field.type
			? toFieldProps(field, index)
			: toRetypedColumnProps(previousType, { ...field, defaultKind: '', defaultExpression: '' }, index + 1);
	});

	previous.forEach((field, index) => {
		if (currentNames.has(field.name)) {
			return;
		}

		const insertAt: number = index === 0 ? 0 : result.findIndex(({ name }) => name === previous[index - 1].name) + 1;

		result.splice(insertAt, 0, withStatus(toFieldProps(field, index), 'removed'));
	});

	return result.map((field, index) => ({ ...field, position: index + 1 }));
}

function diffEnumValues(previous: NestedField[], current: NestedField[]): ChColumnProps[] {
	const previousNames: Set<string> = new Set(previous.map((value) => value.name));
	const currentNames: Set<string> = new Set(current.map((value) => value.name));
	const newNames: Map<string, string> = new Map(
		current.filter((value) => !previousNames.has(value.name)).map((value) => [value.type, value.name]),
	);
	const oldNames: Map<string, string> = new Map();

	const renamed: NestedField[] = previous.map((value) => {
		const newName: string | undefined = currentNames.has(value.name) ? undefined : newNames.get(value.type);

		if (newName === undefined) {
			return value;
		}

		oldNames.set(newName, value.name);

		return { ...value, name: newName };
	});

	return diffFields(renamed, current).map((field) =>
		oldNames.has(field.name)
			? { ...withStatus(field, 'changed'), name: `${oldNames.get(field.name)} → ${field.name}` }
			: field,
	);
}

export function withStatus(column: ChColumnProps, status: ChColumnDiffProps['status']): ChColumnProps {
	return {
		...column,
		diff: { status, previousType: null, hint: null },
		...(column.fields && { fields: column.fields.map((field) => withStatus(field, status)) }),
	};
}
