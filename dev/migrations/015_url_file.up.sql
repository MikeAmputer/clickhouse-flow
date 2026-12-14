CREATE TABLE IF NOT EXISTS url_clickhouse_ping
(
    line String
)
ENGINE = URL('http://clickhouse:8123/ping', 'LineAsString');

CREATE TABLE IF NOT EXISTS file_events
(
    event_id UInt64,
    user_id UInt32
)
ENGINE = File(CSV);

CREATE TABLE IF NOT EXISTS file_events_export
(
    event_id UInt64,
    user_id UInt32
)
ENGINE = File(CSVWithNames, 'flow_test/events_export.csv');

CREATE MATERIALIZED VIEW IF NOT EXISTS file_events_export_mv
TO file_events_export
AS
SELECT
    event_id,
    user_id
FROM file_events;
