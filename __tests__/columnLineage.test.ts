import { parseSelectQuery } from '@/app/schema/parser';
import {
	resolveQueryColumns,
	type Catalog,
	type CatalogColumn,
	type NameDatabases,
	type QueryLineage,
} from '@/app/schema/columnLineage';

const schema: Record<string, string> = {
	'shop.orders': 'id customer_id amount status created_at (materialized) day',
	'shop.customers': 'id name city',
	'shop.cities': 'id city',
	'shop.events': 'id payload items.sku items.price tags prices',
	'shop.countries': 'id title region',
	'shop.blocked': 'id',
	'default.rates': 'currency rate',
};

const catalog: Catalog = (table) => {
	const text: string | undefined = schema[table];
	const names: string[] | undefined = text?.split(' ');

	return (
		names?.flatMap((name, index): CatalogColumn[] =>
			name === '(materialized)' ? [] : [{ name, isInAsterisk: names[index - 1] !== '(materialized)' }],
		) ?? null
	);
};

const databases: NameDatabases = { table: 'shop', dictionary: 'shop', joinTable: ['default', 'shop'] };

function resolve(sql: string): QueryLineage {
	return resolveQueryColumns(sql, parseSelectQuery(sql)!.value, catalog, databases);
}

const shorten = (table: string): string => table.replace(/^shop\./, '');

function describeColumns(sql: string): string[] {
	const { columns, gaps }: QueryLineage = resolve(sql);

	expect(gaps).toEqual([]);

	return columns.map(({ name, sources }) =>
		[
			`${name}:`,
			...sources.map(({ table, column, transform }) => `${transform} ${shorten(table)}.${column}`).sort(),
		].join(' '),
	);
}

function describeInfluences(sql: string): string[] {
	const { influences, gaps }: QueryLineage = resolve(sql);

	expect(gaps).toEqual([]);

	return influences.map(({ table, column, kind }) => `${kind} ${shorten(table)}.${column}`).sort();
}

function describeGaps(sql: string): string[] {
	return resolve(sql).gaps.map(({ kind, name }) => `${kind} ${name}`);
}

describe('sources of an expression', () => {
	it.each([
		['id', 'id: copy orders.id'],
		['id AS key', 'key: copy orders.id'],
		['1 AS one', 'one:'],
		["concat(status, '!') AS s", 's: derive orders.status'],
		['amount::String AS s', 's: derive orders.amount'],
		['sum(amount) AS s', 's: aggregate orders.amount'],
		['round(sum(amount), 2) AS s', 's: aggregate orders.amount'],
		['quantilesTDigestIfMerge(0.5)(amount) AS s', 's: aggregate orders.amount'],
		["sumIf(amount, status = 'paid') AS s", 's: aggregate orders.amount aggregate orders.status'],
		['sum(amount) FILTER (WHERE id > 1) AS s', 's: aggregate orders.amount aggregate orders.id'],
		['amount + sum(amount) OVER () AS s', 's: aggregate orders.amount'],
		['row_number() OVER (PARTITION BY id ORDER BY amount) AS r', 'r: aggregate orders.amount aggregate orders.id'],
		['count() AS c', 'c:'],
		['count(*) AS c', 'c:'],
		['count(*) OVER (PARTITION BY id) AS c', 'c: aggregate orders.id'],
		['EXISTS (SELECT * FROM blocked) AS e', 'e:'],
		['(id, amount) AS pair', 'pair: derive orders.amount derive orders.id'],
		['(SELECT max(id) FROM customers) AS m', 'm: aggregate customers.id'],
		['id IN (SELECT id FROM blocked) AS b', 'b: derive blocked.id derive orders.id'],
		['id IN blocked AS b', 'b: derive blocked.id derive orders.id'],
		["dictGet('shop.countries', 'title', id) AS t", 't: derive countries.title derive orders.id'],
		[
			"dictGet('countries', ('title', 'region'), id) AS t",
			't: derive countries.region derive countries.title derive orders.id',
		],
		["joinGet('rates', 'rate', status) AS r", 'r: derive default.rates.rate derive orders.status'],
	])('%s', (item, expected) => {
		expect(describeColumns(`SELECT ${item} FROM orders`)).toEqual([expected]);
	});

	test('a named window, and a window that extends it', () => {
		expect(
			describeColumns(
				'SELECT rank() OVER w AS a, rank() OVER (w ORDER BY amount) AS b FROM orders WINDOW w AS (PARTITION BY status)',
			),
		).toEqual(['a: aggregate orders.status', 'b: aggregate orders.amount aggregate orders.status']);
	});

	test('arguments of a lambda are not columns', () => {
		expect(describeColumns('SELECT arrayMap(id -> id + amount, [status]) AS a, id FROM orders')).toEqual([
			'a: derive orders.amount derive orders.status',
			'id: copy orders.id',
		]);
	});

	test('a lambda with a name', () => {
		expect(describeColumns('WITH x -> sum(x + id) AS f SELECT f(amount) AS s FROM orders')).toEqual([
			's: aggregate orders.amount aggregate orders.id',
		]);
	});

	test('parts of a column', () => {
		expect(describeColumns('SELECT payload.user.name AS n, items.sku AS s, items AS i FROM events')).toEqual([
			'n: derive events.payload',
			's: copy events.items.sku',
			'i: derive events.items.price derive events.items.sku',
		]);
	});
});

describe('aliases', () => {
	it.each([
		['SELECT id AS a, a + 1 AS b FROM orders', ['a: copy orders.id', 'b: derive orders.id']],
		['SELECT b + 1 AS a, id AS b FROM orders', ['a: derive orders.id', 'b: copy orders.id']],
		['SELECT sum(amount) AS amount FROM orders', ['amount: aggregate orders.amount']],
		['SELECT status AS id, id AS other FROM orders', ['id: copy orders.status', 'other: copy orders.status']],
		['SELECT upper(status AS s) AS u, s FROM orders', ['u: derive orders.status', 's: copy orders.status']],
		['WITH amount * 2 AS double SELECT double AS d FROM orders', ['d: derive orders.amount']],
		['SELECT o.id AS o, o.amount AS a FROM orders AS o', ['o: copy orders.id', 'a: copy orders.amount']],
	])('%s', (sql, expected) => {
		expect(describeColumns(sql)).toEqual(expected);
	});
});

describe('names of the output columns', () => {
	it.each([
		['SELECT o.id FROM orders AS o', ['id']],
		['SELECT shop.orders.id FROM shop.orders', ['id']],
		['SELECT o.id, c.id, c.name FROM orders AS o JOIN customers AS c ON o.customer_id = c.id', ['id', 'c.id', 'name']],
		[
			'SELECT o.id, c.id FROM orders AS o JOIN customers AS c ON o.customer_id = c.id JOIN cities AS t ON c.city = t.city',
			['o.id', 'c.id'],
		],
		['SELECT * FROM blocked AS b JOIN customers AS c ON b.id = c.id', ['id', 'c.id', 'name', 'city']],
		['SELECT * FROM blocked JOIN customers USING (id)', ['id', 'name', 'city']],
		['SELECT o.id, upper(status) AS id FROM orders AS o', ['o.id', 'id']],
		[
			'SELECT * FROM cities JOIN blocked ON cities.id = blocked.id JOIN blocked AS b ON b.id = cities.id',
			['cities.id', 'city', 'shop.blocked.id', 'b.id'],
		],
		['SELECT b.id, c.id FROM blocked AS b LEFT JOIN customers AS c USING (id)', ['id', 'c.id']],
		['SELECT b.id, c.id FROM blocked AS b RIGHT JOIN customers AS c USING (id)', ['b.id', 'c.id']],
		['SELECT b.id, c.id FROM blocked AS b FULL JOIN customers AS c USING (id)', ['id', 'c.id']],
	])('%s', (sql, names) => {
		expect(resolve(sql).columns.map(({ name }) => name)).toEqual(names);
	});

	test('a name that ClickHouse makes from an expression is not exact', () => {
		expect(
			resolve('SELECT amount + 1, amount + 1 AS a, id FROM orders').columns.map(({ isNameExact }) => isNameExact),
		).toEqual([false, true, true]);
	});

	test('a query around uses these names', () => {
		expect(
			describeColumns(
				'SELECT `c.id` AS a, id AS b, `sum(o.amount)` AS s FROM (SELECT o.id, c.id, sum(o.amount) FROM orders AS o JOIN customers AS c ON o.customer_id = c.id GROUP BY ALL)',
			),
		).toEqual(['a: copy customers.id', 'b: copy orders.id', 's: aggregate orders.amount']);
	});
});

describe('asterisks', () => {
	it.each([
		['SELECT * FROM customers', ['id: copy customers.id', 'name: copy customers.name', 'city: copy customers.city']],
		['SELECT c.* EXCEPT (id, name) FROM customers AS c', ['city: copy customers.city']],
		["SELECT * EXCEPT ('^(id|name)$') FROM customers", ['city: copy customers.city']],
		["SELECT COLUMNS('^c') FROM customers", ['city: copy customers.city']],
		['SELECT COLUMNS(city) FROM customers', ['city: copy customers.city']],
		[
			'SELECT * EXCEPT name REPLACE (lower(name) AS city) FROM customers',
			['id: copy customers.id', 'city: derive customers.name'],
		],
		['SELECT * APPLY max FROM blocked', ['max(id): aggregate blocked.id']],
		['SELECT * APPLY (x -> toString(x)) FROM blocked', ['id: derive blocked.id']],
		[
			'SELECT * EXCEPT (id) FROM blocked JOIN customers ON blocked.id = customers.id',
			['name: copy customers.name', 'city: copy customers.city'],
		],
	])('%s', (sql, expected) => {
		expect(describeColumns(sql)).toEqual(expected);
	});

	test('computed columns are not included', () => {
		expect(resolve('SELECT * FROM orders').columns.map(({ name }) => name)).not.toContain('day');
		expect(describeColumns('SELECT day FROM orders')).toEqual(['day: copy orders.day']);
	});
});

describe('joins', () => {
	it.each([
		['LEFT', 'id: copy blocked.id'],
		['RIGHT', 'id: copy customers.id'],
		['FULL', 'id: derive blocked.id derive customers.id'],
	])('the shared column of %s JOIN USING', (kind, expected) => {
		const from = `FROM blocked ${kind} JOIN customers USING (id)`;

		expect(describeColumns(`SELECT id ${from}`)).toEqual([expected]);
		expect(describeColumns(`SELECT * ${from}`)[0]).toBe(expected);
	});

	test('a column with the name of a table alias', () => {
		expect(describeColumns('SELECT city.name AS n FROM cities AS t JOIN customers AS city ON t.id = city.id')).toEqual([
			'n: copy customers.name',
		]);
	});

	test('ARRAY JOIN replaces a column by its items', () => {
		expect(describeColumns('SELECT id, tag, prices FROM events ARRAY JOIN tags AS tag, prices')).toEqual([
			'id: copy events.id',
			'tag: copy events.tags',
			'prices: copy events.prices',
		]);
	});
});

describe('nested queries', () => {
	it.each([
		['SELECT a FROM (SELECT id AS a FROM orders)', ['a: copy orders.id']],
		['SELECT upper(a) AS b FROM (SELECT max(status) AS a FROM orders)', ['b: aggregate orders.status']],
		['WITH o AS (SELECT id AS a FROM orders) SELECT a FROM o', ['a: copy orders.id']],
		['WITH o (a) AS (SELECT id FROM orders) SELECT a FROM o', ['a: copy orders.id']],
		['WITH orders AS (SELECT * FROM orders) SELECT id FROM orders', ['id: copy orders.id']],
		['WITH a AS (SELECT id FROM orders), b AS (SELECT id FROM a) SELECT id FROM b', ['id: copy orders.id']],
		['SELECT id FROM orders UNION ALL SELECT name FROM customers', ['id: copy customers.name copy orders.id']],
		['SELECT id FROM orders EXCEPT SELECT id FROM blocked', ['id: copy orders.id']],
		[
			'WITH c AS (SELECT id FROM customers) SELECT id FROM orders UNION ALL SELECT id FROM c',
			['id: copy customers.id copy orders.id'],
		],
		[
			'WITH RECURSIVE t AS (SELECT id, status AS a FROM orders UNION ALL SELECT id + 1, concat(a, id) FROM t WHERE id < 9) SELECT * FROM t',
			['id: derive orders.id', 'a: derive orders.id derive orders.status'],
		],
	])('%s', (sql, expected) => {
		expect(describeColumns(sql)).toEqual(expected);
	});

	test('a subquery can use the columns of the query around it', () => {
		expect(
			describeColumns('SELECT (SELECT any(name) FROM customers WHERE id = o.customer_id) AS n FROM orders AS o'),
		).toEqual(['n: aggregate customers.name']);
	});
});

describe('influences', () => {
	it.each([
		["SELECT id FROM orders WHERE status = 'new'", ['filter orders.status']],
		['SELECT id FROM orders PREWHERE amount > 1', ['filter orders.amount']],
		['SELECT id FROM orders GROUP BY id HAVING sum(amount) > 1', ['filter orders.amount', 'group orders.id']],
		['SELECT id FROM orders ORDER BY created_at LIMIT 1 BY status', ['filter orders.status', 'sort orders.created_at']],
		['SELECT id, amount FROM orders ORDER BY 2', ['sort orders.amount']],
		['SELECT id, amount FROM orders ORDER BY ALL', ['sort orders.amount', 'sort orders.id']],
		['SELECT status, sum(amount) AS s FROM orders GROUP BY ALL', ['group orders.status']],
		['SELECT concat(status, toString(count(amount))) AS s FROM orders GROUP BY ALL', ['group orders.status']],
		['SELECT id FROM orders ORDER BY id WITH FILL INTERPOLATE (amount)', ['sort orders.id']],
		['SELECT upper(status) AS s FROM orders WHERE s = 1', ['filter orders.status']],
		['SELECT name FROM blocked AS b JOIN customers AS c ON b.id = c.id', ['join blocked.id', 'join customers.id']],
		['SELECT name FROM blocked JOIN customers USING id', ['join blocked.id', 'join customers.id']],
		[
			'SELECT status FROM orders AS o WHERE EXISTS (SELECT * FROM customers WHERE id = o.customer_id)',
			['filter customers.id', 'filter orders.customer_id'],
		],
		['SELECT id FROM events ARRAY JOIN tags', ['join events.tags']],
		['SELECT id FROM orders EXCEPT SELECT id FROM blocked', ['filter blocked.id']],
		['SELECT id FROM (SELECT id FROM orders WHERE amount > 1)', ['filter orders.amount']],
	])('%s', (sql, expected) => {
		expect(describeInfluences(sql)).toEqual(expected);
	});
});

describe('gaps', () => {
	it.each([
		['SELECT id FROM lost', ['missing-table shop.lost']],
		['SELECT unknown FROM orders', ['unresolved-name unknown']],
		["SELECT * FROM s3('https://example.com/a.csv')", ['unknown-columns s3()']],
		['SELECT untuple((id, amount)) FROM orders', ['unsupported untuple((id, amount))']],
		["SELECT dictGet('lost', 'title', id) AS t FROM orders", ['missing-table shop.lost']],
		["SELECT dictGet('countries', status, id) AS t FROM orders", ["unsupported dictGet('countries', status, id)"]],
	])('%s', (sql, expected) => {
		expect(describeGaps(sql)).toEqual(expected);
	});

	test('the only table without known columns owns an unknown name', () => {
		const { columns, gaps }: QueryLineage = resolve("SELECT a, _file FROM url('https://example.com')");

		expect(gaps).toEqual([]);
		expect(columns.map(({ sources }) => sources)).toEqual([
			[{ table: 'url()', column: 'a', transform: 'copy' }],
			[{ table: 'url()', column: '_file', transform: 'copy' }],
		]);
	});

	test('what is known is returned too', () => {
		expect(resolve('SELECT id + unknown AS a FROM orders').columns[0].sources).toEqual([
			{ table: 'shop.orders', column: 'id', transform: 'derive' },
		]);
	});
});
