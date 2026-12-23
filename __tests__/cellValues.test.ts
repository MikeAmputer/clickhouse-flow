import {
	composeBlankValue,
	describeShape,
	formatCellValue,
	fromItems,
	listEnumNames,
	parseCellValue,
	toItems,
	type CellValue,
} from '@/app/sandbox/cellValues';

const statusType = "Enum8('it\\'s cancelled' = -1, 'a, (b)' = 1)";

describe('parseCellValue', () => {
	test.each<[string, string, CellValue[]]>([
		['Array(UInt8)', '[]', []],
		['Array(UInt8)', '[1, 2]', ['1', '2']],
		['Array(Nullable(String))', "['a',NULL,'NULL','']", ['a', null, 'NULL', '']],
		['Array(String)', "['it\\'s','it''s','a\\\\b','x\\ny','[1,2]']", ["it's", "it's", 'a\\b', 'x\ny', '[1,2]']],
		['Array(Array(Int8))', '[[-1],[],[2,3]]', [['-1'], [], ['2', '3']]],
		['Tuple(UInt8, String)', "(1,'a')", ['1', 'a']],
		['Tuple(String)', "('a',)", ['a']],
		[
			'Map(String, Array(Float32))',
			"{'a:b':[1.5,nan],'c':[]}",
			[
				['a:b', ['1.5', 'nan']],
				['c', []],
			],
		],
		[
			'Nested(id UInt8, `my name` String)',
			"[(1,'a'),(2,'b')]",
			[
				['1', 'a'],
				['2', 'b'],
			],
		],
		[`Array(${statusType})`, "['it\\'s cancelled','a, (b)']", ["it's cancelled", 'a, (b)']],
	])('reads %s', (type, text, expected) => {
		expect(parseCellValue(text, type)).toEqual(expected);
	});

	test.each<[string, string]>([
		['Array(UInt8)', ''],
		['Array(UInt8)', '[1'],
		['Array(UInt8)', '[1]]'],
		['Array(UInt8)', '[1 2]'],
		['Array(UInt8)', '[,]'],
		['Array(String)', "['a"],
		['Array(UInt8)', 'NULL'],
		['Array(Nullable(Tuple(UInt8)))', '[(1),2]'],
		['Tuple(UInt8, UInt8)', '(1)'],
		['Tuple(UInt8)', '(1,2)'],
		['Map(String, UInt8)', "{'a'}"],
	])('refuses %s written as %s', (type, text) => {
		expect(parseCellValue(text, type)).toBeNull();
	});

	test('reads a long text without giving up', () => {
		const text = 'x'.repeat(200000);

		expect(parseCellValue(`['${text}']`, 'Array(String)')).toEqual([text]);
		expect(parseCellValue(`['${text}`, 'Array(String)')).toBeNull();
	});
});

describe('formatCellValue', () => {
	test.each<[string, string]>([
		['Array(Nullable(String))', "['it\\'s','a\\\\b',NULL,'']"],
		['Array(Tuple(UInt8, String))', "[(1,'a'),(2,'b')]"],
		['Map(String, Map(UInt8, Bool))', "{'a':{1:true},'b':{}}"],
		['Nested(day Date, price Decimal(10, 2))', "[('2026-12-20',1.50)]"],
		['Array(Int256)', '[-57896044618658097711785492504343953926634992332820282019728792003956564819968]'],
		['Array(Decimal(76, 20))', '[12345678901234567890123456789012345678901234567890123456.12345678901234567891]'],
		['Array(IntervalDay)', '[5,-2]'],
		['Array(Time64(3))', "['-12:34:56.789']"],
		['Polygon', '[[(0,0),(10,0),(10,10.5)],[(1,1),(2,1),(2,2)]]'],
		['SimpleAggregateFunction(groupUniqArrayArray, Array(String))', "['a','it\\'s']"],
		['Tuple(a Array(Float64), b UUID)', "([-1.5e-10,inf],'00000000-0000-0000-0000-000000000001')"],
	])('writes %s as it was read', (type, text) => {
		expect(formatCellValue(parseCellValue(text, type) as CellValue[], type)).toBe(text);
	});

	test('a number that is not one stays a single value', () => {
		const text: string = formatCellValue(['1,2', '', '3'], 'Array(UInt8)');

		expect(text).toBe("['1,2','',3]");
		expect(parseCellValue(text, 'Array(UInt8)')).toEqual(['1,2', '', '3']);
	});
});

describe('describeShape', () => {
	test('names the fields of every item', () => {
		expect(describeShape('Array(String)')).toEqual({ fields: [{ name: '', type: 'String' }], isList: true });
		expect(describeShape('Nested(id UInt8, `my name` Array(String))')).toEqual({
			fields: [
				{ name: 'id', type: 'UInt8' },
				{ name: 'my name', type: 'Array(String)' },
			],
			isList: true,
		});
		expect(describeShape('Map(String, UInt8)')?.fields.map((field) => field.name)).toEqual(['key', 'value']);
		expect(describeShape('Array(Point)')?.fields.map((field) => field.name)).toEqual(['x', 'y']);
		expect(describeShape('SimpleAggregateFunction(sumMap, Map(String, UInt64))')?.fields).toHaveLength(2);
		expect(describeShape('Tuple(UInt8, b String)')).toEqual({
			fields: [
				{ name: '1', type: 'UInt8' },
				{ name: 'b', type: 'String' },
			],
			isList: false,
		});
	});

	test.each([
		'String',
		statusType,
		'Geometry',
		'QBit(Float32, 8)',
		'Array(Variant(String, UInt8))',
		'Map(String, Array(Dynamic))',
	])('%s is edited as text', (type) => {
		expect(describeShape(type)).toBeNull();
	});
});

test.each<[string, CellValue[], CellValue[][]]>([
	['Array(String)', ['a', 'b'], [['a'], ['b']]],
	['Array(Array(UInt8))', [['1'], []], [[['1']], [[]]]],
	['Array(Tuple(UInt8, String))', [['1', 'a']], [['1', 'a']]],
	['Map(String, UInt8)', [['a', '1']], [['a', '1']]],
	['Tuple(UInt8, String)', ['1', 'a'], [['1', 'a']]],
])('the items of %s', (type, value, items) => {
	expect(toItems(value, type)).toEqual(items);
	expect(fromItems(items, type)).toEqual(value);
});

describe('a tuple inside a list or another tuple', () => {
	const type =
		'Nested(code String, items Nested(sku String, size Tuple(width UInt16, height UInt16)), label Tuple(String, Tuple(a UInt8)))';
	const itemsType = 'Nested(sku String, size Tuple(width UInt16, height UInt16))';

	test('has its fields as columns, named by their path', () => {
		expect(describeShape(type)?.fields.map((field) => field.name)).toEqual(['code', 'items', 'label.1', 'label.2.a']);
		expect(describeShape(itemsType)?.fields).toEqual([
			{ name: 'sku', type: 'String' },
			{ name: 'size.width', type: 'UInt16' },
			{ name: 'size.height', type: 'UInt16' },
		]);
	});

	test('has its values spread into those columns, and gathered back when written', () => {
		const value = parseCellValue("[('P1',[('cup',(3,4))],('x',(1)))]", type) as CellValue[];
		const items: CellValue[][] = toItems(value, type);

		expect(items).toEqual([['P1', [['cup', ['3', '4']]], 'x', '1']]);
		expect(toItems(items[0][1] as CellValue[], itemsType)).toEqual([['cup', '3', '4']]);
		expect(fromItems([['P1', [], 'y', '2']], type)).toEqual([['P1', [], ['y', ['2']]]]);
	});
});

test.each<[string, CellValue]>([
	['UInt64', '0'],
	['Decimal(10, 2)', '0'],
	['String', ''],
	['LowCardinality(Nullable(String))', null],
	['Bool', 'false'],
	["DateTime64(3, 'UTC')", '1970-01-01 00:00:00'],
	[statusType, "it's cancelled"],
	['Time64(3)', '00:00:00'],
	['IntervalDay', '0'],
	['Point', ['0', '0']],
	['Dynamic', null],
	['Array(String)', []],
	['Tuple(UInt8, b Nullable(Date), c Array(String))', ['0', null, []]],
])('a new %s', (type, expected) => {
	expect(composeBlankValue(type)).toEqual(expected);
});

test('only an Enum has names to choose from', () => {
	expect(listEnumNames(statusType)).toEqual(["it's cancelled", 'a, (b)']);
	expect(listEnumNames(`LowCardinality(Nullable(${statusType}))`)).toHaveLength(2);
	expect(listEnumNames(`SimpleAggregateFunction(anyLast, ${statusType})`)).toHaveLength(2);
	expect(listEnumNames(`Array(${statusType})`)).toBeNull();
	expect(listEnumNames('String')).toBeNull();
});
