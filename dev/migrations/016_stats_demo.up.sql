CREATE TABLE IF NOT EXISTS stats_page_views
(
    view_id UInt64,
    user_id UInt32,
    url String,
    view_date Date
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(view_date)
ORDER BY (user_id, view_id);

INSERT INTO stats_page_views (view_id, user_id, url, view_date) VALUES
    (1, 101, '/home', '2026-10-03'),
    (2, 101, '/pricing', '2026-10-03'),
    (3, 102, '/home', '2026-10-04'),
    (4, 103, '/docs/getting-started', '2026-10-05');

INSERT INTO stats_page_views (view_id, user_id, url, view_date) VALUES
    (5, 102, '/docs/getting-started', '2026-11-12'),
    (6, 104, '/blog/release-notes', '2026-11-12'),
    (7, 101, '/pricing', '2026-11-13');

INSERT INTO stats_page_views (view_id, user_id, url, view_date) VALUES
    (8, 105, '/home', '2026-11-20'),
    (9, 103, '/contact', '2026-11-21');
