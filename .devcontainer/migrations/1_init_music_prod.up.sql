CREATE DATABASE IF NOT EXISTS music_prod;

-- the demo runs no Kafka broker, so nothing arrives here and the next migrations fill plays directly
CREATE TABLE IF NOT EXISTS music_prod.plays_queue
(
    play_id UInt64,
    user_id UInt32,
    song_id UInt32,
    device LowCardinality(String),
    seconds_played UInt16,
    played_at DateTime
)
ENGINE = Kafka('kafka-prod:9092', 'plays', 'clickhouse-prod', 'JSONEachRow');

CREATE TABLE IF NOT EXISTS music_prod.plays
(
    play_id UInt64,
    user_id UInt32,
    song_id UInt32,
    device Enum8('mobile' = 1, 'desktop' = 2, 'tablet' = 3),
    seconds_played UInt16,
    played_at DateTime,
    PROJECTION recent_by_user (SELECT * ORDER BY user_id, played_at)
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(played_at)
ORDER BY (song_id, played_at);

CREATE MATERIALIZED VIEW IF NOT EXISTS music_prod.mv_plays
TO music_prod.plays
AS
SELECT
    play_id,
    user_id,
    song_id,
    device,
    seconds_played,
    played_at
FROM music_prod.plays_queue;

CREATE TABLE IF NOT EXISTS music_prod.song_plays_daily
(
    day Date,
    song_id UInt32,
    plays UInt64
)
ENGINE = SummingMergeTree
ORDER BY (day, song_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS music_prod.mv_song_plays_daily
TO music_prod.song_plays_daily
AS
SELECT
    toDate(played_at) AS day,
    song_id,
    count() AS plays
FROM music_prod.plays
GROUP BY day, song_id;

CREATE TABLE IF NOT EXISTS music_prod.songs
(
    song_id UInt32,
    title String,
    artist_name String,
    genre LowCardinality(String),
    released_at Date
)
ENGINE = MergeTree
ORDER BY song_id;

CREATE VIEW IF NOT EXISTS music_prod.top_songs AS
SELECT
    s.title AS title,
    s.artist_name AS artist_name,
    sum(d.plays) AS plays
FROM music_prod.song_plays_daily AS d
INNER JOIN music_prod.songs AS s ON s.song_id = d.song_id
WHERE d.day >= today() - 30
GROUP BY title, artist_name
ORDER BY plays DESC;

CREATE TABLE IF NOT EXISTS music_prod.payments
(
    payment_id UInt64,
    user_id UInt32,
    plan Enum8('student' = 1, 'single' = 2, 'family' = 3),
    status Enum8('paid' = 1, 'refunded' = 2, 'failed' = 3),
    amount Decimal(6, 2),
    paid_at DateTime
)
ENGINE = MergeTree
ORDER BY (paid_at, user_id);

CREATE TABLE IF NOT EXISTS music_prod.revenue_daily
(
    day Date,
    plan LowCardinality(String),
    revenue Decimal(18, 2)
)
ENGINE = SummingMergeTree
ORDER BY (day, plan);

CREATE MATERIALIZED VIEW IF NOT EXISTS music_prod.mv_revenue_daily
TO music_prod.revenue_daily
AS
SELECT
    toDate(paid_at) AS day,
    plan,
    sum(amount) AS revenue
FROM music_prod.payments
WHERE status = 'paid'
GROUP BY day, plan;

-- exists only in prod
CREATE VIEW IF NOT EXISTS music_prod.failed_payments AS
SELECT
    payment_id,
    user_id,
    amount,
    paid_at
FROM music_prod.payments
WHERE status = 'failed';

CREATE TABLE IF NOT EXISTS music_prod.users
(
    user_id UInt32,
    name String,
    email String,
    country_code LowCardinality(String),
    signed_up_at DateTime
)
ENGINE = MergeTree
ORDER BY user_id;

CREATE TABLE IF NOT EXISTS music_prod.users_by_country
(
    country_code LowCardinality(String),
    users UInt64
)
ENGINE = MergeTree
ORDER BY country_code;

CREATE MATERIALIZED VIEW IF NOT EXISTS music_prod.mv_users_by_country
REFRESH EVERY 1 HOUR
TO music_prod.users_by_country
AS
SELECT
    country_code,
    count() AS users
FROM music_prod.users
GROUP BY country_code;

CREATE TABLE IF NOT EXISTS music_prod.playlists
(
    playlist_id UInt32,
    user_id UInt32,
    name String,
    songs Nested(
        song_id UInt32,
        added_at DateTime
    ),
    is_public Bool,
    created_at DateTime
)
ENGINE = MergeTree
ORDER BY playlist_id
SETTINGS flatten_nested = 0;

CREATE TABLE IF NOT EXISTS music_prod.support_tickets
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
