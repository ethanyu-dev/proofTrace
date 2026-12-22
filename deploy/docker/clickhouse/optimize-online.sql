-- Idempotent ClickHouse online optimization script for existing ProofTrace deployments.
-- Run against production ClickHouse after mounting deploy/docker/clickhouse/config.d/system-logs.xml.

-- 1. Add lightweight minmax skip index on event_time and backfill existing parts
ALTER TABLE events
  ADD INDEX IF NOT EXISTS idx_event_time event_time TYPE minmax GRANULARITY 1;
ALTER TABLE events
  MATERIALIZE INDEX idx_event_time SETTINGS mutations_sync = 1;

-- 2. Reclaim bloated system.* log tables FIRST (instant metadata drop, avoids heavy TTL mutations)
TRUNCATE TABLE IF EXISTS system.asynchronous_metric_log;
TRUNCATE TABLE IF EXISTS system.text_log;
TRUNCATE TABLE IF EXISTS system.trace_log;
TRUNCATE TABLE IF EXISTS system.part_log;
TRUNCATE TABLE IF EXISTS system.metric_log;
TRUNCATE TABLE IF EXISTS system.processors_profile_log;

-- 3. Tighten system.* log TTLs as metadata-only updates (zero backfill mutation CPU)
ALTER TABLE IF EXISTS system.asynchronous_metric_log
  MODIFY TTL event_time + INTERVAL 1 HOUR SETTINGS materialize_ttl_after_modify = 0;
ALTER TABLE IF EXISTS system.text_log
  MODIFY TTL event_time + INTERVAL 3 DAY SETTINGS materialize_ttl_after_modify = 0;
ALTER TABLE IF EXISTS system.trace_log
  MODIFY TTL event_time + INTERVAL 3 DAY SETTINGS materialize_ttl_after_modify = 0;
ALTER TABLE IF EXISTS system.part_log
  MODIFY TTL event_time + INTERVAL 3 DAY SETTINGS materialize_ttl_after_modify = 0;
ALTER TABLE IF EXISTS system.metric_log
  MODIFY TTL event_time + INTERVAL 3 DAY SETTINGS materialize_ttl_after_modify = 0;
ALTER TABLE IF EXISTS system.processors_profile_log
  MODIFY TTL event_time + INTERVAL 3 DAY SETTINGS materialize_ttl_after_modify = 0;
ALTER TABLE IF EXISTS system.query_log
  MODIFY TTL event_time + INTERVAL 3 DAY SETTINGS materialize_ttl_after_modify = 0;
ALTER TABLE IF EXISTS system.query_views_log
  MODIFY TTL event_time + INTERVAL 3 DAY SETTINGS materialize_ttl_after_modify = 0;
ALTER TABLE IF EXISTS system.asynchronous_insert_log
  MODIFY TTL event_time + INTERVAL 3 DAY SETTINGS materialize_ttl_after_modify = 0;

-- 4. Reduce identity_dict full-table reload frequency from MIN 2 MAX 10 to MIN 30 MAX 60
-- Note: fill in DB / USER / PASSWORD matching your ClickHouse instance if non-default,
-- then run `SYSTEM RELOAD DICTIONARY default.identity_dict;`.
-- CREATE OR REPLACE DICTIONARY default.identity_dict (
--   project_id        String,
--   anonymous_id      String,
--   canonical_user_id String
-- )
-- PRIMARY KEY project_id, anonymous_id
-- SOURCE(CLICKHOUSE(TABLE 'identity_mappings' DB 'default'))
-- LIFETIME(MIN 30 MAX 60)
-- LAYOUT(COMPLEX_KEY_HASHED());
