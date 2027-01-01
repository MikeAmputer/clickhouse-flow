import { parseSelectQuery, textOf } from '@/app/schema/parser';
import {
	resolveQueryColumns,
	type Catalog,
	type CatalogColumn,
	type ComputedKind,
	type NameDatabases,
	type OutputColumn,
	type QueryLineage,
} from '@/app/schema/columnLineage';

const schema: Record<string, string> = {
	'shop.orders': 'id customer_id amount status created_at (materialized) day',
	'shop.customers': 'id name city',
	'shop.cities': 'id city',
	'shop.events': 'id payload items.sku items.price tags prices',
	'shop.countries': 'id title region',
	'shop.blocked': 'id',
	'shop.codes': 'negate tags _1',
	'shop.prices': 'id (alias) price_vat (materialized) price_m price (ephemeral) price_raw Price_old',
	'default.rates': 'currency rate',
};

const computedKinds: Record<string, ComputedKind> = {
	'(materialized)': 'MATERIALIZED',
	'(alias)': 'ALIAS',
	'(ephemeral)': 'EPHEMERAL',
};

const catalog: Catalog = (table) => {
	const text: string | undefined = schema[table];
	const names: string[] | undefined = text?.split(' ');

	return (
		names?.flatMap((name, index): CatalogColumn[] =>
			name in computedKinds ? [] : [{ name, computedKind: computedKinds[names[index - 1]] ?? null }],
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

	return columns.map(describeColumn);
}

function describeColumn({ name, sources }: OutputColumn): string {
	return [
		`${name}:`,
		...sources.map(({ table, column, transform }) => `${transform} ${shorten(table)}.${column}`).sort(),
	].join(' ');
}

function describeKnownColumns(sql: string): string[] {
	return resolve(sql).columns.map(describeColumn);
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
		[
			'count(DISTINCT * EXCEPT(status, customer_id, created_at)) AS c',
			'c: aggregate orders.amount aggregate orders.id',
		],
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
		["dictGet(shop.countries, 'title', id) AS t", 't: derive countries.title derive orders.id'],
		["dictGet(`shop.countries`, 'title', id) AS t", 't: derive countries.title derive orders.id'],
		["dictGet(countries, 'title', id) AS countries", 'countries: derive countries.title derive orders.id'],
		["joinGet(rates, 'rate', status) AS r", 'r: derive default.rates.rate derive orders.status'],
		['dictHas(shop.countries, id) AS h', 'h: derive orders.id'],
		['dictGetRoot(shop.countries, id) AS r', 'r: derive orders.id'],
		['dictIsIn(countries, id, customer_id) AS i', 'i: derive orders.customer_id derive orders.id'],
		["arrayMap(x -> dictGet(shop.countries, 'title', x), [id]) AS t", 't: derive countries.title derive orders.id'],
		["dictGet('countries' AS d, 'title', id) AS t", 't: derive countries.title derive orders.id'],
	])('%s', (item, expected) => {
		expect(describeColumns(`SELECT ${item} FROM orders`)).toEqual([expected]);
	});

	it.each([
		"SELECT dictGet(status, 'title', id) AS t FROM orders",
		"SELECT dictGet(orders.status, 'title', id) AS t FROM orders",
	])('the name of a dictionary is never a column: %s', (sql) => {
		expect(resolve(sql).columns[0].sources).toEqual([
			{ table: 'shop.orders', column: 'id', transform: 'derive', onlyChooses: true },
		]);
	});

	it.each([
		"WITH 'shop.countries' AS d SELECT dictGet(d, 'title', id) AS t FROM orders",
		"WITH 'countries' AS a, a AS b SELECT dictGet(b, 'title', id) AS t FROM orders",
		"WITH 'countries' AS cities SELECT dictGet(cities, 'title', id) AS t FROM orders",
		"WITH 'countries' AS d SELECT t FROM (SELECT dictGet(d, 'title', id) AS t FROM orders)",
		"WITH 'countries' AS d SELECT arrayMap(x -> dictGet(d, 'title', x), [id]) AS t FROM orders",
		"SELECT arrayMap(x -> ('countries' AS d, dictGet(d, 'title', x)).2, [id]) AS t FROM orders",
	])('the name of a dictionary may be an alias: %s', (sql) => {
		expect(describeColumns(sql)).toEqual(['t: derive countries.title derive orders.id']);
	});

	it.each([
		[
			'a value',
			'WITH 10 AS rate SELECT amount * rate AS x FROM orders UNION ALL SELECT id * rate FROM customers',
			'derive customers.id derive orders.amount',
		],
		[
			'an expression, with the columns of the SELECT that uses it',
			'WITH id + 1 AS next SELECT next AS x FROM orders UNION ALL SELECT next FROM customers',
			'derive customers.id derive orders.id',
		],
		[
			'before a column with the same name',
			'WITH 10 AS city SELECT amount + city AS x FROM orders UNION ALL SELECT city FROM customers',
			'derive orders.amount',
		],
		[
			'but not before a column in a subquery',
			'WITH 10 AS city SELECT amount + city AS x FROM orders UNION ALL SELECT * FROM (SELECT city FROM customers)',
			'copy customers.city derive orders.amount',
		],
		[
			'unless the other SELECT has its own',
			'WITH amount AS n SELECT n AS x FROM orders UNION ALL (WITH id AS n SELECT n FROM customers)',
			'copy customers.id copy orders.amount',
		],
		[
			'and uses its own names inside a copied alias',
			'WITH amount AS n, n + 1 AS m SELECT m AS x FROM orders UNION ALL (WITH id AS n SELECT m FROM customers)',
			'derive customers.id derive orders.amount',
		],
		[
			'from brackets',
			'(WITH id + 1 AS next SELECT next AS x FROM orders) UNION ALL SELECT next FROM customers',
			'derive customers.id derive orders.id',
		],
		[
			'into a UNION in brackets',
			'WITH id + 1 AS next SELECT next AS x FROM orders UNION ALL (SELECT next FROM customers UNION DISTINCT SELECT next FROM cities)',
			'derive cities.id derive customers.id derive orders.id',
		],
		[
			'into a subquery from WITH',
			'WITH 10 AS rate, w AS (SELECT id * rate AS x FROM cities) SELECT amount AS x FROM orders UNION ALL SELECT x FROM w',
			'copy orders.amount derive cities.id',
		],
		[
			'and a subquery from WITH in brackets',
			'(WITH w AS (SELECT id FROM cities) SELECT id AS x FROM w) UNION ALL SELECT id FROM w',
			'copy cities.id',
		],
		[
			'and uses its own table in a subquery from WITH',
			'WITH q AS (SELECT max(concat(city, n)) AS m FROM cities) SELECT (SELECT m FROM q) AS x FROM (SELECT status AS n FROM orders) UNION ALL SELECT (SELECT m FROM q) FROM (SELECT name AS n FROM customers)',
			'aggregate cities.city aggregate customers.name aggregate orders.status',
		],
		[
			'and uses its own table also in a WITH in this subquery',
			'WITH q AS (WITH p AS (SELECT max(concat(city, n)) AS m FROM cities) SELECT (SELECT m FROM p) AS m) SELECT (SELECT m FROM q) AS x FROM (SELECT status AS n FROM orders) UNION ALL SELECT (SELECT m FROM q) FROM (SELECT name AS n FROM customers)',
			'aggregate cities.city aggregate customers.name aggregate orders.status',
		],
		[
			'and the name of a dictionary',
			"WITH 'countries' AS d SELECT dictGet(d, 'title', id) AS x FROM orders UNION ALL SELECT dictGet(d, 'region', id) FROM customers",
			'derive countries.region derive countries.title derive customers.id derive orders.id',
		],
	])('WITH of the first SELECT is copied into the others: %s', (_, sql, expected) => {
		expect(describeColumns(sql)).toEqual([`x: ${expected}`]);
	});

	it.each([
		'(WITH 10 AS rate SELECT id * rate AS x FROM orders UNION ALL SELECT 1) UNION ALL SELECT id * rate FROM customers',
		'SELECT id AS x FROM orders UNION ALL (WITH 10 AS rate SELECT rate) UNION ALL SELECT id * rate FROM customers',
	])('WITH of any other SELECT is not copied: %s', (sql) => {
		expect(describeGaps(sql)).toEqual(['unresolved-name rate']);
	});

	test('dictionary() takes an alias too', () => {
		expect(describeColumns("WITH 'countries' AS d SELECT title FROM dictionary(d)")).toEqual([
			'title: copy countries.title',
		]);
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

	test('a name in quotes as a whole may be a part of a column, but has no table in it', () => {
		expect(
			describeColumns('SELECT `payload.user.name` AS n, e.`payload.user` AS u, `items.sku` AS s FROM events AS e'),
		).toEqual(['n: derive events.payload', 'u: derive events.payload', 's: copy events.items.sku']);
		expect(describeGaps('SELECT `e.id` FROM events AS e')).toEqual(['unresolved-name e.id']);
	});
});

describe('columns that only choose the value', () => {
	const listSources = (sql: string, chooses: boolean): string =>
		resolve(sql)
			.columns[0].sources.filter(({ onlyChooses = false }) => onlyChooses === chooses)
			.map(({ table, column }) => `${shorten(table)}.${column}`.replace('orders.', ''))
			.sort()
			.join(' ');

	test.each([
		['if(status, amount, id)', 'amount id', 'status'],
		['status ? amount : id', 'amount id', 'status'],
		['IF(status, amount, id)', 'amount id', 'status'],
		['multiIf(status, amount, id > 1, customer_id, 0)', 'amount customer_id', 'id status'],
		['CASE WHEN status THEN amount END', 'amount', 'status'],
		['CASE WHEN status THEN amount ELSE id END', 'amount id', 'status'],
		['CASE WHEN status THEN amount WHEN id THEN customer_id END', 'amount customer_id', 'id status'],
		['CASE status WHEN id THEN amount END', 'amount', 'id status'],
		['CASE status WHEN id THEN amount ELSE customer_id END', 'amount customer_id', 'id status'],
		['nullIf(amount, status)', 'amount', 'status'],
		["transform(status, ['a'], [amount], id)", 'amount id', 'status'],
		["transform(status, ['a'], [amount])", 'amount status', ''],
		["sumIf(amount, status = 'paid')", 'amount', 'status'],
		["countIf(status = 'paid')", '', 'status'],
		["sumIfState(amount, status = 'paid')", 'amount', 'status'],
		['sumIfMerge(amount)', 'amount', ''],
		['sumMergeIf(amount, status)', 'amount', 'status'],
		['uniqIf(amount, id, status)', 'amount id', 'status'],
		["sum(amount) FILTER (WHERE status = 'paid')", 'amount', 'status'],
		['argMax(amount, created_at)', 'amount', 'created_at'],
		['argMaxIf(amount, created_at, status)', 'amount', 'created_at status'],
		['sumArgMin(amount, created_at)', 'amount', 'created_at'],
		['argAndMax(amount, created_at)', 'amount created_at', ''],
		["dictGet('shop.countries', 'title', id)", 'countries.title', 'id'],
		["dictGetOrDefault('shop.countries', 'title', id, status)", 'countries.title status', 'id'],
		['sum(amount) OVER (PARTITION BY customer_id ORDER BY created_at)', 'amount', 'created_at customer_id'],
		['row_number() OVER (ORDER BY created_at)', '', 'created_at'],
		['amount * if(status, 1, 2)', 'amount', 'status'],
		['if(amount > 0, amount, 0)', 'amount', ''],
		['if(amount > 0, id, 0) + amount', 'amount id', ''],
		['if(status, if(id, amount, 0), 0)', 'amount', 'id status'],
		['amount > 5', 'amount', ''],
		['coalesce(amount, id)', 'amount id', ''],
	])('%s', (item, gives, chooses) => {
		const sql = `SELECT ${item} AS x FROM orders`;

		expect([listSources(sql, false), listSources(sql, true)]).toEqual([gives, chooses]);
	});

	test.each([
		['amount[id]', 'amount', 'id'],
		['arrayElementOrNull(amount, id)', 'amount', 'id'],
		['[amount, status][id]', 'amount status', 'id'],
		['arrayExcept(amount, id)', 'amount', 'id'],
		['arraySlice(amount, id, status)', 'amount', 'id status'],
		['arrayResize(amount, id, status)', 'amount status', 'id'],
		['mapRemove(amount, id)', 'amount', 'id'],
		['substring(amount, id)', 'amount id', ''],
		['arrayFilter(x -> x > id, amount)', 'amount', 'id'],
		['arrayFilter((x, y) -> y = status, amount, id)', 'amount', 'id status'],
		['arrayFilter(x -> x > amount[1], amount)', 'amount', ''],
		['arrayFirstOrNull((x, y) -> y, amount, id)', 'amount', 'id'],
		['arrayFirstIndex((x, y) -> y, amount, id)', 'amount id', ''],
		['arraySort(amount)', 'amount', ''],
		['arraySort((x, y) -> y, amount, id)', 'amount', 'id'],
		['arrayPartialSort(id, amount)', 'amount', 'id'],
		['arrayPartialSort((x, y) -> y, id, amount, status)', 'amount', 'id status'],
		['mapSort(amount)', 'amount', ''],
		['mapFilter((k, v) -> v > id, amount)', 'amount', 'id'],
		['arrayMap((x, y) -> x + y, amount, id)', 'amount id', ''],
	])('an item of an array or a map: %s', (item, gives, chooses) => {
		const sql = `SELECT ${item} AS x FROM orders`;

		expect([listSources(sql, false), listSources(sql, true)]).toEqual([gives, chooses]);
	});

	test.each([
		['topKWeighted(3)(amount, id)', 'amount', 'id'],
		['topKWeightedIf(3)(amount, id, status)', 'amount', 'id status'],
		["topKWeighted(3, 3, 'counts')(amount, id)", 'amount id', ''],
		['quantileExactWeighted(0.5)(amount, id)', 'amount', 'id'],
		['medianDeterministic(amount, id)', 'amount', 'id'],
		['quantileInterpolatedWeighted(0.5)(amount, id)', 'amount id', ''],
		['avgWeighted(amount, id)', 'amount id', ''],
		['groupArrayInsertAt(amount, id)', 'amount', 'id'],
		["sequenceNextNode('forward', 'head')(created_at, amount, id, status)", 'amount', 'created_at id status'],
		['lagInFrame(amount, id, status) OVER ()', 'amount status', 'id'],
		['LEAD(amount, id) OVER ()', 'amount', 'id'],
		['nth_value(amount, id) OVER (ORDER BY created_at)', 'amount', 'created_at id'],
		["dictGetChildren('shop.countries', id)", '', 'id'],
		["dictGetHierarchy('shop.countries', id)", 'id', ''],
	])('a row, a weight or a key: %s', (item, gives, chooses) => {
		const sql = `SELECT ${item} AS x FROM orders`;

		expect([listSources(sql, false), listSources(sql, true)]).toEqual([gives, chooses]);
	});

	test.each([
		['throwIf(id)', 'id'],
		['timeSeriesThrowDuplicateSeriesIf(status, id)', 'id status'],
		['priceIf(id)', 'id'],
	])('a name that only looks like an aggregate function with a combinator: %s', (item, gives) => {
		const sql = `SELECT ${item} AS x FROM orders`;

		expect([listSources(sql, false), listSources(sql, true)]).toEqual([gives, '']);
	});

	test.each([
		['WITH status AS s SELECT if(s, amount, 0) AS x FROM orders', 'amount', 'status'],
		['SELECT x + 1 FROM (SELECT if(status, amount, 0) AS x FROM orders)', 'amount', 'status'],
		['SELECT if(status, amount, 0) AS x FROM orders UNION ALL SELECT status FROM orders', 'amount status', ''],
		['SELECT if((SELECT max(id) FROM orders) > 1, amount, 0) AS x FROM orders', 'amount', 'id'],
	])('through the names of a query: %s', (sql, gives, chooses) => {
		expect([listSources(sql, false), listSources(sql, true)]).toEqual([gives, chooses]);
	});
});

describe('aliases', () => {
	it.each([
		['SELECT id AS a, a + 1 AS b FROM orders', ['a: copy orders.id', 'b: derive orders.id']],
		['SELECT b + 1 AS a, id AS b FROM orders', ['a: derive orders.id', 'b: copy orders.id']],
		['SELECT sum(amount) AS amount FROM orders', ['amount: aggregate orders.amount']],
		['SELECT status AS id, id AS other FROM orders', ['id: copy orders.status', 'other: copy orders.status']],
		['SELECT upper(status AS s) AS u, s FROM orders', ['u: derive orders.status', 's: copy orders.status']],
		[
			'SELECT sum(amount) OVER (PARTITION BY (status AS c)) AS s, c FROM orders',
			['s: aggregate orders.amount aggregate orders.status', 'c: copy orders.status'],
		],
		[
			'SELECT sum(amount) OVER (ORDER BY status AS id ASC) AS s, id AS b FROM orders',
			['s: aggregate orders.amount aggregate orders.status', 'b: copy orders.status'],
		],
		[
			'SELECT sum(amount) FILTER (WHERE (status AS c) = 1) AS s, c FROM orders',
			['s: aggregate orders.amount aggregate orders.status', 'c: copy orders.status'],
		],
		[
			'SELECT sum(amount) FILTER (WHERE status AS c) AS s, c FROM orders',
			['s: aggregate orders.amount aggregate orders.status', 'c: copy orders.status'],
		],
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
		['SELECT * FROM prices', ['id: copy prices.id', 'price: copy prices.price', 'Price_old: copy prices.Price_old']],
		[
			"SELECT COLUMNS('^price') FROM prices",
			['price_m: copy prices.price_m', 'price: copy prices.price', 'price_vat: copy prices.price_vat'],
		],
		[
			"SELECT p.COLUMNS('^price_') FROM prices AS p",
			['price_m: copy prices.price_m', 'price_vat: copy prices.price_vat'],
		],
		["SELECT * LIKE 'price' FROM prices", ['price: copy prices.price']],
		["SELECT p.* LIKE '%\\_vat' FROM prices AS p", ['price_vat: copy prices.price_vat']],
		[
			"SELECT * ILIKE 'price\\_%' EXCEPT(price_m) FROM prices",
			['Price_old: copy prices.Price_old', 'price_vat: copy prices.price_vat'],
		],
		["SELECT * EXCEPT('(?i)^price') FROM prices", ['id: copy prices.id']],
		[
			"SELECT COLUMNS('^[[:alpha:]]+$') FROM customers",
			['id: copy customers.id', 'name: copy customers.name', 'city: copy customers.city'],
		],
		[
			'SELECT * EXCEPT name REPLACE (lower(name) AS city) FROM customers',
			['id: copy customers.id', 'city: derive customers.name'],
		],
		['SELECT * APPLY max FROM blocked', ['max(id): aggregate blocked.id']],
		['SELECT * APPLY (x -> toString(x)) FROM blocked', ['id: derive blocked.id']],
		["SELECT * APPLY(toString, 'f_') FROM blocked", ['f_id: derive blocked.id']],
		["SELECT * APPLY(x -> x + 1, 'f_') FROM blocked", ['f_id: derive blocked.id']],
		["SELECT * APPLY(toString, 'f_') APPLY(upper, 'g_') FROM blocked", ['g_f_id: derive blocked.id']],
		["SELECT * APPLY(toString, 'f_') APPLY(length) FROM blocked", ['length(toString(id)): derive blocked.id']],
		["SELECT * APPLY(toString) APPLY(length, 'f_') FROM blocked", ['f_toString(id): derive blocked.id']],
		["SELECT * APPLY(x -> x, 'f_') APPLY(length) FROM blocked", ['length(f_id): derive blocked.id']],
		['SELECT * APPLY(x -> (x AS z)) APPLY(length) FROM blocked', ['length(z): derive blocked.id']],
		["SELECT * REPLACE(id + 1 AS id) APPLY(max, 'f_') FROM blocked", ['f_id: aggregate blocked.id']],
		['SELECT explain FROM (EXPLAIN SELECT id FROM blocked)', ['explain:']],
		["SELECT * FROM viewExplain('EXPLAIN', '', (SELECT id FROM blocked))", ['explain:']],
		[
			"SELECT * APPLY(toString, 'f_') FROM blocked JOIN cities ON blocked.id = cities.id",
			['f_id: derive blocked.id', 'f_cities.id: derive cities.id', 'f_city: derive cities.city'],
		],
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

	it.each([
		['LEFT', 'id: copy url().id'],
		['RIGHT', 'id: copy customers.id'],
		['FULL', 'id: derive customers.id derive url().id'],
	])('the shared column of %s JOIN USING, if the columns on the left are not known', (kind, expected) => {
		const from = `FROM url(1) ${kind} JOIN customers USING (id)`;

		expect(describeColumns(`SELECT id ${from}`)).toEqual([expected]);
		expect(describeKnownColumns(`SELECT * ${from}`)[0]).toBe(expected);
	});

	test('a shared column is not guessed if two tables may have it', () => {
		expect(describeGaps('SELECT id FROM url(1) AS a JOIN url(2) AS b ON a.x = b.x JOIN customers USING (id)')).toEqual([
			'unresolved-name id',
		]);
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

describe('table functions', () => {
	it.each([
		["SELECT * FROM url(1, 'CSV', 'a UInt8, b String')", ['a: copy url().a', 'b: copy url().b']],
		["SELECT * FROM url(1, 'CSV', 'a UInt8, b String ALIAS a')", ['a: copy url().a']],
		["SELECT a, _file FROM s3(1, 'key', 'secret', 'CSV', 'a UInt8')", ['a: copy s3().a', '_file: copy s3()._file']],
		["SELECT * FROM s3Cluster('main', files, structure = 'a UInt8')", ['a: copy s3Cluster().a']],
		[
			"SELECT * FROM file('a.csv', 'CSV', 'n Nested(x UInt8, y Map(String, UInt8))')",
			['n.x: copy file().n.x', 'n.y: copy file().n.y'],
		],
		['SELECT number, number + 1 AS n FROM numbers(3)', ['number:', 'n:']],
		['SELECT * FROM generate_series(1, 3)', ['generate_series:']],
		["SELECT * FROM values('a UInt8', 1, 2)", ['a:']],
		["SELECT * FROM values('a UInt8, b UInt8')", ['c1:']],
		["SELECT * FROM VALUES((1, 'a'), (2, 'b'))", ['c1:', 'c2:']],
		["SELECT * FROM (VALUES (1, 'a'), (2, 'b')) AS t(id, name)", ['id:', 'name:']],
		["SELECT * FROM format(CSV, 'a UInt8', '1')", ['a:']],
		['SELECT * FROM view(SELECT id FROM orders) AS v(a)', ['id: copy orders.id']],
		[
			'SELECT id, number FROM blocked JOIN numbers(3) AS n ON n.number = blocked.id',
			['id: copy blocked.id', 'number:'],
		],
	])('knows the columns of %s', (sql, expected) => {
		expect(describeColumns(sql)).toEqual(expected);
	});

	it.each([
		["SELECT * FROM url(1, 'CSV')", ['unknown-columns url()']],
		["SELECT * FROM url(1, 'CSV', 'auto')", ['unknown-columns url()']],
		["SELECT * FROM format(CSV, 'some text')", ['unknown-columns format()']],
		['SELECT * FROM generateRandom()', ['unknown-columns generateRandom()']],
		['SELECT lost FROM numbers(3)', ['unresolved-name lost']],
	])('does not guess the columns of %s', (sql, expected) => {
		expect(describeGaps(sql)).toEqual(expected);
	});
});

describe('a subquery that cannot use the columns of the SELECT around it', () => {
	const join = (columns: string, from = 'cities'): string =>
		`SELECT s.a FROM orders AS o JOIN (SELECT id, ${columns} AS a FROM ${from}) AS s ON s.id = o.id`;

	it.each<[string, string, string]>([
		['a column of the table outside', join('amount'), 'amount'],
		['the same with its table', join('o.amount'), 'o.amount'],
		['a name that may be a virtual column', join('_version', '(SELECT * FROM cities)'), '_version'],
		['such a name with its table', join('o._version'), 'o._version'],
		[
			'a column of a table function outside',
			"SELECT s.a FROM url('http://a') AS u JOIN (SELECT id, size AS a FROM cities) AS s ON s.id = u.id",
			'size',
		],
		['an alias from WITH', `WITH amount > 5 AS big ${join('big')}`, 'amount'],
	])('does not find %s', (_, sql, name) => {
		expect(describeKnownColumns(sql)).toEqual(['a:']);
		expect(describeGaps(sql)).toEqual([`unresolved-name ${name}`]);
	});

	it.each<[string, string, string]>([
		['a subquery', 'SELECT id FROM orders WHERE id IN (SELECT amount FROM cities)', 'amount'],
		['a name from WITH', 'WITH q AS (SELECT amount FROM cities) SELECT id FROM orders WHERE id IN q', 'amount'],
		['a virtual column', 'SELECT id FROM orders WHERE id IN (SELECT _part FROM (SELECT * FROM cities))', '_part'],
		[
			'an alias of ARRAY JOIN',
			'SELECT id FROM orders ARRAY JOIN [1, 2] AS item WHERE id IN (SELECT item FROM cities)',
			'item',
		],
	])('does not find it after IN: %s', (_, sql, name) => {
		expect(resolve(sql).influences.map(({ table, column }) => `${shorten(table)}.${column}`)).toEqual(['orders.id']);
		expect(describeGaps(sql)).toEqual([`unresolved-name ${name}`]);
	});

	it.each<[string, string, string]>([
		['its own column', join('city'), 'a: copy cities.city'],
		['its own virtual column', join('_part'), 'a: copy cities._part'],
		['an alias outside', join('next').replace('s.a', 's.a, o.id + 1 AS n, id + 1 AS next'), 'a: derive cities.id'],
	])('finds %s', (_, sql, expected) => {
		expect(describeColumns(sql)[0]).toBe(expected);
	});

	it.each<[string, string, string]>([
		['a value', 'SELECT (SELECT max(amount) FROM cities) AS a FROM orders', 'a: aggregate orders.amount'],
		[
			'a value with a virtual column',
			'SELECT (SELECT max(_part) FROM (SELECT * FROM cities)) AS a FROM orders',
			'a: aggregate orders._part',
		],
		[
			'JOIN LATERAL',
			'SELECT s.a FROM orders AS o JOIN LATERAL (SELECT max(o._part) AS a FROM cities) AS s ON true',
			'a: aggregate orders._part',
		],
		[
			'a value with an alias of ARRAY JOIN',
			'SELECT (SELECT max(item) FROM cities) AS a FROM orders ARRAY JOIN [amount] AS item',
			'a: aggregate orders.amount',
		],
	])('%s can use them', (_, sql, expected) => {
		expect(describeColumns(sql)).toEqual([expected]);
	});

	const joined = 'SELECT q.a FROM orders AS o JOIN q ON q.id = o.id';
	const alone = 'SELECT a FROM q';

	it.each([[[joined, alone]], [[alone, joined]]])('the order of a UNION does not matter: %s', (parts) => {
		const sql = `WITH q AS (SELECT id, _version AS a FROM (SELECT * FROM cities)) ${parts.join(' UNION ALL ')}`;

		expect(describeKnownColumns(sql)).toEqual(['a:']);
		expect(describeGaps(sql)).toEqual(['unresolved-name _version']);
	});
});

describe('arguments of table functions', () => {
	const top = '(SELECT max(id) FROM orders)';

	it.each([
		[`SELECT number FROM numbers(assumeNotNull(${top}))`, ['filter orders.id']],
		[`SELECT number FROM numbers(1, toUInt64(${top}))`, ['filter orders.id']],
		[`SELECT * FROM generate_series(0, ${top})`, ['filter orders.id']],
		[`SELECT * FROM loop(numbers(${top}))`, ['filter orders.id']],
		[`SELECT * FROM viewIfPermitted(SELECT id FROM blocked ELSE numbers(${top}))`, ['filter orders.id']],
		[`SELECT a FROM url(${top}, 'CSV', 'a UInt8')`, ['filter orders.id']],
		[`WITH ${top} AS m SELECT number FROM numbers(assumeNotNull(m))`, ['filter orders.id']],
		[`WITH ${top} AS m SELECT c FROM (SELECT count() AS c FROM numbers(m))`, ['filter orders.id']],
		[`SELECT number, ${top} AS m FROM numbers(m)`, ['filter orders.id']],
		[`SELECT a FROM values('a UInt8, b UInt8', (1, ${top}), (2, 3))`, ['filter orders.id']],
		[`SELECT a FROM (VALUES (1, ${top})) AS t(a, b)`, ['filter orders.id']],
		[`SELECT a FROM format(CSV, 'a String', ${top})`, ['filter orders.id']],
		[`SELECT id FROM shop.prices(least = ${top})`, ['filter orders.id']],
		[`WITH ${top} AS least SELECT id FROM shop.prices(least = 5)`, []],
		["SELECT number FROM numbers(joinGet('rates', 'rate', 'EUR'))", ['filter default.rates.rate']],
		["SELECT number FROM numbers((SELECT count() FROM orders WHERE status = 'paid'))", ['filter orders.status']],
		["SELECT a FROM s3Cluster('main', (SELECT max(status) FROM orders), 'CSV', 'a UInt8')", ['filter orders.status']],
		['SELECT explain FROM (EXPLAIN SELECT id FROM orders WHERE amount > 1)', []],
		[
			"SELECT t.id FROM orders AS t WHERE t.id IN (SELECT t.status FROM file('a.csv'))",
			['filter file().t.status', 'filter orders.id'],
		],
		[
			"WITH q AS (SELECT t.status AS s FROM file('a.csv')) SELECT t.id FROM orders AS t JOIN q ON t.id = q.s",
			['join file().t.status', 'join orders.id'],
		],
		[
			"SELECT f.m FROM orders AS t LEFT JOIN LATERAL (SELECT max(a) AS m FROM file('a.csv') WHERE b = t.status) AS f ON true",
			['filter file().b', 'filter orders.status'],
		],
		["SELECT * FROM viewExplain('EXPLAIN', '', (SELECT id FROM orders WHERE amount > 1))", []],
		[
			`SELECT o.id FROM orders AS o JOIN numbers(${top}) AS n ON n.number = o.amount`,
			['filter orders.id', 'join orders.amount'],
		],
		["SELECT * FROM s3(my_collection, format = CSV, structure = 'a UInt8')", []],
		["SELECT id AS my_collection FROM orders, s3(my_collection, 'CSV', 'a UInt8')", []],
		["WITH city AS name SELECT id FROM customers, s3(name, 'CSV', 'a UInt8')", []],
	])('decide which rows it returns: %s', (sql, expected) => {
		expect(describeInfluences(sql)).toEqual(expected);
	});

	test('the condition is the call, with its names explained', () => {
		const sql = `WITH ${top} AS m SELECT number FROM numbers(m)`;
		const [{ conditions }] = resolve(sql).influences;

		expect(
			conditions.map(({ clause, range, explanations }) => [
				clause,
				range && textOf(sql, range),
				explanations.map(({ name, range: text }) => `${name} = ${textOf(sql, text)}`),
			]),
		).toEqual([['FROM', 'numbers(m)', [`m = ${top}`]]]);
	});

	test('an alias in the arguments is visible in the SELECT', () => {
		expect(describeColumns(`SELECT number, n FROM numbers(${top} AS n)`)).toEqual([
			'number:',
			'n: aggregate orders.id',
		]);
	});

	test.each(['view', 'obfuscate'])('the rows of the query in %s() are the result', (name) => {
		expect(describeColumns(`SELECT * FROM ${name}(SELECT id, amount * 2 AS a FROM orders)`)).toEqual([
			'id: copy orders.id',
			'a: derive orders.amount',
		]);
		expect(resolve(`SELECT * FROM ${name}(SELECT id FROM orders)`).influences).toEqual([]);
	});

	test('a query is not the result of a function that only takes a value from it', () => {
		expect(resolve(`SELECT * FROM url(${top})`)).toMatchObject({
			columns: [],
			gaps: [{ kind: 'unknown-columns', name: 'url()' }],
		});
	});

	test('a query for another server is not read here', () => {
		expect(resolve(`SELECT number FROM remote('host', numbers(${top}))`)).toMatchObject({
			influences: [],
			outsideReads: [{ call: { name: 'remote' } }],
		});
	});
});

describe('INTERPOLATE', () => {
	const fill = (items: string, columns: string): string =>
		`SELECT ${items} FROM orders ORDER BY created_at WITH FILL INTERPOLATE ${columns}`;

	it.each([
		[fill('id', '(id AS amount)'), ['id: copy orders.id derive orders.amount']],
		[fill('id AS n', '(n AS n + amount)'), ['n: copy orders.id derive orders.amount']],
		[fill('id', '(id AS id + (SELECT max(id) FROM customers))'), ['id: aggregate customers.id copy orders.id']],
		[fill('id, amount', '(id, amount AS amount + 1)'), ['id: copy orders.id', 'amount: copy orders.amount']],
		[fill('id, amount', ''), ['id: copy orders.id', 'amount: copy orders.amount']],
		[`WITH amount * 2 AS step ${fill('id', '(id AS id + step)')}`, ['id: copy orders.id derive orders.amount']],
	])('computes a column of the added rows: %s', (sql, expected) => {
		expect(describeColumns(sql)).toEqual(expected);
	});

	test('a column that is not found is a gap with what it reads', () => {
		expect(resolve(fill('id', '(lost AS amount)')).gaps).toEqual([
			{ kind: 'unsupported', name: 'amount', columns: [{ table: 'shop.orders', column: 'amount' }] },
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

	it.each([
		['WITH amount * 2 AS a SELECT b FROM (SELECT a + 1 AS b FROM orders)', ['b: derive orders.amount']],
		['WITH amount AS a, a * 2 AS b SELECT c FROM (SELECT b AS c FROM orders)', ['c: derive orders.amount']],
		[
			'SELECT status AS s, (SELECT any(concat(name, s)) FROM customers) AS n FROM orders',
			['s: copy orders.status', 'n: aggregate customers.name aggregate orders.status'],
		],
		[
			'SELECT (SELECT any(concat(tags, city)) FROM customers) AS n FROM events ARRAY JOIN prices AS tags',
			['n: aggregate customers.city aggregate events.prices'],
		],
		[
			'SELECT (SELECT any(id) FROM customers WHERE name = id) AS n, id + 1 AS name FROM orders',
			['n: aggregate customers.id', 'name: derive orders.id'],
		],
	])('an alias is resolved in the query that uses it: %s', (sql, expected) => {
		expect(describeColumns(sql)).toEqual(expected);
	});

	test('a name with a table in front belongs to that table, even if the columns of both tables are not known', () => {
		const sql = 'SELECT a.x AS x FROM url(1) AS a JOIN (SELECT x FROM s3(1)) AS b ON 1';

		expect(resolve(sql).columns[0].sources).toMatchObject([{ table: 'url()', column: 'x', transform: 'copy' }]);
		expect(resolve('SELECT (SELECT max(o.x) FROM s3(1)) AS m FROM url(1) AS o').columns[0].sources).toMatchObject([
			{ table: 'url()', column: 'x', transform: 'aggregate' },
		]);
	});

	describe('a subquery that reads a table with unknown columns', () => {
		const describeSources = (sql: string): string[] =>
			resolve(sql).columns[0].sources.map(({ table, column }) => `${shorten(table)}.${column}`);

		test.each([
			['SELECT (SELECT max(amount) FROM s3(1)) AS m FROM orders', ['s3().amount']],
			['SELECT (SELECT max(amount) FROM other.orders) AS m FROM orders', ['other.orders.amount']],
			['SELECT (SELECT max(o.amount) FROM s3(1)) AS m FROM orders AS o', ['orders.amount']],
			['SELECT (SELECT max(orders.amount) FROM s3(1)) AS m FROM orders', ['orders.amount']],
			['SELECT (SELECT max(amount) FROM s3(1) JOIN orders USING (id)) AS m FROM customers', ['orders.amount']],
			['SELECT (SELECT (SELECT max(amount) FROM customers) FROM s3(1)) AS m FROM orders', ['s3().amount']],
			['SELECT (SELECT (SELECT max(amount) FROM refunds AS r) FROM s3(1)) AS m FROM orders', ['refunds.amount']],
			['SELECT (SELECT max(x) FROM s3(1)) AS m, amount AS x FROM orders', ['s3().x']],
			['WITH amount AS x SELECT (SELECT max(x) FROM customers) AS m FROM orders', ['orders.amount']],
			['WITH 5 AS x SELECT (SELECT max(x) FROM s3(1)) AS m FROM orders', ['s3().x']],
			[
				'WITH (SELECT max(id) FROM customers) AS x SELECT (SELECT max(x) FROM s3(1)) AS m FROM orders',
				['customers.id', 's3().x'],
			],
			[
				"SELECT status = 'paid' ? amount : (SELECT max(amount) FROM s3(1)) AS m FROM orders",
				['orders.amount', 's3().amount', 'orders.status'],
			],
		])('has the names that it uses: %s', (sql, expected) => {
			expect(describeSources(sql)).toEqual(expected);
		});

		test('is read by the filter of the query around it', () => {
			const { influences, outsideReads }: QueryLineage = resolve(
				'SELECT id FROM orders WHERE amount > (SELECT max(amount) FROM s3(1))',
			);

			expect(influences.map(({ table, column }) => `${table}.${column}`)).toEqual([
				'shop.orders.amount',
				's3().amount',
			]);
			expect(outsideReads.map(({ columns }) => [...(columns ?? [])])).toEqual([['amount']]);
		});

		test('is the only one that may have a name, also when it reads two of them', () => {
			const { columns, gaps }: QueryLineage = resolve(
				'SELECT (SELECT max(amount) FROM s3(1) AS a JOIN url(2) AS b ON a.id = b.id) AS m FROM url(3)',
			);

			expect(columns[0].sources).toEqual([]);
			expect(gaps.map(({ kind, reads }) => [kind, reads?.map(({ call }) => call.name)])).toEqual([
				['unresolved-name', ['s3', 'url']],
			]);
		});

		test('does not explain its names with the ones around it', () => {
			expect(
				resolve('SELECT (SELECT max(x) FROM s3(1)) AS m, amount + 1 AS x FROM orders').columns[0].explanations,
			).toEqual([]);
		});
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
		['SELECT status, rank() OVER (ORDER BY sum(amount)) AS r FROM orders GROUP BY ALL', ['group orders.status']],
		['SELECT sum(sum(amount)) OVER (PARTITION BY status) + id AS r FROM orders GROUP BY ALL', ['group orders.id']],
		[
			'SELECT arrayMap(id -> id + amount + count(), tags) AS r FROM events, orders GROUP BY ALL',
			['group events.tags', 'group orders.amount'],
		],
		['SELECT id, concat(status, toString(count())) AS s FROM orders LIMIT 1 BY ALL', ['filter orders.id']],
		[
			'SELECT status, rank() OVER (ORDER BY sum(amount)) AS r FROM orders GROUP BY 1 LIMIT 1 BY ALL',
			['filter orders.status', 'group orders.status'],
		],
		['SELECT id, sum(amount) OVER () AS s FROM orders LIMIT 1 BY ALL', ['filter orders.amount', 'filter orders.id']],
		['SELECT sum(amount) OVER (PARTITION BY (status AS c)) AS s FROM orders WHERE c = 1', ['filter orders.status']],
		['SELECT id, amount, status FROM orders LIMIT 1 BY 1, -2', ['filter orders.amount', 'filter orders.id']],
		['SELECT DISTINCT ON (2) id, amount FROM orders', ['filter orders.amount']],
		['SELECT id, amount FROM orders ORDER BY - 1 DESC WITH FILL STEP 2', ['sort orders.amount']],
		['SELECT id, amount FROM orders ORDER BY -(1), 1 + 1, 1.0, 3', []],
		[
			'SELECT id, amount, status FROM orders GROUP BY GROUPING SETS ((1), (1, 2), status)',
			['group orders.amount', 'group orders.id', 'group orders.status'],
		],
		['SELECT id, amount FROM orders GROUP BY (1, 2)', []],
		['SELECT id FROM orders GROUP BY GROUPING SETS (())', []],
		['SELECT id FROM orders ORDER BY id WITH FILL INTERPOLATE (amount)', ['sort orders.id']],
		['SELECT upper(status) AS s FROM orders WHERE s = 1', ['filter orders.status']],
		['SELECT name FROM blocked AS b JOIN customers AS c ON b.id = c.id', ['join blocked.id', 'join customers.id']],
		['SELECT name FROM blocked JOIN customers USING id', ['join blocked.id', 'join customers.id']],
		[
			'SELECT status FROM orders AS o WHERE EXISTS (SELECT * FROM customers WHERE id = o.customer_id)',
			['filter customers.id', 'filter orders.customer_id'],
		],
		['SELECT id FROM events ARRAY JOIN tags', ['multiply events.tags']],
		['SELECT id, arrayJoin(tags) AS tag FROM events', ['multiply events.tags']],
		['SELECT id, UNNEST(tags) AS tag FROM events', ['multiply events.tags']],
		['SELECT arrayjoin(tags) AS tag FROM events', []],
		['SELECT arrayJoin([1, 2]) AS n, id FROM events', []],
		["SELECT id FROM events WHERE arrayJoin(tags) = 'a'", ['filter events.tags', 'multiply events.tags']],
		['SELECT id FROM orders EXCEPT SELECT id FROM blocked', ['filter blocked.id']],
		['SELECT id FROM orders STREAM WATERMARK FOR created_at AS created_at - 5', []],
		[
			'SELECT name FROM customers AS c JOIN orders AS o STREAM WATERMARK FOR day AS day USING (id)',
			['join customers.id', 'join orders.id'],
		],
		['SELECT id FROM (SELECT id FROM orders WHERE amount > 1)', ['filter orders.amount']],
		[
			'WITH c AS (SELECT id FROM customers WHERE city = 1) SELECT id FROM orders WHERE customer_id GLOBAL NOT IN c',
			['filter customers.city', 'filter customers.id', 'filter orders.customer_id'],
		],
		[
			'WITH c AS (SELECT id FROM customers), o AS (SELECT id FROM orders WHERE customer_id IN c) SELECT id FROM o',
			['filter customers.id', 'filter orders.customer_id'],
		],
		[
			'SELECT o.id FROM orders AS o, (SELECT id FROM customers) AS c WHERE o.customer_id IN c',
			['filter customers.id', 'filter orders.customer_id'],
		],
		['SELECT id FROM customers WHERE id IN city', ['filter customers.city', 'filter customers.id']],
		['WITH amount > 5 AS big, o AS (SELECT id FROM orders WHERE big) SELECT id FROM o', ['filter orders.amount']],
		[
			'WITH id > 5 AS big SELECT status FROM orders WHERE customer_id IN (SELECT name FROM customers WHERE big)',
			['filter customers.id', 'filter customers.name', 'filter orders.customer_id'],
		],
	])('%s', (sql, expected) => {
		expect(describeInfluences(sql)).toEqual(expected);
	});
});

describe('conditions of influences', () => {
	const describeConditions = (sql: string): string[] =>
		resolve(sql).influences.flatMap(({ table, column, conditions }) =>
			conditions.map(
				({ clause, range }) =>
					`${shorten(table)}.${column}: ${[clause, range && textOf(sql, range)].filter(Boolean).join(' ')}`,
			),
		);

	it.each([
		[
			"SELECT id FROM orders WHERE status = 'new' AND (amount > 1 AND id != 2) AND (id = 3 OR amount = 4)",
			[
				"orders.status: WHERE status = 'new'",
				'orders.amount: WHERE amount > 1',
				'orders.amount: WHERE id = 3 OR amount = 4',
				'orders.id: WHERE id != 2',
				'orders.id: WHERE id = 3 OR amount = 4',
			],
		],
		[
			'SELECT id, sum(amount) AS total FROM orders GROUP BY id HAVING total > 1',
			['orders.id: GROUP BY id', 'orders.amount: HAVING total > 1'],
		],
		[
			'SELECT id, lower(status) AS s FROM orders ORDER BY 2 LIMIT 1 BY id',
			['orders.status: ORDER BY lower(status)', 'orders.id: LIMIT BY id'],
		],
		[
			'SELECT id FROM orders LIMIT 1 BY id LIMIT 3 AFTER amount > 4 ALL UNTIL status = 1',
			['orders.id: LIMIT BY id', 'orders.amount: LIMIT AFTER amount > 4', 'orders.status: LIMIT UNTIL status = 1'],
		],
		['SELECT id FROM orders LIMIT UNTIL status = 1', ['orders.status: LIMIT UNTIL status = 1']],
		['SELECT lower(status), count() FROM orders GROUP BY ALL', ['orders.status: GROUP BY lower(status)']],
		[
			'SELECT name FROM blocked AS b JOIN customers AS c ON b.id = c.id AND c.city = 1',
			['blocked.id: ON b.id = c.id', 'customers.id: ON b.id = c.id', 'customers.city: ON c.city = 1'],
		],
		['SELECT name FROM blocked JOIN customers USING (id)', ['blocked.id: USING id', 'customers.id: USING id']],
		['SELECT name FROM url(1) JOIN customers USING (id)', ['url().id: USING id', 'customers.id: USING id']],
		[
			'SELECT name FROM orders JOIN customers USING (customer_id AS id)',
			['orders.customer_id: USING customer_id', 'customers.id: USING customer_id'],
		],
		['SELECT name FROM blocked NATURAL JOIN customers', ['blocked.id: NATURAL JOIN', 'customers.id: NATURAL JOIN']],
		[
			'SELECT i.sku FROM events ARRAY JOIN payload.list AS p ARRAY JOIN p.items AS i, tags',
			[
				'events.payload: ARRAY JOIN payload.list AS p',
				'events.payload: ARRAY JOIN p.items AS i',
				'events.tags: ARRAY JOIN tags',
			],
		],
		['SELECT id FROM orders EXCEPT SELECT id FROM blocked', ['blocked.id: EXCEPT SELECT id FROM blocked']],
		['SELECT lower(arrayJoin(tags) AS t) AS tag, t FROM events', ['events.tags: arrayJoin(tags)']],
	])('%s', (sql, expected) => {
		expect(describeConditions(sql).sort()).toEqual([...expected].sort());
	});

	test('an alias in a condition is explained', () => {
		const sql = 'SELECT sum(amount) AS total FROM orders HAVING total > 1';
		const [{ nameUses }] = resolve(sql).influences[0].conditions;

		expect(nameUses.map(({ range, explanations }) => [textOf(sql, range), textOf(sql, explanations[0].range)])).toEqual(
			[['total', 'sum(amount)']],
		);
	});
});

describe('gaps', () => {
	it.each([
		['SELECT id FROM lost', ['missing-table shop.lost']],
		['SELECT unknown FROM orders', ['unresolved-name unknown']],
		["SELECT * FROM s3('https://example.com/a.csv')", ['unknown-columns s3()']],
		['SELECT untuple((id, amount)) FROM orders', ['unsupported untuple((id, amount))']],
		['SELECT * REPLACE(untuple(name) AS name) FROM customers', ['unsupported untuple(name)']],
		['SELECT * APPLY(x -> untuple(x)) FROM (SELECT id FROM customers)', ['unsupported x -> untuple(x)']],
		['SELECT timeAttribute() AS t FROM orders STREAM WATERMARK FOR day AS day', ['unsupported timeAttribute()']],
		['SELECT id FROM orders STREAM WATERMARK FOR day AS day WHERE rowTime() > 1', ['unsupported rowTime()']],
		[
			'SELECT windowStart() AS s, windowEnd() AS e FROM orders STREAM WATERMARK FOR day AS day TUMBLE INTERVAL 1 DAY',
			['unsupported windowStart()', 'unsupported windowEnd()'],
		],
		['WITH x -> x + 1 AS rowTime SELECT rowTime(id) AS t FROM orders', []],
		["SELECT dictGet('lost', 'title', id) AS t FROM orders", ['missing-table shop.lost']],
		["SELECT dictGet('countries', status, id) AS t FROM orders", ["unsupported dictGet('countries', status, id)"]],
		[
			"SELECT dictGet(concat('shop', '.countries'), 'title', id) AS t FROM orders",
			["computed-name concat('shop', '.countries')"],
		],
		["WITH concat('shop', '.countries') AS d SELECT dictGet(d, 'title', id) AS t FROM orders", ['computed-name d']],
	])('%s', (sql, expected) => {
		expect(describeGaps(sql)).toEqual(expected);
	});

	it.each([
		['SELECT untuple(tuple(id, status)) FROM orders', ['orders.id', 'orders.status']],
		['SELECT untuple(tuple(*)) AS t FROM blocked', ['blocked.id']],
		['SELECT * REPLACE(untuple(name) AS name) FROM customers', ['customers.name']],
		['SELECT * APPLY(x -> untuple(x)) FROM customers', ['customers.id', 'customers.name', 'customers.city']],
		[
			'SELECT untuple(tuple(id)) FROM orders UNION ALL SELECT untuple(tuple(id)) FROM blocked',
			['orders.id', 'blocked.id'],
		],
		['SELECT a FROM (SELECT untuple(tuple(status)) AS t, id AS a FROM orders)', ['orders.status']],
	])('untuple knows the columns that go in: %s', (sql, expected) => {
		const { gaps }: QueryLineage = resolve(sql);

		expect(gaps).toHaveLength(1);
		expect(gaps[0].columns?.map(({ table, column }) => `${shorten(table)}.${column}`)).toEqual(expected);
	});

	test('columns of a UNION that have no place in its first SELECT are a gap', () => {
		expect(
			resolve('SELECT untuple(tuple(id, status)) AS t FROM orders UNION ALL SELECT id, amount FROM orders').gaps,
		).toEqual([
			expect.objectContaining({ kind: 'unsupported', name: 'untuple(tuple(id, status))' }),
			{
				kind: 'unsupported',
				name: 'SELECT id, amount FROM orders',
				columns: [{ table: 'shop.orders', column: 'amount' }],
			},
		]);
	});

	it.each([
		'WITH (SELECT moment FROM lost) AS moment SELECT amount + moment AS total FROM orders',
		'WITH (SELECT moment FROM (SELECT moment FROM lost)) AS moment SELECT amount + moment AS total FROM orders',
		'WITH moments AS (SELECT moment FROM lost), (SELECT moment FROM moments) AS moment SELECT amount + moment AS total FROM orders',
	])('the alias of a subquery is not visible inside it: %s', (sql) => {
		const { columns, gaps }: QueryLineage = resolve(sql);

		expect(columns[0].sources).toEqual([
			{ table: 'shop.orders', column: 'amount', transform: 'derive' },
			{ table: 'shop.lost', column: 'moment', transform: 'derive' },
		]);
		expect(gaps).toEqual([{ kind: 'missing-table', name: 'shop.lost' }]);
	});

	test('an argument may stand in an alias if nothing else has its name', () => {
		const sql = "WITH t = 'a' AS isFirst SELECT arrayFilter(t -> isFirst, tags) AS a FROM events";

		expect(describeColumns(sql)).toEqual(['a: derive events.tags']);
		expect(describeGaps(sql)).toEqual([]);
	});

	test('a lambda that calls itself ends', () => {
		expect(resolve('WITH x -> f(x) + 1 AS f SELECT f(amount) AS a FROM orders').columns[0].sources).toEqual([
			{ table: 'shop.orders', column: 'amount', transform: 'derive' },
		]);
	});

	test('the only table without known columns owns an unknown name', () => {
		const { columns, gaps }: QueryLineage = resolve("SELECT a, _file FROM url('https://example.com')");

		expect(gaps).toEqual([]);
		expect(columns.map(({ sources }) => sources)).toMatchObject([
			[{ table: 'url()', column: 'a', transform: 'copy' }],
			[{ table: 'url()', column: '_file', transform: 'copy' }],
		]);
	});

	test('the columns of table functions are returned for each call', () => {
		const sql =
			"SELECT a.id, b.x + b.y AS s FROM url(1) AS a JOIN url(2) AS b ON a.id = b.id WHERE a.z IN (SELECT k FROM s3(3, 'CSV', 'k String, unused String'))";

		expect(
			resolve(sql).outsideReads.map(
				({ call, columns }) => `${textOf(sql, call).slice(0, 6)}: ${[...(columns ?? [])].join(', ')}`,
			),
		).toEqual(['url(1): id, z', 'url(2): x, y, id', 's3(3, : k']);
	});

	test('what is known is returned too', () => {
		expect(resolve('SELECT id + unknown AS a FROM orders').columns[0].sources).toEqual([
			{ table: 'shop.orders', column: 'id', transform: 'derive' },
		]);
	});
});

describe('explanations of the names in an expression', () => {
	const explainLast = (sql: string): string[] =>
		(resolve(sql).columns.at(-1)?.explanations ?? []).map(
			({ name, range, clause }) => `${name} = ${clause ? `${clause} ` : ''}${textOf(sql, range)}`,
		);

	it.each<[string, string[]]>([
		['SELECT o.amount * 2 FROM orders AS o', []],
		['SELECT sum(amount) AS amount FROM orders', []],
		['SELECT (amount * 2 AS a) + a FROM orders', []],
		['SELECT id AS a, arrayMap(a -> a + 1, prices) FROM events', []],
		['SELECT amount * 2 AS a, a + 1 AS b, b * a FROM orders', ['b = a + 1', 'a = amount * 2']],
		['SELECT lower(status) AS status, concat(status, id) FROM orders', ['status = lower(status)']],
		['SELECT a + 1 AS b, b + 1 AS a FROM orders', ['b = a + 1']],
		['WITH amount / 100 AS price SELECT price FROM orders', ['price = amount / 100']],
		['WITH x -> x * 2 AS f SELECT f(amount) FROM orders', ['f = x -> x * 2']],
		['SELECT tag FROM events ARRAY JOIN tags AS tag', ['tag = ARRAY JOIN tags']],
		['SELECT lower(tags) FROM events ARRAY JOIN tags', []],
		[
			'SELECT i.sku FROM events ARRAY JOIN payload.list AS p ARRAY JOIN p.items AS i',
			['i = ARRAY JOIN p.items', 'p = ARRAY JOIN payload.list'],
		],
		['SELECT rank() OVER w FROM orders WINDOW w AS (ORDER BY amount)', ['w = (ORDER BY amount)']],
		[
			'WITH amount * 2 AS step SELECT id FROM orders ORDER BY id WITH FILL INTERPOLATE (id AS id + step)',
			['id = INTERPOLATE id + step', 'step = amount * 2'],
		],
		['SELECT t.total + 1 FROM (SELECT sum(amount) AS total FROM orders) AS t', ['t.total = sum(amount)']],
		['WITH t AS (SELECT sum(amount) AS total FROM orders) SELECT total FROM t', ['total = sum(amount)']],
		['SELECT round(amount) FROM (SELECT amount FROM orders)', []],
		[
			'SELECT round(t.total) FROM (SELECT * FROM (SELECT sum(amount) AS total FROM orders)) AS t',
			['total = sum(amount)'],
		],
		['SELECT * FROM (SELECT sum(amount) AS total FROM orders)', ['total = sum(amount)']],
		[
			'WITH t AS (SELECT id + 1 AS n FROM orders) SELECT l.n + r.n FROM t AS l JOIN t AS r ON l.n = r.n',
			['l.n = id + 1', 'r.n = id + 1'],
		],
		['WITH amount * 2 AS a SELECT b FROM (SELECT a + 1 AS b FROM orders)', ['b = a + 1', 'a = amount * 2']],
		['SELECT t.b FROM (SELECT amount * 2 AS a, sum(a) AS b FROM orders) AS t', ['t.b = sum(a)', 'a = amount * 2']],
		[
			'SELECT l.n + r.n FROM (SELECT id, amount + 1 AS n FROM orders) AS l JOIN (SELECT id, lower(name) AS n FROM customers) AS r ON l.id = r.id',
			['l.n = amount + 1', 'r.n = lower(name)'],
		],
		[
			'SELECT lower(k) FROM (SELECT upper(status) AS k FROM orders) AS l RIGHT JOIN (SELECT lower(name) AS k FROM customers) AS r USING (k)',
			['k = lower(name)'],
		],
	])('%s', (sql, expected) => {
		expect(explainLast(sql)).toEqual(expected);
	});

	it.each<[string, string[]]>([
		[
			'SELECT round(x) FROM (SELECT amount * 2 AS x FROM orders UNION ALL SELECT lower(name) FROM customers)',
			['x = amount * 2', 'x = lower(name)'],
		],
		[
			'SELECT x FROM (SELECT id AS x FROM orders UNION ALL (SELECT id + 1 FROM orders UNION ALL SELECT id + 2 FROM orders))',
			['x = id', 'x = id + 1', 'x = id + 2'],
		],
		[
			'SELECT round(amount) FROM (SELECT amount FROM orders UNION ALL SELECT price * 2 FROM (SELECT id + 1 AS price FROM cities))',
			['amount = price * 2', 'price = id + 1'],
		],
		[
			'WITH a + 1 AS b SELECT b FROM (SELECT amount * 2 AS a FROM orders) UNION ALL WITH lower(a) AS b SELECT b FROM (SELECT id * 3 AS a FROM cities)',
			['b = a + 1', 'a = amount * 2', 'b = lower(a)', 'a = id * 3'],
		],
		['SELECT x FROM (SELECT amount * 2 AS x FROM orders EXCEPT SELECT lower(name) FROM customers)', ['x = amount * 2']],
		[
			"WITH RECURSIVE t AS (SELECT id, status AS a FROM orders UNION ALL SELECT id + 1, concat(t.a, '!') FROM t) SELECT a FROM t",
			['a = status', "a = concat(t.a, '!')", 't.a = status', "t.a = concat(t.a, '!')"],
		],
	])('every SELECT of a UNION is explained: %s', (sql, expected) => {
		expect(explainLast(sql)).toEqual(expected);
	});
});

describe('recursive WITH', () => {
	const start = 'WITH RECURSIVE r AS (SELECT id AS a, amount AS b, status AS c FROM orders UNION ALL ';
	const expected: string[] = [
		'a: copy orders.amount copy orders.id copy orders.status',
		'b: copy orders.amount copy orders.status',
		'c: copy orders.status',
	];

	it.each([
		'SELECT b, c, c FROM r',
		'(WITH s AS (SELECT * FROM r) SELECT b, c, c FROM s)',
		'WITH s AS (SELECT * FROM r) SELECT b, c, c FROM s',
		'SELECT b, c, c FROM (WITH s AS (SELECT * FROM r) SELECT * FROM s)',
		'WITH s AS (SELECT * FROM r), t AS (SELECT * FROM s) SELECT b, c, c FROM t',
	])('a value moves through all columns: %s', (recursive) => {
		expect(describeColumns(`${start}${recursive}) SELECT * FROM r`)).toEqual(expected);
	});

	it('an inner WITH filters by everything that reaches the column', () => {
		const recursive = "WITH s AS (SELECT * FROM r) SELECT b, c, c FROM s WHERE a != ''";

		expect(describeInfluences(`${start}${recursive}) SELECT * FROM r`)).toEqual([
			'filter orders.amount',
			'filter orders.id',
			'filter orders.status',
		]);
	});

	it('a value that is computed in one column is computed in the columns that it moves to', () => {
		const sql =
			'WITH RECURSIVE r AS (SELECT id AS a, id AS b, id AS c FROM orders UNION ALL SELECT b, c, c + 1 FROM r) SELECT a FROM r';
		const [{ explanations }] = resolve(sql).columns;

		expect(describeColumns(sql)).toEqual(['a: derive orders.id']);
		expect(explanations.map(({ range }) => textOf(sql, range))).toContain('c + 1');
	});
});

describe('aliases and lambdas', () => {
	it.each<[string, string, string]>([
		[
			'an argument does not hide a column in an alias',
			'SELECT id + 1 AS a, arrayMap(id -> id + a, prices) AS r FROM events',
			'r: derive events.id derive events.prices',
		],
		[
			'also in a lambda inside another one',
			'SELECT id AS a, arrayMap(id -> arrayMap(id -> id + a, prices), tags) AS r FROM events',
			'r: derive events.id derive events.prices derive events.tags',
		],
		[
			'also when one alias uses another',
			'SELECT id AS a, a + 1 AS b, arrayMap(id -> id + b, prices) AS r FROM events',
			'r: derive events.id derive events.prices',
		],
		[
			'also for a part of an alias',
			'SELECT tuple(id, 2) AS a, arrayMap(id -> id + a.1, prices) AS r FROM events',
			'r: derive events.id derive events.prices',
		],
		[
			'an alias inside a lambda sees its arguments',
			'SELECT arrayMap(id -> (id * 2 AS d) + arrayMap(y -> y + d, prices)[1], tags) AS r FROM events',
			'r: derive events.prices derive events.tags',
		],
		[
			'and a column that only an inner lambda hides',
			'SELECT arrayMap(x -> (x + id AS d) + arrayMap(id -> id + d, prices)[1], tags) AS r FROM events',
			'r: derive events.id derive events.prices derive events.tags',
		],
		[
			'an alias inside a lambda wins over the same one outside',
			'SELECT id AS d, arrayMap(x -> (x * 2 AS d) + d, prices) AS r FROM events',
			'r: derive events.prices',
		],
		[
			'and is not visible outside',
			'SELECT arrayMap(x -> (x * 2 AS d), prices) AS r, id AS d, d + 1 AS e FROM events',
			'e: derive events.id',
		],
	])('%s', (_, sql, expected) => {
		expect(describeColumns(sql).at(-1)).toBe(expected);
		expect(describeGaps(sql)).toEqual([]);
	});
});

describe('aliases that are used twice at every level', () => {
	const levels = 40;
	const chain = (first: string, next: (previous: string, index: number) => string): string =>
		[
			`${first} AS x0`,
			...Array.from({ length: levels }, (_, index) => `${next(`x${index}`, index)} AS x${index + 1}`),
		].join(', ');
	const resolveUpTo = (maxSteps: number, sql: string): QueryLineage =>
		resolveQueryColumns(sql, parseSelectQuery(sql)!.value, catalog, databases, maxSteps);

	it.each<[string, string]>([
		[
			'outside of a lambda',
			`WITH ${chain('id', (x) => `${x} + ${x}`)} SELECT arrayMap(v -> v + x${levels}, prices) AS r FROM events`,
		],
		[
			'inside of it',
			`SELECT arrayMap(v -> tuple(${chain('(v + id)', (x) => `(${x} + ${x})`)}), prices) AS r FROM events`,
		],
		[
			'inside and outside, with another argument each time',
			`WITH ${chain('id', (x, index) => `${x} + arrayMap(v${index} -> ${x} + v${index}, prices)`)} SELECT x${levels} AS r FROM events`,
		],
		[
			'as a lambda with a name',
			`WITH ${chain('(v -> v + id)', (x) => `(v -> ${x}(v) + ${x}(v))`)} SELECT x${levels}(prices) AS r FROM events`,
		],
	])('are resolved once: %s', (_, sql) => {
		const { columns, gaps }: QueryLineage = resolveUpTo(1000, sql);

		expect(gaps).toEqual([]);
		expect(
			columns
				.at(-1)!
				.sources.map(({ column }) => column)
				.sort(),
		).toEqual(['id', 'prices']);
	});

	const nest = (first: string, next: (name: string) => string): string =>
		Array.from({ length: levels }).reduce<string>(
			(query, _, index) => `WITH c${index} AS (${query}) ${next(`c${index}`)}`,
			first,
		);
	const unite = (name: string): string => `SELECT id FROM ${name} UNION ALL SELECT id FROM ${name}`;

	it.each<[string, string, (name: string) => string]>([
		['every SELECT of a UNION', 'SELECT id FROM events', unite],
		[
			'FROM and a subquery that returns a value',
			'SELECT id FROM events',
			(name) => `SELECT id + (SELECT max(id) FROM ${name}) AS id FROM ${name}`,
		],
		['a UNION over a table with unknown columns', "SELECT id FROM url('http://a')", unite],
		['a UNION over a query with a virtual column', "SELECT id FROM events WHERE _part = 'a'", unite],
	])('a WITH in a WITH is resolved once, also if it is used in %s', (_, first, next) => {
		const { columns, gaps }: QueryLineage = resolveUpTo(1000, nest(first, next));

		expect(gaps).toEqual([]);
		expect(columns[0].sources.map(({ column }) => column)).toEqual(['id']);
	});

	it.each<[string, string]>([
		['a subquery', `WITH ${chain('id', (x) => `${x} + (SELECT ${x})`)} SELECT x${levels} AS r FROM events`],
		[
			'a lambda with a name in another lambda',
			`WITH ${chain('(v -> v + id)', (x) => `(v -> ${x}(v) + arrayMap(w -> ${x}(w), tags))`)} SELECT x${levels}(prices) AS r FROM events`,
		],
		[
			'a WITH in a WITH that uses an alias from the first one',
			nest(
				'SELECT * FROM events WHERE id > least',
				(name) => `SELECT * FROM ${name} UNION ALL SELECT * FROM ${name}`,
			).replace('WITH ', 'WITH 5 AS least, '),
		],
	])('stop at the limit in %s', (_, sql) => {
		expect(resolveUpTo(1000, sql).gaps).toEqual([{ kind: 'too-complex', name: '1000' }]);
	});

	test('the limit does not touch a query that needs fewer steps', () => {
		const sql = 'SELECT id + 1 AS r FROM events';

		expect(resolveUpTo(4, sql)).toEqual(resolve(sql));
		expect(resolveUpTo(3, sql).gaps).toEqual([{ kind: 'too-complex', name: '3' }]);
	});

	it.each(['SELECT * FROM cities UNION ALL SELECT * FROM cities', 'FROM cities UNION ALL FROM cities'])(
		'every SELECT and every column of an asterisk is a step: %s',
		(sql) => {
			expect(resolveUpTo(6, sql)).toEqual(resolve(sql));
			expect(resolveUpTo(5, sql).gaps).toEqual([{ kind: 'too-complex', name: '5' }]);
		},
	);

	it.each<[string, (name: string) => string]>([
		['a JOIN with USING', (name) => `SELECT * FROM ${name} AS a JOIN ${name} AS b USING (id)`],
		['a JOIN with ON', (name) => `SELECT * FROM ${name} AS a JOIN ${name} AS b ON a.id = b.id`],
		['the columns of each table', (name) => `SELECT a.*, b.* FROM ${name} AS a JOIN ${name} AS b USING (id)`],
		['two asterisks', (name) => `SELECT *, * FROM ${name}`],
		['two patterns', (name) => `SELECT COLUMNS('.'), COLUMNS('.') FROM ${name}`],
		['FROM without SELECT', (name) => `FROM ${name} AS a JOIN ${name} AS b USING (id)`],
	])('the columns of %s stop at the limit before they are built', (_, next) => {
		const names = Array.from({ length: levels }, (_, index) => `, w${index + 1} AS (${next(`w${index}`)})`);
		const sql = `WITH w0 AS (SELECT * FROM events)${names.join('')} SELECT id FROM w${levels}`;

		expect(resolveUpTo(1000, sql).gaps).toEqual([{ kind: 'too-complex', name: '1000' }]);
	});

	it.each<[string, number, string]>([
		['a column of the table outside', 6, 'SELECT (SELECT max(city) FROM (SELECT * FROM customers)) AS x FROM cities'],
		['a name that was not found', 4, 'SELECT city AS x FROM (SELECT * FROM customers)'],
		['a name in a JOIN', 4, 'SELECT c.city AS x FROM cities AS c JOIN (SELECT * FROM customers) AS j ON j.id = c.id'],
	])('nothing is resolved after the limit, so there is no link or gap for %s', (_, maxSteps, sql) => {
		const { columns, influences, gaps }: QueryLineage = resolveUpTo(maxSteps, sql);

		expect(columns.map(describeColumn)).toEqual(['x:']);
		expect(influences).toEqual([]);
		expect(gaps).toEqual([{ kind: 'too-complex', name: String(maxSteps) }]);
	});

	test('a query that is not too wide keeps all columns', () => {
		const sql = 'SELECT * FROM cities AS a JOIN customers AS b USING (id)';

		expect(describeColumns(sql)).toEqual([
			'id: copy cities.id',
			'city: copy cities.city',
			'name: copy customers.name',
			'b.city: copy customers.city',
		]);
		expect(resolveUpTo(6, sql)).toEqual(resolve(sql));
		expect(resolveUpTo(5, sql).columns).toEqual([]);
	});
});

describe('a function that is passed without an arrow', () => {
	it.each([
		['arrayMap(lower, tags) AS r FROM events', 'r: derive events.tags'],
		['arrayMap(`lower`, tags) AS r FROM events', 'r: derive events.tags'],
		['arrayFold(plus, prices, id) AS r FROM events', 'r: derive events.id derive events.prices'],
		['arrayMap(x -> arrayMap(negate, prices), tags) AS r FROM events', 'r: derive events.prices derive events.tags'],
		['arrayPartialSort(negate, id, prices) AS r FROM events', 'r: derive events.id derive events.prices'],
		['arrayPartialSort(id, prices) AS r FROM events', 'r: derive events.id derive events.prices'],
		['arrayMap(negate | toString, prices) AS r FROM events', 'r: derive events.prices'],
		['arrayMap(plus(_, id) | toString, prices) AS r FROM events', 'r: derive events.id derive events.prices'],
		['arrayMap(_, prices) AS r FROM events', 'r: derive events.prices'],
		[
			'arrayMap(_1.1 + _2 + id, tags, prices) AS r FROM events',
			'r: derive events.id derive events.prices derive events.tags',
		],
		['arrayMap(arrayMap(_ + id, _1), prices) AS r FROM events', 'r: derive events.id derive events.prices'],
		["arrayMap(negate, prices) AS r FROM merge('shop', '^events$')", 'r: derive merge().prices'],
		["arrayPartialSort(n, prices) AS r FROM merge('shop', '^events$')", 'r: derive merge().n derive merge().prices'],
		["arrayMap(_ + n, prices) AS r FROM merge('shop', '^events$')", 'r: derive merge().n derive merge().prices'],
	])('%s', (query, expected) => {
		expect(describeColumns(`SELECT ${query}`)).toEqual([expected]);
	});

	it.each([
		['WITH (x -> x + id) AS lower SELECT arrayMap(lower, prices) AS r FROM events', 'events.id events.prices'],
		['WITH (x -> x + id) AS f SELECT arrayMap(f | toString, prices) AS r FROM events', 'events.id events.prices'],
		['SELECT arrayMap(negate, tags) AS r FROM codes', 'codes.negate codes.tags'],
		['SELECT arrayMap(plus(_1, 1), tags) AS r FROM codes', 'codes._1 codes.tags'],
	])('an alias or a column with this name comes first: %s', (sql, expected) => {
		expect(describeColumns(sql)).toEqual([`r: ${expected.replace(/\S+/g, 'derive $&')}`]);
	});

	it.each([
		['length(lower)', 'unresolved-name lower'],
		['arraySum(lower)', 'unresolved-name lower'],
		['arrayPartialSort(lower, prices)', 'unresolved-name lower'],
		['arrayMap(lower, missing)', 'unresolved-name missing'],
		['arrayMap(plus(_, missing), prices)', 'unresolved-name missing'],
	])('other unknown names are still a gap: %s', (item, expected) => {
		expect(describeGaps(`SELECT ${item} FROM events`)).toEqual([expected]);
	});

	it('only chooses in a filter', () => {
		const { columns } = resolve('SELECT arrayFilter(greater(_, id), prices) AS r FROM events');

		expect(columns[0].sources).toEqual([
			{ table: 'shop.events', column: 'prices', transform: 'derive' },
			{ table: 'shop.events', column: 'id', transform: 'derive', onlyChooses: true },
		]);
	});
});

describe('an unknown name that is an argument in one place', () => {
	it.each<[string, string, string[]]>([
		['is a gap in another place', 'arrayFilter(t -> isFirst, tags) AS a, isFirst AS b', ['unresolved-name t']],
		['in any order', 'isFirst AS b, arrayFilter(t -> isFirst, tags) AS a', ['unresolved-name t']],
		[
			'also in a lambda with another argument',
			'arrayFilter(t -> isFirst, tags) AS a, arrayFilter(x -> isFirst, tags) AS b',
			['unresolved-name t'],
		],
		[
			'but not where it is an argument too',
			'arrayFilter(t -> isFirst, tags) AS a, arrayMap(t -> isFirst, tags) AS b',
			[],
		],
	])('%s', (_, items, expected) => {
		expect(describeGaps(`WITH t = 'a' AS isFirst SELECT ${items} FROM events`)).toEqual(expected);
	});
});

test('a condition in a recursive query is explained by all its SELECTs', () => {
	const sql =
		'WITH RECURSIVE t AS (SELECT amount AS n FROM orders UNION ALL SELECT t.n + 1 FROM t WHERE t.n < 9) SELECT n FROM t';
	const { conditions } = resolve(sql).influences[0];

	expect(conditions).toHaveLength(1);
	expect(conditions[0].explanations.map(({ name, range }) => `${name} = ${textOf(sql, range)}`)).toEqual([
		't.n = amount',
		't.n = t.n + 1',
	]);
});

describe('expressions of a column', () => {
	it.each<[string, string[]]>([
		['SELECT amount AS a FROM orders', ['amount']],
		['SELECT * FROM (SELECT amount * 2 AS a FROM orders)', []],
		['SELECT amount AS a FROM orders UNION ALL SELECT lower(name) FROM customers', ['amount', 'lower(name)']],
		[
			'SELECT id FROM orders UNION ALL (SELECT id + 1 FROM orders UNION DISTINCT SELECT id + 2 FROM orders)',
			['id', 'id + 1', 'id + 2'],
		],
		['SELECT amount AS a FROM orders EXCEPT SELECT lower(name) FROM customers', ['amount']],
		['SELECT * FROM cities UNION ALL SELECT id, lower(name) FROM customers', ['lower(name)']],
	])('%s', (sql, expected) => {
		expect(
			resolve(sql)
				.columns.at(-1)
				?.expressions.map(({ expression }) => textOf(sql, expression)),
		).toEqual(expected);
	});

	it.each([
		['SELECT amount * 2 AS a FROM orders ORDER BY 1', 'amount * 2'],
		['FROM (SELECT amount AS a FROM orders UNION ALL SELECT id FROM cities) ORDER BY 1', '1'],
	])('a position in ORDER BY shows the expression if there is only one: %s', (sql, expected) => {
		const ranges = resolve(sql).influences.flatMap(({ conditions }) => conditions.map(({ range }) => range!));

		expect([...new Set(ranges.map((range) => textOf(sql, range)))]).toEqual([expected]);
	});
});

describe('places of the explained names in an expression', () => {
	const markLast = (sql: string): string[] =>
		(resolve(sql).columns.at(-1)?.expressions[0].nameUses ?? []).map(
			({ range, explanations }) =>
				`${sql.slice(range.start - 2, range.start)}[${textOf(sql, range)}] ${explanations.map(({ name }) => name).join(' ')}`,
		);

	it.each<[string, string[]]>([
		['SELECT (o.amount) FROM orders AS o', []],
		['SELECT amount * 2 AS a, a + 1 AS b, (b * a) FROM orders', [' ([b] b a', '* [a] a']],
		['SELECT (i.sku.x) FROM events ARRAY JOIN payload.list AS p ARRAY JOIN p.items AS i', [' ([i] i p']],
		['SELECT p, (arrayMap(p -> p.x, p)) FROM events ARRAY JOIN tags AS p', [', [p] p']],
		['SELECT (t.total + 1) FROM (SELECT sum(amount) AS total FROM orders) AS t', [' ([t.total] t.total']],
		['SELECT (t.data.x) FROM (SELECT concat(payload) AS data FROM events) AS t', [' ([t.data] t.data']],
		['WITH x -> x * 2 AS f SELECT (f(amount)) FROM orders', [' ([f] f']],
		['SELECT (rank() OVER w) FROM orders WINDOW w AS (ORDER BY amount)', ['R [w] w']],
		['SELECT (amount * 2 AS a) + a FROM orders', []],
		['SELECT id + 1 AS i, i + 1 AS a, (arrayMap(i -> i + a, prices)) FROM events', ['+ [a] a i']],
	])('%s', (sql, expected) => {
		expect(markLast(sql)).toEqual(expected);
	});
});
