import { parseEnumType } from '@/app/schema/enumType';

describe('parseEnumType', () => {
	test('splits the values of an Enum', () => {
		expect(parseEnumType("Enum8('new' = 1, 'paid' = -2)")).toEqual({
			label: 'Enum8(…)',
			definition: "Enum8(\n    'new' = 1,\n    'paid' = -2\n)",
			values: [
				{ name: "'new'", number: '1' },
				{ name: "'paid'", number: '-2' },
			],
		});
	});

	test('does not split inside the name of a value', () => {
		const names = ["'a, (b) = 3'", "'it\\'s'", "'it''s'", "''"];
		const type: string = `Enum16(${names.map((name, index) => `${name} = ${index}`).join(', ')})`;

		expect(parseEnumType(type)?.values.map((value) => value.name)).toEqual(["'a, (b) = 3'", "'it's'", "'it's'", "''"]);
	});

	test('keeps the types around an Enum in its label', () => {
		expect(parseEnumType("Array(Nullable(Enum8('a' = 1)))")?.label).toBe('Array(Nullable(Enum8(…)))');
	});

	test.each(['String', 'Decimal(10, 2)', "Map(String, Enum8('a' = 1))", "Tuple(Enum8('a' = 1))"])(
		'leaves %s as it is',
		(type) => {
			expect(parseEnumType(type)).toBeNull();
		},
	);
});
