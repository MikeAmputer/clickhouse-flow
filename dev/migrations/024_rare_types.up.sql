-- rare and problematic types: Enums, Nullable inside Array, Nested, Nested inside Nested, Array of Nested, Tuples
CREATE TABLE IF NOT EXISTS rare_types
(
    id UInt64,
    short Enum8('new' = 1, 'paid' = 2),
    long Enum8('new' = 1, 'paid' = 2, 'packed' = 3, 'shipped' = 4, 'delivered' = 5, 'returned' = 6),
    wrapped Array(Nullable(Enum16('warehouse' = 100, 'in transit, abroad' = 200, 'customs (hold)' = 300))),
    in_nested Nested(
        status Enum8('waiting for payment' = 1, 'payment received' = 2, 'it\'s cancelled' = -1),
        note String
    ),
    location Tuple(lat Float64, lon Float64),
    labelled Tuple(String, Nullable(Enum8('low' = 1, 'high' = 2))),
    parcels Nested(
        code String,
        items Nested(
            sku String,
            quantity UInt32,
            size Tuple(width UInt16, height UInt16)
        )
    ),
    routes Array(Nested(
        city String,
        hours UInt16
    ))
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS flatten_nested = 0;

CREATE TABLE IF NOT EXISTS rare_types_by_status
(
    short Enum8('new' = 1, 'paid' = 2),
    long Enum8('new' = 1, 'paid' = 2, 'packed' = 3, 'shipped' = 4, 'delivered' = 5, 'returned' = 6),
    rows_count UInt64
)
ENGINE = SummingMergeTree()
ORDER BY (short, long);

CREATE MATERIALIZED VIEW IF NOT EXISTS rare_types_by_status_mv
TO rare_types_by_status
AS
SELECT
    short,
    long,
    count() AS rows_count
FROM rare_types
GROUP BY
    short,
    long;

CREATE TABLE IF NOT EXISTS rare_types_payments
(
    id UInt64,
    status Enum8('waiting for payment' = 1, 'payment received' = 2, 'it\'s cancelled' = -1),
    note String
)
ENGINE = MergeTree()
ORDER BY (id, status);

CREATE MATERIALIZED VIEW IF NOT EXISTS rare_types_payments_mv
TO rare_types_payments
AS
SELECT
    id,
    payment.status AS status,
    payment.note AS note
FROM rare_types
ARRAY JOIN in_nested AS payment;

CREATE TABLE IF NOT EXISTS rare_types_active
(
    id UInt64,
    places Array(String),
    payments Nested(
        status Enum8('waiting for payment' = 1, 'payment received' = 2, 'it\'s cancelled' = -1),
        note String
    ),
    location Tuple(lat Float64, lon Float64),
    routes Array(Nested(
        city String,
        hours UInt16
    ))
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS flatten_nested = 0;

CREATE MATERIALIZED VIEW IF NOT EXISTS rare_types_active_mv
TO rare_types_active
AS
SELECT
    id,
    arrayMap(place -> ifNull(toString(place), 'unknown'), wrapped) AS places,
    arrayFilter(payment -> payment.status != 'it\'s cancelled', in_nested) AS payments,
    location,
    arrayFilter(route -> notEmpty(route), routes) AS routes
FROM rare_types
WHERE long != 'returned';

-- one row per parcel, its items stay a Nested column
CREATE TABLE IF NOT EXISTS rare_types_parcels
(
    id UInt64,
    code String,
    items Nested(
        sku String,
        quantity UInt32,
        size Tuple(width UInt16, height UInt16)
    ),
    label Tuple(String, Nullable(Enum8('low' = 1, 'high' = 2)))
)
ENGINE = MergeTree()
ORDER BY (id, code)
SETTINGS flatten_nested = 0;

CREATE MATERIALIZED VIEW IF NOT EXISTS rare_types_parcels_mv
TO rare_types_parcels
AS
SELECT
    id,
    parcel.code AS code,
    parcel.items AS items,
    labelled AS label
FROM rare_types
ARRAY JOIN parcels AS parcel;

-- one row per item of a parcel: two levels of Nested unfolded, a Tuple kept and taken apart
CREATE TABLE IF NOT EXISTS rare_types_items
(
    id UInt64,
    code String,
    sku String,
    quantity UInt32,
    size Tuple(width UInt16, height UInt16),
    area UInt32,
    position Tuple(Float64, Float64)
)
ENGINE = MergeTree()
ORDER BY (id, code, sku);

CREATE MATERIALIZED VIEW IF NOT EXISTS rare_types_items_mv
TO rare_types_items
AS
SELECT
    id,
    parcel.code AS code,
    item.sku AS sku,
    item.quantity AS quantity,
    item.size AS size,
    toUInt32(item.size.width) * item.size.height AS area,
    (location.lat, location.lon) AS position
FROM rare_types
ARRAY JOIN parcels AS parcel
ARRAY JOIN parcel.items AS item;

-- inserted after the views are created, so their targets have rows too
INSERT INTO rare_types (id, short, long, wrapped, in_nested, location, labelled, parcels, routes) VALUES
    -- every column is filled
    (1, 'paid', 'shipped', ['warehouse', 'in transit, abroad'],
        [('payment received', 'card'), ('it\'s cancelled', 'charged twice')],
        (52.52, 13.405), ('fragile', 'high'),
        [('P1', [('cup', 2, (8, 10)), ('plate', 6, (25, 3))]), ('P2', [('lamp', 1, (30, 55))])],
        [[('Berlin', 5), ('Prague', 4)], [('Vienna', 3)]]),
    -- every list is empty
    (2, 'new', 'new', [], [], (0, 0), ('', NULL), [], []),
    -- lists with empty or NULL items
    (3, 'new', 'packed', [NULL, 'customs (hold)', NULL],
        [('waiting for payment', '')],
        (-33.8688, 151.2093), ('', 'low'),
        [('EMPTY', []), ('P1', [('', 0, (0, 0))])],
        [[], [('Oslo', 9)], []]),
    -- text with characters that need escaping
    (4, 'paid', 'delivered', ['customs (hold)'],
        [('payment received', 'it\'s "paid", (in full) [100%]'), ('waiting for payment', 'C:\\temp\\new')],
        (59.9139, 10.7522), ('a, (b) ''c''', NULL),
        [('Größe 📦', [('tab\there', 1, (1, 2)), ('line\nbreak', 1, (3, 4)), ('NULL', 1, (5, 6))])],
        [[('São Paulo', 11), ('{key: value}', 12)]]),
    -- returned: not in rare_types_active
    (5, 'paid', 'returned', ['warehouse'],
        [('it\'s cancelled', 'refunded')],
        (48.8566, 2.3522), ('returned', 'low'),
        [('P1', [('chair', 4, (45, 90))])],
        [[('Paris', 2)]]),
    -- values that do not fit into their columns
    (6, 'paid', 'shipped', arrayWithConstant(30, 'in transit, abroad'),
        arrayMap(n -> ('payment received', concat('installment ', toString(n))), range(1, 25)),
        (35.6762, 139.6503), (repeat('a very long label ', 20), 'high'),
        [('BULK', arrayMap(n -> (concat('part-', toString(n)), n, (n * 10, n * 20)), range(1, 40)))],
        [arrayMap(n -> (concat('stop ', toString(n)), n), range(1, 20))]);

-- more rows than are copied by default
INSERT INTO rare_types (id, short, long, wrapped, in_nested, location, labelled, parcels, routes)
SELECT
    1000 + number,
    if(number % 2 = 0, 'new', 'paid'),
    ['new', 'paid', 'packed', 'shipped', 'delivered', 'returned'][number % 6 + 1],
    if(number % 3 = 0, [NULL], ['warehouse']),
    [('payment received', concat('order ', toString(number)))],
    (number / 10, number / 5),
    (concat('label ', toString(number)), if(number % 4 = 0, NULL, 'low')),
    [(concat('P', toString(number)), [('item', number % 5 + 1, (number, number + 1))])],
    [[('Berlin', number % 24)]]
FROM numbers(150);
