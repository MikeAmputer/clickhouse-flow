import { elementToSVG } from 'dom-to-svg';
import { exportReactFlow, type ExportScope } from '@/app/utils/export';

jest.mock('dom-to-svg', () => ({ elementToSVG: jest.fn() }));
jest.mock('jspdf', () => jest.fn());
jest.mock('svg2pdf.js', () => ({ svg2pdf: jest.fn() }));

const canvas: string = `
	<div class="react-flow ch-show-selection">
		<div class="react-flow__viewport" style="transform: translate(5px, 7px) scale(0.5)"></div>
		<svg>
			<path class="react-flow__edge-path" id="data" marker-end="url(#arrow)"></path>
			<path class="react-flow__edge-path" id="distributed"></path>
		</svg>
		<div aria-live="assertive">Moved selected node up. New position, x: 45, y: -15</div>
	</div>
`;

const graph: string = `
	<div class="react-flow">
		<div class="react-flow__viewport"></div>
		<div class="react-flow__node" data-id="a"></div>
		<div class="react-flow__node" data-id="b"></div>
		<div class="react-flow__node" data-id="c"></div>
		<div class="react-flow__edges">
			<svg class="react-flow__marker"></svg>
			<svg><g class="react-flow__edge" data-id="a-b"></g></svg>
			<svg><g class="react-flow__edge" data-id="b-c"></g></svg>
		</div>
	</div>
`;

async function exportedCopy(scope?: ExportScope): Promise<Element> {
	let copy: Element | null = null;

	jest.mocked(elementToSVG).mockImplementation((element) => {
		copy = element as Element;

		return document.implementation.createDocument('http://www.w3.org/2000/svg', 'svg') as XMLDocument;
	});

	await exportReactFlow({ x: -30, y: -40, width: 100, height: 100 }, 20, 'db', 'SVG', scope);

	return copy as unknown as Element;
}

type FrameWindow = Window & Pick<typeof globalThis, 'Selection'>;

type TextReading = {
	text: string;
	usedNativeSelection: boolean;
};

async function readTextDuringExport(text: string): Promise<TextReading> {
	document.querySelector('.react-flow__viewport')?.insertAdjacentHTML('beforeend', `<span id="text">${text}</span>`);

	let reading: TextReading | null = null;

	jest.mocked(elementToSVG).mockImplementation((element) => {
		const frame = element.ownerDocument.defaultView as unknown as FrameWindow;
		const native = jest.spyOn(frame.Selection.prototype, 'toString').mockReturnValue('rendered text');
		const selection = frame.getSelection() as Selection;
		const range: Range = element.ownerDocument.createRange();

		range.selectNodeContents(element.querySelector('#text') as Element);
		selection.removeAllRanges();
		selection.addRange(range);

		reading = { text: selection.toString(), usedNativeSelection: native.mock.calls.length > 0 };

		return document.implementation.createDocument('http://www.w3.org/2000/svg', 'svg') as XMLDocument;
	});

	await exportReactFlow({ x: 0, y: 0, width: 100, height: 100 }, 20, 'db', 'SVG');

	return reading as unknown as TextReading;
}

describe('exportReactFlow', () => {
	beforeAll(() => {
		const fonts = Object.assign(new Set(), { load: jest.fn().mockResolvedValue([]), ready: Promise.resolve() });
		const frameDocument = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument');

		Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
		Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', {
			configurable: true,
			get(this: HTMLIFrameElement): Document {
				return Object.defineProperty(frameDocument?.get?.call(this), 'fonts', { configurable: true, value: fonts });
			},
		});

		global.FontFace = jest.fn((family: string) => ({
			family,
			status: 'loaded',
			load: jest.fn().mockResolvedValue(undefined),
		})) as unknown as typeof FontFace;
		global.fetch = jest.fn().mockResolvedValue({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
		URL.createObjectURL = jest.fn(() => 'blob:export');
		URL.revokeObjectURL = jest.fn();
		jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
	});

	beforeEach(() => {
		document.body.innerHTML = canvas;
	});

	it('leaves out screen reader announcements without touching the canvas', async () => {
		const copy = await exportedCopy();

		expect(copy.textContent).not.toContain('Moved selected node');
		expect(document.querySelector('[aria-live]')).not.toBeNull();
	});

	it.each([
		['the export spinner', '<span>Exporting…</span>', 'Exporting…'],
		['the search box', '<input value="users" /><span>1 / 6</span>', '1 / 6'],
	])('leaves out %s without touching the canvas', async (_, content, text) => {
		document
			.querySelector('.react-flow')
			?.insertAdjacentHTML('beforeend', `<div class="react-flow__panel" export-hide="true">${content}</div>`);

		const copy = await exportedCopy();

		expect(copy.querySelector('.react-flow__panel')).toBeNull();
		expect(copy.textContent).not.toContain(text);
		expect(document.querySelector('.react-flow__panel')?.textContent).toContain(text);
	});

	it('copies the canvas the moment it is called, before anything can change it', async () => {
		document
			.querySelector('.react-flow')
			?.insertAdjacentHTML('beforeend', '<div class="react-flow__node" data-id="a" data-state="plain"></div>');

		let copy: Element | null = null;

		jest.mocked(elementToSVG).mockImplementation((element) => {
			copy = element as Element;

			return document.implementation.createDocument('http://www.w3.org/2000/svg', 'svg') as XMLDocument;
		});

		const exported: Promise<void> = exportReactFlow({ x: 0, y: 0, width: 100, height: 100 }, 20, 'db', 'SVG');

		document.querySelector('.react-flow__node')?.setAttribute('data-state', 'searching');

		await exported;

		expect((copy as unknown as Element).querySelector('.react-flow__node')?.getAttribute('data-state')).toBe('plain');
	});

	it('keeps hidden controls inside tables, which take up space', async () => {
		document
			.querySelector('.react-flow__viewport')
			?.insertAdjacentHTML('beforeend', '<button export-hide="true"></button>');

		const copy = await exportedCopy();

		expect(copy.querySelector<HTMLElement>('button')?.style.opacity).toBe('0');
	});

	it('brings tables at negative coordinates into frame without moving the canvas', async () => {
		const copy = await exportedCopy();

		expect(copy.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform).toBe(
			'translate(50px, 60px) scale(1)',
		);
		expect(document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform).toBe(
			'translate(5px, 7px) scale(0.5)',
		);
	});

	it('leaves out the selection highlight without touching the canvas', async () => {
		const copy = await exportedCopy();

		expect(copy.querySelector('.ch-show-selection')).toBeNull();
		expect(document.querySelector('.ch-show-selection')).not.toBeNull();
	});

	it('adds arrows only to edges that have one on the canvas', async () => {
		const copy = await exportedCopy();

		expect(copy.querySelector('#data')?.getAttribute('marker-end')).toBe('url(#arrow-closed)');
		expect(copy.querySelector('#distributed')?.hasAttribute('marker-end')).toBe(false);
	});

	it('gives a colored edge an arrow of the same color', async () => {
		const edge = document.querySelector<SVGPathElement>('#data') as SVGPathElement;
		edge.style.stroke = 'rgb(46, 125, 50)';

		const copy = await exportedCopy();
		const marker = copy.querySelector('#arrow-closed-rgb4612550');

		expect(copy.querySelector('#data')?.getAttribute('stroke')).toBe('rgb(46, 125, 50)');
		expect(copy.querySelector('#data')?.getAttribute('marker-end')).toBe('url(#arrow-closed-rgb4612550)');
		expect(marker?.querySelector('path')?.getAttribute('fill')).toBe('rgb(46, 125, 50)');
	});

	it('exports only the requested nodes and the edges between them', async () => {
		document.body.innerHTML = graph;

		const copy = await exportedCopy({ nodeIds: new Set(['a', 'b']), edgeIds: new Set(['a-b']) });

		expect([...copy.querySelectorAll('.react-flow__node')].map((node) => node.getAttribute('data-id'))).toEqual([
			'a',
			'b',
		]);
		expect([...copy.querySelectorAll('.react-flow__edge')].map((edge) => edge.getAttribute('data-id'))).toEqual([
			'a-b',
		]);
		expect(document.querySelectorAll('.react-flow__node')).toHaveLength(3);
		expect(document.querySelectorAll('.react-flow__edge')).toHaveLength(2);
	});

	it('exports everything when no scope is given', async () => {
		document.body.innerHTML = graph;

		const copy = await exportedCopy();

		expect(copy.querySelectorAll('.react-flow__node')).toHaveLength(3);
		expect(copy.querySelectorAll('.react-flow__edge')).toHaveLength(2);
	});

	it.each(['user_id', 'changed: sorting key', '\u00a0\u00a0count() AS events'])(
		'reads %j without the slow native selection',
		async (text) => {
			expect(await readTextDuringExport(text)).toEqual({ text, usedNativeSelection: false });
		},
	);

	it.each([' leading', 'trailing ', 'two  spaces', 'line\nbreak', 'a\ttab'])(
		'lets the browser collapse the whitespace of %j',
		async (text) => {
			expect(await readTextDuringExport(text)).toEqual({ text: 'rendered text', usedNativeSelection: true });
		},
	);

	it('loads the SQL font once for any number of exports', async () => {
		await exportedCopy();
		await exportedCopy();

		expect(Array.from(document.fonts)).toHaveLength(1);
	});

	it('stretches each edge box over the exported area so edges far from the origin are not clipped', async () => {
		document.body.innerHTML = graph;

		const copy = await exportedCopy();
		const [marker, first, second] = [...copy.querySelectorAll<SVGSVGElement>('.react-flow__edges > svg')];

		expect(first.getAttribute('viewBox')).toBe('-50 -60 140 140');
		expect(first.style.left).toBe('-50px');
		expect(first.style.top).toBe('-60px');
		expect(first.style.width).toBe('140px');
		expect(first.style.height).toBe('140px');
		expect(second.getAttribute('viewBox')).toBe('-50 -60 140 140');
		expect(marker.hasAttribute('viewBox')).toBe(false);
	});

	it('moves a hidden arrow in front of the type so it leaves no gap after it', async () => {
		document.body.innerHTML = graph;
		document
			.querySelector('.react-flow__node')
			?.insertAdjacentHTML(
				'beforeend',
				'<p id="type"><span>Nested(…)</span><button export-hide="true" export-move-first="true"></button></p>',
			);

		const copy = await exportedCopy();
		const tagNames = (root: ParentNode): string[] =>
			Array.from(root.querySelector('#type')?.children ?? []).map((el) => el.tagName);

		expect(tagNames(copy)).toEqual(['BUTTON', 'SPAN']);
		expect(tagNames(document)).toEqual(['SPAN', 'BUTTON']);
	});
});
