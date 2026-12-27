import { faker } from '@faker-js/faker';
import type { SandboxColumn, SandboxInputRow } from '../app/sandbox/session';
import { composeFakeRows, loadFaker } from '../app/sandbox/fakeRows';

const makeColumn = (name: string, type: string, overrides: Partial<SandboxColumn> = {}): SandboxColumn => ({
	name,
	type,
	kind: '',
	editable: true,
	...overrides,
});

const compose = (columns: SandboxColumn[], count = 50, firstId = 1): SandboxInputRow[] =>
	composeFakeRows(faker, columns, count, firstId);

const valuesOf = (name: string, type: string): (string | null | undefined)[] =>
	compose([makeColumn(name, type)]).map((row) => row[name]);

beforeEach(() => {
	faker.seed(7);
});

describe('ids', () => {
	test('the first id column counts up, so rows do not repeat it', () => {
		const rows = compose([makeColumn('order_id', 'UInt64'), makeColumn('customer_id', 'UInt64')], 3, 11);

		expect(rows.map((row) => row.order_id)).toEqual(['11', '12', '13']);
	});

	test('other id columns stay small, so joins find matches', () => {
		const rows = compose([makeColumn('id', 'UInt64'), makeColumn('customer_id', 'UInt32')], 200);
		const references: number[] = rows.map((row) => Number(row.customer_id));

		expect(Math.min(...references)).toBeGreaterThanOrEqual(1);
		expect(Math.max(...references)).toBeLessThanOrEqual(20);
	});

	test.each([
		['UUID', '00000000-0000-4000-8000-000000000005'],
		['String', '5'],
		['FixedString(4)', '0005'],
		['Nullable(Int32)', '5'],
	])('the same id is written the same way in a column of type %s', (type, expected) => {
		expect(compose([makeColumn('user_id', type)], 1, 5)).toEqual([{ user_id: expected }]);
	});
});

describe('types', () => {
	test.each([
		['Int8', -128, 127],
		['UInt8', 0, 255],
		['UInt16', 0, 65535],
	])('%s stays in its range', (type, min, max) => {
		valuesOf('size', type).forEach((value) => {
			expect(Number(value)).toBeGreaterThanOrEqual(min);
			expect(Number(value)).toBeLessThanOrEqual(max);
		});
	});

	test.each([
		['Decimal(10, 2)', /^\d{1,3}\.\d{2}$/],
		['Decimal(4, 4)', /^0\.\d{2}$/],
		['Decimal(2, 0)', /^\d{1,2}$/],
		['Date', /^\d{4}-\d{2}-\d{2}$/],
		["DateTime('Europe/Paris')", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/],
		['DateTime64(3)', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/],
		['Bool', /^(?:true|false)$/],
		['FixedString(3)', /^\w{3}$/],
		["Enum8('it\\'s' = 1, 'a, b' = 2)", /^(?:it's|a, b)$/],
		['Array(UInt8)', /^\[\d+(?:,\s*\d+)*\]$/],
		['Array(LowCardinality(String))', /^\['.*'\]$/],
		['Map(String, UInt8)', /^\{'.*\}$/],
		['Tuple(name String, size UInt8)', /^\('.*',\s*\d+\)$/],
		['JSON', /^\{"key":".+"\}$/],
		['Decimal(76, 38)', /^\d{1,3}\.\d{2}$/],
		['UInt256', /^\d+$/],
		['Time', /^\d{2}:\d{2}:\d{2}$/],
		['Time64(3)', /^\d{2}:\d{2}:\d{2}\.\d{3}$/],
		['IntervalDay', /^\d+$/],
		['Point', /^\(-?[\d.]+,-?[\d.]+\)$/],
		['Polygon', /^\[\[(?:\(-?\d+,-?\d+\),?){4}\]\]$/],
		['QBit(Float32, 3)', /^\[-?[\d.]+,-?[\d.]+,-?[\d.]+\]$/],
		['SimpleAggregateFunction(groupArrayArray, Array(String))', /^\['.*'\]$/],
		["SimpleAggregateFunction(anyLast, Enum8('a' = 1, 'b' = 2))", /^[ab]$/],
	])('%s', (type, expected) => {
		valuesOf('thing', type).forEach((value) => {
			expect(value).toMatch(expected);
		});
	});

	test('a Nullable column is sometimes NULL', () => {
		const values = valuesOf('note', 'Nullable(String)');

		expect(values).toContain(null);
		expect(values.filter((value) => value !== null).length).toBeGreaterThan(25);
	});

	test('the arrays of a Nested column have the same length in a row', () => {
		compose([makeColumn('items.size', 'Array(UInt8)'), makeColumn('items.price', 'Array(UInt8)')]).forEach((row) => {
			expect(row['items.size']?.split(',')).toHaveLength(row['items.price']?.split(',').length ?? 0);
		});
	});

	test('a Variant takes values of its different types', () => {
		const values = valuesOf('thing', 'Variant(Array(UInt8), UInt64)').filter((value) => value !== null);

		expect(values.some((value) => /^\d+$/.test(value as string))).toBe(true);
		expect(values.some((value) => /^\[\d.*\]$/.test(value as string))).toBe(true);
	});

	test('a column of an unknown type keeps its default', () => {
		expect(compose([makeColumn('thing', 'Tuple(String, Object)')], 1)).toEqual([{}]);
	});

	test.each([
		"Array(Tuple(timestamp DateTime64(3), counter_reset_hint Enum8('unknown' = 0), schema Int8))",
		"SimpleAggregateFunction(timeSeriesGroupArray, Array(Tuple(timestamp DateTime64(3), counter_reset_hint Enum8('unknown' = 0))))",
	])('native histograms stay empty: %s', (type) => {
		expect(new Set(valuesOf('histograms', type))).toEqual(new Set(['[]']));
	});
});

describe('names', () => {
	test.each([
		['email', 'String', /^[^@]+@example\.(?:com|net|org)$/],
		['countryCode', 'String', /^[A-Z]{2}$/],
		['ip_address', 'String', /^\S/],
		['is_deleted', 'UInt8', /^[01]$/],
		['hasDiscount', 'UInt8', /^[01]$/],
		['sign', 'Int8', /^1$/],
		['event_year', 'UInt16', /^20\d{2}$/],
		['unix_time', 'UInt32', /^\d{10}$/],
		['birth_date', 'Date', /^(?:19[7-9]|200)\d-/],
	])('%s %s', (name, type, expected) => {
		valuesOf(name, type).forEach((value) => {
			expect(value).toMatch(expected);
		});
	});
});

describe('columns', () => {
	test('columns that ClickHouse fills are left to it', () => {
		const columns: SandboxColumn[] = [
			makeColumn('id', 'UInt8'),
			makeColumn('created_at', 'DateTime', { kind: 'DEFAULT' }),
			makeColumn('day', 'Date', { kind: 'MATERIALIZED', editable: false }),
			makeColumn('states', 'AggregateFunction(uniq, UInt64)', { editable: false }),
			makeColumn('raw', 'String', { kind: 'EPHEMERAL' }),
		];

		expect(Object.keys(compose(columns, 1)[0])).toEqual(['id', 'raw']);
	});

	test('faker is loaded on demand', async () => {
		const loaded = await loadFaker();

		expect(composeFakeRows(loaded, [makeColumn('id', 'UInt8')], 2, 1)).toEqual([{ id: '1' }, { id: '2' }]);
	});
});
