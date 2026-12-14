CREATE TABLE IF NOT EXISTS kafka_clicks_queue
(
    click_id UInt64,
    url String
)
ENGINE = Kafka
SETTINGS
    kafka_broker_list = 'kafka:9092',
    kafka_topic_list = 'clicks',
    kafka_group_name = 'ch-flow-dev',
    kafka_format = 'JSONEachRow';

CREATE TABLE IF NOT EXISTS kafka_clicks
(
    click_id UInt64,
    url String
)
ENGINE = MergeTree()
ORDER BY click_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS kafka_consume_mv
TO kafka_clicks
AS
SELECT
    click_id,
    url
FROM kafka_clicks_queue;

CREATE TABLE IF NOT EXISTS kafka_checkout_clicks_sink
(
    click_id UInt64,
    url String
)
ENGINE = Kafka('kafka:9092', 'checkout-clicks', 'ch-flow-dev-sink', 'JSONEachRow');

CREATE MATERIALIZED VIEW IF NOT EXISTS kafka_produce_mv
TO kafka_checkout_clicks_sink
AS
SELECT
    click_id,
    url
FROM kafka_clicks
WHERE url LIKE '%checkout%';
