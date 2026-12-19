-- a long Enum is shortened and expandable, a short one is shown as it is
CREATE TABLE IF NOT EXISTS enums
(
    id UInt64,
    short Enum8('new' = 1, 'paid' = 2),
    long Enum8('new' = 1, 'paid' = 2, 'packed' = 3, 'shipped' = 4, 'delivered' = 5, 'returned' = 6),
    wrapped Array(Nullable(Enum16('warehouse' = 100, 'in transit, abroad' = 200, 'customs (hold)' = 300))),
    in_nested Nested(
        status Enum8('waiting for payment' = 1, 'payment received' = 2, 'it\'s cancelled' = -1),
        note String
    )
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS flatten_nested = 0;

-- changed values of an Enum: see the dev version
CREATE TABLE IF NOT EXISTS flow_compare_prod.enum_values
(
    id UInt64,
    short_changed Enum8('new' = 1, 'paid' = 2),
    long_changed Enum8('new' = 1, 'paid' = 2, 'packed' = 3, 'removed' = 4, 'renumbered' = 5, 'returned' = 6),
    resized Enum8('new' = 1, 'paid' = 2),
    unchanged Enum8('warehouse' = 1, 'in transit' = 2, 'delivered' = 3, 'returned' = 4),
    became_string Enum8('warehouse' = 1, 'in transit' = 2, 'delivered' = 3, 'returned' = 4)
)
ENGINE = MergeTree()
ORDER BY id;

-- changed values of an Enum: each value or column is named after its case
CREATE TABLE IF NOT EXISTS flow_compare_dev.enum_values
(
    id UInt64,
    short_changed Enum8('new' = 1, 'paid' = 2, 'added' = 3),
    long_changed Enum8('new' = 1, 'paid' = 2, 'packed' = 3, 'returned' = 6, 'added' = 7, 'renumbered' = 8),
    resized Enum16('new' = 1, 'paid' = 2), -- same values, was Enum8
    unchanged Enum8('warehouse' = 1, 'in transit' = 2, 'delivered' = 3, 'returned' = 4),
    became_string String -- was Enum8
)
ENGINE = MergeTree()
ORDER BY id;
