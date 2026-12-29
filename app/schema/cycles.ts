export type CycleLink = [source: string, target: string];

type Frame = {
	node: string;
	next: number;
};

export function findCycles(links: CycleLink[]): string[][] {
	const adjacent: Map<string, string[]> = new Map();

	links.forEach(([source, target]) => {
		if (source === target) {
			return;
		}

		const targets: string[] | undefined = adjacent.get(source);

		if (targets) {
			targets.push(target);
		} else {
			adjacent.set(source, [target]);
		}
	});

	const order: Map<string, number> = new Map();
	const lowest: Map<string, number> = new Map();
	const onStack: Set<string> = new Set();
	const stack: string[] = [];
	const groups: string[][] = [];

	const enter = (node: string): void => {
		order.set(node, order.size);
		lowest.set(node, order.get(node) as number);
		onStack.add(node);
		stack.push(node);
	};

	const leave = (node: string): void => {
		if (lowest.get(node) !== order.get(node)) {
			return;
		}

		const group: string[] = [];
		let member: string;

		do {
			member = stack.pop() as string;
			onStack.delete(member);
			group.push(member);
		} while (member !== node);

		if (group.length > 1) {
			groups.push(group.sort());
		}
	};

	Array.from(adjacent.keys()).forEach((root) => {
		if (order.has(root)) {
			return;
		}

		const frames: Frame[] = [{ node: root, next: 0 }];
		enter(root);

		while (frames.length > 0) {
			const frame: Frame = frames[frames.length - 1];
			const targets: string[] = adjacent.get(frame.node) ?? [];

			if (frame.next < targets.length) {
				const target: string = targets[frame.next++];

				if (!order.has(target)) {
					enter(target);
					frames.push({ node: target, next: 0 });
				} else if (onStack.has(target)) {
					lowest.set(frame.node, Math.min(lowest.get(frame.node) as number, order.get(target) as number));
				}

				continue;
			}

			frames.pop();
			leave(frame.node);

			const parent: Frame | undefined = frames[frames.length - 1];

			if (parent) {
				lowest.set(parent.node, Math.min(lowest.get(parent.node) as number, lowest.get(frame.node) as number));
			}
		}
	});

	return groups.sort((a, b) => a[0].localeCompare(b[0]));
}
