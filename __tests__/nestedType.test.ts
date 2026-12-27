import { formatType, parseNestedType, parseTupleType } from '@/app/schema/nestedType';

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

describe('parseTupleType', () => {
	test('splits the fields of a Tuple', () => {
		expect(parseTupleType('Tuple(`a, b` String, n Array(Tuple(x UInt8, y UInt8)))')).toEqual({
			label: 'Tuple(…)',
			fields: [
				{ name: 'a, b', type: 'String' },
				{ name: 'n', type: 'Array(Tuple(x UInt8, y UInt8))' },
			],
		});
	});

	test('numbers the fields that have no names', () => {
		expect(parseTupleType('Tuple(UInt8, Decimal(10, 2))')?.fields).toEqual([
			{ name: '1', type: 'UInt8' },
			{ name: '2', type: 'Decimal(10, 2)' },
		]);
	});

	test.each([
		['Array(Nullable(Tuple(a UInt8)))', 'Array(Nullable(Tuple(…)))'],
		['Map(String, Tuple(a UInt8))', 'Map(String, Tuple(…))'],
		[
			'SimpleAggregateFunction(groupArrayArray, Array(Tuple(a UInt8)))',
			'SimpleAggregateFunction(groupArrayArray, Array(Tuple(…)))',
		],
		['AggregateFunction(quantiles(0.5), Tuple(a UInt8))', 'AggregateFunction(quantiles(0.5), Tuple(…))'],
	])('finds the Tuple in %s', (type, label) => {
		expect(parseTupleType(type)).toEqual({ label, fields: [{ name: 'a', type: 'UInt8' }] });
	});

	test.each([
		'String',
		'Tuple()',
		'Nested(a Tuple(b UInt8))',
		'Map(Tuple(a UInt8), Tuple(b UInt8))',
		'Variant(String, Tuple(a UInt8))',
	])('leaves %s as it is', (type) => {
		expect(parseTupleType(type)).toBeNull();
	});
});

describe('formatType', () => {
	test('puts each field on its own line, indented by its level', () => {
		expect(formatType("Nested(`a, b` Enum8('x, y' = 1), items Array(Nested(sku String, n UInt8)))")).toBe(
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

	test('puts the values of a long Enum in a field on their own lines', () => {
		expect(
			formatType("Nested(status Array(Nullable(Enum8('it\\'s, (late)' = -1, 'in transit' = 1))), note String)"),
		).toBe(
			[
				'Nested(',
				'    status Array(Nullable(Enum8(',
				"        'it\\'s, (late)' = -1,",
				"        'in transit' = 1",
				'    ))),',
				'    note String',
				')',
			].join('\n'),
		);
	});

	test('formats types inside each other at any depth', () => {
		expect(
			formatType(
				"Nested(a Map(String, Tuple(state Enum8('waiting for payment' = 1, 'payment received' = 2), UInt8)), b Variant(Nested(`c d` UInt8), String))",
			),
		).toBe(
			[
				'Nested(',
				'    a Map(String, Tuple(',
				'        state Enum8(',
				"            'waiting for payment' = 1,",
				"            'payment received' = 2",
				'        ),',
				'        UInt8',
				'    )),',
				'    b Variant(',
				'        Nested(',
				'            `c d` UInt8',
				'        ),',
				'        String',
				'    )',
				')',
			].join('\n'),
		);
	});

	test('formats the typed paths of a long JSON', () => {
		expect(
			formatType("Nested(payload JSON(max_dynamic_paths=10, `a.b` UInt32, SKIP `q.r`, SKIP REGEXP 'z,(.*'))"),
		).toBe(
			[
				'Nested(',
				'    payload JSON(',
				'        max_dynamic_paths=10,',
				'        `a.b` UInt32,',
				'        SKIP `q.r`,',
				"        SKIP REGEXP 'z,(.*'",
				'    )',
				')',
			].join('\n'),
		);
	});

	test.each([
		'String',
		'Decimal(10, 2)',
		'Tuple(width UInt16, height UInt16)',
		"DateTime64(9, 'America/Argentina/Buenos_Aires')",
		'AggregateFunction(quantiles(0.5, 0.9), Decimal(10, 2))',
	])('keeps %s on one line', (type) => {
		expect(formatType(type)).toBe(type);
	});
});
