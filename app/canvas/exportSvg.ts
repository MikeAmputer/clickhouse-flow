/**
 * Rewrites the SVG produced by dom-to-svg so that the export looks like the page.
 *
 * dom-to-svg output handled here:
 * - a table or a stats node is a <g aria-label="ch-table-container|ch-stats-container" mask="url(#...)"> holding a
 *   rounded <rect> inside <g data-stacking-layer="rootBackgroundAndBorders"> and a square <mask> that clips the
 *   content;
 * - a text node is a <text dominant-baseline="text-after-edge"> with a <tspan x y textLength> per line,
 *   where y is the bottom edge of the line.
 *
 * svg2pdf.js ignores masks and dominant-baseline, reads textLength from <text> only, renders oblique
 * text upright and finds a font only for normal and bold weights. It applies the opacity of a group to
 * every shape in it separately and ignores text-decoration. The built-in PDF fonts contain the WinAnsi
 * characters only.
 */

const svgNamespace = 'http://www.w3.org/2000/svg';

export type TextMeasure = {
	descent: (font: string) => number;
	width: (font: string, text: string) => number;
};

type TextDecorationLine = {
	name: string;
	offset: number;
};

const textDecorationLines: TextDecorationLine[] = [
	{ name: 'underline', offset: 0.11 },
	{ name: 'line-through', offset: -0.28 },
];
const textDecorationThickness = 0.07;

const horizontalArrowRegex = /^[←→↔]$/;

const supportedFontWeights: Set<string> = new Set(['normal', 'bold', '400', '700']);

const winAnsiCharacters = '\\x20-\\x7e\\xa0-\\xff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const unsupportedCharacterRegex = new RegExp(`[^\\s${winAnsiCharacters}]`);
const runRegex = new RegExp(`[\\s${winAnsiCharacters}]+|[^\\s${winAnsiCharacters}]+`, 'g');

const tableContainerSelector = '[aria-label="ch-table-container"], [aria-label="ch-stats-container"]';

export function roundTableCorners(svg: Element): void {
	svg.querySelectorAll(tableContainerSelector).forEach((table: Element, index: number): void => {
		const children: Element[] = Array.from(table.children);
		const background: Element | null =
			children
				.find((child) => child.getAttribute('data-stacking-layer') === 'rootBackgroundAndBorders')
				?.querySelector('rect[rx]') ?? null;

		if (!background) {
			return;
		}

		const clipPathId = `table-clip-${index}`;
		const clipPath = table.ownerDocument.createElementNS(svgNamespace, 'clipPath');
		clipPath.setAttribute('id', clipPathId);
		clipPath.appendChild(background.cloneNode());

		children.find((child) => child.localName === 'mask')?.remove();
		table.removeAttribute('mask');
		table.setAttribute('clip-path', `url(#${clipPathId})`);
		table.prepend(clipPath);
	});
}

export function adaptOpacityForPdf(svg: Element, backgroundColor: string): void {
	svg.querySelectorAll(tableContainerSelector).forEach((table: Element): void => {
		const opacity = Number(table.getAttribute('opacity') ?? 1);
		const background: Element | null = table.querySelector('clipPath > rect');

		if (!background || opacity <= 0 || opacity >= 1) {
			return;
		}

		const veil = background.cloneNode() as Element;
		veil.setAttribute('fill', backgroundColor);
		veil.setAttribute('fill-opacity', String(Math.round((1 - opacity) * 1000) / 1000));

		table.removeAttribute('opacity');
		table.appendChild(veil);
	});
}

export function adaptArrowsForPdf(svg: Element): void {
	svg.querySelectorAll('.react-flow__edge').forEach((edge: Element): void => {
		const line: SVGElement | null = edge.querySelector<SVGElement>('.react-flow__edge-path');
		const lineWidth: number = parseFloat(line?.style.strokeWidth ?? '') || 1;

		edge.parentElement?.querySelectorAll('marker').forEach((marker: Element): void => {
			['markerWidth', 'markerHeight'].forEach((name) => {
				marker.setAttribute(name, String(Number(marker.getAttribute(name)) / lineWidth));
			});
		});
	});
}

export function adaptTextForPdf(svg: Element, measure: TextMeasure, fallbackFontFamily: string): void {
	svg.querySelectorAll('text[dominant-baseline="text-after-edge"]').forEach((text: Element): void => {
		const font: string = toCanvasFont(text);
		const descent: number = measure.descent(font);

		text.querySelectorAll('tspan').forEach((line: Element): void => {
			const textLine: Element = toTextLine(text, line, descent);

			text.before(
				...splitByFont(textLine, font, measure, fallbackFontFamily),
				...drawTextDecorations(textLine, font, measure),
			);
		});

		text.remove();
	});
}

export function createTextMeasure(): TextMeasure {
	const context: CanvasRenderingContext2D | null = document.createElement('canvas').getContext('2d');
	if (!context) throw new Error('Could not get canvas context');

	return {
		descent: (font: string): number => {
			context.font = font;

			return context.measureText('x').fontBoundingBoxDescent;
		},
		width: (font: string, text: string): number => {
			context.font = font;

			return context.measureText(text).width;
		},
	};
}

function drawTextDecorations(line: Element, font: string, measure: TextMeasure): Element[] {
	const decoration: string = line.getAttribute('text-decoration') ?? '';
	const fontSize: number = parseFloat(line.getAttribute('font-size') ?? '0');
	const width = Number(line.getAttribute('textLength') ?? measure.width(font, line.textContent ?? ''));
	const thickness: number = fontSize * textDecorationThickness;

	return textDecorationLines
		.filter(({ name }) => decoration.split(' ').includes(name))
		.map(({ offset }): Element => {
			const rect = line.ownerDocument.createElementNS(svgNamespace, 'rect');
			rect.setAttribute('x', line.getAttribute('x') ?? '0');
			rect.setAttribute('y', String(Number(line.getAttribute('y')) + fontSize * offset - thickness / 2));
			rect.setAttribute('width', String(width));
			rect.setAttribute('height', String(thickness));
			rect.setAttribute('fill', line.getAttribute('fill') ?? '#000');

			return rect;
		});
}

function splitByFont(line: Element, font: string, measure: TextMeasure, fallbackFontFamily: string): Element[] {
	const content: string = line.textContent ?? '';

	if (line.getAttribute('font-family')?.includes(fallbackFontFamily)) {
		return [withFont(line, fallbackFontFamily)];
	}

	if (!unsupportedCharacterRegex.test(content)) {
		return [line];
	}

	const runs: string[] = (content.match(runRegex) ?? []).filter((run) => run.trim() !== '');

	if (runs.length === 1) {
		return [withFont(line, fallbackFontFamily)];
	}

	const contentWidth: number = measure.width(font, content);
	const scale: number = contentWidth > 0 ? Number(line.getAttribute('textLength') ?? contentWidth) / contentWidth : 1;
	const x = Number(line.getAttribute('x'));
	let searchFrom = 0;

	return runs.map((run: string): Element => {
		const text: string = run.trim();
		const start: number = content.indexOf(text, searchFrom);
		searchFrom = start + text.length;

		const result = line.cloneNode(false) as Element;
		result.textContent = text;
		const slotX: number = x + measure.width(font, content.slice(0, start)) * scale;
		const slotWidth: number = measure.width(font, text) * scale;

		if (Array.from(text).length > 1) {
			result.setAttribute('x', String(slotX));
			result.setAttribute('textLength', String(slotWidth));
		} else {
			const glyphWidth: number = measure.width(`${line.getAttribute('font-size')} ${fallbackFontFamily}`, text);
			result.removeAttribute('textLength');

			if (horizontalArrowRegex.test(text) && glyphWidth > 0) {
				result.setAttribute('x', '0');
				result.setAttribute('transform', `translate(${slotX} 0) scale(${slotWidth / glyphWidth} 1)`);
			} else {
				result.setAttribute('x', String(slotX + (slotWidth - glyphWidth) / 2));
			}
		}

		return unsupportedCharacterRegex.test(text) ? withFont(result, fallbackFontFamily) : result;
	});
}

function withFont(text: Element, fontFamily: string): Element {
	text.setAttribute('font-family', fontFamily);
	text.setAttribute('font-style', 'normal');
	text.setAttribute('font-weight', 'normal');

	return text;
}

function toCanvasFont(text: Element): string {
	return ['font-style', 'font-weight', 'font-size', 'font-family'].map((name) => text.getAttribute(name)).join(' ');
}

function toTextLine(text: Element, line: Element, descent: number): Element {
	const result = text.cloneNode(false) as Element;

	Array.from(line.attributes).forEach((attribute: Attr): void => {
		result.setAttributeNS(attribute.namespaceURI, attribute.name, attribute.value);
	});

	result.removeAttribute('dominant-baseline');
	result.setAttribute('y', String(Number(line.getAttribute('y')) - descent));

	if (result.getAttribute('font-style')?.startsWith('oblique')) {
		result.setAttribute('font-style', 'italic');
	}

	const weight: string | null = result.getAttribute('font-weight');

	if (weight !== null && !supportedFontWeights.has(weight)) {
		result.setAttribute('font-weight', Number(weight) >= 600 ? 'bold' : 'normal');
	}

	result.textContent = line.textContent;

	return result;
}
