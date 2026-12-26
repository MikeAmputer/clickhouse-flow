import * as engines from '@/app/utils/engine';
import type { EngineRepresentation } from '@/app/utils/engine';
import type { EngineArgumentsStyle } from '@/app/config';
import type { ChTable } from '@/app/db/tables';
import { readDefinition } from '@/app/schema/definition';

const { stripOuterParentheses } = engines;

const getEngineRepresentation = (
	engine: string,
	engineFull: string,
	style: EngineArgumentsStyle,
): EngineRepresentation => {
	const createCommand: string = `CREATE TABLE db.t (id UInt64) ENGINE = ${engineFull}`;

	return engines.getEngineRepresentation(
		{
			table: { engine, createCommand } as ChTable,
			definition: readDefinition({ database: 'db', createCommand }),
		},
		style,
	);
};

const styles: EngineArgumentsStyle[] = ['SHORTEN_LONG', 'SHORTEN_ALL', 'FULL', 'ROWS'];

const representation = (
	label: string,
	hiddenArguments: string[] = [],
	rowArguments: string[] = [],
): EngineRepresentation => ({ label, hiddenArguments, rowArguments });

describe('getEngineRepresentation', () => {
	it.each([
		['Dictionary', "Dictionary('flow_test.countries')", "Dictionary('flow_test.countries')"],
		[
			'ReplacingMergeTree',
			'ReplacingMergeTree(updated_at) PARTITION BY toYYYYMM(date) ORDER BY (user_id, id)',
			'ReplacingMergeTree(updated_at)',
		],
		[
			'ReplacingMergeTree',
			'ReplacingMergeTree(updated_at, is_deleted) ORDER BY id',
			'ReplacingMergeTree(updated_at, is_deleted)',
		],
		['SummingMergeTree', 'SummingMergeTree((a, b, c)) ORDER BY id', 'SummingMergeTree((a, b, c))'],
		['Kafka', "Kafka('a,b,c)')", "Kafka('a,b,c)')"],
		['ReplicatedMergeTree', 'ReplicatedMergeTree() ORDER BY id', 'ReplicatedMergeTree()'],
	])('shows up to two %s arguments', (engine, engineFull, label) => {
		expect(getEngineRepresentation(engine, engineFull, 'SHORTEN_LONG')).toEqual(representation(label));
	});

	it.each([
		[
			'Distributed',
			"Distributed('default', 'db', 'table', cityHash64(toString(user_id), 1), 'policy')",
			["'default'", "'db'", "'table'", 'cityHash64(toString(user_id), 1)', "'policy'"],
		],
		[
			'Kafka',
			"Kafka('kafka:9092', 'topic)', 'group\\',', 'JSONEachRow') SETTINGS kafka_num_consumers = 1",
			["'kafka:9092'", "'topic)'", "'group\\','", "'JSONEachRow'"],
		],
		['SummingMergeTree', 'SummingMergeTree([a, b], c, d)', ['[a, b]', 'c', 'd']],
	])('hides more than two %s arguments', (engine, engineFull, hiddenArguments) => {
		expect(getEngineRepresentation(engine, engineFull, 'SHORTEN_LONG')).toEqual(
			representation(engine, hiddenArguments),
		);
	});

	it.each([
		[
			'ReplicatedMergeTree',
			"ReplicatedMergeTree('/clickhouse/tables/{shard}/events', '{replica}') ORDER BY id",
			["'/clickhouse/tables/{shard}/events'", "'{replica}'"],
		],
		['URL', "URL('http://host:8123/ping', 'LineAsString')", ["'http://host:8123/ping'", "'LineAsString'"]],
		['File', "File('CSV')", ["'CSV'"]],
		['S3', "S3('https://bucket/events.csv', 'CSV')", ["'https://bucket/events.csv'", "'CSV'"]],
	])('hides any %s arguments', (engine, engineFull, hiddenArguments) => {
		expect(getEngineRepresentation(engine, engineFull, 'SHORTEN_LONG')).toEqual(
			representation(engine, hiddenArguments),
		);
	});

	it.each([
		['MergeTree', 'MergeTree ORDER BY (user_id, id)'],
		['Kafka', "Kafka SETTINGS kafka_broker_list = 'kafka:9092'"],
		['View', ''],
		['Distributed', "Distributed('default', 'db'"],
	])('falls back to the %s engine name', (engine, engineFull) => {
		styles.forEach((style) => {
			expect(getEngineRepresentation(engine, engineFull, style)).toEqual(representation(engine));
		});
	});

	it.each([
		['S3', "GCS('https://bucket/events.csv', 'CSV')"],
		['Azure', "AzureBlobStorage('connection', 'container')"],
		['Distributed', "Remote('host', 'db', 'table')"],
	])('shows arguments after the name in the definition when ClickHouse reports %s', (engine, engineFull) => {
		expect(getEngineRepresentation(engine, engineFull, 'FULL')).toEqual(representation(engineFull));
	});

	it('shows a quoted engine name without quotes', () => {
		expect(getEngineRepresentation('Dictionary', "`Dictionary`('db.name')", 'FULL')).toEqual(
			representation("Dictionary('db.name')"),
		);
	});

	const distributed = "Distributed('default', 'db', 'table', rand())";
	const distributedArguments = ["'default'", "'db'", "'table'", 'rand()'];
	const dictionary = "Dictionary('db.name')";

	it.each<[EngineArgumentsStyle, EngineRepresentation, EngineRepresentation]>([
		['SHORTEN_LONG', representation('Distributed', distributedArguments), representation(dictionary)],
		['SHORTEN_ALL', representation('Distributed', distributedArguments), representation('Dictionary', ["'db.name'"])],
		['FULL', representation(distributed), representation(dictionary)],
		['ROWS', representation('Distributed', [], distributedArguments), representation('Dictionary', [], ["'db.name'"])],
	])('applies the %s style', (style, expectedDistributed, expectedDictionary) => {
		expect(getEngineRepresentation('Distributed', distributed, style)).toEqual(expectedDistributed);
		expect(getEngineRepresentation('Dictionary', dictionary, style)).toEqual(expectedDictionary);
	});

	it('keeps empty parentheses when there is nothing to shorten', () => {
		expect(getEngineRepresentation('Kafka', 'Kafka()', 'SHORTEN_ALL')).toEqual(representation('Kafka()'));
	});
});

describe('stripOuterParentheses', () => {
	it.each([
		['(id)', 'id'],
		['(user_id, toDate(created_at))', 'user_id, toDate(created_at)'],
		["(concat(name, ')'))", "concat(name, ')')"],
		['((a, b))', '(a, b)'],
	])('strips the pair around %s', (expression, expected) => {
		expect(stripOuterParentheses(expression)).toBe(expected);
	});

	it.each(['', 'id', 'toYYYYMM(date)', 'tuple()', '(a + b) * (c + d)', '(id'])('keeps "%s" as it is', (expression) => {
		expect(stripOuterParentheses(expression)).toBe(expression);
	});
});
