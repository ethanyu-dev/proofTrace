import crypto from 'node:crypto';
import { createClient, type ClickHouseClient } from '@clickhouse/client-web';
import {
  computeReplaySeekOffsetMs,
  type ApiHealthDetailResult,
  type ApiHealthEndpointRow,
  type ApiHealthSample,
  type ApiHealthSummary,
  type CohortCompareRequest,
  type CohortCompareResult,
  type ErrorIssueSampleEvent,
  type FrustrationHotspotRow,
  type FrustrationSummaryResult,
  type FunnelDropoffError,
  type FunnelRequest,
  type FunnelResult,
  type FunnelStepResult,
  type FunnelStepSessionsRequest,
  type FunnelStepSessionsResult,
  type IdentityMapping,
  type LongTaskScriptRow,
  type ModuleUsageReport,
  type NormalizedEvent,
  type OverviewMetrics,
  type ReadonlyQueryResult,
  type ReplayChunkMeta,
  type RoutePerfRow,
  type RoutePerfSummaryResult,
  type SecurityActorRiskProfile,
  type SecurityAutomationClustersReport,
  type SecurityPolicyListEntry,
  type SecurityPostureReport,
  type SessionNarrativeResult,
  type SessionSummary,
  type TimelineEvent,
  type UserActivityReport,
  type UserActivitySummary,
  type WebVitalMetricName,
  type WebVitalMetricSummary,
  type WebVitalsBreakdownRow,
  type WebVitalsSummaryResult,
} from '@prooftrace/protocol';
import {
  buildSessionNarrative,
  type ModuleUsageQueryFilter,
  type UserActivityQueryFilter,
} from '../analytics-compute.js';
import {
  assembleCohortSnapshot,
  assembleModuleUsageReport,
  assembleUserActivityReport,
  buildCohortActorSummaryQuery,
  buildCohortVisitSummaryQuery,
  buildModuleUsageReportQuery,
  buildUserActivityDailyQuery,
  buildUserActivityTopActorsQuery,
  buildUserActivityTopModulesQuery,
  computeCohortPctDelta,
  unwrapClickHouseJsonRows,
} from './clickhouse-analytics-sql.js';
import {
  ALL_WEB_VITAL_METRICS,
  buildBreakdownItems,
  parseBreadcrumbsJson,
  parseDebugIdsJson,
  parseFramesJson,
  rateWebVital,
  roundVitalMetricValue,
} from '../stability-compute.js';
import {
  computeActorRiskProfileFromRows,
  computeAutomationClustersFromData,
  computeSecurityIncidentAggregatesFromRows,
  computeSecurityIncidentDetailFromRows,
  computeSecurityPostureFromRows,
  extractSecurityFieldsFromRow,
  type BotSignalSessionRow,
  type SecurityEventRow,
  type WriteActionSessionRow,
} from '../security-compute.js';
import { prepareSafeReadonlySql } from '../safe-sql.js';
import type {
  AnalyticsStore,
  ApiHealthDetailFilter,
  ApiHealthQueryFilter,
  ErrorIssueAggregateRow,
  ErrorIssueDetailAnalytics,
  ErrorIssueQueryFilter,
  FrustrationQueryFilter,
  SecurityIncidentAggregateRow,
  SecurityIncidentDetailAnalytics,
  SecurityIncidentQueryFilter,
  SessionFilter,
  SessionListPage,
  VitalsQueryFilter,
} from '../interfaces.js';
import {
  DEFAULT_QUERY_BUCKETS_SEC,
  getRequestContext,
  isClickHouseDictionaryHealthy,
  type DependencyHealth,
  type EngineDiagnostics,
  type MetricsRegistry,
  type StructuredLogger,
} from '../observability/index.js';

export interface ClickHouseConfig {
  url: string;
  username?: string;
  password?: string;
  database?: string;
  defaultAsyncInsert?: boolean;
  asyncInsertBusyTimeoutMs?: number;
  replayMetaAsyncInsert?: boolean;
  replayMetaAsyncTimeoutMs?: number;
  queryTimeoutSec?: number;
  maxRowsToRead?: string;
  maxMemoryUsage?: string;
  /** Cap per-query ClickHouse worker threads (default 4; set 0 for server auto) to prevent CPU contention on shared hosts */
  maxThreads?: number;
  /** @deprecated No longer needed after ClickHouse SQL pushdown; kept optional for config compatibility */
  analyticsMaxRows?: number;
  analyticsCacheTtlMs?: number;
  /** Cache TTL for getEngineDiagnostics() to prevent repeated admin polls from stressing ClickHouse (default 30s) */
  diagnosticsCacheTtlMs?: number;
  slowQueryMs?: number;
  metrics?: MetricsRegistry;
  logger?: StructuredLogger;
  /** Optional injected ClickHouseClient for unit tests */
  client?: ClickHouseClient;
}

const ANALYTICS_COMPUTED_CACHE_MAX_ENTRIES = 128;
const ANALYTICS_CACHE_MAX_TTL_MS = 5 * 60_000;
const ANALYTICS_WINDOW_BUCKET_SHORT_MS = 15_000;
const ANALYTICS_WINDOW_BUCKET_MEDIUM_MS = 30_000;
const ANALYTICS_WINDOW_BUCKET_LONG_MS = 120_000;
const ANALYTICS_SLIDING_WINDOW_MIN_SPAN_MS = 5 * 60_000;
const IDENTITY_DICT_WARMUP_INTERVAL_MS = 60_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ClickHouse `events.event_id` is typed as UUID. Older/custom SDKs may emit non-UUID IDs
 * (e.g. `ev_...`), which would otherwise poison an entire multi-project batch insert.
 * Deterministically map non-UUID IDs into RFC-4122-shaped UUIDs via SHA-256.
 */
export function ensureClickHouseUuid(rawId: string): string {
  if (UUID_RE.test(rawId)) return rawId.toLowerCase();
  const hex = crypto.createHash('sha256').update(rawId).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function toClickHouseDateTime(iso: string): string {
  // ClickHouse DateTime64(3) accepts 'YYYY-MM-DD HH:MM:SS.mmm'
  return iso.replace('T', ' ').replace('Z', '');
}

function parseClickHouseUtcIso(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return new Date(0).toISOString();
  const normalized = s.includes('T') ? s : s.replace(' ', 'T');
  const withTz = normalized.endsWith('Z') ? normalized : `${normalized}Z`;
  const d = new Date(withTz);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

function escapeSqlLiteral(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export class ClickHouseAnalyticsStore implements AnalyticsStore {
  private readonly client: ClickHouseClient;
  private readonly defaultAsyncInsert: boolean;
  private readonly asyncInsertBusyTimeoutMs: number;
  private readonly replayMetaAsyncInsert: boolean;
  private readonly replayMetaAsyncTimeoutMs: number;
  private readonly queryTimeoutSec: number;
  private readonly maxRowsToRead: string;
  private readonly maxMemoryUsage: string;
  private readonly maxThreads: number;
  private readonly analyticsCacheTtlMs: number;
  private readonly diagnosticsCacheTtlMs: number;
  private readonly slowQueryMs: number;
  private readonly username: string;
  private readonly password: string;
  private readonly database: string;
  private readonly metrics?: MetricsRegistry;
  private readonly logger?: StructuredLogger;
  private readonly inFlightComputedAnalytics = new Map<string, Promise<unknown>>();
  private readonly analyticsComputedCache = new Map<
    string,
    { value: unknown; expiresAt: number; projectId: string }
  >();
  private analyticsCacheEpoch = 0;
  private cachedDiagnostics: { value: EngineDiagnostics; expiresAt: number } | null = null;
  private inFlightDiagnostics: Promise<EngineDiagnostics> | null = null;
  private lastIdentityDictWarmupAt = 0;

  constructor(config: ClickHouseConfig) {
    this.defaultAsyncInsert = config.defaultAsyncInsert ?? false;
    this.asyncInsertBusyTimeoutMs = config.asyncInsertBusyTimeoutMs ?? 2000;
    this.replayMetaAsyncInsert = config.replayMetaAsyncInsert ?? true;
    this.replayMetaAsyncTimeoutMs = Math.max(
      200,
      Number.isFinite(config.replayMetaAsyncTimeoutMs)
        ? Number(config.replayMetaAsyncTimeoutMs)
        : 10_000
    );
    this.queryTimeoutSec = Math.max(2, config.queryTimeoutSec ?? 15);
    this.maxRowsToRead = config.maxRowsToRead ?? '20000000';
    this.maxMemoryUsage = config.maxMemoryUsage ?? '2000000000';
    this.maxThreads =
      config.maxThreads !== undefined && Number.isFinite(config.maxThreads)
        ? Math.max(0, Math.floor(config.maxThreads))
        : 4;
    this.analyticsCacheTtlMs = Math.max(
      0,
      Number.isFinite(config.analyticsCacheTtlMs) ? Number(config.analyticsCacheTtlMs) : 30_000
    );
    this.diagnosticsCacheTtlMs = Math.max(
      0,
      Number.isFinite(config.diagnosticsCacheTtlMs) ? Number(config.diagnosticsCacheTtlMs) : 30_000
    );
    this.slowQueryMs = Math.max(100, config.slowQueryMs ?? 1000);
    this.username = config.username ?? 'default';
    this.password = config.password ?? '';
    this.database = config.database ?? 'default';
    this.metrics = config.metrics;
    this.logger = config.logger;
    this.client =
      config.client ??
      createClient({
        url: config.url,
        username: this.username,
        password: this.password,
        database: this.database,
        compression: { response: true, request: false },
      });
  }

  private observeOp(op: string, startMs: number, status: 'ok' | 'error'): number {
    const durMs = performance.now() - startMs;
    this.metrics
      ?.histogram(
        'prooftrace_storage_query_duration_seconds',
        'Storage backend operation duration in seconds',
        DEFAULT_QUERY_BUCKETS_SEC
      )
      .observe(durMs / 1000, { store: 'clickhouse', operation: op, status });
    return durMs;
  }

  private buildQueryTelemetry(op: string, projectId?: string): {
    queryId: string;
    logComment: string;
  } {
    const ctx = getRequestContext();
    const rawReq = (ctx?.requestId || 'bg').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    const cleanOp = op.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    const suffix = Math.random().toString(36).slice(2, 8);
    const queryId = `pt_${rawReq}_${cleanOp}_${suffix}`.slice(0, 120);
    const logComment = JSON.stringify({
      op,
      ...(projectId ? { project_id: projectId } : {}),
      ...(ctx?.requestId ? { request_id: ctx.requestId } : {}),
      ...(ctx?.traceId ? { trace_id: ctx.traceId } : {}),
      ...(ctx?.route ? { route: ctx.route } : {}),
    });
    return { queryId, logComment };
  }

  private async queryJsonRows<T>(
    op: string,
    projectId: string | undefined,
    params: {
      query: string;
      query_params?: Record<string, unknown>;
      clickhouse_settings?: Record<string, string | number | boolean | undefined>;
      format?: 'JSONCompact' | 'JSONEachRow';
    }
  ): Promise<T[]> {
    const start = performance.now();
    const { queryId, logComment } = this.buildQueryTelemetry(op, projectId);
    const format = params.format ?? 'JSONCompact';
    try {
      const res = await this.client.query({
        query: params.query,
        query_params: params.query_params,
        format,
        query_id: queryId,
        clickhouse_settings: {
          max_execution_time: this.queryTimeoutSec,
          max_rows_to_read: this.maxRowsToRead,
          max_memory_usage: this.maxMemoryUsage,
          ...(this.maxThreads > 0 ? { max_threads: this.maxThreads } : {}),
          log_comment: logComment,
          ...(params.clickhouse_settings ?? {}),
        },
      });
      const raw = await res.json<unknown>();
      const rows = unwrapClickHouseJsonRows<T>(raw);
      const durMs = this.observeOp(op, start, 'ok');
      if (durMs >= this.slowQueryMs) {
        this.logger?.warn('Slow ClickHouse query detected', {
          operation: op,
          project_id: projectId,
          query_id: queryId,
          duration_ms: Number(durMs.toFixed(2)),
          row_count: rows.length,
        });
      }
      return rows;
    } catch (err) {
      const durMs = this.observeOp(op, start, 'error');
      this.logger?.error('ClickHouse query failed', {
        operation: op,
        project_id: projectId,
        query_id: queryId,
        duration_ms: Number(durMs.toFixed(2)),
        err,
      });
      throw err;
    }
  }

  async init(): Promise<void> {
    await this.client.ping();

    const ddls = [
      `CREATE TABLE IF NOT EXISTS events (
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
      SETTINGS index_granularity = 8192`,

      `ALTER TABLE events ADD INDEX IF NOT EXISTS idx_event_time event_time TYPE minmax GRANULARITY 1`,

      `CREATE TABLE IF NOT EXISTS identity_mappings (
        project_id        LowCardinality(String),
        anonymous_id      String,
        canonical_user_id String,
        updated_at        DateTime64(3, 'UTC')
      )
      ENGINE = ReplacingMergeTree(updated_at)
      ORDER BY (project_id, anonymous_id)
      TTL toDateTime(updated_at) + INTERVAL 365 DAY`,

      `CREATE DICTIONARY IF NOT EXISTS identity_dict (
        project_id        String,
        anonymous_id      String,
        canonical_user_id String
      )
      PRIMARY KEY project_id, anonymous_id
      SOURCE(CLICKHOUSE(
        TABLE 'identity_mappings'
        DB '${escapeSqlLiteral(this.database)}'${
          this.username !== 'default' || this.password
            ? `\n        USER '${escapeSqlLiteral(this.username)}'\n        PASSWORD '${escapeSqlLiteral(this.password)}'`
            : ''
        }
      ))
      LIFETIME(MIN 30 MAX 60)
      LAYOUT(COMPLEX_KEY_HASHED())`,

      `CREATE TABLE IF NOT EXISTS sessions_agg (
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
      TTL session_date + INTERVAL 180 DAY`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS sessions_agg_mv TO sessions_agg AS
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
      GROUP BY project_id, session_date, session_id`,

      `CREATE TABLE IF NOT EXISTS replay_chunks_meta (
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
      TTL toDateTime(created_at) + INTERVAL 30 DAY`,

      `CREATE TABLE IF NOT EXISTS module_hourly_agg (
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
      TTL toDateTime(hour_bucket) + INTERVAL 180 DAY`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS module_hourly_agg_mv TO module_hourly_agg AS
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
      GROUP BY project_id, hour_bucket, brand, module_group, module_key, sub_module`,

      `CREATE TABLE IF NOT EXISTS error_issues_hourly_agg (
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
      TTL toDateTime(hour_bucket) + INTERVAL 180 DAY`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS error_issues_hourly_agg_mv TO error_issues_hourly_agg AS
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
      GROUP BY project_id, hour_bucket, error_fingerprint, release_version, brand, runtime_mode, module_key`,

      `CREATE TABLE IF NOT EXISTS api_hourly_agg (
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
      TTL toDateTime(hour_bucket) + INTERVAL 180 DAY`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS api_hourly_agg_mv TO api_hourly_agg AS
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
      GROUP BY project_id, hour_bucket, brand, runtime_mode, release_version, module_key, method, api_route`,

      `CREATE TABLE IF NOT EXISTS vitals_hourly_agg (
        project_id       LowCardinality(String),
        hour_bucket      DateTime('UTC'),
        brand            LowCardinality(String),
        runtime_mode     LowCardinality(String),
        release_version  LowCardinality(String),
        module_key       LowCardinality(String),
        device_type      LowCardinality(String),
        metric_name      LowCardinality(String),
        sample_count     SimpleAggregateFunction(sum, UInt64),
        good_count       SimpleAggregateFunction(sum, UInt64),
        ni_count         SimpleAggregateFunction(sum, UInt64),
        poor_count       SimpleAggregateFunction(sum, UInt64),
        value_tdigest    AggregateFunction(quantilesTDigest(0.5, 0.75, 0.9, 0.95), Float64)
      )
      ENGINE = AggregatingMergeTree
      PARTITION BY toYYYYMM(hour_bucket)
      ORDER BY (project_id, hour_bucket, metric_name, brand, runtime_mode, release_version, module_key, device_type)
      TTL toDateTime(hour_bucket) + INTERVAL 180 DAY`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS vitals_hourly_agg_mv TO vitals_hourly_agg AS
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
      GROUP BY project_id, hour_bucket, brand, runtime_mode, release_version, module_key, device_type, metric_name`,

      `CREATE TABLE IF NOT EXISTS security_hourly_agg (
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
      TTL toDateTime(hour_bucket) + INTERVAL 180 DAY`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS security_hourly_agg_mv TO security_hourly_agg AS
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
      GROUP BY project_id, hour_bucket, sec_category, event_name, sec_severity, sec_trust_tier, sec_fingerprint, target_host, api_route`,
    ];

    for (const query of ddls) {
      await this.client.command({ query });
    }
  }

  async insertEvents(
    events: NormalizedEvent[],
    options?: { asyncInsert?: boolean }
  ): Promise<void> {
    if (events.length === 0) return;

    const useAsync = options?.asyncInsert ?? this.defaultAsyncInsert;
    const rows = events.map((e) => ({
      project_id: e.project_id,
      event_time: toClickHouseDateTime(e.event_time),
      client_ts: e.client_ts,
      ingested_at: toClickHouseDateTime(e.ingested_at),
      event_id: ensureClickHouseUuid(e.event_id),
      seq_id: e.seq_id,
      event_type: e.event_type,
      event_name: e.event_name,
      session_id: e.session_id,
      tab_id: e.tab_id,
      anonymous_id: e.anonymous_id,
      user_id: e.user_id,
      url: e.url,
      url_path: e.url_path,
      referrer_domain: e.referrer_domain,
      utm_source: e.utm_source,
      utm_medium: e.utm_medium,
      utm_campaign: e.utm_campaign,
      country: e.country,
      region: e.region,
      device_type: e.device_type,
      os_name: e.os_name,
      browser_name: e.browser_name,
      release_version: e.release_version,
      active_duration_ms: e.active_duration_ms,
      max_scroll_pct: e.max_scroll_pct,
      http_status: e.http_status,
      net_duration_ms: e.net_duration_ms,
      trace_id: e.trace_id,
      error_fingerprint: e.error_fingerprint,
      error_message: e.error_message,
      props_str: e.props_str,
      props_num: e.props_num,
    }));

    const start = performance.now();
    try {
      await this.client.insert({
        table: 'events',
        values: rows,
        format: 'JSONEachRow',
        clickhouse_settings: useAsync
          ? {
              async_insert: 1,
              wait_for_async_insert: 0,
              async_insert_busy_timeout_ms: this.asyncInsertBusyTimeoutMs,
            }
          : { async_insert: 0 },
      });
      this.observeOp('insert_events', start, 'ok');
      const touchedProjects = new Set<string>();
      for (const ev of events) touchedProjects.add(ev.project_id);
      for (const pid of touchedProjects) this.invalidateAnalyticsCache(pid);
    } catch (err) {
      this.observeOp('insert_events', start, 'error');
      throw err;
    }
  }

  async upsertIdentityMappings(mappings: IdentityMapping[]): Promise<void> {
    if (mappings.length === 0) return;
    const start = performance.now();
    try {
      await this.client.insert({
        table: 'identity_mappings',
        values: mappings.map((m) => ({
          project_id: m.project_id,
          anonymous_id: m.anonymous_id,
          canonical_user_id: m.canonical_user_id,
          updated_at: toClickHouseDateTime(m.updated_at),
        })),
        format: 'JSONEachRow',
        clickhouse_settings: this.defaultAsyncInsert
          ? {
              async_insert: 1,
              wait_for_async_insert: 0,
              async_insert_busy_timeout_ms: this.asyncInsertBusyTimeoutMs,
            }
          : { async_insert: 0 },
      });
      this.observeOp('upsert_identities', start, 'ok');
      const touchedProjects = new Set<string>();
      for (const m of mappings) touchedProjects.add(m.project_id);
      for (const pid of touchedProjects) this.invalidateAnalyticsCache(pid);
    } catch (err) {
      this.observeOp('upsert_identities', start, 'error');
      throw err;
    }
  }

  async insertReplayChunkMeta(meta: ReplayChunkMeta): Promise<void> {
    const start = performance.now();
    const useAsync = this.defaultAsyncInsert || this.replayMetaAsyncInsert;
    try {
      await this.client.insert({
        table: 'replay_chunks_meta',
        values: [
          {
            project_id: meta.project_id,
            session_id: meta.session_id,
            tab_id: meta.tab_id,
            chunk_index: meta.chunk_index,
            start_client_ts: meta.start_client_ts,
            end_client_ts: meta.end_client_ts,
            has_full_snapshot: meta.has_full_snapshot ? 1 : 0,
            events_count: meta.events_count,
            byte_size: meta.byte_size,
            object_key: meta.object_key,
            created_at: toClickHouseDateTime(meta.created_at),
          },
        ],
        format: 'JSONEachRow',
        clickhouse_settings: useAsync
          ? {
              async_insert: 1,
              wait_for_async_insert: 0,
              // Disable ClickHouse 24.2+ adaptive busy timeout (which defaults min_ms=50ms and flushes
              // 1-row replay chunks individually) so replay_chunks_meta honors the full batching window.
              async_insert_use_adaptive_busy_timeout: 0,
              async_insert_busy_timeout_ms: this.replayMetaAsyncTimeoutMs,
              async_insert_max_data_size: '10485760',
            }
          : { async_insert: 0 },
      });
      this.observeOp('insert_replay_meta', start, 'ok');
    } catch (err) {
      this.observeOp('insert_replay_meta', start, 'error');
      throw err;
    }
  }

  async getOverviewMetrics(
    projectId: string,
    fromTsMs: number,
    toTsMs: number
  ): Promise<OverviewMetrics> {
    const fromIso = toClickHouseDateTime(new Date(fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(toTsMs).toISOString());

    const [kpiRows, seriesRows, topCustomRows, topErrRows, replayRows] = await Promise.all([
      this.queryJsonRows<Record<string, string | number>>('overview_kpi', projectId, {
        query: `
          SELECT
            count() AS total_events,
            countIf(event_type = '$pageview') AS total_pageviews,
            countIf(event_type = 'custom') AS total_custom_events,
            countIf(event_type = '$error') AS total_errors,
            countIf(event_type = '$network' AND http_status >= 400) AS total_api_errors,
            uniqExact(
              coalesce(
                nullIf(user_id, ''),
                nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
                anonymous_id
              )
            ) AS unique_actors,
            uniqExact(session_id) AS total_sessions,
            ifNull(avgIf(active_duration_ms, active_duration_ms > 0), 0) AS avg_active_duration_ms
          FROM events
          PREWHERE project_id = {projectId:String}
            AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
            AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
            AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
            AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
        `,
        query_params: { projectId, fromIso, toIso },
      }),
      this.queryJsonRows<Record<string, string | number>>('overview_series', projectId, {
        query: `
          SELECT
            formatDateTime(toStartOfHour(event_time), '%Y-%m-%dT%H:00:00Z') AS bucket,
            countIf(event_type = '$pageview') AS pageviews,
            countIf(event_type = 'custom') AS custom_events,
            countIf(event_type = '$error' OR (event_type = '$network' AND http_status >= 400)) AS errors
          FROM events
          PREWHERE project_id = {projectId:String}
            AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
            AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
            AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
            AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
          GROUP BY bucket
          ORDER BY bucket ASC
        `,
        query_params: { projectId, fromIso, toIso },
      }),
      this.queryJsonRows<Record<string, string | number>>('overview_top_custom', projectId, {
        query: `
          SELECT
            event_name,
            count() AS count,
            uniqExact(
              coalesce(
                nullIf(user_id, ''),
                nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
                anonymous_id
              )
            ) AS unique_actors
          FROM events
          PREWHERE project_id = {projectId:String}
            AND event_type = 'custom'
            AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
            AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
            AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
            AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
          GROUP BY event_name
          ORDER BY count DESC
          LIMIT 10
        `,
        query_params: { projectId, fromIso, toIso },
      }),
      this.queryJsonRows<Record<string, string | number>>('overview_top_errors', projectId, {
        query: `
          SELECT
            error_fingerprint,
            any(error_message) AS error_message,
            count() AS count,
            uniqExact(session_id) AS affected_sessions
          FROM events
          PREWHERE project_id = {projectId:String}
            AND (event_type = '$error' OR (event_type = '$network' AND http_status >= 400))
            AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
            AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
            AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
            AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
          GROUP BY error_fingerprint
          ORDER BY count DESC
          LIMIT 10
        `,
        query_params: { projectId, fromIso, toIso },
      }),
      this.queryJsonRows<{ sessions_with_replay: string | number }>(
        'overview_replay_count',
        projectId,
        {
          query: `
            SELECT uniqExact(session_id) AS sessions_with_replay
            FROM replay_chunks_meta
            WHERE project_id = {projectId:String}
              AND has_full_snapshot = 1
              AND created_at >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
              AND created_at <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
          `,
          query_params: { projectId, fromIso, toIso },
        }
      ),
    ]);

    const kpi = kpiRows[0] ?? {};

    return {
      total_events: Number(kpi.total_events ?? 0),
      total_pageviews: Number(kpi.total_pageviews ?? 0),
      total_custom_events: Number(kpi.total_custom_events ?? 0),
      total_errors: Number(kpi.total_errors ?? 0),
      total_api_errors: Number(kpi.total_api_errors ?? 0),
      unique_actors: Number(kpi.unique_actors ?? 0),
      total_sessions: Number(kpi.total_sessions ?? 0),
      sessions_with_replay: Number(replayRows[0]?.sessions_with_replay ?? 0),
      avg_active_duration_ms: Math.round(Number(kpi.avg_active_duration_ms ?? 0)),
      timeseries: seriesRows.map((r) => ({
        bucket: String(r.bucket),
        pageviews: Number(r.pageviews),
        custom_events: Number(r.custom_events),
        errors: Number(r.errors),
      })),
      top_custom_events: topCustomRows.map((r) => ({
        event_name: String(r.event_name),
        count: Number(r.count),
        unique_actors: Number(r.unique_actors),
      })),
      top_errors: topErrRows.map((r) => ({
        error_fingerprint: String(r.error_fingerprint || 'unknown'),
        error_message: String(r.error_message || 'Unknown error'),
        count: Number(r.count),
        affected_sessions: Number(r.affected_sessions),
      })),
    };
  }

  async listSessions(filter: SessionFilter): Promise<SessionSummary[]> {
    const page = await this.listSessionsPage(filter);
    return page.sessions;
  }

  async listSessionsPage(filter: SessionFilter): Promise<SessionListPage> {
    const limit = Math.min(Math.max(1, filter.limit ?? 50), 201);
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    const fromMs = filter.fromTsMs ?? Date.now() - 7 * 86_400_000;
    const toMs = filter.toTsMs ?? Date.now() + 60_000;
    const fromDate = new Date(fromMs).toISOString().slice(0, 10);
    const toDate = new Date(toMs).toISOString().slice(0, 10);
    const fromIso = toClickHouseDateTime(new Date(fromMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(toMs).toISOString());
    const havingClauses: string[] = [
      `end_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')`,
      `start_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')`,
    ];
    const eventFilterClauses: string[] = [];
    const baseParams: Record<string, unknown> = {
      projectId: filter.projectId,
      fromDate,
      toDate,
      fromIso,
      toIso,
    };

    if (filter.eventName) {
      havingClauses.push(`has(triggered_events, {eventName:String})`);
      baseParams.eventName = filter.eventName;
    }
    if (filter.hasErrors) {
      havingClauses.push(`(js_error_count > 0 OR api_error_count > 0)`);
    }
    if (filter.hasReplay) {
      havingClauses.push(`(replay_chunk_count > 0 AND replay_has_full_snapshot > 0)`);
    }
    if (filter.meaningfulReplay) {
      havingClauses.push(`(
        replay_chunk_count > 0
        AND replay_has_full_snapshot > 0
        AND device_type != 'bot'
        AND (
          js_error_count > 0
          OR api_error_count > 0
          OR custom_event_count > 0
          OR pv_count >= 2
          OR (total_active_ms >= 5000 AND replay_events_count >= 10 AND replay_duration_ms >= 3000)
        )
        AND NOT (
          js_error_count = 0
          AND api_error_count = 0
          AND custom_event_count = 0
          AND replay_duration_ms >= 300000
          AND total_active_ms < 10000
        )
      )`);
    }
    if (filter.actorQuery) {
      havingClauses.push(
        `(positionCaseInsensitive(resolved_actor_id, {actorQuery:String}) > 0 OR positionCaseInsensitive(user_id, {actorQuery:String}) > 0 OR positionCaseInsensitive(anonymous_id, {actorQuery:String}) > 0 OR positionCaseInsensitive(session_id, {actorQuery:String}) > 0)`
      );
      baseParams.actorQuery = filter.actorQuery;
    }
    if (filter.urlPath?.trim()) {
      eventFilterClauses.push(`positionCaseInsensitive(url_path, {urlPath:String}) > 0`);
      baseParams.urlPath = filter.urlPath.trim();
    }
    if (filter.brand?.trim()) {
      eventFilterClauses.push(`props_str['brand'] = {brand:String}`);
      baseParams.brand = filter.brand.trim();
    }
    if (filter.runtimeMode?.trim()) {
      eventFilterClauses.push(`props_str['runtime_mode'] = {runtimeMode:String}`);
      baseParams.runtimeMode = filter.runtimeMode.trim();
    }

    const eventSubquerySql =
      eventFilterClauses.length > 0
        ? `AND s.session_id IN (
            SELECT DISTINCT session_id
            FROM events
            PREWHERE project_id = {projectId:String}
              AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
              AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
              AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
              AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
            WHERE ${eventFilterClauses.join(' AND ')}
          )`
        : '';

    const orderBySql =
      filter.sortBy === 'active_ms'
        ? 'ORDER BY total_active_ms DESC, start_time DESC'
        : filter.sortBy === 'errors'
          ? 'ORDER BY (js_error_count + api_error_count) DESC, start_time DESC'
          : 'ORDER BY start_time DESC';

    const havingSql = havingClauses.length > 0 ? `HAVING ${havingClauses.join(' AND ')}` : '';
    const innerQuery = `
      SELECT
        s.project_id AS project_id,
        s.session_id AS session_id,
        any(s.anonymous_id) AS anonymous_id,
        max(s.user_id) AS user_id,
        coalesce(
          nullIf(max(s.user_id), ''),
          nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (s.project_id, any(s.anonymous_id)), ''), ''),
          any(s.anonymous_id)
        ) AS resolved_actor_id,
        min(s.start_time) AS start_time,
        max(s.end_time) AS end_time,
        argMinMerge(s.entry_path) AS entry_path,
        argMaxMerge(s.exit_path) AS exit_path,
        any(s.country) AS country,
        any(s.device_type) AS device_type,
        any(s.browser_name) AS browser_name,
        sum(s.pv_count) AS pv_count,
        sum(s.custom_event_count) AS custom_event_count,
        sum(s.js_error_count) AS js_error_count,
        sum(s.api_error_count) AS api_error_count,
        sum(s.total_active_ms) AS total_active_ms,
        groupUniqArrayMerge(100)(s.triggered_events) AS triggered_events,
        ifNull(any(r.chunk_count), 0) AS replay_chunk_count,
        ifNull(any(r.has_full_snapshot), 0) AS replay_has_full_snapshot,
        ifNull(any(r.replay_events_count), 0) AS replay_events_count,
        ifNull(any(r.replay_byte_size), 0) AS replay_byte_size,
        ifNull(any(r.replay_duration_ms), 0) AS replay_duration_ms
      FROM sessions_agg AS s
      LEFT JOIN (
        SELECT
          session_id,
          uniqExact(tuple(tab_id, chunk_index)) AS chunk_count,
          max(has_full_snapshot) AS has_full_snapshot,
          sum(events_count) AS replay_events_count,
          sum(byte_size) AS replay_byte_size,
          greatest(0, max(end_client_ts) - min(start_client_ts)) AS replay_duration_ms
        FROM replay_chunks_meta
        WHERE project_id = {projectId:String}
          AND created_at >= toDateTime({fromDate:String}) - INTERVAL 1 DAY
        GROUP BY session_id
      ) AS r ON s.session_id = r.session_id
      WHERE s.project_id = {projectId:String}
        AND s.session_date >= toDate({fromDate:String})
        AND s.session_date <= toDate({toDate:String})
        ${eventSubquerySql}
      GROUP BY s.project_id, s.session_id
      ${havingSql}
    `;

    const rows = await this.queryJsonRows<Record<string, unknown>>(
      'list_sessions',
      filter.projectId,
      {
        query: `
          SELECT
            project_id,
            session_id,
            anonymous_id,
            user_id,
            resolved_actor_id,
            start_time,
            end_time,
            entry_path,
            exit_path,
            country,
            device_type,
            browser_name,
            pv_count,
            custom_event_count,
            js_error_count,
            api_error_count,
            total_active_ms,
            triggered_events,
            replay_chunk_count,
            replay_has_full_snapshot,
            replay_events_count,
            replay_byte_size,
            replay_duration_ms,
            count() OVER () AS total_count
          FROM (
            ${innerQuery}
          )
          ${orderBySql}
          LIMIT {limit:UInt32}
          OFFSET {offset:UInt32}
        `,
        query_params: {
          ...baseParams,
          limit,
          offset,
        },
      }
    );

    const sessions = rows.map((r) => this.mapSessionRow(r));
    let total: number;
    if (rows.length > 0) {
      const rawTotal = rows[0]?.total_count;
      total =
        rawTotal !== undefined && rawTotal !== null && Number.isFinite(Number(rawTotal))
          ? Number(rawTotal)
          : offset + sessions.length;
    } else if (offset > 0) {
      const countRows = await this.queryJsonRows<{ total_count: string | number }>(
        'list_sessions_count',
        filter.projectId,
        {
          query: `
            SELECT count() AS total_count
            FROM (
              ${innerQuery}
            )
          `,
          query_params: baseParams,
        }
      );
      const rawTotal = countRows[0]?.total_count;
      total =
        rawTotal !== undefined && rawTotal !== null && Number.isFinite(Number(rawTotal))
          ? Number(rawTotal)
          : 0;
    } else {
      total = 0;
    }

    return {
      sessions,
      total,
      has_more: offset + sessions.length < total,
    };
  }

  private mapSessionRow(r: Record<string, unknown>): SessionSummary {
    const replayChunkCount = Number(r.replay_chunk_count ?? 0);
    const replayPlayable =
      replayChunkCount > 0 &&
      (r.replay_has_full_snapshot === undefined ? true : Number(r.replay_has_full_snapshot) > 0);
    return {
      project_id: String(r.project_id),
      session_id: String(r.session_id),
      anonymous_id: String(r.anonymous_id),
      user_id: String(r.user_id ?? ''),
      resolved_actor_id: String(r.resolved_actor_id),
      start_time: parseClickHouseUtcIso(r.start_time),
      end_time: parseClickHouseUtcIso(r.end_time),
      entry_path: String(r.entry_path || '/'),
      exit_path: String(r.exit_path || '/'),
      country: String(r.country || ''),
      device_type: String(r.device_type || 'desktop'),
      browser_name: String(r.browser_name || 'Unknown'),
      pv_count: Number(r.pv_count ?? 0),
      custom_event_count: Number(r.custom_event_count ?? 0),
      js_error_count: Number(r.js_error_count ?? 0),
      api_error_count: Number(r.api_error_count ?? 0),
      total_active_ms: Number(r.total_active_ms ?? 0),
      triggered_events: Array.isArray(r.triggered_events) ? r.triggered_events.map(String) : [],
      has_replay: replayPlayable,
      replay_chunk_count: replayChunkCount,
      replay_playable: replayPlayable,
      replay_events_count: Number(r.replay_events_count ?? 0),
      replay_byte_size: Number(r.replay_byte_size ?? 0),
      replay_duration_ms: Number(r.replay_duration_ms ?? 0),
    };
  }

  async getSessionTimeline(projectId: string, sessionId: string): Promise<TimelineEvent[]> {
    const rows = await this.queryJsonRows<Record<string, unknown>>(
      'session_timeline',
      projectId,
      {
        query: `
          WITH replay_base AS (
            SELECT session_id, tab_id, min(start_client_ts) AS replay_start_ts
            FROM replay_chunks_meta
            WHERE project_id = {projectId:String} AND session_id = {sessionId:String}
            GROUP BY session_id, tab_id
          )
          SELECT
            e.*,
            coalesce(
              nullIf(e.user_id, ''),
              nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (e.project_id, e.anonymous_id), ''), ''),
              e.anonymous_id
            ) AS resolved_actor_id,
            ifNull(r.replay_start_ts, 0) AS replay_start_ts
          FROM events AS e
          LEFT JOIN replay_base AS r ON e.session_id = r.session_id AND e.tab_id = r.tab_id
          WHERE e.project_id = {projectId:String}
            AND e.session_id = {sessionId:String}
          ORDER BY e.client_ts ASC, e.seq_id ASC
        `,
        query_params: { projectId, sessionId },
      }
    );

    return rows.map((row) => this.mapTimelineRow(row));
  }

  async getActorTimeline(
    projectId: string,
    actorId: string,
    fromTsMs = Date.now() - 30 * 86_400_000
  ): Promise<TimelineEvent[]> {
    const fromIso = toClickHouseDateTime(new Date(fromTsMs).toISOString());
    const rows = await this.queryJsonRows<Record<string, unknown>>('actor_timeline', projectId, {
      query: `
        WITH replay_base AS (
          SELECT session_id, tab_id, min(start_client_ts) AS replay_start_ts
          FROM replay_chunks_meta
          WHERE project_id = {projectId:String}
            AND created_at >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC') - INTERVAL 1 DAY
          GROUP BY session_id, tab_id
        ),
        actor_events AS (
          SELECT
            *,
            coalesce(
              nullIf(user_id, ''),
              nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
              anonymous_id
            ) AS resolved_actor_id
          FROM events
          PREWHERE project_id = {projectId:String}
            AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
            AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
          WHERE coalesce(
              nullIf(user_id, ''),
              nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
              anonymous_id
            ) = {actorId:String}
          ORDER BY client_ts ASC, seq_id ASC
          LIMIT 2000
        )
        SELECT
          e.*,
          ifNull(r.replay_start_ts, 0) AS replay_start_ts
        FROM actor_events AS e
        LEFT JOIN replay_base AS r ON e.session_id = r.session_id AND e.tab_id = r.tab_id
        ORDER BY e.client_ts ASC, e.seq_id ASC
      `,
      query_params: { projectId, actorId, fromIso },
    });

    return rows.map((row) => this.mapTimelineRow(row));
  }

  private buildFunnelStepConditions(
    req: FunnelRequest,
    params: Record<string, unknown>
  ): string[] {
    return req.steps.map((s, idx) => {
      const parts: string[] = [`event_type = {st_${idx}:String}`];
      params[`st_${idx}`] = s.event_type;
      if (s.event_name) {
        parts.push(`event_name = {sn_${idx}:String}`);
        params[`sn_${idx}`] = s.event_name;
      }
      if (s.url_path) {
        parts.push(`url_path = {sp_${idx}:String}`);
        params[`sp_${idx}`] = s.url_path;
      }
      if (s.url_path_prefix) {
        parts.push(`startsWith(url_path, {spp_${idx}:String})`);
        params[`spp_${idx}`] = s.url_path_prefix;
      }
      if (s.prop_filters && s.prop_filters.length > 0) {
        s.prop_filters.forEach((pf, fi) => {
          const pk = `pk_${idx}_${fi}`;
          const pv = `pv_${idx}_${fi}`;
          params[pk] = pf.key;
          params[pv] = pf.value;
          if (pf.op === 'neq') {
            parts.push(`props_str[{${pk}:String}] != {${pv}:String}`);
          } else if (pf.op === 'contains') {
            parts.push(`positionCaseInsensitive(props_str[{${pk}:String}], {${pv}:String}) > 0`);
          } else {
            parts.push(`props_str[{${pk}:String}] = {${pv}:String}`);
          }
        });
      }
      return `(${parts.join(' AND ')})`;
    });
  }

  private buildFunnelGlobalClauses(
    req: FunnelRequest,
    params: Record<string, unknown>
  ): string {
    const clauses: string[] = [];
    if (req.brand?.trim()) {
      params.funnelBrand = req.brand.trim();
      clauses.push(`AND props_str['brand'] = {funnelBrand:String}`);
    }
    if (req.runtime_mode?.trim()) {
      params.funnelRuntimeMode = req.runtime_mode.trim();
      clauses.push(`AND props_str['runtime_mode'] = {funnelRuntimeMode:String}`);
    }
    return clauses.join('\n                ');
  }

  async runFunnel(req: FunnelRequest): Promise<FunnelResult> {
    if (req.steps.length === 0) {
      return { steps: [], window_seconds: req.window_seconds };
    }

    const fromIso = toClickHouseDateTime(new Date(req.from_ts_ms).toISOString());
    const toIso = toClickHouseDateTime(new Date(req.to_ts_ms).toISOString());
    const stepEventTypes = Array.from(new Set(req.steps.map((s) => s.event_type)));
    const needsProps = req.steps.some((s) => (s.prop_filters?.length ?? 0) > 0);
    const params: Record<string, unknown> = {
      projectId: req.project_id,
      fromIso,
      toIso,
      stepEventTypes,
      windowSeconds: Math.max(1, Math.floor(req.window_seconds)),
    };

    const stepConds = this.buildFunnelStepConditions(req, params);
    const globalWhere = this.buildFunnelGlobalClauses(req, params);
    const propsSelect = needsProps ? ',\n                props_str' : '';

    const rows = await this.queryJsonRows<{ step: number | string; actors_reached: number | string }>(
      'run_funnel',
      req.project_id,
      {
        query: `
          WITH actor_steps AS (
            SELECT
              actor_id,
              windowFunnel({windowSeconds:UInt64})(
                toDateTime(event_time),
                ${stepConds.join(',\n              ')}
              ) AS max_step
            FROM (
              SELECT
                event_time,
                event_type,
                event_name,
                url_path${propsSelect},
                coalesce(
                  nullIf(user_id, ''),
                  nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
                  anonymous_id
                ) AS actor_id
              FROM events
              PREWHERE project_id = {projectId:String}
                AND event_type IN ({stepEventTypes:Array(String)})
                AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
                AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
                AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
                AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
              WHERE 1 = 1
                ${globalWhere}
            )
            GROUP BY actor_id
          )
          SELECT
            level AS step,
            count() AS actors_reached
          FROM actor_steps
          ARRAY JOIN range(1, max_step + 1) AS level
          GROUP BY level
          ORDER BY level ASC
        `,
        query_params: params,
      }
    );

    const countsByStep = new Map<number, number>();
    for (const r of rows) {
      countsByStep.set(Number(r.step), Number(r.actors_reached));
    }

    const firstCount = countsByStep.get(1) ?? 0;
    const hasDropoffs =
      firstCount > 0 &&
      req.steps.length > 1 &&
      (countsByStep.get(req.steps.length) ?? 0) < firstCount;

    const dropoffErrorsByStep = new Map<number, FunnelDropoffError[]>();
    if (hasDropoffs) {
      try {
        const errRows = await this.queryJsonRows<{
          step: number | string;
          event_type: string;
          event_name: string;
          message: string;
          affected_actors: number | string;
        }>('run_funnel_dropoff_errors', req.project_id, {
          query: `
            WITH actor_steps AS (
              SELECT
                actor_id,
                windowFunnel({windowSeconds:UInt64})(
                  toDateTime(event_time),
                  ${stepConds.join(',\n                ')}
                ) AS max_step
              FROM (
                SELECT
                  event_time,
                  event_type,
                  event_name,
                  url_path${propsSelect},
                  coalesce(
                    nullIf(user_id, ''),
                    nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
                    anonymous_id
                  ) AS actor_id
                FROM events
                PREWHERE project_id = {projectId:String}
                  AND event_type IN ({stepEventTypes:Array(String)})
                  AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
                  AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
                  AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
                  AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
                WHERE 1 = 1
                  ${globalWhere}
              )
              GROUP BY actor_id
              HAVING max_step > 0 AND max_step < {totalSteps:UInt32}
            )
            SELECT
              a.max_step AS step,
              e.event_type AS event_type,
              any(e.event_name) AS event_name,
              any(if(e.error_message != '', e.error_message, e.event_name)) AS message,
              uniqExact(a.actor_id) AS affected_actors
            FROM (
              SELECT
                event_type,
                event_name,
                error_fingerprint,
                error_message,
                coalesce(
                  nullIf(user_id, ''),
                  nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
                  anonymous_id
                ) AS actor_id
              FROM events
              PREWHERE project_id = {projectId:String}
                AND event_type IN ('$error', '$network')
                AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
                AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
                AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
                AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
                AND (
                  event_type = '$error'
                  OR (event_type = '$network' AND (http_status >= 400 OR (http_status = 0 AND event_name = '$api_error')))
                )
              WHERE 1 = 1
                ${globalWhere}
            ) AS e
            INNER JOIN actor_steps AS a ON e.actor_id = a.actor_id
            GROUP BY a.max_step, e.event_type, if(e.error_fingerprint != '', e.error_fingerprint, e.event_name)
            ORDER BY a.max_step ASC, affected_actors DESC
          `,
          query_params: { ...params, totalSteps: req.steps.length },
        });

        for (const r of errRows) {
          const stepNum = Number(r.step);
          const list = dropoffErrorsByStep.get(stepNum) ?? [];
          if (list.length < 5) {
            list.push({
              event_type: String(r.event_type),
              event_name: String(r.event_name),
              message: String(r.message || r.event_name),
              affected_actors: Number(r.affected_actors),
            });
            dropoffErrorsByStep.set(stepNum, list);
          }
        }
      } catch (err) {
        this.logger?.warn('ClickHouse funnel drop-off error attribution skipped', {
          project_id: req.project_id,
          err,
        });
      }
    }

    const steps: FunnelStepResult[] = req.steps.map((s, i) => {
      const stepNum = i + 1;
      const reached = countsByStep.get(stepNum) ?? 0;
      const prev = stepNum === 1 ? reached : (countsByStep.get(stepNum - 1) ?? 0);
      return {
        step: stepNum,
        label: s.label || s.event_name || s.url_path || s.url_path_prefix || s.event_type,
        actors_reached: reached,
        conversion_from_start_pct:
          firstCount > 0 ? Number(((reached / firstCount) * 100).toFixed(2)) : 0,
        conversion_from_prev_pct:
          prev > 0 ? Number(((reached / prev) * 100).toFixed(2)) : stepNum === 1 ? 100 : 0,
        dropoff_errors: dropoffErrorsByStep.get(stepNum) ?? [],
      };
    });

    return { steps, window_seconds: req.window_seconds };
  }

  async getFunnelStepSessions(req: FunnelStepSessionsRequest): Promise<FunnelStepSessionsResult> {
    const limit = Math.max(1, Math.min(50, req.limit ?? 15));
    if (
      req.steps.length === 0 ||
      req.step_index < 1 ||
      req.step_index > req.steps.length ||
      (req.outcome === 'dropped' && req.step_index < 2)
    ) {
      return {
        step_index: req.step_index,
        outcome: req.outcome,
        total_actors: 0,
        sessions: [],
      };
    }

    const fromIso = toClickHouseDateTime(new Date(req.from_ts_ms).toISOString());
    const toIso = toClickHouseDateTime(new Date(req.to_ts_ms).toISOString());
    const fromDate = new Date(req.from_ts_ms).toISOString().slice(0, 10);
    const toDate = new Date(req.to_ts_ms).toISOString().slice(0, 10);
    const targetStep = req.outcome === 'dropped' ? req.step_index - 1 : req.step_index;
    const comparator = req.outcome === 'dropped' ? '=' : '>=';

    const stepEventTypes = Array.from(new Set(req.steps.map((s) => s.event_type)));
    const needsProps = req.steps.some((s) => (s.prop_filters?.length ?? 0) > 0);
    const params: Record<string, unknown> = {
      projectId: req.project_id,
      fromIso,
      toIso,
      stepEventTypes,
      windowSeconds: Math.max(1, Math.floor(req.window_seconds)),
      targetStep,
      limit,
    };
    const stepConds = this.buildFunnelStepConditions(req, params);
    const globalWhere = this.buildFunnelGlobalClauses(req, params);
    const propsSelect = needsProps ? ',\n            props_str' : '';

    const matchedRows = await this.queryJsonRows<{
      session_id: string;
      total_actors: number | string;
    }>('funnel_step_sessions_ids', req.project_id, {
      query: `
        WITH base_events AS (
          SELECT
            event_time,
            event_type,
            event_name,
            url_path,
            session_id${propsSelect},
            coalesce(
              nullIf(user_id, ''),
              nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
              anonymous_id
            ) AS actor_id
          FROM events
          PREWHERE project_id = {projectId:String}
            AND event_type IN ({stepEventTypes:Array(String)})
            AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
            AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
            AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
            AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
          WHERE 1 = 1
            ${globalWhere}
        ),
        matched_actors AS (
          SELECT
            actor_id,
            argMax(session_id, event_time) AS latest_session_id,
            max(event_time) AS latest_event_time
          FROM base_events
          GROUP BY actor_id
          HAVING windowFunnel({windowSeconds:UInt64})(
            toDateTime(event_time),
            ${stepConds.join(',\n            ')}
          ) ${comparator} {targetStep:UInt32}
        )
        SELECT
          latest_session_id AS session_id,
          count() OVER () AS total_actors
        FROM matched_actors
        WHERE latest_session_id != ''
        ORDER BY latest_event_time DESC
        LIMIT {limit:UInt32}
      `,
      query_params: params,
    });

    if (matchedRows.length === 0) {
      return {
        step_index: req.step_index,
        outcome: req.outcome,
        total_actors: 0,
        sessions: [],
      };
    }

    const totalActors = Number(matchedRows[0]?.total_actors ?? matchedRows.length);
    const orderedSessionIds = Array.from(new Set(matchedRows.map((r) => String(r.session_id))));

    const sessionRows = await this.queryJsonRows<Record<string, unknown>>(
      'funnel_step_sessions_hydrate',
      req.project_id,
      {
        query: `
          SELECT
            s.project_id AS project_id,
            s.session_id AS session_id,
            any(s.anonymous_id) AS anonymous_id,
            max(s.user_id) AS user_id,
            coalesce(
              nullIf(max(s.user_id), ''),
              nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (s.project_id, any(s.anonymous_id)), ''), ''),
              any(s.anonymous_id)
            ) AS resolved_actor_id,
            min(s.start_time) AS start_time,
            max(s.end_time) AS end_time,
            argMinMerge(s.entry_path) AS entry_path,
            argMaxMerge(s.exit_path) AS exit_path,
            any(s.country) AS country,
            any(s.device_type) AS device_type,
            any(s.browser_name) AS browser_name,
            sum(s.pv_count) AS pv_count,
            sum(s.custom_event_count) AS custom_event_count,
            sum(s.js_error_count) AS js_error_count,
            sum(s.api_error_count) AS api_error_count,
            sum(s.total_active_ms) AS total_active_ms,
            groupUniqArrayMerge(100)(s.triggered_events) AS triggered_events,
            ifNull(any(r.chunk_count), 0) AS replay_chunk_count,
            ifNull(any(r.has_full_snapshot), 0) AS replay_has_full_snapshot,
            ifNull(any(r.replay_events_count), 0) AS replay_events_count,
            ifNull(any(r.replay_byte_size), 0) AS replay_byte_size,
            ifNull(any(r.replay_duration_ms), 0) AS replay_duration_ms
          FROM sessions_agg AS s
          LEFT JOIN (
            SELECT
              session_id,
              uniqExact(tuple(tab_id, chunk_index)) AS chunk_count,
              max(has_full_snapshot) AS has_full_snapshot,
              sum(events_count) AS replay_events_count,
              sum(byte_size) AS replay_byte_size,
              greatest(0, max(end_client_ts) - min(start_client_ts)) AS replay_duration_ms
            FROM replay_chunks_meta
            WHERE project_id = {projectId:String}
              AND has({sessionIds:Array(String)}, session_id)
            GROUP BY session_id
          ) AS r ON s.session_id = r.session_id
          WHERE s.project_id = {projectId:String}
            AND s.session_date >= toDate({fromDate:String}) - INTERVAL 1 DAY
            AND s.session_date <= toDate({toDate:String}) + INTERVAL 1 DAY
            AND has({sessionIds:Array(String)}, s.session_id)
          GROUP BY s.project_id, s.session_id
        `,
        query_params: {
          projectId: req.project_id,
          fromDate,
          toDate,
          sessionIds: orderedSessionIds,
        },
      }
    );

    const byId = new Map(sessionRows.map((r) => [String(r.session_id), this.mapSessionRow(r)]));
    const sessions = orderedSessionIds
      .map((sid) => byId.get(sid))
      .filter((s): s is SessionSummary => Boolean(s));

    return {
      step_index: req.step_index,
      outcome: req.outcome,
      total_actors: totalActors,
      sessions,
    };
  }

  async listReplayChunks(
    projectId: string,
    sessionId: string,
    tabId?: string
  ): Promise<ReplayChunkMeta[]> {
    const rows = await this.queryJsonRows<Record<string, unknown>>('list_replay_chunks', projectId, {
      query: `
        SELECT *
        FROM replay_chunks_meta FINAL
        WHERE project_id = {projectId:String}
          AND session_id = {sessionId:String}
          ${tabId ? 'AND tab_id = {tabId:String}' : ''}
        ORDER BY tab_id ASC, chunk_index ASC
      `,
      query_params: { projectId, sessionId, ...(tabId ? { tabId } : {}) },
    });

    return rows.map((r) => this.mapReplayChunkRow(r));
  }

  private async listReplayChunksForSessions(
    projectId: string,
    sessionIds: string[]
  ): Promise<ReplayChunkMeta[]> {
    if (sessionIds.length === 0) return [];
    const rows = await this.queryJsonRows<Record<string, unknown>>(
      'list_replay_chunks_batch',
      projectId,
      {
        query: `
          SELECT *
          FROM replay_chunks_meta FINAL
          WHERE project_id = {projectId:String}
            AND has({sessionIds:Array(String)}, session_id)
          ORDER BY session_id ASC, tab_id ASC, chunk_index ASC
        `,
        query_params: { projectId, sessionIds },
      }
    );
    return rows.map((r) => this.mapReplayChunkRow(r));
  }

  private mapReplayChunkRow(r: Record<string, unknown>): ReplayChunkMeta {
    return {
      project_id: String(r.project_id),
      session_id: String(r.session_id),
      tab_id: String(r.tab_id),
      chunk_index: Number(r.chunk_index),
      start_client_ts: Number(r.start_client_ts),
      end_client_ts: Number(r.end_client_ts),
      has_full_snapshot: Number(r.has_full_snapshot) === 1,
      events_count: Number(r.events_count),
      byte_size: Number(r.byte_size),
      object_key: String(r.object_key),
      created_at: parseClickHouseUtcIso(r.created_at),
    };
  }

  private invalidateAnalyticsCache(projectId?: string): void {
    this.analyticsCacheEpoch++;
    if (!projectId) {
      this.analyticsComputedCache.clear();
      return;
    }
    for (const [key, entry] of this.analyticsComputedCache.entries()) {
      if (entry.projectId === projectId) {
        this.analyticsComputedCache.delete(key);
      }
    }
  }

  private resolveAnalyticsWindowKey(params: {
    projectId: string;
    fromTsMs: number;
    toTsMs: number;
    actorId?: string;
    brand?: string;
    runtimeMode?: string;
    moduleGroup?: string;
    moduleKey?: string;
    now?: number;
  }): { effectiveFromTsMs: number; effectiveToTsMs: number; cacheKey: string; ttlMs: number } {
    const { projectId, fromTsMs, toTsMs, actorId, brand, runtimeMode, moduleGroup, moduleKey } = params;
    const now = params.now ?? Date.now();
    const spanMs = Math.max(0, toTsMs - fromTsMs);
    // Scale sliding-window bucket size and cache TTL with query span
    // (15s/1x for <1h, 30s/2x for 1h..24h, 120s/6x capped at 5m for >=24h)
    // so 7d/30d dashboard reloads share computed cache cleanly without storing raw events in memory.
    const isSlidingWindow =
      spanMs >= ANALYTICS_SLIDING_WINDOW_MIN_SPAN_MS &&
      toTsMs >= now - 5_000 &&
      toTsMs <= now + 120_000;
    const bucketMs =
      spanMs >= 24 * 3_600_000
        ? ANALYTICS_WINDOW_BUCKET_LONG_MS
        : spanMs >= 3_600_000
          ? ANALYTICS_WINDOW_BUCKET_MEDIUM_MS
          : ANALYTICS_WINDOW_BUCKET_SHORT_MS;
    const effectiveFromTsMs = isSlidingWindow
      ? Math.floor(fromTsMs / bucketMs) * bucketMs
      : fromTsMs;
    const effectiveToTsMs = isSlidingWindow
      ? Math.ceil(toTsMs / bucketMs) * bucketMs
      : toTsMs;

    const ttlMs =
      this.analyticsCacheTtlMs <= 0
        ? 0
        : spanMs >= 24 * 3_600_000
          ? Math.min(ANALYTICS_CACHE_MAX_TTL_MS, this.analyticsCacheTtlMs * 6)
          : spanMs >= 3_600_000
            ? Math.min(ANALYTICS_CACHE_MAX_TTL_MS, this.analyticsCacheTtlMs * 2)
            : this.analyticsCacheTtlMs;

    const cacheKey = JSON.stringify([
      projectId,
      effectiveFromTsMs,
      effectiveToTsMs,
      actorId ?? '',
      (brand ?? '').toLowerCase(),
      (runtimeMode ?? '').toLowerCase(),
      moduleGroup ?? '',
      moduleKey ?? '',
    ]);
    return { effectiveFromTsMs, effectiveToTsMs, cacheKey, ttlMs };
  }

  private getComputedAnalyticsCache<T>(key: string, now: number): T | undefined {
    if (this.analyticsCacheTtlMs <= 0) return undefined;
    const cached = this.analyticsComputedCache.get(key);
    if (!cached) return undefined;
    if (cached.expiresAt <= now) {
      this.analyticsComputedCache.delete(key);
      return undefined;
    }
    this.analyticsComputedCache.delete(key);
    this.analyticsComputedCache.set(key, cached);
    return cached.value as T;
  }

  private setComputedAnalyticsCache<T>(
    key: string,
    projectId: string,
    value: T,
    startEpoch: number,
    ttlMs: number
  ): void {
    if (ttlMs <= 0 || startEpoch !== this.analyticsCacheEpoch) return;
    if (this.analyticsComputedCache.size >= ANALYTICS_COMPUTED_CACHE_MAX_ENTRIES) {
      const oldestKey = this.analyticsComputedCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.analyticsComputedCache.delete(oldestKey);
      }
    }
    this.analyticsComputedCache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
      projectId,
    });
  }

  private async runCachedComputedAnalytics<T>(
    cacheKey: string,
    projectId: string,
    ttlMs: number,
    loader: () => Promise<T>
  ): Promise<T> {
    const now = Date.now();
    const cached = this.getComputedAnalyticsCache<T>(cacheKey, now);
    if (cached !== undefined) return cached;

    const inFlight = this.inFlightComputedAnalytics.get(cacheKey);
    if (inFlight) {
      return inFlight as Promise<T>;
    }

    const startEpoch = this.analyticsCacheEpoch;
    const promise = loader()
      .then((value) => {
        this.setComputedAnalyticsCache(cacheKey, projectId, value, startEpoch, ttlMs);
        return value;
      })
      .finally(() => {
        this.inFlightComputedAnalytics.delete(cacheKey);
      });

    this.inFlightComputedAnalytics.set(cacheKey, promise);
    return promise;
  }

  async getUserActivityReport(filter: UserActivityQueryFilter): Promise<UserActivityReport> {
    const brand = filter.brand?.trim() || undefined;
    const runtimeMode = filter.runtimeMode?.trim() || undefined;
    const actorQuery = filter.actorQuery?.trim() || undefined;
    const { effectiveFromTsMs, effectiveToTsMs, cacheKey: rowsKey, ttlMs } =
      this.resolveAnalyticsWindowKey({
        projectId: filter.projectId,
        fromTsMs: filter.fromTsMs,
        toTsMs: filter.toTsMs,
        actorId: filter.actorId,
        brand,
        runtimeMode,
      });
    const computedKey = JSON.stringify([
      'users_report',
      rowsKey,
      (actorQuery ?? '').toLowerCase(),
      filter.limit ?? 0,
    ]);

    return this.runCachedComputedAnalytics(computedKey, filter.projectId, ttlMs, async () => {
      const effectiveFilter = {
        ...filter,
        brand,
        runtimeMode,
        actorQuery,
        fromTsMs: effectiveFromTsMs,
        toTsMs: effectiveToTsMs,
      };
      const topQuery = buildUserActivityTopActorsQuery(effectiveFilter);
      const topActorRows = await this.queryJsonRows<Record<string, unknown>>(
        'user_activity_top_actors',
        filter.projectId,
        topQuery
      );
      if (topActorRows.length === 0) {
        return { users: [], total_active_users: 0, total_deduped_active_ms: 0 };
      }

      const topActors = topActorRows.map((r) => String(r.actor_id ?? '')).filter(Boolean);
      if (topActors.length === 0) {
        return { users: [], total_active_users: 0, total_deduped_active_ms: 0 };
      }
      const dailyQuery = buildUserActivityDailyQuery(effectiveFilter, topActors);
      const modulesQuery = buildUserActivityTopModulesQuery(effectiveFilter, topActors);

      const [dailyRows, moduleRows] = await Promise.all([
        this.queryJsonRows<Record<string, unknown>>(
          'user_activity_daily',
          filter.projectId,
          dailyQuery
        ),
        this.queryJsonRows<Record<string, unknown>>(
          'user_activity_top_modules',
          filter.projectId,
          modulesQuery
        ),
      ]);

      return assembleUserActivityReport(
        filter.projectId,
        topActorRows,
        [],
        dailyRows,
        moduleRows
      );
    });
  }

  async getUserActivitySummaries(filter: UserActivityQueryFilter): Promise<UserActivitySummary[]> {
    const report = await this.getUserActivityReport(filter);
    return report.users;
  }

  async getModuleUsageReport(filter: ModuleUsageQueryFilter): Promise<ModuleUsageReport> {
    const brand = filter.brand?.trim() || undefined;
    const runtimeMode = filter.runtimeMode?.trim() || undefined;
    const actorQuery = filter.actorQuery?.trim() || undefined;
    const { effectiveFromTsMs, effectiveToTsMs, cacheKey: rowsKey, ttlMs } =
      this.resolveAnalyticsWindowKey({
        projectId: filter.projectId,
        fromTsMs: filter.fromTsMs,
        toTsMs: filter.toTsMs,
        actorId: filter.actorId,
        brand,
        runtimeMode,
        moduleGroup: filter.moduleGroup,
        moduleKey: filter.moduleKey,
      });
    const computedKey = JSON.stringify([
      'modules',
      rowsKey,
      (actorQuery ?? '').toLowerCase(),
      filter.groupBy ?? 'module_key',
    ]);

    const report = await this.runCachedComputedAnalytics(
      computedKey,
      filter.projectId,
      ttlMs,
      async () => {
        const effectiveFilter = {
          ...filter,
          brand,
          runtimeMode,
          actorQuery,
          fromTsMs: effectiveFromTsMs,
          toTsMs: effectiveToTsMs,
        };
        const modQuery = buildModuleUsageReportQuery(effectiveFilter);
        const rawRows = await this.queryJsonRows<Record<string, unknown>>(
          'module_usage_report',
          filter.projectId,
          modQuery
        );
        return assembleModuleUsageReport(effectiveFilter, rawRows);
      }
    );

    return {
      ...report,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
    };
  }

  async compareCohorts(req: CohortCompareRequest): Promise<CohortCompareResult> {
    const leftFromRaw = req.left.from_ts_ms ?? req.from_ts_ms;
    const leftToRaw = req.left.to_ts_ms ?? req.to_ts_ms;
    const rightFromRaw = req.right.from_ts_ms ?? req.from_ts_ms;
    const rightToRaw = req.right.to_ts_ms ?? req.to_ts_ms;

    const leftWin = this.resolveAnalyticsWindowKey({
      projectId: req.project_id,
      fromTsMs: leftFromRaw,
      toTsMs: leftToRaw,
      moduleGroup: req.module_group,
      moduleKey: req.module_key,
    });
    const rightWin = this.resolveAnalyticsWindowKey({
      projectId: req.project_id,
      fromTsMs: rightFromRaw,
      toTsMs: rightToRaw,
      moduleGroup: req.module_group,
      moduleKey: req.module_key,
    });
    const computedKey = JSON.stringify([
      'compare',
      req.project_id,
      req.dimension,
      req.module_group ?? '',
      req.module_key ?? '',
      leftWin.effectiveFromTsMs,
      leftWin.effectiveToTsMs,
      (req.left.value ?? '').trim().toLowerCase(),
      req.left.label ?? '',
      rightWin.effectiveFromTsMs,
      rightWin.effectiveToTsMs,
      (req.right.value ?? '').trim().toLowerCase(),
      req.right.label ?? '',
    ]);
    const ttlMs = Math.min(leftWin.ttlMs, rightWin.ttlMs);

    return this.runCachedComputedAnalytics(computedKey, req.project_id, ttlMs, async () => {
      const leftActorQ = buildCohortActorSummaryQuery(
        req,
        req.left,
        leftWin.effectiveFromTsMs,
        leftWin.effectiveToTsMs
      );
      const leftVisitQ = buildCohortVisitSummaryQuery(
        req,
        req.left,
        leftWin.effectiveFromTsMs,
        leftWin.effectiveToTsMs
      );
      const rightActorQ = buildCohortActorSummaryQuery(
        req,
        req.right,
        rightWin.effectiveFromTsMs,
        rightWin.effectiveToTsMs
      );
      const rightVisitQ = buildCohortVisitSummaryQuery(
        req,
        req.right,
        rightWin.effectiveFromTsMs,
        rightWin.effectiveToTsMs
      );

      const [leftActorRows, leftVisitRows, rightActorRows, rightVisitRows] = await Promise.all([
        this.queryJsonRows<Record<string, unknown>>(
          'compare_cohort_left_actors',
          req.project_id,
          leftActorQ
        ),
        this.queryJsonRows<Record<string, unknown>>(
          'compare_cohort_left_visits',
          req.project_id,
          leftVisitQ
        ),
        this.queryJsonRows<Record<string, unknown>>(
          'compare_cohort_right_actors',
          req.project_id,
          rightActorQ
        ),
        this.queryJsonRows<Record<string, unknown>>(
          'compare_cohort_right_visits',
          req.project_id,
          rightVisitQ
        ),
      ]);

      const leftLabel = req.left.label || req.left.value || 'Cohort A';
      const rightLabel = req.right.label || req.right.value || 'Cohort B';
      const left = assembleCohortSnapshot(leftLabel, leftActorRows[0], leftVisitRows[0]);
      const right = assembleCohortSnapshot(rightLabel, rightActorRows[0], rightVisitRows[0]);

      return {
        project_id: req.project_id,
        dimension: req.dimension,
        module_filter: req.module_key || req.module_group,
        left,
        right,
        deltas: {
          avg_active_ms_per_actor_pct: computeCohortPctDelta(
            left.avg_active_ms_per_actor,
            right.avg_active_ms_per_actor
          ),
          p50_visit_active_ms_pct: computeCohortPctDelta(
            left.p50_visit_active_ms,
            right.p50_visit_active_ms
          ),
          write_error_rate_pp: Number(
            (right.write_error_rate_pct - left.write_error_rate_pct).toFixed(2)
          ),
          avg_first_write_ms_pct: computeCohortPctDelta(
            left.avg_first_write_ms,
            right.avg_first_write_ms
          ),
        },
      };
    });
  }

  async getSessionNarrative(
    projectId: string,
    opts: {
      sessionId?: string;
      actorId?: string;
      fromTsMs?: number;
      toTsMs?: number;
      maxSteps?: number;
    }
  ): Promise<SessionNarrativeResult> {
    if (opts.sessionId) {
      const [events, chunks] = await Promise.all([
        this.getSessionTimeline(projectId, opts.sessionId),
        this.listReplayChunks(projectId, opts.sessionId),
      ]);
      return buildSessionNarrative({
        projectId,
        scope: 'session',
        targetId: opts.sessionId,
        events,
        replayChunks: chunks,
        maxSteps: opts.maxSteps,
      });
    }

    const actorId = opts.actorId || '';
    const fromMs = opts.fromTsMs ?? Date.now() - 30 * 86_400_000;
    const toMs = opts.toTsMs ?? Date.now() + 60_000;
    const allEvents = (await this.getActorTimeline(projectId, actorId, fromMs)).filter(
      (e) => e.event_time_ms <= toMs
    );
    const sessionIds = Array.from(new Set(allEvents.map((e) => e.session_id)));
    // Single batched query instead of N+1 FINAL lookups
    const chunks = await this.listReplayChunksForSessions(projectId, sessionIds);

    return buildSessionNarrative({
      projectId,
      scope: 'actor',
      targetId: actorId,
      events: allEvents,
      replayChunks: chunks,
      maxSteps: opts.maxSteps,
    });
  }

  async runReadonlySql(
    projectId: string,
    sql: string,
    options?: { limit?: number }
  ): Promise<ReadonlyQueryResult> {
    const start = performance.now();
    const { wrappedSql, limit } = prepareSafeReadonlySql({
      sql,
      projectId,
      maxRows: options?.limit,
      dialect: 'clickhouse',
    });

    const rawRows = await this.queryJsonRows<Record<string, unknown>>('readonly_sql', projectId, {
      query: wrappedSql,
      clickhouse_settings: {
        max_execution_time: 10,
        max_rows_to_read: '5000000',
        readonly: '2',
      },
    });
    const truncated = rawRows.length > limit;
    const sliced = truncated ? rawRows.slice(0, limit) : rawRows;
    const columns = sliced.length > 0 ? Object.keys(sliced[0]) : [];
    return {
      columns,
      rows: sliced,
      row_count: sliced.length,
      truncated,
      engine: 'clickhouse',
      elapsed_ms: Number((performance.now() - start).toFixed(2)),
    };
  }

  async getErrorIssuesAggregates(filter: ErrorIssueQueryFilter): Promise<ErrorIssueAggregateRow[]> {
    const fromIso = toClickHouseDateTime(new Date(filter.fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(filter.toTsMs).toISOString());
    const mvConds = [
      `project_id = {projectId:String}`,
      `hour_bucket >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))`,
      `hour_bucket <= toDateTime(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))`,
    ];
    const params: Record<string, unknown> = { projectId: filter.projectId, fromIso, toIso };
    if (filter.brand) {
      mvConds.push(`brand = {brand:String}`);
      params.brand = filter.brand;
    }
    if (filter.runtimeMode) {
      mvConds.push(`runtime_mode = {runtimeMode:String}`);
      params.runtimeMode = filter.runtimeMode;
    }
    if (filter.releaseVersion) {
      mvConds.push(`release_version = {releaseVersion:String}`);
      params.releaseVersion = filter.releaseVersion;
    }
    if (filter.moduleKey) {
      mvConds.push(`module_key = {moduleKey:String}`);
      params.moduleKey = filter.moduleKey;
    }

    const mvWhere = mvConds.join(' AND ');
    const [mvRows, mvSparkRows] = await Promise.all([
      this.queryJsonRows<Record<string, unknown>>('error_issues_mv_agg', filter.projectId, {
        query: `
          SELECT
            toString(error_fingerprint) AS fingerprint,
            sum(occurrences) AS occurrences,
            uniqMerge(affected_actors) AS affected_actors,
            uniqMerge(affected_sessions) AS affected_sessions,
            min(first_seen) AS first_seen_at,
            max(last_seen) AS last_seen_at,
            argMinIf(toString(release_version), first_seen, release_version != '') AS first_seen_release,
            argMaxIf(toString(release_version), last_seen, release_version != '') AS last_seen_release,
            argMax(sample_message, last_seen) AS sample_title,
            argMax(sample_culprit, last_seen) AS sample_culprit,
            argMax(sample_event_name, last_seen) AS sample_event_name,
            argMax(sample_session_id, last_seen) AS sample_session_id,
            argMax(sample_event_id, last_seen) AS sample_event_id,
            groupUniqArrayIf(4)(toString(brand), brand != '') AS top_brands,
            groupUniqArrayIf(3)(toString(runtime_mode), runtime_mode != '') AS top_runtime_modes,
            groupUniqArrayIf(4)(toString(module_key), module_key != '') AS top_modules
          FROM error_issues_hourly_agg
          WHERE ${mvWhere}
          GROUP BY error_fingerprint
          ORDER BY last_seen_at DESC
          LIMIT 500
        `,
        query_params: params,
      }),
      this.queryJsonRows<{ fingerprint: string; bucket: string; cnt: string | number }>(
        'error_issues_mv_sparkline',
        filter.projectId,
        {
          query: `
            SELECT
              toString(error_fingerprint) AS fingerprint,
              formatDateTime(hour_bucket, '%Y-%m-%dT%H:00:00.000Z') AS bucket,
              sum(occurrences) AS cnt
            FROM error_issues_hourly_agg
            WHERE ${mvWhere}
            GROUP BY error_fingerprint, hour_bucket
            ORDER BY hour_bucket ASC
          `,
          query_params: params,
        }
      ),
    ]);

    if (mvRows.length > 0) {
      const sparkByFp = new Map<string, Array<{ bucket: string; count: number }>>();
      for (const s of mvSparkRows) {
        const list = sparkByFp.get(s.fingerprint) ?? [];
        list.push({ bucket: s.bucket, count: Number(s.cnt || 0) });
        sparkByFp.set(s.fingerprint, list);
      }
      return mvRows.map((r) => {
        const fp = String(r.fingerprint);
        return {
          fingerprint: fp,
          occurrences: Number(r.occurrences || 0),
          affected_actors: Number(r.affected_actors || 0),
          affected_sessions: Number(r.affected_sessions || 0),
          first_seen_at: parseClickHouseUtcIso(String(r.first_seen_at)),
          last_seen_at: parseClickHouseUtcIso(String(r.last_seen_at)),
          first_seen_release: String(r.first_seen_release ?? ''),
          last_seen_release: String(r.last_seen_release ?? ''),
          sample_title: String(r.sample_title ?? '').split('\n')[0].trim(),
          sample_culprit: String(r.sample_culprit ?? ''),
          sample_event_name: String(r.sample_event_name ?? '$js_error'),
          sample_session_id: String(r.sample_session_id ?? ''),
          sample_event_id: String(r.sample_event_id ?? ''),
          top_brands: Array.isArray(r.top_brands) ? r.top_brands.map(String).filter(Boolean) : [],
          top_runtime_modes: Array.isArray(r.top_runtime_modes)
            ? r.top_runtime_modes.map(String).filter(Boolean)
            : [],
          top_modules: Array.isArray(r.top_modules) ? r.top_modules.map(String).filter(Boolean) : [],
          sparkline: (sparkByFp.get(fp) ?? []).slice(-24),
        };
      });
    }

    // Fallback to raw `events` when MV has no rows yet (e.g., pre-migration historical window)
    const rawPrewhereConds = [
      `project_id = {projectId:String}`,
      `event_type = '$error'`,
      `error_fingerprint != ''`,
      `toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))`,
      `toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))`,
      `event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')`,
      `event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')`,
    ];
    if (filter.releaseVersion) rawPrewhereConds.push(`release_version = {releaseVersion:String}`);
    const rawWhereConds: string[] = [];
    if (filter.brand) rawWhereConds.push(`props_str['brand'] = {brand:String}`);
    if (filter.runtimeMode) rawWhereConds.push(`props_str['runtime_mode'] = {runtimeMode:String}`);
    if (filter.moduleKey) {
      rawWhereConds.push(`if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)) = {moduleKey:String}`);
    }
    const rawPrewhere = rawPrewhereConds.join(' AND ');
    const rawWhereClause = rawWhereConds.length > 0 ? `WHERE ${rawWhereConds.join(' AND ')}` : '';
    const [rawRows, rawSparks] = await Promise.all([
      this.queryJsonRows<Record<string, unknown>>('error_issues_raw_agg', filter.projectId, {
        query: `
          SELECT
            toString(error_fingerprint) AS fingerprint,
            count() AS occurrences,
            uniqExact(coalesce(nullIf(user_id, ''), nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''), anonymous_id)) AS affected_actors,
            uniqExact(session_id) AS affected_sessions,
            min(event_time) AS first_seen_at,
            max(event_time) AS last_seen_at,
            argMinIf(toString(release_version), event_time, release_version != '') AS first_seen_release,
            argMaxIf(toString(release_version), event_time, release_version != '') AS last_seen_release,
            argMax(error_message, event_time) AS sample_title,
            argMax(if(props_str['culprit'] != '', props_str['culprit'], if(props_str['source'] != '', props_str['source'], toString(url_path))), event_time) AS sample_culprit,
            argMax(toString(event_name), event_time) AS sample_event_name,
            argMax(session_id, event_time) AS sample_session_id,
            argMax(toString(event_id), event_time) AS sample_event_id,
            groupUniqArrayIf(4)(props_str['brand'], props_str['brand'] != '') AS top_brands,
            groupUniqArrayIf(3)(props_str['runtime_mode'], props_str['runtime_mode'] != '') AS top_runtime_modes,
            groupUniqArrayIf(4)(if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)), url_path != '') AS top_modules
          FROM events
          PREWHERE ${rawPrewhere}
          ${rawWhereClause}
          GROUP BY error_fingerprint
          ORDER BY last_seen_at DESC
          LIMIT 500
        `,
        query_params: params,
      }),
      this.queryJsonRows<{ fingerprint: string; bucket: string; cnt: string | number }>(
        'error_issues_raw_sparkline',
        filter.projectId,
        {
          query: `
            SELECT
              toString(error_fingerprint) AS fingerprint,
              formatDateTime(toStartOfHour(event_time), '%Y-%m-%dT%H:00:00.000Z') AS bucket,
              count() AS cnt
            FROM events
            PREWHERE ${rawPrewhere}
            ${rawWhereClause}
            GROUP BY error_fingerprint, toStartOfHour(event_time)
            ORDER BY bucket ASC
          `,
          query_params: params,
        }
      ),
    ]);

    const sparkByFp = new Map<string, Array<{ bucket: string; count: number }>>();
    for (const s of rawSparks) {
      const list = sparkByFp.get(s.fingerprint) ?? [];
      list.push({ bucket: s.bucket, count: Number(s.cnt || 0) });
      sparkByFp.set(s.fingerprint, list);
    }

    return rawRows.map((r) => {
      const fp = String(r.fingerprint);
      return {
        fingerprint: fp,
        occurrences: Number(r.occurrences || 0),
        affected_actors: Number(r.affected_actors || 0),
        affected_sessions: Number(r.affected_sessions || 0),
        first_seen_at: parseClickHouseUtcIso(String(r.first_seen_at)),
        last_seen_at: parseClickHouseUtcIso(String(r.last_seen_at)),
        first_seen_release: String(r.first_seen_release ?? ''),
        last_seen_release: String(r.last_seen_release ?? ''),
        sample_title: String(r.sample_title ?? '').split('\n')[0].trim(),
        sample_culprit: String(r.sample_culprit ?? ''),
        sample_event_name: String(r.sample_event_name ?? '$js_error'),
        sample_session_id: String(r.sample_session_id ?? ''),
        sample_event_id: String(r.sample_event_id ?? ''),
        top_brands: Array.isArray(r.top_brands) ? r.top_brands.map(String).filter(Boolean) : [],
        top_runtime_modes: Array.isArray(r.top_runtime_modes)
          ? r.top_runtime_modes.map(String).filter(Boolean)
          : [],
        top_modules: Array.isArray(r.top_modules) ? r.top_modules.map(String).filter(Boolean) : [],
        sparkline: (sparkByFp.get(fp) ?? []).slice(-24),
      };
    });
  }

  async getErrorIssueDetailAnalytics(
    projectId: string,
    fingerprint: string,
    fromTsMs: number,
    toTsMs: number,
    sampleLimit = 20
  ): Promise<ErrorIssueDetailAnalytics> {
    const fromIso = toClickHouseDateTime(new Date(fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(toTsMs).toISOString());
    const safeSampleLimit = Math.max(1, Math.min(50, sampleLimit));
    const params = { projectId, fingerprint, fromIso, toIso, safeSampleLimit };

    const detailPrewhere = `PREWHERE project_id = {projectId:String}
            AND event_type = '$error'
            AND error_fingerprint = {fingerprint:String}
            AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
            AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
            AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
            AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')`;

    const [aggRows, tsRows, breakdownRows, sampleRows] = await Promise.all([
      this.queryJsonRows<Record<string, unknown>>('error_issue_detail_agg', projectId, {
        query: `
          SELECT
            count() AS occurrences,
            uniqExact(coalesce(nullIf(user_id, ''), nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''), anonymous_id)) AS affected_actors,
            uniqExact(session_id) AS affected_sessions,
            min(event_time) AS first_seen_at,
            max(event_time) AS last_seen_at,
            argMinIf(toString(release_version), event_time, release_version != '') AS first_seen_release,
            argMaxIf(toString(release_version), event_time, release_version != '') AS last_seen_release,
            argMax(error_message, event_time) AS sample_title,
            argMax(if(props_str['culprit'] != '', props_str['culprit'], if(props_str['source'] != '', props_str['source'], toString(url_path))), event_time) AS sample_culprit,
            argMax(toString(event_name), event_time) AS sample_event_name,
            argMax(session_id, event_time) AS sample_session_id,
            argMax(toString(event_id), event_time) AS sample_event_id,
            groupUniqArrayIf(4)(props_str['brand'], props_str['brand'] != '') AS top_brands,
            groupUniqArrayIf(3)(props_str['runtime_mode'], props_str['runtime_mode'] != '') AS top_runtime_modes,
            groupUniqArrayIf(4)(if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)), url_path != '') AS top_modules
          FROM events
          ${detailPrewhere}
        `,
        query_params: params,
      }),
      this.queryJsonRows<{ bucket: string; count: string | number; affected_actors: string | number }>(
        'error_issue_detail_ts',
        projectId,
        {
          query: `
            SELECT
              formatDateTime(toStartOfHour(event_time), '%Y-%m-%dT%H:00:00.000Z') AS bucket,
              count() AS count,
              uniqExact(coalesce(nullIf(user_id, ''), nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''), anonymous_id)) AS affected_actors
            FROM events
            ${detailPrewhere}
            GROUP BY toStartOfHour(event_time)
            ORDER BY bucket ASC
          `,
          query_params: params,
        }
      ),
      this.queryJsonRows<{
        brand: string;
        runtime_mode: string;
        release_version: string;
        browser_name: string;
        module_key: string;
        cnt: string | number;
      }>('error_issue_detail_breakdowns', projectId, {
        query: `
          SELECT
            props_str['brand'] AS brand,
            props_str['runtime_mode'] AS runtime_mode,
            toString(release_version) AS release_version,
            toString(browser_name) AS browser_name,
            if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)) AS module_key,
            count() AS cnt
          FROM events
          ${detailPrewhere}
          GROUP BY brand, runtime_mode, release_version, browser_name, module_key
        `,
        query_params: params,
      }),
      this.queryJsonRows<Record<string, unknown>>('error_issue_detail_samples', projectId, {
        query: `
          SELECT
            toString(event_id) AS event_id,
            event_time,
            client_ts,
            toString(event_name) AS event_name,
            session_id,
            tab_id,
            coalesce(nullIf(user_id, ''), nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''), anonymous_id) AS resolved_actor_id,
            url,
            toString(url_path) AS url_path,
            toString(release_version) AS release_version,
            toString(browser_name) AS browser_name,
            toString(os_name) AS os_name,
            toString(device_type) AS device_type,
            error_message,
            props_str
          FROM events
          ${detailPrewhere}
          ORDER BY event_time DESC
          LIMIT {safeSampleLimit:UInt32}
        `,
        query_params: params,
      }),
    ]);

    const aggRow = aggRows[0];
    const total = Number(aggRow?.occurrences ?? 0);
    if (!aggRow || total === 0) {
      return {
        aggregate: null,
        timeseries: [],
        breakdowns: {
          brand: [],
          runtime_mode: [],
          release_version: [],
          browser_name: [],
          module_key: [],
        },
        samples: [],
      };
    }

    const brandCounts = new Map<string, number>();
    const runtimeCounts = new Map<string, number>();
    const releaseCounts = new Map<string, number>();
    const browserCounts = new Map<string, number>();
    const moduleCounts = new Map<string, number>();
    const addCount = (m: Map<string, number>, k: string, n: number) =>
      m.set(k || '(unknown)', (m.get(k || '(unknown)') ?? 0) + n);

    for (const b of breakdownRows) {
      const c = Number(b.cnt || 0);
      addCount(brandCounts, b.brand, c);
      addCount(runtimeCounts, b.runtime_mode, c);
      addCount(releaseCounts, b.release_version, c);
      addCount(browserCounts, b.browser_name, c);
      addCount(moduleCounts, b.module_key, c);
    }

    const timeseries = tsRows.map((t) => ({
      bucket: t.bucket,
      count: Number(t.count || 0),
      affected_actors: Number(t.affected_actors || 0),
    }));

    const aggregate: ErrorIssueAggregateRow = {
      fingerprint,
      occurrences: total,
      affected_actors: Number(aggRow.affected_actors || 0),
      affected_sessions: Number(aggRow.affected_sessions || 0),
      first_seen_at: parseClickHouseUtcIso(String(aggRow.first_seen_at)),
      last_seen_at: parseClickHouseUtcIso(String(aggRow.last_seen_at)),
      first_seen_release: String(aggRow.first_seen_release ?? ''),
      last_seen_release: String(aggRow.last_seen_release ?? ''),
      sample_title: String(aggRow.sample_title ?? '').split('\n')[0].trim(),
      sample_culprit: String(aggRow.sample_culprit ?? ''),
      sample_event_name: String(aggRow.sample_event_name ?? '$js_error'),
      sample_session_id: String(aggRow.sample_session_id ?? ''),
      sample_event_id: String(aggRow.sample_event_id ?? ''),
      top_brands: Array.isArray(aggRow.top_brands) ? aggRow.top_brands.map(String).filter(Boolean) : [],
      top_runtime_modes: Array.isArray(aggRow.top_runtime_modes)
        ? aggRow.top_runtime_modes.map(String).filter(Boolean)
        : [],
      top_modules: Array.isArray(aggRow.top_modules) ? aggRow.top_modules.map(String).filter(Boolean) : [],
      sparkline: timeseries.slice(-24).map((t) => ({ bucket: t.bucket, count: t.count })),
    };

    const sessionIds = Array.from(new Set(sampleRows.map((r) => String(r.session_id || '')).filter(Boolean)));
    const chunks = await this.listReplayChunksForSessions(projectId, sessionIds);
    const replayStartByTab = new Map<string, number>();
    for (const c of chunks) {
      const key = `${c.session_id}\0${c.tab_id}`;
      const prev = replayStartByTab.get(key);
      if (prev === undefined || c.start_client_ts < prev) {
        replayStartByTab.set(key, c.start_client_ts);
      }
    }

    const samples: ErrorIssueSampleEvent[] = sampleRows.map((r) => {
      const props = (r.props_str ?? {}) as Record<string, string>;
      const sid = String(r.session_id || '');
      const tabId = String(r.tab_id || 'default');
      const replayStart = replayStartByTab.get(`${sid}\0${tabId}`) ?? 0;
      const offsetMs = computeReplaySeekOffsetMs({
        targetEventClientTs: Number(r.client_ts || 0),
        replayStartClientTs: replayStart,
      });
      return {
        event_id: String(r.event_id),
        event_time: parseClickHouseUtcIso(String(r.event_time)),
        event_name: String(r.event_name),
        session_id: sid,
        tab_id: tabId,
        resolved_actor_id: String(r.resolved_actor_id ?? ''),
        url: String(r.url ?? ''),
        url_path: String(r.url_path ?? '/'),
        release_version: String(r.release_version ?? ''),
        brand: props.brand || '',
        runtime_mode: props.runtime_mode || '',
        module_key: props.module_key || String(r.url_path ?? '/'),
        browser_name: String(r.browser_name ?? ''),
        os_name: String(r.os_name ?? ''),
        device_type: String(r.device_type ?? ''),
        error_message: String(r.error_message ?? ''),
        stack: props.stack || '',
        component_stack: props.component_stack || '',
        handled: props.handled === 'true',
        frames: parseFramesJson(props.frames_json),
        debug_ids: parseDebugIdsJson(props.debug_ids),
        breadcrumbs: parseBreadcrumbsJson(props.breadcrumbs),
        seek_replay_offset_ms: offsetMs,
        has_replay: offsetMs >= 0,
      };
    });

    return {
      aggregate,
      timeseries,
      breakdowns: {
        brand: buildBreakdownItems(brandCounts, total),
        runtime_mode: buildBreakdownItems(runtimeCounts, total),
        release_version: buildBreakdownItems(releaseCounts, total),
        browser_name: buildBreakdownItems(browserCounts, total),
        module_key: buildBreakdownItems(moduleCounts, total),
      },
      samples,
    };
  }

  async getApiHealthReport(filter: ApiHealthQueryFilter): Promise<ApiHealthSummary> {
    const fromIso = toClickHouseDateTime(new Date(filter.fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(filter.toTsMs).toISOString());
    const params: Record<string, unknown> = { projectId: filter.projectId, fromIso, toIso };
    const mvConds = [
      `project_id = {projectId:String}`,
      `hour_bucket >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))`,
      `hour_bucket <= toDateTime(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))`,
    ];
    if (filter.brand) {
      mvConds.push(`brand = {brand:String}`);
      params.brand = filter.brand;
    }
    if (filter.runtimeMode) {
      mvConds.push(`runtime_mode = {runtimeMode:String}`);
      params.runtimeMode = filter.runtimeMode;
    }
    if (filter.releaseVersion) {
      mvConds.push(`release_version = {releaseVersion:String}`);
      params.releaseVersion = filter.releaseVersion;
    }
    if (filter.moduleKey) {
      mvConds.push(`module_key = {moduleKey:String}`);
      params.moduleKey = filter.moduleKey;
    }
    if (filter.method) {
      mvConds.push(`method = {method:String}`);
      params.method = filter.method.toUpperCase();
    }

    const mvWhere = mvConds.join(' AND ');
    const parseQuantiles = (raw: unknown): [number, number, number, number] => {
      if (!Array.isArray(raw)) return [0, 0, 0, 0];
      return [0, 1, 2, 3].map((i) => {
        const v = Number(raw[i]);
        return Number.isFinite(v) ? Math.round(v) : 0;
      }) as [number, number, number, number];
    };

    const [mvEpRows, mvTotalRows] = await Promise.all([
      this.queryJsonRows<Record<string, unknown>>('api_health_mv_endpoints', filter.projectId, {
        query: `
          SELECT
            toString(method) AS method,
            toString(api_route) AS api_route,
            sum(weighted_requests) AS weighted_requests,
            sum(raw_samples) AS raw_samples,
            sum(http_4xx_count) AS http_4xx_count,
            sum(http_5xx_count) AS http_5xx_count,
            sum(net_err_count) AS net_err_count,
            sum(biz_err_count) AS biz_err_count,
            sum(slow_count) AS slow_count,
            quantilesTDigestMerge(0.5, 0.9, 0.95, 0.99)(latency_tdigest) AS quantiles,
            groupUniqArrayIf(3)(toString(module_key), module_key != '') AS top_modules,
            groupUniqArrayIf(3)(toString(brand), brand != '') AS top_brands
          FROM api_hourly_agg
          WHERE ${mvWhere}
          GROUP BY method, api_route
          LIMIT 500
        `,
        query_params: params,
      }),
      this.queryJsonRows<Record<string, unknown>>('api_health_mv_totals', filter.projectId, {
        query: `
          SELECT
            sum(weighted_requests) AS weighted_requests,
            sum(raw_samples) AS raw_samples,
            sum(http_4xx_count) AS http_4xx_count,
            sum(http_5xx_count) AS http_5xx_count,
            sum(net_err_count) AS net_err_count,
            sum(biz_err_count) AS biz_err_count,
            quantilesTDigestMerge(0.5, 0.9, 0.95, 0.99)(latency_tdigest) AS quantiles
          FROM api_hourly_agg
          WHERE ${mvWhere}
        `,
        query_params: params,
      }),
    ]);

    let sourceEpRows = mvEpRows;
    let totalRow = mvTotalRows[0];
    if (sourceEpRows.length === 0) {
      // Fallback to raw `events` for historical pre-MV data
      const rawPrewhereConds = [
        `project_id = {projectId:String}`,
        `event_type = '$network'`,
        `toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))`,
        `toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))`,
        `event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')`,
        `event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')`,
      ];
      if (filter.releaseVersion) rawPrewhereConds.push(`release_version = {releaseVersion:String}`);
      const rawWhereConds: string[] = [];
      if (filter.brand) rawWhereConds.push(`props_str['brand'] = {brand:String}`);
      if (filter.runtimeMode) rawWhereConds.push(`props_str['runtime_mode'] = {runtimeMode:String}`);
      if (filter.moduleKey) {
        rawWhereConds.push(`if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)) = {moduleKey:String}`);
      }
      if (filter.method) {
        rawWhereConds.push(`if(props_str['method'] != '', upper(props_str['method']), 'GET') = {method:String}`);
      }
      const rawPrewhere = rawPrewhereConds.join(' AND ');
      const rawWhereClause = rawWhereConds.length > 0 ? `WHERE ${rawWhereConds.join(' AND ')}` : '';
      const [rawEp, rawTot] = await Promise.all([
        this.queryJsonRows<Record<string, unknown>>('api_health_raw_endpoints', filter.projectId, {
          query: `
            SELECT
              if(props_str['method'] != '', upper(props_str['method']), 'GET') AS method,
              if(props_str['api_route'] != '', props_str['api_route'], if(props_str['api_path'] != '', props_str['api_path'], toString(url_path))) AS api_route,
              sum(if(mapContains(props_num, 'sample_weight') AND props_num['sample_weight'] > 0, props_num['sample_weight'], 1.0)) AS weighted_requests,
              count() AS raw_samples,
              countIf(http_status >= 400 AND http_status < 500) AS http_4xx_count,
              countIf(http_status >= 500) AS http_5xx_count,
              countIf(http_status = 0 AND event_name = '$api_error') AS net_err_count,
              countIf(event_name = '$api_biz_error' OR (http_status >= 200 AND http_status < 400 AND props_str['biz_success'] = 'false')) AS biz_err_count,
              countIf(event_name = '$api_slow') AS slow_count,
              quantilesTDigest(0.5, 0.9, 0.95, 0.99)(net_duration_ms) AS quantiles,
              groupUniqArrayIf(3)(if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)), url_path != '') AS top_modules,
              groupUniqArrayIf(3)(props_str['brand'], props_str['brand'] != '') AS top_brands
            FROM events
            PREWHERE ${rawPrewhere}
            ${rawWhereClause}
            GROUP BY method, api_route
            LIMIT 500
          `,
          query_params: params,
        }),
        this.queryJsonRows<Record<string, unknown>>('api_health_raw_totals', filter.projectId, {
          query: `
            SELECT
              sum(if(mapContains(props_num, 'sample_weight') AND props_num['sample_weight'] > 0, props_num['sample_weight'], 1.0)) AS weighted_requests,
              count() AS raw_samples,
              countIf(http_status >= 400 AND http_status < 500) AS http_4xx_count,
              countIf(http_status >= 500) AS http_5xx_count,
              countIf(http_status = 0 AND event_name = '$api_error') AS net_err_count,
              countIf(event_name = '$api_biz_error' OR (http_status >= 200 AND http_status < 400 AND props_str['biz_success'] = 'false')) AS biz_err_count,
              quantilesTDigest(0.5, 0.9, 0.95, 0.99)(net_duration_ms) AS quantiles
            FROM events
            PREWHERE ${rawPrewhere}
            ${rawWhereClause}
          `,
          query_params: params,
        }),
      ]);
      sourceEpRows = rawEp;
      totalRow = rawTot[0];
    }

    const q = (filter.query || '').trim().toLowerCase();
    const endpoints: ApiHealthEndpointRow[] = [];
    for (const r of sourceEpRows) {
      const method = String(r.method || 'GET').toUpperCase();
      const apiRoute = String(r.api_route || '/');
      const topMods = Array.isArray(r.top_modules) ? r.top_modules.map(String).filter(Boolean) : [];
      if (q && !`${method} ${apiRoute} ${topMods.join(' ')}`.toLowerCase().includes(q)) continue;
      const weighted = Number(r.weighted_requests || 0);
      const rawSamples = Number(r.raw_samples || 0);
      const c4xx = Number(r.http_4xx_count || 0);
      const c5xx = Number(r.http_5xx_count || 0);
      const cNet = Number(r.net_err_count || 0);
      const cBiz = Number(r.biz_err_count || 0);
      const cSlow = Number(r.slow_count || 0);
      const errCount = c4xx + c5xx + cNet + cBiz;
      const denom = Math.max(1, weighted);
      const [p50, p90, p95, p99] = parseQuantiles(r.quantiles);
      endpoints.push({
        method,
        api_route: apiRoute,
        weighted_requests: Math.round(weighted),
        raw_samples: rawSamples,
        error_count: errCount,
        http_4xx_count: c4xx,
        http_5xx_count: c5xx,
        net_err_count: cNet,
        biz_err_count: cBiz,
        slow_count: cSlow,
        error_rate_pct: Number(Math.min(100, (errCount / denom) * 100).toFixed(2)),
        http_5xx_rate_pct: Number(Math.min(100, (c5xx / denom) * 100).toFixed(2)),
        biz_error_rate_pct: Number(Math.min(100, (cBiz / denom) * 100).toFixed(2)),
        p50_ms: p50,
        p90_ms: p90,
        p95_ms: p95,
        p99_ms: p99,
        top_modules: topMods,
        top_brands: Array.isArray(r.top_brands) ? r.top_brands.map(String).filter(Boolean) : [],
      });
    }

    const sortBy = filter.sortBy ?? 'error_rate';
    endpoints.sort((a, b) => {
      if (sortBy === 'p95') return b.p95_ms - a.p95_ms || b.weighted_requests - a.weighted_requests;
      if (sortBy === 'errors') return b.error_count - a.error_count || b.error_rate_pct - a.error_rate_pct;
      if (sortBy === 'biz_errors') return b.biz_err_count - a.biz_err_count || b.error_count - a.error_count;
      if (sortBy === 'requests') return b.weighted_requests - a.weighted_requests || b.p95_ms - a.p95_ms;
      return b.error_rate_pct - a.error_rate_pct || b.error_count - a.error_count || b.p95_ms - a.p95_ms;
    });

    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const offset = Math.max(0, filter.offset ?? 0);
    const sliced = endpoints.slice(offset, offset + limit);

    const totWeighted = q
      ? endpoints.reduce((acc, e) => acc + e.weighted_requests, 0)
      : Number(totalRow?.weighted_requests ?? 0);
    const totRaw = q
      ? endpoints.reduce((acc, e) => acc + e.raw_samples, 0)
      : Number(totalRow?.raw_samples ?? 0);
    const tot4xx = q
      ? endpoints.reduce((acc, e) => acc + e.http_4xx_count, 0)
      : Number(totalRow?.http_4xx_count ?? 0);
    const tot5xx = q
      ? endpoints.reduce((acc, e) => acc + e.http_5xx_count, 0)
      : Number(totalRow?.http_5xx_count ?? 0);
    const totNet = q
      ? endpoints.reduce((acc, e) => acc + e.net_err_count, 0)
      : Number(totalRow?.net_err_count ?? 0);
    const totBiz = q
      ? endpoints.reduce((acc, e) => acc + e.biz_err_count, 0)
      : Number(totalRow?.biz_err_count ?? 0);
    const totErrors = tot4xx + tot5xx + totNet + totBiz;
    const denom = Math.max(1, totWeighted);
    const [, , globalP95] = parseQuantiles(totalRow?.quantiles);

    return {
      project_id: filter.projectId,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
      total_weighted_requests: Math.round(totWeighted),
      total_raw_samples: totRaw,
      total_errors: totErrors,
      overall_error_rate_pct: Number(Math.min(100, (totErrors / denom) * 100).toFixed(2)),
      http_5xx_rate_pct: Number(Math.min(100, (tot5xx / denom) * 100).toFixed(2)),
      biz_error_rate_pct: Number(Math.min(100, (totBiz / denom) * 100).toFixed(2)),
      global_p95_ms: q ? (endpoints[0]?.p95_ms ?? 0) : globalP95,
      endpoints: sliced,
      has_more: offset + sliced.length < endpoints.length,
    };
  }

  async getApiHealthEndpointDetail(filter: ApiHealthDetailFilter): Promise<ApiHealthDetailResult> {
    const fromIso = toClickHouseDateTime(new Date(filter.fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(filter.toTsMs).toISOString());
    const method = filter.method.toUpperCase();
    const apiRoute = filter.apiRoute;
    const safeSampleLimit = Math.max(1, Math.min(50, filter.sampleLimit ?? 25));

    const params: Record<string, unknown> = {
      projectId: filter.projectId,
      method,
      apiRoute,
      fromIso,
      toIso,
      safeSampleLimit,
    };
    const prewhereConds = [
      `project_id = {projectId:String}`,
      `event_type = '$network'`,
      `toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))`,
      `toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))`,
      `event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')`,
      `event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')`,
    ];
    if (filter.releaseVersion) {
      prewhereConds.push(`release_version = {releaseVersion:String}`);
      params.releaseVersion = filter.releaseVersion;
    }
    const conds = [
      `if(props_str['method'] != '', upper(props_str['method']), 'GET') = {method:String}`,
      `if(props_str['api_route'] != '', props_str['api_route'], if(props_str['api_path'] != '', props_str['api_path'], toString(url_path))) = {apiRoute:String}`,
    ];
    if (filter.brand) {
      conds.push(`props_str['brand'] = {brand:String}`);
      params.brand = filter.brand;
    }
    if (filter.runtimeMode) {
      conds.push(`props_str['runtime_mode'] = {runtimeMode:String}`);
      params.runtimeMode = filter.runtimeMode;
    }
    if (filter.moduleKey) {
      conds.push(`if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)) = {moduleKey:String}`);
      params.moduleKey = filter.moduleKey;
    }
    const prewhereSql = prewhereConds.join(' AND ');
    const whereSql = conds.join(' AND ');

    const parseQuantiles = (raw: unknown): [number, number, number, number] => {
      if (!Array.isArray(raw)) return [0, 0, 0, 0];
      return [0, 1, 2, 3].map((i) => {
        const v = Number(raw[i]);
        return Number.isFinite(v) ? Math.round(v) : 0;
      }) as [number, number, number, number];
    };

    const [sumRows, tsRows, statusRows, breakdownRows, sampleRows] = await Promise.all([
      this.queryJsonRows<Record<string, unknown>>('api_health_detail_sum', filter.projectId, {
        query: `
          SELECT
            sum(if(mapContains(props_num, 'sample_weight') AND props_num['sample_weight'] > 0, props_num['sample_weight'], 1.0)) AS weighted_requests,
            count() AS raw_samples,
            countIf(http_status >= 400 AND http_status < 500) AS http_4xx_count,
            countIf(http_status >= 500) AS http_5xx_count,
            countIf(http_status = 0 AND event_name = '$api_error') AS net_err_count,
            countIf(event_name = '$api_biz_error' OR (http_status >= 200 AND http_status < 400 AND props_str['biz_success'] = 'false')) AS biz_err_count,
            countIf(event_name = '$api_slow') AS slow_count,
            quantilesTDigest(0.5, 0.9, 0.95, 0.99)(net_duration_ms) AS quantiles,
            groupUniqArrayIf(3)(if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)), url_path != '') AS top_modules,
            groupUniqArrayIf(3)(props_str['brand'], props_str['brand'] != '') AS top_brands
          FROM events
          PREWHERE ${prewhereSql}
          WHERE ${whereSql}
        `,
        query_params: params,
      }),
      this.queryJsonRows<Record<string, unknown>>('api_health_detail_ts', filter.projectId, {
        query: `
          SELECT
            formatDateTime(toStartOfHour(event_time), '%Y-%m-%dT%H:00:00.000Z') AS bucket,
            sum(if(mapContains(props_num, 'sample_weight') AND props_num['sample_weight'] > 0, props_num['sample_weight'], 1.0)) AS weighted_requests,
            countIf(http_status >= 400 OR (http_status = 0 AND event_name = '$api_error') OR event_name = '$api_biz_error' OR (http_status >= 200 AND http_status < 400 AND props_str['biz_success'] = 'false')) AS errors,
            countIf(event_name = '$api_biz_error' OR (http_status >= 200 AND http_status < 400 AND props_str['biz_success'] = 'false')) AS biz_errors,
            quantilesTDigest(0.5, 0.9, 0.95, 0.99)(net_duration_ms) AS quantiles
          FROM events
          PREWHERE ${prewhereSql}
          WHERE ${whereSql}
          GROUP BY toStartOfHour(event_time)
          ORDER BY bucket ASC
        `,
        query_params: params,
      }),
      this.queryJsonRows<{ http_status: number; event_name: string; biz_code: string; biz_success: string; cnt: string | number }>(
        'api_health_detail_status',
        filter.projectId,
        {
          query: `
            SELECT
              http_status,
              toString(event_name) AS event_name,
              props_str['biz_error_code'] AS biz_code,
              props_str['biz_success'] AS biz_success,
              count() AS cnt
            FROM events
            PREWHERE ${prewhereSql}
            WHERE ${whereSql}
            GROUP BY http_status, event_name, biz_code, biz_success
          `,
          query_params: params,
        }
      ),
      this.queryJsonRows<{ brand: string; runtime_mode: string; module_key: string; release_version: string; cnt: string | number }>(
        'api_health_detail_breakdowns',
        filter.projectId,
        {
          query: `
            SELECT
              props_str['brand'] AS brand,
              props_str['runtime_mode'] AS runtime_mode,
              if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)) AS module_key,
              toString(release_version) AS release_version,
              count() AS cnt
            FROM events
            PREWHERE ${prewhereSql}
            WHERE ${whereSql}
            GROUP BY brand, runtime_mode, module_key, release_version
          `,
          query_params: params,
        }
      ),
      this.queryJsonRows<Record<string, unknown>>('api_health_detail_samples', filter.projectId, {
        query: `
          SELECT
            toString(event_id) AS event_id,
            event_time,
            client_ts,
            toString(event_name) AS event_name,
            session_id,
            tab_id,
            coalesce(nullIf(user_id, ''), nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''), anonymous_id) AS resolved_actor_id,
            toString(url_path) AS url_path,
            toString(release_version) AS release_version,
            http_status,
            net_duration_ms,
            trace_id,
            error_message,
            props_str
          FROM events
          PREWHERE ${prewhereSql}
          WHERE ${whereSql}
          ORDER BY
            (http_status >= 400 OR (http_status = 0 AND event_name = '$api_error') OR event_name IN ('$api_biz_error', '$api_slow') OR props_str['biz_success'] = 'false') DESC,
            event_time DESC
          LIMIT {safeSampleLimit:UInt32}
        `,
        query_params: params,
      }),
    ]);

    const sr = sumRows[0];
    const weighted = Number(sr?.weighted_requests ?? 0);
    const rawSamples = Number(sr?.raw_samples ?? 0);
    const c4xx = Number(sr?.http_4xx_count ?? 0);
    const c5xx = Number(sr?.http_5xx_count ?? 0);
    const cNet = Number(sr?.net_err_count ?? 0);
    const cBiz = Number(sr?.biz_err_count ?? 0);
    const cSlow = Number(sr?.slow_count ?? 0);
    const errTotal = c4xx + c5xx + cNet + cBiz;
    const denom = Math.max(1, weighted);
    const [p50, p90, p95, p99] = parseQuantiles(sr?.quantiles);

    const summary: ApiHealthEndpointRow = {
      method,
      api_route: apiRoute,
      weighted_requests: Math.round(weighted),
      raw_samples: rawSamples,
      error_count: errTotal,
      http_4xx_count: c4xx,
      http_5xx_count: c5xx,
      net_err_count: cNet,
      biz_err_count: cBiz,
      slow_count: cSlow,
      error_rate_pct: Number(Math.min(100, (errTotal / denom) * 100).toFixed(2)),
      http_5xx_rate_pct: Number(Math.min(100, (c5xx / denom) * 100).toFixed(2)),
      biz_error_rate_pct: Number(Math.min(100, (cBiz / denom) * 100).toFixed(2)),
      p50_ms: p50,
      p90_ms: p90,
      p95_ms: p95,
      p99_ms: p99,
      top_modules: Array.isArray(sr?.top_modules) ? sr.top_modules.map(String).filter(Boolean) : [],
      top_brands: Array.isArray(sr?.top_brands) ? sr.top_brands.map(String).filter(Boolean) : [],
    };

    const statusMap = new Map<
      string,
      { code: string; kind: 'http_2xx' | 'http_4xx' | 'http_5xx' | 'network' | 'biz_error'; count: number }
    >();
    for (const s of statusRows) {
      const status = Number(s.http_status || 0);
      const cnt = Number(s.cnt || 0);
      const isBiz =
        s.event_name === '$api_biz_error' || (status >= 200 && status < 400 && s.biz_success === 'false');
      const isNet = status === 0 && s.event_name === '$api_error';
      const key = isBiz ? `biz:${s.biz_code || 'err'}` : isNet ? 'net:0' : `http:${status}`;
      const label = isBiz ? `BIZ ${s.biz_code || 'ERR'}` : isNet ? 'NET ERR (0)' : `HTTP ${status}`;
      const kind: 'http_2xx' | 'http_4xx' | 'http_5xx' | 'network' | 'biz_error' = isBiz
        ? 'biz_error'
        : isNet
          ? 'network'
          : status >= 500
            ? 'http_5xx'
            : status >= 400
              ? 'http_4xx'
              : 'http_2xx';
      const prev = statusMap.get(key);
      if (prev) prev.count += cnt;
      else statusMap.set(key, { code: label, kind, count: cnt });
    }

    const brandCounts = new Map<string, number>();
    const runtimeCounts = new Map<string, number>();
    const moduleCounts = new Map<string, number>();
    const releaseCounts = new Map<string, number>();
    const addCount = (m: Map<string, number>, k: string, n: number) =>
      m.set(k || '(unknown)', (m.get(k || '(unknown)') ?? 0) + n);
    for (const b of breakdownRows) {
      const c = Number(b.cnt || 0);
      addCount(brandCounts, b.brand, c);
      addCount(runtimeCounts, b.runtime_mode, c);
      addCount(moduleCounts, b.module_key, c);
      addCount(releaseCounts, b.release_version, c);
    }

    const sessionIds = Array.from(new Set(sampleRows.map((r) => String(r.session_id || '')).filter(Boolean)));
    const chunks = await this.listReplayChunksForSessions(filter.projectId, sessionIds);
    const replayStartByTab = new Map<string, number>();
    for (const c of chunks) {
      const key = `${c.session_id}\0${c.tab_id}`;
      const prev = replayStartByTab.get(key);
      if (prev === undefined || c.start_client_ts < prev) {
        replayStartByTab.set(key, c.start_client_ts);
      }
    }

    const samples: ApiHealthSample[] = sampleRows.map((r) => {
      const props = (r.props_str ?? {}) as Record<string, string>;
      const sid = String(r.session_id || '');
      const tabId = String(r.tab_id || 'default');
      const replayStart = replayStartByTab.get(`${sid}\0${tabId}`) ?? 0;
      const offsetMs = computeReplaySeekOffsetMs({
        targetEventClientTs: Number(r.client_ts || 0),
        replayStartClientTs: replayStart,
      });
      return {
        event_id: String(r.event_id),
        event_time: parseClickHouseUtcIso(String(r.event_time)),
        event_name: String(r.event_name),
        session_id: sid,
        tab_id: tabId,
        resolved_actor_id: String(r.resolved_actor_id ?? ''),
        method,
        api_path: props.api_path || String(r.url_path ?? '/'),
        api_route: apiRoute,
        http_status: Number(r.http_status || 0),
        net_duration_ms: Number(r.net_duration_ms || 0),
        biz_error_code: props.biz_error_code || '',
        biz_error_message: props.biz_error_message || '',
        error_message: String(r.error_message ?? ''),
        trace_id: String(r.trace_id || props.trace_id || ''),
        brand: props.brand || '',
        runtime_mode: props.runtime_mode || '',
        module_key: props.module_key || String(r.url_path ?? '/'),
        release_version: String(r.release_version ?? ''),
        seek_replay_offset_ms: offsetMs,
        has_replay: offsetMs >= 0,
      };
    });

    return {
      project_id: filter.projectId,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
      method,
      api_route: apiRoute,
      summary,
      timeseries: tsRows.map((t) => {
        const [tp50, , tp95, tp99] = parseQuantiles(t.quantiles);
        return {
          bucket: String(t.bucket),
          weighted_requests: Math.round(Number(t.weighted_requests || 0)),
          errors: Number(t.errors || 0),
          biz_errors: Number(t.biz_errors || 0),
          p50_ms: tp50,
          p95_ms: tp95,
          p99_ms: tp99,
        };
      }),
      status_breakdown: Array.from(statusMap.values()).sort((a, b) => b.count - a.count),
      breakdowns: {
        brand: buildBreakdownItems(brandCounts, Math.max(1, rawSamples)),
        runtime_mode: buildBreakdownItems(runtimeCounts, Math.max(1, rawSamples)),
        module_key: buildBreakdownItems(moduleCounts, Math.max(1, rawSamples)),
        release_version: buildBreakdownItems(releaseCounts, Math.max(1, rawSamples)),
      },
      samples,
    };
  }

  async deleteActorData(
    projectId: string,
    actorId: string
  ): Promise<{ deletedObjectKeys: string[] }> {
    // 1. Discover ALL anonymous_ids stitched to this actor BEFORE deleting identity_mappings
    const mappedAnonsRes = await this.client.query({
      query: `
        SELECT DISTINCT anonymous_id
        FROM identity_mappings FINAL
        WHERE project_id = {projectId:String}
          AND (canonical_user_id = {actorId:String} OR anonymous_id = {actorId:String})
      `,
      query_params: { projectId, actorId },
      format: 'JSONEachRow',
    });
    const mappedAnonIds = Array.from(
      new Set([
        actorId,
        ...(await mappedAnonsRes.json<{ anonymous_id: string }>()).map((r) => r.anonymous_id),
      ])
    );

    // 2. Discover sessions associated with this actor (direct user_id + all mapped anonymous_ids)
    const sessionsRes = await this.client.query({
      query: `
        SELECT DISTINCT session_id
        FROM events
        WHERE project_id = {projectId:String}
          AND (
            user_id = {actorId:String}
            OR has({anonIds:Array(String)}, anonymous_id)
          )
      `,
      query_params: { projectId, actorId, anonIds: mappedAnonIds },
      format: 'JSONEachRow',
    });
    const sessionIds = (await sessionsRes.json<{ session_id: string }>()).map((s) => s.session_id);

    let deletedObjectKeys: string[] = [];
    if (sessionIds.length > 0) {
      const chunksRes = await this.client.query({
        query: `
          SELECT DISTINCT object_key
          FROM replay_chunks_meta FINAL
          WHERE project_id = {projectId:String}
            AND has({sessionIds:Array(String)}, session_id)
        `,
        query_params: { projectId, sessionIds },
        format: 'JSONEachRow',
      });
      deletedObjectKeys = (await chunksRes.json<{ object_key: string }>()).map((c) => c.object_key);

      await this.client.command({
        query: `
          ALTER TABLE replay_chunks_meta DELETE
          WHERE project_id = {projectId:String}
            AND has({sessionIds:Array(String)}, session_id)
        `,
        query_params: { projectId, sessionIds },
        clickhouse_settings: { mutations_sync: '1' },
      });

      await this.client.command({
        query: `
          ALTER TABLE sessions_agg DELETE
          WHERE project_id = {projectId:String}
            AND has({sessionIds:Array(String)}, session_id)
        `,
        query_params: { projectId, sessionIds },
        clickhouse_settings: { mutations_sync: '1' },
      });
    }

    // 3. Delete raw events across BOTH post-login user_id and pre-login mapped anonymous_ids
    // (module_hourly_agg stores only non-PII hourly module aggregates with no actor_id column)
    await this.client.command({
      query: `
        ALTER TABLE events DELETE
        WHERE project_id = {projectId:String}
          AND (user_id = {actorId:String} OR has({anonIds:Array(String)}, anonymous_id))
      `,
      query_params: { projectId, actorId, anonIds: mappedAnonIds },
      clickhouse_settings: { mutations_sync: '1' },
    });

    // 4. Delete identity mappings synchronously BEFORE reloading identity_dict
    await this.client.command({
      query: `
        ALTER TABLE identity_mappings DELETE
        WHERE project_id = {projectId:String}
          AND (canonical_user_id = {actorId:String} OR has({anonIds:Array(String)}, anonymous_id))
      `,
      query_params: { projectId, actorId, anonIds: mappedAnonIds },
      clickhouse_settings: { mutations_sync: '1' },
    });

    await this.client
      .command({ query: `SYSTEM RELOAD DICTIONARY IF EXISTS identity_dict` })
      .catch(() => {});

    this.invalidateAnalyticsCache(projectId);
    return { deletedObjectKeys };
  }

  async deleteProjectData(projectId: string): Promise<{ deletedObjectKeys: string[] }> {
    const chunkRows = await this.queryJsonRows<{ object_key: string }>(
      'delete_project_chunks_list',
      projectId,
      {
        query: `SELECT object_key FROM replay_chunks_meta WHERE project_id = {projectId:String}`,
        query_params: { projectId },
      }
    );
    const deletedObjectKeys = chunkRows.map((c) => c.object_key);

    await this.client.command({
      query: `ALTER TABLE replay_chunks_meta DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });
    await this.client.command({
      query: `ALTER TABLE identity_mappings DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });
    await this.client.command({
      query: `ALTER TABLE sessions_agg DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });
    await this.client.command({
      query: `ALTER TABLE module_hourly_agg DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });
    await this.client.command({
      query: `ALTER TABLE error_issues_hourly_agg DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });
    await this.client.command({
      query: `ALTER TABLE api_hourly_agg DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });
    await this.client.command({
      query: `ALTER TABLE vitals_hourly_agg DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });
    await this.client.command({
      query: `ALTER TABLE events DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });

    this.invalidateAnalyticsCache(projectId);
    return { deletedObjectKeys };
  }

  // ==================== Route B3: RUM Web Vitals, Soft-Nav & Frustration ====================

  async getWebVitalsSummary(filter: VitalsQueryFilter): Promise<WebVitalsSummaryResult> {
    const fromIso = toClickHouseDateTime(new Date(filter.fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(filter.toTsMs).toISOString());
    const params: Record<string, unknown> = { projectId: filter.projectId, fromIso, toIso };
    const mvConds = [
      `project_id = {projectId:String}`,
      `hour_bucket >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))`,
      `hour_bucket <= toDateTime(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))`,
    ];
    if (filter.brand) {
      mvConds.push(`brand = {brand:String}`);
      params.brand = filter.brand;
    }
    if (filter.runtimeMode) {
      mvConds.push(`runtime_mode = {runtimeMode:String}`);
      params.runtimeMode = filter.runtimeMode;
    }
    if (filter.releaseVersion) {
      mvConds.push(`release_version = {releaseVersion:String}`);
      params.releaseVersion = filter.releaseVersion;
    }
    if (filter.moduleKey) {
      mvConds.push(`module_key = {moduleKey:String}`);
      params.moduleKey = filter.moduleKey;
    }
    if (filter.deviceType) {
      mvConds.push(`device_type = {deviceType:String}`);
      params.deviceType = filter.deviceType;
    }
    const mvWhere = mvConds.join(' AND ');

    const parseVitalQuantiles = (raw: unknown): [number, number, number, number] => {
      if (!Array.isArray(raw)) return [0, 0, 0, 0];
      return [0, 1, 2, 3].map((i) => {
        const v = Number(raw[i]);
        return Number.isFinite(v) ? v : 0;
      }) as [number, number, number, number];
    };

    const queryDim = async (
      opName: string,
      dimExpr: string,
      fallbackLabel: string
    ): Promise<WebVitalsBreakdownRow[]> => {
      const rows = await this.queryJsonRows<Record<string, unknown>>(opName, filter.projectId, {
        query: `
          SELECT
            if(${dimExpr} != '', toString(${dimExpr}), '${fallbackLabel}') AS dim_key,
            toString(metric_name) AS metric_name,
            sum(sample_count) AS sample_count,
            sum(poor_count) AS poor_count,
            quantilesTDigestMerge(0.5, 0.75, 0.9, 0.95)(value_tdigest) AS quantiles
          FROM vitals_hourly_agg
          WHERE ${mvWhere}
          GROUP BY dim_key, metric_name
          LIMIT 500
        `,
        query_params: params,
      });

      const byKey = new Map<
        string,
        {
          total: number;
          poor: number;
          p75ByMetric: Partial<Record<WebVitalMetricName, number>>;
        }
      >();
      for (const r of rows) {
        const key = String(r.dim_key || fallbackLabel);
        const metric = String(r.metric_name || '').toUpperCase() as WebVitalMetricName;
        const cnt = Number(r.sample_count ?? 0);
        const poor = Number(r.poor_count ?? 0);
        const [, p75] = parseVitalQuantiles(r.quantiles);
        const acc = byKey.get(key) ?? { total: 0, poor: 0, p75ByMetric: {} };
        acc.total += cnt;
        acc.poor += poor;
        if (ALL_WEB_VITAL_METRICS.includes(metric)) {
          acc.p75ByMetric[metric] = roundVitalMetricValue(metric, p75);
        }
        byKey.set(key, acc);
      }

      return Array.from(byKey.entries())
        .map(([key, acc]) => ({
          key,
          sample_count: acc.total,
          lcp_p75: acc.p75ByMetric.LCP ?? 0,
          inp_p75: acc.p75ByMetric.INP ?? 0,
          cls_p75: acc.p75ByMetric.CLS ?? 0,
          ttfb_p75: acc.p75ByMetric.TTFB ?? 0,
          fcp_p75: acc.p75ByMetric.FCP ?? 0,
          poor_pct: Number(((acc.poor / Math.max(1, acc.total)) * 100).toFixed(1)),
        }))
        .sort((a, b) => b.sample_count - a.sample_count || b.lcp_p75 - a.lcp_p75)
        .slice(0, 30);
    };

    const [metricRows, by_module, by_release, by_brand, by_device] = await Promise.all([
      this.queryJsonRows<Record<string, unknown>>('vitals_summary_metrics', filter.projectId, {
        query: `
          SELECT
            toString(metric_name) AS metric_name,
            sum(sample_count) AS sample_count,
            sum(good_count) AS good_count,
            sum(ni_count) AS ni_count,
            sum(poor_count) AS poor_count,
            quantilesTDigestMerge(0.5, 0.75, 0.9, 0.95)(value_tdigest) AS quantiles
          FROM vitals_hourly_agg
          WHERE ${mvWhere}
          GROUP BY metric_name
        `,
        query_params: params,
      }),
      queryDim('vitals_by_module', 'module_key', '/'),
      queryDim('vitals_by_release', 'release_version', '(unversioned)'),
      queryDim('vitals_by_brand', 'brand', '(default)'),
      queryDim('vitals_by_device', 'device_type', 'desktop'),
    ]);

    const byMetric = new Map<WebVitalMetricName, Record<string, unknown>>();
    for (const r of metricRows) {
      const m = String(r.metric_name || '').toUpperCase() as WebVitalMetricName;
      if (ALL_WEB_VITAL_METRICS.includes(m)) {
        byMetric.set(m, r);
      }
    }

    const metrics: WebVitalMetricSummary[] = ALL_WEB_VITAL_METRICS.map((metric) => {
      const r = byMetric.get(metric);
      const n = Number(r?.sample_count ?? 0);
      const good = Number(r?.good_count ?? 0);
      const ni = Number(r?.ni_count ?? 0);
      const poor = Number(r?.poor_count ?? 0);
      const denom = Math.max(1, n);
      const [rawP50, rawP75, rawP90, rawP95] = parseVitalQuantiles(r?.quantiles);
      const p50 = roundVitalMetricValue(metric, rawP50);
      const p75 = roundVitalMetricValue(metric, rawP75);
      const p90 = roundVitalMetricValue(metric, rawP90);
      const p95 = roundVitalMetricValue(metric, rawP95);
      return {
        metric,
        sample_count: n,
        p50,
        p75,
        p90,
        p95,
        good_pct: n > 0 ? Number(((good / denom) * 100).toFixed(1)) : 0,
        ni_pct: n > 0 ? Number(((ni / denom) * 100).toFixed(1)) : 0,
        poor_pct: n > 0 ? Number(((poor / denom) * 100).toFixed(1)) : 0,
        rating: n > 0 ? rateWebVital(metric, p75) : 'good',
      };
    });

    return {
      project_id: filter.projectId,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
      metrics,
      by_module,
      by_release,
      by_brand,
      by_device,
    };
  }

  async getRoutePerfSummary(filter: VitalsQueryFilter): Promise<RoutePerfSummaryResult> {
    const fromIso = toClickHouseDateTime(new Date(filter.fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(filter.toTsMs).toISOString());
    const params: Record<string, unknown> = { projectId: filter.projectId, fromIso, toIso };
    const prewhereBase = [
      `project_id = {projectId:String}`,
      `event_type = '$vital'`,
      `toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))`,
      `toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))`,
      `event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')`,
      `event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')`,
    ];
    if (filter.releaseVersion) {
      prewhereBase.push(`release_version = {releaseVersion:String}`);
      params.releaseVersion = filter.releaseVersion;
    }
    if (filter.deviceType) {
      prewhereBase.push(`toString(device_type) = {deviceType:String}`);
      params.deviceType = filter.deviceType;
    }
    const whereConds: string[] = [];
    if (filter.brand) {
      whereConds.push(`props_str['brand'] = {brand:String}`);
      params.brand = filter.brand;
    }
    if (filter.runtimeMode) {
      whereConds.push(`props_str['runtime_mode'] = {runtimeMode:String}`);
      params.runtimeMode = filter.runtimeMode;
    }
    if (filter.moduleKey) {
      whereConds.push(`if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)) = {moduleKey:String}`);
      params.moduleKey = filter.moduleKey;
    }
    const prewhereSql = prewhereBase.join(' AND ');
    const whereClause = whereConds.length > 0 ? `WHERE ${whereConds.join(' AND ')}` : '';

    // Single scan for long_tasks (computing both grand_total via window sum and top 20 scripts)
    // plus PREWHERE + primary-key toStartOfHour(event_time) pruning on both queries.
    const [routeRows, ltScriptRows] = await Promise.all([
      this.queryJsonRows<Record<string, unknown>>('route_perf_summary', filter.projectId, {
        query: `
          SELECT
            if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)) AS module_key,
            props_str['from_module_key'] AS from_module_key,
            if(props_str['transition_type'] != '', props_str['transition_type'], 'spa_push') AS transition_type,
            count() AS sample_count,
            quantilesTDigest(0.5, 0.75, 0.95)(toFloat64(props_num['route_change_ms'])) AS rc_quantiles,
            quantileTDigest(0.75)(toFloat64(props_num['api_settle_ms'])) AS api_settle_p75,
            avg(toFloat64(props_num['long_task_count'])) AS avg_long_tasks,
            quantileTDigest(0.75)(toFloat64(props_num['total_blocking_ms'])) AS total_blocking_p75,
            groupUniqArrayIf(3)(props_str['brand'], props_str['brand'] != '') AS top_brands
          FROM events
          PREWHERE ${prewhereSql} AND event_name = '$route_perf'
          ${whereClause}
          GROUP BY module_key, from_module_key, transition_type
          ORDER BY rc_quantiles[2] DESC, sample_count DESC
          LIMIT 40
        `,
        query_params: params,
      }),
      this.queryJsonRows<Record<string, unknown>>('long_tasks_scripts', filter.projectId, {
        query: `
          SELECT
            script_url,
            cnt,
            p95_ms,
            total_blocking_ms,
            sum(cnt) OVER () AS grand_total
          FROM (
            SELECT
              if(props_str['script_url'] != '', props_str['script_url'], '(inline/unknown)') AS script_url,
              count() AS cnt,
              quantileTDigest(0.95)(toFloat64(props_num['duration_ms'])) AS p95_ms,
              sum(if(mapContains(props_num, 'blocking_ms'), toFloat64(props_num['blocking_ms']), greatest(0.0, toFloat64(props_num['duration_ms']) - 50.0))) AS total_blocking_ms
            FROM events
            PREWHERE ${prewhereSql} AND event_name = '$long_task'
            ${whereClause}
            GROUP BY script_url
          )
          ORDER BY total_blocking_ms DESC, cnt DESC
          LIMIT 20
        `,
        query_params: params,
      }),
    ]);

    const routes: RoutePerfRow[] = routeRows.map((r) => {
      const q = Array.isArray(r.rc_quantiles) ? r.rc_quantiles : [0, 0, 0];
      const safeNum = (v: unknown) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.round(n) : 0;
      };
      const avgLt = Number(r.avg_long_tasks ?? 0);
      return {
        module_key: String(r.module_key || '/'),
        from_module_key: String(r.from_module_key || ''),
        transition_type: String(r.transition_type || 'spa_push'),
        sample_count: Number(r.sample_count ?? 0),
        route_change_p50_ms: safeNum(q[0]),
        route_change_p75_ms: safeNum(q[1]),
        route_change_p95_ms: safeNum(q[2]),
        api_settle_p75_ms: safeNum(r.api_settle_p75),
        avg_long_tasks: Number.isFinite(avgLt) ? Number(avgLt.toFixed(2)) : 0,
        total_blocking_p75_ms: safeNum(r.total_blocking_p75),
        top_brands: Array.isArray(r.top_brands) ? r.top_brands.map(String) : [],
      };
    });

    const long_task_scripts: LongTaskScriptRow[] = ltScriptRows.map((r) => ({
      script_url: String(r.script_url || '(inline/unknown)'),
      count: Number(r.cnt ?? 0),
      p95_ms: Number.isFinite(Number(r.p95_ms)) ? Math.round(Number(r.p95_ms)) : 0,
      total_blocking_ms: Number.isFinite(Number(r.total_blocking_ms))
        ? Math.round(Number(r.total_blocking_ms))
        : 0,
    }));

    const longTasksTotal =
      ltScriptRows.length > 0
        ? Number(
            ltScriptRows[0].grand_total ??
              ltScriptRows.reduce((s, r) => s + Number(r.cnt ?? 0), 0)
          )
        : 0;

    return {
      project_id: filter.projectId,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
      routes,
      long_tasks_total: longTasksTotal,
      long_task_scripts,
    };
  }

  async getFrustrationSummary(filter: FrustrationQueryFilter): Promise<FrustrationSummaryResult> {
    const fromIso = toClickHouseDateTime(new Date(filter.fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(filter.toTsMs).toISOString());
    const limit = Math.max(1, Math.min(100, filter.limit ?? 30));
    const params: Record<string, unknown> = {
      projectId: filter.projectId,
      fromIso,
      toIso,
      limit,
    };
    const prewhereConds = [
      `project_id = {projectId:String}`,
      `event_type = '$frustration'`,
      `event_name IN ('$rage_click', '$dead_click')`,
      `toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))`,
      `toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))`,
      `event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')`,
      `event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')`,
    ];
    if (filter.releaseVersion) {
      prewhereConds.push(`release_version = {releaseVersion:String}`);
      params.releaseVersion = filter.releaseVersion;
    }
    const whereConds: string[] = [];
    if (filter.brand) {
      whereConds.push(`props_str['brand'] = {brand:String}`);
      params.brand = filter.brand;
    }
    if (filter.runtimeMode) {
      whereConds.push(`props_str['runtime_mode'] = {runtimeMode:String}`);
      params.runtimeMode = filter.runtimeMode;
    }
    if (filter.moduleKey) {
      whereConds.push(`if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)) = {moduleKey:String}`);
      params.moduleKey = filter.moduleKey;
    }
    const prewhereSql = prewhereConds.join(' AND ');
    const whereClause = whereConds.length > 0 ? `WHERE ${whereConds.join(' AND ')}` : '';

    const [totalsRows, hotspotRows] = await Promise.all([
      this.queryJsonRows<Record<string, unknown>>('frustration_totals', filter.projectId, {
        query: `
          SELECT
            countIf(event_name = '$rage_click') AS total_rage_clicks,
            countIf(event_name = '$dead_click') AS total_dead_clicks,
            uniq(session_id) AS affected_sessions
          FROM events
          PREWHERE ${prewhereSql}
          ${whereClause}
        `,
        query_params: params,
      }),
      this.queryJsonRows<Record<string, unknown>>('frustration_hotspots', filter.projectId, {
        query: `
          SELECT
            toString(event_name) AS event_name,
            if(props_str['target_selector'] != '', props_str['target_selector'], '(unknown)') AS target_selector,
            if(props_str['target_tag'] != '', props_str['target_tag'], 'unknown') AS target_tag,
            if(props_str['module_key'] != '', props_str['module_key'], toString(url_path)) AS module_key,
            count() AS cnt,
            uniq(coalesce(nullIf(user_id, ''), nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''), anonymous_id)) AS affected_actors,
            uniq(session_id) AS affected_sessions,
            groupUniqArrayIf(3)(props_str['brand'], props_str['brand'] != '') AS top_brands,
            groupUniqArrayIf(3)(props_str['runtime_mode'], props_str['runtime_mode'] != '') AS top_runtime_modes,
            argMax(session_id, event_time) AS sample_session_id,
            argMax(tab_id, event_time) AS sample_tab_id,
            argMax(toString(event_id), event_time) AS sample_event_id,
            argMax(client_ts, event_time) AS sample_client_ts,
            max(event_time) AS last_seen_at
          FROM events
          PREWHERE ${prewhereSql}
          ${whereClause}
          GROUP BY event_name, target_selector, target_tag, module_key
          ORDER BY cnt DESC, affected_sessions DESC
          LIMIT {limit:UInt32}
        `,
        query_params: params,
      }),
    ]);

    const sessionIds = Array.from(
      new Set(hotspotRows.map((r) => String(r.sample_session_id || '')).filter(Boolean))
    );
    const replayStartMap = new Map<string, number>();
    if (sessionIds.length > 0) {
      const replayRows = await this.queryJsonRows<{
        session_id: string;
        tab_id: string;
        start_ts: string | number;
      }>('frustration_replay_starts', filter.projectId, {
        query: `
          SELECT session_id, tab_id, min(start_client_ts) AS start_ts
          FROM replay_chunks_meta
          WHERE project_id = {projectId:String} AND session_id IN ({sessionIds:Array(String)})
          GROUP BY session_id, tab_id
        `,
        query_params: { projectId: filter.projectId, sessionIds },
      });
      for (const rr of replayRows) {
        replayStartMap.set(`${rr.session_id}\0${rr.tab_id}`, Number(rr.start_ts ?? 0));
      }
    }

    const hotspots: FrustrationHotspotRow[] = hotspotRows.map((r) => {
      const sessionId = String(r.sample_session_id || '');
      const tabId = String(r.sample_tab_id || 'default');
      const replayStart = replayStartMap.get(`${sessionId}\0${tabId}`) ?? 0;
      const offsetMs = computeReplaySeekOffsetMs({
        targetEventClientTs: Number(r.sample_client_ts ?? 0),
        replayStartClientTs: replayStart,
      });
      return {
        event_name:
          String(r.event_name) === '$dead_click' ? '$dead_click' : '$rage_click',
        target_selector: String(r.target_selector || '(unknown)'),
        target_tag: String(r.target_tag || 'unknown'),
        module_key: String(r.module_key || '/'),
        count: Number(r.cnt ?? 0),
        affected_actors: Number(r.affected_actors ?? 0),
        affected_sessions: Number(r.affected_sessions ?? 0),
        top_brands: Array.isArray(r.top_brands) ? r.top_brands.map(String) : [],
        top_runtime_modes: Array.isArray(r.top_runtime_modes)
          ? r.top_runtime_modes.map(String)
          : [],
        sample_session_id: sessionId,
        sample_tab_id: tabId,
        sample_event_id: String(r.sample_event_id || ''),
        sample_seek_replay_offset_ms: offsetMs,
        sample_has_replay: offsetMs >= 0,
        last_seen_at: parseClickHouseUtcIso(r.last_seen_at),
      };
    });

    const t = totalsRows[0];
    return {
      project_id: filter.projectId,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
      total_rage_clicks: Number(t?.total_rage_clicks ?? 0),
      total_dead_clicks: Number(t?.total_dead_clicks ?? 0),
      affected_sessions: Number(t?.affected_sessions ?? 0),
      hotspots,
    };
  }

  async ping(): Promise<DependencyHealth> {
    const start = performance.now();
    try {
      const res = await this.client.ping();
      const latency_ms = Number((performance.now() - start).toFixed(2));
      if (!res.success) {
        return {
          ok: false,
          latency_ms,
          error: res.error instanceof Error ? res.error.message : 'ClickHouse ping failed',
        };
      }
      return { ok: true, latency_ms };
    } catch (err) {
      return {
        ok: false,
        latency_ms: Number((performance.now() - start).toFixed(2)),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private publishClickHouseDiagnosticsMetrics(diag: EngineDiagnostics): void {
    const ch = diag.clickhouse;
    if (!this.metrics || !ch) return;

    this.metrics
      .gauge(
        'prooftrace_clickhouse_max_parts_per_partition',
        'Maximum active parts in any single ClickHouse partition'
      )
      .set(ch.max_parts_per_partition);
    this.metrics
      .gauge(
        'prooftrace_clickhouse_total_active_parts',
        'Total active MergeTree parts across the ClickHouse database'
      )
      .set(ch.total_active_parts);
    this.metrics
      .gauge(
        'prooftrace_clickhouse_unfinished_mutations',
        'Current count of unfinished ClickHouse mutations'
      )
      .set(ch.unfinished_mutations);
    this.metrics
      .gauge(
        'prooftrace_clickhouse_failed_mutations',
        'Current count of failed ClickHouse mutations'
      )
      .set(ch.failed_mutations);
    if (ch.identity_dict_status || ch.identity_dict_last_exception) {
      const dictHealthy = isClickHouseDictionaryHealthy(
        ch.identity_dict_status,
        ch.identity_dict_last_exception
      );
      this.metrics
        .gauge(
          'prooftrace_clickhouse_identity_dict_healthy',
          'Whether ClickHouse identity_dict is healthy (1=LOADED/LOADED_AND_RELOADING/LOADING/clean lazy NOT_LOADED, 0=unhealthy)'
        )
        .set(dictHealthy ? 1 : 0);
    }
    if (ch.identity_dict_bytes !== undefined) {
      this.metrics
        .gauge(
          'prooftrace_clickhouse_identity_dict_bytes',
          'Memory allocated in bytes by ClickHouse identity_dict'
        )
        .set(ch.identity_dict_bytes);
    }
    this.metrics
      .gauge(
        'prooftrace_clickhouse_slow_queries_1h',
        'Number of ProofTrace ClickHouse queries slower than 2s in the last hour'
      )
      .set(ch.slow_queries_1h.length);
  }

  async getEngineDiagnostics(): Promise<EngineDiagnostics> {
    const now = Date.now();
    if (this.cachedDiagnostics && this.cachedDiagnostics.expiresAt > now) {
      return this.cachedDiagnostics.value;
    }
    if (this.inFlightDiagnostics) {
      return this.inFlightDiagnostics;
    }

    const fetchDiag = async (): Promise<EngineDiagnostics> => {
      const [topEvents, topReplays, partsRows, mutRows, dictRows, slowRows] = await Promise.all([
        // Query lightweight pre-aggregated sessions_agg instead of scanning raw events partition
        this.queryJsonRows<Record<string, string | number>>('diag_top_projects', undefined, {
          query: `
            SELECT
              project_id,
              greatest(
                sum(pv_count + custom_event_count + js_error_count + api_error_count),
                count()
              ) AS events_24h,
              sum(js_error_count + api_error_count) AS errors_24h
            FROM sessions_agg
            WHERE session_date >= today() - 1
              AND end_time >= now() - INTERVAL 24 HOUR
            GROUP BY project_id
            ORDER BY events_24h DESC
            LIMIT 20
          `,
        }).catch(() => [] as Array<Record<string, string | number>>),
        this.queryJsonRows<Record<string, string | number>>('diag_top_replays', undefined, {
          query: `
            SELECT
              project_id,
              count() AS replay_chunks_24h,
              sum(byte_size) AS replay_bytes_24h
            FROM replay_chunks_meta
            WHERE created_at >= now() - INTERVAL 24 HOUR
            GROUP BY project_id
          `,
        }).catch(() => [] as Array<Record<string, string | number>>),
        this.queryJsonRows<Record<string, string | number>>('diag_parts', undefined, {
          query: `
            SELECT
              max(part_cnt) AS max_parts_per_partition,
              sum(part_cnt) AS total_active_parts
            FROM (
              SELECT table, partition, count() AS part_cnt
              FROM system.parts
              WHERE active = 1 AND database = {db:String}
              GROUP BY table, partition
            )
          `,
          query_params: { db: this.database },
        }).catch(() => [] as Array<Record<string, string | number>>),
        this.queryJsonRows<Record<string, string | number>>('diag_mutations', undefined, {
          query: `
            SELECT
              countIf(is_done = 0) AS unfinished_mutations,
              countIf(latest_fail_reason != '') AS failed_mutations
            FROM system.mutations
            WHERE database = {db:String}
          `,
          query_params: { db: this.database },
        }).catch(() => [] as Array<Record<string, string | number>>),
        this.queryJsonRows<Record<string, string | number>>('diag_dict', undefined, {
          query: `
            SELECT status, bytes_allocated, element_count, last_exception
            FROM system.dictionaries
            WHERE database = {db:String} AND name = 'identity_dict'
            LIMIT 1
          `,
          query_params: { db: this.database },
        }).catch(() => [] as Array<Record<string, string | number>>),
        this.queryJsonRows<Record<string, string | number>>('diag_slow_queries', undefined, {
          query: `
            SELECT
              query_id,
              query_duration_ms AS duration_ms,
              read_rows,
              memory_usage AS memory_bytes,
              log_comment
            FROM system.query_log
            WHERE type = 'QueryFinish'
              AND event_time >= now() - INTERVAL 1 HOUR
              AND query_duration_ms >= 2000
              AND startsWith(query_id, 'pt_')
            ORDER BY query_duration_ms DESC
            LIMIT 10
          `,
        }).catch(() => [] as Array<Record<string, string | number>>),
      ]);

      const replayMap = new Map(topReplays.map((r) => [String(r.project_id), r]));
      const eventMap = new Map(topEvents.map((e) => [String(e.project_id), e]));
      const projectIds = new Set<string>([...eventMap.keys(), ...replayMap.keys()]);

      const top_projects_24h = Array.from(projectIds)
        .map((pid) => ({
          project_id: pid,
          events_24h: Number(eventMap.get(pid)?.events_24h ?? 0),
          errors_24h: Number(eventMap.get(pid)?.errors_24h ?? 0),
          replay_chunks_24h: Number(replayMap.get(pid)?.replay_chunks_24h ?? 0),
          replay_bytes_24h: Number(replayMap.get(pid)?.replay_bytes_24h ?? 0),
        }))
        .sort((a, b) => b.events_24h - a.events_24h || b.replay_bytes_24h - a.replay_bytes_24h)
        .slice(0, 20);

      const parts = partsRows[0] ?? {};
      const muts = mutRows[0] ?? {};
      const dict = dictRows[0];

      const dictStatus = dict?.status ? String(dict.status) : undefined;
      const dictLastException =
        typeof dict?.last_exception === 'string' && dict.last_exception.trim() !== ''
          ? dict.last_exception.trim()
          : undefined;

      // Auto-warm lazy-loaded identity_dict after a ClickHouse restart (rate-limited, fire-and-forget)
      if (
        dictStatus === 'NOT_LOADED' &&
        !dictLastException &&
        Date.now() - this.lastIdentityDictWarmupAt >= IDENTITY_DICT_WARMUP_INTERVAL_MS
      ) {
        this.lastIdentityDictWarmupAt = Date.now();
        void this.queryJsonRows<Record<string, unknown>>('warmup_identity_dict', undefined, {
          query: `SELECT dictHas('identity_dict', ('', '')) AS warmed`,
        }).catch(() => {});
      }

      const diag: EngineDiagnostics = {
        engine: 'clickhouse',
        top_projects_24h,
        clickhouse: {
          max_parts_per_partition: Number(parts.max_parts_per_partition ?? 0),
          total_active_parts: Number(parts.total_active_parts ?? 0),
          unfinished_mutations: Number(muts.unfinished_mutations ?? 0),
          failed_mutations: Number(muts.failed_mutations ?? 0),
          identity_dict_status: dictStatus,
          ...(dictLastException ? { identity_dict_last_exception: dictLastException } : {}),
          identity_dict_bytes:
            dict?.bytes_allocated !== undefined ? Number(dict.bytes_allocated) : undefined,
          identity_dict_elements:
            dict?.element_count !== undefined ? Number(dict.element_count) : undefined,
          slow_queries_1h: slowRows.map((s) => ({
            query_id: String(s.query_id ?? ''),
            duration_ms: Number(s.duration_ms ?? 0),
            read_rows: Number(s.read_rows ?? 0),
            memory_bytes: Number(s.memory_bytes ?? 0),
            log_comment: String(s.log_comment ?? ''),
          })),
        },
      };

      this.publishClickHouseDiagnosticsMetrics(diag);
      if (this.diagnosticsCacheTtlMs > 0) {
        this.cachedDiagnostics = {
          value: diag,
          expiresAt: Date.now() + this.diagnosticsCacheTtlMs,
        };
      }
      return diag;
    };

    this.inFlightDiagnostics = fetchDiag().finally(() => {
      this.inFlightDiagnostics = null;
    });
    return this.inFlightDiagnostics;
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  // ==================== Cybersecurity Analytics ====================

  private async querySecurityEventRows(
    projectId: string,
    fromTsMs: number,
    toTsMs: number,
    extraWhere = '',
    extraParams: Record<string, unknown> = {}
  ): Promise<SecurityEventRow[]> {
    const fromIso = toClickHouseDateTime(new Date(fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(toTsMs).toISOString());
    const rows = await this.queryJsonRows<Record<string, unknown>>(
      'security_events_rows',
      projectId,
      {
        query: `
          SELECT
            toString(event_id) AS event_id,
            event_time,
            client_ts,
            toString(event_type) AS event_type,
            toString(event_name) AS event_name,
            session_id,
            tab_id,
            coalesce(
              nullIf(user_id, ''),
              nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
              anonymous_id
            ) AS resolved_actor_id,
            url,
            toString(url_path) AS url_path,
            toString(country) AS country,
            toString(device_type) AS device_type,
            toString(browser_name) AS browser_name,
            toString(release_version) AS release_version,
            http_status,
            props_str,
            props_num
          FROM events
          PREWHERE project_id = {projectId:String}
            AND event_type = '$security'
            AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
            AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
            AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
            AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
          ${extraWhere}
          ORDER BY event_time DESC
          LIMIT 50000
        `,
        query_params: { projectId, fromIso, toIso, ...extraParams },
      }
    );

    return rows.map((r) => {
      const iso = parseClickHouseUtcIso(r.event_time);
      return {
        event_id: String(r.event_id),
        event_time: iso,
        event_time_ms: Date.parse(iso),
        client_ts: Number(r.client_ts || 0),
        event_type: String(r.event_type || '$security'),
        event_name: String(r.event_name || ''),
        session_id: String(r.session_id || ''),
        tab_id: String(r.tab_id || 'default'),
        resolved_actor_id: String(r.resolved_actor_id || ''),
        url: String(r.url || ''),
        url_path: String(r.url_path || '/'),
        country: String(r.country || ''),
        device_type: String(r.device_type || ''),
        browser_name: String(r.browser_name || ''),
        release_version: String(r.release_version || ''),
        http_status: Number(r.http_status || 0),
        props_str: (r.props_str as Record<string, string>) ?? {},
        props_num: (r.props_num as Record<string, number>) ?? {},
      };
    });
  }

  private async fetchReplayStartMapForSecurity(
    projectId: string,
    sessionIds: string[]
  ): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    const unique = Array.from(new Set(sessionIds.filter(Boolean))).slice(0, 200);
    if (unique.length === 0) return map;
    const rows = await this.queryJsonRows<{ session_id: string; tab_id: string; start_ts: string | number }>(
      'security_replay_starts',
      projectId,
      {
        query: `
          SELECT session_id, tab_id, min(start_client_ts) AS start_ts
          FROM replay_chunks_meta
          WHERE project_id = {projectId:String} AND session_id IN ({sessionIds:Array(String)})
          GROUP BY session_id, tab_id
        `,
        query_params: { projectId, sessionIds: unique },
      }
    );
    for (const r of rows) {
      map.set(`${r.session_id}\0${r.tab_id}`, Number(r.start_ts || 0));
    }
    return map;
  }

  async getSecurityPostureReport(
    projectId: string,
    fromTsMs: number,
    toTsMs: number,
    allowedDomains: string[] = []
  ): Promise<SecurityPostureReport> {
    const rows = await this.querySecurityEventRows(projectId, fromTsMs, toTsMs);
    return computeSecurityPostureFromRows({
      projectId,
      fromTsMs,
      toTsMs,
      rows,
      allowedDomains,
    });
  }

  async getSecurityIncidentsAggregates(
    filter: SecurityIncidentQueryFilter
  ): Promise<SecurityIncidentAggregateRow[]> {
    const rows = await this.querySecurityEventRows(filter.projectId, filter.fromTsMs, filter.toTsMs);
    return computeSecurityIncidentAggregatesFromRows(rows);
  }

  async getSecurityIncidentDetailAnalytics(
    projectId: string,
    fingerprint: string,
    fromTsMs: number,
    toTsMs: number,
    sampleLimit = 20
  ): Promise<SecurityIncidentDetailAnalytics> {
    const rows = (await this.querySecurityEventRows(projectId, fromTsMs, toTsMs)).filter(
      (r) => extractSecurityFieldsFromRow(r).fingerprint === fingerprint
    );
    const replayMap = await this.fetchReplayStartMapForSecurity(
      projectId,
      rows.map((r) => r.session_id)
    );
    return computeSecurityIncidentDetailFromRows({
      rows,
      replayStartMap: replayMap,
      sampleLimit,
    });
  }

  async getActorRiskProfile(
    projectId: string,
    actorId: string,
    fromTsMs: number,
    toTsMs: number,
    policyMatches: SecurityPolicyListEntry[] = []
  ): Promise<SecurityActorRiskProfile> {
    const secRows = (await this.querySecurityEventRows(projectId, fromTsMs, toTsMs)).filter(
      (r) => r.resolved_actor_id === actorId
    );
    const fromIso = toClickHouseDateTime(new Date(fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(toTsMs).toISOString());
    const errRows = await this.queryJsonRows<{ cnt: string | number }>(
      'actor_risk_4xx_count',
      projectId,
      {
        query: `
          SELECT count() AS cnt
          FROM events
          PREWHERE project_id = {projectId:String}
            AND event_type = '$network'
            AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
            AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
          WHERE http_status IN (401, 403, 404)
            AND coalesce(
              nullIf(user_id, ''),
              nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
              anonymous_id
            ) = {actorId:String}
        `,
        query_params: { projectId, fromIso, toIso, actorId },
      }
    );
    const replayMap = await this.fetchReplayStartMapForSecurity(
      projectId,
      secRows.map((r) => r.session_id)
    );
    return computeActorRiskProfileFromRows({
      projectId,
      actorId,
      fromTsMs,
      toTsMs,
      securityRows: secRows,
      api4xx401403Count: Number(errRows[0]?.cnt ?? 0),
      replayStartMap: replayMap,
      policyMatches,
    });
  }

  async getSecurityAutomationClusters(
    projectId: string,
    fromTsMs: number,
    toTsMs: number,
    limit = 20
  ): Promise<SecurityAutomationClustersReport> {
    const fromIso = toClickHouseDateTime(new Date(fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(toTsMs).toISOString());

    const [epRawRows, botRawRows] = await Promise.all([
      this.queryJsonRows<Record<string, unknown>>(
        'security_automation_write_action_sessions',
        projectId,
        {
          query: `
            SELECT
              session_id,
              any(anonymous_id) AS anonymous_id,
              argMin(url_path, event_time) AS entry_path,
              argMinIf(_api_route, event_time, _is_write_action = 1) AS target_api_route,
              argMinIf(_api_method, event_time, _is_write_action = 1) AS target_api_method,
              any(browser_name) AS browser_name,
              any(os_name) AS os_name,
              uniq(url_path) AS uniq_paths,
              countIf(event_type = '$identify' OR user_id != '') AS identified_cnt,
              countIf(event_type = '$pageleave') AS pageleave_cnt,
              minIf(_ev_time_ms, event_type = '$pageview') AS pv_ms,
              minIf(_ev_time_ms, _is_write_action = 1) AS action_ms,
              min(_ev_time_ms) AS first_ms,
              max(_ev_time_ms) AS last_ms,
              anyIf(error_message, event_type = '$error' AND error_message != '') AS co_error,
              countIf(event_type = '$error') AS error_cnt
            FROM (
              SELECT
                session_id,
                anonymous_id,
                user_id,
                url_path,
                event_type,
                event_time,
                toUnixTimestamp64Milli(event_time) AS _ev_time_ms,
                browser_name,
                os_name,
                error_message,
                coalesce(nullIf(props_str['api_route'], ''), props_str['api_path']) AS _api_route,
                upper(coalesce(nullIf(props_str['method'], ''), '')) AS _api_method,
                toUInt8(
                  (
                    (event_type = 'custom' AND event_name = '$api_action')
                    OR (
                      event_type = '$network'
                      AND (
                        _api_method IN ('POST', 'PUT', 'PATCH', 'DELETE')
                        OR http_status >= 400
                      )
                    )
                  ) AND _api_route NOT IN ('', '/:other')
                ) AS _is_write_action
              FROM events
              PREWHERE project_id = {projectId:String}
                AND event_type IN ('$pageview', '$pageleave', '$heartbeat', '$subview', 'custom', '$error', '$identify', '$network', '$security')
                AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
                AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
                AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
                AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
            )
            GROUP BY session_id
            HAVING target_api_route != ''
            ORDER BY last_ms DESC
            LIMIT 2000
          `,
          query_params: { projectId, fromIso, toIso },
        }
      ),
      this.queryJsonRows<Record<string, unknown>>(
        'security_automation_bot_signals',
        projectId,
        {
          query: `
            SELECT
              session_id,
              anonymous_id,
              url_path,
              coalesce(props_str['api_route'], '') AS api_route,
              coalesce(props_str['anomaly_kind'], '') AS anomaly_kind,
              browser_name,
              os_name,
              coalesce(props_str['signal_flags'], '') AS signal_flags,
              coalesce(props_num['bot_kinematics_score'], 0) AS kinematics_score,
              coalesce(props_str['som_overlay_detected'], '') AS som_overlay_detected,
              coalesce(props_num['page_depth'], 1) AS page_depth,
              toUnixTimestamp64Milli(event_time) AS event_time_ms
            FROM events
            PREWHERE project_id = {projectId:String}
              AND event_type = '$security'
              AND event_name = '$sec_bot_signal'
              AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
              AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
              AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
              AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
            ORDER BY event_time DESC
            LIMIT 2000
          `,
          query_params: { projectId, fromIso, toIso },
        }
      ),
    ]);

    const actionSessions: WriteActionSessionRow[] = epRawRows.map((r) => {
      const pvMs = Number(r.pv_ms ?? 0);
      const actionMs = Number(r.action_ms ?? 0);
      const firstMs = Number(r.first_ms ?? 0);
      const lastMs = Number(r.last_ms ?? 0);
      const coError = String(r.co_error ?? '');
      return {
        session_id: String(r.session_id ?? ''),
        anonymous_id: String(r.anonymous_id ?? ''),
        entry_path: String(r.entry_path ?? '/'),
        target_api_route: String(r.target_api_route ?? ''),
        target_api_method: String(r.target_api_method ?? ''),
        browser_name: String(r.browser_name ?? ''),
        os_name: String(r.os_name ?? ''),
        uniq_paths: Number(r.uniq_paths ?? 1),
        identified: Number(r.identified_cnt ?? 0) > 0,
        has_pageleave: Number(r.pageleave_cnt ?? 0) > 0,
        pv_to_action_s:
          pvMs > 0 && actionMs >= pvMs ? Number(((actionMs - pvMs) / 1000).toFixed(2)) : null,
        post_action_exit_s:
          actionMs > 0 && lastMs >= actionMs
            ? Number(((lastMs - actionMs) / 1000).toFixed(2))
            : null,
        co_occurring_error: coError,
        has_error: Number(r.error_cnt ?? 0) > 0 || coError.length > 0,
        first_seen_ms: firstMs || fromTsMs,
        last_seen_ms: lastMs || toTsMs,
      };
    });

    const botSignalRows: BotSignalSessionRow[] = botRawRows.map((r) => ({
      session_id: String(r.session_id ?? ''),
      anonymous_id: String(r.anonymous_id ?? ''),
      url_path: String(r.url_path ?? '/'),
      api_route: String(r.api_route ?? ''),
      anomaly_kind: String(r.anomaly_kind ?? ''),
      browser_name: String(r.browser_name ?? ''),
      os_name: String(r.os_name ?? ''),
      signal_flags: String(r.signal_flags ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      kinematics_score: Number(r.kinematics_score ?? 0),
      som_overlay_detected: String(r.som_overlay_detected ?? '') === 'true',
      page_depth: Number(r.page_depth ?? 1),
      event_time_ms: Number(r.event_time_ms ?? fromTsMs),
    }));

    return computeAutomationClustersFromData({
      projectId,
      fromTsMs,
      toTsMs,
      actionSessions,
      botSignalRows,
      limit,
    });
  }

  private mapTimelineRow(r: Record<string, unknown>): TimelineEvent {
    const eventTimeIso = parseClickHouseUtcIso(r.event_time);
    const clientTs = Number(r.client_ts);
    const replayStartTs = Number(r.replay_start_ts ?? 0);

    return {
      project_id: String(r.project_id),
      event_time: eventTimeIso,
      event_time_ms: Date.parse(eventTimeIso),
      client_ts: clientTs,
      ingested_at: String(r.ingested_at),
      event_id: String(r.event_id),
      seq_id: Number(r.seq_id),
      event_type: r.event_type as TimelineEvent['event_type'],
      event_name: String(r.event_name),
      session_id: String(r.session_id),
      tab_id: String(r.tab_id),
      anonymous_id: String(r.anonymous_id),
      user_id: String(r.user_id ?? ''),
      resolved_actor_id: String(r.resolved_actor_id),
      url: String(r.url ?? ''),
      url_path: String(r.url_path ?? '/'),
      referrer_domain: String(r.referrer_domain ?? ''),
      utm_source: String(r.utm_source ?? ''),
      utm_medium: String(r.utm_medium ?? ''),
      utm_campaign: String(r.utm_campaign ?? ''),
      country: String(r.country ?? ''),
      region: String(r.region ?? ''),
      device_type: String(r.device_type ?? ''),
      os_name: String(r.os_name ?? ''),
      browser_name: String(r.browser_name ?? ''),
      release_version: String(r.release_version ?? ''),
      active_duration_ms: Number(r.active_duration_ms ?? 0),
      max_scroll_pct: Number(r.max_scroll_pct ?? 0),
      http_status: Number(r.http_status ?? 0),
      net_duration_ms: Number(r.net_duration_ms ?? 0),
      trace_id: String(r.trace_id ?? ''),
      error_fingerprint: String(r.error_fingerprint ?? ''),
      error_message: String(r.error_message ?? ''),
      props_str: (r.props_str as Record<string, string>) ?? {},
      props_num: (r.props_num as Record<string, number>) ?? {},
      seek_replay_offset_ms: computeReplaySeekOffsetMs({
        targetEventClientTs: clientTs,
        replayStartClientTs: replayStartTs,
      }),
    };
  }
}
