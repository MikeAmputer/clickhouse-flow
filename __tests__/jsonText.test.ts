import { formatJson, isJson } from '../app/sandbox/jsonText';

describe('isJson', () => {
	test.each([
		['{"a":1}', true],
		[' \n[1,2] ', true],
		['{}', true],
		['{"a":1', false],
		['{"a":1} {"b":2}', false],
		["['a','b']", false],
		['{1:2}', false],
		['42', false],
		['"text"', false],
		['null', false],
		['plain text', false],
		['', false],
	])('%j: %s', (text, expected) => {
		expect(isJson(text)).toBe(expected);
	});
});

describe('formatJson', () => {
	test.each([
		'{"a":1,"b":[true,null,{"c":"d"}],"e":{},"f":[],"g":[[],[1]]}',
		'{ "a" : [ 1 ,\n\n2 ] }',
		'[]',
		'{"text":"a, b: {c} [d] \\"e\\" \\\\","\\u0041":"\\n"}',
	])('indents like JSON.stringify: %s', (text) => {
		expect(JSON.parse(formatJson(text))).toEqual(JSON.parse(text));
		expect(formatJson(text).replace('\\u0041', 'A')).toBe(JSON.stringify(JSON.parse(text), null, 2));
	});

	test('keeps numbers, escapes, repeated keys and the order of keys as they are written', () => {
		expect(formatJson('{"b":18446744073709551615,"1":1.50,"1":1e400,"s":"\\u0041\\/"}')).toBe(
			'{\n  "b": 18446744073709551615,\n  "1": 1.50,\n  "1": 1e400,\n  "s": "\\u0041\\/"\n}',
		);
	});

	test('does not change formatted text', () => {
		const formatted: string = formatJson('{"a":[1,{"b":2}]}');

		expect(formatJson(formatted)).toBe(formatted);
	});
});
