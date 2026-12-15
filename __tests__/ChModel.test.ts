import { ChModel } from '../app/classes/ChModel';
import type { ChTable } from '../app/db/tables';
import type { ChColumn } from '../app/db/columns';

const makeTable = (database: string, name: string, overrides: Partial<ChTable> = {}): ChTable => ({
	database,
	name,
	uuid: `uuid-of-${name}`,
	engine: 'MergeTree',
	engineFull: 'MergeTree ORDER BY tuple()',
	createCommand: `CREATE TABLE ${database}.${name} (id UInt64) ENGINE = MergeTree ORDER BY tuple()`,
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

const transitionsOf = (tables: ChTable[], respectJoins: boolean = false): [source: string, target: string][] =>
	new ChModel(tables, [], respectJoins).getTransitions();

describe('ChModel entries', () => {
	test('keys tables by database-qualified name', () => {
		const model = new ChModel([makeTable('a', 't'), makeTable('b', 't')], [], false);

		expect(model.getTables((e) => e.fullName)).toEqual(['a.t', 'b.t']);
	});

	test('plain tables have kind "table"', () => {
		const model = new ChModel([makeTable('d', 't')], [], false);

		expect(model.getTables((e) => e.kind)).toEqual(['table']);
	});

	test('MaterializedView engine without REFRESH is a plain materialized view', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv TO d.t AS SELECT 1');
		const model = new ChModel([view], [], false);

		expect(model.getTables((e) => e.kind)).toEqual(['materialized-view']);
	});

	test('MaterializedView engine with REFRESH is refreshable and carries the parsed strategy', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv REFRESH EVERY 1 HOUR TO d.t AS SELECT 1');
		const [entry] = new ChModel([view], [], false).getTables((e) => e);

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
		const [entry] = new ChModel([view], [], false).getTables((e) => e);

		expect(entry.kind === 'refreshable-materialized-view' && entry.refresh.dependsOn).toEqual(['d.other']);
	});

	test('REFRESH text in a non-MaterializedView engine does not make it refreshable', () => {
		const table = makeTable('d', 't', { createCommand: "CREATE TABLE d.t (id UInt64) COMMENT 'REFRESH EVERY 1 HOUR'" });

		expect(new ChModel([table], [], false).getTables((e) => e.kind)).toEqual(['table']);
	});

	test('getTables applies the mapper to every entry in insertion order', () => {
		const model = new ChModel([makeTable('d', 'b'), makeTable('d', 'a'), makeTable('d', 'c')], [], false);

		expect(model.getTables((e) => e.table.name)).toEqual(['b', 'a', 'c']);
	});
});

describe('ChModel columns', () => {
	test('attaches columns to their table sorted by position', () => {
		const columns = [makeColumn('d', 't', 'c', 3), makeColumn('d', 't', 'a', 1), makeColumn('d', 't', 'b', 2)];
		const model = new ChModel([makeTable('d', 't')], columns, false);

		expect(model.getTables((e) => e.columns.map((c) => c.name))).toEqual([['a', 'b', 'c']]);
	});

	test('keeps columns of different tables apart, including same table name in another database', () => {
		const columns = [makeColumn('a', 't', 'in_a', 1), makeColumn('b', 't', 'in_b', 1)];
		const model = new ChModel([makeTable('a', 't'), makeTable('b', 't')], columns, false);

		expect(model.getTables((e) => e.columns.map((c) => c.name))).toEqual([['in_a'], ['in_b']]);
	});

	test('ignores columns whose table is not loaded', () => {
		const model = new ChModel([makeTable('d', 't')], [makeColumn('d', 'missing', 'x', 1)], false);

		expect(model.getTables((e) => e.columns)).toEqual([[]]);
	});

	test('tables without columns get an empty list', () => {
		expect(new ChModel([makeTable('d', 't')], [], false).getTables((e) => e.columns)).toEqual([[]]);
	});
});

describe('ChModel transitions', () => {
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

describe('ChModel JOIN handling', () => {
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
		expect(new ChModel([left, right, view], [], false).getTransitions()).toHaveLength(1);
	});

	test('only edges added by respectJoins are join transitions', () => {
		expect(new ChModel([left, right, view], [], true).getJoinTransitions()).toEqual([['d.right', 'd.mv']]);
		expect(new ChModel([left, right, view], [], false).getJoinTransitions()).toEqual([]);
	});

	test('comma-joined tables are join transitions', () => {
		const v = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.left, d.right');

		expect(new ChModel([left, right, v], [], true).getJoinTransitions()).toEqual([['d.right', 'd.mv']]);
	});

	test('a table in both FROM and JOIN is not a join transition', () => {
		const v = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.left JOIN d.right ON 1 UNION ALL SELECT * FROM d.right',
		);

		expect(new ChModel([left, right, v], [], true).getJoinTransitions()).toEqual([]);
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

describe('ChModel comma-separated FROM', () => {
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

describe('ChModel regex robustness', () => {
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

describe('ChModel known limitations', () => {
	const source = makeTable('d', 'src');
	const other = makeTable('d', 'other');

	test('FROM inside a function call such as EXTRACT is treated as a source', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv AS SELECT extract(DAY FROM d.src ) WHERE 1');

		expect(transitionsOf([source, view])).toEqual([['d.src', 'd.mv']]);
	});

	test('a subquery in a comma-separated FROM list hides the tables after it', () => {
		const view = makeView(
			'd',
			'mv',
			'CREATE MATERIALIZED VIEW d.mv AS SELECT * FROM d.src AS a, (SELECT 1) AS s, d.other AS c WHERE 1',
		);

		expect(transitionsOf([source, other, view], true)).toEqual([['d.src', 'd.mv']]);
	});
});

describe('ChModel dictionary references', () => {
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
			const model = new ChModel([source, dict, view], [], true);

			expect(model.getJoinTransitions()).toEqual([['d.dict', 'd.mv']]);
			expect(transitionsOf([source, dict, view], false)).toEqual([['d.src', 'd.mv']]);
		},
	);

	test('ignores a dictGet call written inside a string literal', () => {
		const dict = makeTable('d', 'dict', { engine: 'Dictionary', engineFull: '' });
		const view = makeView('d', 'v', "CREATE VIEW d.v AS SELECT 'dictGet(\\'d.dict\\', 1)'");

		expect(transitionsOf([dict, view], true)).toEqual([]);
	});
});

describe('ChModel IN table', () => {
	const source = makeTable('d', 'src');
	const set = makeTable('d', 'ids', { engine: 'Set', engineFull: 'Set' });

	test.each(['IN d.ids', 'IN (d.ids)', 'NOT IN (`d`.`ids`)', 'GLOBAL IN d.ids'])(
		'treats "%s" as a join with the table',
		(condition) => {
			const view = makeView('d', 'v', `CREATE VIEW d.v AS SELECT * FROM d.src WHERE id ${condition}`);

			expect(new ChModel([source, set, view], [], true).getJoinTransitions()).toEqual([['d.ids', 'd.v']]);
			expect(transitionsOf([source, set, view], false)).toEqual([['d.src', 'd.v']]);
		},
	);

	test('does not treat a list of columns as a table', () => {
		const view = makeView('d', 'v', 'CREATE VIEW d.v AS SELECT * FROM d.src WHERE id IN (d.ids, d.src)');

		expect(new ChModel([source, set, view], [], true).getJoinTransitions()).toEqual([]);
	});
});

describe('ChModel inner tables', () => {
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

	test('keeps a view with TO linked only to its target', () => {
		const target = makeTable('d', 'target');
		const toView = makeView('d', 'mv2', 'CREATE MATERIALIZED VIEW d.mv2 TO d.target AS SELECT id FROM d.src');

		expect(transitionsOf([source, target, toView])).toEqual([
			['d.mv2', 'd.target'],
			['d.src', 'd.mv2'],
		]);
	});
});

describe('ChModel Distributed links', () => {
	const local = makeTable('d', 'local');
	const distributed = makeTable('d', 'dist', {
		engine: 'Distributed',
		engineFull: "Distributed('default', 'd', 'local', rand())",
	});

	test('places the local table first when no view writes into the Distributed table', () => {
		const model = new ChModel([local, distributed], [], false);

		expect(model.getDistributedTransitions()).toEqual([['d.local', 'd.dist']]);
		expect(model.getTransitions()).toEqual([['d.local', 'd.dist']]);
		expect(model.getJoinTransitions()).toEqual([]);
	});

	test('places the Distributed table first when a materialized view writes into it', () => {
		const view = makeView('d', 'mv', 'CREATE MATERIALIZED VIEW d.mv TO d.dist AS SELECT 1');
		const model = new ChModel([local, distributed, view], [], false);

		expect(model.getDistributedTransitions()).toEqual([['d.dist', 'd.local']]);
		expect(model.getTransitions()).toEqual([
			['d.mv', 'd.dist'],
			['d.dist', 'd.local'],
		]);
	});

	test('uses the database of the Distributed table when the engine names none', () => {
		const table = makeTable('d', 'dist', { engine: 'Distributed', engineFull: "Distributed('c', '', 'local')" });

		expect(new ChModel([local, table], [], false).getDistributedTransitions()).toEqual([['d.local', 'd.dist']]);
	});

	test('skips the link when the local table is unknown or links are turned off', () => {
		expect(new ChModel([distributed], [], false).getTransitions()).toEqual([]);
		expect(new ChModel([local, distributed], [], false, false).getTransitions()).toEqual([]);
	});
});
