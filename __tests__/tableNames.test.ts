import type { ChTable } from '../app/db/tables';
import { compareSchemas, type SchemaSide } from '../app/schema/diff';
import { quoteIdentifier, quoteString } from '../app/schema/parser';
import { SchemaModel } from '../app/schema/SchemaModel';

type Quote = (name: string) => string;

type Place = [name: string, engine: string, write: (database: string, table: string) => string];

const view = (rest: string): string => `CREATE VIEW NAME AS SELECT 1 ${rest}`;

const table = (engine: string): string => `CREATE TABLE NAME (id UInt64) ENGINE = ${engine}`;

const dictionary = (source: string): string =>
	`CREATE DICTIONARY NAME (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(${source})) LIFETIME(1) LAYOUT(FLAT())`;

const places: Place[] = [
	['FROM', 'View', (database, name) => view(`FROM ${database}.${name}`)],
	['a subquery', 'View', (database, name) => view(`FROM (SELECT * FROM ${database}.${name})`)],
	['JOIN', 'View', (database, name) => view(`FROM numbers(1) AS n JOIN ${database}.${name} AS x ON 1`)],
	['IN', 'View', (database, name) => view(`WHERE 1 IN ${database}.${name}`)],
	['in()', 'View', (database, name) => view(`WHERE in(1, ${database}.${name})`)],
	['dictGet()', 'View', (database, name) => view(`WHERE dictGet(${database}.${name}, 'a', 1)`)],
	['joinGet()', 'View', (database, name) => view(`WHERE joinGet(${database}.${name}, 'a', 1)`)],
	['dictionary()', 'View', (database, name) => view(`FROM dictionary(${database}.${name})`)],
	[
		'TO',
		'MaterializedView',
		(database, name) => `CREATE MATERIALIZED VIEW NAME TO ${database}.${name} AS SELECT 1 FROM numbers(1)`,
	],
	['Buffer', 'Buffer', (database, name) => table(`Buffer(${database}, ${name}, 1, 1, 1, 1, 1, 1, 1)`)],
	['Distributed', 'Distributed', (database, name) => table(`Distributed('c', ${database}, ${name})`)],
	['Dictionary', 'Dictionary', (database, name) => table(`Dictionary(${database}.${name})`)],
	['TABLE and DB of a source', 'Dictionary', (database, name) => dictionary(`TABLE ${name} DB ${database}`)],
	[
		'QUERY of a source',
		'Dictionary',
		(database, name) => dictionary(`QUERY ${quoteString(`SELECT id FROM ${database}.${name}`)}`),
	],
];

const plain: Quote = (name) => name;

const doubleQuoted: Quote = (name) => `"${name}"`;

const names: [name: string, database: string, table: string, quote: Quote][] = [
	['no quotes', 'shop', 'orders', plain],
	['backticks', 'shop', 'orders', quoteIdentifier],
	['double quotes', 'shop-prod', 'my-orders', doubleQuoted],
	['a dash', 'shop-prod', 'my-orders', quoteIdentifier],
	['a space', 'shop prod', 'my orders', quoteIdentifier],
	['a dot', 'shop', 'orders.old', quoteIdentifier],
	['a backtick', 'shop', 'my`orders', quoteIdentifier],
	['letters of another alphabet', 'магазин', 'заказы', quoteIdentifier],
];

const cases = places.flatMap(([place, engine, write]) =>
	names.map(([name, database, target, quote]) => ({ place, name, engine, write, database, target, quote })),
);

const makeTable = (database: string, name: string, engine: string, createCommand: string): ChTable => ({
	database,
	name,
	uuid: '',
	engine,
	engineFull: '',
	createCommand: createCommand.replace('NAME', `${quoteIdentifier(database)}.${quoteIdentifier(name)}`),
	asSelect: null,
	hasOwnData: true,
	hasStats: true,
	partitionKey: '',
	sortingKey: '',
	primaryKey: '',
	samplingKey: '',
});

describe('a table is found however its name is written', () => {
	test.each(cases)('$place, $name', ({ engine, write, database, target, quote }) => {
		const compose = (from: string): SchemaSide => ({
			databases: [from],
			tables: [
				makeTable(from, target, 'MergeTree', table('MergeTree ORDER BY id')),
				makeTable(from, 'reader', engine, write(quote(from), quote(target))),
			],
			columns: [],
		});
		const model: SchemaModel = new SchemaModel(compose(database).tables, [], true, true);
		const comparison = compareSchemas(compose(database), compose(`${database}2`), {
			respectJoins: true,
			linkDistributed: true,
			ignoreReplication: false,
		});

		expect(model.getEdges()).toHaveLength(1);
		expect(model.getUnresolvedReferences()).toEqual([]);
		expect(comparison.ok && comparison.diff.objects.map(({ status }) => status)).toEqual(['same', 'same']);
	});
});
