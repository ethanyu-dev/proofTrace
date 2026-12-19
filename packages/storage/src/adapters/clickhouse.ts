import crypto from 'node:crypto';
import { createClient, type ClickHouseClient } from '@clickhouse/client-web';
import {
  computeReplaySeekOffsetMs,
  type CohortCompareRequest,
  type CohortCompareResult,
  type FunnelDropoffError,
  type FunnelRequest,
  type FunnelResult,
  type FunnelStepResult,
  type FunnelStepSessionsRequest,
  type FunnelStepSessionsResult,
  type IdentityMapping,
  type ModuleUsageReport,
  type NormalizedEvent,
  type OverviewMetrics,
  type ReadonlyQueryResult,
  type ReplayChunkMeta,
  type SessionNarrativeResult,
  type SessionSummary,
  type TimelineEvent,
  type UserActivitySummary,
} from '@prooftrace/protocol';
import {
  buildSessionNarrative,
  computeCohortComparisonFromSplitRows,
  computeModuleUsageReport,
  computeUserActivitySummaries,
  type AnalyticsEventRow,
  type ModuleUsageQueryFilter,
  type UserActivityQueryFilter,
} from '../analytics-compute.js';
import { prepareSafeReadonlySql } from '../safe-sql.js';
import type { AnalyticsStore, SessionFilter } from '../interfaces.js';
import {
  DEFAULT_QUERY_BUCKETS_SEC,
  getRequestContext,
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
  queryTimeoutSec?: number;
  maxRowsToRead?: string;
  maxMemoryUsage?: string;
  analyticsMaxRows?: number;
  slowQueryMs?: number;
  metrics?: MetricsRegistry;
  logger?: StructuredLogger;
}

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
  private readonly queryTimeoutSec: number;
  private readonly maxRowsToRead: string;
  private readonly maxMemoryUsage: string;
  private readonly analyticsMaxRows: number;
  private readonly slowQueryMs: number;
  private readonly username: string;
  private readonly password: string;
  private readonly database: string;
  private readonly metrics?: MetricsRegistry;
  private readonly logger?: StructuredLogger;

  constructor(config: ClickHouseConfig) {
    this.defaultAsyncInsert = config.defaultAsyncInsert ?? false;
    this.asyncInsertBusyTimeoutMs = config.asyncInsertBusyTimeoutMs ?? 2000;
    this.replayMetaAsyncInsert = config.replayMetaAsyncInsert ?? true;
    this.queryTimeoutSec = Math.max(2, config.queryTimeoutSec ?? 15);
    this.maxRowsToRead = config.maxRowsToRead ?? '20000000';
    this.maxMemoryUsage = config.maxMemoryUsage ?? '2000000000';
    this.analyticsMaxRows = Math.max(1000, config.analyticsMaxRows ?? 200_000);
    this.slowQueryMs = Math.max(100, config.slowQueryMs ?? 1000);
    this.username = config.username ?? 'default';
    this.password = config.password ?? '';
    this.database = config.database ?? 'default';
    this.metrics = config.metrics;
    this.logger = config.logger;
    this.client = createClient({
      url: config.url,
      username: this.username,
      password: this.password,
      database: this.database,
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
    }
  ): Promise<T[]> {
    const start = performance.now();
    const { queryId, logComment } = this.buildQueryTelemetry(op, projectId);
    try {
      const res = await this.client.query({
        query: params.query,
        query_params: params.query_params,
        format: 'JSONEachRow',
        query_id: queryId,
        clickhouse_settings: {
          max_execution_time: this.queryTimeoutSec,
          max_rows_to_read: this.maxRowsToRead,
          max_memory_usage: this.maxMemoryUsage,
          log_comment: logComment,
          ...(params.clickhouse_settings ?? {}),
        },
      });
      const rows = await res.json<T>();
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
        INDEX idx_trace_id   trace_id TYPE bloom_filter(0.01) GRANULARITY 4
      )
      ENGINE = MergeTree
      PARTITION BY toYYYYMM(event_time)
      ORDER BY (project_id, event_type, event_name, toStartOfHour(event_time), session_id, client_ts, seq_id)
      TTL toDateTime(event_time) + INTERVAL 180 DAY
      SETTINGS index_granularity = 8192`,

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
      LIFETIME(MIN 2 MAX 10)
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
        sum(toUInt64(event_type = '$error' OR (event_type = '$network' AND (http_status >= 400 OR (http_status = 0 AND event_name = '$api_error'))))) AS error_count
      FROM events
      GROUP BY project_id, hour_bucket, brand, module_group, module_key, sub_module`,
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
          : undefined,
      });
      this.observeOp('insert_events', start, 'ok');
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
          ? { async_insert: 1, wait_for_async_insert: 0 }
          : undefined,
      });
      this.observeOp('upsert_identities', start, 'ok');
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
              async_insert_busy_timeout_ms: this.asyncInsertBusyTimeoutMs,
            }
          : undefined,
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
          WHERE project_id = {projectId:String}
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
          WHERE project_id = {projectId:String}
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
          WHERE project_id = {projectId:String}
            AND event_type = 'custom'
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
          WHERE project_id = {projectId:String}
            AND (event_type = '$error' OR (event_type = '$network' AND http_status >= 400))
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
    const params: Record<string, unknown> = {
      projectId: filter.projectId,
      fromDate,
      toDate,
      fromIso,
      toIso,
      limit,
      offset,
    };

    if (filter.eventName) {
      havingClauses.push(`has(triggered_events, {eventName:String})`);
      params.eventName = filter.eventName;
    }
    if (filter.hasErrors) {
      havingClauses.push(`(js_error_count > 0 OR api_error_count > 0)`);
    }
    if (filter.hasReplay) {
      havingClauses.push(`replay_chunk_count > 0`);
    }
    if (filter.actorQuery) {
      havingClauses.push(
        `(positionCaseInsensitive(resolved_actor_id, {actorQuery:String}) > 0 OR positionCaseInsensitive(user_id, {actorQuery:String}) > 0 OR positionCaseInsensitive(anonymous_id, {actorQuery:String}) > 0 OR positionCaseInsensitive(session_id, {actorQuery:String}) > 0)`
      );
      params.actorQuery = filter.actorQuery;
    }
    if (filter.urlPath?.trim()) {
      eventFilterClauses.push(`positionCaseInsensitive(url_path, {urlPath:String}) > 0`);
      params.urlPath = filter.urlPath.trim();
    }
    if (filter.brand?.trim()) {
      eventFilterClauses.push(`props_str['brand'] = {brand:String}`);
      params.brand = filter.brand.trim();
    }
    if (filter.runtimeMode?.trim()) {
      eventFilterClauses.push(`props_str['runtime_mode'] = {runtimeMode:String}`);
      params.runtimeMode = filter.runtimeMode.trim();
    }

    const eventSubquerySql =
      eventFilterClauses.length > 0
        ? `AND s.session_id IN (
            SELECT DISTINCT session_id
            FROM events
            WHERE project_id = {projectId:String}
              AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
              AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
              AND ${eventFilterClauses.join(' AND ')}
          )`
        : '';

    const orderBySql =
      filter.sortBy === 'active_ms'
        ? 'ORDER BY total_active_ms DESC, start_time DESC'
        : filter.sortBy === 'errors'
          ? 'ORDER BY (js_error_count + api_error_count) DESC, start_time DESC'
          : 'ORDER BY start_time DESC';

    const havingSql = havingClauses.length > 0 ? `HAVING ${havingClauses.join(' AND ')}` : '';
    const rows = await this.queryJsonRows<Record<string, unknown>>(
      'list_sessions',
      filter.projectId,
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
            ifNull(any(r.chunk_count), 0) AS replay_chunk_count
          FROM sessions_agg AS s
          LEFT JOIN (
            SELECT session_id, count() AS chunk_count
            FROM replay_chunks_meta FINAL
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
          ${orderBySql}
          LIMIT {limit:UInt32}
          OFFSET {offset:UInt32}
        `,
        query_params: params,
      }
    );

    return rows.map((r) => this.mapSessionRow(r));
  }

  private mapSessionRow(r: Record<string, unknown>): SessionSummary {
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
      has_replay: Number(r.replay_chunk_count ?? 0) > 0,
      replay_chunk_count: Number(r.replay_chunk_count ?? 0),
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
          AND e.event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
          AND coalesce(
            nullIf(e.user_id, ''),
            nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (e.project_id, e.anonymous_id), ''), ''),
            e.anonymous_id
          ) = {actorId:String}
        ORDER BY e.client_ts ASC, e.seq_id ASC
        LIMIT 2000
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
      return `(${parts.join(' AND ')})`;
    });
  }

  async runFunnel(req: FunnelRequest): Promise<FunnelResult> {
    if (req.steps.length === 0) {
      return { steps: [], window_seconds: req.window_seconds };
    }

    const fromIso = toClickHouseDateTime(new Date(req.from_ts_ms).toISOString());
    const toIso = toClickHouseDateTime(new Date(req.to_ts_ms).toISOString());
    const params: Record<string, unknown> = {
      projectId: req.project_id,
      fromIso,
      toIso,
      windowSeconds: Math.max(1, Math.floor(req.window_seconds)),
    };

    const stepConds = this.buildFunnelStepConditions(req, params);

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
                url_path,
                coalesce(
                  nullIf(user_id, ''),
                  nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
                  anonymous_id
                ) AS actor_id
              FROM events
              WHERE project_id = {projectId:String}
                AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
                AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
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
                  url_path,
                  coalesce(
                    nullIf(user_id, ''),
                    nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
                    anonymous_id
                  ) AS actor_id
                FROM events
                WHERE project_id = {projectId:String}
                  AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
                  AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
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
              WHERE project_id = {projectId:String}
                AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
                AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
                AND (
                  event_type = '$error'
                  OR (event_type = '$network' AND (http_status >= 400 OR (http_status = 0 AND event_name = '$api_error')))
                )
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
        label: s.label || s.event_name || s.url_path || s.event_type,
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

    const params: Record<string, unknown> = {
      projectId: req.project_id,
      fromIso,
      toIso,
      windowSeconds: Math.max(1, Math.floor(req.window_seconds)),
      targetStep,
      limit,
    };
    const stepConds = this.buildFunnelStepConditions(req, params);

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
            session_id,
            coalesce(
              nullIf(user_id, ''),
              nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
              anonymous_id
            ) AS actor_id
          FROM events
          WHERE project_id = {projectId:String}
            AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
            AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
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
            ifNull(any(r.chunk_count), 0) AS replay_chunk_count
          FROM sessions_agg AS s
          LEFT JOIN (
            SELECT session_id, count() AS chunk_count
            FROM replay_chunks_meta FINAL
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

  private async queryAnalyticsRows(params: {
    projectId: string;
    fromTsMs: number;
    toTsMs: number;
    operation: string;
    actorId?: string;
    brand?: string;
    runtimeMode?: string;
    moduleGroup?: string;
    moduleKey?: string;
  }): Promise<AnalyticsEventRow[]> {
    const { projectId, fromTsMs, toTsMs, operation, actorId, brand, runtimeMode, moduleGroup, moduleKey } =
      params;
    const fromIso = toClickHouseDateTime(new Date(fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(toTsMs).toISOString());
    const queryParams: Record<string, unknown> = {
      projectId,
      fromIso,
      toIso,
      limitPlusOne: this.analyticsMaxRows + 1,
    };

    const extraFilters: string[] = [];
    if (actorId) {
      extraFilters.push(
        `AND if(user_id != '', user_id, dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), anonymous_id)) = {actorId:String}`
      );
      queryParams.actorId = actorId;
    }
    if (brand) {
      extraFilters.push(`AND lower(props_str['brand']) = lower({brand:String})`);
      queryParams.brand = brand;
    }
    if (runtimeMode) {
      extraFilters.push(`AND lower(props_str['runtime_mode']) = lower({runtimeMode:String})`);
      queryParams.runtimeMode = runtimeMode;
    }
    // Preserve path-derived fallback rows when props_str['module_group'/'module_key'] is empty
    if (moduleGroup) {
      extraFilters.push(
        `AND (props_str['module_group'] = {moduleGroup:String} OR props_str['module_group'] = '')`
      );
      queryParams.moduleGroup = moduleGroup;
    }
    if (moduleKey) {
      extraFilters.push(
        `AND (props_str['module_key'] = {moduleKey:String} OR props_str['module_key'] = '')`
      );
      queryParams.moduleKey = moduleKey;
    }

    // Project ONLY required columns and targeted map keys to cut network & Node.js heap by 5-10x
    const rawRows = await this.queryJsonRows<Record<string, unknown>>(operation, projectId, {
      query: `
        SELECT
          seq_id,
          event_time,
          client_ts,
          event_type,
          event_name,
          session_id,
          tab_id,
          anonymous_id,
          user_id,
          if(user_id != '', user_id, dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), anonymous_id)) AS resolved_actor_id,
          url_path,
          release_version,
          active_duration_ms,
          http_status,
          net_duration_ms,
          props_str['normalized_path'] AS p_normalized_path,
          props_str['module_group'] AS p_module_group,
          props_str['module_key'] AS p_module_key,
          props_str['module_label'] AS p_module_label,
          props_str['sub_module'] AS p_sub_module,
          props_str['brand'] AS p_brand,
          props_str['runtime_mode'] AS p_runtime_mode,
          props_str['display_name'] AS p_display_name,
          props_str['displayName'] AS p_displayName,
          props_str['user_name'] AS p_user_name,
          props_str['name'] AS p_name,
          props_str['is_mutation'] AS p_is_mutation,
          props_str['biz_success'] AS p_biz_success,
          props_str['category'] AS p_category,
          props_str['status'] AS p_status,
          props_str['leave_reason'] AS p_leave_reason,
          mapContains(props_num, 'active_start_ts') AS has_active_start_ts,
          props_num['active_start_ts'] AS n_active_start_ts,
          mapContains(props_num, 'active_end_ts') AS has_active_end_ts,
          props_num['active_end_ts'] AS n_active_end_ts,
          mapContains(props_num, 'wall_duration_ms') AS has_wall_duration_ms,
          props_num['wall_duration_ms'] AS n_wall_duration_ms,
          mapContains(props_num, 'total_duration_ms') AS has_total_duration_ms,
          props_num['total_duration_ms'] AS n_total_duration_ms,
          mapContains(props_num, 'duration_ms') AS has_duration_ms,
          props_num['duration_ms'] AS n_duration_ms,
          mapContains(props_num, 'is_mutation') AS has_n_is_mutation,
          props_num['is_mutation'] AS n_is_mutation,
          mapContains(props_num, 'biz_success') AS has_n_biz_success,
          props_num['biz_success'] AS n_biz_success
        FROM events
        WHERE project_id = {projectId:String}
          AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
          AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
          ${extraFilters.join('\n          ')}
        ORDER BY client_ts ASC, seq_id ASC
        LIMIT {limitPlusOne:UInt32}
      `,
      query_params: queryParams,
    });

    const truncated = rawRows.length > this.analyticsMaxRows;
    const rows = truncated ? rawRows.slice(0, this.analyticsMaxRows) : rawRows;
    if (truncated) {
      this.metrics
        ?.counter(
          'prooftrace_analytics_truncated_total',
          'Total analytics queries truncated by max row safety limit'
        )
        .inc({ project_id: projectId, operation });
      this.logger?.warn('Analytics query hit row limit and was truncated', {
        project_id: projectId,
        operation,
        max_rows: this.analyticsMaxRows,
        from_iso: fromIso,
        to_iso: toIso,
      });
    }

    return rows.map((r) => {
      const eventTimeIso = parseClickHouseUtcIso(r.event_time);
      const props_str: Record<string, string> = {};
      const strFields: Array<[string, string]> = [
        ['normalized_path', 'p_normalized_path'],
        ['module_group', 'p_module_group'],
        ['module_key', 'p_module_key'],
        ['module_label', 'p_module_label'],
        ['sub_module', 'p_sub_module'],
        ['brand', 'p_brand'],
        ['runtime_mode', 'p_runtime_mode'],
        ['display_name', 'p_display_name'],
        ['displayName', 'p_displayName'],
        ['user_name', 'p_user_name'],
        ['name', 'p_name'],
        ['is_mutation', 'p_is_mutation'],
        ['biz_success', 'p_biz_success'],
        ['category', 'p_category'],
        ['status', 'p_status'],
        ['leave_reason', 'p_leave_reason'],
      ];
      for (const [k, col] of strFields) {
        const val = r[col];
        if (typeof val === 'string' && val !== '') props_str[k] = val;
      }

      const props_num: Record<string, number> = {};
      if (Number(r.has_active_start_ts) === 1) props_num.active_start_ts = Number(r.n_active_start_ts);
      if (Number(r.has_active_end_ts) === 1) props_num.active_end_ts = Number(r.n_active_end_ts);
      if (Number(r.has_wall_duration_ms) === 1) props_num.wall_duration_ms = Number(r.n_wall_duration_ms);
      if (Number(r.has_total_duration_ms) === 1) props_num.total_duration_ms = Number(r.n_total_duration_ms);
      if (Number(r.has_duration_ms) === 1) props_num.duration_ms = Number(r.n_duration_ms);
      if (Number(r.has_n_is_mutation) === 1) props_num.is_mutation = Number(r.n_is_mutation);
      if (Number(r.has_n_biz_success) === 1) props_num.biz_success = Number(r.n_biz_success);

      return {
        event_id: '',
        seq_id: Number(r.seq_id),
        event_time: eventTimeIso,
        event_time_ms: Date.parse(eventTimeIso),
        client_ts: Number(r.client_ts),
        event_type: String(r.event_type),
        event_name: String(r.event_name),
        session_id: String(r.session_id),
        tab_id: String(r.tab_id),
        anonymous_id: String(r.anonymous_id),
        user_id: String(r.user_id ?? ''),
        resolved_actor_id: String(r.resolved_actor_id),
        url: '',
        url_path: String(r.url_path ?? '/'),
        release_version: String(r.release_version ?? ''),
        active_duration_ms: Number(r.active_duration_ms ?? 0),
        max_scroll_pct: 0,
        http_status: Number(r.http_status ?? 0),
        net_duration_ms: Number(r.net_duration_ms ?? 0),
        trace_id: '',
        error_fingerprint: '',
        error_message: '',
        props_str,
        props_num,
      };
    });
  }

  async getUserActivitySummaries(filter: UserActivityQueryFilter): Promise<UserActivitySummary[]> {
    const rows = await this.queryAnalyticsRows({
      projectId: filter.projectId,
      fromTsMs: filter.fromTsMs,
      toTsMs: filter.toTsMs,
      operation: 'user_activity_summaries',
      actorId: filter.actorId,
      brand: filter.brand,
      runtimeMode: filter.runtimeMode,
    });
    return computeUserActivitySummaries(filter.projectId, rows, filter);
  }

  async getModuleUsageReport(filter: ModuleUsageQueryFilter): Promise<ModuleUsageReport> {
    const rows = await this.queryAnalyticsRows({
      projectId: filter.projectId,
      fromTsMs: filter.fromTsMs,
      toTsMs: filter.toTsMs,
      operation: 'module_usage_report',
      actorId: filter.actorId,
      brand: filter.brand,
      runtimeMode: filter.runtimeMode,
      moduleGroup: filter.moduleGroup,
      moduleKey: filter.moduleKey,
    });
    return computeModuleUsageReport(filter.projectId, rows, filter);
  }

  async compareCohorts(req: CohortCompareRequest): Promise<CohortCompareResult> {
    // Query left and right cohorts independently so CH_ANALYTICS_MAX_ROWS on cohort A
    // never starves cohort B (especially on time_window comparisons).
    const buildQueryOpts = (sel: CohortCompareRequest['left'], op: string) => ({
      projectId: req.project_id,
      fromTsMs: sel.from_ts_ms ?? req.from_ts_ms,
      toTsMs: sel.to_ts_ms ?? req.to_ts_ms,
      operation: op,
      moduleGroup: req.module_group,
      moduleKey: req.module_key,
      ...(req.dimension === 'brand' && sel.value ? { brand: sel.value } : {}),
      ...(req.dimension === 'runtime_mode' && sel.value ? { runtimeMode: sel.value } : {}),
      ...(req.dimension === 'actor_id' && sel.value ? { actorId: sel.value } : {}),
    });

    const [leftRows, rightRows] = await Promise.all([
      this.queryAnalyticsRows(buildQueryOpts(req.left, 'compare_cohorts_left')),
      this.queryAnalyticsRows(buildQueryOpts(req.right, 'compare_cohorts_right')),
    ]);
    return computeCohortComparisonFromSplitRows(leftRows, rightRows, req);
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
      query: `ALTER TABLE events DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });

    return { deletedObjectKeys };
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

  async getEngineDiagnostics(): Promise<EngineDiagnostics> {
    const [topEvents, topReplays, partsRows, mutRows, dictRows, slowRows] = await Promise.all([
      this.queryJsonRows<Record<string, string | number>>('diag_top_projects', undefined, {
        query: `
          SELECT
            project_id,
            count() AS events_24h,
            countIf(event_type = '$error' OR (event_type = '$network' AND (http_status >= 400 OR http_status = 0))) AS errors_24h
          FROM events
          WHERE event_time >= now() - INTERVAL 24 HOUR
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
          SELECT status, bytes_allocated, element_count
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

    return {
      engine: 'clickhouse',
      top_projects_24h,
      clickhouse: {
        max_parts_per_partition: Number(parts.max_parts_per_partition ?? 0),
        total_active_parts: Number(parts.total_active_parts ?? 0),
        unfinished_mutations: Number(muts.unfinished_mutations ?? 0),
        failed_mutations: Number(muts.failed_mutations ?? 0),
        identity_dict_status: dict?.status ? String(dict.status) : undefined,
        identity_dict_bytes: dict?.bytes_allocated !== undefined ? Number(dict.bytes_allocated) : undefined,
        identity_dict_elements: dict?.element_count !== undefined ? Number(dict.element_count) : undefined,
        slow_queries_1h: slowRows.map((s) => ({
          query_id: String(s.query_id ?? ''),
          duration_ms: Number(s.duration_ms ?? 0),
          read_rows: Number(s.read_rows ?? 0),
          memory_bytes: Number(s.memory_bytes ?? 0),
          log_comment: String(s.log_comment ?? ''),
        })),
      },
    };
  }

  async close(): Promise<void> {
    await this.client.close();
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
