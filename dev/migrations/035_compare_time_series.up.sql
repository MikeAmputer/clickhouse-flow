-- changed: recent samples are kept for 4 days here, and for 1 day in dev
-- the table and its inner table for recent samples differ, the other inner tables match despite different UUIDs
CREATE TABLE IF NOT EXISTS flow_compare_prod.metrics
ENGINE = TimeSeries
SETTINGS recent_samples_ttl_seconds = 345600, enable_time_series_table = 1;

CREATE TABLE IF NOT EXISTS flow_compare_dev.metrics
ENGINE = TimeSeries
SETTINGS recent_samples_ttl_seconds = 86400, enable_time_series_table = 1;
