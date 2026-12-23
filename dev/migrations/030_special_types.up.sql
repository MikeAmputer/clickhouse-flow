-- all rare and special types in one table, with computed columns and a target for each kind of MergeTree
-- replaces the earlier rare_types and special_types tables, which existing databases still have
DROP TABLE IF EXISTS rare_types_by_status_mv;
DROP TABLE IF EXISTS rare_types_payments_mv;
DROP TABLE IF EXISTS rare_types_active_mv;
DROP TABLE IF EXISTS rare_types_parcels_mv;
DROP TABLE IF EXISTS rare_types_items_mv;
DROP TABLE IF EXISTS special_types_totals_mv;
DROP TABLE IF EXISTS special_types_places_mv;
DROP TABLE IF EXISTS special_types_unpacked_mv;
DROP TABLE IF EXISTS rare_types;
DROP TABLE IF EXISTS rare_types_by_status;
DROP TABLE IF EXISTS rare_types_payments;
DROP TABLE IF EXISTS rare_types_active;
DROP TABLE IF EXISTS rare_types_parcels;
DROP TABLE IF EXISTS rare_types_items;
DROP TABLE IF EXISTS special_types;
DROP TABLE IF EXISTS special_types_totals;
DROP TABLE IF EXISTS special_types_places;
DROP TABLE IF EXISTS special_types_unpacked;

CREATE TABLE IF NOT EXISTS special_types
(
    id UInt64,

    -- Enums, Nullable inside Array, Nested, Nested inside Nested, Array of Nested, Tuples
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
    )),

    -- wide integers, Decimals, times, geometries, Variant, Dynamic, JSON, vectors
    balance Int128,
    hash UInt256,
    price Decimal(38, 18),
    rate Decimal(9, 9),
    total Decimal(76, 38),
    ratio Float64,
    weight BFloat16,
    amounts Array(Decimal(50, 10)),
    -- created only with allow_suspicious_low_cardinality_types
    shard LowCardinality(UInt64),
    born Date32,
    happened_at DateTime64(9, 'Asia/Tokyo'),
    opens_at Time,
    lap Time64(3),
    keep_for IntervalDay,
    position Point,
    route LineString,
    area Polygon,
    mixed Variant(Array(UInt64), String, UInt64),
    anything Dynamic,
    payload JSON(user.id UInt64),
    address IPv6,
    code FixedString(4),
    comment String DEFAULT 'no comment',
    embedding QBit(Float32, 8),

    -- computed columns
    summary String DEFAULT concat(toString(short), ' / ', toString(long)),
    search_source String EPHEMERAL 'none',
    search_key String DEFAULT upper(search_source),
    parcel_count UInt64 MATERIALIZED length(parcels),
    quantity_total UInt64 MATERIALIZED arraySum(parcel -> arraySum(item -> item.quantity, parcel.items), parcels),
    born_year UInt16 MATERIALIZED toYear(born),
    price_rounded Decimal(38, 2) MATERIALIZED toDecimal128(price, 2),
    user_id UInt64 MATERIALIZED payload.user.id,
    payment_statuses Array(String) ALIAS arrayMap(payment -> toString(payment.status), in_nested),
    expires_at DateTime64(9, 'Asia/Tokyo') ALIAS happened_at + keep_for,
    longitude Float64 ALIAS position.1,
    latitude Float64 ALIAS position.2
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS flatten_nested = 0, allow_suspicious_low_cardinality_types = 1;

CREATE TABLE IF NOT EXISTS special_types_by_status
(
    short Enum8('new' = 1, 'paid' = 2),
    long Enum8('new' = 1, 'paid' = 2, 'packed' = 3, 'shipped' = 4, 'delivered' = 5, 'returned' = 6),
    rows_count UInt64,
    quantity_total UInt64
)
ENGINE = SummingMergeTree()
ORDER BY (short, long);

CREATE MATERIALIZED VIEW IF NOT EXISTS special_types_by_status_mv
TO special_types_by_status
AS
SELECT
    short,
    long,
    count() AS rows_count,
    sum(quantity_total) AS quantity_total
FROM special_types
GROUP BY
    short,
    long;

CREATE TABLE IF NOT EXISTS special_types_totals
(
    shard UInt64,
    balance SimpleAggregateFunction(sum, Int128),
    total SimpleAggregateFunction(max, Decimal(76, 38)),
    codes SimpleAggregateFunction(groupUniqArrayArray, Array(String)),
    prices SimpleAggregateFunction(sumMap, Map(String, Decimal(38, 18))),
    addresses AggregateFunction(uniq, IPv6),
    latest_summary AggregateFunction(argMax, String, UInt64),
    quantity_quantiles AggregateFunction(quantiles(0.5, 0.9), UInt64)
)
ENGINE = AggregatingMergeTree()
ORDER BY shard;

CREATE MATERIALIZED VIEW IF NOT EXISTS special_types_totals_mv
TO special_types_totals
AS
SELECT
    shard,
    sum(balance) AS balance,
    max(total) AS total,
    groupUniqArray(toString(code)) AS codes,
    sumMap(map(toString(code), price)) AS prices,
    uniqState(address) AS addresses,
    argMaxState(summary, id) AS latest_summary,
    quantilesState(0.5, 0.9)(quantity_total) AS quantity_quantiles
FROM special_types
GROUP BY shard;

CREATE TABLE IF NOT EXISTS special_types_payments
(
    id UInt64,
    status Enum8('waiting for payment' = 1, 'payment received' = 2, 'it\'s cancelled' = -1),
    note String
)
ENGINE = ReplacingMergeTree()
ORDER BY (id, status, note);

CREATE MATERIALIZED VIEW IF NOT EXISTS special_types_payments_mv
TO special_types_payments
AS
SELECT
    id,
    payment.status AS status,
    payment.note AS note
FROM special_types
ARRAY JOIN in_nested AS payment;

CREATE TABLE IF NOT EXISTS special_types_active
(
    id UInt64,
    places Array(String),
    payments Nested(
        status Enum8('waiting for payment' = 1, 'payment received' = 2, 'it\'s cancelled' = -1),
        note String
    ),
    payment_statuses Array(String),
    location Tuple(lat Float64, lon Float64),
    routes Array(Nested(
        city String,
        hours UInt16
    )),
    sign Int8
)
ENGINE = CollapsingMergeTree(sign)
ORDER BY id
SETTINGS flatten_nested = 0;

CREATE MATERIALIZED VIEW IF NOT EXISTS special_types_active_mv
TO special_types_active
AS
SELECT
    id,
    arrayMap(place -> ifNull(toString(place), 'unknown'), wrapped) AS places,
    arrayFilter(payment -> payment.status != 'it\'s cancelled', in_nested) AS payments,
    payment_statuses,
    location,
    arrayFilter(route -> notEmpty(route), routes) AS routes,
    1 AS sign
FROM special_types
WHERE long != 'returned';

-- one row per parcel, its items stay a Nested column
CREATE TABLE IF NOT EXISTS special_types_parcels
(
    id UInt64,
    code String,
    items Nested(
        sku String,
        quantity UInt32,
        size Tuple(width UInt16, height UInt16)
    ),
    label Tuple(String, Nullable(Enum8('low' = 1, 'high' = 2))),
    items_count UInt64 MATERIALIZED length(items)
)
ENGINE = MergeTree()
ORDER BY (id, code)
SETTINGS flatten_nested = 0;

CREATE MATERIALIZED VIEW IF NOT EXISTS special_types_parcels_mv
TO special_types_parcels
AS
SELECT
    id,
    parcel.code AS code,
    parcel.items AS items,
    labelled AS label
FROM special_types
ARRAY JOIN parcels AS parcel;

-- one row per item of a parcel: two levels of Nested unfolded, a Tuple kept and taken apart
CREATE TABLE IF NOT EXISTS special_types_items
(
    id UInt64,
    code String,
    sku String,
    quantity UInt32,
    size Tuple(width UInt16, height UInt16),
    area UInt32,
    position Tuple(Float64, Float64),
    sign Int8,
    version UInt64
)
ENGINE = VersionedCollapsingMergeTree(sign, version)
ORDER BY (id, code, sku);

CREATE MATERIALIZED VIEW IF NOT EXISTS special_types_items_mv
TO special_types_items
AS
SELECT
    id,
    parcel.code AS code,
    item.sku AS sku,
    item.quantity AS quantity,
    item.size AS size,
    toUInt32(item.size.width) * item.size.height AS area,
    (location.lat, location.lon) AS position,
    1 AS sign,
    1 AS version
FROM special_types
ARRAY JOIN parcels AS parcel
ARRAY JOIN parcel.items AS item;

CREATE TABLE IF NOT EXISTS special_types_places
(
    id UInt64,
    longitude Float64,
    latitude Float64,
    stops UInt64,
    size Float64,
    area Polygon,
    hemisphere String ALIAS if(latitude >= 0, 'north', 'south')
)
ENGINE = MergeTree()
ORDER BY id;

CREATE MATERIALIZED VIEW IF NOT EXISTS special_types_places_mv
TO special_types_places
AS
SELECT
    id,
    longitude,
    latitude,
    length(route) AS stops,
    polygonAreaCartesian(area) AS size,
    area
FROM special_types;

CREATE TABLE IF NOT EXISTS special_types_unpacked
(
    id UInt64,
    mixed_type Nullable(String),
    mixed_number Nullable(UInt64),
    anything_type Nullable(String),
    user_id Nullable(UInt64),
    city Nullable(String),
    expires_at Nullable(DateTime64(9, 'Asia/Tokyo')),
    comment Nullable(String)
)
ENGINE = CoalescingMergeTree()
ORDER BY id;

CREATE MATERIALIZED VIEW IF NOT EXISTS special_types_unpacked_mv
TO special_types_unpacked
AS
SELECT
    id,
    toString(variantType(mixed)) AS mixed_type,
    mixed.UInt64 AS mixed_number,
    dynamicType(anything) AS anything_type,
    user_id,
    payload.city.:String AS city,
    expires_at,
    comment
FROM special_types;

-- inserted after the views are created, so their targets have rows too
INSERT INTO special_types (
    id, short, long, wrapped, in_nested, location, labelled, parcels, routes,
    balance, hash, price, rate, total, ratio, weight, amounts, shard, born, happened_at, opens_at, lap, keep_for,
    position, route, area, mixed, anything, payload, address, code, comment, embedding, search_source
) VALUES
    -- every column is filled, lowest integers and dates before 1970
    (1, 'paid', 'shipped', ['warehouse', 'in transit, abroad'],
        [('payment received', 'card'), ('it\'s cancelled', 'charged twice')],
        (52.52, 13.405), ('fragile', 'high'),
        [('P1', [('cup', 2, (8, 10)), ('plate', 6, (25, 3))]), ('P2', [('lamp', 1, (30, 55))])],
        [[('Berlin', 5), ('Prague', 4)], [('Vienna', 3)]],
        toInt128('-170141183460469231731687303715884105728'),
        toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935'),
        toDecimal128('12345678901234567890.123456789012345678', 18), toDecimal32('-0.999999999', 9),
        toDecimal256('12345678901234567890123456789012345678.12345678901234567890123456789012345678', 38),
        0.30000000000000004, 1.5,
        [toDecimal256('1234567890123456789012345678901234567890.0123456789', 10), toDecimal256('-1', 10)],
        1, toDate32('1900-01-01'), toDateTime64('1969-12-31 23:59:59.123456789', 9, 'Asia/Tokyo'),
        toTime('-12:34:56'), toTime64('100:00:00.123', 3), toIntervalDay(30),
        (13.405, 52.52), [(13.405, 52.52), (14.42, 50.09), (16.37, 48.21)],
        [[(0, 0), (10, 0), (10, 10), (0, 10)], [(4, 4), (6, 4), (6, 6), (4, 6)]],
        42::UInt64, 9007199254740993::Int64, '{"user":{"id":7},"city":"Berlin","big":12345678901234567890}',
        '2001:db8::1', 'ab', 'NULL', [1, 2, 3, 4, 5, 6, 7, 8], 'first order'),
    -- every list is empty, highest integers and dates far ahead
    (2, 'new', 'new', [], [], (0, 0), ('', NULL), [], [],
        toInt128('170141183460469231731687303715884105727'), 0,
        toDecimal128('-0.000000000000000001', 18), toDecimal32('0', 9), toDecimal256('-1', 38),
        -inf, -0.5, [],
        1, toDate32('2299-12-31'), toDateTime64('2262-04-11 00:00:00.999999999', 9, 'Asia/Tokyo'),
        toTime('999:59:59'), toTime64('-00:00:00.001', 3), toIntervalDay(-1),
        (-180, -90), [], [],
        'forty two', 'text', '{"user":{"id":8},"tags":["a","b"],"nested":{"list":[{"n":1}]}}',
        '::ffff:1.2.3.4', 'é', '', [0, 0, 0, 0, 0, 0, 0, 0], ''),
    -- lists with empty or NULL items
    (3, 'new', 'packed', [NULL, 'customs (hold)', NULL],
        [('waiting for payment', '')],
        (-33.8688, 151.2093), ('', 'low'),
        [('EMPTY', []), ('P1', [('', 0, (0, 0))])],
        [[], [('Oslo', 9)], []],
        0, 1, 0, 0, 0,
        nan, 0, [0.5],
        2, toDate32('2026-12-21'), toDateTime64('2026-12-21 10:00:00', 9, 'Asia/Tokyo'),
        toTime('00:00:00'), toTime64('23:59:59.999', 3), toIntervalDay(0),
        (0, 0), [(0, 0)], [[(1, 1), (3, 1), (2, 3)]],
        [1, 2, 3]::Array(UInt64), NULL, '{}',
        '::', 'abcd', 'it''s "quoted", \\N and\ta tab', [-0.5, 0.25, 0, 1, 1, 1, 1, 1], 'Größe'),
    -- text with characters that need escaping
    (4, 'paid', 'delivered', ['customs (hold)'],
        [('payment received', 'it\'s "paid", (in full) [100%]'), ('waiting for payment', 'C:\\temp\\new')],
        (59.9139, 10.7522), ('a, (b) ''c''', NULL),
        [('Größe 📦', [('tab\there', 1, (1, 2)), ('line\nbreak', 1, (3, 4)), ('NULL', 1, (5, 6))])],
        [[('São Paulo', 11), ('{key: value}', 12)]],
        -1, 2, 1.5, 0.5, 2.25,
        inf, 2, [1, 2, 3],
        2, toDate32('1970-01-01'), toDateTime64('1970-01-01 09:00:00', 9, 'Asia/Tokyo'),
        toTime('09:30:00'), toTime64('00:01:02.500', 3), toIntervalDay(7),
        (10.7522, 59.9139), [(10.7522, 59.9139), (18.0686, 59.3293)], [[(0, 0), (2, 0), (2, 2), (0, 2)]],
        'São "Paulo"', [1, 2]::Array(UInt8), '{"user":{"id":9},"city":"Oslo"}',
        '10.0.0.1', 'a\tb', 'line\nbreak', [1, 0, 1, 0, 1, 0, 1, 0], 'C:\\temp'),
    -- returned: not in special_types_active
    (5, 'paid', 'returned', ['warehouse'],
        [('it\'s cancelled', 'refunded')],
        (48.8566, 2.3522), ('returned', 'low'),
        [('P1', [('chair', 4, (45, 90))])],
        [[('Paris', 2)]],
        -500, 500, -45.5, -0.1, -45.5,
        -1.25, -2, [-45.5],
        3, toDate32('2000-02-29'), toDateTime64('2000-02-29 12:00:00.000000001', 9, 'Asia/Tokyo'),
        toTime('18:00:00'), toTime64('12:00:00', 3), toIntervalDay(14),
        (2.3522, 48.8566), [(2.3522, 48.8566)], [],
        [], 2.5, '{"user":{"id":10}}',
        'fe80::1', 'back', 'refunded', [2, 2, 2, 2, 2, 2, 2, 2], 'returned'),
    -- values that do not fit into their columns
    (6, 'paid', 'shipped', arrayWithConstant(30, 'in transit, abroad'),
        arrayMap(n -> ('payment received', concat('installment ', toString(n))), range(1, 25)),
        (35.6762, 139.6503), (repeat('a very long label ', 20), 'high'),
        [('BULK', arrayMap(n -> (concat('part-', toString(n)), n, (n * 10, n * 20)), range(1, 40)))],
        [arrayMap(n -> (concat('stop ', toString(n)), n), range(1, 20))],
        1000000000000000000000000000000, 1000000000000000000000000000000, 1000000.000001, 0.123456789, 1000000.000001,
        3.141592653589793, 3.14, arrayMap(n -> n * 1000000, range(1, 30)),
        3, toDate32('2026-12-23'), toDateTime64('2026-12-23 23:59:59.999999999', 9, 'Asia/Tokyo'),
        toTime('23:59:59'), toTime64('999:59:59.999', 3), toIntervalDay(365),
        (139.6503, 35.6762), arrayMap(n -> (n, n * n), range(1, 40)),
        [arrayMap(n -> (cos(n / 5), sin(n / 5)), range(0, 32))],
        arrayMap(n -> n, range(1, 40))::Array(UInt64), repeat('dynamic ', 40),
        concat('{"user":{"id":11},"city":"', repeat('Tokyo ', 30), '"}'),
        '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff', 'full', repeat('a very long comment ', 20),
        [100, -100, 0.001, -0.001, 1, 2, 3, 4], repeat('search ', 20));

-- more rows than are copied by default
INSERT INTO special_types (
    id, short, long, wrapped, in_nested, location, labelled, parcels, routes,
    balance, hash, price, total, ratio, amounts, shard, born, happened_at, keep_for,
    position, route, mixed, anything, payload, address, code, embedding
)
SELECT
    1000 + number,
    if(number % 2 = 0, 'new', 'paid'),
    ['new', 'paid', 'packed', 'shipped', 'delivered', 'returned'][number % 6 + 1],
    if(number % 3 = 0, [NULL], ['warehouse']),
    [('payment received', concat('order ', toString(number)))],
    (number / 10, number / 5),
    (concat('label ', toString(number)), if(number % 4 = 0, NULL, 'low')),
    [(concat('P', toString(number)), [('item', number % 5 + 1, (number, number + 1))])],
    [[('Berlin', number % 24)]],
    number,
    number,
    number / 4,
    number / 8,
    number / 3,
    [number],
    number % 4,
    toDate32('2026-01-01') + number,
    toDateTime64('2026-01-01 00:00:00', 9, 'Asia/Tokyo') + toIntervalHour(number),
    toIntervalDay(number % 30),
    (number / 5, number / 10),
    [(0, 0), (number, number)],
    number,
    concat('value ', toString(number)),
    concat('{"user":{"id":', toString(number), '}}'),
    toIPv6(concat('2001:db8::', hex(number))),
    toString(number),
    arrayWithConstant(8, number)
FROM numbers(150);
