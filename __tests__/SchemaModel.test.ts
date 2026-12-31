import { listReturnedTables, SchemaModel, type EdgeType, type TableEntry } from '../app/schema/SchemaModel';
import type { ChTable } from '../app/db/tables';
import type { ChColumn } from '../app/db/columns';

const makeTable = (
	database: string,
	name: string,
	{ engineFull = 'MergeTree ORDER BY tuple()', ...overrides }: Partial<ChTable> = {},
): ChTable => ({
	database,
	name,
	uuid: `uuid-of-${name}`,
	engine: 'MergeTree',
	engineFull,
	createCommand: `CREATE TABLE ${database}.${name} (id UInt64) ENGINE = ${engineFull}`,
	asSelect: null,
	hasOwnData: true,
	hasStats: true,
	partitionKey: '',
	sortingKey: '',
	primaryKey: '',
	samplingKey: '',
	...overrides,
});

const makeView = (database: string, name: string, createCommand: string): ChTable =>
	makeTable(database, name, {
		engine: 'MaterializedView',
		engineFull: '',
		createCommand,
		hasOwnData: false,
		hasStats: false,
	});

const makeColumn = (database: string, table: string, name: string, position: number): ChColumn => ({
	database,
	table,
	name,
	type: 'UInt64',
	position,
	defaultKind: '',
	defaultExpression: '',
});

const pairsOf = (model: SchemaModel, type?: EdgeType): [source: string, target: string][] =>
	model
		.getEdges()
		.filter((edge) => type === undefined || edge.type === type)
		.map(({ source, target }) => [source, target]);

const transitionsOf = (tables: ChTable[], respectJoins = false): [source: string, target: string][] =>
	pairsOf(new SchemaModel(tables, [], respectJoins));

describe('SchemaModel entries', () => {
	test('keys tables by database-qualified name', () => {
		const model = new SchemaModel([makeTable('a', 't'), makeTable('b', 't')], [], false);

		expect(model.getTables((e) => e.fullName)).toEqual(['a.t', 'b.t']);
	});

	test('plain tables have kind "table"', () => {
		const model = new SchemaModel([makeTable('d', 't')], [], false);

		expect(model.getTables((e) => e.kind)).toEqual(['table']);
	});

	test.each([
		['View', '', 'view'],
		['LiveView', '', 'view'],
		['WindowView', '', 'view'],
		['Dictionary', '', 'dictionary'],
		['Dictionary', "Dictionary('d.dict')", 'table'],
	])('the engine %s "%s" has the kind %s', (engine, engineFull, kind) => {
		const model = new SchemaModel([makeTable('d', 't', { engine, engineFull })], [], false);

		expect(model.getTables((entry) => entry.kind)).toEqual([kind]);
	});

	test('MaterializedView engine without REFRESH is a plain materialized view', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv TO d.t AS SELECT 1');
		const model = new SchemaModel([view], [], false);

		expect(model.getTables((e) => e.kind)).toEqual(['materialized-view']);
	});

	test('MaterializedView engine with REFRESH is refreshable and carries the parsed strategy', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv REFRESH EVERY 1 HOUR TO d.t AS SELECT 1');
		const [entry] = new SchemaModel([view], [], false).getTables((e) => e);

		expect(entry.kind).toBe('refreshable-materialized-view');
		if (entry.kind === 'refreshable-materialized-view') {
			expect(entry.refresh.schedule).toEqual({ kind: 'every', interval: [{ value: 1, unit: 'HOUR' }] });
		}
	});

	test('unqualified DEPENDS ON names resolve against the view database', () => {
		const view = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv REFRESH EVERY 1 HOUR DEPENDS ON other TO d.t AS SELECT 1',
		);
		const [entry] = new SchemaModel([view], [], false).getTables((e) => e);

		expect(entry.kind === 'refreshable-materialized-view' && entry.refresh.dependsOn).toEqual(['d.other']);
	});

	test('REFRESH text in a non-MaterializedView engine does not make it refreshable', () => {
		const table = makeTable('d', 't', { createCommand: "CREATE TABLE d.t (id UInt64) COMMENT 'REFRESH EVERY 1 HOUR'" });

		expect(new SchemaModel([table], [], false).getTables((e) => e.kind)).toEqual(['table']);
	});

	test('getTables applies the mapper to every entry in insertion order', () => {
		const model = new SchemaModel([makeTable('d', 'b'), makeTable('d', 'a'), makeTable('d', 'c')], [], false);

		expect(model.getTables((e) => e.table.name)).toEqual(['b', 'a', 'c']);
	});
});

describe('SchemaModel columns', () => {
	test('attaches columns to their table sorted by position', () => {
		const columns = [makeColumn('d', 't', 'c', 3), makeColumn('d', 't', 'a', 1), makeColumn('d', 't', 'b', 2)];
		const model = new SchemaModel([makeTable('d', 't')], columns, false);

		expect(model.getTables((e) => e.columns.map((c) => c.name))).toEqual([['a', 'b', 'c']]);
	});

	test('keeps columns of different tables apart, including same table name in another database', () => {
		const columns = [makeColumn('a', 't', 'in_a', 1), makeColumn('b', 't', 'in_b', 1)];
		const model = new SchemaModel([makeTable('a', 't'), makeTable('b', 't')], columns, false);

		expect(model.getTables((e) => e.columns.map((c) => c.name))).toEqual([['in_a'], ['in_b']]);
	});

	test('ignores columns whose table is not loaded', () => {
		const model = new SchemaModel([makeTable('d', 't')], [makeColumn('d', 'missing', 'x', 1)], false);

		expect(model.getTables((e) => e.columns)).toEqual([[]]);
	});

	test('tables without columns get an empty list', () => {
		expect(new SchemaModel([makeTable('d', 't')], [], false).getTables((e) => e.columns)).toEqual([[]]);
	});
});

describe('SchemaModel transitions', () => {
	const source = makeTable('d', 'src');
	const target = makeTable('d', 'dst');

	test('no transitions for plain tables', () => {
		expect(transitionsOf([source, target])).toEqual([]);
	});

	test('TO points from the view to the target table', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv TO d.dst AS SELECT 1');

		expect(transitionsOf([target, view])).toEqual([['d.mv', 'd.dst']]);
	});

	test('FROM points from the source table to the view', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv TO d.dst AS SELECT * FROM d.src ');

		expect(transitionsOf([source, target, view])).toEqual([
			['d.mv', 'd.dst'],
			['d.src', 'd.mv'],
		]);
	});

	test('FROM at the very end of the command is matched', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv TO d.dst AS SELECT * FROM d.src');

		expect(transitionsOf([source, target, view])).toContainEqual(['d.src', 'd.mv']);
	});

	test('keywords are case-insensitive', () => {
		const view = makeView('d', 'mv', 'create materialized view d.mv to d.dst as select * from d.src where 1');

		expect(transitionsOf([source, target, view])).toEqual([
			['d.mv', 'd.dst'],
			['d.src', 'd.mv'],
		]);
	});

	test('whitespace and newlines between the keyword and the name are tolerated', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv\nTO\n  d.dst\nAS SELECT *\nFROM\n\td.src\nWHERE 1');

		expect(transitionsOf([source, target, view])).toEqual([
			['d.mv', 'd.dst'],
			['d.src', 'd.mv'],
		]);
	});

	test('backtick-quoted names, including spaces and dashes, are unquoted', () => {
		const quotedSource = makeTable('my db', 't-1');
		const quotedTarget = makeTable('my db', 'dst table');
		const view = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv TO `my db`.`dst table` AS SELECT * FROM `my db`.`t-1` WHERE 1',
		);

		expect(transitionsOf([quotedSource, quotedTarget, view])).toEqual([
			['d.mv', 'my db.dst table'],
			['my db.t-1', 'd.mv'],
		]);
	});

	test('mixed quoted and unquoted parts of one name', () => {
		const mixedSource = makeTable('d', 'odd name');
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.`odd name` WHERE 1');

		expect(transitionsOf([mixedSource, view])).toEqual([['d.odd name', 'd.mv']]);
	});

	test('edges to tables outside the loaded set are dropped', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv TO other.dst AS SELECT * FROM other.src WHERE 1');

		expect(transitionsOf([view])).toEqual([]);
	});

	test('an edge is kept when only the far endpoint is loaded and the near one exists too', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv TO d.dst AS SELECT * FROM other.src WHERE 1');

		expect(transitionsOf([target, view])).toEqual([['d.mv', 'd.dst']]);
	});

	test('chains of views produce one edge per hop', () => {
		const first = makeView('d', 'mv1', 'CREATE MATERIALIZED VIEW d.mv1 TO d.mid AS SELECT * FROM d.src WHERE 1');
		const second = makeView('d', 'mv2', 'CREATE MATERIALIZED VIEW d.mv2 TO d.dst AS SELECT * FROM d.mid WHERE 1');
		const mid = makeTable('d', 'mid');

		expect(transitionsOf([source, mid, target, first, second])).toEqual([
			['d.mv1', 'd.mid'],
			['d.src', 'd.mv1'],
			['d.mv2', 'd.dst'],
			['d.mid', 'd.mv2'],
		]);
	});

	test('a view reading from several tables yields several incoming edges', () => {
		const other = makeTable('d', 'other');
		const view = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv TO d.dst AS SELECT * FROM d.src UNION ALL SELECT * FROM d.other WHERE 1',
		);

		expect(transitionsOf([source, other, target, view])).toEqual([
			['d.mv', 'd.dst'],
			['d.src', 'd.mv'],
			['d.other', 'd.mv'],
		]);
	});

	test('transition order follows table order, not alphabetical order', () => {
		const viewB = makeView('d', 'b', 'CREATE MATERIALIZED VIEW d.b TO d.dst AS SELECT 1');
		const viewA = makeView('d', 'a', 'CREATE MATERIALIZED VIEW d.a TO d.dst AS SELECT 1');

		expect(transitionsOf([target, viewB, viewA])).toEqual([
			['d.b', 'd.dst'],
			['d.a', 'd.dst'],
		]);
	});
});

describe('SchemaModel JOIN handling', () => {
	const left = makeTable('d', 'left');
	const right = makeTable('d', 'right');
	const view = makeView(
		'd',
		'mv',
		'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.left AS l INNER JOIN d.right AS r ON l.id = r.id',
	);

	test('JOIN is ignored when respectJoins is false', () => {
		expect(transitionsOf([left, right, view], false)).toEqual([['d.left', 'd.mv']]);
	});

	test('JOIN adds an incoming edge when respectJoins is true', () => {
		expect(transitionsOf([left, right, view], true)).toEqual([
			['d.left', 'd.mv'],
			['d.right', 'd.mv'],
		]);
	});

	test('respectJoins defaults to off for the model constructor argument', () => {
		expect(pairsOf(new SchemaModel([left, right, view], [], false))).toHaveLength(1);
	});

	test('only edges added by respectJoins are join transitions', () => {
		expect(pairsOf(new SchemaModel([left, right, view], [], true), 'join')).toEqual([['d.right', 'd.mv']]);
		expect(pairsOf(new SchemaModel([left, right, view], [], false), 'join')).toEqual([]);
	});

	test('comma-joined tables are join transitions', () => {
		const v = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.left, d.right');

		expect(pairsOf(new SchemaModel([left, right, v], [], true), 'join')).toEqual([['d.right', 'd.mv']]);
	});

	test('a table in both FROM and JOIN is not a join transition', () => {
		const v = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.left JOIN d.right ON 1 UNION ALL SELECT * FROM d.right',
		);

		expect(pairsOf(new SchemaModel([left, right, v], [], true), 'join')).toEqual([]);
	});

	test('all JOIN flavours are matched', () => {
		const joins = ['LEFT JOIN', 'RIGHT JOIN', 'FULL OUTER JOIN', 'CROSS JOIN', 'ANY LEFT JOIN', 'ASOF JOIN'];

		joins.forEach((join) => {
			const v = makeView(
				'd',
				'mv',
				`CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.left AS l ${join} d.right AS r ON 1`,
			);

			expect(transitionsOf([left, right, v], true)).toContainEqual(['d.right', 'd.mv']);
		});
	});

	test('a joined table at the very end of the command is matched', () => {
		const v = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.left CROSS JOIN d.right');

		expect(transitionsOf([left, right, v], true)).toEqual([
			['d.left', 'd.mv'],
			['d.right', 'd.mv'],
		]);
	});

	test('a joined table directly followed by a closing parenthesis is matched', () => {
		const v = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv AS (SELECT * FROM d.left CROSS JOIN d.right)');

		expect(transitionsOf([left, right, v], true)).toContainEqual(['d.right', 'd.mv']);
	});

	test('a backtick-quoted joined table at the very end of the command is matched', () => {
		const quoted = makeTable('d', 'odd name');
		const v = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.left CROSS JOIN d.`odd name`');

		expect(transitionsOf([left, quoted, v], true)).toContainEqual(['d.odd name', 'd.mv']);
	});

	test('a table function after JOIN is not mistaken for a table', () => {
		const v = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.left CROSS JOIN d.right(1)');

		expect(transitionsOf([left, right, v], true)).toEqual([['d.left', 'd.mv']]);
	});

	test('the same table in FROM and JOIN yields a single edge', () => {
		const selfJoin = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.left AS a JOIN d.left AS b ON a.id = b.id',
		);

		expect(transitionsOf([left, selfJoin], true)).toEqual([['d.left', 'd.mv']]);
	});

	test('joining the same table twice yields a single edge', () => {
		const doubleJoin = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.left AS l JOIN d.right AS a ON 1 JOIN d.right AS b ON 2',
		);

		expect(transitionsOf([left, right, doubleJoin], true)).toEqual([
			['d.left', 'd.mv'],
			['d.right', 'd.mv'],
		]);
	});

	test('the same table in several UNION branches yields a single edge', () => {
		const union = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv AS SELECT 1 FROM d.left WHERE a UNION ALL SELECT 2 FROM d.left WHERE b',
		);

		expect(transitionsOf([left, union])).toEqual([['d.left', 'd.mv']]);
	});

	test('edges in opposite directions between the same tables are both kept', () => {
		const loop = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv TO d.left AS SELECT * FROM d.left WHERE 1');

		expect(transitionsOf([left, loop])).toEqual([
			['d.mv', 'd.left'],
			['d.left', 'd.mv'],
		]);
	});
});

describe('SchemaModel comma-separated FROM', () => {
	const a = makeTable('d', 'a');
	const b = makeTable('d', 'b');
	const c = makeTable('d', 'c');
	const target = makeTable('d', 'dst');

	const commaTransitions = (from: string, respectJoins: boolean): [source: string, target: string][] =>
		transitionsOf([a, b, c, makeView('d', 'mv', `CREATE MATERIALIZED VIEW d.mv AS SELECT * ${from}`)], respectJoins);

	test('the first table is a source and the rest are joins', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv TO d.dst AS SELECT * FROM d.a, d.b WHERE 1');

		expect(transitionsOf([a, b, target, view], false)).toEqual([
			['d.mv', 'd.dst'],
			['d.a', 'd.mv'],
		]);
		expect(transitionsOf([a, b, target, view], true)).toEqual([
			['d.mv', 'd.dst'],
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
		]);
	});

	test('three tables, and a table at the very end of the command', () => {
		expect(commaTransitions('FROM d.a, d.b, d.c', true)).toEqual([
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
			['d.c', 'd.mv'],
		]);
	});

	test('AS aliases', () => {
		expect(commaTransitions('FROM d.a AS x, d.b AS y WHERE x.id = y.id', true)).toEqual([
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
		]);
	});

	test('bare aliases', () => {
		expect(commaTransitions('FROM d.a x, d.b y, d.c z WHERE 1', true)).toEqual([
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
			['d.c', 'd.mv'],
		]);
	});

	test('FINAL without an alias', () => {
		expect(commaTransitions('FROM d.a FINAL, d.b FINAL, d.c WHERE 1', true)).toEqual([
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
			['d.c', 'd.mv'],
		]);
	});

	test('FINAL after an alias', () => {
		expect(commaTransitions('FROM d.a AS x FINAL, d.b y FINAL, d.c WHERE 1', true)).toEqual([
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
			['d.c', 'd.mv'],
		]);
	});

	test('backtick-quoted aliases', () => {
		expect(commaTransitions('FROM d.a AS `my alias`, d.b AS `other, alias` WHERE 1', true)).toEqual([
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
		]);
	});

	test('lowercase keywords', () => {
		expect(commaTransitions('from d.a as x final, d.b as y where 1', true)).toEqual([
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
		]);
	});

	test('formatter-style multi-line output', () => {
		const view = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv\nTO d.dst AS\nSELECT\n  *\nFROM\n  d.a AS x,\n  d.b AS y,\n  d.c\nWHERE\n  x.id = y.id',
		);

		expect(transitionsOf([a, b, c, target, view], true)).toEqual([
			['d.mv', 'd.dst'],
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
			['d.c', 'd.mv'],
		]);
	});

	test('comma-joined tables come before explicit JOIN tables', () => {
		expect(commaTransitions('FROM d.a AS x, d.b AS y JOIN d.c AS z ON 1', true)).toEqual([
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
			['d.c', 'd.mv'],
		]);
	});

	test('a comma-joined table repeated elsewhere yields a single edge', () => {
		expect(commaTransitions('FROM d.a, d.b JOIN d.b AS again ON 1', true)).toEqual([
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
		]);
	});

	test('commas in the SELECT list, IN lists, GROUP BY and ORDER BY are not mistaken for joins', () => {
		const sql = 'FROM d.a WHERE x IN (1, 2) GROUP BY k, d.b ORDER BY k, d.c';

		expect(commaTransitions(sql, true)).toEqual([['d.a', 'd.mv']]);
		expect(commaTransitions('FROM d.a LIMIT 5, d.b', true)).toEqual([['d.a', 'd.mv']]);
		expect(commaTransitions('FROM d.a SETTINGS x = 1, y = 2', true)).toEqual([['d.a', 'd.mv']]);
	});

	test('a scalar subquery followed by a comma is not mistaken for a join', () => {
		const sql = 'FROM d.a AS x WHERE x.v = (SELECT max(v) FROM d.b), d.c';

		expect(commaTransitions(sql, true)).toEqual([
			['d.a', 'd.mv'],
			['d.b', 'd.mv'],
		]);
	});
});

describe('SchemaModel regex robustness', () => {
	const source = makeTable('d', 'src');
	const other = makeTable('d', 'other');
	const target = makeTable('d', 'dst');

	test('a table name directly followed by a closing parenthesis is matched', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM (SELECT * FROM d.src) WHERE 1');

		expect(transitionsOf([source, view])).toEqual([['d.src', 'd.mv']]);
	});

	test('INTO is not mistaken for TO', () => {
		const table = makeTable('d', 'writer', { createCommand: 'INSERT INTO d.dst SELECT 1' });

		expect(transitionsOf([table, target])).toEqual([]);
	});

	test('keywords that are the tail of a longer word are ignored', () => {
		const view = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv AS SELECT 1 AS auto d.dst AS xfrom d.src AS xjoin d.other WHERE 1',
		);

		expect(transitionsOf([source, other, target, view], true)).toEqual([]);
	});

	test('keywords inside string literals are ignored', () => {
		const table = makeTable('d', 'commented', {
			createCommand: "CREATE TABLE d.commented (id UInt64) COMMENT 'sent to d.dst ' ENGINE = Memory",
		});

		expect(transitionsOf([table, target])).toEqual([]);
	});

	test('FROM and JOIN inside string literals are ignored', () => {
		const view = makeView(
			'd',
			'mv',
			"CREATE MATERIALIZED VIEW d.mv AS SELECT 'copied from d.src and joined with d.other ' AS note",
		);

		expect(transitionsOf([source, other, view], true)).toEqual([]);
	});

	test('escaped and doubled quotes do not end a string literal early', () => {
		const backslash = makeView('d', 'mv', "CREATE MATERIALIZED VIEW d.mv AS SELECT 'it\\'s from d.src ' AS note");
		const doubled = makeView('d', 'mv', "CREATE MATERIALIZED VIEW d.mv AS SELECT 'it''s from d.src ' AS note");

		expect(transitionsOf([source, backslash])).toEqual([]);
		expect(transitionsOf([source, doubled])).toEqual([]);
	});

	test('real clauses around string literals are still matched', () => {
		const view = makeView(
			'd',
			'mv',
			"CREATE MATERIALIZED VIEW d.mv TO d.dst COMMENT 'from d.other ' AS SELECT 'to d.other ' AS n FROM d.src WHERE x = 'a'",
		);

		expect(transitionsOf([source, other, target, view])).toEqual([
			['d.mv', 'd.dst'],
			['d.src', 'd.mv'],
		]);
	});

	test('an apostrophe inside a backtick-quoted name does not start a string literal', () => {
		const quoted = makeTable('d', "it's");
		const view = makeView('d', 'mv', "CREATE MATERIALIZED VIEW d.mv AS SELECT 1 FROM d.`it's` WHERE a = 'from d.src '");

		expect(transitionsOf([source, quoted, view])).toEqual([["d.it's", 'd.mv']]);
	});
});

describe('SchemaModel functions with keywords', () => {
	const source = makeTable('d', 'src');

	test('FROM inside a function call such as EXTRACT is not a source', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv AS SELECT extract(DAY FROM d.src ) WHERE 1');

		expect(transitionsOf([source, view])).toEqual([]);
	});
});

describe('SchemaModel quoted text', () => {
	const events = makeTable('d', 'events');
	const users = makeTable('d', 'users');

	test.each([
		['an alias that mentions FROM', 'SELECT id AS `copied from d.users today` FROM d.events'],
		['an alias that mentions TO', 'SELECT id AS `sent to d.users today` FROM d.events'],
		['an alias that mentions JOIN', 'SELECT id AS `left join d.users here` FROM d.events'],
		['an alias that mentions IN', 'SELECT id AS `found in d.users today` FROM d.events'],
		['a double-quoted alias', 'SELECT id AS "copied from d.users today" FROM d.events'],
	])('%s is not a reference', (_, query) => {
		const view = makeView('d', 'mv', `CREATE MATERIALIZED VIEW d.mv AS ${query}`);

		expect(transitionsOf([events, users, view], true)).toEqual([['d.events', 'd.mv']]);
	});

	test('a column name that mentions TO is not a reference', () => {
		const table = makeTable('d', 't', {
			createCommand: 'CREATE TABLE d.t (`moved to d.users today` UInt8) ENGINE = MergeTree ORDER BY tuple()',
		});

		expect(transitionsOf([table, users])).toEqual([]);
	});

	test.each([
		['a backtick', 'odd`name', '`odd\\`name`'],
		['a doubled backtick', 'odd`name', '`odd``name`'],
		['a backslash', 'odd\\name', '`odd\\\\name`'],
	])('a table with %s in its name is still linked', (_, name, quoted) => {
		const odd = makeTable('d', name);
		const view = makeView('d', 'mv', `CREATE MATERIALIZED VIEW d.mv AS SELECT 1 FROM d.${quoted} WHERE 1`);

		expect(transitionsOf([odd, view])).toEqual([[`d.${name}`, 'd.mv']]);
	});

	test('a comment that mentions a dictionary source is not a reference', () => {
		const table = makeTable('d', 't', {
			createCommand:
				"CREATE TABLE d.t (id UInt64) ENGINE = MergeTree ORDER BY id COMMENT 'was SOURCE(CLICKHOUSE(TABLE users)) before'",
		});

		expect(transitionsOf([table, users])).toEqual([]);
	});
});

describe('SchemaModel clauses that look like table references', () => {
	const events = makeTable('d', 'events');
	const users = makeTable('d', 'users');

	test.each([
		'ARRAY JOIN d.users',
		'LEFT ARRAY JOIN d.users',
		'array join d.users',
		'ARRAY JOIN\n  d.users',
		'WHERE id IS DISTINCT FROM d.users',
		'WHERE id IS NOT DISTINCT FROM d.users',
		'WHERE id is distinct from d.users',
	])('%s', (clause) => {
		const view = makeView('d', 'mv', `CREATE MATERIALIZED VIEW d.mv AS SELECT id FROM d.events ${clause}`);

		expect(transitionsOf([events, users, view], true)).toEqual([['d.events', 'd.mv']]);
	});

	test.each([
		['a table named array', 'SELECT 1 FROM d.array JOIN d.users USING id', 'array'],
		['an alias named array', 'SELECT 1 FROM d.events AS array JOIN d.users USING id', 'events'],
	])('a JOIN after %s is still a reference', (_, query, first) => {
		const view = makeView('d', 'mv', `CREATE MATERIALIZED VIEW d.mv AS ${query}`);

		expect(transitionsOf([makeTable('d', first), users, view], true)).toEqual([
			[`d.${first}`, 'd.mv'],
			['d.users', 'd.mv'],
		]);
	});

	test('a window named rows does not hide the tables of the query', () => {
		const query = 'SELECT sum(id) OVER x FROM d.events JOIN d.users USING id WINDOW rows AS (ORDER BY id), x AS (rows)';
		const view = makeView('d', 'mv', `CREATE MATERIALIZED VIEW d.mv AS ${query}`);

		expect(transitionsOf([events, users, view], true)).toEqual([
			['d.events', 'd.mv'],
			['d.users', 'd.mv'],
		]);
	});

	test('a JOIN after an ARRAY JOIN is still a reference', () => {
		const view = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv AS SELECT id FROM d.events ARRAY JOIN tags AS tag JOIN d.users USING id',
		);

		expect(transitionsOf([events, users, view], true)).toEqual([
			['d.events', 'd.mv'],
			['d.users', 'd.mv'],
		]);
	});
});

describe('SchemaModel comma joins after other FROM items', () => {
	const events = makeTable('d', 'events');
	const users = makeTable('d', 'users');
	const other = makeTable('d', 'other');
	const viewOf = (query: string): ChTable => makeView('d', 'mv', `CREATE MATERIALIZED VIEW d.mv AS ${query}`);

	test.each([
		['a subquery', 'SELECT 1 FROM (SELECT id FROM d.events) AS s, d.users AS u'],
		['SAMPLE', 'SELECT 1 FROM d.events AS e SAMPLE 5 / 10, d.users AS u'],
		['SAMPLE with OFFSET', 'SELECT 1 FROM d.events AS e SAMPLE 1 / 10 OFFSET 1 / 2, d.users AS u'],
		['FINAL and SAMPLE', 'SELECT 1 FROM d.events AS e FINAL SAMPLE 0.5, d.users'],
	])('after %s', (_, query) => {
		expect(transitionsOf([events, users, viewOf(query)], true)).toEqual([
			['d.events', 'd.mv'],
			['d.users', 'd.mv'],
		]);
	});

	test('after a table function', () => {
		expect(transitionsOf([users, viewOf('SELECT 1 FROM numbers(10) AS n, d.users AS u')], true)).toEqual([
			['d.users', 'd.mv'],
		]);
	});

	test('after a subquery in the middle of the list', () => {
		expect(
			transitionsOf(
				[events, other, viewOf('SELECT 1 FROM d.events AS a, (SELECT 1) AS s, d.other AS c WHERE 1')],
				true,
			),
		).toEqual([
			['d.events', 'd.mv'],
			['d.other', 'd.mv'],
		]);
	});

	test('they are join transitions', () => {
		const model = new SchemaModel(
			[events, users, viewOf('SELECT 1 FROM (SELECT id FROM d.events) AS s, d.users AS u')],
			[],
			true,
		);

		expect(pairsOf(model, 'join')).toEqual([['d.users', 'd.mv']]);
	});

	test('and are left out when joins are not respected', () => {
		expect(
			transitionsOf([events, users, viewOf('SELECT 1 FROM (SELECT id FROM d.events) AS s, d.users AS u')]),
		).toEqual([['d.events', 'd.mv']]);
	});

	test.each([
		'WHERE has([1], id), d.users',
		'GROUP BY id, d.users',
		'ORDER BY id, d.users',
		'LIMIT 1, d.users',
		'SETTINGS a = 1, d.users',
		'JOIN d.events AS x ON x.id = id WHERE f(1), d.users',
	])('a comma after the FROM list is over is not a join: %s', (tail) => {
		expect(transitionsOf([events, users, viewOf(`SELECT 1 FROM d.events ${tail}`)], true)).toEqual([
			['d.events', 'd.mv'],
		]);
	});
});

describe('SchemaModel dictionary() table function', () => {
	const users = makeTable('d', 'users');
	const dictionary = makeTable('d', 'dict', { engine: 'Dictionary', engineFull: '', createCommand: '' });
	const viewOf = (query: string): ChTable => makeView('d', 'mv', `CREATE MATERIALIZED VIEW d.mv AS ${query}`);

	test.each(["dictionary('d.dict')", "dictionary('dict')", "dictionary ('d.dict')", 'dictionary(d.dict)'])(
		'FROM %s',
		(call) => {
			expect(transitionsOf([dictionary, viewOf(`SELECT id FROM ${call}`)])).toEqual([['d.dict', 'd.mv']]);
		},
	);

	test('JOIN dictionary() is a join transition', () => {
		const model = new SchemaModel(
			[users, dictionary, viewOf("SELECT id FROM d.users JOIN dictionary('d.dict') AS x USING id")],
			[],
			true,
		);

		expect(pairsOf(model, 'join')).toEqual([['d.dict', 'd.mv']]);
	});

	test('dictionary() after a comma is a join transition', () => {
		const model = new SchemaModel(
			[users, dictionary, viewOf("SELECT id FROM d.users AS u, dictionary('d.dict') AS x")],
			[],
			true,
		);

		expect(pairsOf(model, 'join')).toEqual([['d.dict', 'd.mv']]);
	});

	test('the text inside a string literal is not a call', () => {
		expect(transitionsOf([dictionary, viewOf("SELECT 'from dictionary(\\'d.dict\\')' AS note")])).toEqual([]);
	});
});

test.each([
	["'id IN d.users'", 'd.users'],
	["'(SELECT max(id) FROM d.users)'", 'd.users'],
	['id IN (users)', 'default.users'],
	["dictGet('users', 'id', id)", 'default.users'],
])('EXPRESSION of a dictionary is a link: %s', (expression, source) => {
	const createCommand = `CREATE DICTIONARY d.dict (id UInt64, x UInt64 EXPRESSION ${expression}) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'events'))`;

	expect(
		transitionsOf(
			[
				makeTable('d', 'events'),
				makeTable('d', 'users'),
				makeTable('default', 'users'),
				makeTable('d', 'dict', { engine: 'Dictionary', createCommand }),
			],
			true,
		),
	).toEqual([
		['d.events', 'd.dict'],
		[source, 'd.dict'],
	]);
});

describe('SchemaModel dictionary source queries', () => {
	const events = makeTable('d', 'events');
	const users = makeTable('d', 'users');
	const defaultEvents = makeTable('default', 'events');
	const dictionary = (query: string): ChTable =>
		makeTable('d', 'dict', {
			engine: 'Dictionary',
			engineFull: '',
			createCommand: `CREATE DICTIONARY d.dict (id UInt64) PRIMARY KEY id SOURCE (CLICKHOUSE (QUERY '${query}')) LAYOUT (HASHED ())`,
		});

	test.each([
		['on one line', 'SELECT id, name FROM d.events'],
		['on several lines', 'SELECT id, name\\nFROM\\nd.events'],
		['with a string inside', "SELECT id FROM d.events WHERE kind = \\'from d.users \\'"],
		['with quoted names', 'SELECT id FROM `d`.`events`'],
	])('links the table a query reads from: %s', (_, query) => {
		expect(transitionsOf([events, users, dictionary(query)], true)).toEqual([['d.events', 'd.dict']]);
	});

	test('tables joined in the query are join transitions', () => {
		const model = new SchemaModel(
			[events, users, dictionary('SELECT id FROM d.events AS e JOIN d.users AS u USING id')],
			[],
			true,
		);

		expect(pairsOf(model)).toEqual([
			['d.events', 'd.dict'],
			['d.users', 'd.dict'],
		]);
		expect(pairsOf(model, 'join')).toEqual([['d.users', 'd.dict']]);
	});

	test('joined tables are left out when joins are not respected', () => {
		expect(
			transitionsOf([events, users, dictionary('SELECT id FROM d.events AS e JOIN d.users AS u USING id')]),
		).toEqual([['d.events', 'd.dict']]);
	});

	test.each([
		['an unqualified name', 'SELECT id FROM events'],
		['an unqualified name before a clause', 'SELECT id FROM events WHERE id > 1'],
		['a line comment with an apostrophe', "SELECT id -- don\\'t touch\\nFROM events"],
	])('resolves %s against the default database of the server', (_, query) => {
		expect(transitionsOf([events, defaultEvents, users, dictionary(query)], true)).toEqual([
			['default.events', 'd.dict'],
		]);
	});

	test('reports a bare name that the default database does not have', () => {
		const model = new SchemaModel([events, dictionary('SELECT id FROM events')], [], true);

		expect(pairsOf(model)).toEqual([]);
		expect(model.getUnresolvedReferences().map(({ reference }) => reference)).toEqual(['default.events']);
	});

	test('resolves unqualified names against the default database even when the source names a DB', () => {
		const table = makeTable('d', 'dict', {
			engine: 'Dictionary',
			engineFull: '',
			createCommand:
				"CREATE DICTIONARY d.dict (id UInt64) SOURCE (CLICKHOUSE (DB 'raw' QUERY 'SELECT id FROM events'))",
		});

		expect(transitionsOf([defaultEvents, makeTable('raw', 'events'), table])).toEqual([['default.events', 'd.dict']]);
	});

	const other = makeTable('d', 'other', { engine: 'Dictionary', engineFull: '', createCommand: '' });
	const rates = makeTable('d', 'rates', { engine: 'Join' });

	test.each([
		['dictGet()', "SELECT id, dictGet(\\'d.other\\', \\'x\\', id) FROM d.events", 'd.other'],
		['dictGet() without quotes', "SELECT id, dictGet(d.other, \\'x\\', id) FROM d.events", 'd.other'],
		['dictHas() in a condition', "SELECT id FROM d.events WHERE dictHas(\\'d.other\\', id)", 'd.other'],
		[
			'an alias from the first part of a UNION',
			"WITH \\'d.other\\' AS n SELECT id FROM d.events UNION ALL SELECT dictGet(n, \\'x\\', id) FROM d.events",
			'd.other',
		],
		['joinGet()', "SELECT id, joinGet(\\'d.rates\\', \\'x\\', id) FROM d.events", 'd.rates'],
	])('links what the query looks up with %s', (_, query, source) => {
		const tables: ChTable[] = [events, other, rates, dictionary(query)];
		const model = new SchemaModel(tables, [], true);

		expect(pairsOf(model)).toEqual([
			['d.events', 'd.dict'],
			[source, 'd.dict'],
		]);
		expect(pairsOf(model, 'join')).toEqual([[source, 'd.dict']]);
		expect(transitionsOf(tables)).toEqual([['d.events', 'd.dict']]);
	});

	test.each([
		["SELECT dictGet(\\'found\\', \\'x\\', 1) AS id"],
		["SELECT dictGet(found, \\'x\\', 1) AS id"],
		["SELECT joinGet(\\'found\\', \\'x\\', 1) AS id"],
		["SELECT id FROM dictionary(\\'found\\')"],
	])('looks for a name without a database only in the default database: %s', (query) => {
		const own = makeTable('d', 'found');
		const inDefault = makeTable('default', 'found');

		expect(transitionsOf([own, inDefault, dictionary(query)], true)).toEqual([['default.found', 'd.dict']]);
		expect(transitionsOf([own, dictionary(query)], true)).toEqual([]);
	});

	test('a table function in a query is not a table', () => {
		expect(transitionsOf([makeTable('d', 'numbers'), dictionary('SELECT number FROM numbers (10)')], true)).toEqual([]);
	});

	test.each([
		['a table in a subquery', 'id IN (SELECT id FROM d.users)', 'd.users', 'data'],
		['a table after IN', 'id IN d.users', 'd.users', 'join'],
		['a dictionary', "dictHas(\\'d.other\\', id)", 'd.other', 'join'],
		['a table without a database', 'id IN (SELECT id FROM events)', 'default.events', 'data'],
		['a dictionary without a database', "dictHas(\\'found\\', id)", 'default.found', 'join'],
	] as const)('links what the WHERE of a source reads: %s', (_, condition, source, type) => {
		const table = makeTable('d', 'dict', {
			engine: 'Dictionary',
			engineFull: '',
			createCommand: `CREATE DICTIONARY d.dict (id UInt64) SOURCE(CLICKHOUSE(TABLE 'events' WHERE '${condition}'))`,
		});
		const found: ChTable[] = [makeTable('d', 'found'), makeTable('default', 'found')];
		const model = new SchemaModel([events, users, other, defaultEvents, ...found, table], [], true);

		expect(pairsOf(model)).toEqual([
			['d.events', 'd.dict'],
			[source, 'd.dict'],
		]);
		expect(pairsOf(model, type)).toContainEqual([source, 'd.dict']);
	});

	test('a query of an external source is not read', () => {
		const table = makeTable('d', 'dict', {
			engine: 'Dictionary',
			engineFull: '',
			createCommand: "CREATE DICTIONARY d.dict (id UInt64) SOURCE (POSTGRESQL(QUERY 'SELECT id FROM d.events'))",
		});

		expect(transitionsOf([events, table], true)).toEqual([]);
	});
});

describe('SchemaModel views with parameters', () => {
	const makePlainView = (name: string, createCommand: string): ChTable =>
		makeTable('d', name, { engine: 'View', engineFull: '', createCommand });

	const users: ChTable = makeTable('d', 'users');
	const pv: ChTable = makePlainView(
		'pv',
		"CREATE VIEW d.pv AS SELECT id, u.name, concat(name, 'x') FROM d.users AS u WHERE id > {min:UInt32}",
	);
	const reader = (query: string): ChTable => makePlainView('v', `CREATE VIEW d.v (\`id\` UInt64) AS ${query}`);

	test.each([
		['SELECT * FROM d.pv(min = 1)', 'data'],
		["SELECT * FROM `d`.pv(min = '[HIDDEN]')", 'data'],
		['SELECT * FROM `d.pv`(min = 1)', 'data'],
		['SELECT * FROM pv(min = 1) AS p', 'data'],
		['SELECT n.number FROM numbers(3) AS n JOIN d.pv(min = 1) AS p ON p.id = n.number', 'join'],
	])('a link from the view that %s reads', (query, type) => {
		const model = new SchemaModel([users, pv, reader(query)], [], true);

		expect(model.getEdges()).toEqual([
			{ source: 'd.users', target: 'd.pv', type: 'data' },
			{ source: 'd.pv', target: 'd.v', type },
		]);
		expect(model.getUnresolvedReferences()).toEqual([]);
	});

	test('a missing view is reported only if the database is known', () => {
		const model = new SchemaModel([reader('SELECT * FROM d.lost(a = 1), lost(a = 1), url(structure = 1)')], [], true);

		expect(model.getUnresolvedReferences().map(({ reference }) => reference)).toEqual(['d.lost']);
	});

	test('the QUERY of a dictionary reads such a view from the default database', () => {
		const dictionary: ChTable = makeTable('d', 'dict', {
			engine: 'Dictionary',
			engineFull: '',
			createCommand:
				"CREATE DICTIONARY d.dict (`id` UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM pv(min = 1)')) LAYOUT(FLAT()) LIFETIME(0)",
		});
		const views: ChTable[] = ['default', 'd'].map((database) => ({ ...pv, database }));

		expect(pairsOf(new SchemaModel([...views, dictionary], [], true))).toContainEqual(['default.pv', 'd.dict']);
	});

	test('the names of the columns come from the query', () => {
		const outer: ChTable = makePlainView('a_outer', "CREATE VIEW d.a_outer AS SELECT * FROM d.pv(min = '[HIDDEN]')");
		const columns: ChColumn[] = [makeColumn('d', 'users', 'id', 1), makeColumn('d', 'users', 'name', 2)];
		const entries = new SchemaModel([users, outer, pv], columns, true).getEntries();
		const describe = (name: string): string[] | undefined =>
			entries.get(name)?.columns.map((column) => `${column.position} ${column.name} ${column.type}`.trim());

		expect(describe('d.pv')).toEqual(['1 id', '2 name', "3 concat(name, 'x')"]);
		expect(describe('d.a_outer')).toEqual(describe('d.pv'));
	});

	test('a list of columns gives the names and the types', () => {
		const listed: ChTable = makePlainView(
			'pv',
			'CREATE VIEW d.pv (`id` UInt64, `big total` Decimal(18, 2)) AS SELECT * FROM d.users WHERE id > {min:UInt32}',
		);

		expect(new SchemaModel([users, listed], [], true).getEntries().get('d.pv')?.columns).toMatchObject([
			{ name: 'id', type: 'UInt64', position: 1 },
			{ name: 'big total', type: 'Decimal(18, 2)', position: 2 },
		]);
	});

	test.each([
		[
			"SELECT {a:UInt32} AS x, {b : Array(Enum8('it''s' = 1))} FROM (SELECT 1 LIMIT {n:UInt8}) WHERE x < {a:UInt32}",
			['a UInt32', "b Array(Enum8('it''s' = 1))", 'n UInt8'],
		],
		[
			'SELECT 1 AS {name:Identifier}, u.{column:Identifier} FROM d.users AS u',
			['name Identifier', 'column Identifier'],
		],
		["SELECT '{a:UInt32}', {'k': 1}, {} /* {b:String} */ FROM d.users", []],
		['WITH {a:Date} AS x SELECT x UNION ALL SELECT {b:Nullable(Date)}', ['a Date', 'b Nullable(Date)']],
	])('the parameters of %s', (query, expected) => {
		const entry = new SchemaModel([users, makePlainView('v', `CREATE VIEW d.v AS ${query}`)], [], true)
			.getEntries()
			.get('d.v');

		expect(entry?.definition.parameters.map(({ name, type }) => `${name} ${type}`)).toEqual(expected);
		expect(entry?.definition.unreadable).toEqual([]);
	});

	test('a parameter is found next to text that the parser cannot read', () => {
		const command = 'CREATE VIEW d.v AS SELECT * FROM d.box:listed(ids = {list:Array(UInt32)})';
		const { definition }: TableEntry = new SchemaModel([makePlainView('v', command)], [], true)
			.getEntries()
			.get('d.v') as TableEntry;

		expect(definition.unreadable).not.toEqual([]);
		expect(definition.parameters).toEqual([{ name: 'list', type: 'Array(UInt32)' }]);
	});

	test('a view with a list of columns gets no other ones', () => {
		expect(
			new SchemaModel([users, reader('SELECT id FROM d.users')], [], true).getEntries().get('d.v')?.columns,
		).toEqual([]);
	});
});

describe('SchemaModel references by joinGet and in()', () => {
	const own = makeTable('d', 'j');
	const inDefault = makeTable('default', 'j');
	const other = makeTable('other', 'j');
	const source = makeTable('d', 'src');
	const view = (query: string): ChTable => ({
		...makeView('d', 'v', `CREATE VIEW d.v AS SELECT ${query} FROM d.src`),
		engine: 'View',
	});
	const matView = (query: string): ChTable =>
		makeView('d', 'v', `CREATE MATERIALIZED VIEW d.v AS SELECT ${query} FROM d.src`);
	const withDefault = (expression: string): ChTable =>
		makeTable('d', 't', { createCommand: `CREATE TABLE d.t (\`id\` UInt64, \`x\` String DEFAULT ${expression})` });
	const readersOf = (objects: ChTable[], target: string): string[] =>
		transitionsOf(objects, true)
			.filter(([, reader]) => reader === target)
			.map(([table]) => table)
			.filter((table) => table !== 'd.src')
			.sort();

	test.each(["'d.j'", "'j'", 'j', '`j`', 'd.j', '`d`.`j`'])('joinGet(%s) in a view is a join', (name) => {
		const model = new SchemaModel([source, own, view(`joinGet(${name}, 'v', id)`)], [], true);

		expect(pairsOf(model, 'join')).toEqual([['d.j', 'd.v']]);
	});

	test.each(['joinGetOrNull', 'joinGet'])('%s reads the table of another database that it names', (name) => {
		expect(readersOf([source, own, other, view(`${name}('other.j', 'v', id)`)], 'd.v')).toEqual(['other.j']);
	});

	test('a bare name in a view is a table of the database of the view', () => {
		expect(readersOf([source, own, inDefault, view("joinGet('j', 'v', id)")], 'd.v')).toEqual(['d.j']);
	});

	test.each([
		['a materialized view', matView("joinGet('j', 'v', id)"), 'd.v'],
		['a column default', withDefault("joinGet('j', 'v', id)"), 'd.t'],
	])('a bare name in %s is a table of the default database, if there is one', (_, reader, target) => {
		expect(readersOf([source, own, inDefault, reader], target)).toEqual(['default.j']);
		expect(readersOf([source, own, reader], target)).toEqual(['d.j']);
	});

	describe('a name in an alias', () => {
		const read = (asSelect: string): SchemaModel =>
			new SchemaModel(
				[source, own, other, { ...view('id'), asSelect, createCommand: `CREATE VIEW d.v AS ${asSelect}` }],
				[],
				true,
			);

		test.each([
			['of WITH', "WITH 'd.j' AS n SELECT joinGet(n, 'v', id) FROM d.src"],
			['of another item', "SELECT 'd.j' AS n, joinGet(n, 'v', id) FROM d.src"],
			['of another alias', "WITH 'd.j' AS m, m AS n SELECT joinGet(n, 'v', id) FROM d.src"],
			['of a query around', "WITH 'd.j' AS n SELECT x FROM (SELECT joinGet(n, 'v', id) AS x FROM d.src)"],
			[
				'of the nearest query',
				"WITH 'x.y' AS n SELECT x FROM (WITH 'd.j' AS n SELECT joinGet(n, 'v', 1) AS x FROM d.src)",
			],
			['outside a lambda', "WITH 'd.j' AS n SELECT arrayMap(x -> joinGet(n, 'v', x), [id]) FROM d.src"],
			['inside a lambda', "SELECT arrayMap(x -> ('d.j' AS n, joinGet(n, 'v', x)), [id]) FROM d.src"],
			[
				'of the first SELECT of a UNION',
				"WITH 'd.j' AS n SELECT 'a' AS x UNION ALL SELECT joinGet(n, 'v', id) FROM d.src",
			],
			[
				'of its own SELECT of a UNION',
				"WITH 'x.y' AS n SELECT 'a' AS x UNION ALL (WITH 'd.j' AS n SELECT joinGet(n, 'v', id) FROM d.src)",
			],
			[
				'that stands for a name of its own SELECT',
				"WITH 'x.y' AS m, m AS n SELECT 'a' AS x UNION ALL (WITH 'd.j' AS m SELECT joinGet(n, 'v', id) FROM d.src)",
			],
		])('%s', (_, asSelect) => {
			const model: SchemaModel = read(asSelect);

			expect(pairsOf(model, 'join')).toEqual([['d.j', 'd.v']]);
			expect(model.getUnresolvedReferences()).toEqual([]);
		});

		test.each([
			['a query beside', "SELECT joinGet(j, 'v', id) FROM d.src WHERE id IN (WITH 'other.j' AS j SELECT 1)"],
			['a lambda beside', "SELECT joinGet(j, 'v', id), arrayMap(x -> ('other.j' AS j), [id]) FROM d.src"],
			['a later SELECT of a UNION', "SELECT joinGet(j, 'v', id) FROM d.src UNION ALL (WITH 'other.j' AS j SELECT 1)"],
			['the call itself', "SELECT joinGet(j, 'v', id) AS j FROM d.src"],
		])('an alias of %s is not visible', (_, asSelect) => {
			expect(pairsOf(read(asSelect), 'join')).toEqual([['d.j', 'd.v']]);
		});

		test('a computed name is not a broken reference', () => {
			const model: SchemaModel = read("WITH concat('d', '.j') AS n SELECT joinGet(n, 'v', id) FROM d.src");

			expect(pairsOf(model, 'join')).toEqual([]);
			expect(model.getUnresolvedReferences()).toEqual([]);
		});
	});

	test('a joinGet inside a string is not a read', () => {
		expect(readersOf([source, own, view("'joinGet(\\'d.j\\')' AS note")], 'd.v')).toEqual([]);
	});

	test.each(['in', 'notIn', 'nullIn', 'globalIn', 'globalNotIn', 'inIgnoreSet'])(
		'%s() written as a function reads its set',
		(name) => {
			const model = new SchemaModel([source, own, view(`${name}(toString(id, 'a,b'), d.j)`)], [], true);

			expect(pairsOf(model, 'join')).toEqual([['d.j', 'd.v']]);
		},
	);

	test('in() in a column default reads its set', () => {
		expect(readersOf([own, withDefault('in((id, 1), d.j)')], 'd.t')).toEqual(['d.j']);
	});

	test.each([
		['a column as the second argument', 'in(src.id, src.ids)'],
		['a list', 'in(id, (1, 2))'],
		['another function that ends in in', 'min(id, d.j)'],
	])('in() with %s reads no table', (_, expression) => {
		const model = new SchemaModel([source, own, view(expression)], [], true);

		expect(pairsOf(model)).toEqual([['d.src', 'd.v']]);
		expect(model.getUnresolvedReferences()).toEqual([]);
	});
});

describe('SchemaModel dictionary references', () => {
	const source = makeTable('d', 'src');
	const dictionary = (parameters: string): ChTable =>
		makeTable('d', 'dict', {
			engine: 'Dictionary',
			engineFull: '',
			createCommand: `CREATE DICTIONARY d.dict (id UInt64) PRIMARY KEY id SOURCE (\n  CLICKHOUSE (\n    ${parameters}\n  )\n) LAYOUT (HASHED ())`,
		});

	test.each([
		"DB 'd' TABLE 'src' USER 'u' PASSWORD '[HIDDEN]'",
		"HOST 'localhost' PORT 9000 TABLE 'src' DB 'd'",
		"TABLE 'src'",
		"NAME collection TABLE 'src'",
	])('links a dictionary to its ClickHouse source table: %s', (parameters) => {
		expect(transitionsOf([source, dictionary(parameters)])).toEqual([['d.src', 'd.dict']]);
	});

	test('does not read a table name from inside a source query string', () => {
		const table = dictionary("QUERY 'SELECT 1 AS TABLE \\'src\\'' USER 'u'");

		expect(transitionsOf([source, table])).toEqual([]);
	});

	test('does not link a dictionary with an external source', () => {
		const table = makeTable('d', 'dict', {
			engine: 'Dictionary',
			engineFull: '',
			createCommand: "CREATE DICTIONARY d.dict (id UInt64) SOURCE (POSTGRESQL(DB 'd' TABLE 'src'))",
		});

		expect(transitionsOf([source, table])).toEqual([]);
	});

	test('links a Dictionary engine table to its dictionary', () => {
		const dict = makeTable('d', 'dict', { engine: 'Dictionary', engineFull: '' });
		const table = makeTable('d', 't', { engine: 'Dictionary', engineFull: "Dictionary('d.dict')" });

		expect(transitionsOf([dict, table])).toEqual([['d.dict', 'd.t']]);
	});

	test.each(['dictGet', 'dictGetOrDefault', 'dictHas', 'dictIsIn'])(
		'treats %s as a join with the dictionary',
		(name) => {
			const dict = makeTable('d', 'dict', { engine: 'Dictionary', engineFull: '' });
			const view = makeView(
				'd',
				'mv',
				`CREATE MATERIALIZED VIEW d.mv AS SELECT ${name}(\n  'd.dict',\n  'name', id) FROM d.src`,
			);
			const model = new SchemaModel([source, dict, view], [], true);

			expect(pairsOf(model, 'join')).toEqual([['d.dict', 'd.mv']]);
			expect(transitionsOf([source, dict, view], false)).toEqual([['d.src', 'd.mv']]);
		},
	);

	test('ignores a dictGet call written inside a string literal', () => {
		const dict = makeTable('d', 'dict', { engine: 'Dictionary', engineFull: '' });
		const view = makeView('d', 'v', "CREATE VIEW d.v AS SELECT 'dictGet(\\'d.dict\\', 1)'");

		expect(transitionsOf([dict, view], true)).toEqual([]);
	});
});

describe('SchemaModel IN table', () => {
	const source = makeTable('d', 'src');
	const set = makeTable('d', 'ids', { engine: 'Set', engineFull: 'Set' });

	test.each(['IN d.ids', 'IN (d.ids)', 'NOT IN (`d`.`ids`)', 'GLOBAL IN d.ids'])(
		'treats "%s" as a join with the table',
		(condition) => {
			const view = makeView('d', 'v', `CREATE VIEW d.v AS SELECT * FROM d.src WHERE id ${condition}`);

			expect(pairsOf(new SchemaModel([source, set, view], [], true), 'join')).toEqual([['d.ids', 'd.v']]);
			expect(transitionsOf([source, set, view], false)).toEqual([['d.src', 'd.v']]);
		},
	);

	test('does not treat a list of columns as a table', () => {
		const view = makeView('d', 'v', 'CREATE VIEW d.v AS SELECT * FROM d.src WHERE id IN (d.ids, d.src)');

		expect(pairsOf(new SchemaModel([source, set, view], [], true), 'join')).toEqual([]);
	});
});

describe('SchemaModel inner tables', () => {
	const source = makeTable('d', 'src');
	const view = makeView(
		'd',
		'mv',
		'CREATE MATERIALIZED VIEW d.mv ENGINE = MergeTree ORDER BY id AS SELECT id FROM d.src',
	);

	test('links a view without TO to its inner table named after the view uuid', () => {
		const inner = makeTable('d', `.inner_id.${view.uuid}`);

		expect(transitionsOf([source, view, inner])).toEqual([
			['d.src', 'd.mv'],
			['d.mv', `d..inner_id.${view.uuid}`],
		]);
	});

	test('links a view in an Ordinary database to its inner table named after the view', () => {
		const inner = makeTable('d', '.inner.mv');

		expect(transitionsOf([source, view, inner])).toEqual([
			['d.src', 'd.mv'],
			['d.mv', 'd..inner.mv'],
		]);
	});

	test('does not link a view to the inner table of another view', () => {
		const other = makeTable('d', '.inner_id.uuid-of-other');

		expect(transitionsOf([source, view, other])).toEqual([['d.src', 'd.mv']]);
	});

	const timeSeries = makeTable('d', 'ts', { engine: 'TimeSeries', engineFull: 'TimeSeries' });
	const toTarget = makeView('d', 'to_mv', 'CREATE MATERIALIZED VIEW d.to_mv TO d.src AS SELECT id FROM d.src');
	const dotted = makeView('d', 'a.b', 'CREATE MATERIALIZED VIEW d.`a.b` ENGINE = Memory AS SELECT id FROM d.src');

	test.each([
		['a view', 'd', `.inner_id.${view.uuid}`, 'd.mv'],
		['a view without a UUID', 'd', '.inner.mv', 'd.mv'],
		['a view with a dot in its name', 'd', '.inner.a.b', 'd.a.b'],
		['a TimeSeries table', 'd', `.inner_id.samples.${timeSeries.uuid}`, 'd.ts'],
		['a TimeSeries table without a UUID', 'd', '.inner.recentsamples.ts', 'd.ts'],
		['nothing, because it is in another database', 'other', `.inner_id.${view.uuid}`, null],
		['nothing, because the view writes to another table', 'd', `.inner_id.${toTarget.uuid}`, null],
		['nothing, because a view has no kinds', 'd', `.inner_id.samples.${view.uuid}`, null],
		['nothing, because a TimeSeries table always has a kind', 'd', `.inner_id.${timeSeries.uuid}`, null],
		['nothing, because a normal table owns none', 'd', `.inner_id.${source.uuid}`, null],
		['nothing, because its name is only similar', 'd', '.inner_id.fake', null],
		['nothing, because it is not an inner table', 'd', 'mv_copy', null],
	])('is created by %s', (_, database, name, expected) => {
		const inner = makeTable(database, name);
		const model = new SchemaModel([inner, source, view, timeSeries, toTarget, dotted], [], false);
		const owners = new Map(
			model.getTables(({ fullName, createdBy }): [string, string | null] => [fullName, createdBy]),
		);

		expect(owners.get(`${database}.${name}`)).toBe(expected);
		expect(pairsOf(model).filter(([, to]) => to === `${database}.${name}`)).toEqual(
			expected === null ? [] : [[expected, `${database}.${name}`]],
		);
	});

	test.each(['.tmp.inner_id.uuid-of-mv', '.tmp.inner.mv'])('leaves out %s, which exists during a refresh', (name) => {
		const model = new SchemaModel([source, view, makeTable('d', name)], [], false);

		expect(model.getTables(({ fullName }) => fullName)).toEqual(['d.src', 'd.mv']);
	});

	test('keeps a view with TO linked only to its target', () => {
		const target = makeTable('d', 'target');
		const toView = makeView('d', 'mv2', 'CREATE MATERIALIZED VIEW d.mv2 TO d.target AS SELECT id FROM d.src');

		expect(transitionsOf([source, target, toView])).toEqual([
			['d.mv2', 'd.target'],
			['d.src', 'd.mv2'],
		]);
	});
});

describe('SchemaModel Distributed links', () => {
	const local = makeTable('d', 'local');
	const distributed = makeTable('d', 'dist', {
		engine: 'Distributed',
		engineFull: "Distributed('default', 'd', 'local', rand())",
	});

	test('places the local table first when no view writes into the Distributed table', () => {
		const model = new SchemaModel([local, distributed], [], false);

		expect(pairsOf(model, 'distributed')).toEqual([['d.local', 'd.dist']]);
		expect(model.getDataFlow()).toEqual(model.getEdges());
		expect(pairsOf(model)).toEqual([['d.local', 'd.dist']]);
		expect(pairsOf(model, 'join')).toEqual([]);
	});

	test('places the Distributed table first when a materialized view writes into it', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv TO d.dist AS SELECT 1');
		const model = new SchemaModel([local, distributed, view], [], false);

		expect(pairsOf(model, 'distributed')).toEqual([['d.dist', 'd.local']]);
		expect(model.getDataFlow()).toEqual(model.getEdges());
		expect(pairsOf(model)).toEqual([
			['d.mv', 'd.dist'],
			['d.dist', 'd.local'],
		]);
	});

	test('uses the database of the Distributed table when the engine names none', () => {
		const table = makeTable('d', 'dist', { engine: 'Distributed', engineFull: "Distributed('c', '', 'local')" });

		expect(pairsOf(new SchemaModel([local, table], [], false), 'distributed')).toEqual([['d.local', 'd.dist']]);
	});

	test('skips the link when the local table is unknown or links are turned off', () => {
		expect(pairsOf(new SchemaModel([distributed], [], false))).toEqual([]);
		expect(pairsOf(new SchemaModel([local, distributed], [], false, false))).toEqual([]);
	});
});

describe('SchemaModel Buffer links', () => {
	const buffer = (engineFull: string): ChTable => makeTable('d', 'buffer', { engine: 'Buffer', engineFull });
	const limits = '1, 10, 100, 10000, 1000000, 10000000, 100000000';
	const target = makeTable('d', 'target');
	const local = makeTable('d', 'local');
	const distributed = makeTable('d', 'dist', {
		engine: 'Distributed',
		engineFull: "Distributed('default', 'd', 'local', rand())",
	});

	test.each([
		['names the database', `Buffer('d', 'target', ${limits})`],
		['leaves the database empty', `Buffer('', 'target', ${limits})`],
	])('lead to the table that it writes into when the engine %s', (_, engineFull) => {
		const model = new SchemaModel([target, buffer(engineFull)], [], false);

		expect(pairsOf(model)).toEqual([['d.buffer', 'd.target']]);
		expect(pairsOf(model, 'join')).toEqual([]);
		expect(model.getDataFlow()).toEqual(model.getEdges());
	});

	test.each([
		['has no target', `Buffer('d', '', ${limits})`],
		['points to itself', `Buffer('d', 'buffer', ${limits})`],
	])('are left out when it %s', (_, engineFull) => {
		const model = new SchemaModel([target, buffer(engineFull)], [], false);

		expect(pairsOf(model)).toEqual([]);
		expect(model.getDataFlow()).toEqual([]);
		expect(model.getUnresolvedReferences()).toEqual([]);
	});

	test('go through a Distributed table to its local table', () => {
		const model = new SchemaModel([local, distributed, buffer(`Buffer('d', 'dist', ${limits})`)], [], false);

		expect(pairsOf(model)).toEqual([
			['d.buffer', 'd.dist'],
			['d.dist', 'd.local'],
		]);
	});

	test('to a missing table are reported as a write', () => {
		const model = new SchemaModel([buffer(`Buffer('d', 'gone', ${limits})`)], [], false);

		expect(model.getUnresolvedReferences()).toEqual([
			{ table: 'd.buffer', reference: 'd.gone', direction: 'writes', type: 'data' },
		]);
	});
});

describe('SchemaModel reads of an object that passes its rows on', () => {
	const orders = makeTable('d', 'orders');
	const raw = makeTable('d', 'raw');
	const view = makeView('d', 'pass', 'CREATE MATERIALIZED VIEW d.pass TO d.orders AS SELECT id FROM d.raw');
	const buffer = makeTable('d', 'pass', {
		engine: 'Buffer',
		engineFull: "Buffer('d', 'orders', 1, 10, 100, 10000, 1000000, 10000000, 100000000)",
	});
	const distributed = makeTable('d', 'pass', {
		engine: 'Distributed',
		engineFull: "Distributed('default', 'd', 'orders', rand())",
	});
	const writer = makeView('d', 'writer', 'CREATE MATERIALIZED VIEW d.writer TO d.pass AS SELECT id FROM d.raw');
	const makeReader = (createCommand: string): ChTable => makeView('d', 'reader', createCommand);
	const readsOf = (...tables: ChTable[]): object[] =>
		new SchemaModel([orders, raw, ...tables], [], true).getDataFlow().filter(({ through }) => through);
	const passing: [string, ChTable[], object][] = [
		['a materialized view with TO', [view], {}],
		['a Buffer', [buffer], {}],
		['a Distributed table that is written', [distributed, writer], { distributed: 'd.pass' }],
	];

	describe.each(passing)('%s', (_, objects, link) => {
		test.each([
			['a view', 'CREATE VIEW d.reader AS SELECT id FROM d.pass', 'data'],
			[
				'a refreshable materialized view',
				'CREATE MATERIALIZED VIEW d.reader REFRESH EVERY 1 DAY TO d.raw AS SELECT id FROM d.pass',
				'data',
			],
			[
				'a materialized view that joins it',
				'CREATE MATERIALIZED VIEW d.reader TO d.other AS SELECT r.id FROM d.raw AS r JOIN d.pass AS o ON r.id = o.id',
				'join',
			],
		])('links its storage to %s', (__, createCommand, type) => {
			expect(readsOf(...objects, makeReader(createCommand))).toEqual([
				{ source: 'd.orders', target: 'd.reader', type, through: 'd.pass', ...link },
			]);
		});

		test('has no such link without a reader, or to a materialized view that its inserts run', () => {
			expect(readsOf(...objects)).toEqual([]);
			expect(
				readsOf(...objects, makeReader('CREATE MATERIALIZED VIEW d.reader TO d.other AS SELECT id FROM d.pass')),
			).toEqual([]);
		});
	});

	test('a chain of them gives the rows of every table behind', () => {
		const first = makeView('d', 'first', 'CREATE MATERIALIZED VIEW d.first TO d.pass AS SELECT id FROM d.raw');

		expect(readsOf(first, distributed, makeReader('CREATE VIEW d.reader AS SELECT id FROM d.first'))).toEqual([
			{ source: 'd.pass', target: 'd.reader', type: 'data', through: 'd.first' },
			{ source: 'd.orders', target: 'd.reader', type: 'data', through: 'd.first', distributed: 'd.pass' },
		]);
	});

	test('a Distributed table without links has no storage', () => {
		const reader = makeReader('CREATE VIEW d.reader AS SELECT id FROM d.pass');

		expect(
			new SchemaModel([orders, raw, distributed, writer, reader], [], true, false)
				.getDataFlow()
				.filter(({ through }) => through),
		).toEqual([]);
	});

	test('the table behind it is returned only if something reads it, and never for a Distributed table', () => {
		const reader = makeReader('CREATE VIEW d.reader AS SELECT id FROM d.pass');
		const onInserts = makeReader('CREATE MATERIALIZED VIEW d.reader TO d.other AS SELECT id FROM d.pass');
		const returned = (...tables: ChTable[]): string[] =>
			listReturnedTables(new SchemaModel([orders, raw, ...tables], [], true).getDataFlow(), 'd.pass');

		expect(returned(view, reader)).toEqual(['d.orders']);
		expect(returned(buffer, reader)).toEqual(['d.orders']);
		expect([returned(view), returned(buffer), returned(buffer, onInserts)]).toEqual([[], [], []]);
		expect(returned(distributed, writer, reader)).toEqual([]);
	});

	test('a Distributed table is written if its inserts run a materialized view', () => {
		const reader = makeReader('CREATE MATERIALIZED VIEW d.reader TO d.other AS SELECT id FROM d.pass');

		expect(pairsOf(new SchemaModel([orders, distributed, reader], [], true), 'distributed')).toEqual([
			['d.pass', 'd.orders'],
		]);
		expect(new SchemaModel([distributed, reader], [], true).getUnresolvedReferences()).toContainEqual({
			table: 'd.pass',
			reference: 'd.orders',
			direction: 'writes',
			type: 'distributed',
		});
	});
});

describe('SchemaModel table whose inserts run a materialized view', () => {
	test.each([
		['the first table', 'SELECT * FROM d.a JOIN d.b USING (id)', 'd.a'],
		['of a subquery', 'SELECT id FROM (SELECT id FROM (SELECT id FROM d.a))', 'd.a'],
		['of a query from WITH', 'WITH x AS (SELECT id FROM d.a), y AS (SELECT id FROM x) SELECT id FROM y', 'd.a'],
		['of a query from WITH that has the name of a table', 'WITH a AS (SELECT id FROM d.a) SELECT id FROM a', 'd.a'],
		['of the first SELECT of a UNION', 'SELECT id FROM d.a UNION ALL SELECT id FROM d.b', 'd.a'],
		['of joined tables in parentheses', 'SELECT id FROM (d.a CROSS JOIN d.b)', 'd.a'],
		['with an alias', 'SELECT b.id FROM d.a AS b', 'd.a'],
		['none for a table function', 'SELECT id FROM numbers(1)', null],
	])('is %s', (_, query, expected) => {
		const view = makeView('d', 'mv', `CREATE MATERIALIZED VIEW d.mv TO d.t AS ${query}`);
		const model = new SchemaModel([makeTable('d', 'a'), makeTable('d', 'b'), view], [], true);

		expect(model.getEntries().get('d.mv')?.definition.triggerTable).toBe(expected);
	});

	test.each([
		'CREATE MATERIALIZED VIEW d.v REFRESH EVERY 1 DAY TO d.t AS SELECT id FROM d.a',
		'CREATE VIEW d.v AS SELECT id FROM d.a',
	])('is missing for %s', (createCommand) => {
		const model = new SchemaModel([makeView('d', 'v', createCommand)], [], true);

		expect(model.getEntries().get('d.v')?.definition.triggerTable).toBeNull();
	});
});

describe('SchemaModel unresolved references', () => {
	const referencesOf = (tables: ChTable[], respectJoins = true): unknown =>
		new SchemaModel(tables, [], respectJoins).getUnresolvedReferences();

	const view = (createCommand: string): ChTable => makeTable('db', 'v', { engine: 'View', createCommand });

	test('there are none when every reference exists', () => {
		expect(referencesOf([makeTable('db', 'src'), view('CREATE VIEW db.v AS SELECT * FROM db.src')])).toEqual([]);
	});

	test('a missing source is a read', () => {
		expect(referencesOf([view('CREATE VIEW db.v AS SELECT * FROM db.gone')])).toEqual([
			{ table: 'db.v', reference: 'db.gone', direction: 'reads', type: 'data' },
		]);
	});

	test('a missing TO target is a write', () => {
		expect(
			referencesOf([
				makeTable('db', 'src'),
				makeTable('db', 'mv', {
					engine: 'MaterializedView',
					createCommand: 'CREATE MATERIALIZED VIEW db.mv TO db.gone AS SELECT * FROM db.src',
				}),
			]),
		).toEqual([{ table: 'db.mv', reference: 'db.gone', direction: 'writes', type: 'data' }]);
	});

	test('a missing joined table is a join, unless joins are ignored', () => {
		const tables = [makeTable('db', 'src'), view('CREATE VIEW db.v AS SELECT * FROM db.src JOIN db.gone USING id')];

		expect(referencesOf(tables)).toEqual([{ table: 'db.v', reference: 'db.gone', direction: 'reads', type: 'join' }]);
		expect(referencesOf(tables, false)).toEqual([]);
	});

	test('a source that is also joined is reported once, as data', () => {
		expect(referencesOf([view('CREATE VIEW db.v AS SELECT * FROM db.gone JOIN db.gone USING id')])).toEqual([
			{ table: 'db.v', reference: 'db.gone', direction: 'reads', type: 'data' },
		]);
	});

	test('a missing local table of a Distributed table is reported', () => {
		expect(
			referencesOf([makeTable('db', 'all', { engine: 'Distributed', engineFull: "Distributed('c', 'db', 'gone')" })]),
		).toEqual([{ table: 'db.all', reference: 'db.gone', direction: 'reads', type: 'distributed' }]);
	});

	const dictionary = (source: string): ChTable =>
		makeTable('db', 'dict', {
			engine: 'Dictionary',
			engineFull: '',
			createCommand: `CREATE DICTIONARY db.dict (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(${source}))`,
		});

	test.each([
		['a table on another server', "HOST 'other.internal' PORT 9000 DB 'db' TABLE 'gone'"],
		['a query on another server', "HOST '10.0.0.7' QUERY 'SELECT id FROM db.gone'"],
		[
			'a query on another server that reads a dictionary',
			"HOST '10.0.0.7' QUERY 'SELECT dictGet(\\'db.gone\\', \\'x\\', 1) AS id'",
		],
	])('a dictionary that loads from %s has no missing references', (_, source) => {
		expect(referencesOf([dictionary(source)])).toEqual([]);
	});

	test.each(["DB 'db' TABLE 'gone'", "HOST 'localhost' DB 'db' TABLE 'gone'", "HOST '127.0.0.1' DB 'db' TABLE 'gone'"])(
		'a dictionary that loads from this server reports its missing source: %s',
		(source) => {
			expect(referencesOf([dictionary(source)])).toEqual([
				{ table: 'db.dict', reference: 'db.gone', direction: 'reads', type: 'data' },
			]);
		},
	);

	test.each([
		["dictGet(\\'db.gone\\', \\'x\\', 1)", ['db.gone']],
		["dictGet(\\'gone\\', \\'x\\', 1)", []],
		["joinGet(\\'db.gone\\', \\'x\\', 1)", ['db.gone']],
		["joinGet(\\'gone\\', \\'x\\', 1)", ['default.gone']],
	])('a missing object that the query of a dictionary looks up: %s', (call, expected) => {
		expect(referencesOf([dictionary(`QUERY 'SELECT ${call} AS id'`)])).toEqual(
			expected.map((reference) => ({ table: 'db.dict', reference, direction: 'reads', type: 'join' })),
		);
	});

	test('a dictionary that loads from another server keeps its edge when the table also exists here', () => {
		expect(transitionsOf([makeTable('db', 'src'), dictionary("HOST 'other.internal' DB 'db' TABLE 'src'")])).toEqual([
			['db.src', 'db.dict'],
		]);
	});

	test.each([
		['a column of an aliased table', 'CREATE VIEW db.v AS SELECT * FROM db.src AS s WHERE 1 IN s.ids'],
		['a column in parentheses', 'CREATE VIEW db.v AS SELECT * FROM db.src AS s WHERE 1 IN (s.ids)'],
		['a negated IN', 'CREATE VIEW db.v AS SELECT * FROM db.src AS s WHERE 1 NOT IN s.ids'],
		['a column qualified by the table name', 'CREATE VIEW db.v AS SELECT * FROM db.src WHERE 1 IN src.ids'],
		['a quoted alias', 'CREATE VIEW db.v AS SELECT * FROM db.src AS `s` WHERE 1 IN `s`.ids'],
		['a column of a CTE', 'CREATE VIEW db.v AS WITH c AS (SELECT ids FROM db.src) SELECT * FROM c WHERE 1 IN c.ids'],
		['an element of an aliased tuple', 'CREATE VIEW db.v AS SELECT payload AS p FROM db.src WHERE 1 IN p.ids'],
	])('%s after IN is not a reference', (_, createCommand) => {
		expect(referencesOf([makeTable('db', 'src'), view(createCommand)])).toEqual([]);
	});

	test.each([
		['IN', 'CREATE VIEW db.v AS SELECT * FROM db.src AS s WHERE s.id IN db.gone'],
		['IN with parentheses', 'CREATE VIEW db.v AS SELECT * FROM db.src AS s WHERE s.id IN (db.gone)'],
	])('a missing table after %s is still reported', (_, createCommand) => {
		expect(referencesOf([makeTable('db', 'src'), view(createCommand)])).toEqual([
			{ table: 'db.v', reference: 'db.gone', direction: 'reads', type: 'join' },
		]);
	});

	describe('a dictionary', () => {
		const usesOf = (name: string): [string, ChTable][] => [
			['dictGet()', view(`CREATE VIEW db.v AS SELECT dictGet('${name}', 'x', id) FROM db.src`)],
			['dictGet() without quotes', view(`CREATE VIEW db.v AS SELECT dictGet(${name}, 'x', id) FROM db.src`)],
			['dictHas()', view(`CREATE VIEW db.v AS SELECT dictHas('${name}', id) FROM db.src`)],
			['naiveBayesClassifier()', view(`CREATE VIEW db.v AS SELECT naiveBayesClassifier('${name}', text) FROM db.src`)],
			['predictXGBoost()', view(`CREATE VIEW db.v AS SELECT predictXGBoost('${name}', id) FROM db.src`)],
			['assignCentroid()', view(`CREATE VIEW db.v AS SELECT assignCentroid(vec, '${name}') FROM db.src`)],
			['dictionary()', view(`CREATE VIEW db.v AS SELECT * FROM dictionary('${name}')`)],
			['JOIN dictionary()', view(`CREATE VIEW db.v AS SELECT * FROM db.src JOIN dictionary('${name}') AS d USING id`)],
			[
				'a column default',
				makeTable('db', 'v', {
					createCommand: `CREATE TABLE db.v (id UInt64, x String DEFAULT dictGet('${name}', 'x', id)) ENGINE = MergeTree`,
				}),
			],
			['ENGINE = Dictionary', makeTable('db', 'v', { engine: 'Dictionary', engineFull: `Dictionary('${name}')` })],
		];
		const source: ChTable = makeTable('db', 'src');

		test.each(usesOf('gone'))('without a database may be in the config of the server: %s', (_, table) => {
			expect(referencesOf([source, table])).toEqual([]);
		});

		test.each(usesOf('found'))('without a database is linked when it exists: %s', (_, table) => {
			expect(transitionsOf([source, makeTable('db', 'found'), table], true)).toContainEqual(['db.found', 'db.v']);
		});

		test.each(usesOf('db.gone'))('with a database is reported when it is missing: %s', (_, table) => {
			expect(referencesOf([source, table])).toEqual([expect.objectContaining({ reference: 'db.gone' })]);
		});
	});

	test.each([
		['id IN (SELECT id FROM db.gone)', ['db.gone']],
		["dictHas(\\'db.gone\\', id)", ['db.gone']],
		["dictHas(\\'gone\\', id)", []],
		['id IN gone', ['default.gone']],
		['1 IN ids', []],
		['1 IN src.ids', []],
	])('a missing object that the WHERE of a source reads: %s', (condition, expected) => {
		const createDictionary = (host: string): ChTable => dictionary(`${host}DB 'db' TABLE 'src' WHERE '${condition}'`);
		const find = (table: ChTable): string[] =>
			new SchemaModel([makeTable('db', 'src'), table], [makeColumn('db', 'src', 'ids', 1)], true)
				.getUnresolvedReferences()
				.map(({ reference }) => reference);

		expect(find(createDictionary(''))).toEqual(expected);
		expect(find(createDictionary("HOST 'other.internal' "))).toEqual([]);
	});

	describe('a name without a database after IN in the query of a dictionary', () => {
		const readMissing = (query: string, tables: ChTable[] = [makeTable('db', 'src')]): string[] =>
			new SchemaModel(
				[...tables, dictionary(`QUERY '${query}'`)],
				[makeColumn('db', 'src', 'id', 1), makeColumn('db', 'src', 'ids', 2)],
				true,
			)
				.getUnresolvedReferences()
				.map(({ reference }) => reference);

		test.each(['id IN gone', 'id NOT IN (gone)', 'in(id, gone)'])('is a missing table: %s', (condition) => {
			expect(readMissing(`SELECT id FROM db.src WHERE ${condition}`)).toEqual(['default.gone']);
		});

		test.each([
			['a column', 'SELECT id FROM db.src WHERE 1 IN ids'],
			['a column in in()', 'SELECT id FROM db.src WHERE in(1, ids)'],
			['a column of a joined table', 'SELECT 1 AS id FROM default.other JOIN db.src USING id WHERE 1 IN ids'],
			['a column of a subquery', 'SELECT id FROM (SELECT id, ids FROM db.src) WHERE 1 IN ids'],
			['an alias', 'WITH [1] AS list SELECT id FROM db.src WHERE id IN list'],
			['a common table', 'WITH list AS (SELECT 1) SELECT id FROM db.src WHERE id IN list'],
		])('is %s', (_, query) => {
			expect(readMissing(query, [makeTable('db', 'src'), makeTable('default', 'other')])).toEqual([]);
		});

		test('is reported when the columns of the table in FROM are not known', () => {
			expect(readMissing('SELECT id FROM db.lost WHERE id IN gone')).toEqual(['db.lost', 'default.gone']);
		});

		test('has no link to a table if it is a column', () => {
			const tables: ChTable[] = [makeTable('db', 'src'), makeTable('default', 'ids')];
			const loaded: ChTable = dictionary("QUERY 'SELECT id FROM db.src WHERE id IN ids'");
			const model = new SchemaModel([...tables, loaded], [makeColumn('db', 'src', 'ids', 1)], true);

			expect(pairsOf(model)).toEqual([['db.src', 'db.dict']]);
		});

		test('keeps its link when the table exists', () => {
			const tables: ChTable[] = [makeTable('db', 'src'), makeTable('default', 'allowed')];

			expect(transitionsOf([...tables, dictionary("QUERY 'SELECT id FROM db.src WHERE id IN allowed'")], true)).toEqual(
				[
					['db.src', 'db.dict'],
					['default.allowed', 'db.dict'],
				],
			);
		});
	});

	test('a missing table after FROM is reported even if an alias has the name of its database', () => {
		expect(referencesOf([view('CREATE VIEW db.v AS SELECT count() AS other FROM other.gone')])).toEqual([
			{ table: 'db.v', reference: 'other.gone', direction: 'reads', type: 'data' },
		]);
	});

	test('the candidate names of an inner table are not references', () => {
		expect(
			referencesOf([
				makeTable('db', 'src'),
				makeTable('db', 'mv', {
					engine: 'MaterializedView',
					createCommand: 'CREATE MATERIALIZED VIEW db.mv ENGINE = MergeTree ORDER BY id AS SELECT * FROM db.src',
				}),
			]),
		).toEqual([]);
	});
});
