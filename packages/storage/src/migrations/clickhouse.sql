-- ClickHouse Production Schema for Behavior Tracking & Session Replay Infrastructure

CREATE TABLE IF NOT EXISTS events (
    project_id         LowCardinality(String),
    event_time         DateTime64(3, 'UTC'),
    client_ts          Int64,
    ingested_at        DateTime64(3, 'UTC') DEFAULT now64(3),

    event_id           UUID,
    seq_id             UInt32,
    event_type         LowCardinality(String),
    event_name         LowCardinality(String),

    session_id         String,
    tab_id             String,
    anonymous_id       String,
    user_id            String,

    url                String,
    url_path           LowCardinality(String),
    referrer_domain    LowCardinality(String),
    utm_source         LowCardinality(String),
    utm_medium         LowCardinality(String),
    utm_campaign       LowCardinality(String),

    country            LowCardinality(String),
    region             LowCardinality(String),
    device_type        LowCardinality(String),
    os_name            LowCardinality(String),
    browser_name       LowCardinality(String),
    release_version    LowCardinality(String),

    active_duration_ms UInt32 DEFAULT 0,
    max_scroll_pct     UInt8  DEFAULT 0,
    http_status        UInt16 DEFAULT 0,
    net_duration_ms    UInt32 DEFAULT 0,
    trace_id           String DEFAULT '',
    error_fingerprint  LowCardinality(String) DEFAULT '',
    error_message      String DEFAULT '',

    props_str          Map(String, String),
    props_num          Map(String, Float64),

    INDEX idx_session_id session_id TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_anon_id    anonymous_id TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_user_id    user_id TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_trace_id   trace_id TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_event_time event_time TYPE minmax GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (project_id, event_type, event_name, toStartOfHour(event_time), session_id, client_ts, seq_id)
TTL toDateTime(event_time) + INTERVAL 180 DAY
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS identity_mappings (
    project_id        LowCardinality(String),
    anonymous_id      String,
    canonical_user_id String,
    updated_at        DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (project_id, anonymous_id)
TTL toDateTime(updated_at) + INTERVAL 365 DAY;

CREATE DICTIONARY IF NOT EXISTS identity_dict (
    project_id        String,
    anonymous_id      String,
    canonical_user_id String
)
PRIMARY KEY project_id, anonymous_id
SOURCE(CLICKHOUSE(TABLE 'identity_mappings'))
LIFETIME(MIN 30 MAX 60)
LAYOUT(COMPLEX_KEY_HASHED());

CREATE TABLE IF NOT EXISTS sessions_agg (
    project_id          LowCardinality(String),
    session_id          String,
    session_date        Date,
    start_time          SimpleAggregateFunction(min, DateTime64(3, 'UTC')),
    end_time            SimpleAggregateFunction(max, DateTime64(3, 'UTC')),
    anonymous_id        SimpleAggregateFunction(any, String),
    user_id             SimpleAggregateFunction(max, String),
    entry_path          AggregateFunction(argMin, String, DateTime64(3, 'UTC')),
    exit_path           AggregateFunction(argMax, String, DateTime64(3, 'UTC')),
    country             SimpleAggregateFunction(any, String),
    device_type         SimpleAggregateFunction(any, String),
    browser_name        SimpleAggregateFunction(any, String),
    pv_count            SimpleAggregateFunction(sum, UInt64),
    custom_event_count  SimpleAggregateFunction(sum, UInt64),
    js_error_count      SimpleAggregateFunction(sum, UInt64),
    api_error_count     SimpleAggregateFunction(sum, UInt64),
    total_active_ms     SimpleAggregateFunction(sum, UInt64),
    triggered_events    AggregateFunction(groupUniqArray(100), String)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(session_date)
ORDER BY (project_id, session_date, session_id)
TTL session_date + INTERVAL 180 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS sessions_agg_mv TO sessions_agg AS
SELECT
    project_id,
    session_id,
    toDate(event_time) AS session_date,
    min(event_time) AS start_time,
    max(event_time) AS end_time,
    any(anonymous_id) AS anonymous_id,
    max(user_id) AS user_id,
    argMinState(toString(url_path), event_time) AS entry_path,
    argMaxState(toString(url_path), event_time) AS exit_path,
    any(toString(country)) AS country,
    any(toString(device_type)) AS device_type,
    any(toString(browser_name)) AS browser_name,
    sum(toUInt64(event_type = '$pageview')) AS pv_count,
    sum(toUInt64(event_type = 'custom')) AS custom_event_count,
    sum(toUInt64(event_type = '$error')) AS js_error_count,
    sum(toUInt64(event_type = '$network' AND (http_status >= 400 OR (http_status = 0 AND event_name = '$api_error')))) AS api_error_count,
    sum(toUInt64(active_duration_ms)) AS total_active_ms,
    groupUniqArrayState(100)(toString(event_name)) AS triggered_events
FROM events
GROUP BY project_id, session_date, session_id;

CREATE TABLE IF NOT EXISTS replay_chunks_meta (
    project_id        LowCardinality(String),
    session_id        String,
    tab_id            String,
    chunk_index       UInt32,
    start_client_ts   Int64,
    end_client_ts     Int64,
    has_full_snapshot UInt8,
    events_count      UInt32,
    byte_size         UInt32,
    object_key        String,
    created_at        DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(created_at)
PARTITION BY toYYYYMM(created_at)
ORDER BY (project_id, session_id, tab_id, chunk_index, start_client_ts)
TTL toDateTime(created_at) + INTERVAL 30 DAY;

CREATE TABLE IF NOT EXISTS module_hourly_agg (
    project_id         LowCardinality(String),
    hour_bucket        DateTime('UTC'),
    brand              LowCardinality(String),
    module_group       LowCardinality(String),
    module_key         LowCardinality(String),
    sub_module         LowCardinality(String),
    visit_count        SimpleAggregateFunction(sum, UInt64),
    total_active_ms    SimpleAggregateFunction(sum, UInt64),
    write_action_count SimpleAggregateFunction(sum, UInt64),
    write_error_count  SimpleAggregateFunction(sum, UInt64),
    ai_tool_call_count SimpleAggregateFunction(sum, UInt64),
    error_count        SimpleAggregateFunction(sum, UInt64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour_bucket)
ORDER BY (project_id, hour_bucket, brand, module_group, module_key, sub_module)
TTL toDateTime(hour_bucket) + INTERVAL 180 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS module_hourly_agg_mv TO module_hourly_agg AS
SELECT
    project_id,
    toDateTime(toStartOfHour(event_time), 'UTC') AS hour_bucket,
    toLowCardinality(props_str['brand']) AS brand,
    toLowCardinality(if(props_str['module_group'] != '', props_str['module_group'], 'root')) AS module_group,
    toLowCardinality(if(props_str['module_key'] != '', props_str['module_key'], toString(url_path))) AS module_key,
    toLowCardinality(props_str['sub_module']) AS sub_module,
    sum(toUInt64(event_type = '$pageview')) AS visit_count,
    sum(toUInt64(active_duration_ms)) AS total_active_ms,
    sum(toUInt64(event_name = '$api_action' AND props_str['is_mutation'] = 'true')) AS write_action_count,
    sum(toUInt64(event_name = '$api_action' AND props_str['is_mutation'] = 'true' AND props_str['biz_success'] = 'false')) AS write_error_count,
    sum(toUInt64(event_name = '$api_action' AND props_str['category'] = 'ai_tool')) AS ai_tool_call_count,
    sum(toUInt64(event_type = '$error' OR (event_type = '$network' AND (http_status >= 400 OR (http_status = 0 AND event_name = '$api_error') OR event_name = '$api_biz_error')))) AS error_count
FROM events
GROUP BY project_id, hour_bucket, brand, module_group, module_key, sub_module;

CREATE TABLE IF NOT EXISTS error_issues_hourly_agg (
    project_id         LowCardinality(String),
    hour_bucket        DateTime('UTC'),
    error_fingerprint  LowCardinality(String),
    release_version    LowCardinality(String),
    brand              LowCardinality(String),
    runtime_mode       LowCardinality(String),
    module_key         LowCardinality(String),
    occurrences        SimpleAggregateFunction(sum, UInt64),
    affected_actors    AggregateFunction(uniq, String),
    affected_sessions  AggregateFunction(uniq, String),
    first_seen         SimpleAggregateFunction(min, DateTime64(3, 'UTC')),
    last_seen          SimpleAggregateFunction(max, DateTime64(3, 'UTC')),
    sample_message     SimpleAggregateFunction(anyLast, String),
    sample_culprit     SimpleAggregateFunction(anyLast, String),
    sample_event_name  SimpleAggregateFunction(anyLast, String),
    sample_session_id  SimpleAggregateFunction(anyLast, String),
    sample_event_id    SimpleAggregateFunction(anyLast, String)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour_bucket)
ORDER BY (project_id, hour_bucket, error_fingerprint, release_version, brand, runtime_mode, module_key)
TTL toDateTime(hour_bucket) + INTERVAL 180 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS error_issues_hourly_agg_mv TO error_issues_hourly_agg AS
SELECT
    project_id,
    toDateTime(toStartOfHour(event_time), 'UTC') AS hour_bucket,
    error_fingerprint,
    release_version,
    toLowCardinality(props_str['brand']) AS brand,
    toLowCardinality(props_str['runtime_mode']) AS runtime_mode,
    toLowCardinality(if(props_str['module_key'] != '', props_str['module_key'], toString(url_path))) AS module_key,
    count() AS occurrences,
    uniqState(coalesce(nullIf(user_id, ''), nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''), anonymous_id)) AS affected_actors,
    uniqState(session_id) AS affected_sessions,
    min(event_time) AS first_seen,
    max(event_time) AS last_seen,
    anyLast(error_message) AS sample_message,
    anyLast(if(props_str['culprit'] != '', props_str['culprit'], if(props_str['source'] != '', props_str['source'], toString(url_path)))) AS sample_culprit,
    anyLast(toString(event_name)) AS sample_event_name,
    anyLast(session_id) AS sample_session_id,
    anyLast(toString(event_id)) AS sample_event_id
FROM events
WHERE event_type = '$error' AND error_fingerprint != ''
GROUP BY project_id, hour_bucket, error_fingerprint, release_version, brand, runtime_mode, module_key;

CREATE TABLE IF NOT EXISTS api_hourly_agg (
    project_id         LowCardinality(String),
    hour_bucket        DateTime('UTC'),
    brand              LowCardinality(String),
    runtime_mode       LowCardinality(String),
    release_version    LowCardinality(String),
    module_key         LowCardinality(String),
    method             LowCardinality(String),
    api_route          LowCardinality(String),
    weighted_requests  SimpleAggregateFunction(sum, Float64),
    raw_samples        SimpleAggregateFunction(sum, UInt64),
    http_4xx_count     SimpleAggregateFunction(sum, UInt64),
    http_5xx_count     SimpleAggregateFunction(sum, UInt64),
    net_err_count      SimpleAggregateFunction(sum, UInt64),
    biz_err_count      SimpleAggregateFunction(sum, UInt64),
    slow_count         SimpleAggregateFunction(sum, UInt64),
    latency_tdigest    AggregateFunction(quantilesTDigest(0.5, 0.9, 0.95, 0.99), UInt32)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour_bucket)
ORDER BY (project_id, hour_bucket, brand, runtime_mode, release_version, module_key, method, api_route)
TTL toDateTime(hour_bucket) + INTERVAL 180 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_hourly_agg_mv TO api_hourly_agg AS
SELECT
    project_id,
    toDateTime(toStartOfHour(event_time), 'UTC') AS hour_bucket,
    toLowCardinality(props_str['brand']) AS brand,
    toLowCardinality(props_str['runtime_mode']) AS runtime_mode,
    release_version,
    toLowCardinality(if(props_str['module_key'] != '', props_str['module_key'], toString(url_path))) AS module_key,
    toLowCardinality(if(props_str['method'] != '', upper(props_str['method']), 'GET')) AS method,
    toLowCardinality(if(props_str['api_route'] != '', props_str['api_route'], if(props_str['api_path'] != '', props_str['api_path'], toString(url_path)))) AS api_route,
    sum(if(mapContains(props_num, 'sample_weight') AND props_num['sample_weight'] > 0, props_num['sample_weight'], 1.0)) AS weighted_requests,
    count() AS raw_samples,
    sum(toUInt64(http_status >= 400 AND http_status < 500)) AS http_4xx_count,
    sum(toUInt64(http_status >= 500)) AS http_5xx_count,
    sum(toUInt64(http_status = 0 AND event_name = '$api_error')) AS net_err_count,
    sum(toUInt64(event_name = '$api_biz_error' OR (http_status >= 200 AND http_status < 400 AND props_str['biz_success'] = 'false'))) AS biz_err_count,
    sum(toUInt64(event_name = '$api_slow')) AS slow_count,
    quantilesTDigestState(0.5, 0.9, 0.95, 0.99)(net_duration_ms) AS latency_tdigest
FROM events
WHERE event_type = '$network'
GROUP BY project_id, hour_bucket, brand, runtime_mode, release_version, module_key, method, api_route;

CREATE TABLE IF NOT EXISTS vitals_hourly_agg (
    project_id         LowCardinality(String),
    hour_bucket        DateTime('UTC'),
    brand              LowCardinality(String),
    runtime_mode       LowCardinality(String),
    release_version    LowCardinality(String),
    module_key         LowCardinality(String),
    device_type        LowCardinality(String),
    metric_name        LowCardinality(String),
    sample_count       SimpleAggregateFunction(sum, UInt64),
    good_count         SimpleAggregateFunction(sum, UInt64),
    ni_count           SimpleAggregateFunction(sum, UInt64),
    poor_count         SimpleAggregateFunction(sum, UInt64),
    value_tdigest      AggregateFunction(quantilesTDigest(0.5, 0.75, 0.9, 0.95), Float64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour_bucket)
ORDER BY (project_id, hour_bucket, metric_name, brand, runtime_mode, release_version, module_key, device_type)
TTL toDateTime(hour_bucket) + INTERVAL 180 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS vitals_hourly_agg_mv TO vitals_hourly_agg AS
SELECT
    project_id,
    toDateTime(toStartOfHour(event_time), 'UTC') AS hour_bucket,
    toLowCardinality(props_str['brand']) AS brand,
    toLowCardinality(props_str['runtime_mode']) AS runtime_mode,
    release_version,
    toLowCardinality(if(props_str['module_key'] != '', props_str['module_key'], toString(url_path))) AS module_key,
    toLowCardinality(if(toString(device_type) != '', toString(device_type), 'desktop')) AS device_type,
    toLowCardinality(props_str['metric']) AS metric_name,
    count() AS sample_count,
    sum(toUInt64(props_str['rating'] = 'good')) AS good_count,
    sum(toUInt64(props_str['rating'] = 'needs-improvement')) AS ni_count,
    sum(toUInt64(props_str['rating'] = 'poor')) AS poor_count,
    quantilesTDigestState(0.5, 0.75, 0.9, 0.95)(toFloat64(props_num['value'])) AS value_tdigest
FROM events
WHERE event_type = '$vital'
  AND event_name = '$web_vital'
  AND props_str['metric'] IN ('LCP', 'INP', 'CLS', 'FCP', 'TTFB')
  AND mapContains(props_num, 'value')
GROUP BY project_id, hour_bucket, brand, runtime_mode, release_version, module_key, device_type, metric_name;

CREATE TABLE IF NOT EXISTS security_hourly_agg (
    project_id         LowCardinality(String),
    hour_bucket        DateTime('UTC'),
    sec_category       LowCardinality(String),
    event_name         LowCardinality(String),
    sec_severity       LowCardinality(String),
    sec_trust_tier     LowCardinality(String),
    sec_fingerprint    LowCardinality(String),
    target_host        LowCardinality(String),
    api_route          LowCardinality(String),
    occurrences        SimpleAggregateFunction(sum, UInt64),
    affected_actors    AggregateFunction(uniq, String),
    affected_sessions  AggregateFunction(uniq, String),
    unique_ip_hashes   AggregateFunction(uniq, String),
    max_risk_score     SimpleAggregateFunction(max, Float64),
    blocked_count      SimpleAggregateFunction(sum, UInt64),
    challenged_count   SimpleAggregateFunction(sum, UInt64),
    first_seen         SimpleAggregateFunction(min, DateTime64(3, 'UTC')),
    last_seen          SimpleAggregateFunction(max, DateTime64(3, 'UTC')),
    sample_session_id  SimpleAggregateFunction(anyLast, String),
    sample_event_id    SimpleAggregateFunction(anyLast, String)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour_bucket)
ORDER BY (project_id, hour_bucket, sec_category, event_name, sec_severity, sec_trust_tier, sec_fingerprint, target_host, api_route)
TTL toDateTime(hour_bucket) + INTERVAL 180 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS security_hourly_agg_mv TO security_hourly_agg AS
SELECT
    project_id,
    toDateTime(toStartOfHour(event_time), 'UTC') AS hour_bucket,
    toLowCardinality(if(props_str['sec_category'] != '', props_str['sec_category'], 'api_abuse')) AS sec_category,
    event_name,
    toLowCardinality(if(props_str['sec_severity'] != '', props_str['sec_severity'], 'medium')) AS sec_severity,
    toLowCardinality(if(props_str['sec_trust_tier'] != '', props_str['sec_trust_tier'], 'client_advisory')) AS sec_trust_tier,
    toLowCardinality(props_str['sec_fingerprint']) AS sec_fingerprint,
    toLowCardinality(if(props_str['sec_target_host'] != '', props_str['sec_target_host'], props_str['blocked_host'])) AS target_host,
    toLowCardinality(if(props_str['api_route'] != '', props_str['api_route'], toString(url_path))) AS api_route,
    count() AS occurrences,
    uniqState(coalesce(nullIf(user_id, ''), nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''), anonymous_id)) AS affected_actors,
    uniqState(session_id) AS affected_sessions,
    uniqState(props_str['ip_hash']) AS unique_ip_hashes,
    max(toFloat64(props_num['risk_score'])) AS max_risk_score,
    sum(toUInt64(props_str['sec_action'] IN ('block', 'rate_limit'))) AS blocked_count,
    sum(toUInt64(props_str['sec_action'] IN ('challenge', 'step_up'))) AS challenged_count,
    min(event_time) AS first_seen,
    max(event_time) AS last_seen,
    anyLast(session_id) AS sample_session_id,
    anyLast(toString(event_id)) AS sample_event_id
FROM events
WHERE event_type = '$security'
GROUP BY project_id, hour_bucket, sec_category, event_name, sec_severity, sec_trust_tier, sec_fingerprint, target_host, api_route;
