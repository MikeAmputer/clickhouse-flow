CREATE TABLE IF NOT EXISTS memory_log_input
(
    id UInt64,
    message String
)
ENGINE = Log;

-- Keeps only its newest rows.
CREATE TABLE IF NOT EXISTS memory_latest
(
    id UInt64,
    message String
)
ENGINE = Memory
SETTINGS min_rows_to_keep = 1, max_rows_to_keep = 2;

CREATE MATERIALIZED VIEW IF NOT EXISTS memory_latest_mv
TO memory_latest
AS
SELECT
    id,
    upper(message) AS message
FROM memory_log_input;

CREATE TABLE IF NOT EXISTS memory_tiny_log
(
    id UInt64
)
ENGINE = TinyLog;

CREATE MATERIALIZED VIEW IF NOT EXISTS memory_tiny_log_mv
TO memory_tiny_log
AS
SELECT id
FROM memory_log_input;
