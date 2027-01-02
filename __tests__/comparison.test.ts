import { buildComparisonFlow, type ComparisonFlow } from '../app/canvas/comparison';
import type { ComparisonSideInfo } from '../app/actions';
import type { TableProps } from '../app/components/TableCard';
import type { ChColumn } from '../app/db/columns';
import type { ChTable } from '../app/db/tables';
import type { StylingConfig } from '../app/config';

const makeTable = (
	database: string,
	name: string,
	{ engineFull = 'MergeTree ORDER BY id', ...overrides }: Partial<ChTable> = {},
): ChTable => ({
	database,
	name,
	uuid: '',
	engine: 'MergeTree',
	engineFull,
	createCommand: `CREATE TABLE ${database}.${name} (id UInt64) ENGINE = ${engineFull}`,
	asSelect: null,
	hasOwnData: true,
	hasStats: true,
	partitionKey: '',
	sortingKey: 'id',
	primaryKey: 'id',
	samplingKey: '',
	...overrides,
});

const makeView = (database: string, name: string, query: string): ChTable =>
	makeTable(database, name, {
		engine: 'View',
		engineFull: '',
		createCommand: `CREATE VIEW ${database}.${name} (\`id\` UInt64) AS ${query}`,
		asSelect: query,
		hasOwnData: false,
		hasStats: false,
		sortingKey: '',
		primaryKey: '',
	});

const makeColumn = (database: string, name: string, type: string, overrides: Partial<ChColumn> = {}): ChColumn => ({
	database,
	table: 't',
	name,
	type,
	position: 0,
	defaultKind: '',
	defaultExpression: '',
	...overrides,
});

const side = (database: string, tables: ChTable[], columns: ChColumn[] = []): ComparisonSideInfo => ({
	databases: [database],
	info: {
		tables,
		columns: columns.map((column, index) => ({ ...column, position: index + 1 })),
	},
});

const stylingConfig: StylingConfig = {
	joinEdgeStyle: 'DASHED',
	distributedEdgeStyle: 'DOTTED',
	influenceEdgeStyle: 'NONE',
	engineArgumentsStyle: 'SHORTEN_LONG',
	materializedViewStyle: 'AS_SELECT',
};

const build = (base: ComparisonSideInfo, target: ComparisonSideInfo): ComparisonFlow => {
	const result = buildComparisonFlow(base, target, stylingConfig);

	if (!result.ok) {
		throw new Error(result.error);
	}

	return result.flow;
};

const tableOf = (flow: ComparisonFlow, name: string): TableProps =>
	flow.tableNodes.find((node) => node.table.fullName === name)?.table as TableProps;

const compareTable = (base: Partial<ChTable>, target: Partial<ChTable>): TableProps =>
	tableOf(build(side('prod', [makeTable('prod', 't', base)]), side('dev', [makeTable('dev', 't', target)])), 't');

describe('buildComparisonFlow', () => {
	test('draws the objects of both databases, without their database names', () => {
		const flow = build(
			side('prod', [makeTable('prod', 'orders'), makeTable('prod', 'legacy')]),
			side('dev', [makeTable('dev', 'orders'), makeTable('dev', 'clicks')]),
		);

		expect(flow.tableNodes.map(({ table }) => [table.presentationName, table.diff?.status])).toEqual([
			['clicks', 'added'],
			['legacy', 'removed'],
			['orders', 'same'],
		]);
	});

	test('counts the objects by status', () => {
		const kafka = (database: string, brokers: string): ChTable =>
			makeTable(database, 'queue', {
				engine: 'Kafka',
				engineFull: `Kafka('${brokers}', 'clicks', 'group', 'JSONEachRow')`,
				createCommand: `CREATE TABLE ${database}.queue (id UInt64) ENGINE = Kafka('${brokers}', 'clicks', 'group', 'JSONEachRow')`,
			});
		const flow = build(
			side('prod', [makeTable('prod', 'orders'), makeTable('prod', 'legacy'), kafka('prod', 'kafka-1:9092')]),
			side('dev', [
				makeTable('dev', 'orders', { sortingKey: 'id, ts' }),
				makeTable('dev', 'clicks'),
				kafka('dev', 'localhost:9092'),
			]),
		);

		expect(flow.summary).toEqual({ added: 1, removed: 1, changed: 1, environment: 1 });
	});

	test('statistics are not offered', () => {
		expect(compareTable({}, {}).hasStats).toBe(false);
	});

	test('fails when the databases cannot be matched', () => {
		const result = buildComparisonFlow(
			{ ...side('prod', []), databases: ['raw', 'marts'] },
			{ ...side('dev', []), databases: ['raw_dev', 'marts_dev'] },
			stylingConfig,
		);

		expect(result).toEqual({ ok: false, error: expect.stringContaining('database names match') });
	});
});

describe('table labels', () => {
	test.each<[string, Partial<ChTable>, string | null]>([
		['same', {}, null],
		['sorting and primary key', { sortingKey: 'ts', primaryKey: 'ts' }, 'changed: sorting key, primary key'],
		['partition key', { partitionKey: 'ts' }, 'changed: partition key'],
		['sampling key', { samplingKey: 'id' }, 'changed: sampling key'],
		['engine', { engine: 'Log', engineFull: 'Log' }, 'changed: engine'],
		['TTL', { createCommand: 'CREATE TABLE dev.t (id UInt64) ENGINE = MergeTree ORDER BY id TTL ts' }, 'changed: TTL'],
	])('%s', (_, target, label) => {
		expect(compareTable({}, target).diff?.label).toBe(label);
	});

	test('a query change', () => {
		const flow = build(
			side('prod', [makeView('prod', 'v', 'SELECT 1')]),
			side('dev', [makeView('dev', 'v', 'SELECT 2')]),
		);

		expect(tableOf(flow, 'v').diff?.label).toBe('changed: query');
	});

	test('an environment difference', () => {
		const definer = (database: string, user: string): ChTable =>
			makeTable(database, 't', { createCommand: `CREATE TABLE ${database}.t DEFINER = ${user} SQL SECURITY DEFINER` });
		const flow = build(side('prod', [definer('prod', 'admin')]), side('dev', [definer('dev', 'developer')]));

		expect(tableOf(flow, 't').diff).toEqual(
			expect.objectContaining({ status: 'environment', label: 'environment only: definition' }),
		);
	});
});

describe('definitions', () => {
	test('a changed table carries both, without database names', () => {
		expect(compareTable({}, { sortingKey: 'ts' }).diff?.definitions).toEqual({
			base: 'CREATE TABLE t (id UInt64) ENGINE = MergeTree ORDER BY id',
			target: 'CREATE TABLE t (id UInt64) ENGINE = MergeTree ORDER BY id',
		});
	});

	test('an added table has no base definition', () => {
		const flow = build(side('prod', []), side('dev', [makeTable('dev', 't')]));

		expect(tableOf(flow, 't').diff?.definitions).toEqual({
			base: null,
			target: 'CREATE TABLE t (id UInt64) ENGINE = MergeTree ORDER BY id',
		});
	});

	test('a removed table has no target definition', () => {
		const flow = build(side('prod', [makeTable('prod', 't')]), side('dev', []));

		expect(tableOf(flow, 't').diff?.definitions).toEqual({
			base: 'CREATE TABLE t (id UInt64) ENGINE = MergeTree ORDER BY id',
			target: null,
		});
	});

	test('an unchanged table has none', () => {
		expect(compareTable({}, {}).diff?.definitions).toBeNull();
	});
});

describe('changed rows', () => {
	test('a changed key shows both values', () => {
		expect(compareTable({ sortingKey: 'id' }, { sortingKey: 'user_id, id' }).diff?.changedRows).toEqual({
			'ORDER BY': 'id → user_id, id',
		});
	});

	test('a key that appeared is shown against a dash', () => {
		expect(compareTable({}, { partitionKey: 'ts' }).diff?.changedRows).toEqual({ 'PARTITION BY': '— → ts' });
	});

	test('a changed engine shows both definitions', () => {
		expect(
			compareTable({}, { engine: 'ReplacingMergeTree', engineFull: 'ReplacingMergeTree(ts) ORDER BY id' }).diff
				?.changedRows,
		).toEqual({ ENGINE: 'MergeTree → ReplacingMergeTree(ts)' });
	});

	test('engine arguments hidden in the header are shown on both sides', () => {
		const kafka = (topic: string): Partial<ChTable> => ({
			engine: 'Kafka',
			engineFull: `Kafka('k:9092', '${topic}', 'group', 'JSONEachRow')`,
		});

		expect(compareTable(kafka('clicks'), kafka('views')).diff?.changedRows).toEqual({
			ENGINE: "Kafka('k:9092', 'clicks', 'group', 'JSONEachRow') → Kafka('k:9092', 'views', 'group', 'JSONEachRow')",
		});
	});

	test('an unchanged table has none', () => {
		expect(compareTable({}, {}).diff?.changedRows).toEqual({});
	});
});

describe('columns', () => {
	const compareColumns = (base: ChColumn[], target: ChColumn[]): TableProps =>
		tableOf(build(side('prod', [makeTable('prod', 't')], base), side('dev', [makeTable('dev', 't')], target)), 't');

	test('lists added, removed and retyped columns in one table', () => {
		const table = compareColumns(
			[makeColumn('prod', 'id', 'UInt64'), makeColumn('prod', 'ts', 'Date'), makeColumn('prod', 'legacy', 'UInt8')],
			[makeColumn('dev', 'id', 'UInt64'), makeColumn('dev', 'ts', 'DateTime'), makeColumn('dev', 'legacy_v2', 'UInt8')],
		);

		expect(table.columns.map(({ name, position, diff }) => [name, position, diff])).toEqual([
			['id', 1, undefined],
			['ts', 2, { status: 'changed', previousType: 'Date', hint: null }],
			['legacy', 3, { status: 'removed', previousType: null, hint: null }],
			['legacy_v2', 4, { status: 'added', previousType: null, hint: null }],
		]);
	});

	test('a changed default is explained', () => {
		const table = compareColumns(
			[makeColumn('prod', 'ts', 'DateTime')],
			[makeColumn('dev', 'ts', 'DateTime', { defaultKind: 'DEFAULT', defaultExpression: 'now()' })],
		);

		expect(table.columns[0].diff).toEqual({
			status: 'changed',
			previousType: null,
			hint: 'none → DEFAULT now()',
		});
	});

	test('a moved column is not marked, the table says that the order changed', () => {
		const table = compareColumns(
			[makeColumn('prod', 'a', 'String'), makeColumn('prod', 'b', 'String'), makeColumn('prod', 'c', 'String')],
			[makeColumn('dev', 'b', 'String'), makeColumn('dev', 'c', 'String'), makeColumn('dev', 'a', 'String')],
		);

		expect(table.diff?.label).toBe('changed: column order');
		expect(table.columns.map(({ name, diff }) => [name, diff])).toEqual([
			['b', undefined],
			['c', undefined],
			['a', undefined],
		]);
	});

	test('columns of an added table are not marked one by one', () => {
		const flow = build(side('prod', []), side('dev', [makeTable('dev', 't')], [makeColumn('dev', 'id', 'UInt64')]));

		expect(tableOf(flow, 't').columns[0].diff).toBeUndefined();
	});
});

describe('edges', () => {
	const schema = (database: string, query: string): ComparisonSideInfo =>
		side(database, [
			makeTable(database, 'events'),
			makeTable(database, 'clicks'),
			makeTable(database, 'users'),
			makeView(database, 'v', query),
		]);

	test('carry their status', () => {
		const flow = build(schema('prod', 'SELECT * FROM prod.events'), schema('dev', 'SELECT * FROM dev.clicks'));

		expect(flow.tableEdges).toEqual([
			{ source: 'clicks', target: 'v', type: 'data', status: 'added' },
			{ source: 'events', target: 'v', type: 'data', status: 'removed' },
		]);
	});

	test('keep their join kind', () => {
		const flow = build(
			schema('prod', 'SELECT * FROM prod.events JOIN prod.users USING id'),
			schema('dev', 'SELECT * FROM dev.events JOIN dev.users USING id'),
		);

		expect(flow.tableEdges).toEqual([
			{ source: 'events', target: 'v', type: 'data', status: 'same' },
			{ source: 'users', target: 'v', type: 'join', status: 'same' },
		]);
	});

	test('keep their distributed kind', () => {
		const distributed = (database: string): ComparisonSideInfo =>
			side(database, [
				makeTable(database, 'events_local'),
				makeTable(database, 'events', {
					engine: 'Distributed',
					engineFull: `Distributed('default', '${database}', 'events_local')`,
				}),
			]);

		expect(build(distributed('prod'), distributed('dev')).tableEdges).toEqual([
			{ source: 'events_local', target: 'events', type: 'distributed', status: 'same' },
		]);
	});
});
