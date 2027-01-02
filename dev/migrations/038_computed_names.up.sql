-- a function can compute the name of a dictionary or a Join table, so nobody can know it before the query runs
-- the canvas has no link to the dictionary then, and the sandbox does not create the view
CREATE TABLE IF NOT EXISTS computed_delivery_prices
(
    zone_id UInt64,
    is_weekend Bool,
    price Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY (is_weekend, zone_id);

CREATE DICTIONARY IF NOT EXISTS computed_weekday_prices
(
    zone_id UInt64,
    price Decimal(18, 2)
)
PRIMARY KEY zone_id
SOURCE(CLICKHOUSE(DB 'flow_test' TABLE 'computed_delivery_prices' WHERE 'NOT is_weekend' USER 'developer' PASSWORD 'developer'))
LAYOUT(HASHED())
LIFETIME(MIN 60 MAX 120);

CREATE DICTIONARY IF NOT EXISTS computed_weekend_prices
(
    zone_id UInt64,
    price Decimal(18, 2)
)
PRIMARY KEY zone_id
SOURCE(CLICKHOUSE(DB 'flow_test' TABLE 'computed_delivery_prices' WHERE 'is_weekend' USER 'developer' PASSWORD 'developer'))
LAYOUT(HASHED())
LIFETIME(MIN 60 MAX 120);

CREATE TABLE IF NOT EXISTS computed_deliveries
(
    delivery_id UInt64,
    zone_id UInt64
)
ENGINE = MergeTree()
ORDER BY delivery_id;

CREATE TABLE IF NOT EXISTS computed_delivery_costs
(
    delivery_id UInt64,
    price Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY delivery_id;

-- the day of the insert decides which dictionary has the price
CREATE MATERIALIZED VIEW IF NOT EXISTS computed_delivery_costs_mv
TO computed_delivery_costs
AS
SELECT
    delivery_id,
    dictGet(
        if(toDayOfWeek(today()) > 5, 'flow_test.computed_weekend_prices', 'flow_test.computed_weekday_prices'),
        'price',
        zone_id
    ) AS price
FROM computed_deliveries;

-- the same lineage without a computed name: this view works in the sandbox
CREATE VIEW IF NOT EXISTS computed_deliveries_per_zone AS
SELECT
    zone_id,
    count() AS deliveries
FROM computed_deliveries
GROUP BY zone_id;

CREATE TABLE IF NOT EXISTS computed_rates
(
    currency String,
    rate Float64
)
ENGINE = Join(ANY, LEFT, currency);

CREATE TABLE IF NOT EXISTS computed_payments
(
    payment_id UInt64,
    currency String,
    amount Float64
)
ENGINE = MergeTree()
ORDER BY payment_id;

-- ch-flow does not compute names, even simple ones: the link to computed_rates is missing
CREATE VIEW IF NOT EXISTS computed_payments_in_euro AS
SELECT
    payment_id,
    amount * joinGet(concat('flow_test', '.computed_rates'), 'rate', currency) AS amount_in_euro
FROM computed_payments;

INSERT INTO computed_delivery_prices VALUES (1, false, 5), (2, false, 8), (1, true, 7), (2, true, 12);

INSERT INTO computed_deliveries VALUES (1, 1), (2, 2), (3, 1);

INSERT INTO computed_rates VALUES ('EUR', 1), ('USD', 0.9);

INSERT INTO computed_payments VALUES (1, 'EUR', 100), (2, 'USD', 50);
