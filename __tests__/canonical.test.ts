import {
	canonicalizeDefinition,
	withoutDatabaseNames as readWithoutDatabaseNames,
	type DefinedTable,
	type Normalization,
} from '../app/schema/canonical';
import { readDefinition } from '../app/schema/definition';

const innerUuids = { prod: '11111111-1111-4111-8111-111111111111', dev: '22222222-2222-4222-8222-222222222222' };

const options = (database: string, overrides: Partial<Normalization> = {}): Normalization => ({
	databases: new Set([database]),
	ownerNames: new Map(),
	maskEnvironment: false,
	ignoreReplication: false,
	...overrides,
});

const masked = (database: string): Normalization => options(database, { maskEnvironment: true });

const unreplicated = (database: string): Normalization => options(database, { ignoreReplication: true });

const surroundings: [start: RegExp, before: string, after: string][] = [
	[/^CREATE/, '', ''],
	[/^SELECT/, 'CREATE VIEW v AS ', ''],
	[/^(?:FROM|WHERE)/, 'CREATE VIEW v AS SELECT 1 ', ''],
	[/^REFRESH/, 'CREATE MATERIALIZED VIEW v ', ' TO t AS SELECT 1'],
	[/^DEFINER/, 'CREATE VIEW v ', ' AS SELECT 1'],
	[/^SOURCE/, 'CREATE DICTIONARY d (id UInt64) PRIMARY KEY id ', ' LAYOUT(FLAT())'],
	[/^(?:ENGINE|COMMENT)/, 'CREATE TABLE t (id UInt64) ', ''],
	[/^(?:Distributed|Kafka|Replicated)/, 'CREATE TABLE t (id UInt64) ENGINE = ', ''],
	[/^/, 'CREATE VIEW v AS SELECT ', ''],
];

const surround = (part: string): [before: string, after: string] => {
	const [, before, after] = surroundings.find(([start]) => start.test(part))!;

	return [before, after];
};

const define = (createCommand: string): DefinedTable => ({
	table: { engine: '', engineFull: '', createCommand, asSelect: null },
	definition: readDefinition({ database: 'db', createCommand }),
});

const normalizeDdl = (part: string, normalization: Normalization): string => {
	const [before, after] = surround(part);
	const { whole, comment } = canonicalizeDefinition(define(`${before}${part}${after}`), normalization);

	return `${whole} ${comment}`;
};

const normalizeEngine = (engineFull: string, normalization: Normalization): string =>
	canonicalizeDefinition(define(`CREATE TABLE db.t (id UInt64) ENGINE = ${engineFull}`), normalization).engine;

const withoutDatabaseNames = (part: string, normalization: Normalization): string => {
	const [before, after] = surround(part);
	const text: string = readWithoutDatabaseNames(define(`${before}${part}${after}`), normalization);

	return text.slice(before.length, text.length - after.length);
};

const expectEqual = (prod: string, dev: string): void => {
	expect(normalizeDdl(dev, options('dev'))).toBe(normalizeDdl(prod, options('prod')));
};

const expectDifferent = (prod: string, dev: string): void => {
	expect(normalizeDdl(dev, options('dev'))).not.toBe(normalizeDdl(prod, options('prod')));
};

const expectEnvironmentOnly = (prod: string, dev: string): void => {
	expectDifferent(prod, dev);
	expect(normalizeDdl(dev, masked('dev'))).toBe(normalizeDdl(prod, masked('prod')));
};

const expectDifferentWhenMasked = (prod: string, dev: string): void => {
	expect(normalizeDdl(dev, masked('dev'))).not.toBe(normalizeDdl(prod, masked('prod')));
};

describe('formatting', () => {
	test('whitespace and line breaks do not matter', () => {
		expectEqual('SELECT a, b FROM t', 'SELECT\n  a,\n  b\nFROM\n  t');
	});

	test('quoting of identifiers does not matter', () => {
		expectEqual('CREATE TABLE t (`id` UInt64)', 'CREATE TABLE t (id UInt64)');
	});

	test('whitespace inside string literals matters', () => {
		expectDifferent("SELECT 'a b'", "SELECT 'a  b'");
	});

	test('a string is not the same as an identifier', () => {
		expectDifferent("SELECT 'id'", 'SELECT id');
	});

	test('escaped quotes stay inside their literal', () => {
		expectEqual("SELECT 'it\\'s prod.t', x FROM prod.t", "SELECT 'it\\'s prod.t', x FROM dev.t");
	});
});

describe('database name', () => {
	test.each([
		['qualified name', 'SELECT id FROM prod.orders', 'SELECT id FROM dev.orders'],
		['backquoted qualifier', 'SELECT id FROM `prod`.`orders`', 'SELECT id FROM dev.orders'],
		['view target', 'CREATE MATERIALIZED VIEW prod.mv TO prod.t', 'CREATE MATERIALIZED VIEW dev.mv TO dev.t'],
		['set in IN', 'WHERE id IN (prod.blocked)', 'WHERE id IN (dev.blocked)'],
		['refresh dependency', 'REFRESH DEPENDS ON prod.a, prod.b', 'REFRESH DEPENDS ON dev.a, dev.b'],
		[
			'Distributed',
			"ENGINE = Distributed('default', 'prod', 'events', rand())",
			"ENGINE = Distributed('default', 'dev', 'events', rand())",
		],
		['Buffer', "ENGINE = Buffer('prod', 'events', 1)", "ENGINE = Buffer('dev', 'events', 1)"],
		['Merge', "ENGINE = Merge('prod', '^events')", "ENGINE = Merge('dev', '^events')"],
		['Dictionary engine', "ENGINE = Dictionary('prod.countries')", "ENGINE = Dictionary('dev.countries')"],
		['dictGet', "SELECT dictGet('prod.countries', 'name', id)", "SELECT dictGet('dev.countries', 'name', id)"],
		[
			'dictGetOrDefault',
			"SELECT dictGetOrDefault('prod.c', 'n', id, '')",
			"SELECT dictGetOrDefault('dev.c', 'n', id, '')",
		],
		['dictHas', "WHERE dictHas('prod.countries', id)", "WHERE dictHas('dev.countries', id)"],
		['joinGet', "SELECT joinGet('prod.rates', 'x', id)", "SELECT joinGet('dev.rates', 'x', id)"],
		[
			'ClickHouse dictionary source',
			"SOURCE(CLICKHOUSE(DB 'prod' TABLE 'countries' USER 'u'))",
			"SOURCE(CLICKHOUSE(DB 'dev' TABLE 'countries' USER 'u'))",
		],
		[
			'WHERE of a dictionary source',
			"CREATE DICTIONARY prod.d (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(DB 'prod' TABLE 'c' WHERE 'id IN (SELECT id FROM prod.a) AND dictHas(\\'prod.b\\', id)'))",
			"CREATE DICTIONARY dev.d (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(DB 'dev' TABLE 'c' WHERE 'id IN (SELECT id FROM dev.a) AND dictHas(\\'dev.b\\', id)'))",
		],
		...['x IN prod.a', "'x IN prod.a'"].map((expression) => [
			`EXPRESSION of a dictionary: ${expression}`,
			`CREATE DICTIONARY prod.d (id UInt64, y Bool EXPRESSION ${expression}) PRIMARY KEY id SOURCE(CLICKHOUSE(DB 'prod' TABLE 'c'))`,
			`CREATE DICTIONARY dev.d (id UInt64, y Bool EXPRESSION ${expression.replace('prod', 'dev')}) PRIMARY KEY id SOURCE(CLICKHOUSE(DB 'dev' TABLE 'c'))`,
		]),
		[
			'replication path',
			"ENGINE = ReplicatedMergeTree('/tables/{shard}/prod/events', '{replica}')",
			"ENGINE = ReplicatedMergeTree('/tables/{shard}/dev/events', '{replica}')",
		],
		[
			'replication path of a specialized engine',
			"ENGINE = ReplicatedReplacingMergeTree('/tables/prod/users', '{replica}', ts)",
			"ENGINE = ReplicatedReplacingMergeTree('/tables/dev/users', '{replica}', ts)",
		],
		['file path', "ENGINE = File('CSV', 'prod/export.csv')", "ENGINE = File('CSV', 'dev/export.csv')"],
		['dictionary() table function', "FROM dictionary('prod.countries')", "FROM dictionary('dev.countries')"],
		[
			'remote() with a database argument',
			"FROM remote('host', 'prod', 'events')",
			"FROM remote('host', 'dev', 'events')",
		],
		['remote() with an unquoted database', "FROM remote('host', prod, events)", "FROM remote('host', dev, events)"],
		['remote() with a qualified table', "FROM remote('host', 'prod.events')", "FROM remote('host', 'dev.events')"],
		['remoteSecure()', "FROM remoteSecure('host', 'prod', 'events')", "FROM remoteSecure('host', 'dev', 'events')"],
		['cluster() with a database argument', "FROM cluster('c', 'prod', 'events')", "FROM cluster('c', 'dev', 'events')"],
		['cluster() with a qualified table', "FROM cluster('c', 'prod.events')", "FROM cluster('c', 'dev.events')"],
		[
			'clusterAllReplicas()',
			"FROM clusterAllReplicas('c', 'prod', 'events')",
			"FROM clusterAllReplicas('c', 'dev', 'events')",
		],
		[
			'hasColumnInTable()',
			"WHERE hasColumnInTable('prod', 'events', 'id')",
			"WHERE hasColumnInTable('dev', 'events', 'id')",
		],
		['loop()', "FROM loop('prod', 'events')", "FROM loop('dev', 'events')"],
		['mergeTreeIndex()', "FROM mergeTreeIndex('prod', 'events')", "FROM mergeTreeIndex('dev', 'events')"],
		[
			'mergeTreeProjection()',
			"FROM mergeTreeProjection('prod', 'events', 'by_name')",
			"FROM mergeTreeProjection('dev', 'events', 'by_name')",
		],
	])('is ignored in a %s', (_, prod, dev) => {
		expectEqual(prod, dev);
	});

	test.each([
		['string compared with a column', "WHERE env = 'prod'", "WHERE env = 'dev'"],
		[
			'string in the WHERE of a dictionary source',
			"CREATE DICTIONARY prod.d (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'c' WHERE 'env = \\'prod\\''))",
			"CREATE DICTIONARY dev.d (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'c' WHERE 'env = \\'dev\\''))",
		],
		['comment', "COMMENT 'copied from prod.events'", "COMMENT 'copied from dev.events'"],
		['Distributed table argument', "Distributed('c', 'x', 'prod')", "Distributed('c', 'x', 'dev')"],
		[
			'part of a path segment',
			"ReplicatedMergeTree('/tables/prod_eu/t', '{r}')",
			"ReplicatedMergeTree('/tables/dev_eu/t', '{r}')",
		],
		['later dictGet argument', "dictGet('other.d', 'prod.x', id)", "dictGet('other.d', 'dev.x', id)"],
		['remote() host', "remote('prod', 'other', 'events')", "remote('dev', 'other', 'events')"],
		['remote() table argument', "remote('host', 'other', 'prod')", "remote('host', 'other', 'dev')"],
		['cluster() name', "cluster('prod', 'other', 'events')", "cluster('dev', 'other', 'events')"],
		['cluster() without a database argument', "cluster('c', 'prod')", "cluster('c', 'dev')"],
		[
			'hasColumnInTable() table argument',
			"hasColumnInTable('other', 'prod', 'id')",
			"hasColumnInTable('other', 'dev', 'id')",
		],
		['loop() table', 'FROM loop(prod)', 'FROM loop(dev)'],
		['loop() table argument', "loop('other', 'prod')", "loop('other', 'dev')"],
		['mergeTreeIndex() table argument', "mergeTreeIndex('other', 'prod')", "mergeTreeIndex('other', 'dev')"],
	])('is kept in a %s', (_, prod, dev) => {
		expectDifferent(prod, dev);
	});

	test('a reference to the other database is a difference', () => {
		expectDifferent('SELECT id FROM prod.orders', 'SELECT id FROM prod.orders');
	});

	test.each([
		'DATA prod.d TAGS prod.t METRICS prod.m',
		'SAMPLES prod.d RECENT SAMPLES prod.r TAGS prod.t TIME RANGES prod.i METRIC FAMILIES prod.m',
		"SAMPLES INNER ENGINE = ReplicatedMergeTree('/tables/prod/d', '{replica}') ORDER BY id TAGS prod.t",
	])('is ignored in the targets of TimeSeries: %s', (targets) => {
		const sql = `ENGINE = TimeSeries SETTINGS a = 1 ${targets}`;

		expectEqual(sql, sql.replaceAll('prod', 'dev'));
	});

	test('another target of TimeSeries is a difference', () => {
		expectDifferent('ENGINE = TimeSeries SAMPLES prod.d TAGS prod.t', 'ENGINE = TimeSeries SAMPLES dev.d TAGS dev.t2');
		expectDifferent('ENGINE = TimeSeries SAMPLES shared.d', 'ENGINE = TimeSeries SAMPLES staging.d');
	});

	test('references to different third databases are a difference', () => {
		expectDifferent('SELECT id FROM shared.orders', 'SELECT id FROM staging.orders');
	});

	test('a column qualified by a table alias is untouched', () => {
		expectDifferent('SELECT a.id', 'SELECT b.id');
	});
});

describe('inner tables', () => {
	const inner = (uuid: string): Normalization => options('prod', { ownerNames: new Map([[uuid, 'daily']]) });

	test.each([
		['a name', (name: string) => `SELECT id FROM prod.\`${name}\``],
		['a string', (name: string) => `SELECT '${name}'`],
		['a full name in one text', (name: string) => `ENGINE = Alias('prod.${name}')`],
		['a part of a path', (name: string) => `ENGINE = ReplicatedMergeTree('/t/x_${name}', '{replica}')`],
		['a comment', (name: string) => `ENGINE = Memory COMMENT 'filled from ${name} at night'`],
	])('are named by their owner in %s', (_, compose) => {
		const normalize = (uuid: string): string => normalizeDdl(compose(`.inner_id.${uuid}`), inner(uuid));

		expect(normalize(innerUuids.prod)).toBe(normalize(innerUuids.dev));
		expect(normalize(innerUuids.prod)).toContain('.inner_id.daily');
	});

	test('keep the kind of a TimeSeries table', () => {
		const normalize = (kind: string, uuid: string): string =>
			normalizeDdl(`SELECT id FROM prod.\`.inner_id.${kind}.${uuid}\``, inner(uuid));

		expect(normalize('samples', innerUuids.prod)).toBe(normalize('samples', innerUuids.dev));
		expect(normalize('samples', innerUuids.prod)).not.toBe(normalize('tags', innerUuids.dev));
	});

	test.each([
		['an unknown owner', `.inner_id.${innerUuids.dev}`],
		['a UUID that is not in the name of an inner table', innerUuids.prod],
	])('leave %s as it is', (_, text) => {
		expect(normalizeDdl(`SELECT '${text}'`, inner(innerUuids.prod))).toContain(text);
	});
});

describe('environment values', () => {
	test.each([
		['definer', 'DEFINER = admin SQL SECURITY DEFINER', 'DEFINER = developer SQL SECURITY DEFINER'],
		[
			'Distributed cluster',
			"ENGINE = Distributed('prod_cluster', 'prod', 'events')",
			"ENGINE = Distributed('default', 'dev', 'events')",
		],
		[
			'Kafka brokers and group arguments',
			"ENGINE = Kafka('kafka-1:9092', 'clicks', 'ch-prod', 'JSONEachRow')",
			"ENGINE = Kafka('localhost:9092', 'clicks', 'ch-dev', 'JSONEachRow')",
		],
		[
			'Kafka brokers and group settings',
			"ENGINE = Kafka SETTINGS kafka_broker_list = 'kafka-1:9092', kafka_group_name = 'ch-prod'",
			"ENGINE = Kafka SETTINGS kafka_broker_list = 'localhost:9092', kafka_group_name = 'ch-dev'",
		],
		[
			'PostgreSQL connection',
			"ENGINE = PostgreSQL('pg-prod:5432', 'shop', 'customers', 'reader', '[HIDDEN]')",
			"ENGINE = PostgreSQL('localhost:5432', 'shop_dev', 'customers', 'developer', '[HIDDEN]')",
		],
		[
			'MySQL connection',
			"ENGINE = MySQL('mysql-prod:3306', 'shop', 'customers', 'reader', '[HIDDEN]')",
			"ENGINE = MySQL('localhost:3306', 'shop_dev', 'customers', 'developer', '[HIDDEN]')",
		],
		['URL host', "ENGINE = URL('https://api.prod/rates', 'CSV')", "ENGINE = URL('http://localhost:8080/rates', 'CSV')"],
		[
			'RabbitMQ connection',
			"ENGINE = RabbitMQ SETTINGS rabbitmq_host_port = 'rabbit:5672', rabbitmq_exchange_name = 'clicks', rabbitmq_username = 'reader', rabbitmq_password = 'a', rabbitmq_vhost = '/prod'",
			"ENGINE = RabbitMQ SETTINGS rabbitmq_host_port = 'localhost:5672', rabbitmq_exchange_name = 'clicks', rabbitmq_username = 'developer', rabbitmq_password = 'b', rabbitmq_vhost = '/'",
		],
		[
			'RabbitMQ address',
			"ENGINE = RabbitMQ SETTINGS rabbitmq_address = 'amqp://u:p@rabbit/vh'",
			"ENGINE = RabbitMQ SETTINGS rabbitmq_address = 'amqp://localhost'",
		],
		[
			'NATS connection',
			"ENGINE = NATS SETTINGS nats_url = 'nats:4222', nats_subjects = 'clicks', nats_username = 'reader', nats_password = 'a', nats_queue_group = 'ch-prod'",
			"ENGINE = NATS SETTINGS nats_url = 'localhost:4222', nats_subjects = 'clicks', nats_username = 'developer', nats_password = 'b', nats_queue_group = 'ch-dev'",
		],
		[
			'NATS servers and credentials',
			"ENGINE = NATS SETTINGS nats_server_list = 'n1:4222,n2:4222', nats_token = 'a', nats_credential_file = '/prod.creds'",
			"ENGINE = NATS SETTINGS nats_server_list = 'localhost:4222', nats_token = 'b', nats_credential_file = '/dev.creds'",
		],
		[
			'S3 host',
			"ENGINE = S3('https://prod.s3.amazonaws.com/events/*.csv', 'CSV')",
			"ENGINE = S3('http://localhost:9000/events/*.csv', 'CSV')",
		],
		[
			'S3 host and keys',
			"ENGINE = S3('https://prod.s3.amazonaws.com/x.csv', 'KEY1', '[HIDDEN]', 'CSV', 'gzip')",
			"ENGINE = S3('https://dev.s3.amazonaws.com/x.csv', 'KEY2', '[HIDDEN]', 'CSV', 'gzip')",
		],
		['S3 secret', "ENGINE = S3('https://b/x.csv', 'KEY', 'a')", "ENGINE = S3('https://b/x.csv', 'KEY', 'b')"],
		['URL named collection', "ENGINE = URL(api_prod, format = 'CSV')", "ENGINE = URL(api_dev, format = 'CSV')"],
		['S3 named collection', "ENGINE = S3(s3_prod, filename = 'x.csv')", "ENGINE = S3(s3_dev, filename = 'x.csv')"],
		[
			'ClickHouse source connection',
			"SOURCE(CLICKHOUSE(HOST 'ch-prod' PORT 9000 DB 'prod' TABLE 't' USER 'reader'))",
			"SOURCE(CLICKHOUSE(HOST 'localhost' PORT 9001 DB 'dev' TABLE 't' USER 'developer'))",
		],
		[
			'PostgreSQL source connection',
			"SOURCE(POSTGRESQL(HOST 'pg-prod' PORT 5432 DB 'shop' TABLE 'customers' USER 'reader'))",
			"SOURCE(POSTGRESQL(HOST 'localhost' PORT 5433 DB 'shop_dev' TABLE 'customers' USER 'developer'))",
		],
	])('%s is a difference until masked', (_, prod, dev) => {
		expectEnvironmentOnly(prod, dev);
	});

	test.each([
		[
			'Kafka topic',
			"ENGINE = Kafka('k:9092', 'clicks', 'group', 'JSONEachRow')",
			"ENGINE = Kafka('k:9092', 'views', 'group', 'JSONEachRow')",
		],
		[
			'Kafka topic setting',
			"ENGINE = Kafka SETTINGS kafka_topic_list = 'clicks'",
			"ENGINE = Kafka SETTINGS kafka_topic_list = 'views'",
		],
		[
			'PostgreSQL table',
			"ENGINE = PostgreSQL('pg:5432', 'shop', 'customers', 'u', 'p')",
			"ENGINE = PostgreSQL('pg:5432', 'shop', 'clients', 'u', 'p')",
		],
		['URL path', "ENGINE = URL('https://api/rates', 'CSV')", "ENGINE = URL('https://api/prices', 'CSV')"],
		[
			'RabbitMQ exchange',
			"ENGINE = RabbitMQ SETTINGS rabbitmq_host_port = 'r:5672', rabbitmq_exchange_name = 'clicks'",
			"ENGINE = RabbitMQ SETTINGS rabbitmq_host_port = 'r:5672', rabbitmq_exchange_name = 'views'",
		],
		[
			'NATS subject',
			"ENGINE = NATS SETTINGS nats_url = 'n:4222', nats_subjects = 'clicks'",
			"ENGINE = NATS SETTINGS nats_url = 'n:4222', nats_subjects = 'views'",
		],
		[
			'S3 path',
			"ENGINE = S3('https://b/clicks.csv', 'K', 'S', 'CSV')",
			"ENGINE = S3('https://b/views.csv', 'K', 'S', 'CSV')",
		],
		['S3 format', "ENGINE = S3('https://b/x', 'CSV')", "ENGINE = S3('https://b/x', 'TSV')"],
		[
			'S3 format before a compression',
			"ENGINE = S3('https://b/x', 'CSV', 'gzip')",
			"ENGINE = S3('https://b/x', 'TSV', 'gzip')",
		],
		[
			'S3 format after keys',
			"ENGINE = S3('https://b/x', 'K', 'S', 'CSV')",
			"ENGINE = S3('https://b/x', 'K', 'S', 'TSV')",
		],
		[
			'S3 format after NOSIGN',
			"ENGINE = S3('https://b/x', NOSIGN, 'CSV')",
			"ENGINE = S3('https://b/x', NOSIGN, 'TSV')",
		],
		[
			'S3 access without keys',
			"ENGINE = S3('https://b/x', 'K', 'S', 'CSV')",
			"ENGINE = S3('https://b/x', 'NOSIGN', 'CSV')",
		],
		[
			'S3 file of a named collection',
			"ENGINE = S3(creds, filename = 'x.csv')",
			"ENGINE = S3(creds, filename = 'y.csv')",
		],
		[
			'ClickHouse source table',
			"SOURCE(CLICKHOUSE(DB 'prod' TABLE 'countries'))",
			"SOURCE(CLICKHOUSE(DB 'dev' TABLE 'regions'))",
		],
		['ClickHouse source foreign database', "SOURCE(CLICKHOUSE(DB 'a'))", "SOURCE(CLICKHOUSE(DB 'b'))"],
		['SQL security mode', 'DEFINER = admin SQL SECURITY DEFINER', 'DEFINER = admin SQL SECURITY INVOKER'],
	])('%s stays a difference when masked', (_, prod, dev) => {
		expectDifferentWhenMasked(prod, dev);
	});
});

describe('replication', () => {
	test.each([
		[
			'engine without own arguments',
			"ENGINE = ReplicatedMergeTree('/tables/{shard}/t', '{replica}') ORDER BY id",
			'ENGINE = MergeTree ORDER BY id',
		],
		[
			'engine with empty parentheses on the plain side',
			'ENGINE = ReplicatedMergeTree ORDER BY id',
			'ENGINE = MergeTree ORDER BY id',
		],
		[
			'engine with own arguments',
			"ENGINE = ReplicatedReplacingMergeTree('/tables/{shard}/t', '{replica}', updated_at) ORDER BY id",
			'ENGINE = ReplacingMergeTree(updated_at) ORDER BY id',
		],
		[
			'shared engine',
			"ENGINE = SharedSummingMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}') ORDER BY id",
			'ENGINE = SummingMergeTree ORDER BY id',
		],
		[
			'inner engine of TimeSeries',
			"ENGINE = TimeSeries SAMPLES INNER ENGINE = ReplicatedMergeTree('/t', '{replica}') ORDER BY id TAGS prod.t",
			'ENGINE = TimeSeries SAMPLES INNER ENGINE = MergeTree ORDER BY id TAGS dev.t',
		],
	])('is ignored for an %s', (_, prod, dev) => {
		expect(normalizeDdl(dev, unreplicated('dev'))).toBe(normalizeDdl(prod, unreplicated('prod')));
		expectDifferent(prod, dev);
	});

	test('arguments of the base engine still matter', () => {
		expect(
			normalizeDdl("ENGINE = ReplicatedReplacingMergeTree('/t', '{replica}', updated_at)", unreplicated('prod')),
		).not.toBe(normalizeDdl('ENGINE = ReplacingMergeTree(created_at)', unreplicated('dev')));
	});

	test('the base engine still matters', () => {
		expect(normalizeDdl("ENGINE = ReplicatedSummingMergeTree('/t', '{replica}')", unreplicated('prod'))).not.toBe(
			normalizeDdl('ENGINE = MergeTree', unreplicated('dev')),
		);
	});
});

describe('withoutDatabaseNames', () => {
	test.each([
		['drops a qualifier', 'SELECT id FROM prod.orders', 'SELECT id FROM orders'],
		['drops a backquoted qualifier', 'SELECT id FROM `prod`.`orders`', 'SELECT id FROM `orders`'],
		[
			'drops every qualifier',
			'CREATE VIEW prod.v AS SELECT 1 FROM prod.a JOIN prod.b',
			'CREATE VIEW v AS SELECT 1 FROM a JOIN b',
		],
		['keeps another database', 'SELECT id FROM shared.orders', 'SELECT id FROM shared.orders'],
		['keeps a value that equals the name', "WHERE env = 'prod'", "WHERE env = 'prod'"],
		['keeps formatting', 'SELECT\n  id\nFROM\n  prod.orders', 'SELECT\n  id\nFROM\n  orders'],
		['replaces a Distributed argument', "Distributed('c', 'prod', 't')", "Distributed('c', '{db}', 't')"],
		['replaces a dictGet prefix', "dictGet('prod.countries', 'name', id)", "dictGet('{db}.countries', 'name', id)"],
		[
			'replaces a dictionary source',
			"SOURCE(CLICKHOUSE(DB 'prod' TABLE 't'))",
			"SOURCE(CLICKHOUSE(DB '{db}' TABLE 't'))",
		],
		[
			'replaces a path segment',
			"ReplicatedMergeTree('/t/{shard}/prod/users', '{replica}')",
			"ReplicatedMergeTree('/t/{shard}/{db}/users', '{replica}')",
		],
		[
			'keeps environment values',
			"Kafka('kafka-prod:9092', 'clicks', 'ch-prod', 'JSONEachRow')",
			"Kafka('kafka-prod:9092', 'clicks', 'ch-prod', 'JSONEachRow')",
		],
		[
			'replaces the database in the targets of TimeSeries',
			"ENGINE = TimeSeries SAMPLES prod.d TAGS INNER ENGINE = ReplicatedMergeTree('/t/prod/a', '{replica}')",
			"ENGINE = TimeSeries SAMPLES d TAGS INNER ENGINE = ReplicatedMergeTree('/t/{db}/a', '{replica}')",
		],
		['drops a qualifier before all columns', 'SELECT prod.t.* FROM prod.t', 'SELECT t.* FROM t'],
		['drops a qualifier before all tuple fields', 'SELECT prod.t.point.* FROM prod.t', 'SELECT t.point.* FROM t'],
		['drops a qualifier inside parentheses', 'SELECT (prod.t.point).* FROM prod.t', 'SELECT (t.point).* FROM t'],
	])('%s', (_, sql, expected) => {
		expect(withoutDatabaseNames(sql, options('prod'))).toBe(expected);
	});

	test('keeps environment values and replication even when asked to normalize them away', () => {
		const sql = "ENGINE = ReplicatedMergeTree('/t/a', '{replica}') DEFINER = admin";

		expect(withoutDatabaseNames(sql, options('prod', { maskEnvironment: true, ignoreReplication: true }))).toBe(sql);
	});

	test('names inner tables by their owner', () => {
		const ownerNames: Map<string, string> = new Map([[innerUuids.prod, 'daily']]);

		expect(
			withoutDatabaseNames(
				`CREATE TABLE prod.\`.inner_id.tags.${innerUuids.prod}\` (x Date)`,
				options('prod', { ownerNames }),
			),
		).toBe('CREATE TABLE `.inner_id.tags.daily` (x Date)');
		expect(
			withoutDatabaseNames(
				`ENGINE = Distributed('c', 'prod', '.inner_id.${innerUuids.prod}')`,
				options('prod', { ownerNames }),
			),
		).toBe("ENGINE = Distributed('c', '{db}', '.inner_id.daily')");
	});

	test.each([
		['a known table', 'prod.events', '{db}.events'],
		['a file', 'prod.csv', 'prod.csv'],
		['a table of another database', 'shared.events', 'shared.events'],
	])('reads database.name in a path only for %s', (_, segment, expected) => {
		expect(
			withoutDatabaseNames(
				`ENGINE = ReplicatedMergeTree('/t/${segment}', '{replica}')`,
				options('prod', { tableNames: new Set(['events']) }),
			),
		).toBe(`ENGINE = ReplicatedMergeTree('/t/${expected}', '{replica}')`);
	});
});

describe('withoutDatabaseNames in unusual places', () => {
	test.each([
		['a merge() table function', "FROM merge('prod', '^events$')", "FROM merge('{db}', '^events$')"],
		['a merge() with only a regexp', "FROM merge('prod')", "FROM merge('prod')"],
		['a dictionary() table function', "FROM dictionary('prod.countries')", "FROM dictionary('{db}.countries')"],
		['a remote() database argument', "FROM remote('host', 'prod', 'events')", "FROM remote('host', '{db}', 'events')"],
		['a cluster() qualified table', "FROM cluster('c', 'prod.events')", "FROM cluster('c', '{db}.events')"],
		[
			'a hasColumnInTable() database argument',
			"hasColumnInTable('prod', 'events', 'id')",
			"hasColumnInTable('{db}', 'events', 'id')",
		],
		[
			'the query of a dictionary source',
			"SOURCE(CLICKHOUSE(QUERY 'SELECT id, name FROM prod.events'))",
			"SOURCE(CLICKHOUSE(QUERY 'SELECT id, name FROM {db}.events'))",
		],
	])('%s', (_, sql, expected) => {
		expect(withoutDatabaseNames(sql, options('prod'))).toBe(expected);
	});

	test('a table named like its database keeps its column qualifiers', () => {
		expect(
			withoutDatabaseNames('SELECT shop.id FROM shop.shop', {
				...options('shop'),
				tableNames: new Set(['shop']),
			}),
		).toBe('SELECT shop.id FROM shop');
	});
});

describe('normalizeEngine', () => {
	test.each([
		['', ''],
		['MergeTree ORDER BY id SETTINGS index_granularity = 8192', 'MergeTree'],
		['ReplacingMergeTree(updated_at) ORDER BY id', 'ReplacingMergeTree ( updated_at )'],
		[
			"Distributed('c', 'prod', 't', cityHash64(id))",
			"Distributed ( 'c' , '{compared_database}' , 't' , cityHash64 ( id ) )",
		],
	])('takes the engine and its arguments from "%s"', (engineFull, expected) => {
		expect(normalizeEngine(engineFull, options('prod'))).toBe(expected);
	});
});
