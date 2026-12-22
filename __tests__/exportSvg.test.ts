import { adaptTextForPdf, type TextMeasure } from '@/app/utils/exportSvg';

type TextRun = [text: string | null, family: string | null];

const measure: TextMeasure = {
	descent: () => 3,
	width: (_, text) => text.length * 10,
};

function adaptedRuns(lines: string, family: string = 'Arial'): TextRun[] {
	const text: string = `<text dominant-baseline="text-after-edge" font-size="14px" font-family="${family}">${lines}</text>`;
	const svg: Element = new DOMParser().parseFromString(
		`<svg xmlns="http://www.w3.org/2000/svg">${text}</svg>`,
		'image/svg+xml',
	).documentElement;

	adaptTextForPdf(svg, measure, 'Embedded');

	return Array.from(svg.querySelectorAll('text'), (run): TextRun => [run.textContent, run.getAttribute('font-family')]);
}

const line = (content: string): string => `<tspan x="5" y="20" textLength="70">${content}</tspan>`;

describe('adaptTextForPdf', () => {
	test('splits wrapped text into a text element per line', () => {
		expect(adaptedRuns(line('first') + line('second'))).toEqual([
			['first', 'Arial'],
			['second', 'Arial'],
		]);
	});

	test('an arrow gets the embedded font, and the text around it keeps its own', () => {
		expect(adaptedRuns(line('MergeTree → View'))).toEqual([
			['MergeTree', 'Arial'],
			['→', 'Embedded'],
			['View', 'Arial'],
		]);
	});

	test('a line in another alphabet gets the embedded font as a whole', () => {
		expect(adaptedRuns(line('клиенты'))).toEqual([['клиенты', 'Embedded']]);
	});

	test.each(['user_id', 'Exporting…', 'a — b', 'café', '“quoted” €5'])('%s is left as one run', (content) => {
		expect(adaptedRuns(line(content))).toEqual([[content, 'Arial']]);
	});

	test('text already in the embedded font is not split', () => {
		expect(adaptedRuns(line('SELECT a → b'), 'Embedded')).toHaveLength(1);
	});
});
