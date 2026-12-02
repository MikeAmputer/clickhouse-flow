CREATE TABLE IF NOT EXISTS comma_events
(
    event_id UInt32,
    creator_id UInt32,
    assignee_id UInt32,
    event_created DateTime('UTC') MATERIALIZED now('UTC')
)
ENGINE = MergeTree()
ORDER BY event_id;

CREATE TABLE IF NOT EXISTS comma_users
(
    user_id UInt32,
    user_name String
)
ENGINE = ReplacingMergeTree()
ORDER BY user_id;

CREATE TABLE IF NOT EXISTS comma_output
(
    event_id UInt32,
    creator_name String,
    assignee_name String
)
ENGINE = MergeTree()
ORDER BY event_id
COMMENT 'Filled from flow_test.comma_events by comma_mat_view';

CREATE MATERIALIZED VIEW IF NOT EXISTS comma_mat_view
TO comma_output
AS
SELECT
    e.event_id,
    c.user_name AS creator_name,
    a.user_name AS assignee_name
FROM comma_events AS e,
    comma_users AS c FINAL,
    comma_users AS a FINAL
WHERE e.creator_id = c.user_id
    AND e.assignee_id = a.user_id;
