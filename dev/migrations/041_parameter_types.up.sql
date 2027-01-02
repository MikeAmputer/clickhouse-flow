-- parameters of several types, for the inputs of the sandbox. One of them is used twice
CREATE VIEW IF NOT EXISTS parameter_orders_found AS
SELECT
    order_id,
    customer AS buyer,
    status,
    amount
FROM parameter_orders
WHERE (status IN {statuses:Array(String)})
    AND (customer LIKE {customer_like:String})
    AND (amount < {max_amount:Nullable(Decimal(18, 2))} OR {max_amount:Nullable(Decimal(18, 2))} IS NULL)
ORDER BY if({sort:Enum8('cheap first' = 1, 'expensive first' = 2)} = 'cheap first', amount, -amount);

-- parameters with long types
CREATE VIEW IF NOT EXISTS parameter_orders_matched AS
SELECT
    order_id,
    customer AS buyer,
    status,
    amount
FROM parameter_orders
WHERE (status = {status:Enum8('new' = 1, 'paid' = 2, 'packed' = 3, 'shipped' = 4, 'delivered' = 5, 'returned' = 6, 'refunded' = 7, 'cancelled' = 8)})
    AND (amount BETWEEN tupleElement({range:Tuple(min_amount Decimal(18, 2), max_amount Decimal(18, 2), currency LowCardinality(String), note Nullable(String))}, 1)
        AND tupleElement({range:Tuple(min_amount Decimal(18, 2), max_amount Decimal(18, 2), currency LowCardinality(String), note Nullable(String))}, 2))
    AND (mapContains({limits:Map(LowCardinality(String), Array(Tuple(since DateTime64(3, 'Europe/Berlin'), amount Decimal(18, 2))))}, customer) = 0)
    AND (order_id >= {min_id:UInt64});
