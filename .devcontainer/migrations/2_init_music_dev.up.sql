CREATE DATABASE IF NOT EXISTS music_dev;

-- the demo runs no Kafka broker, so nothing arrives here and the next migrations fill plays directly
-- environment only: the broker and the consumer group differ from prod
CREATE TABLE IF NOT EXISTS music_dev.plays_queue
(
    play_id UInt64,
    user_id UInt32,
    song_id UInt32,
    device LowCardinality(String),
    seconds_played UInt16,
    played_at DateTime
)
ENGINE = Kafka('kafka-dev:9092', 'plays', 'clickhouse-dev', 'JSONEachRow');

-- changed columns: a new device
CREATE TABLE IF NOT EXISTS music_dev.plays
(
    play_id UInt64,
    user_id UInt32,
    song_id UInt32,
    device Enum8('mobile' = 1, 'desktop' = 2, 'tablet' = 3, 'tv' = 4),
    seconds_played UInt16,
    played_at DateTime,
    PROJECTION recent_by_user (SELECT * ORDER BY user_id, played_at)
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(played_at)
ORDER BY (song_id, played_at);

CREATE MATERIALIZED VIEW IF NOT EXISTS music_dev.mv_plays
TO music_dev.plays
AS
SELECT
    play_id,
    user_id,
    song_id,
    device,
    seconds_played,
    played_at
FROM music_dev.plays_queue;

CREATE TABLE IF NOT EXISTS music_dev.song_plays_daily
(
    day Date,
    song_id UInt32,
    plays UInt64
)
ENGINE = SummingMergeTree
ORDER BY (day, song_id);

-- changed query: a play counts after 30 seconds
CREATE MATERIALIZED VIEW IF NOT EXISTS music_dev.mv_song_plays_daily
TO music_dev.song_plays_daily
AS
SELECT
    toDate(played_at) AS day,
    song_id,
    count() AS plays
FROM music_dev.plays
WHERE seconds_played >= 30
GROUP BY day, song_id;

-- added: exists only in dev
CREATE TABLE IF NOT EXISTS music_dev.device_plays_daily
(
    day Date,
    device LowCardinality(String),
    plays UInt64
)
ENGINE = SummingMergeTree
ORDER BY (day, device);

-- added together with its edges
CREATE MATERIALIZED VIEW IF NOT EXISTS music_dev.mv_device_plays_daily
TO music_dev.device_plays_daily
AS
SELECT
    toDate(played_at) AS day,
    device,
    count() AS plays
FROM music_dev.plays
GROUP BY day, device;

CREATE TABLE IF NOT EXISTS music_dev.songs
(
    song_id UInt32,
    title String,
    artist_name String,
    genre LowCardinality(String),
    released_at Date
)
ENGINE = MergeTree
ORDER BY song_id;

CREATE VIEW IF NOT EXISTS music_dev.top_songs AS
SELECT
    s.title AS title,
    s.artist_name AS artist_name,
    sum(d.plays) AS plays
FROM music_dev.song_plays_daily AS d
INNER JOIN music_dev.songs AS s ON s.song_id = d.song_id
WHERE d.day >= today() - 30
GROUP BY title, artist_name
ORDER BY plays DESC;

-- changed columns: promo_code is new
CREATE TABLE IF NOT EXISTS music_dev.payments
(
    payment_id UInt64,
    user_id UInt32,
    plan Enum8('student' = 1, 'single' = 2, 'family' = 3),
    status Enum8('paid' = 1, 'refunded' = 2, 'failed' = 3),
    amount Decimal(6, 2),
    promo_code String,
    paid_at DateTime
)
ENGINE = MergeTree
ORDER BY (paid_at, user_id);

CREATE TABLE IF NOT EXISTS music_dev.revenue_daily
(
    day Date,
    plan LowCardinality(String),
    revenue Decimal(18, 2)
)
ENGINE = SummingMergeTree
ORDER BY (day, plan);

CREATE MATERIALIZED VIEW IF NOT EXISTS music_dev.mv_revenue_daily
TO music_dev.revenue_daily
AS
SELECT
    toDate(paid_at) AS day,
    plan,
    sum(amount) AS revenue
FROM music_dev.payments
WHERE status = 'paid'
GROUP BY day, plan;

CREATE TABLE IF NOT EXISTS music_dev.users
(
    user_id UInt32,
    name String,
    email String,
    country_code LowCardinality(String),
    signed_up_at DateTime
)
ENGINE = MergeTree
ORDER BY user_id;

CREATE TABLE IF NOT EXISTS music_dev.users_by_country
(
    country_code LowCardinality(String),
    users UInt64
)
ENGINE = MergeTree
ORDER BY country_code;

CREATE MATERIALIZED VIEW IF NOT EXISTS music_dev.mv_users_by_country
REFRESH EVERY 1 HOUR
TO music_dev.users_by_country
AS
SELECT
    country_code,
    count() AS users
FROM music_dev.users
GROUP BY country_code;

-- changed columns: shared playlists remember who added a song
CREATE TABLE IF NOT EXISTS music_dev.playlists
(
    playlist_id UInt32,
    user_id UInt32,
    name String,
    songs Nested(
        song_id UInt32,
        added_at DateTime,
        added_by UInt32
    ),
    is_public Bool,
    created_at DateTime
)
ENGINE = MergeTree
ORDER BY playlist_id
SETTINGS flatten_nested = 0;

CREATE TABLE IF NOT EXISTS music_dev.support_tickets
(
    ticket_id UInt32,
    user_id UInt32,
    topic Enum8('billing' = 1, 'playback' = 2, 'account' = 3),
    message String,
    opened_at DateTime,
    closed_at Nullable(DateTime)
)
ENGINE = MergeTree
ORDER BY opened_at;
