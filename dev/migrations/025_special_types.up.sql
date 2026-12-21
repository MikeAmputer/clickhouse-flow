-- special types: wide integers, Decimals, times, geometries, Variant, Dynamic, JSON, vectors, aggregates
CREATE TABLE IF NOT EXISTS special_types
(
    id UInt64,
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
    embedding QBit(Float32, 8)
)
ENGINE = MergeTree()
ORDER BY id
SETTINGS allow_suspicious_low_cardinality_types = 1;

CREATE TABLE IF NOT EXISTS special_types_totals
(
    shard UInt64,
    balance SimpleAggregateFunction(sum, Int128),
    total SimpleAggregateFunction(max, Decimal(76, 38)),
    codes SimpleAggregateFunction(groupUniqArrayArray, Array(String)),
    prices SimpleAggregateFunction(sumMap, Map(String, Decimal(38, 18))),
    addresses AggregateFunction(uniq, IPv6)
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
    uniqState(address) AS addresses
FROM special_types
GROUP BY shard;

CREATE TABLE IF NOT EXISTS special_types_places
(
    id UInt64,
    longitude Float64,
    latitude Float64,
    stops UInt64,
    size Float64,
    area Polygon
)
ENGINE = MergeTree()
ORDER BY id;

CREATE MATERIALIZED VIEW IF NOT EXISTS special_types_places_mv
TO special_types_places
AS
SELECT
    id,
    position.1 AS longitude,
    position.2 AS latitude,
    length(route) AS stops,
    polygonAreaCartesian(area) AS size,
    area
FROM special_types;

CREATE TABLE IF NOT EXISTS special_types_unpacked
(
    id UInt64,
    mixed_type String,
    mixed_number Nullable(UInt64),
    anything_type String,
    user_id UInt64,
    city Nullable(String),
    expires_at DateTime64(9, 'Asia/Tokyo'),
    comment String
)
ENGINE = MergeTree()
ORDER BY id;

CREATE MATERIALIZED VIEW IF NOT EXISTS special_types_unpacked_mv
TO special_types_unpacked
AS
SELECT
    id,
    toString(variantType(mixed)) AS mixed_type,
    mixed.UInt64 AS mixed_number,
    dynamicType(anything) AS anything_type,
    payload.user.id AS user_id,
    payload.city.:String AS city,
    happened_at + keep_for AS expires_at,
    comment
FROM special_types;

-- inserted after the views are created, so their targets have rows too
INSERT INTO special_types
SELECT
    1, toInt128('-170141183460469231731687303715884105728'),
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
    '2001:db8::1', 'ab', 'NULL', [1, 2, 3, 4, 5, 6, 7, 8]
UNION ALL
SELECT
    2, toInt128('170141183460469231731687303715884105727'), toUInt256(0),
    toDecimal128('-0.000000000000000001', 18), toDecimal32('0', 9), toDecimal256('-1', 38),
    -inf, -0.5, [],
    1, toDate32('2299-12-31'), toDateTime64('2262-04-11 00:00:00.999999999', 9, 'Asia/Tokyo'),
    toTime('999:59:59'), toTime64('-00:00:00.001', 3), toIntervalDay(-1),
    (-180, -90), [], [],
    'forty two', 'text', '{"user":{"id":8},"tags":["a","b"],"nested":{"list":[{"n":1}]}}',
    '::ffff:1.2.3.4', 'é', '', [0, 0, 0, 0, 0, 0, 0, 0]
UNION ALL
SELECT
    3, 0, 1, 0, 0, 0,
    nan, 0, [0.5],
    2, toDate32('2026-12-21'), toDateTime64('2026-12-21 10:00:00', 9, 'Asia/Tokyo'),
    toTime('00:00:00'), toTime64('23:59:59.999', 3), toIntervalDay(0),
    (0, 0), [(0, 0)], [[(1, 1), (3, 1), (2, 3)]],
    [1, 2, 3]::Array(UInt64), NULL, '{}',
    '::', 'abcd', 'it''s "quoted", \\N and\ta tab', [-0.5, 0.25, 0, 1, 1, 1, 1, 1];
