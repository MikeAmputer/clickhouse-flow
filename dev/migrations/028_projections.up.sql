-- projections: a reordered one, an aggregating one and a long one, shown with the engine details of the table
CREATE TABLE IF NOT EXISTS projected_events
(
    id UInt64,
    user_id UInt64,
    event_type LowCardinality(String),
    amount Decimal(18, 4),
    happened_at DateTime,
    PROJECTION by_user (SELECT * ORDER BY user_id, happened_at),
    PROJECTION totals_by_type (SELECT event_type, count(), sum(amount) GROUP BY event_type),
    PROJECTION daily_totals_by_user
    (
        SELECT toDate(happened_at), user_id, event_type, count(), sum(amount), max(happened_at)
        GROUP BY toDate(happened_at), user_id, event_type
    )
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(happened_at)
ORDER BY (event_type, id)
