-- a TimeSeries table keeps its rows in inner tables that ClickHouse creates with it
CREATE TABLE IF NOT EXISTS sensor_readings
(
    sensor String,
    read_at DateTime64(3),
    temperature Float64
)
ENGINE = MergeTree()
ORDER BY (sensor, read_at);

CREATE TABLE IF NOT EXISTS sensor_metrics
ENGINE = TimeSeries
SETTINGS enable_time_series_table = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS sensor_metrics_mv
TO sensor_metrics
AS
SELECT
    'temperature' AS metric_name,
    map('sensor', sensor) AS tags,
    [(read_at, temperature)] AS samples
FROM sensor_readings;

CREATE VIEW IF NOT EXISTS sensor_averages AS
SELECT
    tags['sensor'] AS sensor,
    avgArray(arrayMap(sample -> sample.2, samples)) AS average_temperature
FROM sensor_metrics
WHERE metric_name = 'temperature'
GROUP BY sensor;

INSERT INTO sensor_readings VALUES
    ('kitchen', now64(3) - INTERVAL 2 HOUR, 21.5),
    ('kitchen', now64(3) - INTERVAL 1 HOUR, 22),
    ('garage', now64(3) - INTERVAL 1 HOUR, 9.5);
