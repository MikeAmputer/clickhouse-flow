import type { SandboxCell, SandboxColumn } from '@/app/sandbox/session';
import { composeRowDetails, type ItemsDetail, type RowDetail } from '@/app/sandbox/rowDetails';

type TestCell = [name: string, type: string, value: SandboxCell | undefined];

const compose = (...cells: TestCell[]): RowDetail[] =>
	composeRowDetails(
		cells.map(([name, type, value], position) => ({
			position,
			column: { name, type, kind: '', editable: true } satisfies SandboxColumn,
			value,
		})),
	);

test('a value that fits is not repeated', () => {
	expect(compose(['id', 'UInt64', '1'], ['text', 'String', 'short'], ['none', 'Nullable(String)', null])).toEqual([]);
});

test('a long text is not repeated', () => {
	expect(compose(['text', 'String', 'word '.repeat(500)])).toEqual([]);
});

test('an array is shown item by item, even if it fits', () => {
	const [detail] = compose(['tags', 'Array(String)', "['a','b']"]) as ItemsDetail[];

	expect(detail).toMatchObject({ kind: 'items', name: 'tags', isList: true, items: [['a'], ['b']] });
	expect(detail.toCells([['a'], ["it's"]])).toEqual({ tags: "['a','it\\'s']" });
});

test('a blank cell has no items, and a blank tuple has its fields', () => {
	const [tags, pair] = compose(['tags', 'Array(String)', undefined], ['pair', 'Tuple(a UInt8, b String)', undefined]);

	expect(tags).toMatchObject({ kind: 'items', items: [] });
	expect(pair).toMatchObject({ kind: 'items', isList: false, items: [['0', '']] });
});

test('a value that cannot be read is shown as text', () => {
	expect(compose(['tags', 'Array(String)', "['a'"], ['n.a', 'Array(UInt8)', '[1'])).toEqual([
		{ kind: 'text', position: 0, span: 1, name: 'tags', type: 'Array(String)', text: "['a'" },
		{ kind: 'text', position: 1, span: 1, name: 'n.a', type: 'Array(UInt8)', text: '[1' },
	]);
});

describe('the columns of a flattened Nested', () => {
	const compileNested = (status: SandboxCell | undefined): ItemsDetail[] =>
		compose(
			['total', 'UInt64', '5'],
			['orders.id', 'Array(UInt64)', '[1,2]'],
			['orders.status', "Array(Enum8('new' = 1, 'old' = 2))", status],
			['orders.items', 'Array(Nested(sku String))', "[[('x')],[]]"],
		) as ItemsDetail[];

	test('are one list', () => {
		const details: ItemsDetail[] = compileNested("['old','new']");

		expect(details).toHaveLength(1);
		expect(details[0]).toMatchObject({
			name: 'orders',
			type: 'Nested',
			fields: [
				{ name: 'id', type: 'UInt64' },
				{ name: 'status', type: "Enum8('new' = 1, 'old' = 2)" },
				{ name: 'items', type: 'Nested(sku String)' },
			],
			items: [
				['1', 'old', [['x']]],
				['2', 'new', []],
			],
		});
	});

	test('are written together, so that they keep the same length', () => {
		const [{ toCells, items }] = compileNested(undefined);

		expect(items.map((item) => item[1])).toEqual(['new', 'new']);
		expect(toCells(items.slice(1))).toEqual({
			'orders.id': '[2]',
			'orders.status': "['new']",
			'orders.items': '[[]]',
		});
	});

	test('have the fields of a tuple as columns of their own', () => {
		const [detail] = compose(
			['orders.id', 'Array(UInt64)', '[1]'],
			['orders.size', 'Array(Tuple(width UInt8, height UInt8))', '[(3,4)]'],
		) as ItemsDetail[];

		expect(detail.fields.map((field) => field.name)).toEqual(['id', 'size.width', 'size.height']);
		expect(detail.items).toEqual([['1', '3', '4']]);
		expect(detail.toCells([['1', '5', '6']])).toEqual({ 'orders.id': '[1]', 'orders.size': '[(5,6)]' });
	});

	test('that are not next to each other are separate lists', () => {
		expect(
			compose(['n.a', 'Array(UInt8)', '[1]'], ['x', 'UInt8', '1'], ['n.b', 'Array(UInt8)', '[2,3]']).map((detail) =>
				(detail as ItemsDetail).fields.map((field) => field.name),
			),
		).toEqual([['a'], ['b']]);
	});

	test('do not include a column with the same name', () => {
		expect(
			compose(['n', 'Array(UInt8)', '[1]'], ['n.a', 'Array(UInt8)', '[2,3]']).map((detail) => [
				detail.name,
				(detail as ItemsDetail).items.length,
			]),
		).toEqual([
			['n', 1],
			['n', 2],
		]);
	});
});
