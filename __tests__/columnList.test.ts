import { findColumnSpans } from '@/app/schema/columnList';

const pathAt = (sql: string, text: string): string | undefined => {
	const position: number = sql.indexOf(text);

	return findColumnSpans(sql)
		.filter(({ start, end }) => start <= position && position < end)
		.at(-1)?.path;
};

describe('findColumnSpans', () => {
	const sql: string = [
		'CREATE TABLE db.orders (',
		"  `state` Enum8('new, (x)' = 1, 'paid' = 2) DEFAULT 'paid',",
		'  `lines` Nested(sku String, `odd, name` UInt8, discounts Nested(',
		"    kind Enum8('percent' = 3)",
		'  ), note String),',
		'  `flat.items` Array(Nested(code String)),',
		'  `total` Decimal(10, 2) DEFAULT round(qty * price, 2),',
		'  INDEX idx_total total TYPE minmax GRANULARITY 1',
		') ENGINE = MergeTree ORDER BY tuple(id) COMMENT (`x`)',
	].join('\n');

	test.each([
		["'paid' = 2", 'state'],
		["DEFAULT 'paid'", 'state'],
		['sku', 'lines.sku'],
		['`odd, name`', 'lines.odd, name'],
		["'percent'", 'lines.discounts.kind'],
		['note', 'lines.note'],
		['code', 'flat.items.code'],
		['price', 'total'],
	])('%s belongs to %s', (text, path) => {
		expect(pathAt(sql, text)).toBe(path);
	});

	test.each(['db.orders', 'idx_total', 'tuple(id)', '`x`'])('%s belongs to no column', (text) => {
		expect(pathAt(sql, text)).toBeUndefined();
	});

	test('finds the fields of a Tuple inside other types', () => {
		const table =
			'CREATE TABLE db.t (`m` Map(String, Tuple(a UInt8)), `p` Tuple(Date, Tuple(b UInt8))) ENGINE = Memory';

		expect(findColumnSpans(table).map(({ path }) => path)).toEqual(['m', 'm.a', 'p', 'p.1', 'p.2', 'p.2.b']);
	});

	test('reads the columns of a view and not its query', () => {
		const view = 'CREATE MATERIALIZED VIEW db.mv TO db.target (`sku` String) AS SELECT l.sku AS sku FROM f(`a`, b)';

		expect(findColumnSpans(view).map(({ path }) => path)).toEqual(['sku']);
	});

	test('finds nothing in a view without a column list', () => {
		expect(findColumnSpans('CREATE VIEW db.v AS SELECT (`a`, 1)')).toEqual([]);
	});
});
