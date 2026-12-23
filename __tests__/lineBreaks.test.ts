import { restoreLineBreaks, showLineBreaks } from '../app/sandbox/lineBreaks';

describe('line breaks', () => {
	test('are shown as one character each', () => {
		expect(showLineBreaks('a\r\nb\nc\rd')).toBe('a↵b↵c↵d');
	});

	test.each([
		['no change', 'a\r\nb\nc\rd', 'a\nb\nc\nd', 'a\r\nb\nc\rd'],
		['a change between different breaks', 'a\r\nb\nc', 'a\nB\nc', 'a\r\nB\nc'],
		['an added line', 'a\r\nb', 'a\nb\nc', 'a\r\nb\r\nc'],
		['a repeated line', 'a\r\na\r\n', 'a\na\na\n', 'a\r\na\r\na\r\n'],
		['a removed line', 'a\r\nb\r\nc', 'a\nc', 'a\r\nc'],
		['everything replaced', 'a\r\nb', 'x\ny', 'x\r\ny'],
		['everything removed', 'a\r\nb', '', ''],
		['an original with \\n only', 'a\nb', 'a\nb\nc', 'a\nb\nc'],
		['an original in one line', 'a', 'a\nb', 'a\nb'],
	])('are kept with %s', (_, original, edited, expected) => {
		expect(restoreLineBreaks(edited, original)).toBe(expected);
	});
});
