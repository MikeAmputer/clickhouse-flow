-- Reads the rows that are still in the Buffer and those of buffer_orders.
CREATE VIEW IF NOT EXISTS buffer_orders_total
AS
SELECT
    count() AS orders_count,
    sum(amount) AS total_amount
FROM buffer_orders_queue;

CREATE TABLE IF NOT EXISTS signups_web
(
    user_id UInt64,
    country LowCardinality(String)
)
ENGINE = MergeTree()
ORDER BY user_id;

CREATE TABLE IF NOT EXISTS signups_partner
(
    user_id UInt64,
    country LowCardinality(String)
)
ENGINE = MergeTree()
ORDER BY user_id;

CREATE TABLE IF NOT EXISTS signups_local
(
    user_id UInt64,
    country LowCardinality(String)
)
ENGINE = MergeTree()
ORDER BY user_id;

CREATE TABLE IF NOT EXISTS signups
AS signups_local
ENGINE = Distributed('default', 'flow_test', 'signups_local', user_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS signups_web_mv
TO signups
AS
SELECT
    user_id,
    country
FROM signups_web;

-- Writes straight into the local table, so these rows never pass through signups.
CREATE MATERIALIZED VIEW IF NOT EXISTS signups_partner_mv
TO signups_local
AS
SELECT
    user_id,
    country
FROM signups_partner;

-- Reads signups, so it counts the rows of both views.
CREATE VIEW IF NOT EXISTS signups_per_country
AS
SELECT
    country,
    count() AS signups_count
FROM signups
GROUP BY country;
