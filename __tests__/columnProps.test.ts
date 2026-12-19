import type { ChColumnProps } from '@/app/components/ChColumn';
import { toColumnProps, toRetypedColumnProps, withStatus } from '@/app/utils/columnProps';

const column = (type: string): Pick<ChColumnProps, 'name' | 'type' | 'defaultKind' | 'defaultExpression'> => ({
	name: 'tags',
	type,
	defaultKind: '',
	defaultExpression: '',
});

const retype = (previousType: string, type: string): ChColumnProps =>
	toRetypedColumnProps(previousType, column(type), 2);

const describeFields = (props: ChColumnProps): string[] =>
	(props.fields ?? []).map(({ position, name, type, diff }) =>
		[position, name, diff?.previousType ? `${diff.previousType} → ${type}` : type, diff?.status ?? 'same'].join(' '),
	);

const longEnum = "Enum8('warehouse' = 1, 'in transit' = 2, 'delivered' = 3)";

describe('toColumnProps', () => {
	test('a short Enum keeps its type', () => {
		const props: ChColumnProps = toColumnProps(column("Enum8('new' = 1, 'paid' = 2)"), 1);

		expect(props.type).toBe("Enum8('new' = 1, 'paid' = 2)");
		expect(props.fields).toBeUndefined();
		expect(props.enumValues).toEqual(["'new'", "'paid'"]);
	});

	test('a long Enum has a short type and a row for each value', () => {
		const props: ChColumnProps = toColumnProps(column(longEnum), 1);

		expect(props.type).toBe('Enum8(…)');
		expect(describeFields(props)).toEqual(["1 'warehouse' 1 same", "2 'in transit' 2 same", "3 'delivered' 3 same"]);
	});

	test('a plain column has no fields', () => {
		expect(toColumnProps(column('String'), 3)).toEqual({ position: 3, ...column('String') });
	});

	test('a Nested column has a short type and its fields', () => {
		const props: ChColumnProps = toColumnProps(column('Nested(key String, items Nested(sku String))'), 1);

		expect(props.type).toBe('Nested(…)');
		expect(describeFields(props)).toEqual(['1 key String same', '2 items Nested(…) same']);
		expect(describeFields(props.fields?.[1] as ChColumnProps)).toEqual(['1 sku String same']);
	});
});

describe('toRetypedColumnProps', () => {
	test('a plain column shows its previous type', () => {
		expect(retype('UInt32', 'UInt64').diff).toEqual({ status: 'changed', previousType: 'UInt32', hint: null });
	});

	test('marks the fields that differ and not the whole type', () => {
		const props: ChColumnProps = retype(
			'Nested(key String, removed UInt8, retyped UInt32)',
			'Nested(key String, added DateTime, retyped UInt64)',
		);

		expect(props.diff).toEqual({ status: 'changed', previousType: null, hint: null });
		expect(describeFields(props)).toEqual([
			'1 key String same',
			'2 removed UInt8 removed',
			'3 added DateTime added',
			'4 retyped UInt32 → UInt64 changed',
		]);
	});

	test('finds a change in an inner Nested', () => {
		const props: ChColumnProps = retype(
			'Nested(items Nested(sku String, price UInt32))',
			'Nested(items Nested(sku String, price UInt64))',
		);

		expect(describeFields(props)).toEqual(['1 items Nested(…) changed']);
		expect(describeFields(props.fields?.[0] as ChColumnProps)).toEqual([
			'1 sku String same',
			'2 price UInt32 → UInt64 changed',
		]);
	});

	test('explains a change of the order of fields', () => {
		const props: ChColumnProps = retype('Nested(a String, b String)', 'Nested(b String, a String)');

		expect(props.diff?.hint).toBe('order of fields changed');
		expect(describeFields(props)).toEqual(['1 b String same', '2 a String same']);
	});

	test('shows the previous type of a column that became a Nested', () => {
		const props: ChColumnProps = retype('String', 'Nested(a String)');

		expect(props.diff?.previousType).toBe('String');
		expect(describeFields(props)).toEqual(['1 a String same']);
	});

	test('shortens the previous type when the column is no longer a Nested', () => {
		const props: ChColumnProps = retype('Nested(a String)', 'String');

		expect(props.diff?.previousType).toBe('Nested(…)');
		expect(props.definition).toBe('Nested(\n    a String\n)\n→\nString');
	});

	test('marks the values of an Enum that differ, even when it is short', () => {
		const props: ChColumnProps = retype(
			"Enum8('same' = 1, 'removed' = 2, 'moved' = 3)",
			"Enum8('same' = 1, 'moved' = 4, 'added' = 5)",
		);

		expect(props.type).toBe('Enum8(…)');
		expect(props.diff).toEqual({ status: 'changed', previousType: null, hint: null });
		expect(describeFields(props)).toEqual([
			"1 'same' 1 same",
			"2 'removed' 2 removed",
			"3 'moved' 3 → 4 changed",
			"4 'added' 5 added",
		]);
	});

	test('keeps the types short when only the size of an Enum changed', () => {
		const props: ChColumnProps = retype("Enum8('new' = 1, 'paid' = 2)", "Enum16('new' = 1, 'paid' = 2)");

		expect(props.type).toBe('Enum16(…)');
		expect(props.diff?.previousType).toBe('Enum8(…)');
		expect(describeFields(props)).toEqual(["1 'new' 1 same", "2 'paid' 2 same"]);
	});

	test('shows a renamed value of an Enum in one row', () => {
		const props: ChColumnProps = retype(
			"Enum8('new' = 1, 'paid' = 2, 'removed' = 3, 'sent' = 4)",
			"Enum8('new' = 1, 'payed' = 2, 'sent' = 4)",
		);

		expect(describeFields(props)).toEqual([
			"1 'new' 1 same",
			"2 'paid' → 'payed' 2 changed",
			"3 'removed' 3 removed",
			"4 'sent' 4 same",
		]);
	});

	test('does not take swapped values of an Enum for renamed ones', () => {
		const props: ChColumnProps = retype("Enum8('first' = 1, 'second' = 2)", "Enum8('second' = 1, 'first' = 2)");

		expect(describeFields(props)).toEqual(["1 'second' 2 → 1 changed", "2 'first' 1 → 2 changed"]);
	});

	test('shows a tiny change of an Enum in full', () => {
		const props: ChColumnProps = retype("Enum8('a' = 1)", "Enum8('a' = 1, 'b' = 2)");

		expect(props.type).toBe("Enum8('a' = 1, 'b' = 2)");
		expect(props.diff?.previousType).toBe("Enum8('a' = 1)");
		expect(props.fields).toBeUndefined();
	});

	test('shortens a long previous Enum', () => {
		const props: ChColumnProps = retype(longEnum, 'String');

		expect(props.diff?.previousType).toBe('Enum8(…)');
		expect(props.definition).toMatch(/^Enum8\(\n {4}'warehouse' = 1,[^→]*→\nString$/);
	});
});

test('withStatus marks the fields together with their column', () => {
	const props: ChColumnProps = withStatus(toColumnProps(column('Nested(a String)'), 1), 'removed');

	expect(props.diff?.status).toBe('removed');
	expect(describeFields(props)).toEqual(['1 a String removed']);
});
