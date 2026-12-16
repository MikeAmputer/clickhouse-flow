CREATE DATABASE IF NOT EXISTS flow_compare_prod;

-- changed columns: see the dev version
CREATE TABLE IF NOT EXISTS flow_compare_prod.events
(
    event_id UInt64,
    event_time Date,
    legacy_flag UInt8,
    url String
)
ENGINE = MergeTree()
ORDER BY event_id;

-- unchanged target of a materialized view with a changed query
CREATE TABLE IF NOT EXISTS flow_compare_prod.events_daily
(
    event_date Date,
    events_count UInt64
)
ENGINE = SummingMergeTree()
ORDER BY event_date;

-- changed query: see the dev version
CREATE MATERIALIZED VIEW IF NOT EXISTS flow_compare_prod.events_daily_mv
TO flow_compare_prod.events_daily
AS
SELECT
    event_time AS event_date,
    count() AS events_count
FROM flow_compare_prod.events
GROUP BY event_date;

-- changed engine: ReplicatedMergeTree here, MergeTree in dev
CREATE TABLE IF NOT EXISTS flow_compare_prod.users
(
    user_id UInt32,
    country_id UInt64
)
ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/flow_compare_prod/users', '{replica}')
ORDER BY user_id;

-- changed sorting and primary key: see the dev version
CREATE TABLE IF NOT EXISTS flow_compare_prod.sessions
(
    session_id UInt64,
    user_id UInt32,
    started_at DateTime('UTC')
)
ENGINE = MergeTree()
ORDER BY session_id;

-- unchanged, source of the dictionary
CREATE TABLE IF NOT EXISTS flow_compare_prod.countries_source
(
    country_id UInt64,
    country_name String
)
ENGINE = MergeTree()
ORDER BY country_id;

-- unchanged: only the database name in SOURCE differs
CREATE DICTIONARY IF NOT EXISTS flow_compare_prod.countries
(
    country_id UInt64,
    country_name String
)
PRIMARY KEY country_id
SOURCE(CLICKHOUSE(DB 'flow_compare_prod' TABLE 'countries_source' USER 'developer' PASSWORD 'developer'))
LAYOUT(HASHED())
LIFETIME(MIN 60 MAX 120);

-- unchanged: only the database name in dictGet differs
CREATE VIEW IF NOT EXISTS flow_compare_prod.users_by_country AS
SELECT
    dictGet('flow_compare_prod.countries', 'country_name', country_id) AS country_name,
    count() AS users_count
FROM flow_compare_prod.users
GROUP BY country_name;

-- unchanged, source of a Distributed table and of a materialized view
CREATE TABLE IF NOT EXISTS flow_compare_prod.orders_local
(
    order_id UInt64,
    amount Decimal(10, 2)
)
ENGINE = MergeTree()
ORDER BY order_id;

-- unchanged: only the database name in the Distributed arguments differs
CREATE TABLE IF NOT EXISTS flow_compare_prod.orders
AS flow_compare_prod.orders_local
ENGINE = Distributed('default', 'flow_compare_prod', 'orders_local', order_id);

-- unchanged materialized view without TO: inner tables are matched despite different UUIDs
CREATE MATERIALIZED VIEW IF NOT EXISTS flow_compare_prod.orders_total_mv
ENGINE = SummingMergeTree()
ORDER BY order_id
AS
SELECT
    order_id,
    sum(amount) AS total
FROM flow_compare_prod.orders_local
GROUP BY order_id;

-- environment only: broker and consumer group differ from dev
CREATE TABLE IF NOT EXISTS flow_compare_prod.clicks_queue
(
    click_id UInt64,
    url String
)
ENGINE = Kafka('kafka-prod:9092', 'clicks', 'ch-flow-prod', 'JSONEachRow');

-- changed TTL and nothing else: 90 days here, 7 in dev
CREATE TABLE IF NOT EXISTS flow_compare_prod.clicks
(
    click_id UInt64,
    url String,
    clicked_at DateTime DEFAULT now()
)
ENGINE = MergeTree()
ORDER BY click_id
TTL clicked_at + INTERVAL 90 DAY;

-- unchanged materialized view between a changed source and a changed target
CREATE MATERIALIZED VIEW IF NOT EXISTS flow_compare_prod.clicks_mv
TO flow_compare_prod.clicks
AS
SELECT
    click_id,
    url
FROM flow_compare_prod.clicks_queue;

-- removed: exists only in prod
CREATE TABLE IF NOT EXISTS flow_compare_prod.legacy_export
(
    event_id UInt64,
    url String
)
ENGINE = MergeTree()
ORDER BY event_id;

-- removed together with its edges
CREATE MATERIALIZED VIEW IF NOT EXISTS flow_compare_prod.legacy_export_mv
TO flow_compare_prod.legacy_export
AS
SELECT
    event_id,
    url
FROM flow_compare_prod.events
WHERE legacy_flag = 1;

CREATE DATABASE IF NOT EXISTS flow_compare_dev;

-- changed columns: one retyped, one added, one removed
CREATE TABLE IF NOT EXISTS flow_compare_dev.events
(
    event_id UInt64,
    event_time DateTime('UTC'), -- was Date
    source String,
    url String
)
ENGINE = MergeTree()
ORDER BY event_id;

CREATE TABLE IF NOT EXISTS flow_compare_dev.events_daily
(
    event_date Date,
    events_count UInt64
)
ENGINE = SummingMergeTree()
ORDER BY event_date;

-- changed query: event_time is wrapped in toDate
CREATE MATERIALIZED VIEW IF NOT EXISTS flow_compare_dev.events_daily_mv
TO flow_compare_dev.events_daily
AS
SELECT
    toDate(event_time) AS event_date,
    count() AS events_count
FROM flow_compare_dev.events
GROUP BY event_date;

-- changed engine: MergeTree here, ReplicatedMergeTree in prod
CREATE TABLE IF NOT EXISTS flow_compare_dev.users
(
    user_id UInt32,
    country_id UInt64
)
ENGINE = MergeTree()
ORDER BY user_id;

-- changed sorting and primary key: user_id is put first
CREATE TABLE IF NOT EXISTS flow_compare_dev.sessions
(
    session_id UInt64,
    user_id UInt32,
    started_at DateTime('UTC')
)
ENGINE = MergeTree()
ORDER BY (user_id, session_id);

CREATE TABLE IF NOT EXISTS flow_compare_dev.countries_source
(
    country_id UInt64,
    country_name String
)
ENGINE = MergeTree()
ORDER BY country_id;

CREATE DICTIONARY IF NOT EXISTS flow_compare_dev.countries
(
    country_id UInt64,
    country_name String
)
PRIMARY KEY country_id
SOURCE(CLICKHOUSE(DB 'flow_compare_dev' TABLE 'countries_source' USER 'developer' PASSWORD 'developer'))
LAYOUT(HASHED())
LIFETIME(MIN 60 MAX 120);

CREATE VIEW IF NOT EXISTS flow_compare_dev.users_by_country AS
SELECT
    dictGet('flow_compare_dev.countries', 'country_name', country_id) AS country_name,
    count() AS users_count
FROM flow_compare_dev.users
GROUP BY country_name;

CREATE TABLE IF NOT EXISTS flow_compare_dev.orders_local
(
    order_id UInt64,
    amount Decimal(10, 2)
)
ENGINE = MergeTree()
ORDER BY order_id;

CREATE TABLE IF NOT EXISTS flow_compare_dev.orders
AS flow_compare_dev.orders_local
ENGINE = Distributed('default', 'flow_compare_dev', 'orders_local', order_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS flow_compare_dev.orders_total_mv
ENGINE = SummingMergeTree()
ORDER BY order_id
AS
SELECT
    order_id,
    sum(amount) AS total
FROM flow_compare_dev.orders_local
GROUP BY order_id;

-- environment only: broker and consumer group differ from prod
CREATE TABLE IF NOT EXISTS flow_compare_dev.clicks_queue
(
    click_id UInt64,
    url String
)
ENGINE = Kafka('kafka:9092', 'clicks', 'ch-flow-dev', 'JSONEachRow');

-- changed TTL and nothing else: 7 days here, 90 in prod
CREATE TABLE IF NOT EXISTS flow_compare_dev.clicks
(
    click_id UInt64,
    url String,
    clicked_at DateTime DEFAULT now()
)
ENGINE = MergeTree()
ORDER BY click_id
TTL clicked_at + INTERVAL 7 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS flow_compare_dev.clicks_mv
TO flow_compare_dev.clicks
AS
SELECT
    click_id,
    url
FROM flow_compare_dev.clicks_queue;

-- added: exists only in dev
CREATE TABLE IF NOT EXISTS flow_compare_dev.events_by_source
(
    source String,
    events_count UInt64
)
ENGINE = SummingMergeTree()
ORDER BY source;

-- added together with its edges
CREATE MATERIALIZED VIEW IF NOT EXISTS flow_compare_dev.events_by_source_mv
TO flow_compare_dev.events_by_source
AS
SELECT
    source,
    count() AS events_count
FROM flow_compare_dev.events
GROUP BY source;

-- changes of calculated columns: each column in the dev version is named after its case
CREATE TABLE IF NOT EXISTS flow_compare_prod.calculated_columns
(
    id UInt64,
    ts DateTime,
    unchanged Date MATERIALIZED toDate(ts),
    moved UInt32 MATERIALIZED toYYYYMM(ts),
    expression_changed Date MATERIALIZED toDate(ts),
    kind_changed DateTime DEFAULT ts + 60,
    expression_added UInt16,
    type_changed UInt32 MATERIALIZED id * 100,
    removed String MATERIALIZED toString(id) -- does not exist in dev
)
ENGINE = MergeTree()
ORDER BY id;

-- changes of calculated columns: each column is named after its case
CREATE TABLE IF NOT EXISTS flow_compare_dev.calculated_columns
(
    id UInt64,
    ts DateTime,
    unchanged Date MATERIALIZED toDate(ts),
    expression_changed Date MATERIALIZED toDate(ts, 'UTC'), -- was toDate(ts)
    kind_changed DateTime MATERIALIZED ts + 60, -- was DEFAULT
    expression_added UInt16 MATERIALIZED toYear(ts), -- was a plain column
    type_changed UInt64 MATERIALIZED id * 100, -- was UInt32, same expression
    added String ALIAS concat('#', toString(id)), -- does not exist in prod
    moved UInt32 MATERIALIZED toYYYYMM(ts) -- only moved, the column itself is not marked
)
ENGINE = MergeTree()
ORDER BY id;

-- changed column order and nothing else: see the dev version
CREATE TABLE IF NOT EXISTS flow_compare_prod.reordered_columns
(
    id UInt64,
    name String,
    city String
)
ENGINE = MergeTree()
ORDER BY id;

-- changed column order and nothing else: name and city are swapped
CREATE TABLE IF NOT EXISTS flow_compare_dev.reordered_columns
(
    id UInt64,
    city String,
    name String
)
ENGINE = MergeTree()
ORDER BY id;

-- a TTL change must not be hidden by another change: see the dev version
CREATE TABLE IF NOT EXISTS flow_compare_prod.page_views
(
    view_id UInt64,
    viewed_at DateTime,
    url String
)
ENGINE = MergeTree()
ORDER BY view_id
TTL viewed_at + INTERVAL 90 DAY;

-- a TTL change must not be hidden by another change: referrer is added AND the TTL goes from 90 to 7 days
CREATE TABLE IF NOT EXISTS flow_compare_dev.page_views
(
    view_id UInt64,
    viewed_at DateTime,
    url String,
    referrer String
)
ENGINE = MergeTree()
ORDER BY view_id
TTL viewed_at + INTERVAL 7 DAY;

-- changed definition: an index is added in dev
CREATE TABLE IF NOT EXISTS flow_compare_prod.search_log
(
    search_id UInt64,
    term String
)
ENGINE = MergeTree()
ORDER BY search_id;

-- changed definition: term_idx does not exist in prod
CREATE TABLE IF NOT EXISTS flow_compare_dev.search_log
(
    search_id UInt64,
    term String,
    INDEX term_idx term TYPE bloom_filter GRANULARITY 1
)
ENGINE = MergeTree()
ORDER BY search_id;

-- unchanged: same settings as in dev, written in a different order
CREATE TABLE IF NOT EXISTS flow_compare_prod.settings_order
(
    id UInt64
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS min_bytes_for_wide_part = 0, merge_with_ttl_timeout = 3600;

-- unchanged: same settings as in prod, written in a different order
CREATE TABLE IF NOT EXISTS flow_compare_dev.settings_order
(
    id UInt64
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS merge_with_ttl_timeout = 3600, min_bytes_for_wide_part = 0;

-- unchanged source of a retargeted materialized view
CREATE TABLE IF NOT EXISTS flow_compare_prod.signups
(
    user_id UInt64
)
ENGINE = MergeTree()
ORDER BY user_id;

-- target of signups_mv in prod
CREATE TABLE IF NOT EXISTS flow_compare_prod.signups_v1
(
    user_id UInt64
)
ENGINE = MergeTree()
ORDER BY user_id;

-- target of signups_mv in dev
CREATE TABLE IF NOT EXISTS flow_compare_prod.signups_v2
(
    user_id UInt64
)
ENGINE = MergeTree()
ORDER BY user_id;

-- rewired edges: writes into signups_v1 here, into signups_v2 in dev
CREATE MATERIALIZED VIEW IF NOT EXISTS flow_compare_prod.signups_mv
TO flow_compare_prod.signups_v1
AS
SELECT user_id
FROM flow_compare_prod.signups;

-- a table that became a view: a table here, a view in dev
CREATE TABLE IF NOT EXISTS flow_compare_prod.active_users
(
    user_id UInt64
)
ENGINE = MergeTree()
ORDER BY user_id;

CREATE TABLE IF NOT EXISTS flow_compare_dev.signups
(
    user_id UInt64
)
ENGINE = MergeTree()
ORDER BY user_id;

CREATE TABLE IF NOT EXISTS flow_compare_dev.signups_v1
(
    user_id UInt64
)
ENGINE = MergeTree()
ORDER BY user_id;

CREATE TABLE IF NOT EXISTS flow_compare_dev.signups_v2
(
    user_id UInt64
)
ENGINE = MergeTree()
ORDER BY user_id;

-- rewired edges: writes into signups_v2 here, into signups_v1 in prod
CREATE MATERIALIZED VIEW IF NOT EXISTS flow_compare_dev.signups_mv
TO flow_compare_dev.signups_v2
AS
SELECT user_id
FROM flow_compare_dev.signups;

-- a table that became a view: a view here, a table in prod
CREATE VIEW IF NOT EXISTS flow_compare_dev.active_users AS
SELECT DISTINCT user_id
FROM flow_compare_dev.signups;

-- changed comments and nothing else: see the dev version
CREATE TABLE IF NOT EXISTS flow_compare_prod.invoices
(
    invoice_id UInt64,
    amount UInt64 COMMENT 'Invoice total'
)
ENGINE = MergeTree()
ORDER BY invoice_id;

-- changed comments and nothing else: the comment on amount is reworded
CREATE TABLE IF NOT EXISTS flow_compare_dev.invoices
(
    invoice_id UInt64,
    amount UInt64 COMMENT 'Invoice total in cents'
)
ENGINE = MergeTree()
ORDER BY invoice_id;
