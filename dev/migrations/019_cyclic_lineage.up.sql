-- Distributed cycle 1: a view reads the Distributed table and writes into its local table.
-- ClickHouse accepts it and does not loop, but rows reach the local table twice.
CREATE TABLE IF NOT EXISTS cyclic_events_local
(
    event_id UInt64,
    user_id UInt32,
    payload String
)
ENGINE = MergeTree()
ORDER BY event_id;

CREATE TABLE IF NOT EXISTS cyclic_events
AS cyclic_events_local
ENGINE = Distributed('default', 'flow_test', 'cyclic_events_local', user_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS cyclic_events_copy_mv
TO cyclic_events_local
AS
SELECT
    event_id,
    user_id,
    payload
FROM cyclic_events;

-- Distributed cycle 2: a view reads the local table and writes into the Distributed table over it.
-- Every insert into the local table triggers the view again, so this one is a real insert loop.
CREATE TABLE IF NOT EXISTS cyclic_orders_local
(
    order_id UInt64,
    user_id UInt32,
    amount Float64
)
ENGINE = MergeTree()
ORDER BY order_id;

CREATE TABLE IF NOT EXISTS cyclic_orders
AS cyclic_orders_local
ENGINE = Distributed('default', 'flow_test', 'cyclic_orders_local', user_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS cyclic_orders_reshard_mv
TO cyclic_orders
AS
SELECT
    order_id,
    user_id,
    amount
FROM cyclic_orders_local;

-- Dictionary cycle: the dictionary reads a table, and the view that fills that table looks the dictionary up.
-- Valid at runtime: the dictionary refreshes on a timer and the view fires on inserts into cyclic_signups.
CREATE TABLE IF NOT EXISTS cyclic_countries
(
    country_id UInt64,
    country_name String
)
ENGINE = MergeTree()
ORDER BY country_id;

CREATE DICTIONARY IF NOT EXISTS cyclic_countries_dict
(
    country_id UInt64,
    country_name String
)
PRIMARY KEY country_id
SOURCE(CLICKHOUSE(DB 'flow_test' TABLE 'cyclic_countries' USER 'developer' PASSWORD 'developer'))
LAYOUT(HASHED())
LIFETIME(MIN 60 MAX 120);

CREATE TABLE IF NOT EXISTS cyclic_signups
(
    signup_id UInt64,
    country_id UInt64
)
ENGINE = MergeTree()
ORDER BY signup_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS cyclic_signups_mv
TO cyclic_countries
AS
SELECT
    country_id,
    dictGet('flow_test.cyclic_countries_dict', 'country_name', country_id) AS country_name
FROM cyclic_signups;
