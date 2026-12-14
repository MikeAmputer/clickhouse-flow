CREATE TABLE customers
(
    customer_id integer PRIMARY KEY,
    customer_name text NOT NULL,
    country_code text NOT NULL
);

CREATE TABLE customer_stats
(
    country_code text NOT NULL,
    customers_count bigint NOT NULL
);

INSERT INTO customers (customer_id, customer_name, country_code)
VALUES
    (1, 'Alice', 'DE'),
    (2, 'Bob', 'US'),
    (3, 'Carol', 'US');
