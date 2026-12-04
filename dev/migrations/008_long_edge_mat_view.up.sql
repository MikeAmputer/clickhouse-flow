CREATE TABLE IF NOT EXISTS long_edge_events
(
    event_id UInt32,
    event_name String,
    event_created DateTime('UTC') MATERIALIZED now('UTC')
)
ENGINE = MergeTree()
ORDER BY event_id;

CREATE TABLE IF NOT EXISTS long_edge_stage
(
    event_id UInt32,
    event_count UInt64
)
ENGINE = SummingMergeTree()
ORDER BY event_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS long_edge_stage_mv
TO long_edge_stage
AS
SELECT
    event_id,
    count() AS event_count
FROM long_edge_events
GROUP BY event_id;

CREATE TABLE IF NOT EXISTS long_edge_report
(
    event_id UInt32,
    event_name String,
    event_count UInt64
)
ENGINE = MergeTree()
ORDER BY event_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS long_edge_report_mv
TO long_edge_report
AS
SELECT
    s.event_id,
    e.event_name,
    s.event_count
FROM long_edge_stage AS s
ANY LEFT JOIN long_edge_events AS e
    ON s.event_id = e.event_id;
