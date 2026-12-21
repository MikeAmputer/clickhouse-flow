import type { SandboxColumn } from '../app/sandbox/session';
import { parsePastedRows, toCell, type PastedRows } from '../app/sandbox/pasteRows';

const column = (name: string, type: string, editable: boolean = true): SandboxColumn => ({
	name,
	type,
	kind: '',
	editable,
});

const columns: SandboxColumn[] = [
	column('id', 'UInt64'),
	column('name', 'Nullable(String)'),
	column('upper', 'String', false),
	column('day', 'Date'),
];

const rowsOf = (text: string, target: SandboxColumn[] = columns): unknown => {
	const pasted: PastedRows = parsePastedRows(text, target);

	return pasted.ok ? pasted.rows : pasted.error;
};

describe('tab and comma separated rows', () => {
	test.each([
		['tabs', '1\ta\t2026-01-01\n2\tb\t2026-01-02\n'],
		['commas', '1,a,2026-01-01\r\n2,b,2026-01-02'],
		['semicolons', '1;a;2026-01-01\n2;b;2026-01-02'],
		['a header in another order', 'day,ID,name\n2026-01-01,1,a\n2026-01-02,2,b'],
	])('are read with %s', (_, text) => {
		expect(rowsOf(text)).toEqual([
			{ id: '1', name: 'a', day: '2026-01-01' },
			{ id: '2', name: 'b', day: '2026-01-02' },
		]);
	});

	test('quoted cells may contain separators, quotes and line breaks', () => {
		expect(rowsOf('1,"a, ""b""\nc",2026-01-01')).toEqual([{ id: '1', name: 'a, "b"\nc', day: '2026-01-01' }]);
	});

	test('blank cells and missing cells take the column default', () => {
		expect(rowsOf('1\t\t2026-01-01\n2')).toEqual([{ id: '1', day: '2026-01-01' }, { id: '2' }]);
	});

	test.each(['\\N', 'ᴺᵁᴸᴸ'])('%s is null', (text) => {
		expect(rowsOf(`1\t${text}`)).toEqual([{ id: '1', name: null }]);
	});

	test.each(['String', 'Nullable(String)', "LowCardinality(Nullable(Enum8('NULL' = 1)))", 'Dynamic'])(
		'the word NULL is text in %s',
		(type) => {
			expect(rowsOf('NULL', [column('s', type)])).toEqual([{ s: 'NULL' }]);
		},
	);

	test('the word NULL is null in a column that cannot hold text', () => {
		expect(rowsOf('NULL', [column('n', 'Nullable(UInt8)')])).toEqual([{ n: null }]);
	});

	test('a table with one column keeps commas', () => {
		expect(rowsOf('Hello, world\nBye', [column('s', 'String')])).toEqual([{ s: 'Hello, world' }, { s: 'Bye' }]);
	});

	test('unknown and read-only columns are reported', () => {
		expect(parsePastedRows('id\tupper\tname\tday\n1\tA\ta\t2026-01-01', columns)).toEqual({
			ok: true,
			rows: [{ id: '1', name: 'a', day: '2026-01-01' }],
			ignored: ['upper'],
		});
	});

	test('problems are explained', () => {
		expect(rowsOf('1,a,2026-01-01,x')).toMatch(/4 values.*3 columns/);
		expect(rowsOf('id,name,day')).toMatch(/no rows/);
		expect(rowsOf('  \n')).toMatch(/no rows/);
	});
});

describe('JSON rows', () => {
	const expected = [{ id: '1', name: 'a' }, { id: '2', name: null }, {}];

	test.each([
		['an array', '[{"id": 1, "name": "a"}, {"id": 2, "name": null}, {}]'],
		['one object per line', '{"id": 1, "name": "a"}\n{"id": 2, "name": null}\n{}\n'],
		['lines ending with commas', '{"id": 1, "name": "a"},{"id": 2, "name": null},{}'],
	])('are read from %s', (_, text) => {
		expect(rowsOf(text)).toEqual(expected);
	});

	test('a single object may span several lines', () => {
		expect(rowsOf('{\n  "id": 1\n}')).toEqual([{ id: '1' }]);
	});

	test('long numbers keep every digit', () => {
		expect(rowsOf('{"id": 18446744073709551615, "name": "12345678901234567890"}')).toEqual([
			{ id: '18446744073709551615', name: '12345678901234567890' },
		]);
	});

	test('long numbers stay numbers, also inside other values', () => {
		const types: SandboxColumn[] = [
			column('number', 'Float64'),
			column('json', 'JSON'),
			column('list', 'Array(Dynamic)'),
			column('point', 'Point'),
		];
		const number = '1.7976931348623157e308';
		const text = `{"number": ${number}, "json": {"n": ${number}}, "list": [${number}, "1", 2], "point": [1.5, -2]}`;

		expect(rowsOf(text, types)).toEqual([
			{ number, json: `{"n":${number}}`, list: `[${number},'1',2]`, point: '(1.5,-2)' },
		]);
	});

	test('unknown columns are reported, and an error if there is nothing else', () => {
		expect(parsePastedRows('{"id": 1, "x": 2}', columns)).toEqual({ ok: true, rows: [{ id: '1' }], ignored: ['x'] });
		expect(rowsOf('{"x": 2}')).toMatch(/no column named x/);
	});

	test('a value of a container column that is not a row is read as text', () => {
		expect(rowsOf('[1,2]', [column('a', 'Array(UInt8)')])).toEqual([{ a: '[1,2]' }]);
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
