import { elementToSVG } from 'dom-to-svg';
import { exportReactFlow } from '@/app/utils/export';

jest.mock('dom-to-svg', () => ({ elementToSVG: jest.fn() }));
jest.mock('jspdf', () => jest.fn());
jest.mock('svg2pdf.js', () => ({ svg2pdf: jest.fn() }));

const canvas: string = `
	<div class="react-flow ch-show-selection">
		<div class="react-flow__viewport" style="transform: translate(5px, 7px) scale(0.5)"></div>
		<div class="react-flow__controls"></div>
		<svg>
			<path class="react-flow__edge-path" id="data" marker-end="url(#arrow)"></path>
			<path class="react-flow__edge-path" id="distributed"></path>
		</svg>
		<div aria-live="assertive">Moved selected node up. New position, x: 45, y: -15</div>
	</div>
`;

async function exportedCopy(): Promise<Element> {
	let copy: Element | null = null;

	jest.mocked(elementToSVG).mockImplementation((element) => {
		copy = element as Element;

		return document.implementation.createDocument('http://www.w3.org/2000/svg', 'svg') as XMLDocument;
	});

	await exportReactFlow({ x: -30, y: -40, width: 100, height: 100 }, 20, 'db', 'SVG');

	return copy as unknown as Element;
}

describe('exportReactFlow', () => {
	beforeAll(() => {
		const fonts = { add: jest.fn(), load: jest.fn().mockResolvedValue([]), ready: Promise.resolve() };
		const frameDocument = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument');

		Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
		Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', {
			configurable: true,
			get(this: HTMLIFrameElement): Document {
				return Object.defineProperty(frameDocument?.get?.call(this), 'fonts', { configurable: true, value: fonts });
			},
		});

		global.FontFace = jest.fn(() => ({ load: jest.fn().mockResolvedValue(undefined) })) as unknown as typeof FontFace;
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

	it('brings tables at negative coordinates into frame without moving the canvas', async () => {
		const copy = await exportedCopy();

		expect(copy.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform).toBe(
			'translate(50px, 60px) scale(1)',
		);
		expect(document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform).toBe(
			'translate(5px, 7px) scale(0.5)',
		);
	});

	it('leaves out controls and selection highlight without touching the canvas', async () => {
		const copy = await exportedCopy();

		expect(copy.querySelector('.react-flow__controls')).toBeNull();
		expect(copy.querySelector('.ch-show-selection')).toBeNull();
		expect(document.querySelector('.react-flow__controls')).not.toBeNull();
		expect(document.querySelector('.ch-show-selection')).not.toBeNull();
	});

	it('adds arrows only to edges that have one on the canvas', async () => {
		const copy = await exportedCopy();

		expect(copy.querySelector('#data')?.getAttribute('marker-end')).toBe('url(#arrow-closed)');
		expect(copy.querySelector('#distributed')?.hasAttribute('marker-end')).toBe(false);
	});
});
