CREATE TABLE IF NOT EXISTS package_prices
(
    product_id UInt64,
    prices Array(Decimal(18, 2))
)
ENGINE = MergeTree()
ORDER BY product_id;

-- package is the number of a package size: 1 is the first of the prices
CREATE TABLE IF NOT EXISTS package_orders
(
    order_id UInt64,
    product_id UInt64,
    package UInt8,
    quantity UInt32,
    budget Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY order_id;

-- package and budget only choose between the prices
CREATE VIEW IF NOT EXISTS package_order_prices AS
SELECT
    o.order_id AS order_id,
    p.prices[o.package] AS price,
    arrayFilter(item -> item <= o.budget, p.prices) AS affordable_prices
FROM package_orders AS o
INNER JOIN package_prices AS p ON p.product_id = o.product_id;

-- quantity is the weight that decides which packages are at the top
CREATE VIEW IF NOT EXISTS package_favorites AS
SELECT
    product_id,
    topKWeighted(2)(package, quantity) AS favorite_packages
FROM package_orders
GROUP BY product_id;

INSERT INTO package_prices VALUES (1, [5, 9, 16]), (2, [12, 20]);

INSERT INTO package_orders VALUES (1, 1, 2, 3, 10), (2, 1, 3, 1, 20), (3, 2, 1, 5, 15), (4, 2, 2, 1, 15);
