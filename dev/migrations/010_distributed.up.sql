CREATE TABLE IF NOT EXISTS distributed_input
(
    request_id UInt64,
    user_id UInt32,
    url String
)
ENGINE = MergeTree()
ORDER BY request_id;

CREATE TABLE IF NOT EXISTS distributed_requests_local
(
    request_id UInt64,
    user_id UInt32,
    url String
)
ENGINE = MergeTree()
ORDER BY request_id;

CREATE TABLE IF NOT EXISTS distributed_requests
AS distributed_requests_local
ENGINE = Distributed('default', 'flow_test', 'distributed_requests_local', user_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS distributed_requests_mv
TO distributed_requests
AS
SELECT
    request_id,
    user_id,
    url
FROM distributed_input;

CREATE VIEW IF NOT EXISTS distributed_requests_per_user AS
SELECT
    user_id,
    count() AS requests_count
FROM distributed_requests
GROUP BY user_id;

CREATE TABLE IF NOT EXISTS distributed_replicated_events
AS replicated_events
ENGINE = Distributed('default', 'flow_test', 'replicated_events', rand());
