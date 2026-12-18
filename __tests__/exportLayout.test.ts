import { exportWithSettledLayout, settleLayout, staleNodeIds, type LayoutNode } from '../app/utils/exportLayout';

type Size = { width: number; height: number };

const nextFrame = (): Promise<void> => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

function renderNode(id: string, size: Size): HTMLElement {
	const element: HTMLElement = document.createElement('div');

	element.className = 'react-flow__node';
	element.setAttribute('data-id', id);
	setSize(element, size);
	document.body.append(element);

	return element;
}

function setSize(element: HTMLElement, size: Size): void {
	Object.defineProperty(element, 'offsetWidth', { configurable: true, value: size.width });
	Object.defineProperty(element, 'offsetHeight', { configurable: true, value: size.height });
}

const measuredAs = (id: string, size: Size): LayoutNode => ({ id, measured: size });

describe('export layout', () => {
	beforeEach(() => {
		document.body.innerHTML = '';
	});

	describe('staleNodeIds', () => {
		it('is empty when every measurement matches what is rendered', () => {
			renderNode('a', { width: 250, height: 62 });

			expect(staleNodeIds([measuredAs('a', { width: 250, height: 62 })], document)).toEqual([]);
		});

		it.each([
			['wider', { width: 307, height: 62 }],
			['taller', { width: 250, height: 80 }],
		])('lists a node that was measured %s than it is rendered', (_, measured) => {
			renderNode('a', { width: 250, height: 62 });
			renderNode('b', { width: 100, height: 40 });

			expect(staleNodeIds([measuredAs('a', measured), measuredAs('b', { width: 100, height: 40 })], document)).toEqual([
				'a',
			]);
		});

		it('lists a node that was never measured', () => {
			renderNode('a', { width: 250, height: 62 });

			expect(staleNodeIds([{ id: 'a' }], document)).toEqual(['a']);
		});

		it('ignores a node that is not rendered', () => {
			expect(staleNodeIds([measuredAs('gone', { width: 250, height: 62 })], document)).toEqual([]);
		});
	});

	describe('settleLayout', () => {
		it('settles once measurements match the page', async () => {
			renderNode('a', { width: 250, height: 62 });

			await expect(settleLayout(() => [measuredAs('a', { width: 250, height: 62 })])).resolves.toBe(true);
		});

		it('waits for measurements that catch up later', async () => {
			renderNode('a', { width: 250, height: 62 });
			const node: LayoutNode = measuredAs('a', { width: 307, height: 62 });
			let measuredAt: number = -1;

			const settled: Promise<boolean> = settleLayout(() => [node]).then((result) => {
				measuredAt = node.measured?.width ?? -1;

				return result;
			});

			await nextFrame();
			await nextFrame();
			node.measured = { width: 250, height: 62 };

			await expect(settled).resolves.toBe(true);
			expect(measuredAt).toBe(250);
		});

		it('gives up after the given number of frames', async () => {
			renderNode('a', { width: 250, height: 62 });

			await expect(settleLayout(() => [measuredAs('a', { width: 307, height: 62 })], document, 3)).resolves.toBe(false);
		});
	});

	describe('exportWithSettledLayout', () => {
		const events: string[] = [];

		const exportWith = (overrides: Partial<Parameters<typeof exportWithSettledLayout>[0]> = {}): Promise<void> =>
			exportWithSettledLayout({
				suspend: () => events.push('suspend'),
				resume: () => events.push('resume'),
				getNodes: () => [],
				run: async () => {
					events.push('run');
				},
				...overrides,
			});

		beforeEach(() => {
			events.length = 0;
			jest.spyOn(console, 'warn').mockImplementation(() => {});
		});

		afterEach(() => {
			jest.restoreAllMocks();
		});

		it('exports with search suspended and brings it back right after', async () => {
			await exportWith();

			expect(events).toEqual(['suspend', 'run', 'resume']);
		});

		it('exports only after React Flow has measured the tables as they look without search', async () => {
			const table: HTMLElement = renderNode('a', { width: 307, height: 62 });
			const node: LayoutNode = measuredAs('a', { width: 307, height: 62 });
			const seenByExport: { rendered: number; measured: number | undefined }[] = [];

			await exportWith({
				getNodes: () => [node],
				suspend: () => {
					events.push('suspend');
					setSize(table, { width: 250, height: 62 });
					setTimeout(() => {
						node.measured = { width: 250, height: 62 };
					}, 40);
				},
				run: async () => {
					events.push('run');
					seenByExport.push({ rendered: table.offsetWidth, measured: node.measured?.width });
				},
			});

			expect(seenByExport).toEqual([{ rendered: 250, measured: 250 }]);
		});

		it('exports anyway when the layout does not settle, and says so', async () => {
			renderNode('a', { width: 250, height: 62 });

			await exportWith({ getNodes: () => [measuredAs('a', { width: 307, height: 62 })], maxFrames: 2 });

			expect(events).toEqual(['suspend', 'run', 'resume']);
			expect(console.warn).toHaveBeenCalledTimes(1);
		});

		it('brings search back when the export fails to start', async () => {
			await expect(
				exportWith({
					run: () => {
						throw new Error('no canvas');
					},
				}),
			).rejects.toThrow('no canvas');

			expect(events).toEqual(['suspend', 'resume']);
		});

		it('brings search back before the export finishes writing the file', async () => {
			let finish: () => void = () => {};

			const exported: Promise<void> = exportWith({
				run: () => new Promise<void>((resolve) => (finish = resolve)),
			});

			await nextFrame();
			await nextFrame();
			await nextFrame();

			expect(events).toEqual(['suspend', 'resume']);

			finish();
			await exported;
		});
	});
});
