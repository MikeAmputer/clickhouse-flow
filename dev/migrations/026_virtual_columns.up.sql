CREATE TABLE IF NOT EXISTS virtual_visits_queue
(
    visit_id UInt64,
    customer_id Int32
)
ENGINE = Kafka
SETTINGS
    kafka_broker_list = 'kafka:9092',
    kafka_topic_list = 'visits',
    kafka_group_name = 'ch-flow-dev-visits',
    kafka_format = 'JSONEachRow';

CREATE TABLE IF NOT EXISTS virtual_customers
(
    customer_id Int32,
    customer_name String,
    country_code String
)
ENGINE = PostgreSQL('postgres:5432', 'flow_test', 'customers', 'developer', 'developer');

CREATE TABLE IF NOT EXISTS virtual_visits
(
    visit_id UInt64,
    customer_name String,
    visited_at Nullable(DateTime),
    topic String
)
ENGINE = MergeTree()
ORDER BY visit_id;

-- _timestamp and _topic belong to the Kafka table only.
CREATE MATERIALIZED VIEW IF NOT EXISTS virtual_visits_mv
TO virtual_visits
AS
SELECT
    q.visit_id AS visit_id,
    c.customer_name AS customer_name,
    q._timestamp AS visited_at,
    q._topic AS topic
FROM virtual_visits_queue AS q
LEFT JOIN virtual_customers AS c ON c.customer_id = q.customer_id;

CREATE TABLE IF NOT EXISTS virtual_pages
(
    line String
)
ENGINE = URL('http://clickhouse:8123/ping', 'LineAsString');

-- _path and _file belong to the URL table only.
CREATE VIEW IF NOT EXISTS virtual_visited_pages
AS
SELECT
    v.visit_id AS visit_id,
    p.line AS line,
    p._path AS path,
    p._file AS file
FROM virtual_visits AS v
CROSS JOIN virtual_pages AS p;
