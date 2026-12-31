CREATE TABLE IF NOT EXISTS conditional_orders
(
    order_id UInt64,
    product_id UInt64,
    quantity UInt32,
    is_member Bool
)
ENGINE = MergeTree()
ORDER BY order_id;

CREATE TABLE IF NOT EXISTS conditional_prices
(
    product_id UInt64,
    price Decimal(18, 2),
    is_on_sale Bool
)
ENGINE = MergeTree()
ORDER BY product_id;

CREATE TABLE IF NOT EXISTS conditional_member_prices
(
    product_id UInt64,
    price Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY product_id;

CREATE TABLE IF NOT EXISTS conditional_old_prices
(
    product_id UInt64,
    price Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY product_id;

-- the price comes from one of two tables, so total is made from both of them and from is_member
CREATE VIEW IF NOT EXISTS conditional_order_totals AS
SELECT
    o.order_id AS order_id,
    o.quantity * (o.is_member ? m.price : p.price) AS total
FROM conditional_orders AS o
INNER JOIN conditional_prices AS p ON p.product_id = o.product_id
INNER JOIN conditional_member_prices AS m ON m.product_id = o.product_id;

-- price in the subquery is the one of merge(), not of conditional_prices. merge() has no link, so conditional_old_prices
-- only says that this view may read it
CREATE VIEW IF NOT EXISTS conditional_price_limits AS
SELECT
    product_id,
    price,
    is_on_sale ? (SELECT max(price) FROM merge('flow_test', '^conditional_old_prices$')) : price AS price_limit
FROM conditional_prices;

INSERT INTO conditional_orders VALUES (1, 1, 2, true), (2, 1, 1, false), (3, 2, 4, true);

INSERT INTO conditional_prices VALUES (1, 10, true), (2, 25, false);

INSERT INTO conditional_member_prices VALUES (1, 8), (2, 20);

INSERT INTO conditional_old_prices VALUES (1, 15), (2, 25);
