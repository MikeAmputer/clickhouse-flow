CREATE TABLE IF NOT EXISTS buffer_orders_input
(
    order_id UInt64,
    customer_id UInt32,
    amount Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY order_id;

CREATE TABLE IF NOT EXISTS buffer_orders
AS buffer_orders_input
ENGINE = MergeTree()
ORDER BY order_id;

CREATE TABLE IF NOT EXISTS buffer_orders_queue
AS buffer_orders
ENGINE = Buffer('flow_test', 'buffer_orders', 1, 10, 60, 100, 10000, 100000, 10000000);

CREATE MATERIALIZED VIEW IF NOT EXISTS buffer_orders_queue_mv
TO buffer_orders_queue
AS
SELECT
    order_id,
    customer_id,
    amount
FROM buffer_orders_input;

CREATE TABLE IF NOT EXISTS buffer_orders_log
(
    order_id UInt64
)
ENGINE = MergeTree()
ORDER BY order_id;

-- Runs when rows are inserted into the Buffer table.
CREATE MATERIALIZED VIEW IF NOT EXISTS buffer_orders_log_mv
TO buffer_orders_log
AS
SELECT order_id
FROM buffer_orders_queue;

CREATE TABLE IF NOT EXISTS buffer_orders_per_customer
(
    customer_id UInt32,
    amount Decimal(18, 2)
)
ENGINE = SummingMergeTree()
ORDER BY customer_id;

-- Runs later, when the Buffer table writes its rows into buffer_orders.
CREATE MATERIALIZED VIEW IF NOT EXISTS buffer_orders_per_customer_mv
TO buffer_orders_per_customer
AS
SELECT
    customer_id,
    sum(amount) AS amount
FROM buffer_orders
GROUP BY customer_id;

CREATE TABLE IF NOT EXISTS buffer_visits_local
(
    visit_id UInt64,
    page String
)
ENGINE = MergeTree()
ORDER BY visit_id;

CREATE TABLE IF NOT EXISTS buffer_visits
AS buffer_visits_local
ENGINE = Distributed('default', 'flow_test', 'buffer_visits_local', visit_id);

CREATE TABLE IF NOT EXISTS buffer_visits_queue
AS buffer_visits
ENGINE = Buffer('flow_test', 'buffer_visits', 1, 10, 60, 100, 10000, 100000, 10000000);
