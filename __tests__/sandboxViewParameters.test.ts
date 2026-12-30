import { composeStartValues, composeViewCall, listMissingValues, type ViewCall } from '../app/sandbox/viewParameters';

test.each([
	['String', ''],
	['LowCardinality(String)', ''],
	['Nullable(UInt32)', null],
	['LowCardinality(Nullable(String))', null],
	["Enum8('a' = 1, 'b' = 2)", 'a'],
	['Array(String)', '[]'],
	['Map(String, UInt8)', '{}'],
	['Tuple(UInt8, String)', "(0,'')"],
])('%s starts with a value', (type, value) => {
	expect(composeStartValues([{ name: 'p', type }])).toEqual({ p: value });
});

test.each(['UInt256', 'Date', 'Decimal(18, 2)', 'UUID', 'Bool', 'Identifier', 'JSON'])('%s must be entered', (type) => {
	expect(composeStartValues([{ name: 'p', type }])).toEqual({});
});

test('lists the parameters without a value', () => {
	const parameters = ['a', 'b', 'constructor'].map((name) => ({ name, type: 'UInt8' }));

	expect(listMissingValues(parameters, { a: null, c: '1' })).toEqual(['b', 'constructor']);
});

describe('a call of a view', () => {
	const call = (type: string, value: string | null): ViewCall => composeViewCall([{ name: 'p', type }], { p: value });

	test('names every parameter and sends the values apart from the SQL', () => {
		const parameters = [
			{ name: 'since', type: "DateTime64(3, 'UTC')" },
			{ name: 'min', type: 'UInt256' },
		];

		expect(composeViewCall(parameters, { min: "1) --'", since: '2024-01-02 03:04:05.678', other: 'x' })).toEqual({
			arguments: "`since` = {since:DateTime64(3, 'UTC')}, `min` = {min:UInt256}",
			params: { since: '2024-01-02 03:04:05.678', min: "1) --'" },
		});
	});

	test('converts the text of an array, a map or a tuple on the server', () => {
		expect(call("Array(Enum8('a' = 1))", "['a']")).toEqual({
			arguments: "`p` = tupleElement(CAST(concat('(', {p:String}, ')'), 'Tuple(Array(Enum8(\\'a\\' = 1)))'), 1)",
			params: { p: "['a']" },
		});
		expect(call('Map(String, UInt8)', '{}').arguments).toContain("'Tuple(Map(String, UInt8))'");
		expect(call('Point', '(1,2)').arguments).toContain("'Tuple(Point)'");
	});

	test('sends NULL and names of columns', () => {
		expect(call('Nullable(Tuple(UInt8))', null)).toEqual({
			arguments: '`p` = {p:Nullable(Tuple(UInt8))}',
			params: { p: null },
		});
		expect(call('Identifier', 'id').arguments).toBe('`p` = {p:String}');
	});
});
