import {
	parseCreate,
	parseCreateFunction,
	parseDataType,
	parseEngineDefinition,
	parseExpressions,
	parseSelectQuery,
	type CreateStatement,
	type DataType,
	type Expression,
	type ListItem,
	type Query,
	type Select,
	type SourceRange,
	type SubqueryExpression,
	type TableElement,
	type TableName,
} from '@/app/schema/parser';

const textOf = (sql: string, range: SourceRange | null | undefined): string | null =>
	range ? sql.slice(range.start, range.end) : null;

const nameOf = ({ database, table }: TableName): string =>
	[database?.text, table.text].filter((part) => part !== undefined).join('.');

function readCreate(sql: string): CreateStatement {
	const parsed = parseCreate(sql);

	expect(parsed?.unreadable).toEqual([]);

	return parsed!.value;
}

function readQuery(sql: string): Query {
	const parsed = parseSelectQuery(sql);

	expect(parsed?.unreadable).toEqual([]);

	return parsed!.value;
}

function readSelect(sql: string): Select {
	return readQuery(sql).selects[0] as Select;
}

function readExpression(sql: string): Expression {
	const parsed = parseExpressions(sql);

	expect(parsed?.unreadable).toEqual([]);
	expect(parsed!.value).toHaveLength(1);

	return parsed!.value[0];
}

function print(expression: Expression): string {
	const alias: string = expression.alias ? ` as ${expression.alias.text}` : '';

	switch (expression.kind) {
		case 'identifier':
			return expression.parts.map(({ text }) => text).join('.') + alias;
		case 'string':
			return `'${expression.value}'${alias}`;
		case 'literal':
			return expression.text + alias;
		case 'function':
			return `${expression.name}(${(expression.arguments ?? []).map(print).join(', ')})${alias}`;
		case 'cast':
			return `cast(${print(expression.value)}, ${printType(expression.type)})${alias}`;
		default:
			return `<${expression.kind}>${alias}`;
	}
}

function printType({ name, arguments: args }: DataType): string {
	const items: string[] = (args ?? []).map((argument) => {
		switch (argument.kind) {
			case 'type':
				return `${argument.name ? `${argument.name.text}: ` : ''}${printType(argument.type)}`;
			case 'value':
				return print(argument.value);
			case 'enum':
				return `${argument.name}=${argument.value}`;
			case 'option':
				return 'option';
		}
	});

	return args ? `${name}(${items.join(', ')})` : name;
}

function printTable(element: TableElement): string {
	if (element.kind === 'array-join') {
		return `array join ${element.expressions.map(print).join(', ')}`;
	}

	const { source, alias, join, conditions }: Extract<TableElement, { kind: 'source' }> = element;
	const name: string = source.kind === 'table' ? nameOf(source) : source.kind === 'tables' ? '<tables>' : print(source);

	return [join, name, alias && `as ${alias.text}`, conditions.length > 0 && `on ${conditions.map(print).join(', ')}`]
		.filter(Boolean)
		.join(' ');
}

const itemNames = (items: ListItem[] | undefined): string[] =>
	(items ?? []).map(({ kind, name }) => `${kind} ${name?.text}`);

describe('expressions', () => {
	it.each([
		['a + b * c', 'plus(a, multiply(b, c))'],
		['(a + b) * c', 'multiply(plus(a, b), c)'],
		['a - b - c', 'minus(minus(a, b), c)'],
		['a OR b AND NOT c = 1', 'or(a, and(b, not(equals(c, 1))))'],
		['a AND b AND c', 'and(a, b, c)'],
		['a BETWEEN 1 AND 2 AND b', 'and(between(a, 1, 2), b)'],
		['a ? b : c', 'if(a, b, c)'],
		['a NOT IN (1, 2)', 'notIn(a, tuple(1, 2))'],
		['a GLOBAL NOT IN db.t', 'globalNotIn(a, db.t)'],
		['a IS NOT NULL', 'isNotNull(a)'],
		['-a.1', 'negate(tupleElement(a, 1))'],
		['a[1].b', "tupleElement(arrayElement(a, 1), 'b')"],
		['a.(1 AS b)', 'tupleElement(a, 1 as b)'],
		['(a AS t).(1 AS b).c', "tupleElement(tupleElement(a as t, 1 as b), 'c')"],
		["a.('x')", "tupleElement(a, 'x')"],
		['x -> x + 1', 'lambda(x, plus(x, 1))'],
		['(x, y) -> x', 'lambda(tuple(x, y), x)'],
		['a::Nullable(String)', 'cast(a, Nullable(String))'],
		['CAST(a AS Array(UInt8))', 'cast(a, Array(UInt8))'],
		["CAST(a, 'UInt8')", "CAST(a, 'UInt8')"],
		['CASE a WHEN 1 THEN 2 ELSE 3 END', 'caseWithExpression(a, 1, 2, 3)'],
		['INTERVAL 1 DAY', 'interval(1)'],
		['extract(DAY FROM d.src)', 'extract(DAY, d.src)'],
		["trim(BOTH ' ' FROM a)", "trim(' ', a)"],
		['EXTRACT(epoch FROM day)', 'EXTRACT(epoch, day)'],
		["extract(day, 'a+')", "extract(day, 'a+')"],
		['dateDiff(day, a, b)', 'dateDiff(day, a, b)'],
		['timestamp_add(SQL_TSI_MONTH, 1, a)', 'timestamp_add(SQL_TSI_MONTH, 1, a)'],
		['position(a || b IN t)', 'position(concat(a, b), t)'],
		['position(a, b IN (1, 2))', 'position(a, in(b, tuple(1, 2)))'],
		['substring(a x FROM 1 FOR 2 y)', 'substring(a as x, 1, 2 as y)'],
		["trim(LEADING 'a' x FROM b y)", "trim('a' as x, b as y)"],
		['position(a x IN b y)', 'position(a as x, b as y)'],
		["CAST(a x, 'UInt8' y)", "CAST(a as x, 'UInt8' as y)"],
		['CASE WHEN a x THEN b AS y ELSE c z END', 'case(a as x, b as y, c as z)'],
		['ARRAY[a, b]', 'array(a, b)'],
		['ARRAY[]', 'array()'],
		['array[f(a, b)]', 'arrayElement(array, f(a, b))'],
		['a AS {x:Identifier}', 'a as {x:Identifier}'],
		['count(DISTINCT a)', 'count(a)'],
		['f(1)(a)', 'f(a)'],
		['interval', 'interval'],
		['a AS b', 'a as b'],
		['()', 'tuple()'],
		['(a,)', 'tuple(a)'],
	])('reads %s', (sql, expected) => {
		expect(print(readExpression(sql))).toBe(expected);
	});

	it.each([
		['EXTRACT(DAY FROM a)', 'literal'],
		['dateAdd(DAY, 1, a)', 'literal'],
		['date_sub(d, 1, a)', 'literal'],
		['timestampDiff(hours, a, b)', 'literal'],
		['dateDiff(`day`, a, b)', 'identifier'],
		['dateAdd(day.x, 1, a)', 'identifier'],
		['toStartOfInterval(day, 1)', 'identifier'],
	])('reads the first argument of %s as %s', (sql, kind) => {
		const call = readExpression(sql);

		expect(call.kind === 'function' && call.arguments?.[0].kind).toBe(kind);
	});

	it('keeps the position of every part', () => {
		const sql = "f( `a b`.c , 'it''s' )";
		const call = readExpression(sql);

		if (call.kind !== 'function') {
			throw new Error('Not a function');
		}

		const [column, text] = call.arguments!;

		expect(textOf(sql, call)).toBe(sql);
		expect(textOf(sql, call.nameRange)).toBe('f');
		expect(textOf(sql, column)).toBe('`a b`.c');
		expect(textOf(sql, text)).toBe("'it''s'");
		expect(text).toMatchObject({ kind: 'string', value: "it's" });
	});

	it('ignores comments and unwraps heredocs', () => {
		expect(print(readExpression("a /* FROM x */ + -- 'b\n 1"))).toBe('plus(a, 1)');
		expect(print(readExpression("$t$it's$t$"))).toBe("'it's'");
	});
});

describe('queries', () => {
	it.each([
		['SELECT 1 FROM a, d.b AS x', ['first a', 'comma d.b as x']],
		['FROM a SELECT 1', ['first a']],
		[
			'SELECT 1 FROM a AS x FINAL LEFT JOIN d.b y ON x.id = y.id',
			['first a as x', 'join d.b as y on equals(x.id, y.id)'],
		],
		['SELECT 1 FROM a ARRAY JOIN b AS c JOIN d USING (id)', ['first a', 'array join b as c', 'join d on id']],
		['SELECT 1 FROM (SELECT 1) AS s', ['first <subquery> as s']],
		["SELECT 1 FROM remote('h', d.t) AS r", ["first remote('h', d.t) as r"]],
		['SELECT 1 FROM d.v(id = 1) JOIN d.t AS t (a, b)', ['first d.v(equals(id, 1))', 'join d.t as t']],
		['SELECT 1 FROM a SAMPLE 1/10 OFFSET 1/2 WHERE 1', ['first a']],
		['SELECT from FROM a', ['first a']],
		['SELECT b, from FROM a WHERE (from IS NOT NULL)', ['first a']],
		['SELECT from, from + 1, from AS c, FROM a', ['first a']],
		["SELECT Settings['a'], b FROM a", ['first a']],
	])('finds the tables of %s', (sql, expected) => {
		expect(readSelect(sql).tables.map(printTable)).toEqual(expected);
	});

	it('separates common tables from expressions with a name', () => {
		const [table, expression] = readSelect('WITH a AS (SELECT 1), 2 AS b SELECT * FROM a').with;

		expect(table).toMatchObject({ kind: 'common-table', name: { text: 'a' } });
		expect(expression).toMatchObject({ kind: 'literal', alias: { text: 'b' } });
	});

	it.each([
		['WITH ((SELECT 1) AS a, 2 AS b) SELECT a', 'tuple(<subquery> as a, 2 as b)'],
		['WITH (1 AS a) SELECT a', '1 as a'],
		['WITH f(1) SELECT 1', 'f(1)'],
	])('reads an expression without a name in %s', (sql, expected) => {
		expect((readSelect(sql).with as Expression[]).map(print)).toEqual([expected]);
	});

	it.each([
		['(rows)', []],
		['(range PARTITION BY a)', ['a']],
		['(groups ORDER BY a ROWS 1 PRECEDING)', ['a', '1']],
		['(rows ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)', ['1']],
		['(partition ORDER BY a)', ['a']],
		['(w)', []],
		['()', []],
		['(ROWS 1 PRECEDING)', ['1']],
		['(RANGE BETWEEN UNBOUNDED PRECEDING AND 2 FOLLOWING)', ['2']],
	])('reads the window %s', (sql, expected) => {
		const { clauses } = readSelect(`SELECT sum(v) OVER ${sql} FROM d.t WINDOW w AS (ORDER BY b), x AS ${sql}`);
		const [call] = clauses[0].expressions;
		const window = call.kind === 'function' && call.window && 'expressions' in call.window ? call.window : null;

		expect(window?.expressions.map(print)).toEqual(expected);
		expect(clauses[1].expressions.map(print)).toEqual(['b', ...expected]);
	});

	it('keeps the names of windows and of the windows that they extend', () => {
		const { windows } = readSelect('SELECT sum(v) OVER w FROM d.t WINDOW w AS (ORDER BY a), x AS (w ROWS 1 PRECEDING)');

		expect(windows.map(({ name, definition }) => [name.text, definition.parent?.text])).toEqual([
			['w', undefined],
			['x', 'w'],
		]);
	});

	it.each([
		['* EXCEPT (a, b)', ['EXCEPT a, b']],
		['* EXCEPT a REPLACE (b + 1 AS b, c AS d) APPLY sum', ['EXCEPT a', 'REPLACE plus(b, 1) as b, c as d', 'APPLY sum']],
		["t.* EXCEPT 'x'", ["EXCEPT 'x'"]],
	])('reads the transformers of %s', (sql, expected) => {
		const [item] = readSelect(`SELECT ${sql} FROM t`).clauses[0].expressions;
		const transformers = item.kind === 'columns' ? item.transformers : [];

		expect(transformers.map(({ kind, expressions }) => `${kind} ${expressions.map(print).join(', ')}`)).toEqual(
			expected,
		);
	});

	it.each([
		['a GLOBAL ANY LEFT JOIN b USING (id)', ['GLOBAL', 'ANY', 'LEFT'], true],
		['a FULL OUTER JOIN b ON a.id = b.id', ['FULL', 'OUTER'], false],
		['a JOIN b USING id', [], true],
		['a LEFT JOIN LATERAL (SELECT 1) AS b ON true', ['LEFT', 'LATERAL'], false],
		['a, b', [], false],
	])('reads the kind of the join in %s', (sql, joinModifiers, isUsing) => {
		expect(readSelect(`SELECT 1 FROM ${sql}`).tables[1]).toMatchObject({ joinModifiers, isUsing });
	});

	it('keeps the new names of columns', () => {
		const { with: elements, tables } = readSelect('WITH c (x, y) AS (SELECT 1, 2) SELECT 1 FROM (SELECT 1) AS s (z)');

		expect(elements[0]).toMatchObject({ columnNames: [{ text: 'x' }, { text: 'y' }] });
		expect(tables[0]).toMatchObject({ columnNames: [{ text: 'z' }] });
	});

	it('keeps INTERPOLATE apart from ORDER BY', () => {
		const { clauses, interpolatedNames } = readSelect(
			'SELECT a, b, c FROM t ORDER BY a WITH FILL INTERPOLATE (b, c AS c + 1) LIMIT 1',
		);

		expect(clauses.map(({ keyword, expressions }) => `${keyword} ${expressions.map(print).join(', ')}`)).toEqual([
			'SELECT a, b, c',
			'ORDER BY a',
			'INTERPOLATE b, plus(c, 1)',
			'LIMIT 1',
		]);
		expect(interpolatedNames.map((name) => name?.text)).toEqual(['b', 'c']);
	});

	it('reads VALUES in brackets as ClickHouse saves it', () => {
		const { tables, clauses } = readSelect('SELECT 1 FROM (VALUES (1, 2), (3, 4)) AS t');
		const [{ source }] = tables as Extract<TableElement, { kind: 'source' }>[];
		const [inner] = (source as SubqueryExpression).query.selects as Select[];

		expect(clauses).toHaveLength(1);
		expect(inner).toMatchObject({ clauses: [], tables: [{ source: { name: 'SQLStandardValues' } }] });
	});

	it('reads the keys of GROUPING SETS without their brackets', () => {
		const { clauses } = readSelect('SELECT a FROM t GROUP BY GROUPING SETS ((a), (a, (b, c)), d, ())');

		expect(clauses[1].expressions.map(print)).toEqual(['a', 'a', 'tuple(b, c)', 'd', 'tuple()']);
	});

	it.each([
		['count(DISTINCT a)', true],
		['quantile(0.5)(DISTINCT a)', true],
		['count(ALL a)', false],
		['count(distinct)', false],
	])('knows that %s is distinct: %s', (sql, expected) => {
		expect(parseExpressions(sql)?.value[0]).toMatchObject({ kind: 'function', isDistinct: expected });
	});

	it.each([
		['LIMIT 2, 3', ['LIMIT 2, 3']],
		['LIMIT 1 BY a, b', ['LIMIT 1', 'LIMIT BY a, b']],
		['LIMIT 1 BY ALL LIMIT 5', ['LIMIT 1', 'LIMIT BY ', 'LIMIT 5']],
		['LIMIT 3 AFTER a ALL UNTIL b', ['LIMIT 3', 'LIMIT AFTER a', 'LIMIT UNTIL b']],
		['LIMIT UNTIL b', ['LIMIT UNTIL b']],
		['LIMIT after', ['LIMIT after']],
		['LIMIT after BY a', ['LIMIT after', 'LIMIT BY a']],
	])('reads the parts of %s', (limit, expected) => {
		const { clauses } = readSelect(`SELECT a FROM t ${limit}`);

		expect(
			clauses.slice(1).map(({ keyword, expressions }) => `${keyword} ${expressions.map(print).join(', ')}`),
		).toEqual(expected);
	});

	it('keeps set operators in their order', () => {
		expect(readQuery('SELECT 1 UNION ALL SELECT 2 EXCEPT SELECT 3 INTERSECT SELECT 4').operators).toEqual([
			'UNION',
			'EXCEPT',
			'INTERSECT',
		]);
	});

	it('reads clauses, set operators and pipes', () => {
		const query = readQuery('SELECT a FROM t WHERE b GROUP BY c ORDER BY d LIMIT 1 UNION ALL SELECT 2 |> WHERE x');

		expect((query.selects[0] as Select).clauses.map(({ keyword }) => keyword)).toEqual([
			'SELECT',
			'WHERE',
			'GROUP BY',
			'ORDER BY',
			'LIMIT',
		]);
		expect(query.selects).toHaveLength(2);
		expect(query.pipes[0].expressions.map(print)).toEqual(['x']);
	});
});

test.each([
	'(SELECT a FROM d.t) UNION ALL (SELECT b FROM d.u) SETTINGS max_threads = 1',
	'(SELECT a FROM d.t) SETTINGS max_threads = 1',
	'FROM d.t |> WHERE a > 1 |> SELECT a, |> LIMIT 1 SETTINGS max_threads = 1',
	'SELECT * FROM (FROM d.t |> LIMIT 1 SETTINGS max_threads = 1 |> WHERE a) AS s',
	'SELECT * FROM (EXPLAIN PLAN tree = 1, estimates = 1 SELECT a FROM d.t)',
])('reads all of %s', (sql) => {
	expect(parseSelectQuery(sql)?.unreadable).toEqual([]);
});

test('the expressions of a stream are kept apart from the conditions of a join', () => {
	const sql =
		"SELECT id FROM d.a AS a STREAM BOUNDED WATERMARK FOR ts AS dictGet('d.dict', 'ts', id) JOIN d.b ON a.id = b.id";
	const tables: TableElement[] = readSelect(sql).tables;

	expect(
		tables.map(
			(table) =>
				table.kind === 'source' && [
					table.streamExpressions.map((range) => textOf(sql, range)),
					table.conditions.map((range) => textOf(sql, range)),
				],
		),
	).toEqual([
		[["dictGet('d.dict', 'ts', id)"], []],
		[[], ['a.id = b.id']],
	]);
});

test('the settings of a query do not replace the settings of a table', () => {
	const { storage } = readCreate(
		'CREATE TABLE d.t (`id` UInt8) ENGINE = MergeTree ORDER BY id SETTINGS index_granularity = 1 SETTINGS log_queries = 1',
	);

	expect(storage?.settings?.settings.map(({ name }) => name)).toEqual(['index_granularity']);
});

describe('data types', () => {
	it.each([
		['Array(Nullable(UInt8))', 'Array(Nullable(UInt8))'],
		['Tuple(a UInt8, `b c` Map(String, Int8))', 'Tuple(a: UInt8, b c: Map(String, Int8))'],
		['Tuple(UInt8, String)', 'Tuple(UInt8, String)'],
		["Enum8('a' = 1, 'b,)' = -2)", 'Enum8(a=1, b,)=-2)'],
		["DateTime64(3, 'UTC')", 'DateTime64(3, UTC=null)'],
		['AggregateFunction(quantiles(0.5), Float64)', 'AggregateFunction(quantiles(0.5), Float64)'],
		['JSON(max_dynamic_paths = 1, a.b UInt8, SKIP c)', 'JSON(option, a.b: UInt8, option)'],
		['DOUBLE PRECISION', 'DOUBLE PRECISION'],
	])('reads %s', (sql, expected) => {
		expect(printType(parseDataType(sql)!)).toBe(expected);
	});

	it('rejects a text that is not a type', () => {
		expect(parseDataType('Array(')).toBeNull();
	});
});

describe('CREATE statements', () => {
	it('reads a table', () => {
		const sql =
			"CREATE TABLE d.t (`a` UInt8 DEFAULT 1 COMMENT 'x, y' CODEC(ZSTD(1)) TTL b + 1, `n.x` Array(String), " +
			'INDEX i a TYPE minmax GRANULARITY 1, PROJECTION p (SELECT a ORDER BY a), CONSTRAINT c CHECK a > 1) ' +
			"ENGINE = ReplacingMergeTree(v) PARTITION BY a ORDER BY (a, b) TTL b + INTERVAL 1 DAY TO DISK 'x' " +
			"SETTINGS index_granularity = 1 COMMENT 'about'";
		const { name, columns, storage, comment, kind } = readCreate(sql);
		const [first] = columns!.items;

		expect(kind).toBe('table');
		expect(nameOf(name)).toBe('d.t');
		expect(itemNames(columns?.items)).toEqual(['column a', 'column n.x', 'index i', 'projection p', 'constraint c']);
		expect(first).toMatchObject({ type: { name: 'UInt8' }, default: { kind: 'DEFAULT' } });
		expect(first.kind === 'column' && first.modifiers.map((modifier) => textOf(sql, modifier))).toEqual([
			"COMMENT 'x, y'",
			'CODEC(ZSTD(1))',
			'TTL b + 1',
		]);
		expect(print(storage!.engine!)).toBe('ReplacingMergeTree(v)');
		expect(storage!.clauses.map((clause) => [clause.keyword, textOf(sql, clause.body)])).toEqual([
			['PARTITION BY', 'a'],
			['ORDER BY', '(a, b)'],
			['TTL', "b + INTERVAL 1 DAY TO DISK 'x'"],
		]);
		expect(storage!.settings!.settings.map((setting) => setting.name)).toEqual(['index_granularity']);
		expect(comment!.value).toBe('about');
	});

	it('reads a materialized view with a target', () => {
		const { kind, target, query } = readCreate(
			'CREATE MATERIALIZED VIEW d.v TO d.dst (`a` UInt8) DEFINER = me SQL SECURITY DEFINER AS SELECT a FROM d.src',
		);

		expect(kind).toBe('materialized-view');
		expect(nameOf(target!)).toBe('d.dst');
		expect((query!.selects[0] as Select).tables.map(printTable)).toEqual(['first d.src']);
	});

	it('reads the refresh of a view', () => {
		const { refresh, target } = readCreate(
			'CREATE MATERIALIZED VIEW d.v REFRESH EVERY 1 DAY OFFSET 2 HOUR 3 MINUTE RANDOMIZE FOR 1 HOUR ' +
				'DEPENDS ON d.a, d.b APPEND TO d.dst AS SELECT 1',
		);

		expect(refresh).toMatchObject({
			schedule: 'EVERY',
			period: [{ amount: '1', unit: 'DAY' }],
			offset: [
				{ amount: '2', unit: 'HOUR' },
				{ amount: '3', unit: 'MINUTE' },
			],
			randomize: [{ amount: '1', unit: 'HOUR' }],
			append: 'append',
		});
		expect(refresh!.dependencies.map(nameOf)).toEqual(['d.a', 'd.b']);
		expect(nameOf(target!)).toBe('d.dst');
	});

	it('reads a dictionary', () => {
		const { columns, dictionary } = readCreate(
			"CREATE DICTIONARY d.x (`id` UInt64, `p` UInt64 DEFAULT 0 HIERARCHICAL) PRIMARY KEY id, p SOURCE (CLICKHOUSE(TABLE 't' " +
				"PORT tcpPort() HEADERS(HEADER(NAME 'n')))) LIFETIME(MIN 1 MAX 2) LAYOUT(HASHED(SHARDS 2)) RANGE(MIN a MAX b)",
		);
		const pairs = dictionary!.source!.arguments!.pairs;

		expect(itemNames(columns?.items)).toEqual(['column id', 'column p']);
		expect(dictionary!.primaryKey!.columns.map(({ text }) => text)).toEqual(['id', 'p']);
		expect(pairs.map(({ key, value }) => [key, value.kind])).toEqual([
			['table', 'string'],
			['port', 'function'],
			['headers', 'pairs'],
		]);
		expect(dictionary).toMatchObject({
			layout: { name: 'HASHED' },
			lifetime: { minimum: '1', maximum: '2' },
			range: {
				pairs: [
					{ key: 'min', valueText: 'a' },
					{ key: 'max', valueText: 'b' },
				],
			},
		});
	});

	it('reads the targets of a TimeSeries table', () => {
		const { timeSeriesTargets } = readCreate(
			'CREATE TABLE d.x ENGINE = TimeSeries SETTINGS a = 1 SAMPLES d.s RECENT SAMPLES INNER COLUMNS (`id` UInt64) ' +
				"RECENT SAMPLES INNER ENGINE = ReplicatedMergeTree('/p', 'r') ORDER BY id TAGS t METRIC FAMILIES d.m",
		);

		expect(
			timeSeriesTargets.map(({ table, columns, storage }) =>
				table ? nameOf(table) : columns ? itemNames(columns.items) : print(storage!.engine!),
			),
		).toEqual(['d.s', ['column id'], "ReplicatedMergeTree('/p', 'r')", 't', 'd.m']);
	});

	it('reads a value of a dictionary source in the same way with any quotes', () => {
		const { dictionary } = readCreate(
			"CREATE DICTIONARY d.x (`id` UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE `my-table` DB 'my-db' USER me " +
				'PORT tcpPort() SECURE 1))',
		);

		expect(dictionary!.source!.arguments!.pairs.map(({ valueText }) => valueText)).toEqual([
			'my-table',
			'my-db',
			'me',
			'tcpPort()',
			'1',
		]);
	});

	it('reads what a table is created from', () => {
		expect(nameOf(readCreate('CREATE TABLE a AS d.b ENGINE = Memory').asTable!)).toBe('d.b');
		expect(print(readCreate('CREATE TABLE a (`x` UInt8) AS numbers(1)').asFunction!)).toBe('numbers(1)');
	});

	it('reads an engine on its own', () => {
		const { value } = parseEngineDefinition("Distributed('c', d, t, rand()) SETTINGS a = 1")!;

		expect(print(value.engine!)).toBe("Distributed('c', d, t, rand())");
		expect(value.settings!.settings).toHaveLength(1);
	});

	it('returns nothing for other statements', () => {
		expect(parseCreate('SELECT 1')).toBeNull();
		expect(parseCreate('')).toBeNull();
	});
});

describe('syntax that the parser does not know', () => {
	it('skips only the part that it cannot read', () => {
		const sql =
			'CREATE MATERIALIZED VIEW d.v TO d.dst (`a` UInt8 FANCY 1, `b` String) AS ' +
			"SELECT dictGet('d.dict', 'x', a) @ 1, b FROM d.src WHERE a ~~~ b";
		const { value, unreadable } = parseCreate(sql)!;
		const { tables, clauses } = value.query!.selects[0] as Select;

		expect(nameOf(value.target!)).toBe('d.dst');
		expect(itemNames(value.columns?.items)).toEqual(['column a', 'column b']);
		expect(tables.map(printTable)).toEqual(['first d.src']);
		expect(clauses[0].expressions[0]).toMatchObject({ kind: 'unreadable', parts: [{ name: 'dictGet' }, {}] });
		expect(unreadable.map((range) => textOf(sql, range))).toEqual([
			'FANCY 1',
			"dictGet('d.dict', 'x', a) @ 1",
			'a ~~~ b',
		]);
	});

	it('keeps the parts of LIMIT apart after something that it cannot read', () => {
		const sql = 'CREATE VIEW d.v AS SELECT a @ 1 FROM d.src LIMIT 1 BY a LIMIT 3 AFTER b > 1';
		const { value, unreadable } = parseCreate(sql)!;

		expect((value.query!.selects[0] as Select).clauses.map(({ keyword }) => keyword)).toEqual([
			'SELECT',
			'LIMIT',
			'LIMIT BY',
			'LIMIT',
			'LIMIT AFTER',
		]);
		expect(unreadable.map((range) => textOf(sql, range))).toEqual(['a @ 1']);
	});

	it('reads the rest after an unknown word before the kind of the object', () => {
		const sql = 'CREATE FANCY VIEW d.v AS SELECT 1 FROM d.src';
		const { value, unreadable } = parseCreate(sql)!;

		expect(nameOf(value.name)).toBe('d.v');
		expect((value.query!.selects[0] as Select).tables.map(printTable)).toEqual(['first d.src']);
		expect(unreadable.map((range) => textOf(sql, range))).toEqual(['FANCY']);
	});

	it('reads cut and deeply nested definitions in a short time', () => {
		const nested: string = 'f(x -> '.repeat(60);

		expect(parseCreate(`CREATE VIEW d.v AS SELECT ${nested}1`)!.unreadable).not.toEqual([]);
		expect(parseCreate(`CREATE VIEW d.v AS SELECT ${nested}1 @ ${')'.repeat(60)} FROM d.t`)!.unreadable).toHaveLength(
			1,
		);
	});
});

describe('parseCreateFunction', () => {
	test.each([
		['CREATE FUNCTION f AS x -> (x + 1)', 'x -> (x + 1)'],
		['CREATE OR REPLACE FUNCTION `my f` AS (x, y) -> x', '(x, y) -> x'],
		["CREATE FUNCTION IF NOT EXISTS f ON CLUSTER 'main' AS () -> 1", '() -> 1'],
	])('reads the lambda: %s', (sql, lambda) => {
		const parsed = parseCreateFunction(sql);

		expect(parsed?.unreadable).toEqual([]);
		expect(textOf(sql, parsed?.value)).toBe(lambda);
	});

	test('does not read other statements', () => {
		expect(parseCreateFunction('CREATE TABLE f (id UInt64) ENGINE = Memory')).toBeNull();
	});
});
