CREATE TABLE IF NOT EXISTS parameter_orders
(
    order_id UInt64,
    customer String,
    amount Decimal(18, 2),
    status LowCardinality(String)
)
ENGINE = MergeTree()
ORDER BY order_id;

-- a view with a parameter: the server does not list its columns
CREATE VIEW IF NOT EXISTS parameter_orders_from AS
SELECT
    order_id,
    customer AS buyer,
    amount
FROM parameter_orders
WHERE status = 'paid' AND amount >= {min_amount:Decimal(18, 2)};

-- ClickHouse saves the value as '[HIDDEN]', so the sandbox cannot create this view
CREATE VIEW IF NOT EXISTS parameter_large_buyers AS
SELECT
    buyer,
    sum(amount) AS total
FROM flow_test.parameter_orders_from(min_amount = 100)
GROUP BY buyer;

-- the QUERY of a dictionary keeps the value, so the sandbox can create this one
CREATE DICTIONARY IF NOT EXISTS parameter_order_buyers
(
    order_id UInt64,
    buyer String
)
PRIMARY KEY order_id
SOURCE(CLICKHOUSE(
    QUERY 'SELECT order_id, buyer FROM flow_test.parameter_orders_from(min_amount = 50)'
    USER 'developer' PASSWORD 'developer'
))
LAYOUT(HASHED())
LIFETIME(MIN 60 MAX 120);

INSERT INTO parameter_orders VALUES (1, 'Anna', 40, 'paid'), (2, 'Ben', 150, 'paid'), (3, 'Anna', 220, 'new'), (4, 'Anna', 120, 'paid');
