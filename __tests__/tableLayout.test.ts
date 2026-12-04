import {
	assignHandles,
	layoutTables,
	type NodeBox,
	type NodeSize,
	type TransitionHandles,
} from '../app/utils/tableLayout';
import type { Transition } from '../app/utils/search';

const sizesOf = (ids: string[]): Map<string, NodeSize> =>
	new Map(ids.map((id): [string, NodeSize] => [id, { width: 250, height: 100 }]));

const layout = (transitions: Transition[], joins: Transition[], singletons: string[] = []): Map<string, NodeBox> =>
	layoutTables(sizesOf([...singletons, ...transitions.flat()]), transitions, joins);

const boxOf = (boxes: Map<string, NodeBox>, id: string): NodeBox => boxes.get(id) as NodeBox;

const overlapping = (boxes: Map<string, NodeBox>): [string, string][] => {
	const entries = Array.from(boxes);

	return entries.flatMap(([id, box], index) =>
		entries
			.slice(index + 1)
			.filter(
				([, other]) =>
					box.x < other.x + other.width &&
					other.x < box.x + box.width &&
					box.y < other.y + other.height &&
					other.y < box.y + box.height,
			)
			.map(([other]): [string, string] => [id, other]),
	);
};

const topToBottom = (boxes: Map<string, NodeBox>, ids: string[]): string[] =>
	ids.toSorted((a, b) => boxOf(boxes, a).y - boxOf(boxes, b).y);

const drawnPoints = (
	boxes: Map<string, NodeBox>,
	handles: TransitionHandles[],
	source: string,
	target: string,
): [x: number, y: number][] => {
	const handle = handles.find((h) => h.source === source && h.target === target) as TransitionHandles;
	const from = boxOf(boxes, source);
	const to = boxOf(boxes, target);
	const outgoing = handles.filter((h) => h.source === source).length;
	const incoming = handles.filter((h) => h.target === target).length;

	const startY = from.y + (from.height * (handle.sourceIndex + 1)) / (outgoing + 1);
	const endY = to.y + (to.height * (handle.targetIndex + 1)) / (incoming + 1);
	const startX = from.x + from.width;
	const middleX = (startX + to.x) / 2;

	return Array.from({ length: 201 }, (_, step): [number, number] => {
		const t = step / 200;
		const weights = [(1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t ** 2, t ** 3];
		const along = (values: number[]): number => values.reduce((sum, value, i) => sum + value * weights[i], 0);

		return [along([startX, middleX, middleX, to.x]), along([startY, startY, endY, endY])];
	});
};

describe('layoutTables', () => {
	test.each<[string, Transition[]]>([
		[
			'source listed first',
			[
				['source', 'mv'],
				['join', 'mv'],
			],
		],
		[
			'join listed first',
			[
				['join', 'mv'],
				['source', 'mv'],
			],
		],
	])('places the source above the joined table, %s', (_, transitions) => {
		const boxes = layout(transitions, [['join', 'mv']]);

		expect(topToBottom(boxes, ['join', 'source'])).toEqual(['source', 'join']);
	});

	test('places several joined tables below the source', () => {
		const joins: Transition[] = [
			['first', 'mv'],
			['second', 'mv'],
		];
		const boxes = layout([['source', 'mv'], ...joins], joins);

		expect(topToBottom(boxes, ['first', 'second', 'source'])[0]).toBe('source');
	});

	test('moves the upstream tables along with the reordered ones', () => {
		const boxes = layout(
			[
				['source_raw', 'source_mv'],
				['source_mv', 'source'],
				['join_raw', 'join_mv'],
				['join_mv', 'join'],
				['source', 'mv'],
				['join', 'mv'],
			],
			[['join', 'mv']],
		);

		expect(topToBottom(boxes, ['join', 'source'])).toEqual(['source', 'join']);
		expect(topToBottom(boxes, ['join_mv', 'source_mv'])).toEqual(['source_mv', 'join_mv']);
		expect(topToBottom(boxes, ['join_raw', 'source_raw'])).toEqual(['source_raw', 'join_raw']);
	});

	test('places a source with its own upstream above a joined table', () => {
		const boxes = layout(
			[
				['raw', 'raw_mv'],
				['raw_mv', 'source'],
				['source', 'mv'],
				['join', 'mv'],
			],
			[['join', 'mv']],
		);

		expect(topToBottom(boxes, ['join', 'source'])).toEqual(['source', 'join']);
	});

	test('places a shared joined table under the source of the first view that joins it', () => {
		const joins: Transition[] = [
			['shared', 'first_mv'],
			['shared', 'second_mv'],
		];
		const boxes = layout([['first_source', 'first_mv'], ['second_source', 'second_mv'], ...joins], joins);

		const sources = topToBottom(boxes, ['first_source', 'second_source', 'shared']);
		const views = topToBottom(boxes, ['first_mv', 'second_mv']);

		expect(sources).toEqual([views[0].replace('mv', 'source'), 'shared', views[1].replace('mv', 'source')]);
	});

	test('keeps a joined table below the source when the source is further to the left', () => {
		const boxes = layout(
			[
				['source', 'mv'],
				['join', 'mv'],
				['source', 'other'],
				['join_raw', 'join_mv'],
				['join_mv', 'join'],
			],
			[['join', 'mv']],
		);

		expect(topToBottom(boxes, ['join', 'source'])).toEqual(['source', 'join']);
		expect(overlapping(boxes)).toEqual([]);
	});

	test('places every table one column after its furthest source', () => {
		const boxes = layout(
			[
				['raw', 'mv'],
				['mv', 'output'],
				['raw', 'output'],
			],
			[],
		);

		expect(boxOf(boxes, 'raw').x).toBeLessThan(boxOf(boxes, 'mv').x);
		expect(boxOf(boxes, 'mv').x).toBeLessThan(boxOf(boxes, 'output').x);
	});

	test('places a table next to its only target', () => {
		const boxes = layout(
			[
				['first', 'second'],
				['second', 'third'],
				['late', 'third'],
			],
			[],
		);

		expect(boxOf(boxes, 'late').x).toBe(boxOf(boxes, 'second').x);
	});

	test('untangles views listed in a crossing order', () => {
		const boxes = layout(
			[
				['first', 'second_mv'],
				['second', 'first_mv'],
				['first_mv', 'first_output'],
				['second_mv', 'second_output'],
			],
			[],
		);

		const sources = topToBottom(boxes, ['first', 'second']);

		expect(topToBottom(boxes, ['first_mv', 'second_mv'])).toEqual(
			sources.map((source) => (source === 'first' ? 'second_mv' : 'first_mv')),
		);
		expect(topToBottom(boxes, ['first_output', 'second_output'])).toEqual(
			sources.map((source) => (source === 'first' ? 'second_output' : 'first_output')),
		);
	});

	test('keeps the tables of a lineage together', () => {
		const boxes = layout(
			[
				['a', 'a_mv'],
				['b', 'b_mv'],
				['a2', 'a_mv'],
				['b2', 'b_mv'],
			],
			[],
		);

		const order = topToBottom(boxes, ['a', 'a2', 'b', 'b2']).map((id) => id[0]);

		expect(order).toEqual(['a', 'a', 'b', 'b']);
	});

	test('groups tables without edges below all lineages', () => {
		const singletons = ['alone', 'apart', 'aside'];
		const boxes = layout(
			[
				['source', 'mv'],
				['mv', 'output'],
				['other', 'other_mv'],
			],
			[],
			singletons,
		);

		const lineageBottom = Math.max(
			...['source', 'mv', 'output', 'other', 'other_mv'].map((id) => boxOf(boxes, id).y + 100),
		);

		singletons.forEach((id) => expect(boxOf(boxes, id).y).toBeGreaterThan(lineageBottom));
		expect(new Set(singletons.map((id) => boxOf(boxes, id).y)).size).toBe(1);
	});

	test('arranges a schema without edges as a grid', () => {
		const boxes = layoutTables(sizesOf(['a', 'b', 'c', 'd']), [], []);

		expect(Array.from(boxes.values(), (box) => [box.x, box.y])).toEqual([
			[0, 0],
			[330, 0],
			[0, 180],
			[330, 180],
		]);
	});

	test('handles tables that feed each other and themselves', () => {
		const boxes = layout(
			[
				['a', 'b'],
				['b', 'c'],
				['c', 'a'],
				['c', 'c'],
				['d', 'd'],
			],
			[['c', 'a']],
		);

		expect(boxes.size).toBe(4);
		expect(overlapping(boxes)).toEqual([]);
	});

	test('does not overlap tables of different sizes', () => {
		const joins: Transition[] = [
			['shared', 'first_mv'],
			['shared', 'second_mv'],
			['lookup', 'second_mv'],
		];
		const transitions: Transition[] = [
			['source', 'first_mv'],
			['first_mv', 'output'],
			['output', 'second_mv'],
			...joins,
		];
		const ids = ['alone', 'apart', ...new Set(transitions.flat())];
		const sizes: Map<string, NodeSize> = new Map(
			ids.map((id, index): [string, NodeSize] => [id, { width: 250 + index * 40, height: 60 + (index % 4) * 150 }]),
		);

		const boxes = layoutTables(sizes, transitions, joins);

		expect(boxes.size).toBe(ids.length);
		expect(overlapping(boxes)).toEqual([]);
	});
});

describe('long edges', () => {
	test('leaves room for a long join edge below the tables it skips', () => {
		const heights: [table: string, height: number][] = [
			['long_edge_events', 155],
			['long_edge_report', 155],
			['long_edge_report_mv', 62],
			['long_edge_stage', 125],
			['long_edge_stage_mv', 62],
		];
		const sizes: Map<string, NodeSize> = new Map(
			heights.map(([table, height]): [string, NodeSize] => [table, { width: 250, height }]),
		);
		const transitions: Transition[] = [
			['long_edge_report_mv', 'long_edge_report'],
			['long_edge_stage', 'long_edge_report_mv'],
			['long_edge_events', 'long_edge_report_mv'],
			['long_edge_stage_mv', 'long_edge_stage'],
			['long_edge_events', 'long_edge_stage_mv'],
		];

		const boxes = layoutTables(sizes, transitions, [['long_edge_events', 'long_edge_report_mv']]);
		const curve = drawnPoints(boxes, assignHandles(boxes, transitions), 'long_edge_events', 'long_edge_report_mv');

		['long_edge_stage_mv', 'long_edge_stage'].forEach((table) => {
			const box = boxOf(boxes, table);
			const alongside = curve.filter(([x]) => x >= box.x && x <= box.x + box.width);

			expect(alongside.length).toBeGreaterThan(0);
			expect(Math.min(...alongside.map(([, y]) => y))).toBeGreaterThan(box.y + box.height);
		});
	});
});

describe('assignHandles', () => {
	const boxAt = (y: number): NodeBox => ({ x: 0, y, width: 250, height: 100 });

	test('numbers incoming handles by the position of their sources', () => {
		const boxes: Map<string, NodeBox> = new Map([
			['upper', boxAt(0)],
			['lower', boxAt(200)],
			['mv', boxAt(100)],
		]);

		const handles = assignHandles(boxes, [
			['lower', 'mv'],
			['upper', 'mv'],
		]);

		expect(handles.map((h) => [h.source, h.targetIndex])).toEqual([
			['lower', 1],
			['upper', 0],
		]);
	});

	test('numbers outgoing handles by the position of their targets', () => {
		const boxes: Map<string, NodeBox> = new Map([
			['source', boxAt(100)],
			['upper', boxAt(0)],
			['lower', boxAt(200)],
		]);

		const handles = assignHandles(boxes, [
			['source', 'lower'],
			['source', 'upper'],
		]);

		expect(handles.map((h) => [h.target, h.sourceIndex])).toEqual([
			['lower', 1],
			['upper', 0],
		]);
	});
});
