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
 * svg2pdf.js ignores masks and dominant-baseline, reads textLength from <text> only and renders oblique
 * text upright.
 */

const svgNamespace = 'http://www.w3.org/2000/svg';

export type FontDescentMeasure = (font: string) => number;

const tableContainerSelector: string = '[aria-label="ch-table-container"], [aria-label="ch-stats-container"]';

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

export function adaptTextForPdf(svg: Element, measureDescent: FontDescentMeasure): void {
	svg.querySelectorAll('text[dominant-baseline="text-after-edge"]').forEach((text: Element): void => {
		const descent: number = measureDescent(toCanvasFont(text));

		text.querySelectorAll('tspan').forEach((line: Element): void => {
			text.before(toTextLine(text, line, descent));
		});

		text.remove();
	});
}

export function createFontDescentMeasure(): FontDescentMeasure {
	const context: CanvasRenderingContext2D | null = document.createElement('canvas').getContext('2d');
	if (!context) throw new Error('Could not get canvas context');

	return (font: string): number => {
		context.font = font;

		return context.measureText('x').fontBoundingBoxDescent;
	};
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

	result.textContent = line.textContent;

	return result;
}
