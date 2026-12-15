CREATE TABLE IF NOT EXISTS inner_orders
(
    order_id UInt64,
    customer_id UInt32,
    amount Decimal(10, 2),
    order_date Date
)
ENGINE = MergeTree()
ORDER BY order_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS inner_daily_revenue_mv
ENGINE = SummingMergeTree()
ORDER BY order_date
AS
SELECT
    order_date,
    count() AS orders_count,
    sum(amount) AS revenue
FROM inner_orders
GROUP BY order_date;

INSERT INTO inner_orders (order_id, customer_id, amount, order_date) VALUES
    (1, 101, 19.90, '2026-12-01'),
    (2, 102, 45.00, '2026-12-01'),
    (3, 101, 12.50, '2026-12-02');

INSERT INTO inner_orders (order_id, customer_id, amount, order_date) VALUES
    (4, 103, 80.00, '2026-12-02'),
    (5, 102, 7.25, '2026-12-03');
