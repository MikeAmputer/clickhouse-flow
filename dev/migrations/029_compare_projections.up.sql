-- changed, removed and added projections: see the dev version
CREATE TABLE IF NOT EXISTS flow_compare_prod.projection_changes
(
    id UInt64,
    user_id UInt64,
    event_type LowCardinality(String),
    happened_at DateTime,
    PROJECTION by_user (SELECT * ORDER BY user_id),
    PROJECTION totals (SELECT event_type, count() GROUP BY event_type),
    PROJECTION by_time (SELECT * ORDER BY happened_at)
)
ENGINE = MergeTree
ORDER BY id;

-- by_user is the same, totals has another query, by_time is gone and daily is new
CREATE TABLE IF NOT EXISTS flow_compare_dev.projection_changes
(
    id UInt64,
    user_id UInt64,
    event_type LowCardinality(String),
    happened_at DateTime,
    PROJECTION by_user (SELECT * ORDER BY user_id),
    PROJECTION totals (SELECT event_type, count(), max(happened_at) GROUP BY event_type),
    PROJECTION daily (SELECT toDate(happened_at), count() GROUP BY toDate(happened_at))
)
ENGINE = MergeTree
ORDER BY id;

-- no projections here, one in dev
CREATE TABLE IF NOT EXISTS flow_compare_prod.projection_first
(
    id UInt64,
    user_id UInt64,
    event_type LowCardinality(String),
    happened_at DateTime
)
ENGINE = MergeTree
ORDER BY id;

-- the first projection of the table
CREATE TABLE IF NOT EXISTS flow_compare_dev.projection_first
(
    id UInt64,
    user_id UInt64,
    event_type LowCardinality(String),
    happened_at DateTime,
    PROJECTION by_user (SELECT * ORDER BY user_id)
)
ENGINE = MergeTree
ORDER BY id;

-- the same projections declared in another order, which the comparison reports as a definition change
CREATE TABLE IF NOT EXISTS flow_compare_prod.projection_reordered
(
    id UInt64,
    user_id UInt64,
    event_type LowCardinality(String),
    happened_at DateTime,
    PROJECTION by_user (SELECT * ORDER BY user_id),
    PROJECTION totals (SELECT event_type, count() GROUP BY event_type)
)
ENGINE = MergeTree
ORDER BY id;

-- the same projections declared in another order, which the comparison reports as a definition change
CREATE TABLE IF NOT EXISTS flow_compare_dev.projection_reordered
(
    id UInt64,
    user_id UInt64,
    event_type LowCardinality(String),
    happened_at DateTime,
    PROJECTION totals (SELECT event_type, count() GROUP BY event_type),
    PROJECTION by_user (SELECT * ORDER BY user_id)
)
ENGINE = MergeTree
ORDER BY id
