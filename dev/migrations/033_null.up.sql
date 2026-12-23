CREATE TABLE IF NOT EXISTS null_visits_input
(
    visit_id UInt64,
    page String,
    duration_ms UInt32
)
ENGINE = Null;

CREATE TABLE IF NOT EXISTS null_visits
(
    visit_id UInt64,
    page String
)
ENGINE = MergeTree()
ORDER BY visit_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS null_visits_mv
TO null_visits
AS
SELECT
    visit_id,
    page
FROM null_visits_input;

CREATE TABLE IF NOT EXISTS null_visits_per_page
(
    page String,
    visits UInt64,
    duration_ms UInt64
)
ENGINE = SummingMergeTree()
ORDER BY page;

CREATE MATERIALIZED VIEW IF NOT EXISTS null_visits_per_page_mv
TO null_visits_per_page
AS
SELECT
    page,
    count() AS visits,
    sum(duration_ms) AS duration_ms
FROM null_visits_input
GROUP BY page;
