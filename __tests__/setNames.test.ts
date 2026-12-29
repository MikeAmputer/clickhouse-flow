import type { ChColumn } from '../app/db/columns';
import type { ChTable } from '../app/db/tables';
import { createCatalog } from '../app/schema/catalog';
import { readDefinition } from '../app/schema/definition';
import { SchemaModel, type TableEntry } from '../app/schema/SchemaModel';
import { listStatementNames } from '../app/schema/setNames';

const makeTable = (name: string, createCommand = `CREATE TABLE shop.${name} (id UInt64) ENGINE = Memory`): ChTable =>
	({ database: 'shop', name, engine: '', engineFull: '', createCommand }) as ChTable;

const columns: ChColumn[] = Object.entries({ orders: ['id', 'ids', 'tags.ids'], plain: ['id'], v: ['id', 'tags.ids'] })
	.flatMap(([table, names]) => names.map((name, position) => ({ table, name, position })))
	.map((column) => ({ ...column, database: 'shop', type: 'UInt64', defaultKind: '', defaultExpression: '' }));

const listSets = (createCommand: string): string[] => {
	const model = new SchemaModel(
		[makeTable('orders'), makeTable('plain'), makeTable('v', createCommand)],
		columns,
		true,
	);
	const entry: TableEntry = model.getEntries().get('shop.v') as TableEntry;

	return listStatementNames(entry, createCatalog(model.getEntries())).flatMap((use) =>
		use.kind === 'set' && !use.isCommonTable ? [use.node.parts.map(({ text }) => text).join('.')] : [],
	);
};

describe('names after IN in a query', () => {
	test.each([
		['a column', 'SELECT id FROM shop.orders WHERE id IN ids'],
		['a column with its table', 'SELECT id FROM shop.orders WHERE id IN orders.ids'],
		['a column with an alias', 'SELECT id FROM shop.orders AS o WHERE id IN (o.ids)'],
		['a column in in()', 'SELECT in(o.id, o.ids) FROM shop.orders AS o'],
		['a Nested column', 'SELECT id FROM shop.orders WHERE id IN tags.ids'],
		['a column of a subquery', 'SELECT id FROM (SELECT id, ids FROM shop.orders) WHERE id IN ids'],
		['a column of a common table', 'WITH c AS (SELECT id, ids FROM shop.orders) SELECT id FROM c WHERE id IN ids'],
		['an argument of a lambda', 'SELECT arrayExists(ids -> 1 IN ids, [[1]]) FROM shop.plain'],
		['an alias around the query', 'WITH [1] AS ids SELECT id FROM shop.plain WHERE id IN (SELECT 1 WHERE 1 IN ids)'],
		['the table in FROM', 'SELECT id FROM shop.plain WHERE id IN plain'],
		['the alias in FROM', 'SELECT id FROM shop.plain AS x WHERE id IN x'],
	])('%s is not a table', (_, query) => {
		expect(listSets(`CREATE VIEW shop.v AS ${query}`)).toEqual([]);
	});

	test.each([
		['a column that a subquery hides', 'SELECT id FROM (SELECT id FROM shop.orders) WHERE id IN ids', 'ids'],
		['an alias of another SELECT', 'SELECT id FROM shop.plain WHERE id IN ids UNION ALL SELECT 5 AS ids', 'ids'],
		['an alias inside a subquery', 'SELECT id FROM shop.plain WHERE id IN (SELECT 5 AS ids) AND id IN ids', 'ids'],
		['a table around the query', 'SELECT id FROM shop.plain AS x WHERE id IN (SELECT 1 WHERE 1 IN x)', 'x'],
		['a database', 'SELECT id FROM shop.plain WHERE id IN o.ids', 'o.ids'],
		[
			'a database with the name of an alias elsewhere',
			'SELECT id FROM shop.plain WHERE id IN o.ids UNION ALL SELECT o.id FROM shop.orders AS o',
			'o.ids',
		],
	])('%s does not hide a table', (_, query, name) => {
		expect(listSets(`CREATE VIEW shop.v AS ${query}`)).toEqual([name]);
	});
});

test('a column of the SELECT around it may also be a table, because the old analyzer does not see it', () => {
	expect(
		listSets(
			'CREATE VIEW shop.v AS SELECT id FROM shop.orders WHERE id IN (SELECT id FROM shop.plain WHERE id IN ids)',
		),
	).toEqual(['ids']);
});

test('outside of a query, only a column of the table itself is not a table', () => {
	const createCommand =
		'CREATE TABLE shop.v (id UInt64, `tags.ids` Array(UInt64), a Bool DEFAULT id IN tags.ids, b Bool DEFAULT id IN o.ids) ENGINE = Memory';

	expect(listSets(createCommand)).toEqual(['o.ids']);
});

test('a definition lists the computed names of dictionaries, also in the source of a dictionary', () => {
	const computedNamesOf = (createCommand: string): string[] =>
		readDefinition({ database: 'shop', createCommand }).computedNames;

	expect(computedNamesOf("CREATE VIEW v AS SELECT dictGet(concat('a', '.b'), 'x', 1), dictHas('a.b', 1)")).toEqual([
		"concat('a', '.b')",
	]);
	expect(
		computedNamesOf(
			"CREATE DICTIONARY d (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT 1 WHERE dictHas(lower(''A''), 1)'))",
		),
	).toEqual(["lower('A')"]);
});
