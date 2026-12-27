import type { TableEntry } from '@/app/schema/SchemaModel';
import { quoteIdentifier, quoteString } from '@/app/schema/parser';

export type VirtualColumn = {
	name: string;
	definition: string;
};

export const shardNumberColumn = '_shard_num';

export const tableNameColumns: Readonly<Record<string, string>> = {
	_table: 'LowCardinality(String)',
	_database: 'LowCardinality(String)',
};

const fileVirtualColumns: Readonly<Record<string, string>> = {
	_path: 'LowCardinality(String)',
	_file: 'LowCardinality(String)',
	_size: 'Nullable(UInt64)',
	_time: 'Nullable(DateTime)',
	_etag: 'LowCardinality(String)',
	_tags: 'Map(String, String)',
	_row_number: 'Nullable(Int64)',
};

const engineVirtualColumns: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	Kafka: {
		_topic: 'LowCardinality(String)',
		_key: 'String',
		_offset: 'UInt64',
		_partition: 'UInt64',
		_timestamp: 'Nullable(DateTime)',
		_timestamp_ms: 'Nullable(DateTime64(3))',
		'_headers.name': 'Array(String)',
		'_headers.value': 'Array(String)',
		_raw_message: 'String',
		_error: 'String',
	},
	RabbitMQ: {
		_exchange_name: 'String',
		_channel_id: 'String',
		_delivery_tag: 'UInt64',
		_redelivered: 'UInt8',
		_message_id: 'String',
		_timestamp: 'UInt64',
		_raw_message: 'Nullable(String)',
		_error: 'Nullable(String)',
	},
	NATS: {
		_subject: 'String',
		_raw_message: 'Nullable(String)',
		_error: 'Nullable(String)',
	},
	FileLog: {
		_filename: 'LowCardinality(String)',
		_offset: 'UInt64',
		_raw_record: 'Nullable(String)',
		_error: 'Nullable(String)',
	},
	URL: {
		...fileVirtualColumns,
		_headers: 'Map(LowCardinality(String), LowCardinality(String))',
	},
	Distributed: {
		[shardNumberColumn]: 'UInt32',
	},
	Merge: tableNameColumns,
};

const fileEngineRegex =
	/^(?:File|S3|GCS|OSS|COSN|AzureBlobStorage|HDFS|Hive|Hudi|\w+Queue|(?:Iceberg|DeltaLake|Paimon)\w*)$/;

export function findVirtualColumnTypes(engine: string): Readonly<Record<string, string>> {
	return engineVirtualColumns[engine] ?? (fileEngineRegex.test(engine) ? fileVirtualColumns : {});
}

export function pickVirtualColumns(
	types: Readonly<Record<string, string>>,
	entry: TableEntry,
	mentionedNames: readonly ReadonlySet<string>[],
): VirtualColumn[] {
	const declared: Set<string> = new Set(entry.columns.map((column) => column.name));

	return Object.entries(types)
		.filter(([name]) => !declared.has(name) && mentionedNames.some((names) => names.has(name)))
		.map(([name, type]) => ({
			name,
			definition: `${quoteIdentifier(name)} ${type} MATERIALIZED defaultValueOfTypeName(${quoteString(type)})`,
		}));
}
