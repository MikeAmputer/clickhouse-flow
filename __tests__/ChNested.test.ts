import { formatNestedType, parseNestedType } from '@/app/schema/ChNested';

describe('parseNestedType', () => {
	test.each(['String', 'Array(String)', 'Tuple(a UInt8, b String)', "Enum8('Nested(a UInt8)' = 1)"])(
		'%s is not a Nested',
		(type) => {
			expect(parseNestedType(type)).toBeNull();
		},
	);

	test('splits the fields of a Nested', () => {
		expect(parseNestedType('Nested(key String, value Array(UInt8))')).toEqual({
			label: 'Nested(…)',
			fields: [
				{ name: 'key', type: 'String' },
				{ name: 'value', type: 'Array(UInt8)' },
			],
		});
	});

	test('keeps an inner Nested as the type of its field', () => {
		expect(parseNestedType('Array(Nested(id UInt64, items Nested(sku String, price Decimal(10, 2))))')).toEqual({
			label: 'Array(Nested(…))',
			fields: [
				{ name: 'id', type: 'UInt64' },
				{ name: 'items', type: 'Nested(sku String, price Decimal(10, 2))' },
			],
		});
	});

	test('does not split inside quoted text', () => {
		expect(parseNestedType("Nested(`a, b` String, e Enum8('x, (y' = 1, 'it\\'s' = 2), `q\\`t` UInt8)")).toEqual({
			label: 'Nested(…)',
			fields: [
				{ name: 'a, b', type: 'String' },
				{ name: 'e', type: "Enum8('x, (y' = 1, 'it\\'s' = 2)" },
				{ name: 'q`t', type: 'UInt8' },
			],
		});
	});

	test('leaves a type it cannot split as it is', () => {
		expect(parseNestedType('Nested(String)')).toBeNull();
	});
});

describe('formatNestedType', () => {
	test('puts each field on its own line, indented by its level', () => {
		expect(formatNestedType("Nested(`a, b` Enum8('x, y' = 1), items Array(Nested(sku String, n UInt8)))")).toBe(
			[
				'Nested(',
				"    `a, b` Enum8('x, y' = 1),",
				'    items Array(Nested(',
				'        sku String,',
				'        n UInt8',
				'    ))',
				')',
			].join('\n'),
		);
	});

	test('returns any other type as it is', () => {
		expect(formatNestedType('Decimal(10, 2)')).toBe('Decimal(10, 2)');
	});
});
