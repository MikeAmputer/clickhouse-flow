import type { ChTable } from '../app/db/tables';
import { renameTables } from '../app/sandbox/rewrite';
import { canonicalizeDefinition, withoutDatabaseNames, type Normalization } from '../app/schema/canonical';
import { readDefinition, type ObjectDefinition } from '../app/schema/definition';
import { SchemaModel } from '../app/schema/SchemaModel';
import { engineRules } from '../app/schema/rules/engines';
import { functionRules } from '../app/schema/rules/functions';
import type { TableArgumentRule } from '../app/schema/rules/tableArguments';

type Case = {
	name: string;
	rule: TableArgumentRule;
	call: (database: string, table?: string) => string;
	readable: string;
	copied: string;
};

const fullNames: [write: (database: string, table: string) => string, readable: string][] = [
	[(database, table) => `'${database}.${table}'`, "'{db}.item'"],
	[(database, table) => `\`${database}.${table}\``, '`{db}.item`'],
	[(database, table) => `${database}.${table}`, 'item'],
	[(database, table) => `\`${database}\`.\`${table}\``, '`item`'],
];
const separateNames: typeof fullNames = [
	[(database, table) => `'${database}', '${table}'`, "'{db}', 'item'"],
	[(database, table) => `${database}, ${table}`, "'{db}', item"],
	[(database, table) => `\`${database}\`, \`${table}\``, "'{db}', `item`"],
];
const linkedEngines: ReadonlySet<string> = new Set(['Dictionary', 'Distributed', 'Buffer']);

const isEngine = (name: string): boolean => /^[A-Z]/.test(name);

const composeCases = (rule: TableArgumentRule, name: string): Case[] => {
	const { form, position, separateAt = [] }: TableArgumentRule = rule;
	const compose = (forms: typeof fullNames, count: number): Case[] =>
		forms.map(([write, readable]) => {
			const wrap = (names: string): string =>
				`${name}(${[...Array(position).fill("'x'"), names, ...Array(count).fill("'y'")].join(', ')})`;

			return {
				name: wrap(write('shop', 'item')),
				rule,
				call: (database, table = 'item') => wrap(write(database, table)),
				readable: wrap(readable),
				copied: wrap(rule.kind === 'table' ? "'box', 'copy'" : "'box.copy'"),
			};
		});
	const separate: Case[] = compose(separateNames, 1);

	switch (form) {
		case 'full-name':
			return compose(fullNames, 1);
		case 'separate':
			return separate;
		case 'by-count':
			return separateAt.flatMap((count) => [...compose(fullNames, count - 2), ...compose(separateNames, count - 2)]);
		case 'by-dot':
			return [...compose(fullNames, 0), ...compose(fullNames, 2), ...separate];
	}
};

const cases: Case[] = [...functionRules, ...engineRules].flatMap(({ names, table }) =>
	table ? names.flatMap((name) => composeCases(table, name.replace('*', ''))) : [],
);

const options = (database: string): Normalization => ({
	databases: new Set([database]),
	ownerNames: new Map(),
	maskEnvironment: false,
	ignoreReplication: false,
});

const composeSql = (call: string, { kind }: TableArgumentRule): string => {
	if (isEngine(call)) {
		return `CREATE TABLE v (id UInt64) ENGINE = ${call}`;
	}

	return kind === 'dictionary' || kind === 'join-table'
		? `CREATE VIEW v AS SELECT ${call}`
		: `CREATE VIEW v AS SELECT * FROM ${call}`;
};

const define = (createCommand: string): { table: ChTable; definition: ObjectDefinition } => ({
	table: {
		database: 'main',
		name: 'v',
		engine: 'View',
		engineFull: '',
		createCommand,
		asSelect: null,
		uuid: '',
		hasOwnData: false,
		hasStats: false,
		partitionKey: '',
		sortingKey: '',
		primaryKey: '',
		samplingKey: '',
	},
	definition: readDefinition({ database: 'main', createCommand }),
});

const canonical = (sql: string, database: string): string =>
	canonicalizeDefinition(define(sql), options(database)).whole;

describe('a table in the arguments of a function or an engine', () => {
	test.each(cases)('$name: the database does not matter in a comparison', ({ call, rule }) => {
		const prod: string = canonical(composeSql(call('prod'), rule), 'prod');

		expect(canonical(composeSql(call('dev'), rule), 'dev')).toBe(prod);
		expect(canonical(composeSql(call('other'), rule), 'dev')).not.toBe(prod);
		expect(canonical(composeSql(call('dev', 'another'), rule), 'dev')).not.toBe(prod);
	});

	test.each(cases)('$name: the panel hides the database', ({ call, rule, readable }) => {
		expect(withoutDatabaseNames(define(composeSql(call('shop'), rule)), options('shop'))).toBe(
			composeSql(readable, rule),
		);
	});

	test.each(cases.filter(({ rule, name }) => rule.kind !== 'other' || linkedEngines.has(name.split('(')[0])))(
		'$name: is linked to the table',
		({ call, rule }) => {
			const target: ChTable = {
				...define('CREATE TABLE shop.item (id UInt64) ENGINE = Memory').table,
				database: 'shop',
				name: 'item',
			};
			const model: SchemaModel = new SchemaModel([target, define(composeSql(call('shop'), rule)).table], []);

			expect(model.getEdges()).toHaveLength(1);
			expect(model.getUnresolvedReferences()).toEqual([]);
		},
	);

	test.each(cases.filter(({ rule }) => rule.kind !== 'other'))(
		'$name: the sandbox puts its copy there',
		({ call, rule, copied }) => {
			const sql: string = composeSql(call('shop'), rule);
			const renames = new Map([['shop.item', { database: 'box', table: 'copy' }]]);

			expect(
				renameTables(
					{ sql, names: define(sql).definition.names },
					{ renames, database: 'main', joinGetDatabases: ['main'], calls: [] },
				).sql,
			).toBe(composeSql(copied, rule));
		},
	);
});

describe('an alias of a full name', () => {
	const sql = (database: string): string =>
		`CREATE VIEW v AS SELECT '${database}.item' AS d, dictGet(d, 'x', 1), dictHas(d, 1), joinGet(d, 'x', 1)`;

	test('the database does not matter in a comparison', () => {
		expect(canonical(sql('dev'), 'dev')).toBe(canonical(sql('prod'), 'prod'));
		expect(canonical(sql('other'), 'dev')).not.toBe(canonical(sql('prod'), 'prod'));
	});
});

describe('an argument that is not a full name', () => {
	test.each([
		['a pattern of merge()', "merge('DB.item')"],
		['the only name in loop()', 'loop(DB)'],
		['the only name in remote()', "remote('x', 'DB')"],
		['the host of remote()', "remote('DB', 'shop', 'item')"],
		['a table after its database', "remote('x', 'shop', 'DB')"],
		['a selector', "timeSeriesSelector(item, 'DB.metric')"],
		['the only name in timeSeriesSelector()', "timeSeriesSelector(DB, 'up', 1, 2, 'tags')"],
		['the only name in prometheusQuery()', "prometheusQuery(DB, 'up', now())"],
		['a name of three parts', 'loop(DB.item.id)'],
	])('%s is kept', (_, call) => {
		const read = (database: string): string =>
			canonical(`CREATE VIEW v AS SELECT * FROM ${call.replace('DB', database)}`, database);

		expect(read('dev')).not.toBe(read('prod'));
	});

	test('named arguments and settings are not counted', () => {
		const read = (database: string): string =>
			canonical(
				`CREATE VIEW v AS SELECT * FROM timeSeriesSelector(${database}.item, 'up', min_time = 1, max_time = 2)`,
				database,
			);

		expect(read('dev')).toBe(read('prod'));
	});
});

test.each([
	['[[0.0, 1.0]]', []],
	['[[0.0]]::Array(Array(Float32))', []],
	['c', []],
	["concat('a', '.b')", ["concat('a', '.b')"]],
])('assignCentroid may get an array instead of the name of a dictionary: %s', (centroids, computedNames) => {
	const sql = `CREATE VIEW v AS WITH [[1.0]] AS c SELECT assignCentroid(vec, ${centroids}) FROM shop.item`;

	expect(define(sql).definition.computedNames).toEqual(computedNames);
});
