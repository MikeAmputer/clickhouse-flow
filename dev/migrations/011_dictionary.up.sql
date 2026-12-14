CREATE TABLE IF NOT EXISTS dictionary_countries_source
(
    country_id UInt64,
    country_code String,
    country_name String
)
ENGINE = MergeTree()
ORDER BY country_id;

CREATE DICTIONARY IF NOT EXISTS dictionary_countries
(
    country_id UInt64,
    country_code String,
    country_name String
)
PRIMARY KEY country_id
SOURCE(CLICKHOUSE(DB 'flow_test' TABLE 'dictionary_countries_source' USER 'developer' PASSWORD 'developer'))
LAYOUT(HASHED())
LIFETIME(MIN 60 MAX 120);

CREATE TABLE IF NOT EXISTS dictionary_countries_table
(
    country_id UInt64,
    country_code String,
    country_name String
)
ENGINE = Dictionary('flow_test.dictionary_countries');

CREATE TABLE IF NOT EXISTS dictionary_visits
(
    visit_id UInt64,
    country_id UInt64
)
ENGINE = MergeTree()
ORDER BY visit_id;

CREATE TABLE IF NOT EXISTS dictionary_visits_enriched
(
    visit_id UInt64,
    country_name String
)
ENGINE = MergeTree()
ORDER BY visit_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS dictionary_get_mv
TO dictionary_visits_enriched
AS
SELECT
    visit_id,
    dictGet('flow_test.dictionary_countries', 'country_name', country_id) AS country_name
FROM dictionary_visits;

CREATE VIEW IF NOT EXISTS dictionary_join_view AS
SELECT
    v.visit_id,
    d.country_code
FROM flow_test.dictionary_visits AS v
LEFT JOIN flow_test.dictionary_countries AS d
    ON v.country_id = d.country_id;
