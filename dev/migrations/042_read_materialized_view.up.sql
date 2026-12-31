CREATE TABLE IF NOT EXISTS payments_online
(
    payment_id UInt64,
    amount Decimal(18, 2),
    status LowCardinality(String)
)
ENGINE = MergeTree()
ORDER BY payment_id;

CREATE TABLE IF NOT EXISTS payments_in_store
(
    payment_id UInt64,
    amount Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY payment_id;

CREATE TABLE IF NOT EXISTS payments
(
    payment_id UInt64,
    amount Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY payment_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS payments_online_mv
TO payments
AS
SELECT
    payment_id,
    amount
FROM payments_online
WHERE status = 'paid';

CREATE MATERIALIZED VIEW IF NOT EXISTS payments_in_store_mv
TO payments
AS
SELECT
    payment_id,
    amount
FROM payments_in_store;

-- Names only the view of the online payments, but ClickHouse reads its target, so the payments in stores are here too.
CREATE VIEW IF NOT EXISTS payments_total
AS
SELECT
    count() AS payments_count,
    sum(amount) AS total_amount
FROM payments_online_mv;
