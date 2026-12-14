CREATE TABLE IF NOT EXISTS replicated_events
(
    event_id UInt64,
    user_id UInt32,
    event_date Date
)
ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/flow_test/replicated_events', '{replica}')
PARTITION BY toYYYYMM(event_date)
ORDER BY (user_id, event_id);

CREATE TABLE IF NOT EXISTS replicated_events_daily
(
    event_date Date,
    events_count UInt64
)
ENGINE = ReplicatedSummingMergeTree('/clickhouse/tables/{shard}/flow_test/replicated_events_daily', '{replica}')
ORDER BY event_date;

CREATE TABLE IF NOT EXISTS replicated_users
(
    user_id UInt32,
    user_name String,
    updated_at DateTime('UTC')
)
ENGINE = ReplicatedReplacingMergeTree('/clickhouse/tables/{shard}/flow_test/replicated_users', '{replica}', updated_at)
ORDER BY user_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS replicated_events_daily_mv
TO replicated_events_daily
AS
SELECT
    event_date,
    count() AS events_count
FROM replicated_events
GROUP BY event_date;
