import { findMatches, sortByLineage, type NodePosition } from '@/app/utils/search';
import type { ChColumnProps } from '@/app/components/ChColumn';
import type { ChTableProps } from '@/app/components/ChTable';

function makeTable(fullName: string, presentationName: string, columnNames: string[]): ChTableProps {
	return {
		fullName,
		presentationName,
		engine: 'MergeTree',
		engineArguments: [],
		engineRowArguments: [],
		hasOwnData: true,
		hasStats: true,
		columns: columnNames.map((name, index) => ({
			position: index + 1,
			name,
			type: 'String',
			defaultKind: '',
			defaultExpression: '',
		})),
		partitionKey: '',
		sortingKey: '',
		primaryKey: '',
		samplingKey: '',
		refreshable: null,
		asSelect: null,
		createCommand: '',
		materializedViewsConfig: { renderMode: 'ROWS' },
	};
}

const tables: ChTableProps[] = [
	makeTable('shop.orders', 'orders', ['id', 'customer_id', 'Total']),
	makeTable('shop.customers', 'customers', ['id', 'email']),
	makeTable('analytics.daily_orders_mv', 'analytics.daily_orders_mv', ['day', 'orders_count']),
];

describe('findMatches', () => {
	test('returns null for an empty or blank query', () => {
		expect(findMatches(tables, '')).toBeNull();
		expect(findMatches(tables, '   ')).toBeNull();
	});

	test('matches table names case-insensitively', () => {
		const result = findMatches(tables, 'CUSTOMERS');

		expect(result?.tables).toEqual(new Set(['shop.customers']));
		expect(result?.columns.get('shop.customers')).toBeUndefined();
	});

	test('matches columns without matching the table name', () => {
		const result = findMatches(tables, 'email');

		expect(result?.tables).toEqual(new Set(['shop.customers']));
		expect(result?.columns.get('shop.customers')).toEqual(new Set([2]));
	});

	test('collects every matching column position within a table', () => {
		const result = findMatches(tables, 'id');

		expect(result?.columns.get('shop.orders')).toEqual(new Set([1, 2]));
		expect(result?.columns.get('shop.customers')).toEqual(new Set([1]));
	});

	test('matches both table names and column names of the same query', () => {
		const result = findMatches(tables, 'orders');

		expect(result?.tables).toEqual(new Set(['shop.orders', 'analytics.daily_orders_mv']));
		expect(result?.columns.get('analytics.daily_orders_mv')).toEqual(new Set([2]));
		expect(result?.columns.get('shop.orders')).toBeUndefined();
	});

	test('matches the schema-qualified name', () => {
		const result = findMatches(tables, 'shop.');

		expect(result?.tables).toEqual(new Set(['shop.orders', 'shop.customers']));
	});

	test('matches column names case-insensitively', () => {
		const result = findMatches(tables, 'total');

		expect(result?.columns.get('shop.orders')).toEqual(new Set([3]));
	});

	test('matches the values of an Enum column and not the rest of its type', () => {
		const [orders] = tables;
		const status: ChColumnProps = {
			...orders.columns[0],
			position: 4,
			name: 'state',
			type: "Enum8('new' = 1, 'paid' = 2)",
			enumValues: ["'new'", "'paid'"],
		};
		const table: ChTableProps = { ...orders, columns: [...orders.columns, status] };

		expect(findMatches([table], 'PAID')?.columns.get('shop.orders')).toEqual(new Set([4]));
		expect(findMatches([table], 'enum8')?.columns.size).toBe(0);
	});

	test('matches the fields of a Nested column', () => {
		const [orders] = tables;
		const items: ChColumnProps = {
			...orders.columns[0],
			position: 4,
			name: 'items',
			fields: [{ ...orders.columns[0], name: 'sku' }],
		};
		const result = findMatches([{ ...orders, columns: [...orders.columns, items] }], 'SKU');

		expect(result?.columns.get('shop.orders')).toEqual(new Set([4]));
	});

	test('returns empty matches when nothing is found', () => {
		const result = findMatches(tables, 'zzz');

		expect(result?.tables.size).toBe(0);
		expect(result?.columns.size).toBe(0);
	});
});

describe('sortByLineage', () => {
	const positions: Map<string, NodePosition> = new Map([
		['source', { x: 0, y: 1000 }],
		['view', { x: 400, y: 970 }],
		['target', { x: 800, y: 1020 }],
		['branch', { x: 400, y: 1150 }],
		['standalone', { x: 0, y: 1080 }],
		['upper', { x: 800, y: 0 }],
	]);

	const transitions: [source: string, target: string][] = [
		['source', 'view'],
		['view', 'target'],
		['source', 'branch'],
	];

	test('visits a lineage left to right despite vertical offsets', () => {
		expect(sortByLineage(['target', 'view', 'source'], positions, transitions)).toEqual(['source', 'view', 'target']);
	});

	test('finishes a lineage before moving to a table lying between its branches', () => {
		expect(sortByLineage(['standalone', 'target', 'branch', 'source'], positions, transitions)).toEqual([
			'source',
			'target',
			'branch',
			'standalone',
		]);
	});

	test('orders lineages from top to bottom regardless of horizontal position', () => {
		expect(sortByLineage(['source', 'upper'], positions, transitions)).toEqual(['upper', 'source']);
	});

	test('keeps tables in one lineage when the tables linking them do not match', () => {
		expect(sortByLineage(['standalone', 'target', 'branch'], positions, transitions)).toEqual([
			'target',
			'branch',
			'standalone',
		]);
	});

	test('follows a chain to its end before starting from the next source below', () => {
		const merging: Map<string, NodePosition> = new Map([
			['users', { x: 0, y: 15 }],
			['events', { x: 0, y: 220 }],
			['view', { x: 400, y: 45 }],
			['output', { x: 800, y: 0 }],
		]);

		expect(
			sortByLineage(['events', 'output', 'view', 'users'], merging, [
				['users', 'view'],
				['events', 'view'],
				['view', 'output'],
			]),
		).toEqual(['users', 'view', 'output', 'events']);
	});

	test('visits every table of a cycle once', () => {
		const looped: Map<string, NodePosition> = new Map([
			['lower', { x: 0, y: 100 }],
			['higher', { x: 400, y: 0 }],
		]);

		expect(
			sortByLineage(['lower', 'higher'], looped, [
				['lower', 'higher'],
				['higher', 'lower'],
			]),
		).toEqual(['higher', 'lower']);
	});

	test('keeps lineages with the same top and left edge contiguous', () => {
		const overlapping: Map<string, NodePosition> = new Map([
			['a1', { x: 0, y: 0 }],
			['b1', { x: 0, y: 0 }],
			['a2', { x: 400, y: 0 }],
			['b2', { x: 400, y: 0 }],
		]);

		expect(
			sortByLineage(['b2', 'a2', 'b1', 'a1'], overlapping, [
				['a1', 'a2'],
				['b1', 'b2'],
			]),
		).toEqual(['a1', 'a2', 'b1', 'b2']);
	});
});
