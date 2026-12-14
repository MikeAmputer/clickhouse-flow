import { getEngineRepresentation } from '@/app/utils/engine';

describe('getEngineRepresentation', () => {
	it.each([
		[
			'Distributed',
			"Distributed('default', 'flow_test', 'replicated_events', rand())",
			"Distributed('default', 'flow_test', 'replicated_events', rand())",
		],
		[
			'Distributed',
			"Distributed('default', 'db', 'table', cityHash64(toString(user_id)), 'policy')",
			"Distributed('default', 'db', 'table', cityHash64(toString(user_id)), 'policy')",
		],
		[
			'ReplacingMergeTree',
			'ReplacingMergeTree(updated_at) PARTITION BY toYYYYMM(date) ORDER BY (user_id, id)',
			'ReplacingMergeTree(updated_at)',
		],
		[
			'Kafka',
			"Kafka('kafka:9092', 'topic)', 'group\\')', 'JSONEachRow')",
			"Kafka('kafka:9092', 'topic)', 'group\\')', 'JSONEachRow')",
		],
	])('keeps all %s arguments', (engine, engineFull, expected) => {
		expect(getEngineRepresentation(engine, engineFull)).toBe(expected);
	});

	it.each([
		['MergeTree', 'MergeTree ORDER BY (user_id, id)'],
		['Kafka', "Kafka SETTINGS kafka_broker_list = 'kafka:9092'"],
		['View', ''],
		['Distributed', "Distributed('default', 'db'"],
	])('falls back to the %s engine name', (engine, engineFull) => {
		expect(getEngineRepresentation(engine, engineFull)).toBe(engine);
	});
});
