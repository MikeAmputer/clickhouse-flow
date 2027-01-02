-- column lineage of uncertain_bookings_2026.price has both groups of Uncertain:
--   Not followed    the price comes from a dictionary, but its name is computed
--   May be used in  uncertain_bookings_all reads every table with a matching name, and has no link to any of them
CREATE TABLE IF NOT EXISTS uncertain_requests
(
    booking_id UInt64,
    room_id UInt64,
    nights UInt8
)
ENGINE = MergeTree()
ORDER BY booking_id;

CREATE TABLE IF NOT EXISTS uncertain_rooms
(
    room_id UInt64,
    price_per_night Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY room_id;

CREATE DICTIONARY IF NOT EXISTS uncertain_room_prices
(
    room_id UInt64,
    price_per_night Decimal(18, 2)
)
PRIMARY KEY room_id
SOURCE(CLICKHOUSE(DB 'flow_test' TABLE 'uncertain_rooms' USER 'developer' PASSWORD 'developer'))
LAYOUT(HASHED())
LIFETIME(MIN 60 MAX 120);

CREATE TABLE IF NOT EXISTS uncertain_bookings_2025
(
    booking_id UInt64,
    room_id UInt64,
    price Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY booking_id;

CREATE TABLE IF NOT EXISTS uncertain_bookings_2026
(
    booking_id UInt64,
    room_id UInt64,
    price Decimal(18, 2)
)
ENGINE = MergeTree()
ORDER BY booking_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS uncertain_bookings_2026_mv
TO uncertain_bookings_2026
AS
SELECT
    booking_id,
    room_id,
    nights * dictGet(concat('flow_test', '.uncertain_room_prices'), 'price_per_night', room_id) AS price
FROM uncertain_requests;

-- a certain use of the price, next to the uncertain one
CREATE VIEW IF NOT EXISTS uncertain_income_per_room AS
SELECT
    room_id,
    sum(price) AS income
FROM uncertain_bookings_2026
GROUP BY room_id;

CREATE VIEW IF NOT EXISTS uncertain_bookings_all AS
SELECT
    booking_id,
    price
FROM merge('flow_test', '^uncertain_bookings_20[0-9]+$');

INSERT INTO uncertain_rooms VALUES (1, 80), (2, 120);

INSERT INTO uncertain_bookings_2025 VALUES (1, 1, 160), (2, 2, 360);

INSERT INTO uncertain_requests VALUES (3, 1, 3), (4, 2, 1), (5, 2, 2);
