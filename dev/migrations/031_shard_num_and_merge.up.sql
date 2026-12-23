CREATE TABLE IF NOT EXISTS shard_visits_local
(
    visit_id UInt64,
    page String
)
ENGINE = MergeTree()
ORDER BY visit_id;

CREATE TABLE IF NOT EXISTS shard_visits
AS shard_visits_local
ENGINE = Distributed('default', 'flow_test', 'shard_visits_local', visit_id);

CREATE TABLE IF NOT EXISTS shard_visits_log
(
    shard UInt32,
    visit_id UInt64
)
ENGINE = MergeTree()
ORDER BY visit_id;

-- _shard_num belongs to the Distributed table only. It is 0 in a view that runs on inserts.
CREATE MATERIALIZED VIEW IF NOT EXISTS shard_visits_log_mv
TO shard_visits_log
AS
SELECT
    _shard_num AS shard,
    visit_id
FROM shard_visits;

CREATE VIEW IF NOT EXISTS shard_visits_per_shard AS
SELECT
    _shard_num AS shard,
    count() AS visits_count
FROM shard_visits
GROUP BY shard;

CREATE TABLE IF NOT EXISTS merge_orders_2025
(
    order_id UInt64,
    amount Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY order_id;

CREATE TABLE IF NOT EXISTS merge_orders_2026
AS merge_orders_2025
ENGINE = MergeTree()
ORDER BY order_id;

CREATE TABLE IF NOT EXISTS merge_orders
AS merge_orders_2025
ENGINE = Merge('flow_test', '^merge_orders_[0-9]+$');

-- _table is the name of the table that Merge read the row from.
CREATE VIEW IF NOT EXISTS merge_orders_per_table AS
SELECT
    _table AS source,
    sum(amount) AS total
FROM merge_orders
GROUP BY source;
