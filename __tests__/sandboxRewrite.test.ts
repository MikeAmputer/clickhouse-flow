import {
	composeLocalEngine,
	extractColumnList,
	mentionsName,
	quoteIdentifier,
	quoteString,
	renameTables,
	rewriteDictionary,
	type RenamedSql,
} from '../app/sandbox/rewrite';

const rename = (sql: string, names: string[], columns: string[] = []): RenamedSql =>
	renameTables(sql, {
		renames: new Map(names.map((name) => [name, { database: 'box', table: `copy_${name.replace('.', ':')}` }])),
		defaultDatabase: 'shop',
		columnNames: new Set(columns),
	});

const sqlOf = (sql: string, names: string[], columns: string[] = []): string => rename(sql, names, columns).sql;

describe('renameTables', () => {
	test('keeps the table name as an alias, so that qualified columns still resolve', () => {
		expect(sqlOf('SELECT orders.id FROM shop.orders WHERE orders.id > 1', ['shop.orders'])).toBe(
			'SELECT orders.id FROM `box`.`copy_shop:orders` AS `orders` WHERE orders.id > 1',
		);
	});

	test('keeps an existing alias', () => {
		expect(sqlOf('SELECT o.id FROM shop.orders AS o FINAL', ['shop.orders'])).toBe(
			'SELECT o.id FROM `box`.`copy_shop:orders` AS o FINAL',
		);
	});

	test('drops the database of a column qualified by database and table', () => {
		expect(sqlOf('SELECT shop.orders.id FROM shop.orders', ['shop.orders'])).toBe(
			'SELECT `orders`.id FROM `box`.`copy_shop:orders` AS `orders`',
		);
	});

	test('reads quoted names', () => {
		expect(sqlOf('SELECT 1 FROM shop.`odd name-1`', ['shop.odd name-1'])).toBe(
			'SELECT 1 FROM `box`.`copy_shop:odd name-1` AS `odd name-1`',
		);
	});

	test('renames joins, comma joins and subqueries of several databases', () => {
		const sql =
			'SELECT * FROM shop.a AS a, crm.b AS b FINAL, (SELECT id FROM shop.c UNION ALL SELECT id FROM crm.d) AS q ' +
			'LEFT JOIN shop.e ON e.id = a.id WHERE a.id IN (SELECT id FROM shop.f)';
		const { sql: renamed, references } = rename(sql, ['shop.a', 'crm.b', 'shop.c', 'crm.d', 'shop.e', 'shop.f']);

		expect(references).toEqual(['shop.a', 'crm.b', 'shop.c', 'crm.d', 'shop.e', 'shop.f']);
		expect(renamed).toBe(
			'SELECT * FROM `box`.`copy_shop:a` AS a, `box`.`copy_crm:b` AS b FINAL, ' +
				'(SELECT id FROM `box`.`copy_shop:c` AS `c` UNION ALL SELECT id FROM `box`.`copy_crm:d` AS `d`) AS q ' +
				'LEFT JOIN `box`.`copy_shop:e` AS `e` ON e.id = a.id WHERE a.id IN (SELECT id FROM `box`.`copy_shop:f` AS `f`)',
		);
	});

	test('continues a comma list after a join condition', () => {
		expect(rename('SELECT 1 FROM shop.a AS a INNER JOIN shop.b AS b ON a.x = b.x, shop.c AS c', []).references).toEqual(
			['shop.a', 'shop.b', 'shop.c'],
		);
	});

	test('does not take array join, select and group lists for tables', () => {
		const sql =
			'SELECT s.x, t.y FROM shop.a AS s ARRAY JOIN s.p AS p, s.q AS q LEFT JOIN shop.b AS t USING (x, y) ' +
			'GROUP BY s.x, t.y ORDER BY s.x ASC, t.y ASC';

		expect(rename(sql, []).references).toEqual(['shop.a', 'shop.b']);
	});

	test('does not take FROM of a comparison or a fill range for a table list', () => {
		const sql = 'SELECT a.x IS DISTINCT FROM a.y FROM shop.a AS a ORDER BY a.x ASC WITH FILL FROM toDate(a.y) TO 5';
		const { references, tableFunctions } = rename(sql, []);

		expect(references).toEqual(['shop.a']);
		expect(tableFunctions).toEqual([]);
	});

	test('leaves common table expressions alone', () => {
		expect(sqlOf('WITH x AS (SELECT id FROM shop.a) SELECT id FROM x', ['shop.a'])).toBe(
			'WITH x AS (SELECT id FROM `box`.`copy_shop:a` AS `a`) SELECT id FROM x',
		);
	});

	test.each([
		['IN (shop.blocked)', 'IN (`box`.`copy_shop:blocked`)'],
		['NOT IN (shop.blocked)', 'NOT IN (`box`.`copy_shop:blocked`)'],
		['GLOBAL IN shop.blocked', 'GLOBAL IN `box`.`copy_shop:blocked`'],
	])('renames a table after %s', (condition, expected) => {
		expect(sqlOf(`SELECT 1 FROM shop.a AS a WHERE a.id ${condition}`, ['shop.blocked'])).toContain(expected);
	});

	test.each([
		['a column of an alias', 'SELECT 1 FROM shop.a AS s WHERE 1 IN (s.ids)', []],
		['a column of a table without an alias', 'SELECT 1 FROM shop.events WHERE 1 IN (events.ids)', []],
		['a field of a nested column', 'SELECT 1 FROM shop.a AS s WHERE 1 IN (tags.ids)', ['tags.ids']],
		['a number', 'SELECT 1 FROM shop.a AS s WHERE 1 IN (1.5)', []],
	])('does not take %s after IN for a table', (_, sql, columns) => {
		expect(rename(sql, [], columns).references).toHaveLength(1);
	});

	test('reports an unknown table after IN', () => {
		expect(rename('SELECT 1 FROM shop.a AS s WHERE 1 IN (crm.ids)', ['shop.a']).references).toEqual([
			'shop.a',
			'crm.ids',
		]);
	});

	test('renames dictionaries and join tables in function arguments', () => {
		const sql =
			"SELECT dictGet('shop.d', 'name', id), dictHas('d', id), joinGet('shop.j', 'v', id), dictGet(shop.d, 'n', 1) " +
			"FROM dictionary('shop.d')";
		const { sql: renamed, references, tableFunctions } = rename(sql, ['shop.d', 'shop.j']);

		expect(renamed).toBe(
			"SELECT dictGet('box.copy_shop:d', 'name', id), dictHas('box.copy_shop:d', id), " +
				"joinGet('box.copy_shop:j', 'v', id), dictGet('box.copy_shop:d', 'n', 1) FROM dictionary('box.copy_shop:d')",
		);
		expect(references).toEqual(['shop.d', 'shop.j']);
		expect(tableFunctions).toEqual(['dictionary']);
	});

	test('ignores names inside other strings', () => {
		const sql = "SELECT 'FROM shop.a' AS text FROM shop.b AS b";

		expect(sqlOf(sql, ['shop.a'])).toBe(sql);
	});

	test('reports table functions', () => {
		const sql = "SELECT 1 FROM shop.a AS a INNER JOIN url('http://host/', 'CSV') AS u ON u.x = toUInt8(a.x)";

		expect(rename(sql, []).tableFunctions).toEqual(['url']);
	});

	test.each([
		['a function', 'SELECT a FROM (SELECT toYear(d) AS a FROM shop.t)', ['shop.t']],
		['a qualified column', 'SELECT a FROM (SELECT x.d AS a FROM shop.t AS x)', ['shop.t']],
		['an expression in parentheses', 'SELECT a FROM (SELECT (toYear(d), x.e) AS a FROM shop.t AS x)', ['shop.t']],
		['a function after DISTINCT', 'SELECT a FROM (SELECT DISTINCT toYear(d) AS a FROM shop.t)', ['shop.t']],
		['a function after WITH', 'SELECT y FROM (WITH toYear(d) AS y, x.e AS e SELECT y FROM shop.t AS x)', ['shop.t']],
		[
			'a subquery after WITH',
			'SELECT y FROM (WITH (SELECT max(d) FROM shop.t) AS y SELECT toYear(y) FROM shop.u)',
			['shop.t', 'shop.u'],
		],
		[
			'functions of a union',
			'SELECT a FROM (SELECT toYear(d) AS a FROM shop.t UNION ALL SELECT toMonth(x.d) AS a FROM shop.u AS x)',
			['shop.t', 'shop.u'],
		],
		[
			'functions of a union in parentheses',
			'SELECT a FROM ((SELECT toYear(d) AS a FROM shop.t) UNION ALL (SELECT toMonth(d) AS a FROM shop.u))',
			['shop.t', 'shop.u'],
		],
		[
			'functions in a comma list',
			'SELECT 1 FROM shop.t AS t, (SELECT toYear(x.d) AS a FROM shop.u AS x) AS q, shop.v AS v',
			['shop.t', 'shop.u', 'shop.v'],
		],
		[
			'a function in a join',
			'SELECT 1 FROM shop.t AS t LEFT JOIN (SELECT toYear(d) AS a FROM shop.u) AS q ON q.a = t.a',
			['shop.t', 'shop.u'],
		],
	])('does not take %s in a subquery for a table', (_, sql, expected) => {
		const { references, tableFunctions } = rename(sql, []);

		expect(references).toEqual(expected);
		expect(tableFunctions).toEqual([]);
	});

	test.each([
		['a subquery', 'SELECT a FROM (SELECT toYear(d) AS a FROM url(x))'],
		['a subquery with WITH', 'SELECT a FROM (WITH toYear(d) AS a SELECT a FROM url(x))'],
		[
			'a common table expression of a subquery',
			'SELECT a FROM (WITH q AS (SELECT toYear(d) AS a FROM url(x)) SELECT a FROM q)',
		],
		['a union', 'SELECT a FROM (SELECT toYear(d) AS a FROM shop.t UNION ALL SELECT toYear(d) AS a FROM url(x))'],
		['a comma list of a subquery', 'SELECT a FROM (SELECT toYear(d) AS a FROM shop.t AS t, url(x) AS u)'],
		['a comma list after a subquery', 'SELECT a FROM (SELECT toYear(d) AS a FROM shop.t) AS q, url(x) AS u'],
		['a join of a subquery', 'SELECT a FROM (SELECT toYear(d) AS a FROM shop.t AS t CROSS JOIN url(x) AS u)'],
		['a nested subquery', 'SELECT a FROM (SELECT toYear(d) AS a FROM (SELECT toDate(e) AS d FROM url(x)))'],
	])('reports a table function in %s', (_, sql) => {
		expect(rename(sql, []).tableFunctions).toEqual(['url']);
	});

	test('renames tables of a subquery that starts with a function or a qualified column', () => {
		const sql =
			'SELECT a FROM (SELECT toYear(d) AS a FROM shop.t UNION ALL SELECT shop.u.d AS a FROM shop.u) AS q, shop.v AS v';

		expect(sqlOf(sql, ['shop.t', 'shop.u', 'shop.v'])).toBe(
			'SELECT a FROM (SELECT toYear(d) AS a FROM `box`.`copy_shop:t` AS `t` ' +
				'UNION ALL SELECT `u`.d AS a FROM `box`.`copy_shop:u` AS `u`) AS q, `box`.`copy_shop:v` AS v',
		);
	});

	test('leaves unknown tables as they are', () => {
		const { sql, references } = rename('SELECT 1 FROM crm.b AS b', ['shop.a']);

		expect(sql).toBe('SELECT 1 FROM crm.b AS b');
		expect(references).toEqual(['crm.b']);
	});
});

describe('extractColumnList', () => {
	test('returns the definitions without expiring columns', () => {
		const list =
			"`id` UInt64, `note` String DEFAULT 'a, b' CODEC(ZSTD(1)) TTL d + toIntervalDay(1), `d` DateTime, INDEX i id TYPE minmax";

		expect(extractColumnList(`CREATE TABLE shop.t (${list}) ENGINE = MergeTree ORDER BY id`)).toBe(
			"`id` UInt64, `note` String DEFAULT 'a, b' CODEC(ZSTD(1)), `d` DateTime, INDEX i id TYPE minmax",
		);
	});

	test('keeps column options after the expiry', () => {
		expect(
			extractColumnList('CREATE TABLE shop.t (`n` String TTL d SETTINGS (a = 1)) ENGINE = MergeTree ORDER BY n'),
		).toBe('`n` String SETTINGS (a = 1)');
	});

	test('a table without a list has none', () => {
		expect(extractColumnList('CREATE TABLE shop.t ENGINE = Alias(shop.b)')).toBeNull();
	});
});

describe('composeLocalEngine', () => {
	test.each([
		["ReplicatedMergeTree('/path/{shard}', '{replica}') ORDER BY id", 'MergeTree() ORDER BY id'],
		["ReplicatedReplacingMergeTree('/p', '{replica}', ver) ORDER BY id", 'ReplacingMergeTree(ver) ORDER BY id'],
		['ReplicatedMergeTree ORDER BY id', 'MergeTree ORDER BY id'],
		["SharedSummingMergeTree('/p', '{replica}', (a, b)) ORDER BY id", 'SummingMergeTree((a, b)) ORDER BY id'],
		['CollapsingMergeTree(sign) ORDER BY id', 'CollapsingMergeTree(sign) ORDER BY id'],
	])('%s becomes a local engine', (engineFull, expected) => {
		expect(composeLocalEngine(engineFull, {})).toBe(expected);
	});

	test('removes the expiry and the storage, and adds settings', () => {
		expect(
			composeLocalEngine(
				"MergeTree PARTITION BY toYYYYMM(d) ORDER BY (id, d) TTL d + toIntervalDay(1) SETTINGS storage_policy = 'hot', index_granularity = 1024, disk = disk(type = s3, path = 'x')",
				{ enable_block_number_column: '1' },
			),
		).toBe(
			'MergeTree PARTITION BY toYYYYMM(d) ORDER BY (id, d) SETTINGS index_granularity = 1024, enable_block_number_column = 1',
		);
	});
});

describe('rewriteDictionary', () => {
	const rewrite = (layout: string): string =>
		rewriteDictionary(
			`CREATE DICTIONARY shop.d (\`id\` UInt64, \`source\` String) PRIMARY KEY id SOURCE(POSTGRESQL(HOST 'pg' PASSWORD '[HIDDEN]')) LIFETIME(MIN 1 MAX 5) LAYOUT(${layout}) COMMENT 'SOURCE(x)'`,
			{ name: '`box`.`d`', source: 'SOURCE(NEW())' },
		);

	test('replaces the name, the source and the lifetime', () => {
		expect(rewrite('HASHED()')).toBe(
			"CREATE DICTIONARY `box`.`d` (`id` UInt64, `source` String) PRIMARY KEY id SOURCE(NEW()) LIFETIME(0) LAYOUT(HASHED()) COMMENT 'SOURCE(x)'",
		);
	});

	test('does not share the cache file of the real dictionary', () => {
		expect(rewrite("COMPLEX_KEY_SSD_CACHE(PATH '/var/cache')")).toContain(
			'LAYOUT(COMPLEX_KEY_CACHE(SIZE_IN_CELLS 1000000))',
		);
	});
});

describe('quoting', () => {
	test('escapes quotes and backslashes', () => {
		expect(quoteIdentifier('a`b\\c')).toBe('`a\\`b\\\\c`');
		expect(quoteString("it's \\ here")).toBe("'it\\'s \\\\ here'");
	});
});

describe('mentionsName', () => {
	test('finds plain and nested names outside of strings', () => {
		const sql = "SELECT _topic, _headers.name, '_offset' FROM shop.q";

		expect(['_topic', '_headers.name', '_offset'].map((name) => mentionsName(sql, name))).toEqual([true, true, false]);
	});
});
