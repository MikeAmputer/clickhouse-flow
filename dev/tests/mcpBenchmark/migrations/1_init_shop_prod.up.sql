CREATE DATABASE IF NOT EXISTS shop_prod;

-- website

-- no broker is running under this name, so nothing arrives here and the next migrations fill web_events_local directly
CREATE TABLE IF NOT EXISTS shop_prod.web_events_queue
(
    event_id UInt64,
    event_time DateTime,
    session_id UInt64,
    customer_id UInt32,
    event_type LowCardinality(String),
    product_id UInt32,
    url String,
    device LowCardinality(String)
)
ENGINE = Kafka('kafka-prod:9092', 'web-events', 'shop-prod', 'JSONEachRow');

CREATE TABLE IF NOT EXISTS shop_prod.web_events_local
(
    event_id UInt64,
    event_time DateTime,
    session_id UInt64,
    customer_id UInt32,
    event_type LowCardinality(String),
    product_id UInt32,
    url String,
    device LowCardinality(String)
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (event_type, event_time);

CREATE TABLE IF NOT EXISTS shop_prod.web_events
AS shop_prod.web_events_local
ENGINE = Distributed('default', 'shop_prod', 'web_events_local', session_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_web_events
TO shop_prod.web_events_local
AS
SELECT
    event_id,
    event_time,
    session_id,
    customer_id,
    event_type,
    product_id,
    url,
    device
FROM shop_prod.web_events_queue;

CREATE VIEW IF NOT EXISTS shop_prod.events_by_device AS
SELECT
    toDate(event_time) AS day,
    device,
    count() AS events
FROM shop_prod.web_events
GROUP BY day, device;

CREATE TABLE IF NOT EXISTS shop_prod.page_views_hourly
(
    hour DateTime,
    url String,
    views UInt64
)
ENGINE = SummingMergeTree
ORDER BY (hour, url);

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_page_views_hourly
TO shop_prod.page_views_hourly
AS
SELECT
    toStartOfHour(event_time) AS hour,
    url,
    count() AS views
FROM shop_prod.web_events_local
WHERE event_type IN ('page_view', 'product_view')
GROUP BY hour, url;

CREATE TABLE IF NOT EXISTS shop_prod.page_views_daily
(
    day Date,
    url String,
    views UInt64
)
ENGINE = SummingMergeTree
ORDER BY (day, url);

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_page_views_daily
TO shop_prod.page_views_daily
AS
SELECT
    toDate(hour) AS day,
    url,
    sum(h.views) AS views
FROM shop_prod.page_views_hourly AS h
GROUP BY day, url;

-- catalog

CREATE TABLE IF NOT EXISTS shop_prod.categories
(
    category_id UInt16,
    name String
)
ENGINE = MergeTree
ORDER BY category_id;

CREATE TABLE IF NOT EXISTS shop_prod.products
(
    product_id UInt32,
    name String,
    category_id UInt16,
    price Decimal(10, 2),
    is_active Bool
)
ENGINE = MergeTree
ORDER BY product_id;

CREATE DICTIONARY IF NOT EXISTS shop_prod.products_dict
(
    product_id UInt64,
    name String,
    category_id UInt16
)
PRIMARY KEY product_id
SOURCE(CLICKHOUSE(DB 'shop_prod' TABLE 'products' USER 'developer' PASSWORD 'developer'))
LAYOUT(HASHED())
LIFETIME(MIN 300 MAX 600);

CREATE TABLE IF NOT EXISTS shop_prod.product_views_daily
(
    day Date,
    product_id UInt32,
    views UInt64
)
ENGINE = SummingMergeTree
ORDER BY (day, product_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_product_views_daily
TO shop_prod.product_views_daily
AS
SELECT
    toDate(event_time) AS day,
    product_id,
    count() AS views
FROM shop_prod.web_events_local
WHERE event_type = 'product_view'
GROUP BY day, product_id;

CREATE TABLE IF NOT EXISTS shop_prod.product_popularity
(
    product_id UInt32,
    score Float64,
    updated_on Date
)
ENGINE = ReplacingMergeTree(updated_on)
ORDER BY product_id;

CREATE DICTIONARY IF NOT EXISTS shop_prod.product_popularity_dict
(
    product_id UInt64,
    score Float64 DEFAULT 0
)
PRIMARY KEY product_id
SOURCE(CLICKHOUSE(DB 'shop_prod' TABLE 'product_popularity' USER 'developer' PASSWORD 'developer'))
LAYOUT(HASHED())
LIFETIME(MIN 300 MAX 600);

-- a new score is made from the new views and the score so far
CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_product_popularity
TO shop_prod.product_popularity
AS
SELECT
    product_id,
    0.9 * dictGet('shop_prod.product_popularity_dict', 'score', toUInt64(product_id)) + sum(views) AS score,
    max(day) AS updated_on
FROM shop_prod.product_views_daily
GROUP BY product_id;

-- orders

-- no broker is running under this name, so nothing arrives here and the next migrations fill orders directly
CREATE TABLE IF NOT EXISTS shop_prod.orders_queue
(
    order_id UInt64,
    customer_id UInt32,
    created_at DateTime,
    status LowCardinality(String),
    currency String,
    items Array(Tuple(product_id UInt32, quantity UInt16, price Decimal(10, 2)))
)
ENGINE = Kafka('kafka-prod:9092', 'orders', 'shop-prod', 'JSONEachRow');

CREATE TABLE IF NOT EXISTS shop_prod.orders
(
    order_id UInt64,
    customer_id UInt32,
    created_at DateTime,
    status Enum8('new' = 1, 'paid' = 2, 'shipped' = 3, 'cancelled' = 4),
    currency String,
    items Array(Tuple(product_id UInt32, quantity UInt16, price Decimal(10, 2)))
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(created_at)
ORDER BY order_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_orders
TO shop_prod.orders
AS
SELECT
    order_id,
    customer_id,
    created_at,
    status,
    currency,
    items
FROM shop_prod.orders_queue;

CREATE TABLE IF NOT EXISTS shop_prod.exchange_rates
(
    currency String,
    rate_to_eur Decimal(12, 6),
    updated_at DateTime
)
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY currency;

CREATE DICTIONARY IF NOT EXISTS shop_prod.exchange_rates_dict
(
    currency String,
    rate_to_eur Decimal(12, 6)
)
PRIMARY KEY currency
SOURCE(CLICKHOUSE(DB 'shop_prod' TABLE 'exchange_rates' USER 'developer' PASSWORD 'developer'))
LAYOUT(COMPLEX_KEY_HASHED())
LIFETIME(MIN 300 MAX 600);

CREATE TABLE IF NOT EXISTS shop_prod.order_items
(
    order_id UInt64,
    customer_id UInt32,
    product_id UInt32,
    order_day Date,
    quantity UInt16,
    amount Decimal(18, 2),
    amount_eur Decimal(18, 2)
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(order_day)
ORDER BY (order_day, product_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_order_items
TO shop_prod.order_items
AS
SELECT
    order_id,
    customer_id,
    item.product_id AS product_id,
    toDate(created_at) AS order_day,
    item.quantity AS quantity,
    item.quantity * item.price AS amount,
    amount * dictGet('shop_prod.exchange_rates_dict', 'rate_to_eur', currency) AS amount_eur
FROM shop_prod.orders
ARRAY JOIN items AS item
WHERE status != 'cancelled';

CREATE TABLE IF NOT EXISTS shop_prod.sales_daily
(
    day Date,
    category_id UInt16,
    items UInt64,
    revenue_eur Decimal(18, 2)
)
ENGINE = SummingMergeTree
ORDER BY (day, category_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_sales_daily
TO shop_prod.sales_daily
AS
SELECT
    order_day AS day,
    dictGet('shop_prod.products_dict', 'category_id', toUInt64(product_id)) AS category_id,
    sum(quantity) AS items,
    sum(amount_eur) AS revenue_eur
FROM shop_prod.order_items
GROUP BY day, category_id;

CREATE VIEW IF NOT EXISTS shop_prod.sales_by_category AS
SELECT
    c.name AS category,
    sum(s.items) AS items,
    sum(s.revenue_eur) AS revenue_eur
FROM shop_prod.sales_daily AS s
INNER JOIN shop_prod.categories AS c ON c.category_id = s.category_id
GROUP BY category;

-- written for the old warehouse system, exists only in prod
CREATE TABLE IF NOT EXISTS shop_prod.orders_export
(
    order_id UInt64,
    created_at DateTime
)
ENGINE = MergeTree
ORDER BY order_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_orders_export
TO shop_prod.orders_export
AS
SELECT
    order_id,
    created_at
FROM shop_prod.orders
WHERE status = 'paid';

-- customers

CREATE TABLE IF NOT EXISTS shop_prod.customers
(
    customer_id UInt32,
    name String,
    email String,
    country_code LowCardinality(String),
    registered_at DateTime
)
ENGINE = MergeTree
ORDER BY customer_id;

CREATE TABLE IF NOT EXISTS shop_prod.customer_orders
(
    customer_id UInt32,
    orders AggregateFunction(uniqExact, UInt64),
    spent_eur SimpleAggregateFunction(sum, Decimal(38, 2)),
    last_order_day SimpleAggregateFunction(max, Date)
)
ENGINE = AggregatingMergeTree
ORDER BY customer_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_customer_orders
TO shop_prod.customer_orders
AS
SELECT
    customer_id,
    uniqExactState(order_id) AS orders,
    sum(amount_eur) AS spent_eur,
    max(order_day) AS last_order_day
FROM shop_prod.order_items
GROUP BY customer_id;

CREATE TABLE IF NOT EXISTS shop_prod.customer_segments
(
    customer_id UInt32,
    segment LowCardinality(String)
)
ENGINE = MergeTree
ORDER BY customer_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_customer_segments
REFRESH EVERY 1 DAY
TO shop_prod.customer_segments
AS
SELECT
    customer_id,
    multiIf(sum(spent_eur) >= 2000, 'gold', sum(spent_eur) >= 500, 'silver', 'bronze') AS segment
FROM shop_prod.customer_orders
GROUP BY customer_id;

-- payments

CREATE TABLE IF NOT EXISTS shop_prod.card_payments
(
    payment_id UInt64,
    order_id UInt64,
    amount_eur Decimal(18, 2),
    status Enum8('approved' = 1, 'declined' = 2),
    paid_at DateTime
)
ENGINE = MergeTree
ORDER BY payment_id;

CREATE TABLE IF NOT EXISTS shop_prod.wallet_payments
(
    payment_id UInt64,
    order_id UInt64,
    amount_eur Decimal(18, 2),
    provider LowCardinality(String),
    paid_at DateTime
)
ENGINE = MergeTree
ORDER BY payment_id;

CREATE TABLE IF NOT EXISTS shop_prod.payments
(
    payment_id UInt64,
    order_id UInt64,
    method LowCardinality(String),
    amount_eur Decimal(18, 2),
    paid_at DateTime
)
ENGINE = MergeTree
ORDER BY (paid_at, payment_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_card_payments
TO shop_prod.payments
AS
SELECT
    payment_id,
    order_id,
    'card' AS method,
    amount_eur,
    paid_at
FROM shop_prod.card_payments
WHERE status = 'approved';

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_wallet_payments
TO shop_prod.payments
AS
SELECT
    payment_id,
    order_id,
    'wallet' AS method,
    amount_eur,
    paid_at
FROM shop_prod.wallet_payments;

-- payments is a name from WITH here and not the table
CREATE VIEW IF NOT EXISTS shop_prod.declined_cards AS
WITH payments AS
(
    SELECT
        toDate(paid_at) AS day,
        amount_eur
    FROM shop_prod.card_payments
    WHERE status = 'declined'
)
SELECT
    day,
    count() AS declined,
    sum(amount_eur) AS declined_eur
FROM payments
GROUP BY day;

-- names the view of the card payments, but ClickHouse reads its target, so the wallet payments are here too
CREATE VIEW IF NOT EXISTS shop_prod.payments_summary AS
SELECT
    toDate(paid_at) AS day,
    count() AS payments,
    sum(amount_eur) AS total_eur
FROM shop_prod.mv_card_payments
GROUP BY day;

CREATE TABLE IF NOT EXISTS shop_prod.refunds
(
    refund_id UInt64,
    payment_id UInt64,
    amount_eur Decimal(18, 2),
    refunded_at DateTime
)
ENGINE = MergeTree
ORDER BY refund_id;

CREATE TABLE IF NOT EXISTS shop_prod.net_revenue_daily
(
    day Date,
    paid_eur Decimal(18, 2),
    refunded_eur Decimal(18, 2),
    net_eur Decimal(18, 2)
)
ENGINE = MergeTree
ORDER BY day;

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_net_revenue_daily
REFRESH EVERY 6 HOUR
TO shop_prod.net_revenue_daily
AS
SELECT
    day,
    sum(paid) AS paid_eur,
    sum(refunded) AS refunded_eur,
    paid_eur - refunded_eur AS net_eur
FROM
(
    SELECT toDate(paid_at) AS day, amount_eur AS paid, toDecimal64(0, 2) AS refunded
    FROM shop_prod.payments
    UNION ALL
    SELECT toDate(refunded_at) AS day, toDecimal64(0, 2) AS paid, amount_eur AS refunded
    FROM shop_prod.refunds
)
GROUP BY day;

-- delivery and stock

CREATE TABLE IF NOT EXISTS shop_prod.shipments
(
    shipment_id UInt64,
    order_id UInt64,
    carrier LowCardinality(String),
    promised_on Date,
    delivered_on Nullable(Date)
)
ENGINE = MergeTree
ORDER BY shipment_id;

CREATE VIEW IF NOT EXISTS shop_prod.late_deliveries AS
SELECT
    shipment_id,
    carrier,
    dateDiff('day', promised_on, delivered_on) AS days_late
FROM shop_prod.shipments
WHERE delivered_on > promised_on;

CREATE VIEW IF NOT EXISTS shop_prod.carrier_delays AS
SELECT
    carrier,
    count() AS late,
    avg(days_late) AS average_days
FROM shop_prod.late_deliveries
GROUP BY carrier;

CREATE TABLE IF NOT EXISTS shop_prod.stock_movements
(
    movement_id UInt64,
    product_id UInt32,
    warehouse LowCardinality(String),
    change Int32,
    moved_at DateTime
)
ENGINE = MergeTree
ORDER BY (product_id, moved_at);

CREATE TABLE IF NOT EXISTS shop_prod.stock_movements_buffer
AS shop_prod.stock_movements
ENGINE = Buffer('shop_prod', 'stock_movements', 1, 10, 60, 1000, 10000, 100000, 10000000);

CREATE TABLE IF NOT EXISTS shop_prod.stock_levels
(
    warehouse LowCardinality(String),
    product_id UInt32,
    quantity Int64
)
ENGINE = SummingMergeTree
ORDER BY (warehouse, product_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_stock_levels
TO shop_prod.stock_levels
AS
SELECT
    warehouse,
    product_id,
    sum(change) AS quantity
FROM shop_prod.stock_movements
GROUP BY warehouse, product_id;

-- marketing

CREATE TABLE IF NOT EXISTS shop_prod.campaigns
(
    campaign_id UInt32,
    name String,
    budget_eur Decimal(18, 2)
)
ENGINE = MergeTree
ORDER BY campaign_id;

CREATE TABLE IF NOT EXISTS shop_prod.ad_clicks
(
    click_id UInt64,
    campaign_id UInt32,
    cost_eur Decimal(10, 4),
    clicked_at DateTime
)
ENGINE = MergeTree
ORDER BY (campaign_id, clicked_at);

CREATE TABLE IF NOT EXISTS shop_prod.campaign_clicks_daily
(
    day Date,
    campaign_id UInt32,
    clicks UInt64,
    cost_eur Decimal(18, 4)
)
ENGINE = SummingMergeTree
ORDER BY (day, campaign_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_campaign_clicks_daily
TO shop_prod.campaign_clicks_daily
AS
SELECT
    toDate(clicked_at) AS day,
    campaign_id,
    count() AS clicks,
    sum(a.cost_eur) AS cost_eur
FROM shop_prod.ad_clicks AS a
GROUP BY day, campaign_id;

CREATE VIEW IF NOT EXISTS shop_prod.campaign_performance AS
SELECT
    c.name AS campaign,
    c.budget_eur AS budget_eur,
    sum(k.clicks) AS clicks,
    sum(k.cost_eur) AS cost_eur
FROM shop_prod.campaign_clicks_daily AS k
INNER JOIN shop_prod.campaigns AS c ON c.campaign_id = k.campaign_id
GROUP BY campaign, budget_eur;

-- the table of this view was dropped and the view was forgotten, exists only in prod
CREATE TABLE IF NOT EXISTS shop_prod.newsletter_opens
(
    newsletter_id UInt32,
    customer_id UInt32,
    opened_at DateTime
)
ENGINE = MergeTree
ORDER BY newsletter_id;

CREATE VIEW IF NOT EXISTS shop_prod.newsletter_readers AS
SELECT
    newsletter_id,
    uniq(customer_id) AS readers
FROM shop_prod.newsletter_opens
GROUP BY newsletter_id;

DROP TABLE IF EXISTS shop_prod.newsletter_opens;

-- support and audit

CREATE TABLE IF NOT EXISTS shop_prod.support_tickets
(
    ticket_id UInt32,
    customer_id UInt32,
    topic Enum8('delivery' = 1, 'payment' = 2, 'return' = 3),
    status Enum8('open' = 1, 'closed' = 2),
    opened_at DateTime
)
ENGINE = MergeTree
ORDER BY ticket_id;

CREATE TABLE IF NOT EXISTS shop_prod.audit_log_2025
(
    event_time DateTime,
    employee String,
    action String
)
ENGINE = MergeTree
ORDER BY event_time;

CREATE TABLE IF NOT EXISTS shop_prod.audit_log_2026
(
    event_time DateTime,
    employee String,
    action String
)
ENGINE = MergeTree
ORDER BY event_time;

CREATE VIEW IF NOT EXISTS shop_prod.audit_log_all AS
SELECT
    event_time,
    employee,
    action
FROM merge('shop_prod', '^audit_log_20[0-9]+$');

-- key figures

CREATE TABLE IF NOT EXISTS shop_prod.kpi_daily
(
    day Date,
    page_views UInt64,
    items_sold UInt64,
    net_revenue_eur Decimal(18, 2)
)
ENGINE = MergeTree
ORDER BY day;

CREATE MATERIALIZED VIEW IF NOT EXISTS shop_prod.mv_kpi_daily
REFRESH EVERY 1 DAY
TO shop_prod.kpi_daily
AS
SELECT
    r.day AS day,
    v.page_views AS page_views,
    s.items_sold AS items_sold,
    r.net_eur AS net_revenue_eur
FROM shop_prod.net_revenue_daily AS r
LEFT JOIN
(
    SELECT day, sum(views) AS page_views
    FROM shop_prod.page_views_daily
    GROUP BY day
) AS v ON v.day = r.day
LEFT JOIN
(
    SELECT day, sum(items) AS items_sold
    FROM shop_prod.sales_daily
    GROUP BY day
) AS s ON s.day = r.day;

CREATE VIEW IF NOT EXISTS shop_prod.weekly_report AS
SELECT
    toMonday(day) AS week,
    sum(k.page_views) AS page_views,
    sum(k.items_sold) AS items_sold,
    sum(k.net_revenue_eur) AS net_revenue_eur
FROM shop_prod.kpi_daily AS k
GROUP BY week;
