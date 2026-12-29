import type { Rect } from '@xyflow/react';
import { elementToSVG } from 'dom-to-svg';
import jsPDF from 'jspdf';
import { svg2pdf } from 'svg2pdf.js';
import {
	adaptArrowsForPdf,
	adaptOpacityForPdf,
	adaptTextForPdf,
	createTextMeasure,
	roundTableCorners,
} from '@/app/canvas/exportSvg';

const jbMonoRegularFamily = 'JetBrainsMonoRegular';
const jbMonoRegularPath = '/fonts/JetBrainsMono-Regular.ttf';
const jbMonoRegularFileName = 'JetBrainsMono-Regular.ttf';

const legendFontFamily = 'Roboto, Helvetica, Arial, sans-serif';

const collapsibleWhitespaceRegex = /^[ \t\n\r]|[ \t\n\r]$|[ \t\n\r]{2}|[\t\n\r]/;

function fetchCSS(): string {
	let css = '';
	for (const sheet of Array.from(document.styleSheets)) {
		try {
			const rules = sheet.cssRules;
			for (const rule of Array.from(rules)) {
				css += rule.cssText + '\n';
			}
		} catch {}
	}

	return css;
}

function inlineEdgeStyles(container: HTMLElement) {
	const edgePaths = container.querySelectorAll<SVGPathElement>('.react-flow__edge-path');

	edgePaths.forEach((path) => {
		const color: string = path.style.stroke || '#000';

		path.setAttribute('stroke', color);
		path.setAttribute('stroke-width', '1');
		path.setAttribute('fill', 'none');

		if (!path.hasAttribute('marker-end')) {
			return;
		}

		const isBlack: boolean = ['#000', 'rgb(0, 0, 0)'].includes(color);
		const markerId: string = isBlack ? 'arrow-closed' : `arrow-closed-${color.replace(/[^a-zA-Z0-9]/g, '')}`;
		path.setAttribute('marker-end', `url(#${markerId})`);

		const svg = path.closest('svg');
		if (svg && !svg.querySelector(`#${markerId}`)) {
			const marker = document.createElementNS('http://www.w3.org/2000/svg', 'marker');
			marker.setAttribute('id', markerId);
			marker.setAttribute('viewBox', '-10 -10 20 20');
			marker.setAttribute('refX', '0');
			marker.setAttribute('refY', '0');
			marker.setAttribute('markerWidth', '25');
			marker.setAttribute('markerHeight', '25');
			marker.setAttribute('orient', 'auto');
			marker.setAttribute('markerUnits', 'userSpaceOnUse');

			const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
			arrow.setAttribute('d', 'M-5,-4 L0,0 L-5,4 Z');
			arrow.setAttribute('fill', color);
			arrow.setAttribute('stroke', color);
			arrow.setAttribute('stroke-width', '1');
			arrow.setAttribute('stroke-linejoin', 'round');

			marker.appendChild(arrow);
			const defs =
				svg.querySelector('defs') ||
				svg.insertBefore(document.createElementNS('http://www.w3.org/2000/svg', 'defs'), svg.firstChild);
			defs.appendChild(marker);
		}
	});
}

function readPlainTextWithoutSelection(frame: Window): void {
	const native: Selection | null = frame.getSelection();

	if (!native) {
		return;
	}

	let current: Range | null = null;

	const readRenderedText = (range: Range): string => {
		native.removeAllRanges();
		native.addRange(range);

		const text: string = native.toString();
		native.removeAllRanges();

		return text;
	};

	const selection: Pick<Selection, 'addRange' | 'removeAllRanges' | 'toString'> = {
		addRange: (range: Range): void => {
			current = range;
		},
		removeAllRanges: (): void => {
			current = null;
		},
		toString: (): string => {
			const text: string = current?.toString() ?? '';

			return current && collapsibleWhitespaceRegex.test(text) ? readRenderedText(current) : text;
		},
	};

	frame.getSelection = (): Selection => selection as Selection;
}

export type ExportScope = {
	nodeIds: ReadonlySet<string>;
	edgeIds: ReadonlySet<string>;
};

export function keepOnly(container: Element, scope: ExportScope): void {
	container.querySelectorAll('.react-flow__node').forEach((node) => {
		if (!scope.nodeIds.has(node.getAttribute('data-id') ?? '')) {
			node.remove();
		}
	});

	container.querySelectorAll('.react-flow__edge').forEach((edge) => {
		if (!scope.edgeIds.has(edge.getAttribute('data-id') ?? '')) {
			edge.remove();
		}
	});
}

function moveHidden(container: Element): void {
	container.querySelectorAll('[export-move-first="true"]').forEach((el) => el.parentElement?.prepend(el));
	container.querySelectorAll('[export-move-last="true"]').forEach((el) => el.parentElement?.append(el));
}

export function spreadEdgeBoxes(container: Element, area: Rect): void {
	container.querySelectorAll<SVGSVGElement>('.react-flow__edges > svg:not(.react-flow__marker)').forEach((svg) => {
		svg.setAttribute('viewBox', `${area.x} ${area.y} ${area.width} ${area.height}`);
		svg.style.left = `${area.x}px`;
		svg.style.top = `${area.y}px`;
		svg.style.width = `${area.width}px`;
		svg.style.height = `${area.height}px`;
	});
}

function coverEdges(nodeBounds: Rect, container: Element, scope?: ExportScope): Rect {
	const boxes: Rect[] = Array.from(container.querySelectorAll<SVGPathElement>('.react-flow__edge-path'))
		.filter((path) => !scope || scope.edgeIds.has(path.closest('.react-flow__edge')?.getAttribute('data-id') ?? ''))
		.map((path) => path.getBBox());

	return [nodeBounds, ...boxes].reduce((area, box) => {
		const x: number = Math.min(area.x, box.x);
		const y: number = Math.min(area.y, box.y);

		return {
			x,
			y,
			width: Math.max(area.x + area.width, box.x + box.width) - x,
			height: Math.max(area.y + area.height, box.y + box.height) - y,
		};
	});
}

function addLegend(container: Element, clone: Element, left: number, top: number): HTMLElement | null {
	const legend = container.querySelector('[export-legend="true"]')?.cloneNode(true) as HTMLElement | undefined;

	if (!legend) {
		return null;
	}

	legend.style.fontFamily = legendFontFamily;
	legend.style.position = 'absolute';
	legend.style.left = `${left}px`;
	legend.style.top = `${top}px`;
	clone.append(legend);

	return legend;
}

export const exportReactFlow = async (
	nodeBounds: Rect,
	padding: number,
	dbConfigName: string,
	format: 'PDF' | 'SVG',
	scope?: ExportScope,
	withLegend = false,
): Promise<void> => {
	const containerQuery = '.react-flow';

	const container = document.querySelector(containerQuery);
	if (!container) throw new Error(`Could not find container with query: ${containerQuery}`);

	const bounds: Rect = coverEdges(nodeBounds, container, scope);
	const flowWidth: number = bounds.width + padding * 2;
	const flowHeight: number = bounds.height + padding * 2;

	const clone = container.cloneNode(true) as HTMLElement;

	const viewport = clone.querySelector<HTMLElement>('.react-flow__viewport');
	if (viewport) {
		viewport.style.transform = `translate(${padding - bounds.x}px, ${padding - bounds.y}px) scale(1)`;
	}

	clone.classList.remove('ch-show-selection');

	if (scope) {
		keepOnly(clone, scope);
	}

	spreadEdgeBoxes(clone, { x: bounds.x - padding, y: bounds.y - padding, width: flowWidth, height: flowHeight });

	const legend: HTMLElement | null = withLegend ? addLegend(container, clone, Math.round(flowWidth), padding) : null;
	const iframe = await createExportFrame(flowWidth, flowHeight);

	const iframeDocument = iframe.contentDocument;
	if (!iframeDocument || !iframe.contentWindow) throw new Error('Could not get iframe document');

	readPlainTextWithoutSelection(iframe.contentWindow);

	await ensureFontLoaded(jbMonoRegularFamily, jbMonoRegularPath);
	injectFontFaceIntoIframe(iframeDocument, jbMonoRegularFamily, jbMonoRegularPath);
	await iframeDocument.fonts.load(`13px ${jbMonoRegularFamily}`);

	const iframeStyle = iframeDocument.createElement('style');
	iframeStyle.innerHTML = fetchCSS();
	iframeDocument.head.append(iframeStyle);

	clone
		.querySelectorAll('[aria-live], .ch-edge-grip, .react-flow__panel[export-hide="true"], [export-remove="true"]')
		.forEach((el) => el.remove());

	const elementsToHide = clone.querySelectorAll('[export-hide="true"]');
	elementsToHide.forEach((el) => {
		const htmlEl = el as HTMLElement;
		htmlEl.style.opacity = '0';
		htmlEl.style.pointerEvents = 'none';
	});

	moveHidden(clone);

	const cellsToTrim = clone.querySelectorAll('[export-trim="true"]');
	cellsToTrim.forEach((cell) => {
		const el = cell as HTMLElement;
		el.style.borderRightWidth = '0px';
		el.style.borderLeftWidth = '0px';
		el.style.borderBottomWidth = '0px';
		el.style.borderTopWidth = '0px';
	});

	clone.querySelectorAll<HTMLElement>('[export-mono="true"]').forEach((el) => {
		el.style.fontFamily = jbMonoRegularFamily;
	});

	const sqlTextCells = clone.querySelectorAll('[sql-text="true"]');
	sqlTextCells.forEach((cell) => {
		const el = cell as HTMLElement;

		el.style.fontFamily = jbMonoRegularFamily;

		const text = el.textContent || '';

		const html = text
			.split('\n')
			.map((line) => {
				const leading = line.match(/^\s+/)?.[0] ?? '';
				const rest = line.slice(leading.length);

				const escapedRest = rest.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

				const escapedLeading = leading.replace(/\t/g, '  ').replace(/ /g, '&nbsp;');

				return escapedLeading + escapedRest;
			})
			.join('<br/>');

		el.innerHTML = html;
	});

	const originalTransform = getComputedStyle(container).transform;
	clone.style.transform = originalTransform;
	iframeDocument.body.append(clone);
	inlineEdgeStyles(clone);

	const width: number = legend ? flowWidth + legend.offsetWidth + padding : flowWidth;
	const height: number = legend ? Math.max(flowHeight, legend.offsetHeight + padding * 2) : flowHeight;

	iframe.style.width = `${width}px`;
	iframe.style.height = `${height}px`;

	const svgDocument = elementToSVG(iframeDocument.documentElement);

	const svgRoot = svgDocument.documentElement as unknown as SVGElement;
	roundTableCorners(svgRoot);

	const jbMonoRegularBase64 = await loadFont(jbMonoRegularPath);
	injectFontIntoSvg(svgRoot, jbMonoRegularBase64, jbMonoRegularFamily);

	const svgString = new XMLSerializer().serializeToString(svgDocument);

	if (format === 'SVG') {
		const svgBlob = new Blob([svgString], { type: 'image/svg+xml' });
		const svgUrl = URL.createObjectURL(svgBlob);

		const a = document.createElement('a');
		a.href = svgUrl;
		a.download = `chflow_${dbConfigName}.svg`;
		a.click();
		URL.revokeObjectURL(svgUrl);
	} else if (format === 'PDF') {
		const pdf = new jsPDF({
			orientation: width > height ? 'landscape' : 'portrait',
			unit: 'pt',
			format: [width, height],
		});

		pdf.addFileToVFS(jbMonoRegularFileName, jbMonoRegularBase64);
		pdf.addFont(jbMonoRegularFileName, jbMonoRegularFamily, 'normal');
		pdf.setFont(jbMonoRegularFamily);

		const parser = new DOMParser();
		const svgElement = parser.parseFromString(svgString, 'image/svg+xml').documentElement;
		adaptOpacityForPdf(svgElement, getComputedStyle(container).backgroundColor);
		adaptArrowsForPdf(svgElement);
		adaptTextForPdf(svgElement, createTextMeasure(), jbMonoRegularFamily);

		await svg2pdf(svgElement, pdf, {
			x: 0,
			y: 0,
			width,
			height,
		});

		pdf.save(`chflow_${dbConfigName}.pdf`);
	}

	setTimeout(() => iframe.remove(), 1000);
};

async function createExportFrame(width: number, height: number): Promise<HTMLIFrameElement> {
	const iframe = document.createElement('iframe');
	iframe.style.width = `${width}px`;
	iframe.style.height = `${height}px`;
	iframe.style.position = 'fixed';
	iframe.style.top = '150%';
	iframe.style.left = '150%';
	iframe.srcdoc = '<!DOCTYPE html><html style="height: 100%"><body style="height: 100%">';

	const loaded = new Promise<void>((resolve) => iframe.addEventListener('load', () => resolve(), { once: true }));
	document.body.append(iframe);
	await loaded;

	return iframe;
}

function injectFontIntoSvg(svg: SVGElement, base64Font: string, fontFamily: string) {
	const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');

	style.textContent = `
@font-face {
  font-family: "${fontFamily}";
  src: url("data:font/truetype;base64,${base64Font}") format("truetype");
  font-weight: normal;
  font-style: normal;
}
`;

	svg.insertBefore(style, svg.firstChild);
}

async function loadFont(url: string): Promise<string> {
	const res = await fetch(url);
	const buffer = await res.arrayBuffer();

	let binary = '';
	const bytes = new Uint8Array(buffer);
	const chunkSize = 0x8000;

	for (let i = 0; i < bytes.length; i += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
	}

	return btoa(binary);
}

async function ensureFontLoaded(fontFamily: string, fontPath: string): Promise<void> {
	if (Array.from(document.fonts).some((font) => font.family === fontFamily && font.status === 'loaded')) {
		return;
	}

	const font = new FontFace(fontFamily, `url(${fontPath})`);

	await font.load();
	document.fonts.add(font);
	await document.fonts.ready;
}

function injectFontFaceIntoIframe(doc: Document, fontFamily: string, fontPath: string) {
	const style = doc.createElement('style');
	style.textContent = `
    @font-face {
      font-family: ${fontFamily};
      src: url("${fontPath}") format("truetype");
      font-weight: normal;
      font-style: normal;
    }
  `;
	doc.head.appendChild(style);
}
