CREATE TABLE IF NOT EXISTS refresh_source
(
    id UInt32,
    value String
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS enable_block_number_column = 1, enable_block_offset_column = 1;

CREATE TABLE IF NOT EXISTS refresh_stage
(
    id UInt32,
    value_lower String
)
ENGINE = MergeTree()
ORDER BY id;

CREATE TABLE IF NOT EXISTS refresh_summary
(
    id UInt32,
    value_length UInt32
)
ENGINE = MergeTree()
ORDER BY id;

CREATE TABLE IF NOT EXISTS refresh_archive
(
    id UInt32,
    value_length UInt32
)
ENGINE = MergeTree()
ORDER BY id;

CREATE MATERIALIZED VIEW IF NOT EXISTS refresh_every_mv
REFRESH EVERY 1 HOUR
TO refresh_stage
AS
SELECT
    id,
    lower(value) AS value_lower
FROM refresh_source;

CREATE MATERIALIZED VIEW IF NOT EXISTS refresh_dependent_mv
REFRESH DEPENDS ON refresh_every_mv
TO refresh_summary
AS
SELECT
    id,
    toUInt32(length(value_lower)) AS value_length
FROM refresh_stage;

CREATE MATERIALIZED VIEW IF NOT EXISTS refresh_full_mv
REFRESH EVERY 1 HOUR OFFSET 10 MINUTE RANDOMIZE FOR 1 MINUTE
DEPENDS ON refresh_every_mv, refresh_dependent_mv
SETTINGS refresh_retries = 3
APPEND INCREMENTAL
TO refresh_archive
AS
SELECT
    id,
    toUInt32(length(value)) AS value_length
FROM refresh_source;
