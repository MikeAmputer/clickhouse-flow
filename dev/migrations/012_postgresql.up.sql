CREATE TABLE IF NOT EXISTS postgres_customers
(
    customer_id Int32,
    customer_name String,
    country_code String
)
ENGINE = PostgreSQL('postgres:5432', 'flow_test', 'customers', 'developer', 'developer');

CREATE TABLE IF NOT EXISTS postgres_customer_stats
(
    country_code String,
    customers_count Int64
)
ENGINE = PostgreSQL('postgres:5432', 'flow_test', 'customer_stats', 'developer', 'developer');

CREATE TABLE IF NOT EXISTS postgres_customers_copy
(
    customer_id Int32,
    customer_name String,
    country_code String
)
ENGINE = MergeTree()
ORDER BY customer_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS postgres_import_mv
REFRESH EVERY 1 HOUR
TO postgres_customers_copy
AS
SELECT
    customer_id,
    customer_name,
    country_code
FROM postgres_customers;

CREATE MATERIALIZED VIEW IF NOT EXISTS postgres_export_mv
TO postgres_customer_stats
AS
SELECT
    country_code,
    toInt64(count()) AS customers_count
FROM postgres_customers_copy
GROUP BY country_code;

CREATE DICTIONARY IF NOT EXISTS postgres_customers_dictionary
(
    customer_id UInt64,
    customer_name String
)
PRIMARY KEY customer_id
SOURCE(POSTGRESQL(HOST 'postgres' PORT 5432 DB 'flow_test' TABLE 'customers' USER 'developer' PASSWORD 'developer'))
LAYOUT(HASHED())
LIFETIME(MIN 60 MAX 120);
