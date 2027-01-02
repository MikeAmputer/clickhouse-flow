CREATE TABLE IF NOT EXISTS cte_orders
(
    order_id UInt64,
    customer_id UInt32,
    amount Decimal(18, 2),
    status LowCardinality(String)
)
ENGINE = MergeTree()
ORDER BY order_id;

CREATE TABLE IF NOT EXISTS cte_customers
(
    customer_id UInt32,
    name String,
    country LowCardinality(String)
)
ENGINE = MergeTree()
ORDER BY customer_id;

CREATE TABLE IF NOT EXISTS cte_refunds
(
    order_id UInt64,
    amount Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY order_id;

CREATE TABLE IF NOT EXISTS cte_customer_totals
(
    customer_id UInt32,
    orders UInt64,
    total Decimal(38, 2)
)
ENGINE = SummingMergeTree()
ORDER BY customer_id;

-- one name from WITH reads another one
CREATE MATERIALIZED VIEW IF NOT EXISTS cte_customer_totals_mv
TO cte_customer_totals
AS
WITH
    paid AS
    (
        SELECT customer_id, amount
        FROM cte_orders
        WHERE status = 'paid'
    ),
    totals AS
    (
        SELECT customer_id, count() AS orders, sum(amount) AS total
        FROM paid
        GROUP BY customer_id
    )
SELECT customer_id, orders, total
FROM totals;

-- a name from WITH on the right side of IN: country and customer_id of cte_customers filter the rows
CREATE VIEW IF NOT EXISTS cte_local_orders AS
WITH local_customers AS
(
    SELECT customer_id
    FROM cte_customers
    WHERE country = 'DE'
)
SELECT order_id, amount
FROM cte_orders
WHERE customer_id IN (local_customers);

-- an expression from WITH belongs to the query that uses it: here amount is a column of cte_refunds
CREATE VIEW IF NOT EXISTS cte_refunded_orders AS
WITH amount > 50 AS is_large
SELECT order_id, status
FROM cte_orders
WHERE order_id IN
(
    SELECT order_id
    FROM cte_refunds
    WHERE is_large
);

-- WITH inside WITH, and a subquery that returns one value
CREATE VIEW IF NOT EXISTS cte_order_shares AS
WITH shares AS
(
    WITH (SELECT max(amount) FROM cte_orders) AS largest
    SELECT order_id, amount / largest AS share
    FROM cte_orders
)
SELECT order_id, round(share * 100) AS percent
FROM shares;

-- both parts of UNION compute change, each in its own way
CREATE VIEW IF NOT EXISTS cte_balance_changes AS
WITH paid AS
(
    SELECT order_id, amount
    FROM cte_orders
    WHERE status = 'paid'
)
SELECT order_id, amount AS change
FROM paid
UNION ALL
SELECT order_id, -amount AS change
FROM cte_refunds;

CREATE TABLE IF NOT EXISTS cte_categories
(
    category_id UInt32,
    parent_id UInt32,
    name String
)
ENGINE = MergeTree()
ORDER BY category_id;

CREATE VIEW IF NOT EXISTS cte_category_paths AS
WITH RECURSIVE paths AS
(
    SELECT category_id, name AS path
    FROM cte_categories
    WHERE parent_id = 0
    UNION ALL
    SELECT child.category_id, concat(paths.path, ' / ', child.name) AS path
    FROM cte_categories AS child
    INNER JOIN paths ON child.parent_id = paths.category_id
)
SELECT category_id, path
FROM paths;

INSERT INTO cte_customers VALUES (1, 'Anna', 'DE'), (2, 'Ben', 'FR');

INSERT INTO cte_refunds VALUES (1, 60), (3, 30);

INSERT INTO cte_orders VALUES (1, 1, 40, 'paid'), (2, 1, 60, 'new'), (3, 2, 80, 'paid');

INSERT INTO cte_categories VALUES (1, 0, 'Food'), (2, 1, 'Fruit'), (3, 2, 'Apples');
