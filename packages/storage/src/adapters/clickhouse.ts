import { createClient, type ClickHouseClient } from '@clickhouse/client-web';
import {
  computeReplaySeekOffsetMs,
  type CohortCompareRequest,
  type CohortCompareResult,
  type FunnelDropoffError,
  type FunnelRequest,
  type FunnelResult,
  type FunnelStepResult,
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
  computeCohortComparison,
  computeModuleUsageReport,
  computeUserActivitySummaries,
  type AnalyticsEventRow,
  type ModuleUsageQueryFilter,
  type UserActivityQueryFilter,
} from '../analytics-compute.js';
import { prepareSafeReadonlySql } from '../safe-sql.js';
import type { AnalyticsStore, SessionFilter } from '../interfaces.js';

export interface ClickHouseConfig {
  url: string;
  username?: string;
  password?: string;
  database?: string;
  defaultAsyncInsert?: boolean;
  asyncInsertBusyTimeoutMs?: number;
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
  private readonly username: string;
  private readonly password: string;
  private readonly database: string;

  constructor(config: ClickHouseConfig) {
    this.defaultAsyncInsert = config.defaultAsyncInsert ?? false;
    this.asyncInsertBusyTimeoutMs = config.asyncInsertBusyTimeoutMs ?? 2000;
    this.username = config.username ?? 'default';
    this.password = config.password ?? '';
    this.database = config.database ?? 'default';
    this.client = createClient({
      url: config.url,
      username: this.username,
      password: this.password,
      database: this.database,
    });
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
      ORDER BY (project_id, anonymous_id)`,

      `CREATE DICTIONARY IF NOT EXISTS identity_dict (
        project_id        String,
        anonymous_id      String,
        canonical_user_id String
      )
      PRIMARY KEY project_id, anonymous_id
      SOURCE(CLICKHOUSE(
        TABLE 'identity_mappings'
        DB '${escapeSqlLiteral(this.database)}'
        USER '${escapeSqlLiteral(this.username)}'
        PASSWORD '${escapeSqlLiteral(this.password)}'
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
      ORDER BY (project_id, session_date, session_id)`,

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
        sum(toUInt64(event_type = '$network' AND http_status >= 400)) AS api_error_count,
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
      ORDER BY (project_id, hour_bucket, brand, module_group, module_key, sub_module)`,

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
        sum(toUInt64(event_type = '$error' OR (event_type = '$network' AND http_status >= 400))) AS error_count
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
      event_id: e.event_id,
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
  }

  async upsertIdentityMappings(mappings: IdentityMapping[]): Promise<void> {
    if (mappings.length === 0) return;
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
  }

  async insertReplayChunkMeta(meta: ReplayChunkMeta): Promise<void> {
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
      clickhouse_settings: this.defaultAsyncInsert
        ? { async_insert: 1, wait_for_async_insert: 0 }
        : undefined,
    });
  }

  async getOverviewMetrics(
    projectId: string,
    fromTsMs: number,
    toTsMs: number
  ): Promise<OverviewMetrics> {
    const fromIso = toClickHouseDateTime(new Date(fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(toTsMs).toISOString());

    const [kpiRes, seriesRes, topCustomRes, topErrRes, replayCountRes] = await Promise.all([
      this.client.query({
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
                dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''),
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
        format: 'JSONEachRow',
      }),
      this.client.query({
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
        format: 'JSONEachRow',
      }),
      this.client.query({
        query: `
          SELECT
            event_name,
            count() AS count,
            uniqExact(
              coalesce(
                nullIf(user_id, ''),
                dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''),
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
        format: 'JSONEachRow',
      }),
      this.client.query({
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
        format: 'JSONEachRow',
      }),
      this.client.query({
        query: `
          SELECT uniqExact(session_id) AS sessions_with_replay
          FROM replay_chunks_meta
          WHERE project_id = {projectId:String}
            AND created_at >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
            AND created_at <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
        `,
        query_params: { projectId, fromIso, toIso },
        format: 'JSONEachRow',
      }),
    ]);

    const kpiRows = await kpiRes.json<Record<string, string | number>>();
    const kpi = kpiRows[0] ?? {};
    const replayRows = await replayCountRes.json<{ sessions_with_replay: string | number }>();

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
      timeseries: (await seriesRes.json<Record<string, string | number>>()).map((r) => ({
        bucket: String(r.bucket),
        pageviews: Number(r.pageviews),
        custom_events: Number(r.custom_events),
        errors: Number(r.errors),
      })),
      top_custom_events: (await topCustomRes.json<Record<string, string | number>>()).map((r) => ({
        event_name: String(r.event_name),
        count: Number(r.count),
        unique_actors: Number(r.unique_actors),
      })),
      top_errors: (await topErrRes.json<Record<string, string | number>>()).map((r) => ({
        error_fingerprint: String(r.error_fingerprint || 'unknown'),
        error_message: String(r.error_message || 'Unknown error'),
        count: Number(r.count),
        affected_sessions: Number(r.affected_sessions),
      })),
    };
  }

  async listSessions(filter: SessionFilter): Promise<SessionSummary[]> {
    const limit = Math.min(filter.limit ?? 50, 200);
    const fromDate = new Date(filter.fromTsMs ?? Date.now() - 7 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const havingClauses: string[] = [];
    const params: Record<string, unknown> = {
      projectId: filter.projectId,
      fromDate,
      limit,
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
        `(resolved_actor_id = {actorQuery:String} OR anonymous_id = {actorQuery:String} OR session_id = {actorQuery:String})`
      );
      params.actorQuery = filter.actorQuery;
    }

    const havingSql = havingClauses.length > 0 ? `HAVING ${havingClauses.join(' AND ')}` : '';
    const res = await this.client.query({
      query: `
        SELECT
          s.project_id AS project_id,
          s.session_id AS session_id,
          any(s.anonymous_id) AS anonymous_id,
          max(s.user_id) AS user_id,
          coalesce(
            nullIf(max(s.user_id), ''),
            dictGetOrDefault('identity_dict', 'canonical_user_id', (s.project_id, any(s.anonymous_id)), ''),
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
          FROM replay_chunks_meta
          WHERE project_id = {projectId:String}
          GROUP BY session_id
        ) AS r ON s.session_id = r.session_id
        WHERE s.project_id = {projectId:String}
          AND s.session_date >= toDate({fromDate:String})
        GROUP BY s.project_id, s.session_id
        ${havingSql}
        ORDER BY start_time DESC
        LIMIT {limit:UInt32}
      `,
      query_params: params,
      format: 'JSONEachRow',
    });

    const rows = await res.json<Record<string, unknown>>();
    return rows.map((r) => ({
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
    }));
  }

  async getSessionTimeline(projectId: string, sessionId: string): Promise<TimelineEvent[]> {
    const res = await this.client.query({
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
            dictGetOrDefault('identity_dict', 'canonical_user_id', (e.project_id, e.anonymous_id), ''),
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
      format: 'JSONEachRow',
    });

    const rows = await res.json<Record<string, unknown>>();
    return rows.map((row) => this.mapTimelineRow(row));
  }

  async getActorTimeline(
    projectId: string,
    actorId: string,
    fromTsMs = Date.now() - 30 * 86_400_000
  ): Promise<TimelineEvent[]> {
    const fromIso = toClickHouseDateTime(new Date(fromTsMs).toISOString());
    const res = await this.client.query({
      query: `
        WITH replay_base AS (
          SELECT session_id, tab_id, min(start_client_ts) AS replay_start_ts
          FROM replay_chunks_meta
          WHERE project_id = {projectId:String}
          GROUP BY session_id, tab_id
        )
        SELECT
          e.*,
          coalesce(
            nullIf(e.user_id, ''),
            dictGetOrDefault('identity_dict', 'canonical_user_id', (e.project_id, e.anonymous_id), ''),
            e.anonymous_id
          ) AS resolved_actor_id,
          ifNull(r.replay_start_ts, 0) AS replay_start_ts
        FROM events AS e
        LEFT JOIN replay_base AS r ON e.session_id = r.session_id AND e.tab_id = r.tab_id
        WHERE e.project_id = {projectId:String}
          AND e.event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
          AND coalesce(
            nullIf(e.user_id, ''),
            dictGetOrDefault('identity_dict', 'canonical_user_id', (e.project_id, e.anonymous_id), ''),
            e.anonymous_id
          ) = {actorId:String}
        ORDER BY e.client_ts ASC, e.seq_id ASC
        LIMIT 2000
      `,
      query_params: { projectId, actorId, fromIso },
      format: 'JSONEachRow',
    });

    const rows = await res.json<Record<string, unknown>>();
    return rows.map((row) => this.mapTimelineRow(row));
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

    const stepConds = req.steps.map((s, idx) => {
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

    const res = await this.client.query({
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
                dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''),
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
      format: 'JSONEachRow',
    });

    const rows = await res.json<{ step: number | string; actors_reached: number | string }>();
    const countsByStep = new Map<number, number>();
    for (const r of rows) {
      countsByStep.set(Number(r.step), Number(r.actors_reached));
    }

    const firstCount = countsByStep.get(1) ?? 0;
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
        dropoff_errors: [] as FunnelDropoffError[],
      };
    });

    return { steps, window_seconds: req.window_seconds };
  }

  async listReplayChunks(
    projectId: string,
    sessionId: string,
    tabId?: string
  ): Promise<ReplayChunkMeta[]> {
    const res = await this.client.query({
      query: `
        SELECT *
        FROM replay_chunks_meta FINAL
        WHERE project_id = {projectId:String}
          AND session_id = {sessionId:String}
          ${tabId ? 'AND tab_id = {tabId:String}' : ''}
        ORDER BY tab_id ASC, chunk_index ASC
      `,
      query_params: { projectId, sessionId, ...(tabId ? { tabId } : {}) },
      format: 'JSONEachRow',
    });

    const rows = await res.json<Record<string, unknown>>();
    return rows.map((r) => ({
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
    }));
  }

  private async queryAnalyticsRows(
    projectId: string,
    fromTsMs: number,
    toTsMs: number,
    actorId?: string
  ): Promise<AnalyticsEventRow[]> {
    const fromIso = toClickHouseDateTime(new Date(fromTsMs).toISOString());
    const toIso = toClickHouseDateTime(new Date(toTsMs).toISOString());
    const actorFilter = actorId
      ? `AND if(user_id != '', user_id, dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), anonymous_id)) = {actorId:String}`
      : '';

    const res = await this.client.query({
      query: `
        SELECT
          event_id,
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
          url,
          url_path,
          release_version,
          active_duration_ms,
          max_scroll_pct,
          http_status,
          net_duration_ms,
          trace_id,
          error_fingerprint,
          error_message,
          props_str,
          props_num
        FROM events
        WHERE project_id = {projectId:String}
          AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
          AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
          ${actorFilter}
        ORDER BY client_ts ASC, seq_id ASC
        LIMIT 200000
      `,
      query_params: { projectId, fromIso, toIso, ...(actorId ? { actorId } : {}) },
      format: 'JSONEachRow',
    });

    const rows = await res.json<Record<string, unknown>>();
    return rows.map((r) => {
      const eventTimeIso = parseClickHouseUtcIso(r.event_time);
      return {
        event_id: String(r.event_id),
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
        url: String(r.url ?? ''),
        url_path: String(r.url_path ?? '/'),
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
      };
    });
  }

  async getUserActivitySummaries(filter: UserActivityQueryFilter): Promise<UserActivitySummary[]> {
    const rows = await this.queryAnalyticsRows(
      filter.projectId,
      filter.fromTsMs,
      filter.toTsMs,
      filter.actorId
    );
    return computeUserActivitySummaries(filter.projectId, rows, filter);
  }

  async getModuleUsageReport(filter: ModuleUsageQueryFilter): Promise<ModuleUsageReport> {
    const rows = await this.queryAnalyticsRows(
      filter.projectId,
      filter.fromTsMs,
      filter.toTsMs,
      filter.actorId
    );
    return computeModuleUsageReport(filter.projectId, rows, filter);
  }

  async compareCohorts(req: CohortCompareRequest): Promise<CohortCompareResult> {
    const minFrom = Math.min(
      req.from_ts_ms,
      req.left.from_ts_ms ?? req.from_ts_ms,
      req.right.from_ts_ms ?? req.from_ts_ms
    );
    const maxTo = Math.max(
      req.to_ts_ms,
      req.left.to_ts_ms ?? req.to_ts_ms,
      req.right.to_ts_ms ?? req.to_ts_ms
    );
    const rows = await this.queryAnalyticsRows(req.project_id, minFrom, maxTo);
    return computeCohortComparison(rows, req);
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
    const chunks = (
      await Promise.all(sessionIds.map((sid) => this.listReplayChunks(projectId, sid)))
    ).flat();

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
    });

    const res = await this.client.query({
      query: wrappedSql,
      format: 'JSONEachRow',
      clickhouse_settings: {
        max_execution_time: 10,
        max_rows_to_read: '5000000',
        readonly: '2',
      },
    });
    const rawRows = await res.json<Record<string, unknown>>();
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
    // 1. Discover sessions associated with this actor (both direct user_id and mapped anonymous_ids)
    const sessionsRes = await this.client.query({
      query: `
        SELECT DISTINCT session_id
        FROM events
        WHERE project_id = {projectId:String}
          AND (
            user_id = {actorId:String}
            OR anonymous_id = {actorId:String}
            OR dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), '') = {actorId:String}
          )
      `,
      query_params: { projectId, actorId },
      format: 'JSONEachRow',
    });
    const sessionIds = (await sessionsRes.json<{ session_id: string }>()).map((s) => s.session_id);

    let deletedObjectKeys: string[] = [];
    if (sessionIds.length > 0) {
      const chunksRes = await this.client.query({
        query: `
          SELECT object_key
          FROM replay_chunks_meta
          WHERE project_id = {projectId:String}
            AND session_id IN ({sessionIds:Array(String)})
        `,
        query_params: { projectId, sessionIds },
        format: 'JSONEachRow',
      });
      deletedObjectKeys = (await chunksRes.json<{ object_key: string }>()).map((c) => c.object_key);

      await this.client.command({
        query: `
          ALTER TABLE replay_chunks_meta DELETE
          WHERE project_id = {projectId:String}
            AND session_id IN ({sessionIds:Array(String)})
        `,
        query_params: { projectId, sessionIds },
      });
    }

    await this.client.command({
      query: `
        ALTER TABLE identity_mappings DELETE
        WHERE project_id = {projectId:String}
          AND (canonical_user_id = {actorId:String} OR anonymous_id = {actorId:String})
      `,
      query_params: { projectId, actorId },
    });

    await this.client.command({
      query: `
        ALTER TABLE events DELETE
        WHERE project_id = {projectId:String}
          AND (user_id = {actorId:String} OR anonymous_id = {actorId:String})
      `,
      query_params: { projectId, actorId },
    });

    return { deletedObjectKeys };
  }

  async deleteProjectData(projectId: string): Promise<{ deletedObjectKeys: string[] }> {
    const chunksRes = await this.client.query({
      query: `SELECT object_key FROM replay_chunks_meta WHERE project_id = {projectId:String}`,
      query_params: { projectId },
      format: 'JSONEachRow',
    });
    const deletedObjectKeys = (await chunksRes.json<{ object_key: string }>()).map(
      (c) => c.object_key
    );

    await this.client.command({
      query: `ALTER TABLE replay_chunks_meta DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });
    await this.client.command({
      query: `ALTER TABLE identity_mappings DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });
    await this.client.command({
      query: `ALTER TABLE events DELETE WHERE project_id = {projectId:String}`,
      query_params: { projectId },
    });

    return { deletedObjectKeys };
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
