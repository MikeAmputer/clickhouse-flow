-- a Nested kept as one column, with another Nested inside: both levels are expandable
CREATE TABLE IF NOT EXISTS nested_whole
(
    id UInt64,
    orders Nested(
        order_id UInt64,
        status Enum8('new' = 1, 'paid, shipped' = 2),
        items Nested(sku String, price Decimal(10, 2))
    ),
    note String
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS flatten_nested = 0;

-- a flattened Nested: a column per field, the inner Nested stays whole
CREATE TABLE IF NOT EXISTS nested_flattened
(
    id UInt64,
    orders Nested(
        order_id UInt64,
        items Nested(sku String, price Decimal(10, 2))
    ),
    note String
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS flatten_nested = 1;

-- changed fields of a Nested: see the dev version
CREATE TABLE IF NOT EXISTS flow_compare_prod.nested_fields
(
    id UInt64,
    tags Nested(
        key String,
        removed UInt8,
        retyped UInt32,
        items Nested(sku String, price UInt32)
    ),
    unchanged Nested(key String, value String),
    reordered Nested(key String, value String),
    removed_column Nested(key String, value String) -- does not exist in dev
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS flatten_nested = 0;

-- changed fields of a Nested: each field is named after its case
CREATE TABLE IF NOT EXISTS flow_compare_dev.nested_fields
(
    id UInt64,
    tags Nested(
        key String,
        added DateTime, -- does not exist in prod
        retyped UInt64, -- was UInt32
        items Nested(sku String, price UInt64) -- price was UInt32
    ),
    unchanged Nested(key String, value String),
    reordered Nested(value String, key String) -- same fields in a different order
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS flatten_nested = 0;
