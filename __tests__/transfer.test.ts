import { composeTransferText, isTransferText, splitTransferText } from '../app/sandbox/transfer';

const header: string = '["id","s"]\n["UInt64","String"]\n';

describe('copied and pasted rows', () => {
	test('are split into the header and rows, keeping every digit', () => {
		expect(splitTransferText(`\r\n${header}[18446744073709551615,"a\\nb"]\r\n\n[2,"c"]`)).toEqual({
			ok: true,
			header: ['["id","s"]', '["UInt64","String"]'],
			rows: ['[18446744073709551615,"a\\nb"]', '[2,"c"]'],
		});
	});

	test.each([
		['two rows on one line', `${header}[1,"a"][2,"b"]`, /^Line 3 /],
		['a row over two lines', `${header}[1,\n"a"]`, /^Line 3 /],
		['an object', '{"id": 1}', /^Line 1 /],
		['no types', '["id"]\n', /^Rows are pasted as/],
		['nothing', ' \n', /^Rows are pasted as/],
	])('are rejected with %s', (_, text, error) => {
		expect(splitTransferText(text)).toEqual({ ok: false, error: expect.stringMatching(error) });
	});

	test('are put together with a line break after every line', () => {
		expect(composeTransferText(['[1]', '[2]'], ['[3]'])).toBe('[1]\n[2]\n[3]\n');
	});

	test.each([
		['rows', `\r\n${header}[1,"a"]`, true],
		['rows with a mistake', `${header}[1,`, true],
		['lines of text', 'first\nsecond', false],
		['JSON over several lines', '[\n"a",\n"b"\n]', false],
		['arrays of different lengths', '["a","b"]\n["c"]', false],
		['arrays of numbers', '[1,2]\n[3,4]', false],
		['one line', '["id","s"]', false],
	])('are told apart from text: %s', (_, text, expected) => {
		expect(isTransferText(text)).toBe(expected);
	});
});
