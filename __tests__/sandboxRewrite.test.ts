import {
	composeColumnList,
	composeLocalEngine as composeEngine,
	renameInLoadedTable,
	renameTables,
	rewriteDictionary,
	type RenamedSql,
	type RenameOptions,
} from '../app/sandbox/rewrite';
import { readDefinition, type LoadingQuery, type ObjectDefinition } from '../app/schema/definition';
import type { TableEntry } from '../app/schema/SchemaModel';
import { findMentionedNames, findQueryNames } from '../app/schema/names';
import { parseSelectQuery, quoteIdentifier, quoteString, type CreateStatement } from '../app/schema/parser';
import { addDefaultDatabase } from '../app/schema/references';
import { resolveSourceNames, type SourceNames } from '../app/schema/setNames';

const optionsFor = (names: string[]): RenameOptions => ({
	renames: new Map(names.map((name) => [name, { database: 'box', table: `copy_${name.replace('.', ':')}` }])),
	database: 'shop',
	joinGetDatabases: ['shop'],
	calls: [],
});

const define = (createCommand: string): ObjectDefinition => readDefinition({ database: 'shop', createCommand });

const rename = (sql: string, names: string[]): RenamedSql =>
	renameTables({ sql, names: findQueryNames(parseSelectQuery(sql)!.value) }, optionsFor(names));

const extractColumnList = (createCommand: string): string | null =>
	composeColumnList(createCommand, define(createCommand), optionsFor([]), () => null)?.sql ?? null;

const composeLocalEngine = (engineFull: string, settings: Record<string, string>): string => {
	const createCommand = `CREATE TABLE shop.t (id UInt64) ENGINE = ${engineFull}`;

	return composeEngine({ engine: '', createCommand }, define(createCommand), optionsFor([]), settings).sql;
};

const sqlOf = (sql: string, names: string[]): string => rename(sql, names).sql;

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

	test.each([
		['shop.orders.*', '`orders`.*'],
		['shop.orders.t.*', '`orders`.t.*'],
		['shop.orders.ip.*', '`orders`.ip.*'],
		['(shop.orders.t).*', '(`orders`.t).*'],
		["shop.orders.t.COLUMNS('a')", "`orders`.t.COLUMNS('a')"],
	])('drops the database before a matcher once: %s', (selected, expected) => {
		expect(sqlOf(`SELECT ${selected} FROM shop.orders`, ['shop.orders'])).toBe(
			`SELECT ${expected} FROM \`box\`.\`copy_shop:orders\` AS \`orders\``,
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

	test('does not take a number after IN for a table', () => {
		expect(rename('SELECT 1 FROM shop.a AS s WHERE 1 IN (1.5)', []).references).toHaveLength(1);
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

	test.each([
		['loop(shop.a)', "loop('box', 'copy_shop:a')", ['loop']],
		["loop('shop', 'a')", "loop('box', 'copy_shop:a')", ['loop']],
		['loop(loop(shop.a))', "loop(loop('box', 'copy_shop:a'))", ['loop', 'loop']],
		["loop(dictionary('shop.a'))", "loop(dictionary('box.copy_shop:a'))", ['loop', 'dictionary']],
		["mergeTreeIndex('shop', 'a')", "mergeTreeIndex('box', 'copy_shop:a')", ['mergeTreeIndex']],
	])('renames the table of a function: %s', (call, expected, functions) => {
		const { sql, references, tableFunctions } = rename(`SELECT id FROM ${call} LIMIT 1`, ['shop.a']);

		expect(sql).toBe(`SELECT id FROM ${expected} LIMIT 1`);
		expect(references).toEqual(['shop.a']);
		expect(tableFunctions).toEqual([...new Set(functions)]);
	});

	test('reports a function inside of another one', () => {
		expect(rename("SELECT * FROM loop(s3('http://host/'))", []).tableFunctions).toEqual(['loop', 's3']);
	});

	test('renames an alias of a dictionary where it is used, and keeps the string', () => {
		const { sql, references } = rename("SELECT 'shop.d' AS n, dictGet(n, 'name', id), joinGet(n, 'v', id)", ['shop.d']);

		expect(sql).toBe(
			"SELECT 'shop.d' AS n, dictGet('box.copy_shop:d', 'name', id), joinGet('box.copy_shop:d', 'v', id)",
		);
		expect(references).toEqual(['shop.d']);
	});

	test('reports computed names', () => {
		const sql =
			"WITH concat('shop', '.d') AS n SELECT dictGet(n, 'a', 1), dictHas('shop' || '.d', 1) FROM dictionary(lower('D'))";

		expect(rename(sql, ['shop.d']).computedNames).toEqual(['n', "'shop' || '.d'", "lower('D')"]);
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

	test.each([
		['last in the select list', 'SELECT id, join FROM shop.a'],
		['the only selected one', 'SELECT join FROM shop.a'],
		['before a join', 'SELECT id, join FROM shop.a AS a INNER JOIN shop.b AS b ON a.id = b.id'],
		['in the first part of a union', 'SELECT join FROM shop.a UNION ALL SELECT id FROM shop.b'],
		['in a subquery', 'SELECT x FROM (SELECT join AS x FROM shop.a)'],
		['after DISTINCT', 'SELECT DISTINCT join FROM shop.a'],
		['compared after WHERE', 'SELECT id FROM shop.a WHERE join IN (SELECT id FROM shop.b) ORDER BY join ASC'],
	])('takes a column named join that is %s for a column', (_, sql) => {
		const { references, tableFunctions } = rename(sql, []);

		expect(references).toEqual(sql.match(/shop\.\w/g));
		expect(tableFunctions).toEqual([]);
	});

	test.each([
		['USING', 'SELECT 1 FROM shop.a AS a INNER JOIN shop.b AS b USING id INNER JOIN shop.c AS c USING id'],
		[
			'a function named like a clause',
			"SELECT 1 FROM shop.a AS a INNER JOIN shop.b AS b ON a.x = format('{}', b.x) INNER JOIN shop.c AS c ON 1",
		],
		['parentheses', 'SELECT 1 FROM (shop.a AS a INNER JOIN shop.b AS b ON 1) INNER JOIN shop.c AS c ON 1'],
		['ARRAY JOIN', 'SELECT 1 FROM shop.a AS a ARRAY JOIN a.p AS p INNER JOIN shop.b AS b ON 1, shop.c AS c'],
		['a FROM that opens the query', 'FROM shop.a AS a INNER JOIN shop.b AS b ON 1 INNER JOIN shop.c AS c ON 1'],
	])('finds a joined table after %s', (_, sql) => {
		expect(rename(sql, []).references).toEqual(expect.arrayContaining(['shop.b', 'shop.c']));
	});

	test.each([
		'in',
		'notIn',
		'nullIn',
		'notNullIn',
		'globalIn',
		'globalNotIn',
		'globalNullIn',
		'globalNotNullIn',
		'inIgnoreSet',
	])('renames the table of %s() written as a function', (name) => {
		const sql = `SELECT ${name}(a.x, shop.s) FROM shop.a AS a`;

		expect(sqlOf(sql, ['shop.s'])).toBe(`SELECT ${name}(a.x, \`box\`.\`copy_shop:s\`) FROM shop.a AS a`);
		expect(rename(sql, []).references).toEqual(['shop.s', 'shop.a']);
	});

	test.each(["'j'", 'j', '`j`'])('reads the table that joinGet names as %s in the database of the object', (name) => {
		const sql = `SELECT joinGet(${name}, 'v', id) FROM crm.a AS a`;

		expect(rename(sql, []).references).toEqual(['shop.j', 'crm.a']);
		expect(sqlOf(sql, ['shop.j'])).toBe("SELECT joinGet('box.copy_shop:j', 'v', id) FROM crm.a AS a");
	});

	test.each([
		['before SELECT', 'FROM shop.t SELECT id'],
		['without SELECT', 'FROM shop.t'],
		['after WITH', 'WITH 1 AS x FROM shop.t SELECT x'],
		['after WITH and without SELECT', 'WITH 1 AS x FROM shop.t'],
		['in a subquery', 'SELECT id FROM (FROM shop.t SELECT id)'],
		['in a union', 'SELECT 1 UNION ALL FROM shop.t SELECT id'],
		['in a comma list', 'FROM shop.a AS a, shop.t SELECT a.id'],
	])('renames a table of a FROM that stands %s', (_, sql) => {
		const { sql: renamed, references } = rename(sql, ['shop.t']);

		expect(references).toContain('shop.t');
		expect(renamed).toContain('`box`.`copy_shop:t` AS `t`');
	});

	test('takes a column named join of a query that starts with FROM for a column', () => {
		expect(rename('FROM shop.a SELECT id, join', []).references).toEqual(['shop.a']);
	});

	test.each([
		'extract(day FROM a.d)',
		'substring(a.s FROM a.n)',
		"trim(BOTH ' ' FROM a.s)",
		"OVERLAY(a.s PLACING 'x' FROM a.n)",
	])('does not take the operand of %s for a table', (expression) => {
		expect(rename(`SELECT ${expression} FROM shop.a AS a`, []).references).toEqual(['shop.a']);
	});

	test('renames the table of a subquery inside extract()', () => {
		const sql = 'SELECT extract(day FROM (SELECT max(d) FROM shop.t)) FROM shop.a AS a';

		expect(rename(sql, []).references).toEqual(['shop.t', 'shop.a']);
	});

	test.each([
		['a block comment', "SELECT id FROM /* it's here */ shop.t"],
		['a nested block comment', 'SELECT id FROM /* a /* b */ c */ shop.t'],
		['a comment with dashes', "SELECT id FROM -- it's here\nshop.t"],
		['a comment with slashes', 'SELECT id FROM // here\n shop.t'],
		['a comment with a hash and a space', 'SELECT id FROM # here\n shop.t'],
		['a comment with a hash and a bang', 'SELECT id FROM #!here\n shop.t'],
		['a comment before the query', '/* source */ FROM shop.t SELECT id'],
	])('finds a table after %s', (_, sql) => {
		const { sql: renamed, references } = rename(sql, ['shop.t']);

		expect(references).toEqual(['shop.t']);
		expect(renamed).toContain(sql.slice(0, 12));
		expect(renamed).toContain('`box`.`copy_shop:t` AS `t`');
	});

	test.each([
		["a string that looks like a comment's start", "SELECT '/*' AS x FROM shop.t"],
		['a string with dashes', "SELECT '--' AS x FROM shop.t"],
		['a heredoc', 'SELECT $a$ /* $a$ AS x FROM shop.t'],
		['a quoted name', 'SELECT `//` FROM shop.t'],
	])('does not take %s for a comment', (_, sql) => {
		expect(rename(sql, []).references).toEqual(['shop.t']);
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
		["ReplicatedMergeTree('/path/{shard}', '{replica}') ORDER BY id", 'MergeTree ORDER BY id'],
		["ReplicatedReplacingMergeTree('/p', '{replica}', ver) ORDER BY id", 'ReplacingMergeTree(ver) ORDER BY id'],
		['ReplicatedMergeTree ORDER BY id', 'MergeTree ORDER BY id'],
		["SharedSummingMergeTree('/p', '{replica}', (a, b)) ORDER BY id", 'SummingMergeTree((a, b)) ORDER BY id'],
		['CollapsingMergeTree(sign) ORDER BY id', 'CollapsingMergeTree(sign) ORDER BY id'],
		['`Null`', 'Null'],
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
	const rewrite = (layout: string): string => {
		const createCommand = `CREATE DICTIONARY shop.d (\`id\` UInt64 EXPRESSION id + 1, \`source\` String, \`both\` UInt64 DEFAULT 1 EXPRESSION 'id' HIERARCHICAL) PRIMARY KEY id SOURCE(POSTGRESQL(HOST 'pg' PASSWORD '[HIDDEN]')) LIFETIME(MIN 1 MAX 5) LAYOUT(${layout}) COMMENT 'SOURCE(x)'`;
		const { statement, names } = define(createCommand);

		return rewriteDictionary(createCommand, { statement: statement as CreateStatement, names }, optionsFor([]), {
			name: '`box`.`d`',
			source: 'NEW()',
			expressions: new Map([['both', 'id + 2']]),
		}).sql;
	};

	test('replaces the name, the source, the lifetime and the expressions', () => {
		expect(rewrite('HASHED()')).toBe(
			"CREATE DICTIONARY `box`.`d` (`id` UInt64 , `source` String, `both` UInt64 DEFAULT 1 EXPRESSION 'id + 2' HIERARCHICAL) PRIMARY KEY id SOURCE(NEW()) LIFETIME(0) LAYOUT(HASHED()) COMMENT 'SOURCE(x)'",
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

describe('names that a query mentions', () => {
	test('include plain and nested names outside of strings', () => {
		const sql = "SELECT _topic, _headers.name, '_offset' FROM shop.q";

		const names: Set<string> = findMentionedNames(parseSelectQuery(sql)!.value);

		expect(['_topic', '_headers.name', '_offset'].map((name) => names.has(name))).toEqual([true, true, false]);
	});
});

describe('the source of a dictionary', () => {
	const feed = '`box`.`copy_default:feed`';
	const quotedFeed = "'box.copy_default:feed'";
	const renameSource = (parameter: 'QUERY' | 'WHERE', text: string): RenamedSql => {
		const table: string = parameter === 'WHERE' ? "DB 'shop' TABLE 'a' " : '';
		const definition: ObjectDefinition = define(
			`CREATE DICTIONARY shop.dict (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(${table}${parameter} ${quoteString(text)}))`,
		);
		const columns: Record<string, string[]> = { 'shop.a': ['id', 'ids'], 'default.feed': ['id'] };
		const { names, tableMentions }: SourceNames = resolveSourceNames(
			{ definition } as TableEntry,
			(name) => columns[name]?.map((column) => ({ name: column, computedKind: null })) ?? null,
		);

		const { text: sql, condition } = definition.loading?.query as LoadingQuery;
		const named = { sql, names: addDefaultDatabase(names) };
		const options: RenameOptions = {
			...optionsFor(['default.feed', 'shop.a']),
			database: 'default',
			joinGetDatabases: ['default'],
		};

		return condition
			? renameInLoadedTable({ ...named, range: condition }, options, tableMentions, {
					database: 'box',
					table: 'copy_shop:a',
				})
			: renameTables(named, options);
	};

	test.each([
		['after FROM', 'SELECT id FROM feed', `SELECT id FROM ${feed} AS \`feed\``],
		['with an alias', 'SELECT f.id FROM feed AS f', `SELECT f.id FROM ${feed} AS f`],
		[
			'before a column',
			'SELECT feed.id, default.feed.id FROM feed',
			`SELECT feed.id, \`feed\`.id FROM ${feed} AS \`feed\``,
		],
		['in a comma list', 'SELECT 1 FROM numbers(3), feed', `SELECT 1 FROM numbers(3), ${feed} AS \`feed\``],
		['after IN', 'SELECT 1 AS id WHERE id IN (feed)', `SELECT 1 AS id WHERE id IN (${feed})`],
		['in in()', 'SELECT in(1, feed)', `SELECT in(1, ${feed})`],
		['in dictGet()', "SELECT dictGet('feed', 'v', 1)", `SELECT dictGet(${quotedFeed}, 'v', 1)`],
		['in dictGet() without quotes', "SELECT dictGet(feed, 'v', 1)", `SELECT dictGet(${quotedFeed}, 'v', 1)`],
		['in joinGet()', "SELECT joinGet(feed, 'v', 1)", `SELECT joinGet(${quotedFeed}, 'v', 1)`],
		['in dictionary()', "SELECT id FROM dictionary('feed')", `SELECT id FROM dictionary(${quotedFeed})`],
		[
			'in a query of the same name',
			'WITH feed AS (SELECT id FROM feed) SELECT 1',
			`WITH feed AS (SELECT id FROM ${feed} AS \`feed\`) SELECT 1`,
		],
	])('a name without a database is in the default database: %s', (_, query, expected) => {
		expect(renameSource('QUERY', query)).toMatchObject({ sql: expected, references: ['default.feed'] });
	});

	test.each([
		['QUERY', 'SELECT id FROM shop.a WHERE id IN ids', ['shop.a']],
		['QUERY', 'SELECT id FROM feed AS f JOIN shop.a AS a USING id WHERE id IN ids', ['default.feed', 'shop.a']],
		['QUERY', 'SELECT 1 FROM feed WHERE 1 IN feed.id', ['default.feed']],
		['QUERY', 'WITH [1] AS list SELECT id FROM feed WHERE id IN list', ['default.feed']],
		['QUERY', 'WITH list AS (SELECT 1) SELECT id FROM feed WHERE id IN list', ['default.feed']],
		['WHERE', 'id IN ids', []],
		['QUERY', 'SELECT 1 FROM feed WHERE 1 IN feed', ['default.feed']],
	] as const)('a column, an alias or a common table is not a table: %s %s', (parameter, text, references) => {
		const renamed: RenamedSql = renameSource(parameter, text);

		expect(renamed.references).toEqual(references);
		expect(renamed.sql.split(' IN ')[1]).toBe(text.split(' IN ')[1]);
	});

	test.each([
		['QUERY', 'SELECT id FROM (SELECT id FROM shop.a) WHERE id IN ids'],
		['QUERY', 'SELECT id FROM shop.a WHERE id IN (SELECT id FROM feed WHERE id IN ids)'],
		['QUERY', 'SELECT id FROM shop.unknown WHERE id IN ids'],
		['QUERY', 'SELECT id FROM feed WHERE id IN ids UNION ALL SELECT n FROM (SELECT 5 AS ids, 1 AS n)'],
		[
			'QUERY',
			'SELECT id FROM feed AS ids WHERE id IN (SELECT id FROM shop.a AS a WHERE id IN (SELECT 1 WHERE 1 IN ids))',
		],
		['WHERE', 'id IN (SELECT id FROM feed WHERE id IN ids)'],
	] as const)('a name that this SELECT does not have is a table: %s %s', (parameter, text) => {
		expect(renameSource(parameter, text).references).toContain('default.ids');
	});

	const copy = '`box`.`copy_shop:a`';

	test.each([
		['a.id > 1', `${copy}.id > 1`],
		['shop.a.id > 1 AND id < 9', `${copy}.id > 1 AND id < 9`],
		['`shop`.`a`.`id` > 1', `${copy}.\`id\` > 1`],
		['1 IN a.ids', `1 IN ${copy}.ids`],
		['id IN a', `id IN ${copy}`],
		['a.unknown = 1', `${copy}.unknown = 1`],
		['arrayExists(x -> x = a.id, [2])', `arrayExists(x -> x = ${copy}.id, [2])`],
		['arrayExists(id -> id = a.id, [2])', `arrayExists(id -> id = ${copy}.id, [2])`],
		['(1 AS id) = a.id', `(1 AS id) = ${copy}.id`],
		[
			'exists(SELECT 1 FROM feed WHERE feed.id = a.id)',
			`exists(SELECT 1 FROM ${feed} AS \`feed\` WHERE feed.id = ${copy}.id)`,
		],
		['shop.a.id IN (SELECT shop.a.id FROM shop.a)', `${copy}.id IN (SELECT \`a\`.id FROM ${copy} AS \`a\`)`],
	])('the name of the table in a condition becomes the name of the copy: %s', (condition, expected) => {
		expect(renameSource('WHERE', condition).sql).toBe(expected);
	});

	test.each([
		'arrayExists(a -> a.id = 5, [tuple(5)])',
		'(tuple(1) AS a).1 = 1 AND a.1 = 1',
		'id IN (SELECT a.id FROM feed AS a)',
	])('a lambda argument, an alias and another table of that name stay: %s', (condition) => {
		expect(renameSource('WHERE', condition).sql).toBe(condition.replace('FROM feed', `FROM ${feed}`));
	});
});
