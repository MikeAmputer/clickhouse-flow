CREATE TABLE IF NOT EXISTS set_blocked_users_input
(
    user_id UInt32,
    reason String
)
ENGINE = MergeTree()
ORDER BY user_id;

CREATE TABLE IF NOT EXISTS set_blocked_users
(
    user_id UInt32
)
ENGINE = Set;

CREATE MATERIALIZED VIEW IF NOT EXISTS set_fill_mv
TO set_blocked_users
AS
SELECT user_id
FROM set_blocked_users_input;

CREATE TABLE IF NOT EXISTS set_events
(
    event_id UInt64,
    user_id UInt32
)
ENGINE = MergeTree()
ORDER BY event_id;

CREATE TABLE IF NOT EXISTS set_allowed_events
(
    event_id UInt64,
    user_id UInt32
)
ENGINE = MergeTree()
ORDER BY event_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS set_filter_mv
TO set_allowed_events
AS
SELECT
    event_id,
    user_id
FROM set_events
WHERE user_id NOT IN set_blocked_users;

CREATE VIEW IF NOT EXISTS set_blocked_events_view AS
SELECT
    event_id,
    user_id
FROM set_events
WHERE user_id IN flow_test.set_blocked_users;
