import { canBeLong, isNullWord, toCell } from '../app/sandbox/cellText';

describe('the word NULL', () => {
	test.each(['String', 'Nullable(String)', "LowCardinality(Nullable(Enum8('NULL' = 1)))", 'Dynamic'])(
		'is text in %s',
		(type) => {
			expect(isNullWord('NULL', type)).toBe(false);
		},
	);

	test('is null in a column that cannot hold text', () => {
		expect(isNullWord('NULL', 'Nullable(UInt8)')).toBe(true);
	});
});

describe('toCell', () => {
	test.each<[unknown, string, string | null]>([
		[true, 'Bool', 'true'],
		[true, 'UInt8', '1'],
		['2026-12-01T10:00:00Z', 'Date', '2026-12-01'],
		['2026-12-01T10:00:00Z', 'Nullable(Date32)', '2026-12-01'],
		['2026-12-01T10:00:00Z', 'DateTime', '2026-12-01T10:00:00Z'],
		[['a', "it's"], 'Array(String)', "['a','it\\'s']"],
		[[1, null], 'Array(Nullable(UInt8))', '[1,NULL]'],
		[['18446744073709551615'], 'Array(UInt64)', '[18446744073709551615]'],
		[['2026-12-01T10:00:00Z'], 'Array(Date)', "['2026-12-01']"],
		[{ a: 1, b: 2 }, 'Map(LowCardinality(String), UInt8)', "{'a':1,'b':2}"],
		[{ y: 'b', x: 1 }, 'Tuple(x UInt8, y String)', "(1,'b')"],
		[[1.5, 'b'], 'Tuple(Decimal(10, 2), String)', "(1.5,'b')"],
		[[{ k: 'a', v: 1 }], 'Nested(k String, v UInt8)', "[('a',1)]"],
		[{ a: [1] }, 'JSON', '{"a":[1]}'],
		[{ a: 1 }, 'String', '{"a":1}'],
		[undefined, 'String', null],
	])('%j as %s', (value, type, expected) => {
		expect(toCell(value, type)).toBe(expected);
	});
});

describe('canBeLong', () => {
	test.each([
		['LowCardinality(Nullable(String))', true],
		['Array(UInt8)', true],
		['JSON', true],
		['Decimal(10, 2)', false],
		["Nullable(DateTime64(3, 'UTC'))", false],
		['IPv6', false],
	])('%s: %s', (type, expected) => {
		expect(canBeLong(type)).toBe(expected);
	});
});
