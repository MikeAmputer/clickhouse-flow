CREATE TABLE IF NOT EXISTS function_customers
(
    customer_id UInt64,
    name String
)
ENGINE = MergeTree()
ORDER BY customer_id;

CREATE DICTIONARY IF NOT EXISTS function_customer_names
(
    customer_id UInt64,
    name String
)
PRIMARY KEY customer_id
SOURCE(CLICKHOUSE(DB 'flow_test' TABLE 'function_customers' USER 'developer' PASSWORD 'developer'))
LAYOUT(HASHED())
LIFETIME(MIN 60 MAX 120);

-- functions belong to the whole server and not to a database
CREATE FUNCTION IF NOT EXISTS flowTestCustomerName AS (id) -> dictGet('flow_test.function_customer_names', 'name', id);

CREATE TABLE IF NOT EXISTS function_orders
(
    order_id UInt64,
    customer_id UInt64,
    amount Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY order_id;

-- ClickHouse saves a view with the text of the function instead of its name
-- the link to the dictionary is visible, and the sandbox points it to the copy
CREATE VIEW IF NOT EXISTS function_order_names AS
SELECT
    order_id,
    flowTestCustomerName(customer_id) AS customer
FROM function_orders;

-- the QUERY of a dictionary keeps the name, and the function always reads the real dictionary
-- the sandbox does not allow it: the copy loads from an empty table, unless allowUnsafeSqlFunctions is on
CREATE DICTIONARY IF NOT EXISTS function_order_cards
(
    order_id UInt64,
    customer String,
    amount Decimal(18, 2)
)
PRIMARY KEY order_id
SOURCE(CLICKHOUSE(
    QUERY 'SELECT order_id, flowTestCustomerName(customer_id) AS customer, amount FROM flow_test.function_orders'
    USER 'developer' PASSWORD 'developer'
))
LAYOUT(HASHED())
LIFETIME(MIN 60 MAX 120);

CREATE VIEW IF NOT EXISTS function_large_orders AS
SELECT
    order_id,
    customer,
    amount
FROM function_order_cards
WHERE amount > 100;

INSERT INTO function_customers VALUES (1, 'Anna'), (2, 'Ben');

INSERT INTO function_orders VALUES (1, 1, 40), (2, 2, 150), (3, 1, 220);
