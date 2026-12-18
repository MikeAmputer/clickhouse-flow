export type LayoutNode = {
	id: string;
	measured?: { width?: number; height?: number };
};

export type SettledExport = {
	suspend: () => void;
	resume: () => void;
	getNodes: () => LayoutNode[];
	run: () => Promise<void>;
	root?: ParentNode;
	maxFrames?: number;
};

const nextFrame = (): Promise<void> => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

export function staleNodeIds(nodes: LayoutNode[], root: ParentNode): string[] {
	const elements: Map<string, HTMLElement> = new Map(
		Array.from(root.querySelectorAll<HTMLElement>('.react-flow__node')).map((element): [string, HTMLElement] => [
			element.getAttribute('data-id') ?? '',
			element,
		]),
	);

	return nodes
		.filter((node) => {
			const element: HTMLElement | undefined = elements.get(node.id);

			return (
				element != null &&
				(element.offsetWidth !== node.measured?.width || element.offsetHeight !== node.measured?.height)
			);
		})
		.map((node) => node.id);
}

export async function settleLayout(
	getNodes: () => LayoutNode[],
	root: ParentNode = document,
	maxFrames: number = 60,
): Promise<boolean> {
	for (let frame = 0; frame < maxFrames; frame++) {
		await nextFrame();

		if (staleNodeIds(getNodes(), root).length === 0) {
			await nextFrame();

			return true;
		}
	}

	return false;
}

export async function exportWithSettledLayout(options: SettledExport): Promise<void> {
	let exported: Promise<void>;

	options.suspend();

	try {
		const settled: boolean = await settleLayout(options.getNodes, options.root, options.maxFrames);

		if (!settled) {
			console.warn('Export started before the layout settled, edges may not match the tables.');
		}

		exported = options.run();
	} finally {
		options.resume();
	}

	await exported;
}
