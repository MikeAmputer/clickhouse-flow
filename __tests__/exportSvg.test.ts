import { adaptOpacityForPdf, adaptTextForPdf, roundTableCorners, type TextMeasure } from '@/app/utils/exportSvg';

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

describe('adaptOpacityForPdf', () => {
	const adapted = (opacity: string | null): Element => {
		const svg = parseSvg(makeTable('a'));
		roundTableCorners(svg);

		if (opacity !== null) {
			svg.querySelector('[aria-label="ch-table-container"]')!.setAttribute('opacity', opacity);
		}

		adaptOpacityForPdf(svg, 'rgb(224, 224, 220)');

		return svg.querySelector('[aria-label="ch-table-container"]')!;
	};

	test.each([
		['0.55', '0.45'],
		['0.25', '0.75'],
	])('a table at opacity %s is drawn solid under a veil of the background color', (opacity, veilOpacity) => {
		const table = adapted(opacity);
		const veil = table.lastElementChild!;

		expect(table.hasAttribute('opacity')).toBe(false);
		expect(['fill', 'fill-opacity', 'x', 'y', 'width', 'height', 'rx'].map((name) => veil.getAttribute(name))).toEqual([
			'rgb(224, 224, 220)',
			veilOpacity,
			'10',
			'20',
			'250',
			'100',
			'4',
		]);
	});

	test.each([null, '1'])('a table at opacity %s is left alone', (opacity) => {
		expect(adapted(opacity).querySelector('[fill-opacity]')).toBeNull();
	});
});

describe('adaptTextForPdf', () => {
	const measure: TextMeasure = {
		descent: () => 3,
		width: (font, text) => text.length * (font.includes('Embedded') ? 6 : 10),
	};
	const adapt = (svg: Element): void => adaptTextForPdf(svg, measure, 'Embedded');

	test('moves the line position and length onto the text element at the baseline', () => {
		const svg = parseSvg(
			makeText('normal', '<tspan x="73" y="263.5" textLength="96" lengthAdjust="spacingAndGlyphs">events</tspan>'),
		);

		adapt(svg);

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

		adapt(svg);

		expect(Array.from(svg.querySelectorAll('text')).map((text) => [text.textContent, text.getAttribute('y')])).toEqual([
			['first', '17'],
			['second', '37'],
		]);
	});

	test('turns oblique text into italic', () => {
		const svg = parseSvg(makeText('oblique', '<tspan x="1" y="20">MergeTree</tspan>'));

		adapt(svg);

		expect(svg.querySelector('text')!.getAttribute('font-style')).toBe('italic');
	});

	test('measures the descent of the font used by the text', () => {
		const descent = jest.fn<number, [string]>(() => 3);
		const svg = parseSvg(makeText('oblique', '<tspan x="1" y="20">MergeTree</tspan>'));

		adaptTextForPdf(svg, { ...measure, descent }, 'Embedded');

		expect(descent).toHaveBeenCalledWith('oblique 400 14px Arial');
	});

	test.each([
		['100', 'normal'],
		['500', 'normal'],
		['600', 'bold'],
		['900', 'bold'],
		['400', '400'],
		['700', '700'],
		['bold', 'bold'],
	])('font weight %s is written as %s, which svg2pdf can find a font for', (weight, expected) => {
		const svg = parseSvg(
			makeText('normal', '<tspan x="1" y="20">changed: columns</tspan>').replace(
				'font-weight="400"',
				`font-weight="${weight}"`,
			),
		);

		adapt(svg);

		expect(svg.querySelector('text')!.getAttribute('font-weight')).toBe(expected);
	});

	describe('text decorations', () => {
		const lines = (decoration: string | null, content: string = 'removed'): (string | null)[][] => {
			const text = makeText('normal', `<tspan x="28" y="103" textLength="55">${content}</tspan>`).replace(
				'font-size="14px"',
				`font-size="100px"${decoration === null ? '' : ` text-decoration="${decoration}"`}`,
			);
			const svg = parseSvg(text);

			adapt(svg);

			return Array.from(svg.querySelectorAll('rect')).map((rect) =>
				['x', 'y', 'width', 'height', 'fill'].map((name) =>
					['y', 'height'].includes(name) ? Number(rect.getAttribute(name)).toFixed(1) : rect.getAttribute(name),
				),
			);
		};

		test('line-through is drawn through the middle of the text', () => {
			expect(lines('line-through')).toEqual([['28', '68.5', '55', '7.0', '#000']]);
		});

		test('underline is drawn below the baseline', () => {
			expect(lines('underline')).toEqual([['28', '107.5', '55', '7.0', '#000']]);
		});

		test('both are drawn when both are set', () => {
			expect(lines('underline line-through')).toHaveLength(2);
		});

		test('one line spans text that is split between fonts', () => {
			expect(lines('underline', 'Date → DateTime')).toEqual([['28', '107.5', '55', '7.0', '#000']]);
		});

		test.each([null, 'none'])('nothing is drawn for %s', (decoration) => {
			expect(lines(decoration)).toEqual([]);
		});
	});

	describe('characters the built-in PDF fonts do not have', () => {
		const runs = (line: string): Record<string, string | null>[] => {
			const svg = parseSvg(makeText('oblique', line));

			adapt(svg);

			return Array.from(svg.querySelectorAll('text')).map((text) => ({
				text: text.textContent,
				family: text.getAttribute('font-family'),
				style: text.getAttribute('font-style'),
				x: text.getAttribute('x'),
				textLength: text.getAttribute('textLength'),
				...(text.hasAttribute('transform') ? { transform: text.getAttribute('transform') } : {}),
			}));
		};

		test('an arrow gets the embedded font, and the text around it keeps its own', () => {
			expect(runs('<tspan x="100" y="20" textLength="160">MergeTree → View</tspan>')).toEqual([
				{ text: 'MergeTree', family: 'Arial', style: 'italic', x: '100', textLength: '90' },
				{
					text: '→',
					family: 'Embedded',
					style: 'normal',
					x: '0',
					textLength: null,
					transform: `translate(200 0) scale(${10 / 6} 1)`,
				},
				{ text: 'View', family: 'Arial', style: 'italic', x: '220', textLength: '40' },
			]);
		});

		test('positions follow the width the browser gave the line', () => {
			expect(runs('<tspan x="100" y="20" textLength="160">ab →→ cd</tspan>').map((run) => run.x)).toEqual([
				'100',
				'160',
				'220',
			]);
		});

		test('a single character that is not an arrow is centered, not stretched', () => {
			expect(runs('<tspan x="100" y="20" textLength="50">ab ж c</tspan>')[1]).toEqual({
				text: 'ж',
				family: 'Embedded',
				style: 'normal',
				x: String(100 + 30 * (50 / 60) + (10 * (50 / 60) - 6) / 2),
				textLength: null,
			});
		});

		test('a line in another alphabet gets the embedded font as a whole', () => {
			expect(runs('<tspan x="5" y="20" textLength="70">клиенты</tspan>')).toEqual([
				{ text: 'клиенты', family: 'Embedded', style: 'normal', x: '5', textLength: '70' },
			]);
		});

		test.each(['user_id', 'Exporting…', 'a — b', 'café', '“quoted” €5'])('%s is left as one run', (content) => {
			expect(runs(`<tspan x="5" y="20" textLength="70">${content}</tspan>`)).toEqual([
				{ text: content, family: 'Arial', style: 'italic', x: '5', textLength: '70' },
			]);
		});

		test('text already in the embedded font is not split', () => {
			const svg = parseSvg(makeText('normal', '<tspan x="5" y="20">SELECT a → b</tspan>').replace('Arial', 'Embedded'));

			adapt(svg);

			expect(svg.querySelectorAll('text')).toHaveLength(1);
		});
	});
});
