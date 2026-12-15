import { adaptTextForPdf, roundTableCorners, type FontDescentMeasure } from '@/app/utils/exportSvg';

function parseSvg(content: string): Element {
	return new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg">${content}</svg>`, 'image/svg+xml')
		.documentElement;
}

function makeTable(id: string, label: string = 'ch-table-container'): string {
	return `
		<g aria-label="${label}" mask="url(#mask-for-${id})">
			<g data-stacking-layer="rootBackgroundAndBorders">
				<rect x="10" y="20" width="250" height="100" fill="#fff" rx="4" ry="4"/>
			</g>
			<mask id="mask-for-${id}"><rect x="10" y="20" width="250" height="100" fill="#fff"/></mask>
			<g data-tag="table"><rect x="10" y="20" width="250" height="100" fill="#000"/></g>
		</g>`;
}

function makeText(fontStyle: string, lines: string): string {
	return `<text dominant-baseline="text-after-edge" font-style="${fontStyle}" font-weight="400" font-size="14px" font-family="Arial" fill="#000">${lines}</text>`;
}

describe('roundTableCorners', () => {
	test('replaces the square mask with a clip path shaped like the table background', () => {
		const svg = parseSvg(makeTable('a'));

		roundTableCorners(svg);

		const table = svg.querySelector('[aria-label="ch-table-container"]')!;
		const clipRect = table.querySelector('clipPath > rect')!;

		expect(table.hasAttribute('mask')).toBe(false);
		expect(svg.querySelector('mask')).toBeNull();
		expect(table.getAttribute('clip-path')).toBe(`url(#${clipRect.parentElement!.getAttribute('id')})`);
		expect(['x', 'y', 'width', 'height', 'rx', 'ry'].map((name) => clipRect.getAttribute(name))).toEqual([
			'10',
			'20',
			'250',
			'100',
			'4',
			'4',
		]);
	});

	test('gives every table its own clip path', () => {
		const svg = parseSvg(makeTable('a') + makeTable('b'));

		roundTableCorners(svg);

		const ids = Array.from(svg.querySelectorAll('clipPath')).map((clipPath) => clipPath.getAttribute('id'));

		expect(new Set(ids).size).toBe(2);
	});

	test('rounds a stats node the same way as a table', () => {
		const svg = parseSvg(makeTable('a', 'ch-stats-container'));

		roundTableCorners(svg);

		const stats = svg.querySelector('[aria-label="ch-stats-container"]')!;

		expect(stats.hasAttribute('mask')).toBe(false);
		expect(svg.querySelector('mask')).toBeNull();
		expect(stats.querySelector('clipPath > rect')!.getAttribute('rx')).toBe('4');
		expect(stats.getAttribute('clip-path')).toMatch(/^url\(#table-clip-\d+\)$/);
	});

	test('keeps the mask of a table without a rounded background', () => {
		const svg = parseSvg('<g aria-label="ch-table-container" mask="url(#m)"><mask id="m"/></g>');

		roundTableCorners(svg);

		expect(svg.querySelector('g')!.getAttribute('mask')).toBe('url(#m)');
		expect(svg.querySelector('mask')).not.toBeNull();
	});
});

describe('adaptTextForPdf', () => {
	const measureDescent: FontDescentMeasure = () => 3;

	test('moves the line position and length onto the text element at the baseline', () => {
		const svg = parseSvg(
			makeText('normal', '<tspan x="73" y="263.5" textLength="96" lengthAdjust="spacingAndGlyphs">events</tspan>'),
		);

		adaptTextForPdf(svg, measureDescent);

		const text = svg.querySelector('text')!;

		expect(svg.querySelector('tspan')).toBeNull();
		expect(text.hasAttribute('dominant-baseline')).toBe(false);
		expect(text.getAttribute('x')).toBe('73');
		expect(text.getAttribute('y')).toBe('260.5');
		expect(text.getAttribute('textLength')).toBe('96');
		expect(text.getAttribute('fill')).toBe('#000');
		expect(text.textContent).toBe('events');
	});

	test('splits wrapped text into a text element per line', () => {
		const svg = parseSvg(makeText('normal', '<tspan x="1" y="20">first</tspan><tspan x="2" y="40">second</tspan>'));

		adaptTextForPdf(svg, measureDescent);

		expect(Array.from(svg.querySelectorAll('text')).map((text) => [text.textContent, text.getAttribute('y')])).toEqual([
			['first', '17'],
			['second', '37'],
		]);
	});

	test('turns oblique text into italic', () => {
		const svg = parseSvg(makeText('oblique', '<tspan x="1" y="20">MergeTree</tspan>'));

		adaptTextForPdf(svg, measureDescent);

		expect(svg.querySelector('text')!.getAttribute('font-style')).toBe('italic');
	});

	test('measures the descent of the font used by the text', () => {
		const measure = jest.fn<number, [string]>(() => 3);
		const svg = parseSvg(makeText('oblique', '<tspan x="1" y="20">MergeTree</tspan>'));

		adaptTextForPdf(svg, measure);

		expect(measure).toHaveBeenCalledWith('oblique 400 14px Arial');
	});
});
