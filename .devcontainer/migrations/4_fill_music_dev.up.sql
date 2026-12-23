INSERT INTO music_dev.songs (song_id, title, artist_name, genre, released_at)
VALUES
    (1, 'Midnight Train', 'The Paper Lanterns', 'pop', '2024-03-15'),
    (2, 'Ocean Drive', 'Mia Torres', 'pop', '2025-06-20'),
    (3, 'Broken Compass', 'Northern Echo', 'rock', '2019-09-06'),
    (4, 'Golden Hour Blues', 'Sam Whitfield', 'blues', '2016-02-12'),
    (5, 'Neon Rain', 'Static Garden', 'electronic', '2023-11-03'),
    (6, 'Letters from Home', 'Clara Winter', 'folk', '2021-04-30'),
    (7, 'Run the City', 'Big Avenue', 'hip-hop', '2025-01-17'),
    (8, 'Paper Moon Cafe', 'The Lisbon Trio', 'jazz', '2012-10-05'),
    (9, 'Satellite Heart', 'Static Garden', 'electronic', '2024-08-09'),
    (10, 'Slow Dance in June', 'Mia Torres', 'pop', '2026-05-29'),
    (11, 'Empty Stadium', 'Northern Echo', 'rock', '2022-02-18'),
    (12, 'Coffee and Rain', 'Clara Winter', 'folk', '2023-10-13'),
    (13, 'Higher Floors', 'Big Avenue', 'hip-hop', '2024-05-24'),
    (14, 'Last Bus Home', 'The Paper Lanterns', 'pop', '2022-07-08'),
    (15, 'Blue Window', 'The Lisbon Trio', 'jazz', '2015-03-27'),
    (16, 'Pixel Sunrise', 'Static Garden', 'electronic', '2025-09-12'),
    (17, 'Old Guitar', 'Sam Whitfield', 'blues', '2018-06-01'),
    (18, 'Two Summers Ago', 'Mia Torres', 'pop', '2024-12-06'),
    (19, 'Gravel Road', 'Northern Echo', 'rock', '2020-08-21'),
    (20, 'Sunday Market', 'The Lisbon Trio', 'jazz', '2017-11-10');

INSERT INTO music_dev.users
SELECT
    number + 1 AS user_id,
    concat(
        ['Anna', 'Ben', 'Carla', 'David', 'Emma', 'Felix', 'Grace', 'Hugo'][sipHash64(number, 'first') % 8 + 1],
        ' ',
        ['Smith', 'Garcia', 'Muller', 'Rossi', 'Tanaka', 'Silva', 'Novak'][sipHash64(number, 'last') % 7 + 1]
    ) AS name,
    concat('user', toString(user_id), '@example.com') AS email,
    ['US', 'US', 'BR', 'DE', 'JP', 'GB', 'FR'][sipHash64(number, 'country') % 7 + 1] AS country_code,
    now() - INTERVAL sipHash64(number, 'signed_up') % (86400 * 365) SECOND AS signed_up_at
FROM numbers(100);

INSERT INTO music_dev.plays
SELECT
    number + 1 AS play_id,
    sipHash64(number, 'user') % 100 + 1 AS user_id,
    least(sipHash64(number, 'song') % 20, sipHash64(number, 'popular') % 20) + 1 AS song_id,
    ['mobile', 'mobile', 'desktop', 'tablet', 'tv'][sipHash64(number, 'device') % 5 + 1] AS device,
    if(sipHash64(number, 'skipped') % 5 = 0, 1 + number % 29, 30 + sipHash64(number, 'seconds') % 200) AS seconds_played,
    now() - INTERVAL sipHash64(number, 'played') % (86400 * 14) SECOND AS played_at
FROM numbers(5000);

INSERT INTO music_dev.payments (payment_id, user_id, plan, status, amount, paid_at)
SELECT
    number + 1 AS payment_id,
    number % 100 + 1 AS user_id,
    ['student', 'single', 'single', 'family'][user_id % 4 + 1] AS plan,
    multiIf(number % 40 = 0, 'failed', number % 90 = 0, 'refunded', 'paid') AS status,
    ['5.99', '10.99', '10.99', '16.99'][user_id % 4 + 1] AS amount,
    now() - INTERVAL 30 * intDiv(number, 100) DAY - INTERVAL sipHash64(user_id, 'paid') % (86400 * 30) SECOND AS paid_at
FROM numbers(100 * 2);

INSERT INTO music_dev.playlists
SELECT
    number + 1 AS playlist_id,
    sipHash64(number, 'owner') % 100 + 1 AS user_id,
    ['Morning Coffee', 'Workout', 'Road Trip', 'Focus', 'Party', 'Rainy Day'][number % 6 + 1] AS name,
    arrayMap(
        song -> (song, created_at + INTERVAL song MINUTE, sipHash64(number, song) % 100 + 1),
        arraySlice(arraySort(song -> sipHash64(song, number), range(1, 21)), 1, 3 + number % 5)
    ) AS songs,
    number % 3 = 0 AS is_public,
    now() - INTERVAL sipHash64(number, 'created') % (86400 * 200) SECOND AS created_at
FROM numbers(20);

INSERT INTO music_dev.support_tickets
SELECT
    number + 1 AS ticket_id,
    sipHash64(number, 'user') % 100 + 1 AS user_id,
    ['billing', 'playback', 'account'][number % 3 + 1] AS topic,
    ['I was charged twice', 'Songs stop after a few seconds', 'I cannot change my email'][number % 3 + 1] AS message,
    now() - INTERVAL number * 9 HOUR AS opened_at,
    if(number < 5, NULL, opened_at + INTERVAL 5 HOUR) AS closed_at
FROM numbers(10);

SYSTEM REFRESH VIEW music_dev.mv_users_by_country;
