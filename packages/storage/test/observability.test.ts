import { spawn, type ChildProcess } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@prooftrace/protocol';
import {
  AlertDispatcher,
  ClickHouseAnalyticsStore,
  GzipValidationError,
  MetricsRegistry,
  PostgresControlPlaneStore,
  RedisStreamQueueAdapter,
  S3ReplayBlobStore,
  SlidingWindowCounter,
  SqliteUnifiedStore,
  StructuredLogger,
  buildFeishuAlertCard,
  computeModuleUsageReport,
  createStorageFromEnv,
  evaluateOperationalAlerts,
  isClickHouseDictionaryHealthy,
  isClusterWideAlertFingerprint,
  isMetricsAuthorized,
  runWithRequestContext,
  safeGunzipStreamWithLimit,
  unwrapClickHouseJsonRows,
  updateRequestContext,
  validateGzipStreamWithLimit,
  type AnalyticsEventRow,
} from '../src/index.js';
import { RedisIngestWorker } from '../../../apps/ingest-worker/src/worker.js';

function makeEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  const ts = overrides.event_time_ms ?? Date.now();
  return {
    project_id: overrides.project_id ?? 'proj_demo',
    event_time: new Date(ts).toISOString(),
    event_time_ms: ts,
    client_ts: overrides.client_ts ?? ts,
    ingested_at: overrides.ingested_at ?? new Date(ts).toISOString(),
    event_id: overrides.event_id ?? `ev_${Math.random().toString(36).slice(2)}`,
    seq_id: overrides.seq_id ?? 1,
    event_type: overrides.event_type ?? 'custom',
    event_name: overrides.event_name ?? 'test_ev',
    session_id: overrides.session_id ?? 'sess_1',
    tab_id: overrides.tab_id ?? 'tab_1',
    anonymous_id: overrides.anonymous_id ?? 'anon_1',
    user_id: overrides.user_id ?? '',
    url: overrides.url ?? 'https://demo.local/',
    url_path: overrides.url_path ?? '/',
    referrer_domain: '',
    utm_source: '',
    utm_medium: '',
    utm_campaign: '',
    country: 'CN',
    region: '',
    device_type: 'desktop',
    os_name: 'macOS',
    browser_name: 'Chrome',
    release_version: '1.0.0',
    active_duration_ms: 0,
    max_scroll_pct: 0,
    http_status: 0,
    net_duration_ms: 0,
    trace_id: '',
    error_fingerprint: '',
    error_message: '',
    props_str: overrides.props_str ?? {},
    props_num: overrides.props_num ?? {},
  };
}

describe('@prooftrace/storage observability & resilience', () => {
  it('renders Prometheus counters/gauges/histograms with cardinality guard and bearer auth', () => {
    const reg = new MetricsRegistry();
    reg.enableNodeRuntimeMetrics();

    const c = reg.counter('test_events_total', 'Test events', 2);
    c.inc({ project_id: 'p1' }, 3);
    c.inc({ project_id: 'p2' }, 4);
    // 3rd distinct series exceeds maxSeries=2 -> mapped to _overflow
    c.inc({ project_id: 'p3' }, 5);

    const h = reg.histogram('test_latency_seconds', 'Test latency', [0.05, 0.2, 1.0]);
    h.observe(0.02, { route: '/v1/e' });
    h.observe(0.15, { route: '/v1/e' });
    h.observe(0.8, { route: '/v1/e' });

    const p95 = h.estimateQuantile(0.95, { route: '/v1/e' });
    expect(p95).not.toBeNull();
    expect(p95!).toBeGreaterThan(0.2);

    const text = reg.renderPrometheus();
    expect(text).toContain('test_events_total{project_id="p1"} 3');
    expect(text).toContain('test_events_total{project_id="p2"} 4');
    expect(text).toContain('test_events_total{project_id="_overflow"} 5');
    expect(text).toContain('test_latency_seconds_bucket{route="/v1/e",le="0.05"} 1');
    expect(text).toContain('test_latency_seconds_bucket{route="/v1/e",le="+Inf"} 3');
    expect(text).toContain('prooftrace_process_resident_memory_bytes');
    expect(text).toContain('prooftrace_nodejs_heap_size_limit_bytes');
    expect(text).toContain('prooftrace_process_cpu_seconds_total{mode="user"}');
    expect(text).toContain('prooftrace_process_cpu_seconds_total{mode="system"}');
    expect(text).toContain('prooftrace_nodejs_eventloop_lag_p99_seconds');

    // Token auth helper
    expect(isMetricsAuthorized(() => undefined, {})).toBe(true);
    expect(isMetricsAuthorized(() => undefined, { METRICS_BEARER_TOKEN: 'sec_123' })).toBe(false);
    expect(
      isMetricsAuthorized((n) => (n === 'authorization' ? 'Bearer sec_123' : undefined), {
        METRICS_BEARER_TOKEN: 'sec_123',
      })
    ).toBe(true);

    reg.close();
  });

  it('propagates request context and redacts sensitive fields in StructuredLogger', async () => {
    const lines: string[] = [];
    const logger = new StructuredLogger({
      service: 'test-svc',
      level: 'debug',
      sink: (line) => lines.push(line),
    });

    await runWithRequestContext(
      { requestId: 'req_abc', traceId: '0123456789abcdef0123456789abcdef', route: '/api/overview' },
      async () => {
        updateRequestContext({ projectId: 'proj_alpha' });
        await Promise.resolve();
        logger.info('query done', { api_key: 'pk_live_secret', duration_ms: 42 });
      }
    );

    expect(lines.length).toBe(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.request_id).toBe('req_abc');
    expect(parsed.project_id).toBe('proj_alpha');
    expect(parsed.api_key).toBe('[REDACTED]');
    expect(parsed.duration_ms).toBe(42);
  });

  it('aborts zip-bomb payloads incrementally in safeGunzipStreamWithLimit without OOM', async () => {
    const okPayload = Buffer.from(JSON.stringify({ hello: 'world' }));
    const okGz = new Uint8Array(gzipSync(okPayload));
    const decoded = await safeGunzipStreamWithLimit(okGz, 1024);
    expect(Buffer.from(decoded).toString('utf8')).toBe(okPayload.toString('utf8'));

    // 512KB of zeros compresses to <1KB gzip -> must fail immediately against 4KB limit
    const bombGz = new Uint8Array(gzipSync(Buffer.alloc(512 * 1024, 0x41)));
    expect(bombGz.byteLength).toBeLessThan(2048);
    await expect(safeGunzipStreamWithLimit(bombGz, 4096)).rejects.toThrow(GzipValidationError);

    // Invalid magic bytes
    await expect(safeGunzipStreamWithLimit(new Uint8Array([1, 2, 3, 4]), 4096)).rejects.toThrow(
      GzipValidationError
    );
  });

  it('validates gzip streams without buffering output in validateGzipStreamWithLimit', async () => {
    const okPayload = Buffer.from(JSON.stringify({ events: [1, 2, 3, 4, 5] }));
    const okGz = new Uint8Array(gzipSync(okPayload));
    const byteCount = await validateGzipStreamWithLimit(okGz, 1024);
    expect(byteCount).toBe(okPayload.byteLength);

    // Rejects zip-bomb payload exceeding limit
    const bombGz = new Uint8Array(gzipSync(Buffer.alloc(512 * 1024, 0x42)));
    await expect(validateGzipStreamWithLimit(bombGz, 4096)).rejects.toThrow(GzipValidationError);

    // Rejects invalid magic header and truncated gzip stream
    await expect(validateGzipStreamWithLimit(new Uint8Array([0, 1, 2]), 4096)).rejects.toThrow(
      GzipValidationError
    );
    await expect(
      validateGzipStreamWithLimit(okGz.subarray(0, Math.max(4, okGz.byteLength - 6)), 4096)
    ).rejects.toThrow(GzipValidationError);
  });

  it('pushes down analytics queries to ClickHouse SQL with JSONCompact, singleflight/cache, PREWHERE pruning, and explicit async_insert settings', async () => {
    const store = new ClickHouseAnalyticsStore({
      url: 'http://127.0.0.1:8123',
      replayMetaAsyncTimeoutMs: 10_000,
      analyticsCacheTtlMs: 15_000,
    });

    const queryCalls: Array<{
      query: string;
      format?: string;
      query_id?: string;
      query_params?: Record<string, unknown>;
      clickhouse_settings?: Record<string, unknown>;
    }> = [];
    const insertCalls: Array<{ table: string; settings?: Record<string, unknown> }> = [];
    const now = Date.now();
    let returnEmptyUsers = false;

    const toCompact = (rows: Array<Record<string, unknown>>) => {
      const keys = rows.length > 0 ? Object.keys(rows[0]) : [];
      return {
        meta: keys.map((name) => ({ name, type: 'String' })),
        data: rows.map((r) => keys.map((k) => r[k])),
      };
    };

    const fakeClient = {
      async query(args: {
        query: string;
        format?: string;
        query_id?: string;
        query_params?: Record<string, unknown>;
        clickhouse_settings?: Record<string, unknown>;
      }) {
        queryCalls.push({
          query: args.query,
          format: args.format,
          query_id: args.query_id,
          query_params: args.query_params,
          clickhouse_settings: args.clickhouse_settings,
        });
        await new Promise((r) => setTimeout(r, 15));
        return {
          async json() {
            const qid = args.query_id ?? '';
            if (qid.includes('user_activity_top_actors')) {
              if (returnEmptyUsers) return toCompact([]);
              return toCompact([
                {
                  actor_id: 'u1',
                  display_name: 'Alice',
                  linked_anonymous_ids: ['a1'],
                  session_count: 2,
                  active_days: 1,
                  deduped_active_ms: 40_000,
                  raw_active_ms: 50_000,
                  wall_span_ms: 50_000,
                  pageview_count: 3,
                  custom_event_count: 2,
                  write_action_count: 2,
                  write_success_count: 1,
                  write_error_count: 1,
                  ai_tool_call_count: 1,
                  js_error_count: 0,
                  api_error_count: 0,
                  first_seen_ms: now - 60_000,
                  last_seen_ms: now - 10_000,
                  brands: ['novita'],
                  runtime_modes: ['standalone'],
                  total_active_users: 250,
                  total_deduped_active_ms: 950_000,
                },
              ]);
            }
            if (qid.includes('user_activity_wall_span')) {
              return toCompact([{ actor_id: 'u1', wall_span_ms: 50_000 }]);
            }
            if (qid.includes('user_activity_daily')) {
              return toCompact([
                {
                  actor_id: 'u1',
                  date: '2026-12-23',
                  deduped_active_ms: 40_000,
                  raw_active_ms: 50_000,
                  wall_span_ms: 50_000,
                  sessions: 2,
                  pageviews: 3,
                  write_actions: 2,
                  errors: 1,
                },
              ]);
            }
            if (qid.includes('user_activity_top_modules')) {
              return toCompact([
                {
                  actor_id: 'u1',
                  module_group: 'billing',
                  module_key: 'billing-home',
                  module_label: 'Billing',
                  active_ms: 40_000,
                  wall_ms: 45_000,
                  visit_count: 2,
                  write_action_count: 2,
                  write_error_count: 1,
                },
              ]);
            }
            if (qid.includes('module_usage_report')) {
              return toCompact([
                {
                  module_group: 'billing',
                  module_key: 'billing-home',
                  module_label: 'Billing',
                  sub_module: '',
                  normalized_path: '/billing',
                  actor_id: '',
                  unique_actors: 1,
                  session_count: 2,
                  visit_count: 3,
                  total_active_ms: 40_000,
                  p50_visit_active_ms: 15_000,
                  p90_visit_active_ms: 25_000,
                  total_wall_ms: 45_000,
                  write_action_count: 2,
                  write_success_count: 1,
                  write_error_count: 1,
                  avg_first_write_ms: 9732.5, // verifies Math.round half-up parity -> 9733
                  p50_first_write_ms: 9732,
                  ai_tool_call_count: 1,
                  ai_tool_total_ms: 420.6,
                  js_error_count: 0,
                  api_error_count: 0,
                },
              ]);
            }
            if (qid.includes('compare_cohort_left_actors')) {
              return toCompact([
                {
                  unique_actors: 2,
                  session_count: 4,
                  total_deduped_active_ms: 80_000,
                  write_action_count: 4,
                  write_error_count: 1,
                  ai_tool_call_count: 2,
                  error_count: 1,
                },
              ]);
            }
            if (qid.includes('compare_cohort_left_visits')) {
              return toCompact([
                {
                  visit_count: 4,
                  p50_visit_active_ms: 20_000,
                  p90_visit_active_ms: 35_000,
                  avg_first_write_ms: 10_000,
                },
              ]);
            }
            if (qid.includes('compare_cohort_right_actors')) {
              return toCompact([
                {
                  unique_actors: 2,
                  session_count: 2,
                  total_deduped_active_ms: 40_000,
                  write_action_count: 4,
                  write_error_count: 0,
                  ai_tool_call_count: 1,
                  error_count: 0,
                },
              ]);
            }
            if (qid.includes('compare_cohort_right_visits')) {
              return toCompact([
                {
                  visit_count: 2,
                  p50_visit_active_ms: 10_000,
                  p90_visit_active_ms: 20_000,
                  avg_first_write_ms: 5_000,
                },
              ]);
            }
            return toCompact([]);
          },
        };
      },
      async insert(args: { table: string; clickhouse_settings?: Record<string, unknown> }) {
        insertCalls.push({ table: args.table, settings: args.clickhouse_settings });
      },
      async close() {},
    };
    (store as unknown as { client: typeof fakeClient }).client = fakeClient;

    const fromTsMs = now - 7 * 86_400_000;
    const toTsMs = now + 60_000;

    // 1. Concurrent identical getModuleUsageReport calls share a single ClickHouse SQL pushdown via singleflight
    const [modA, modB] = await Promise.all([
      store.getModuleUsageReport({ projectId: 'proj_sf', fromTsMs, toTsMs }),
      store.getModuleUsageReport({ projectId: 'proj_sf', fromTsMs: fromTsMs + 50, toTsMs: toTsMs + 50 }),
    ]);
    expect(queryCalls.length).toBe(1);
    expect(queryCalls[0].format).toBe('JSONCompact');
    expect(queryCalls[0].clickhouse_settings?.max_threads).toBe(4);
    expect(queryCalls[0].query).toContain('PREWHERE project_id = {projectId:String}');
    expect(queryCalls[0].query).toContain('toStartOfHour(event_time) >=');
    expect(queryCalls[0].query).toContain("event_type IN ('$pageview', '$pageleave', '$heartbeat', '$subview', 'custom', '$error', '$identify', '$network')");
    expect(queryCalls[0].query).toContain("event_name NOT IN ('$api_request', '$api_slow')");
    expect(queryCalls[0].query).toContain('arraySplit(');
    expect(queryCalls[0].query).not.toContain('row_number() OVER');
    expect(modA.total_visits).toBe(3);
    expect(modB.rows[0].avg_first_write_ms).toBe(9733);
    expect(modB.rows[0].ai_tool_total_ms).toBe(421);

    // Subsequent call within tiered 7d TTL hits computed cache (0 new CH queries)
    await store.getModuleUsageReport({ projectId: 'proj_sf', fromTsMs, toTsMs });
    expect(queryCalls.length).toBe(1);

    // 2. Concurrent identical getUserActivitySummaries share singleflight: 1 Stage-1 (with wall_span_ms) + 2 Stage-2 = 3 aggregate queries
    const [usersA, usersB] = await Promise.all([
      store.getUserActivitySummaries({ projectId: 'proj_sf', fromTsMs, toTsMs, limit: 50 }),
      store.getUserActivitySummaries({ projectId: 'proj_sf', fromTsMs: fromTsMs + 50, toTsMs: toTsMs + 50, limit: 50 }),
    ]);
    expect(queryCalls.length).toBe(4);
    expect(queryCalls.some((c) => (c.query_id ?? '').includes('user_activity_wall_span'))).toBe(false);
    const stage1Call = queryCalls[1];
    expect(stage1Call.query).toContain('arrayFold(');
    expect(stage1Call.query).toContain('sum(sess_wall_ms) AS wall_span_ms');
    expect(stage1Call.query).toContain('LIMIT {limit:UInt32}');
    expect(usersA.length).toBe(1);
    expect(usersB[0]).toMatchObject({
      actor_id: 'u1',
      display_name: 'Alice',
      deduped_active_ms: 40_000,
      raw_active_ms: 50_000,
      wall_span_ms: 50_000,
    });
    expect(usersA[0].daily_breakdown).toHaveLength(1);
    expect(usersA[0].top_modules).toHaveLength(1);

    // getUserActivityReport shares the exact same computed cache entry & returns unbounded window totals
    const usersReport = await store.getUserActivityReport({
      projectId: 'proj_sf',
      fromTsMs,
      toTsMs,
      limit: 50,
    });
    expect(queryCalls.length).toBe(4);
    expect(usersReport.total_active_users).toBe(250);
    expect(usersReport.total_deduped_active_ms).toBe(950_000);

    // 3. compareCohorts runs 4 tiny 1-row queries and computes exact snapshots + deltas
    const cmp = await store.compareCohorts({
      project_id: 'proj_sf',
      dimension: 'brand',
      from_ts_ms: fromTsMs,
      to_ts_ms: toTsMs,
      left: { value: 'novita', label: 'Novita' },
      right: { value: 'ppio', label: 'PPIO' },
    });
    expect(queryCalls.length).toBe(8);
    expect(cmp.left.avg_active_ms_per_actor).toBe(40_000);
    expect(cmp.right.avg_active_ms_per_actor).toBe(20_000);
    expect(cmp.deltas.avg_active_ms_per_actor_pct).toBe(-50);
    expect(cmp.deltas.write_error_rate_pp).toBe(-25);

    // 4. insertEvents passes explicit async_insert: 0 when asyncInsert: false AND invalidates cache
    await store.insertEvents([makeEvent({ project_id: 'proj_sf' })], { asyncInsert: false });
    expect(insertCalls[0]).toEqual({ table: 'events', settings: { async_insert: 0 } });

    // Empty Stage-1 short-circuits without running Stage-2 queries
    returnEmptyUsers = true;
    const emptyUsers = await store.getUserActivitySummaries({ projectId: 'proj_sf', fromTsMs, toTsMs, limit: 50 });
    expect(emptyUsers).toEqual([]);
    expect(queryCalls.length).toBe(9);

    // 4b. getSecurityAutomationClusters uses single-scan PREWHERE with toStartOfHour and excludes $vital/$frustration
    await store.getSecurityAutomationClusters('proj_sf', fromTsMs, toTsMs, 20);
    const secWriteCall = queryCalls.find((c) =>
      String(c.clickhouse_settings?.log_comment ?? '').includes('"op":"security_automation_write_action_sessions"')
    );
    const secBotCall = queryCalls.find((c) =>
      String(c.clickhouse_settings?.log_comment ?? '').includes('"op":"security_automation_bot_signals"')
    );
    expect(secWriteCall).toBeDefined();
    expect(secWriteCall!.query).not.toContain('target_sessions');
    expect((secWriteCall!.query.match(/FROM events/g) ?? []).length).toBe(1);
    expect(secWriteCall!.query).toContain('toStartOfHour(event_time) >=');
    expect(secWriteCall!.query).toContain(
      "event_type IN ('$pageview', '$pageleave', '$heartbeat', '$subview', 'custom', '$error', '$identify', '$network', '$security')"
    );
    expect(secBotCall).toBeDefined();
    expect(secBotCall!.query).toContain("AND event_name = '$sec_bot_signal'");
    expect(secBotCall!.query).toContain('toStartOfHour(event_time) >=');

    // 4c. maxThreads supports custom positive values and 0 (omits max_threads to use ClickHouse server auto)
    const customSettings: Array<Record<string, unknown> | undefined> = [];
    const makeThreadStore = (maxThreads?: number) => {
      const s = new ClickHouseAnalyticsStore({
        url: 'http://127.0.0.1:8123',
        maxThreads,
      });
      (s as unknown as { client: unknown }).client = {
        async query(args: { clickhouse_settings?: Record<string, unknown> }) {
          customSettings.push(args.clickhouse_settings);
          return { async json() { return toCompact([]); } };
        },
        async close() {},
      };
      return s;
    };
    await makeThreadStore(6).getModuleUsageReport({ projectId: 'proj_t6', fromTsMs, toTsMs });
    await makeThreadStore(0).getModuleUsageReport({ projectId: 'proj_t0', fromTsMs, toTsMs });
    expect(customSettings[0]?.max_threads).toBe(6);
    expect(customSettings[1]).not.toHaveProperty('max_threads');

    // 5. insertReplayChunkMeta uses 10s async_insert timeout & 10MB buffer size
    await store.insertReplayChunkMeta({
      project_id: 'proj_sf',
      session_id: 's1',
      tab_id: 't1',
      chunk_index: 0,
      start_client_ts: now,
      end_client_ts: now + 1000,
      has_full_snapshot: true,
      events_count: 10,
      byte_size: 1024,
      object_key: 'replays/proj_sf/test.json.gz',
      created_at: new Date(now).toISOString(),
    });
    expect(insertCalls[1]).toEqual({
      table: 'replay_chunks_meta',
      settings: {
        async_insert: 1,
        wait_for_async_insert: 0,
        async_insert_use_adaptive_busy_timeout: 0,
        async_insert_busy_timeout_ms: 10_000,
        async_insert_max_data_size: '10485760',
      },
    });
  });

  it('unwraps JSONCompact and array responses and prunes funnel, route perf, and frustration scans with PREWHERE', async () => {
    expect(
      unwrapClickHouseJsonRows<{ a: number; b: string }>({
        meta: [
          { name: 'a', type: 'UInt32' },
          { name: 'b', type: 'String' },
        ],
        data: [
          [1, 'x'],
          [2, 'y'],
        ],
      })
    ).toEqual([
      { a: 1, b: 'x' },
      { a: 2, b: 'y' },
    ]);
    expect(unwrapClickHouseJsonRows([{ a: 3 }])).toEqual([{ a: 3 }]);
    expect(unwrapClickHouseJsonRows(null)).toEqual([]);

    const calls: Array<{ query: string; query_params?: Record<string, unknown>; query_id?: string }> = [];
    const store = new ClickHouseAnalyticsStore({
      url: 'http://127.0.0.1:8123',
      client: {
        async query(args: { query: string; query_params?: Record<string, unknown>; query_id?: string }) {
          calls.push(args);
          return {
            async json() {
              if ((args.query_id ?? '').includes('long_tasks_scripts')) {
                return {
                  meta: [
                    { name: 'script_url', type: 'String' },
                    { name: 'cnt', type: 'UInt64' },
                    { name: 'p95_ms', type: 'Float64' },
                    { name: 'total_blocking_ms', type: 'Float64' },
                    { name: 'grand_total', type: 'UInt64' },
                  ],
                  data: [['https://cdn.test/app.js', 120, 210, 4800, 350]],
                };
              }
              return { meta: [], data: [] };
            },
          };
        },
        async close() {},
      } as never,
    });

    const now = Date.now();
    // Funnel pushes stepEventTypes + toStartOfHour into PREWHERE
    await store.runFunnel({
      project_id: 'proj_opt',
      window_seconds: 1800,
      from_ts_ms: now - 3_600_000,
      to_ts_ms: now,
      steps: [
        { event_type: '$pageview', url_path: '/pricing' },
        { event_type: 'custom', event_name: 'checkout' },
      ],
    });
    expect(calls[0].query).toContain('PREWHERE project_id = {projectId:String}');
    expect(calls[0].query).toContain('event_type IN ({stepEventTypes:Array(String)})');
    expect(calls[0].query).toContain('toStartOfHour(event_time) >=');
    expect(calls[0].query_params?.stepEventTypes).toEqual(['$pageview', 'custom']);

    // Route perf runs only 2 queries (single-scan long_tasks_scripts computes both grand_total and top 20)
    calls.length = 0;
    const routePerf = await store.getRoutePerfSummary({
      projectId: 'proj_opt',
      fromTsMs: now - 3_600_000,
      toTsMs: now,
    });
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.query.includes('PREWHERE') && c.query.includes('toStartOfHour(event_time)'))).toBe(true);
    expect(routePerf.long_tasks_total).toBe(350);
    expect(routePerf.long_task_scripts[0].count).toBe(120);

    // Frustration summary pushes primitive predicates into PREWHERE
    calls.length = 0;
    await store.getFrustrationSummary({
      projectId: 'proj_opt',
      fromTsMs: now - 3_600_000,
      toTsMs: now,
      brand: 'novita',
    });
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.query.includes('PREWHERE') && c.query.includes('toStartOfHour(event_time)'))).toBe(true);
    expect(calls.every((c) => c.query.includes("WHERE props_str['brand'] = {brand:String}"))).toBe(true);

    // Actor timeline applies PREWHERE inside CTE before LEFT JOIN (ClickHouse 24.8 compatibility)
    calls.length = 0;
    await store.getActorTimeline('proj_opt', 'user_1', now - 3_600_000);
    expect(calls).toHaveLength(1);
    expect(calls[0].query).toContain('actor_events AS');
    expect(calls[0].query.indexOf('PREWHERE')).toBeGreaterThan(-1);
    expect(calls[0].query.indexOf('PREWHERE')).toBeLessThan(calls[0].query.indexOf('LEFT JOIN replay_base'));
  });

  it('produces identical computeModuleUsageReport results for pre-sorted and unsorted rows with path memoization', () => {
    const baseTs = Date.now() - 60_000;
    const mkRow = (seq: number, offsetMs: number, eventType: string, activeMs = 0): AnalyticsEventRow => ({
      event_id: `ev_${seq}`,
      seq_id: seq,
      event_time: new Date(baseTs + offsetMs).toISOString(),
      event_time_ms: baseTs + offsetMs,
      client_ts: baseTs + offsetMs,
      event_type: eventType,
      event_name: eventType,
      session_id: 's_mod',
      tab_id: 't1',
      anonymous_id: 'a1',
      user_id: 'u1',
      resolved_actor_id: 'u1',
      url: 'https://demo.local/pricing/plans',
      url_path: '/pricing/plans',
      release_version: '1.0.0',
      active_duration_ms: activeMs,
      max_scroll_pct: 0,
      http_status: 0,
      net_duration_ms: 0,
      trace_id: '',
      error_fingerprint: '',
      error_message: '',
      props_str: {},
      props_num: {},
    });

    const sorted = [
      mkRow(1, 0, '$pageview', 0),
      mkRow(2, 5000, '$heartbeat', 5000),
      mkRow(3, 12000, '$pageleave', 7000),
    ];
    const unsorted = [sorted[2], sorted[0], sorted[1]];
    const filter = { projectId: 'proj_demo', fromTsMs: baseTs - 1000, toTsMs: baseTs + 60_000 };

    const resSorted = computeModuleUsageReport('proj_demo', sorted, filter);
    const resUnsorted = computeModuleUsageReport('proj_demo', unsorted, filter);
    expect(resSorted).toEqual(resUnsorted);
    expect(resSorted.total_active_ms).toBe(12_000);
    expect(resSorted.total_visits).toBe(1);
  });

  it('deduplicates unchanged identity_mappings in RedisIngestWorker while immediately flushing user switches', async () => {
    const flushedIdentities: Array<Array<{ anonymous_id: string; canonical_user_id: string }>> = [];
    const store = new SqliteUnifiedStore({ dbPath: ':memory:', seedDemoProject: true });
    await store.init();

    const analyticsProxy = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'upsertIdentityMappings') {
          return async (items: Array<{ anonymous_id: string; canonical_user_id: string }>) => {
            flushedIdentities.push(items.map((i) => ({ anonymous_id: i.anonymous_id, canonical_user_id: i.canonical_user_id })));
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    const pendingQueue: Array<{
      id: string;
      batch: {
        events: NormalizedEvent[];
        identities: Array<{ project_id: string; anonymous_id: string; canonical_user_id: string; updated_at: string }>;
        schemas: [];
      };
    }> = [];
    const mockRedisQueue = {
      streamKey: 'test:id:stream',
      dlqStreamKey: 'test:id:stream:dlq',
      consumerGroup: 'test-grp',
      async ensureConsumerGroup() {},
      async getQueueHealth() {
        return { mode: 'redis_stream' as const, stream_length: 0, consumer_group_lag: 0, pending_count: 0, dlq_length: 0, consumers: 1 };
      },
      async claimIdlePending() {
        return { reclaimed: [], movedToDlq: 0 };
      },
      async readBatch() {
        return pendingQueue.splice(0);
      },
      async ack() {},
      async pruneIdleConsumers() {
        return 0;
      },
    } as unknown as RedisStreamQueueAdapter;

    const worker = new RedisIngestWorker({
      redisQueue: mockRedisQueue,
      analytics: analyticsProxy,
      controlPlane: store,
      batchFlushSize: 1,
      identityDedupeTtlMs: 60_000,
    });
    await worker.init();

    const nowIso = new Date().toISOString();
    // Batch 1: anon_1 -> user_A (flushed)
    pendingQueue.push({
      id: '1-0',
      batch: {
        events: [makeEvent({ event_id: 'id_e1' })],
        identities: [{ project_id: 'proj_demo', anonymous_id: 'anon_1', canonical_user_id: 'user_A', updated_at: nowIso }],
        schemas: [],
      },
    });
    await worker.tick(true);

    // Batch 2: anon_1 -> user_A again (deduplicated -> skipped!)
    pendingQueue.push({
      id: '2-0',
      batch: {
        events: [makeEvent({ event_id: 'id_e2' })],
        identities: [{ project_id: 'proj_demo', anonymous_id: 'anon_1', canonical_user_id: 'user_A', updated_at: nowIso }],
        schemas: [],
      },
    });
    await worker.tick(true);

    // Batch 3: anon_1 -> user_B (changed -> flushed immediately!)
    pendingQueue.push({
      id: '3-0',
      batch: {
        events: [makeEvent({ event_id: 'id_e3' })],
        identities: [{ project_id: 'proj_demo', anonymous_id: 'anon_1', canonical_user_id: 'user_B', updated_at: nowIso }],
        schemas: [],
      },
    });
    await worker.tick(true);

    // Batch 4: anon_1 -> user_A again (switched back -> must flush immediately!)
    pendingQueue.push({
      id: '4-0',
      batch: {
        events: [makeEvent({ event_id: 'id_e4' })],
        identities: [{ project_id: 'proj_demo', anonymous_id: 'anon_1', canonical_user_id: 'user_A', updated_at: nowIso }],
        schemas: [],
      },
    });
    await worker.tick(true);

    expect(flushedIdentities).toEqual([
      [{ anonymous_id: 'anon_1', canonical_user_id: 'user_A' }],
      [{ anonymous_id: 'anon_1', canonical_user_id: 'user_B' }],
      [{ anonymous_id: 'anon_1', canonical_user_id: 'user_A' }],
    ]);

    await store.close();
  });

  it('evaluates multi-project & infrastructure alerts and dispatches signed Feishu webhook with cooldown', async () => {
    const alerts = evaluateOperationalAlerts({
      service: 'console-api',
      runtime: {
        rssBytes: 490 * 1024 * 1024,
        heapUsedBytes: 300 * 1024 * 1024,
        heapTotalBytes: 350 * 1024 * 1024,
        externalBytes: 10 * 1024 * 1024,
        uptimeSeconds: 120,
        eventLoopLagP99Ms: 180,
        eventLoopLagMaxMs: 320,
      },
      dependencies: { clickhouse: { ok: true, latency_ms: 4 } },
      pgPool: { total: 20, idle: 1, waiting: 3, max: 20 },
      queue: {
        mode: 'redis_stream',
        stream_length: 15_000,
        consumer_group_lag: 12_000,
        pending_count: 600,
        dlq_length: 2,
        consumers: 1,
      },
      engine: {
        engine: 'clickhouse',
        top_projects_24h: [],
        clickhouse: {
          max_parts_per_partition: 240,
          total_active_parts: 500,
          unfinished_mutations: 6,
          failed_mutations: 1,
          identity_dict_status: 'FAILED',
          slow_queries_1h: [],
        },
      },
      projectSignals: [
        {
          project_id: 'proj_noisy',
          rate_limited_total: 120,
          overflow_total: 15,
          schema_names_count: 1950,
          schema_names_limit: 2000,
          truncated_queries_total: 2,
        },
      ],
    });

    const codes = new Set(alerts.map((a) => a.code));
    expect(codes.has('MEMORY_PRESSURE_HIGH')).toBe(true);
    expect(codes.has('EVENT_LOOP_LAG_HIGH')).toBe(true);
    expect(codes.has('PG_POOL_SATURATED')).toBe(true);
    expect(codes.has('REDIS_QUEUE_LAG_HIGH')).toBe(true);
    expect(codes.has('REDIS_PEL_STUCK')).toBe(true);
    expect(codes.has('REDIS_DLQ_NON_EMPTY')).toBe(true);
    expect(codes.has('CLICKHOUSE_PARTS_HIGH')).toBe(true);
    expect(codes.has('CLICKHOUSE_MUTATIONS_STUCK')).toBe(true);
    expect(codes.has('CLICKHOUSE_DICT_ERROR')).toBe(true);
    expect(codes.has('PROJECT_SCHEMA_CARDINALITY_HIGH')).toBe(true);
    expect(codes.has('PROJECT_OVERFLOW_EVENTS')).toBe(true);
    expect(codes.has('PROJECT_RATE_LIMITED')).toBe(true);
    expect(codes.has('ANALYTICS_QUERY_TRUNCATED')).toBe(true);

    const webhookCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const dispatcher = new AlertDispatcher({
      logger: new StructuredLogger({ service: 'test-alerts', level: 'silent' }),
      feishuWebhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook',
      feishuWebhookSecret: 'secret_sign_key',
      cooldownMs: 60_000,
      minConsecutiveByCode: {},
      fetcher: async (input, init) => {
        webhookCalls.push({
          url: String(input),
          body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      },
    });

    const first = await dispatcher.notify(alerts);
    expect(first.sent).toBe(alerts.length);
    expect(webhookCalls.length).toBe(1);
    expect(webhookCalls[0].body.msg_type).toBe('interactive');
    expect(typeof webhookCalls[0].body.sign).toBe('string');
    const firstCard = webhookCalls[0].body.card as {
      header: { template: string; title: { content: string } };
      elements: Array<{ tag: string; content?: string }>;
    };
    expect(firstCard.header.template).toBe('red');
    expect(firstCard.header.title.content).toContain('ProofTrace');
    expect(firstCard.elements.some((e) => e.tag === 'markdown' && e.content?.includes('另有'))).toBe(
      true
    );

    // Second notify within cooldown should deduplicate
    const second = await dispatcher.notify(alerts);
    expect(second.sent).toBe(0);
    expect(webhookCalls.length).toBe(1);

    // Clearing all alerts emits green RESOLVED interactive card
    const cleared = await dispatcher.notify([]);
    expect(cleared.resolved).toBe(alerts.length);
    expect(webhookCalls.length).toBe(2);
    const resolvedCard = webhookCalls[1].body.card as {
      header: { template: string; title: { content: string } };
    };
    expect(webhookCalls[1].body.msg_type).toBe('interactive');
    expect(resolvedCard.header.template).toBe('green');
    expect(resolvedCard.header.title.content).toContain('已恢复');

    // Verify single warning card & single resolved card keep only concise essential fields
    const singleWarnCard = buildFeishuAlertCard(
      [
        {
          code: 'HEAP_PRESSURE_HIGH',
          fingerprint: 'HEAP_PRESSURE_HIGH:console-api',
          severity: 'warning',
          service: 'console-api',
          title: 'Node.js V8 堆内存使用率偏高',
          message: 'console-api V8 Heap Used 达到上限的 86%',
          metric_value: 86,
          threshold: 85,
          hint: '关注 GC 停顿与大查询并发情况',
          detected_at: '2026-12-22T07:45:00.000Z',
        },
      ],
      [],
      new Date('2026-12-22T07:45:00.000Z')
    );
    expect(singleWarnCard.header.template).toBe('orange');
    expect(singleWarnCard.header.title.content).toBe(
      'ProofTrace · console-api｜[警告] Node.js V8 堆内存使用率偏高'
    );
    expect(singleWarnCard.elements[0]).toEqual({
      tag: 'markdown',
      content: '**现象**：console-api V8 Heap Used 达到上限的 86%\n**建议**：关注 GC 停顿与大查询并发情况',
    });
    expect(singleWarnCard.elements[1]).toEqual({
      tag: 'note',
      elements: [{ tag: 'plain_text', content: 'console-api · HEAP_PRESSURE_HIGH · 2026-12-22 15:45:00' }],
    });

    // Feishu webhook returning HTTP 200 with non-zero JSON code logs a warning cleanly
    const loggedWarnings: string[] = [];
    const warnLogger = new StructuredLogger({
      service: 'test-feishu-code',
      level: 'warn',
      sink: (line) => loggedWarnings.push(line),
    });
    const rejectingDispatcher = new AlertDispatcher({
      logger: warnLogger,
      feishuWebhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/bad-sign',
      feishuWebhookSecret: 'wrong_secret',
      cooldownMs: 60_000,
      minConsecutiveByCode: {},
      fetcher: async () =>
        new Response(JSON.stringify({ code: 19021, msg: 'sign match fail' }), { status: 200 }),
    });
    await rejectingDispatcher.notify([alerts[0]]);
    expect(loggedWarnings.some((line) => line.includes('Feishu alert webhook rejected payload'))).toBe(true);
  });

  it('recovers failed worker batches via Redis XAUTOCLAIM and routes poison pills to DLQ', async () => {
    let redisProc: ChildProcess | null = null;
    let redisUrl = process.env.TEST_REDIS_URL;

    if (!redisUrl) {
      const candidates = ['/opt/homebrew/bin/redis-server', '/usr/local/bin/redis-server', 'redis-server'];
      for (const bin of candidates) {
        try {
          const proc = spawn(bin, [
            '--port',
            '16401',
            '--save',
            '',
            '--appendonly',
            'no',
            '--loglevel',
            'warning',
          ]);
          const started = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(true), 350);
            proc.once('error', () => {
              clearTimeout(timer);
              resolve(false);
            });
          });
          if (started) {
            redisProc = proc;
            redisUrl = 'redis://127.0.0.1:16401';
            break;
          }
        } catch {
          // try next
        }
      }
      if (!redisUrl) return;
    }

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const queue = new RedisStreamQueueAdapter({
      redisUrl,
      streamKey: `test:obs:events:${suffix}`,
      consumerGroup: `test-obs-grp-${suffix}`,
    });
    const store = new SqliteUnifiedStore({ dbPath: ':memory:', seedDemoProject: true });
    await store.init();

    let shouldFailInsert = true;
    const flakyAnalytics = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'insertEvents') {
          return async (events: NormalizedEvent[], opts?: { asyncInsert?: boolean }) => {
            if (shouldFailInsert) {
              throw new Error('Simulated transient ClickHouse outage');
            }
            return target.insertEvents(events, opts);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    try {
      const worker = new RedisIngestWorker({
        redisQueue: queue,
        analytics: flakyAnalytics,
        controlPlane: store,
        batchFlushSize: 1,
        batchFlushMs: 100,
        blockMs: 100,
        reclaimIdleMs: 50,
        reclaimIntervalMs: 0,
        maxDeliveries: 2,
      });
      await worker.init();

      // 1. Enqueue batch -> first flush fails -> message stays durably in Redis PEL
      await queue.enqueue({
        events: [makeEvent({ event_id: 'pel_1', event_name: 'retry_me' })],
        identities: [],
        schemas: [],
      });

      await expect(worker.tick(true)).rejects.toThrow('Simulated transient ClickHouse outage');
      expect(worker.consecutiveErrors).toBe(1);
      const healthWhileFailed = await queue.getQueueHealth();
      expect(healthWhileFailed.pending_count).toBe(1);

      // 2. Wait > reclaimIdleMs, restore ClickHouse -> XAUTOCLAIM recovers & persists!
      await new Promise((r) => setTimeout(r, 80));
      shouldFailInsert = false;
      const reclaimed = await worker.reclaimPending(true);
      expect(reclaimed.reclaimed).toBe(1);
      const persisted = await worker.flushPending('force');
      expect(persisted).toBe(1);
      expect(worker.consecutiveErrors).toBe(0);
      expect((await queue.getQueueHealth()).pending_count).toBe(0);

      // 3. Poison-pill batch fails repeatedly -> moved to DLQ after maxDeliveries=2
      shouldFailInsert = true;
      await queue.enqueue({
        events: [makeEvent({ event_id: 'dlq_1', event_name: 'poison_pill' })],
        identities: [],
        schemas: [],
      });

      await expect(worker.tick(true)).rejects.toThrow(); // delivery #1
      await new Promise((r) => setTimeout(r, 80));
      const r2 = await worker.reclaimPending(true); // delivery #2
      expect(r2.reclaimed).toBe(1);
      await expect(worker.flushPending('force')).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 80));
      const r3 = await worker.reclaimPending(true); // exceeds maxDeliveries=2 -> DLQ!
      expect(r3.movedToDlq).toBe(1);

      const finalHealth = await queue.getQueueHealth();
      expect(finalHealth.pending_count).toBe(0);
      expect(finalHealth.dlq_length).toBe(1);

      const prom = worker.metrics.renderPrometheus();
      expect(prom).toContain('prooftrace_worker_events_processed_total 1');
      expect(prom).toContain('prooftrace_worker_reclaimed_messages_total 2');
      expect(prom).toContain('prooftrace_worker_dlq_messages_total 1');
      expect(prom).toContain('prooftrace_worker_last_tick_age_seconds');
    } finally {
      await queue.close();
      await store.close();
      redisProc?.kill('SIGTERM');
    }
  });

  it('expires SlidingWindowCounter buckets and evaluates V8 HEAP_PRESSURE_HIGH & separate alert window copy', () => {
    const win = new SlidingWindowCounter(5 * 60_000, 60_000);
    const t0 = 1_700_000_000_000;
    win.inc('proj_a', 3, t0);
    win.inc('proj_a', 2, t0 + 2 * 60_000);
    expect(win.sum('proj_a', t0 + 4 * 60_000)).toBe(5);
    // After t0 ages past 5m window, only the +2m bucket remains
    expect(win.sum('proj_a', t0 + 6 * 60_000)).toBe(2);
    // After all buckets age out, entry is pruned cleanly
    expect(win.sum('proj_a', t0 + 8 * 60_000)).toBe(0);
    expect(win.entries(t0 + 8 * 60_000)).toEqual([]);

    const warnAlerts = evaluateOperationalAlerts({
      service: 'console-api',
      runtime: {
        rssBytes: 200 * 1024 * 1024,
        heapUsedBytes: 860 * 1024 * 1024,
        heapTotalBytes: 900 * 1024 * 1024,
        heapSizeLimitBytes: 1000 * 1024 * 1024,
        externalBytes: 0,
        uptimeSeconds: 60,
        eventLoopLagP99Ms: 5,
        eventLoopLagMaxMs: 10,
      },
      dependencies: {},
      projectSignals: [
        {
          project_id: 'proj_mix',
          rate_limited_total: 80,
          overflow_total: 4,
          truncated_queries_total: 2,
          window_minutes: 5,
          truncated_window_minutes: 15,
        },
      ],
    });

    const heapWarn = warnAlerts.find((a) => a.code === 'HEAP_PRESSURE_HIGH');
    expect(heapWarn?.severity).toBe('warning');
    expect(warnAlerts.find((a) => a.code === 'PROJECT_RATE_LIMITED')?.message).toContain('近 5 分钟内');
    expect(warnAlerts.find((a) => a.code === 'ANALYTICS_QUERY_TRUNCATED')?.message).toContain('近 15 分钟内');

    const critAlerts = evaluateOperationalAlerts({
      service: 'console-api',
      runtime: {
        rssBytes: 200 * 1024 * 1024,
        heapUsedBytes: 940 * 1024 * 1024,
        heapTotalBytes: 960 * 1024 * 1024,
        heapSizeLimitBytes: 1000 * 1024 * 1024,
        externalBytes: 0,
        uptimeSeconds: 60,
        eventLoopLagP99Ms: 5,
        eventLoopLagMaxMs: 10,
      },
      dependencies: {},
    });
    expect(critAlerts.find((a) => a.code === 'HEAP_PRESSURE_HIGH')?.severity).toBe('critical');
  });

  it('instruments PostgresControlPlaneStore queries with Prometheus latency histograms and error logs', async () => {
    const reg = new MetricsRegistry();
    const logs: string[] = [];
    const logger = new StructuredLogger({
      service: 'pg-test',
      level: 'warn',
      sink: (line) => logs.push(line),
    });

    let failNext = false;
    const mockPool = {
      totalCount: 4,
      idleCount: 3,
      waitingCount: 0,
      on() {
        return this;
      },
      async query(sql: string) {
        if (failNext) {
          failNext = false;
          throw new Error('simulated pg error');
        }
        if (sql.includes('FROM projects')) {
          return { rows: [] };
        }
        if (sql.includes('FROM auth_sessions')) {
          return { rows: [] };
        }
        if (sql.includes('FROM users')) {
          return { rows: [] };
        }
        return { rows: [] };
      },
      async end() {},
    };

    const pgStore = new PostgresControlPlaneStore('postgres://localhost/test', {
      pool: mockPool as never,
      metrics: reg,
      logger,
      slowQueryMs: 500,
    });

    expect(await pgStore.getProjectByApiKey('pk_missing')).toBeNull();
    expect(await pgStore.getSessionByDigest('digest_missing')).toBeNull();
    expect(await pgStore.listUsers()).toEqual([]);

    failNext = true;
    await expect(pgStore.listProjects()).rejects.toThrow('simulated pg error');

    const prom = reg.renderPrometheus();
    expect(prom).toContain(
      'prooftrace_storage_query_duration_seconds_count{operation="get_project_by_api_key",status="ok",store="postgres"} 1'
    );
    expect(prom).toContain(
      'prooftrace_storage_query_duration_seconds_count{operation="get_session_by_digest",status="ok",store="postgres"} 1'
    );
    expect(prom).toContain(
      'prooftrace_storage_query_duration_seconds_count{operation="list_users",status="ok",store="postgres"} 1'
    );
    expect(prom).toContain(
      'prooftrace_storage_query_duration_seconds_count{operation="list_projects",status="error",store="postgres"} 1'
    );
    expect(logs.some((line) => line.includes('PostgreSQL query failed'))).toBe(true);
    await pgStore.close();
  });

  it('publishes ClickHouse diagnostics gauges and deduplicates concurrent/cached diagnostics polls', async () => {
    const reg = new MetricsRegistry();
    let queryCalls = 0;

    const mockClient = {
      async query(params: { query: string }) {
        queryCalls++;
        const q = params.query;
        let rows: Array<Record<string, unknown>> = [];
        if (q.includes('FROM sessions_agg')) {
          rows = [{ project_id: 'proj_top', events_24h: 1200, errors_24h: 12 }];
        } else if (q.includes('FROM replay_chunks_meta')) {
          rows = [{ project_id: 'proj_top', replay_chunks_24h: 4, replay_bytes_24h: 4096 }];
        } else if (q.includes('FROM system.parts')) {
          rows = [{ max_parts_per_partition: 175, total_active_parts: 420 }];
        } else if (q.includes('FROM system.mutations')) {
          rows = [{ unfinished_mutations: 3, failed_mutations: 1 }];
        } else if (q.includes('FROM system.dictionaries')) {
          rows = [{ status: 'LOADED', bytes_allocated: 1048576, element_count: 5000 }];
        } else if (q.includes('FROM system.query_log')) {
          rows = [
            {
              query_id: 'pt_slow_1',
              duration_ms: 2800,
              read_rows: 100000,
              memory_bytes: 500000,
              log_comment: '{"op":"funnel"}',
            },
          ];
        }
        return {
          async json() {
            return rows;
          },
        };
      },
      async close() {},
    };

    const chStore = new ClickHouseAnalyticsStore({
      url: 'http://localhost:8123',
      client: mockClient as never,
      metrics: reg,
      diagnosticsCacheTtlMs: 30_000,
    });

    // Two concurrent calls + one cached follow-up should execute only 1 round of 6 ClickHouse queries
    const [d1, d2] = await Promise.all([
      chStore.getEngineDiagnostics(),
      chStore.getEngineDiagnostics(),
    ]);
    const d3 = await chStore.getEngineDiagnostics();

    expect(queryCalls).toBe(6);
    expect(d1.top_projects_24h[0]).toMatchObject({
      project_id: 'proj_top',
      events_24h: 1200,
      replay_chunks_24h: 4,
    });
    expect(d2).toBe(d1);
    expect(d3).toBe(d1);

    const prom = reg.renderPrometheus();
    expect(prom).toContain('prooftrace_clickhouse_max_parts_per_partition 175');
    expect(prom).toContain('prooftrace_clickhouse_total_active_parts 420');
    expect(prom).toContain('prooftrace_clickhouse_unfinished_mutations 3');
    expect(prom).toContain('prooftrace_clickhouse_failed_mutations 1');
    expect(prom).toContain('prooftrace_clickhouse_identity_dict_healthy 1');
    expect(prom).toContain('prooftrace_clickhouse_identity_dict_bytes 1048576');
    expect(prom).toContain('prooftrace_clickhouse_slow_queries_1h 1');
    await chStore.close();
  });

  it('tracks Redis readBatch errors, last_tick_age gauge, and dependency alerts in RedisIngestWorker', async () => {
    const reg = new MetricsRegistry();
    const store = new SqliteUnifiedStore({ dbPath: ':memory:', seedDemoProject: true });
    await store.init();

    const notifiedAlerts: Array<Array<{ code: string }>> = [];
    const alerts = {
      async notify(items: Array<{ code: string }>) {
        notifiedAlerts.push(items);
        return { sent: items.length, resolved: 0 };
      },
    };

    let readShouldFail = true;
    const mockRedisQueue = {
      mode: 'redis_stream' as const,
      streamKey: 'test:stream',
      consumerGroup: 'test-group',
      async ensureConsumerGroup() {},
      async readBatch() {
        if (readShouldFail) throw new Error('redis connection reset');
        return [];
      },
      async ackBatch() {},
      async reclaimPending() {
        return { reclaimed: [], movedToDlq: 0 };
      },
      async getQueueHealth() {
        return {
          mode: 'redis_stream' as const,
          stream_length: 10,
          consumer_group_lag: 5,
          pending_count: 0,
          dlq_length: 0,
          consumers: 1,
        };
      },
      async enqueue() {},
      async close() {},
    };

    const worker = new RedisIngestWorker({
      redisQueue: mockRedisQueue as never,
      analytics: store,
      controlPlane: store,
      metrics: reg,
      alerts: alerts as never,
      checkHealth: async () => ({
        ok: false,
        dependencies: {
          clickhouse: { ok: false, latency_ms: 150, error: 'connection refused' },
        },
      }),
    });

    await expect(worker.tick(true)).rejects.toThrow('redis connection reset');
    expect(worker.consecutiveErrors).toBe(1);

    // Recover readBatch -> consecutiveErrors resets to 0
    readShouldFail = false;
    await worker.tick(true);
    expect(worker.consecutiveErrors).toBe(0);

    // Refresh health evaluates checkHealth() and notifies DEPENDENCY_UNHEALTHY
    await worker.refreshQueueHealth();
    expect(
      notifiedAlerts.some((batch) => batch.some((a) => a.code === 'DEPENDENCY_UNHEALTHY'))
    ).toBe(true);

    const prom = reg.renderPrometheus();
    expect(prom).toContain('prooftrace_worker_flush_errors_total{stage="redis_read"} 1');
    expect(prom).toContain('prooftrace_worker_last_tick_age_seconds');
    await worker.stop();
    await store.close();
  });

  it('subtracts ELD resolution baseline and avoids post-reset small-sample P99 spikes', async () => {
    // 1. Verify resolution baseline is subtracted (50ms resolution -> raw ELD >= 50ms, net delay << 40ms)
    const resolutionReg = new MetricsRegistry();
    resolutionReg.enableNodeRuntimeMetrics({
      eventLoopWindowMs: 30_000,
      eventLoopResolutionMs: 50,
      minEventLoopSamples: 100,
      minEventLoopWindowAgeMs: 2_000,
    });
    try {
      await new Promise((r) => setTimeout(r, 170));
      resolutionReg.rotateEventLoopWindow();
      expect(resolutionReg.getNodeRuntimeSnapshot().eventLoopLagP99Ms).toBeLessThan(40);
    } finally {
      resolutionReg.close();
    }

    // 2. Verify small-sample post-reset spikes do not collapse P99 into max
    const reg = new MetricsRegistry();
    reg.enableNodeRuntimeMetrics({
      eventLoopWindowMs: 30_000,
      eventLoopResolutionMs: 20,
      minEventLoopSamples: 100,
      minEventLoopWindowAgeMs: 2_000,
    });

    try {
      // Right after enable (before min samples / min age), P99 stays 0 instead of cold-start noise
      expect(reg.getNodeRuntimeSnapshot().eventLoopLagP99Ms).toBe(0);

      // Let monitor accumulate clean idle samples, then rotate into lastElP99Ms
      await new Promise((r) => setTimeout(r, 120));
      reg.rotateEventLoopWindow();
      const baseline = reg.getNodeRuntimeSnapshot();

      // Yield one tick after reset() so ELD arms its next timer, then inject a single 90ms stall
      // while the fresh window still has count << 100 and age << 2s:
      // P99 must reuse the completed window instead of collapsing to max, while max captures the spike.
      await new Promise((r) => setTimeout(r, 25));
      const stallEnd = performance.now() + 90;
      while (performance.now() < stallEnd) {
        // busy wait
      }
      await new Promise((r) => setTimeout(r, 30));

      const afterSingleSpike = reg.getNodeRuntimeSnapshot();
      expect(afterSingleSpike.eventLoopLagP99Ms).toBe(baseline.eventLoopLagP99Ms);
      expect(afterSingleSpike.eventLoopLagMaxMs).toBeGreaterThanOrEqual(50);
    } finally {
      reg.close();
    }

    // 3. Verify a genuinely stalled loop still surfaces live P99 once minEventLoopWindowAgeMs elapses,
    // even when slow ticks keep sample count below minEventLoopSamples.
    const stalledReg = new MetricsRegistry();
    stalledReg.enableNodeRuntimeMetrics({
      eventLoopWindowMs: 30_000,
      eventLoopResolutionMs: 20,
      minEventLoopSamples: 500,
      minEventLoopWindowAgeMs: 80,
    });
    try {
      await new Promise((r) => setTimeout(r, 25));
      const stallEnd = performance.now() + 90;
      while (performance.now() < stallEnd) {
        // busy wait past minEventLoopWindowAgeMs
      }
      await new Promise((r) => setTimeout(r, 30));
      const snap = stalledReg.getNodeRuntimeSnapshot();
      expect(snap.eventLoopLagP99Ms).toBeGreaterThanOrEqual(50);
    } finally {
      stalledReg.close();
    }
  });

  it('applies event-loop warmup, default 150ms threshold, consecutive confirmation, and flap cooldown', async () => {
    const baseRuntime = {
      rssBytes: 100 * 1024 * 1024,
      heapUsedBytes: 40 * 1024 * 1024,
      heapTotalBytes: 60 * 1024 * 1024,
      externalBytes: 0,
      eventLoopLagMaxMs: 260,
    };

    // 1. Cold-start warmup (< 30s uptime) suppresses EVENT_LOOP_LAG_HIGH while keeping hard dependency alerts
    const coldAlerts = evaluateOperationalAlerts({
      service: 'ingest-worker',
      runtime: { ...baseRuntime, uptimeSeconds: 5, eventLoopLagP99Ms: 220 },
      dependencies: { redis: { ok: false, latency_ms: 10, error: 'down' } },
      env: {},
    });
    expect(coldAlerts.some((a) => a.code === 'EVENT_LOOP_LAG_HIGH')).toBe(false);
    expect(coldAlerts.some((a) => a.code === 'DEPENDENCY_UNHEALTHY')).toBe(true);

    // 2. After warmup, default warn threshold is 150ms (120ms is clean; 165ms warns; 320ms is critical)
    expect(
      evaluateOperationalAlerts({
        service: 'ingest-worker',
        runtime: { ...baseRuntime, uptimeSeconds: 60, eventLoopLagP99Ms: 120 },
        dependencies: {},
        env: {},
      })
    ).toEqual([]);

    const warnAlert = evaluateOperationalAlerts({
      service: 'ingest-worker',
      runtime: { ...baseRuntime, uptimeSeconds: 60, eventLoopLagP99Ms: 165 },
      dependencies: {},
      env: {},
    });
    expect(warnAlert).toHaveLength(1);
    expect(warnAlert[0].severity).toBe('warning');

    const critAlert = evaluateOperationalAlerts({
      service: 'ingest-worker',
      runtime: { ...baseRuntime, uptimeSeconds: 60, eventLoopLagP99Ms: 320 },
      dependencies: {},
      env: {},
    });
    expect(critAlert).toHaveLength(1);
    expect(critAlert[0].severity).toBe('critical');

    // 3. AlertDispatcher requires 2 consecutive hits for EVENT_LOOP_LAG_HIGH and enforces cooldown across flapping
    let nowMs = 1_700_000_000_000;
    const sentPayloads: Array<Record<string, unknown>> = [];
    const dispatcher = new AlertDispatcher({
      logger: new StructuredLogger({ service: 'test-flap', level: 'silent' }),
      feishuWebhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-flap',
      cooldownMs: 300_000,
      now: () => nowMs,
      fetcher: async (_url, init) => {
        sentPayloads.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      },
    });

    // Single transient blip -> pending then cleared -> 0 alerts, 0 resolved cards
    expect(await dispatcher.notify(warnAlert)).toEqual({ sent: 0, resolved: 0 });
    nowMs += 60_000;
    expect(await dispatcher.notify([])).toEqual({ sent: 0, resolved: 0 });
    expect(sentPayloads).toHaveLength(0);

    // Sustained 2 consecutive hits -> fires on 2nd hit
    nowMs += 60_000;
    expect(await dispatcher.notify(warnAlert)).toEqual({ sent: 0, resolved: 0 });
    nowMs += 60_000;
    expect(await dispatcher.notify(warnAlert)).toEqual({ sent: 1, resolved: 0 });
    expect(sentPayloads).toHaveLength(1);

    // Resolves -> emits green RESOLVED card
    nowMs += 60_000;
    expect(await dispatcher.notify([])).toEqual({ sent: 0, resolved: 1 });
    expect(sentPayloads).toHaveLength(2);

    // Flaps back ON for 2 hits within 5m cooldown -> suppressed, and subsequent clear emits NO orphan RESOLVED card
    nowMs += 60_000; // +120s since last sent (< 300s cooldown)
    expect(await dispatcher.notify(warnAlert)).toEqual({ sent: 0, resolved: 0 });
    nowMs += 60_000; // +180s since last sent (< 300s cooldown)
    expect(await dispatcher.notify(warnAlert)).toEqual({ sent: 0, resolved: 0 });
    expect(dispatcher.getActiveAlerts()).toHaveLength(1);
    nowMs += 30_000; // clears while never notified
    expect(await dispatcher.notify([])).toEqual({ sent: 0, resolved: 0 });
    expect(sentPayloads).toHaveLength(2);

    // Severity escalation (warning -> critical) within cooldown bypasses cooldown once confirmed
    nowMs += 10_000; // +220s since last sent (< 300s)
    expect(await dispatcher.notify(critAlert)).toEqual({ sent: 0, resolved: 0 });
    nowMs += 10_000; // +230s since last sent (< 300s), 2nd consecutive hit -> escalates!
    expect(await dispatcher.notify(critAlert)).toEqual({ sent: 1, resolved: 0 });
    expect(sentPayloads).toHaveLength(3);

    // Resolves critical -> emits RESOLVED card; after cooldown expires, warning can fire again
    nowMs += 60_000;
    expect(await dispatcher.notify([])).toEqual({ sent: 0, resolved: 1 });
    expect(sentPayloads).toHaveLength(4);

    nowMs += 300_000;
    expect(await dispatcher.notify(warnAlert)).toEqual({ sent: 0, resolved: 0 });
    nowMs += 60_000;
    expect(await dispatcher.notify(warnAlert)).toEqual({ sent: 1, resolved: 0 });
    expect(sentPayloads).toHaveLength(5);
  });

  it('decouples RedisIngestWorker alert cadence from 10s queue polling and skips boot-time alerts in init()', async () => {
    const reg = new MetricsRegistry();
    const store = new SqliteUnifiedStore({ dbPath: ':memory:', seedDemoProject: true });
    await store.init();

    let queueHealthCalls = 0;
    let checkHealthCalls = 0;
    let alertNotifyCalls = 0;

    const mockRedisQueue = {
      mode: 'redis_stream' as const,
      streamKey: 'test:cadence',
      consumerGroup: 'test-grp',
      async ensureConsumerGroup() {},
      async pruneIdleConsumers() {
        return 0;
      },
      async getQueueHealth() {
        queueHealthCalls++;
        return {
          mode: 'redis_stream' as const,
          stream_length: 1,
          consumer_group_lag: 0,
          pending_count: 0,
          dlq_length: 0,
          consumers: 1,
        };
      },
      async close() {},
    };

    const worker = new RedisIngestWorker({
      redisQueue: mockRedisQueue as never,
      analytics: store,
      controlPlane: store,
      metrics: reg,
      healthPollIntervalMs: 10,
      alertCheckIntervalMs: 120,
      alerts: {
        async notify() {
          alertNotifyCalls++;
          return { sent: 0, resolved: 0 };
        },
      } as never,
      checkHealth: async () => {
        checkHealthCalls++;
        return { ok: true, dependencies: {} };
      },
    });

    // init() populates queue metrics immediately without triggering cold-start alert evaluation
    await worker.init();
    expect(queueHealthCalls).toBe(1);
    expect(checkHealthCalls).toBe(0);
    expect(alertNotifyCalls).toBe(0);

    // Queue poll after healthPollIntervalMs (before alertCheckIntervalMs) updates queue gauges only
    await new Promise((r) => setTimeout(r, 25));
    await worker.refreshQueueHealth(false);
    expect(queueHealthCalls).toBe(2);
    expect(checkHealthCalls).toBe(0);
    expect(alertNotifyCalls).toBe(0);

    // /metrics scrape explicitly disables alert evaluation even after alertCheckIntervalMs
    await new Promise((r) => setTimeout(r, 110));
    await worker.refreshQueueHealth(false, { evaluateAlerts: false });
    expect(queueHealthCalls).toBe(3);
    expect(checkHealthCalls).toBe(0);
    expect(alertNotifyCalls).toBe(0);

    // Normal worker loop refresh evaluates alerts once alertCheckIntervalMs has elapsed
    await worker.refreshQueueHealth(false);
    expect(checkHealthCalls).toBe(1);
    expect(alertNotifyCalls).toBe(1);

    worker.stop();
    await store.close();
  });

  it('ignores benign cold-boot NOT_LOADED identity_dict status, alerts on real exceptions, and auto-warms lazily', async () => {
    const baseRuntime = {
      rssBytes: 100 * 1024 * 1024,
      heapUsedBytes: 50 * 1024 * 1024,
      heapTotalBytes: 80 * 1024 * 1024,
      externalBytes: 1024,
      uptimeSeconds: 120,
      eventLoopLagP99Ms: 5,
      eventLoopLagMaxMs: 10,
    };

    // Cold-boot NOT_LOADED without last_exception should NOT fire a false critical alert
    const coldAlerts = evaluateOperationalAlerts({
      service: 'console-api',
      runtime: baseRuntime,
      dependencies: { clickhouse: { ok: true, latency_ms: 5 } },
      engine: {
        engine: 'clickhouse',
        top_projects_24h: [],
        clickhouse: {
          max_parts_per_partition: 10,
          total_active_parts: 20,
          unfinished_mutations: 0,
          failed_mutations: 0,
          identity_dict_status: 'NOT_LOADED',
          slow_queries_1h: [],
        },
      },
    });
    expect(coldAlerts.some((a) => a.code === 'CLICKHOUSE_DICT_ERROR')).toBe(false);

    // NOT_LOADED with last_exception MUST fire critical CLICKHOUSE_DICT_ERROR with exception summary
    const excAlerts = evaluateOperationalAlerts({
      service: 'console-api',
      runtime: baseRuntime,
      dependencies: { clickhouse: { ok: true, latency_ms: 5 } },
      engine: {
        engine: 'clickhouse',
        top_projects_24h: [],
        clickhouse: {
          max_parts_per_partition: 10,
          total_active_parts: 20,
          unfinished_mutations: 0,
          failed_mutations: 0,
          identity_dict_status: 'NOT_LOADED',
          identity_dict_last_exception: 'Code: 516. Authentication failed for dictionary source',
          slow_queries_1h: [],
        },
      },
    });
    const dictErr = excAlerts.find((a) => a.code === 'CLICKHOUSE_DICT_ERROR');
    expect(dictErr).toBeDefined();
    expect(dictErr?.message).toContain('Authentication failed');

    // getEngineDiagnostics triggers a fire-and-forget dictHas warmup when NOT_LOADED without exception
    const executedQueries: string[] = [];
    const mockClient = {
      async query(args: { query: string }) {
        executedQueries.push(args.query);
        return {
          async json() {
            if (args.query.includes('system.dictionaries')) {
              return [{ status: 'NOT_LOADED', bytes_allocated: 0, element_count: 0, last_exception: '' }];
            }
            return [];
          },
        };
      },
      async close() {},
    };
    const chStore = new ClickHouseAnalyticsStore({
      url: 'http://127.0.0.1:8123',
      client: mockClient as never,
      diagnosticsCacheTtlMs: 0,
    });
    const diag = await chStore.getEngineDiagnostics();
    await new Promise((r) => setTimeout(r, 10));
    expect(diag.clickhouse?.identity_dict_status).toBe('NOT_LOADED');
    expect(diag.clickhouse?.identity_dict_last_exception).toBeUndefined();
    expect(executedQueries.some((q) => q.includes("dictHas('identity_dict'"))).toBe(true);
    await chStore.close();
  });

  it('treats transient LOADED_AND_RELOADING and LOADING identity_dict states as healthy unless last_exception is set', async () => {
    expect(isClickHouseDictionaryHealthy('LOADED')).toBe(true);
    expect(isClickHouseDictionaryHealthy('LOADED_AND_RELOADING', '')).toBe(true);
    expect(isClickHouseDictionaryHealthy('LOADING', '   ')).toBe(true);
    expect(isClickHouseDictionaryHealthy('NOT_LOADED')).toBe(true);
    expect(isClickHouseDictionaryHealthy('FAILED')).toBe(false);
    expect(isClickHouseDictionaryHealthy('FAILED_AND_RELOADING')).toBe(false);
    expect(isClickHouseDictionaryHealthy('NOT_EXIST')).toBe(false);
    expect(isClickHouseDictionaryHealthy('LOADED_AND_RELOADING', 'Code: 159. Timeout')).toBe(false);
    expect(isClickHouseDictionaryHealthy('LOADED', 'Code: 516. Auth failed')).toBe(false);

    const baseRuntime = {
      rssBytes: 100 * 1024 * 1024,
      heapUsedBytes: 50 * 1024 * 1024,
      heapTotalBytes: 80 * 1024 * 1024,
      externalBytes: 1024,
      uptimeSeconds: 120,
      eventLoopLagP99Ms: 5,
      eventLoopLagMaxMs: 10,
    };

    const makeEvalInput = (
      status: string,
      opts: { lastException?: string; bytes?: number; elements?: number } = {}
    ) => ({
      service: 'console-api',
      runtime: baseRuntime,
      dependencies: { clickhouse: { ok: true, latency_ms: 5 } },
      engine: {
        engine: 'clickhouse' as const,
        top_projects_24h: [],
        clickhouse: {
          max_parts_per_partition: 10,
          total_active_parts: 20,
          unfinished_mutations: 0,
          failed_mutations: 0,
          identity_dict_status: status,
          ...(opts.lastException !== undefined
            ? { identity_dict_last_exception: opts.lastException }
            : {}),
          ...(opts.bytes !== undefined ? { identity_dict_bytes: opts.bytes } : {}),
          ...(opts.elements !== undefined ? { identity_dict_elements: opts.elements } : {}),
          slow_queries_1h: [],
        },
      },
    });

    // Clean background LIFETIME reload (LOADED_AND_RELOADING) must NOT fire CLICKHOUSE_DICT_ERROR,
    // and must keep evaluating memory thresholds without flapping.
    const reloadingAlerts = evaluateOperationalAlerts(
      makeEvalInput('LOADED_AND_RELOADING', {
        bytes: 600 * 1024 * 1024,
        elements: 120_000,
      })
    );
    expect(reloadingAlerts.some((a) => a.code === 'CLICKHOUSE_DICT_ERROR')).toBe(false);
    expect(reloadingAlerts.some((a) => a.code === 'CLICKHOUSE_DICT_MEMORY_HIGH')).toBe(true);

    // Clean initial LOADING must NOT fire CLICKHOUSE_DICT_ERROR
    const loadingAlerts = evaluateOperationalAlerts(makeEvalInput('LOADING'));
    expect(loadingAlerts.some((a) => a.code === 'CLICKHOUSE_DICT_ERROR')).toBe(false);

    // LOADED_AND_RELOADING or LOADED with a non-empty last_exception MUST fire CLICKHOUSE_DICT_ERROR
    const reloadingExc = evaluateOperationalAlerts(
      makeEvalInput('LOADED_AND_RELOADING', {
        lastException: 'Code: 159. Timeout exceeded while reading from identity_mappings',
      })
    ).find((a) => a.code === 'CLICKHOUSE_DICT_ERROR');
    expect(reloadingExc).toBeDefined();
    expect(reloadingExc?.message).toContain('LOADED_AND_RELOADING');
    expect(reloadingExc?.message).toContain('Timeout exceeded');

    const loadedExc = evaluateOperationalAlerts(
      makeEvalInput('LOADED', {
        lastException: 'Code: 516. Authentication failed for dictionary source',
      })
    ).find((a) => a.code === 'CLICKHOUSE_DICT_ERROR');
    expect(loadedExc).toBeDefined();
    expect(loadedExc?.message).toContain('Authentication failed');

    // FAILED_AND_RELOADING MUST fire CLICKHOUSE_DICT_ERROR even without last_exception
    const failedReloading = evaluateOperationalAlerts(makeEvalInput('FAILED_AND_RELOADING')).find(
      (a) => a.code === 'CLICKHOUSE_DICT_ERROR'
    );
    expect(failedReloading).toBeDefined();

    // Verify Prometheus prooftrace_clickhouse_identity_dict_healthy gauge and no warmup query on LOADED_AND_RELOADING
    let dictRow = {
      status: 'LOADED_AND_RELOADING',
      bytes_allocated: 2048,
      element_count: 10,
      last_exception: '',
    };
    const executedQueries: string[] = [];
    const mockClient = {
      async query(args: { query: string }) {
        executedQueries.push(args.query);
        return {
          async json() {
            if (args.query.includes('system.dictionaries')) {
              return [dictRow];
            }
            return [];
          },
        };
      },
      async close() {},
    };
    const reg = new MetricsRegistry();
    const chStore = new ClickHouseAnalyticsStore({
      url: 'http://127.0.0.1:8123',
      client: mockClient as never,
      metrics: reg,
      diagnosticsCacheTtlMs: 0,
    });

    await chStore.getEngineDiagnostics();
    await new Promise((r) => setTimeout(r, 10));
    expect(reg.renderPrometheus()).toContain('prooftrace_clickhouse_identity_dict_healthy 1');
    expect(executedQueries.some((q) => q.includes("dictHas('identity_dict'"))).toBe(false);

    dictRow = {
      status: 'LOADED_AND_RELOADING',
      bytes_allocated: 2048,
      element_count: 10,
      last_exception: 'Code: 159. Timeout exceeded',
    };
    await chStore.getEngineDiagnostics();
    expect(reg.renderPrometheus()).toContain('prooftrace_clickhouse_identity_dict_healthy 0');
    await chStore.close();
  });

  it('deduplicates cluster-wide alerts across replicas via distributed lock while preserving replica-local alerts', async () => {
    expect(isClusterWideAlertFingerprint('REDIS_QUEUE_LAG_HIGH:global')).toBe(true);
    expect(isClusterWideAlertFingerprint('CLICKHOUSE_DICT_ERROR:identity_dict')).toBe(true);
    expect(isClusterWideAlertFingerprint('DEPENDENCY_UNHEALTHY:clickhouse')).toBe(true);
    expect(isClusterWideAlertFingerprint('EVENT_LOOP_LAG_HIGH:console-api')).toBe(false);

    const claimedKeys = new Set<string>();
    const sharedLock = {
      async claimAlertCooldown(key: string) {
        if (claimedKeys.has(key)) return false;
        claimedKeys.add(key);
        return true;
      },
    };

    const webhookCalls: Array<Record<string, unknown>> = [];
    const makeDispatcher = () =>
      new AlertDispatcher({
        logger: new StructuredLogger({ service: 'replica-alerts', level: 'silent' }),
        feishuWebhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/cluster-test',
        cooldownMs: 300_000,
        minConsecutiveByCode: {},
        distributedLock: sharedLock,
        fetcher: async (_input, init) => {
          webhookCalls.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
          return new Response(JSON.stringify({ code: 0 }), { status: 200 });
        },
      });

    const replicaA = makeDispatcher();
    const replicaB = makeDispatcher();
    const sharedGlobalAlert = {
      code: 'REDIS_QUEUE_LAG_HIGH',
      fingerprint: 'REDIS_QUEUE_LAG_HIGH:global',
      severity: 'warning' as const,
      service: 'ingest-worker',
      title: 'Redis 采集队列出现积压',
      message: 'lag=12000',
      metric_value: 12000,
      threshold: 10000,
      hint: 'scale worker',
      detected_at: new Date().toISOString(),
    };
    const localAlert = {
      code: 'MEMORY_PRESSURE_HIGH',
      fingerprint: 'MEMORY_PRESSURE_HIGH:console-api',
      severity: 'warning' as const,
      service: 'console-api',
      title: '进程内存占用偏高',
      message: 'RSS 450MB',
      metric_value: 450,
      threshold: 420,
      hint: 'check memory',
      detected_at: new Date().toISOString(),
    };

    // Both replicas observe the same cluster-wide alert -> only replicaA dispatches
    const rA = await replicaA.notify([sharedGlobalAlert]);
    const rB = await replicaB.notify([sharedGlobalAlert]);
    expect(rA.sent).toBe(1);
    expect(rB.sent).toBe(0);
    expect(webhookCalls).toHaveLength(1);

    // Both replicas resolve -> only one sends ALERT_RESOLVED
    const resA = await replicaA.notify([]);
    const resB = await replicaB.notify([]);
    expect(resA.resolved + resB.resolved).toBe(1);
    expect(webhookCalls).toHaveLength(2);

    // Replica-local alerts are NOT suppressed by the distributed lock
    const locA = await replicaA.notify([localAlert]);
    const locB = await replicaB.notify([localAlert]);
    expect(locA.sent).toBe(1);
    expect(locB.sent).toBe(1);
    expect(webhookCalls).toHaveLength(4);
  });

  it('retries transient S3 502/503 responses on putChunk and getChunk without retrying 403/404', async () => {
    let putAttempts = 0;
    let getAttempts = 0;
    let forbiddenAttempts = 0;

    const blob = new S3ReplayBlobStore({
      endpoint: 'https://t3.storageapi.dev',
      bucket: 'prooftrace-replays',
      region: 'auto',
      accessKeyId: 'test_ak',
      secretAccessKey: 'test_sk',
      maxRetries: 2,
      retryBaseDelayMs: 5,
      fetcher: async (input) => {
        const req = input as Request;
        if (req.method === 'PUT' && req.url.includes('retry-put')) {
          putAttempts++;
          if (putAttempts < 3) return new Response('Bad Gateway', { status: 502 });
          return new Response('', { status: 200 });
        }
        if (req.method === 'GET' && req.url.includes('retry-get')) {
          getAttempts++;
          if (getAttempts === 1) return new Response('Service Unavailable', { status: 503 });
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        }
        if (req.method === 'PUT' && req.url.includes('forbidden')) {
          forbiddenAttempts++;
          return new Response('AccessDenied', { status: 403 });
        }
        return new Response('Not Found', { status: 404 });
      },
    });

    await blob.putChunk('replays/retry-put.json.gz', new Uint8Array([9, 8, 7]));
    expect(putAttempts).toBe(3);

    const bytes = await blob.getChunk('replays/retry-get.json.gz');
    expect(getAttempts).toBe(2);
    expect(Array.from(bytes ?? [])).toEqual([1, 2, 3]);

    expect(await blob.getChunk('replays/missing.json.gz')).toBeNull();
    await expect(
      blob.putChunk('replays/forbidden.json.gz', new Uint8Array([1]))
    ).rejects.toThrow('S3 putChunk failed (403)');
    expect(forbiddenAttempts).toBe(1);
  });

  it('retries transient timeouts and 5xx responses in S3ReplayBlobStore.ping() without retrying 404', async () => {
    // 1. First attempt hangs until AbortSignal.timeout fires; second attempt succeeds
    let timeoutAttempts = 0;
    const timeoutRetryWarnings: string[] = [];
    const timeoutBlob = new S3ReplayBlobStore({
      endpoint: 'https://t3.storageapi.dev',
      bucket: 'prooftrace-replays',
      region: 'auto',
      accessKeyId: 'test_ak',
      secretAccessKey: 'test_sk',
      pingTimeoutMs: 40,
      pingMaxRetries: 1,
      retryBaseDelayMs: 5,
      logger: new StructuredLogger({
        service: 'test-s3-ping',
        level: 'warn',
        sink: (line) => timeoutRetryWarnings.push(line),
      }),
      fetcher: async (input) => {
        const req = input as Request;
        timeoutAttempts++;
        if (timeoutAttempts === 1) {
          return new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener('abort', () => {
              reject(req.signal.reason ?? new Error('The operation was aborted due to timeout'));
            });
          });
        }
        return new Response(null, { status: 200 });
      },
    });

    const recovered = await timeoutBlob.ping();
    expect(recovered.ok).toBe(true);
    expect(timeoutAttempts).toBe(2);
    expect(timeoutRetryWarnings.some((l) => l.includes('S3 ping network error; retrying'))).toBe(
      true
    );

    // 2. First attempt returns transient 502, second returns 403 (valid object-scoped credentials)
    let statusAttempts = 0;
    const transient502Blob = new S3ReplayBlobStore({
      endpoint: 'https://t3.storageapi.dev',
      bucket: 'prooftrace-replays',
      region: 'auto',
      accessKeyId: 'test_ak',
      secretAccessKey: 'test_sk',
      pingMaxRetries: 1,
      retryBaseDelayMs: 5,
      fetcher: async () => {
        statusAttempts++;
        if (statusAttempts === 1) return new Response('Bad Gateway', { status: 502 });
        return new Response('Forbidden', { status: 403 });
      },
    });
    expect((await transient502Blob.ping()).ok).toBe(true);
    expect(statusAttempts).toBe(2);

    // 3. Persistent 503 exhausts retries and returns ok=false with HTTP 503
    let persistentAttempts = 0;
    const failingBlob = new S3ReplayBlobStore({
      endpoint: 'https://t3.storageapi.dev',
      bucket: 'prooftrace-replays',
      region: 'auto',
      accessKeyId: 'test_ak',
      secretAccessKey: 'test_sk',
      pingMaxRetries: 1,
      retryBaseDelayMs: 5,
      fetcher: async () => {
        persistentAttempts++;
        return new Response('Service Unavailable', { status: 503 });
      },
    });
    const failed = await failingBlob.ping();
    expect(failed.ok).toBe(false);
    expect(failed.error).toBe('HTTP 503');
    expect(persistentAttempts).toBe(2);

    // 4. Deterministic 404 (missing bucket) fails immediately without retrying
    let notFoundAttempts = 0;
    const missingBucketBlob = new S3ReplayBlobStore({
      endpoint: 'https://t3.storageapi.dev',
      bucket: 'nonexistent-bucket',
      region: 'auto',
      accessKeyId: 'test_ak',
      secretAccessKey: 'test_sk',
      pingMaxRetries: 1,
      retryBaseDelayMs: 5,
      fetcher: async () => {
        notFoundAttempts++;
        return new Response('Not Found', { status: 404 });
      },
    });
    const missing = await missingBucketBlob.ping();
    expect(missing.ok).toBe(false);
    expect(missing.error).toBe('HTTP 404');
    expect(notFoundAttempts).toBe(1);
  });

  it('requires 2 consecutive hits for DEPENDENCY_UNHEALTHY by default and logs pending failures at warn level', async () => {
    const depAlerts = evaluateOperationalAlerts({
      service: 'ingest-gateway',
      runtime: {
        rssBytes: 120 * 1024 * 1024,
        heapUsedBytes: 50 * 1024 * 1024,
        heapTotalBytes: 80 * 1024 * 1024,
        externalBytes: 0,
        uptimeSeconds: 300,
        eventLoopLagP99Ms: 5,
        eventLoopLagMaxMs: 12,
      },
      dependencies: {
        blobs_s3: {
          ok: false,
          latency_ms: 4012.5,
          error: 'The operation was aborted due to timeout',
        },
      },
      env: {},
    });
    expect(depAlerts).toHaveLength(1);
    expect(depAlerts[0].code).toBe('DEPENDENCY_UNHEALTHY');

    let nowMs = 1_700_000_000_000;
    const logLines: string[] = [];
    const claimedKeys: string[] = [];
    const webhookPayloads: Array<Record<string, unknown>> = [];

    const dispatcher = new AlertDispatcher({
      logger: new StructuredLogger({
        service: 'test-dep-debounce',
        level: 'info',
        sink: (line) => logLines.push(line),
      }),
      feishuWebhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/dep-test',
      cooldownMs: 300_000,
      distributedLock: {
        async claimAlertCooldown(key: string) {
          claimedKeys.push(key);
          return true;
        },
      },
      now: () => nowMs,
      fetcher: async (_url, init) => {
        webhookPayloads.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      },
    });

    // 1. Single transient blip -> logged as warn ALERT_PENDING, no webhook, no distributed lock claim
    expect(await dispatcher.notify(depAlerts)).toEqual({ sent: 0, resolved: 0 });
    expect(claimedKeys).toHaveLength(0);
    expect(webhookPayloads).toHaveLength(0);
    expect(
      logLines.some(
        (line) =>
          line.includes('"level":"warn"') &&
          line.includes('ALERT_PENDING: 依赖组件异常: blobs_s3 (1/2)')
      )
    ).toBe(true);

    // Recovers on next tick -> no orphan RESOLVED notification
    nowMs += 60_000;
    expect(await dispatcher.notify([])).toEqual({ sent: 0, resolved: 0 });
    expect(webhookPayloads).toHaveLength(0);

    // 2. Sustained 2 consecutive failures -> fires on 2nd tick, then resolves cleanly
    nowMs += 60_000;
    expect(await dispatcher.notify(depAlerts)).toEqual({ sent: 0, resolved: 0 });
    nowMs += 60_000;
    expect(await dispatcher.notify(depAlerts)).toEqual({ sent: 1, resolved: 0 });
    expect(claimedKeys).toEqual(['fire:DEPENDENCY_UNHEALTHY:blobs_s3:critical']);
    expect(webhookPayloads).toHaveLength(1);

    nowMs += 60_000;
    expect(await dispatcher.notify([])).toEqual({ sent: 0, resolved: 1 });
    expect(claimedKeys).toEqual([
      'fire:DEPENDENCY_UNHEALTHY:blobs_s3:critical',
      'resolve:DEPENDENCY_UNHEALTHY:blobs_s3',
    ]);
    expect(webhookPayloads).toHaveLength(2);
  });

  it('wires ALERT_DEPENDENCY_CONSECUTIVE default (2) and override (1) in createStorageFromEnv', async () => {
    const depAlert = {
      code: 'DEPENDENCY_UNHEALTHY',
      fingerprint: 'DEPENDENCY_UNHEALTHY:blobs_s3',
      severity: 'critical' as const,
      service: 'ingest-gateway',
      title: '依赖组件异常: blobs_s3',
      message: 'blobs_s3 探活失败',
      metric_value: 4000,
      threshold: 'healthy',
      hint: 'check s3',
      detected_at: new Date().toISOString(),
    };

    const defaultStorage = await createStorageFromEnv({
      STORAGE_DRIVER: 'sqlite',
      SQLITE_PATH: ':memory:',
      QUEUE_DRIVER: 'direct',
      BLOB_DRIVER: 'none',
      SEED_DEMO_PROJECT: '0',
      LOG_LEVEL: 'silent',
    });
    try {
      expect((await defaultStorage.alerts.notify([depAlert])).sent).toBe(0);
      expect((await defaultStorage.alerts.notify([depAlert])).sent).toBe(1);
    } finally {
      await defaultStorage.close();
    }

    const immediateStorage = await createStorageFromEnv({
      STORAGE_DRIVER: 'sqlite',
      SQLITE_PATH: ':memory:',
      QUEUE_DRIVER: 'direct',
      BLOB_DRIVER: 'none',
      SEED_DEMO_PROJECT: '0',
      LOG_LEVEL: 'silent',
      ALERT_DEPENDENCY_CONSECUTIVE: '1',
    });
    try {
      expect((await immediateStorage.alerts.notify([depAlert])).sent).toBe(1);
    } finally {
      await immediateStorage.close();
    }
  });

  it('produces dimension-aware PROJECT_RATE_LIMITED alerts and deduplicates them cluster-wide', () => {
    const baseRuntime = {
      rssBytes: 100 * 1024 * 1024,
      heapUsedBytes: 50 * 1024 * 1024,
      heapTotalBytes: 100 * 1024 * 1024,
      externalBytes: 0,
      uptimeSeconds: 120,
      eventLoopLagP99Ms: 5,
      eventLoopLagMaxMs: 10,
    };

    const alerts = evaluateOperationalAlerts({
      service: 'ingest-gateway',
      runtime: baseRuntime,
      dependencies: {},
      projectSignals: [
        {
          project_id: 'proj_sess',
          rate_limited_total: 199,
          rate_limited_by_dimension: { session: 199 },
          overflow_total: 0,
          window_minutes: 5,
        },
        {
          project_id: 'proj_quota',
          rate_limited_total: 120,
          rate_limited_by_dimension: { project: 100, session: 20 },
          overflow_total: 0,
          window_minutes: 5,
        },
        {
          project_id: 'proj_ip',
          rate_limited_total: 80,
          rate_limited_by_dimension: { ip: 80 },
          overflow_total: 0,
          window_minutes: 5,
        },
        {
          project_id: 'proj_replay',
          rate_limited_total: 60,
          rate_limited_by_dimension: { replay: 60 },
          overflow_total: 0,
          window_minutes: 5,
        },
      ],
    });

    const sessAlert = alerts.find((a) => a.project_id === 'proj_sess');
    expect(sessAlert?.code).toBe('PROJECT_RATE_LIMITED');
    expect(sessAlert?.title).toContain('单会话');
    expect(sessAlert?.message).toContain('（session: 199）');
    expect(sessAlert?.hint).toContain('调高 rate_limit_qps 无效');
    expect(isClusterWideAlertFingerprint(sessAlert!.fingerprint)).toBe(true);

    const quotaAlert = alerts.find((a) => a.project_id === 'proj_quota');
    expect(quotaAlert?.title).toContain('项目频繁触发写入限流');
    expect(quotaAlert?.message).toContain('（project: 100, session: 20）');
    expect(quotaAlert?.hint).toContain('rate_limit_qps');

    const ipAlert = alerts.find((a) => a.project_id === 'proj_ip');
    expect(ipAlert?.title).toContain('单 IP');
    expect(ipAlert?.message).toContain('（ip: 80）');

    const replayAlert = alerts.find((a) => a.project_id === 'proj_replay');
    expect(replayAlert?.title).toContain('录像分片');
    expect(replayAlert?.message).toContain('（replay: 60）');
  });

  it('passes sentinel nowMs=-1 and monotonic server-TIME Lua script in consumeRateLimit', async () => {
    const evalCalls: Array<unknown[]> = [];
    const fakeQueue = Object.create(RedisStreamQueueAdapter.prototype) as RedisStreamQueueAdapter;
    (fakeQueue as unknown as { redis: { eval: (...args: unknown[]) => Promise<number> } }).redis = {
      eval: async (...args: unknown[]) => {
        evalCalls.push(args);
        return 1;
      },
    };

    expect(await fakeQueue.consumeRateLimit('sess:proj:s1', 15, 25, 100)).toBe(true);
    expect(await fakeQueue.consumeRateLimit('sess:proj:s1', 15, 25, 100, 1_798_423_820_500)).toBe(true);

    expect(evalCalls).toHaveLength(2);
    const [lua, numKeys, redisKey, cost, rate, burst, defaultNowArg] = evalCalls[0]!;
    expect(numKeys).toBe(1);
    expect(redisKey).toBe('prooftrace:rl:sess:proj:s1');
    expect(cost).toBe('15');
    expect(rate).toBe('25');
    expect(burst).toBe('100');
    expect(defaultNowArg).toBe('-1');
    expect(String(lua)).toContain("redis.call('TIME')");
    expect(String(lua)).toContain('elseif now > ts then');
    // Rejection path returns 0 before HMSET so rejected calls never rewrite stored state
    const rejectIdx = String(lua).indexOf('if tokens < cost then');
    const hmsetIdx = String(lua).indexOf("redis.call('HMSET'");
    expect(rejectIdx).toBeGreaterThan(0);
    expect(hmsetIdx).toBeGreaterThan(rejectIdx);

    expect(evalCalls[1]![6]).toBe('1798423820500');
  });

  it('uses Redis server TIME by default and resists cross-replica clock skew in consumeRateLimit', async () => {
    let redisProc: ChildProcess | null = null;
    let redisUrl = process.env.TEST_REDIS_URL;

    if (!redisUrl) {
      const candidates = ['/opt/homebrew/bin/redis-server', '/usr/local/bin/redis-server', 'redis-server'];
      for (const bin of candidates) {
        try {
          const proc = spawn(bin, [
            '--port',
            '16402',
            '--save',
            '',
            '--appendonly',
            'no',
            '--loglevel',
            'warning',
          ]);
          const started = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(true), 350);
            proc.once('error', () => {
              clearTimeout(timer);
              resolve(false);
            });
          });
          if (started) {
            redisProc = proc;
            redisUrl = 'redis://127.0.0.1:16402';
            break;
          }
        } catch {
          // try next
        }
      }
      if (!redisUrl) return;
    }

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const queue = new RedisStreamQueueAdapter({
      redisUrl,
      streamKey: `test:rl:events:${suffix}`,
      consumerGroup: `test-rl-grp-${suffix}`,
    });

    try {
      // 1. Default call omits nowMs -> uses authoritative Redis server TIME without error
      const liveKey = `sess:live:${suffix}`;
      expect(await queue.consumeRateLimit(liveKey, 60, 25, 100)).toBe(true);
      expect(await queue.consumeRateLimit(liveKey, 40, 25, 100)).toBe(true);
      expect(await queue.consumeRateLimit(liveKey, 15, 25, 100)).toBe(false);

      // 2. Even with explicit skewed clocks from two replicas (Replica B 500ms ahead of Replica A),
      //    rejected calls from slow Replica A must NOT rewind `ts` to mint phantom tokens for Replica B
      const skewKey = `sess:skew:${suffix}`;
      const baseMs = 1_798_423_820_000;
      // Drain burst completely at T + 500ms (fast replica)
      expect(await queue.consumeRateLimit(skewKey, 100, 25, 100, baseMs + 500)).toBe(true);
      // Slow replica arrives at T + 10ms (behind stored ts = T + 500ms) -> rejected, must NOT rewind ts
      expect(await queue.consumeRateLimit(skewKey, 15, 25, 100, baseMs + 10)).toBe(false);
      // Fast replica arrives 20ms later (T + 520ms) -> only 20ms elapsed (0.5 tokens), MUST still be rejected!
      expect(await queue.consumeRateLimit(skewKey, 15, 25, 100, baseMs + 520)).toBe(false);
      // Once a real 600ms has actually passed past stored ts (T + 1100ms -> 15 tokens), allowed again
      expect(await queue.consumeRateLimit(skewKey, 15, 25, 100, baseMs + 1100)).toBe(true);
    } finally {
      await queue.close();
      redisProc?.kill('SIGTERM');
    }
  });

  it('returns unbounded session totals from ClickHouse listSessionsPage including out-of-range offset fallback', async () => {
    const executed: Array<{ query: string; params: Record<string, unknown> }> = [];
    let nextRows: Array<Record<string, unknown>> = [];
    const mockClient = {
      async query(args: { query: string; query_params?: Record<string, unknown> }) {
        executed.push({ query: args.query, params: args.query_params ?? {} });
        const rows =
          args.query.includes('SELECT count() AS total_count')
            ? [{ total_count: '128' }]
            : nextRows;
        return {
          async json() {
            return rows;
          },
        };
      },
      async close() {},
    };

    const chStore = new ClickHouseAnalyticsStore({
      url: 'http://127.0.0.1:8123',
      client: mockClient as never,
    });

    try {
      // Page 1 returns 2 rows with total_count = "128" (ClickHouse UInt64 string)
      nextRows = [
        {
          project_id: 'proj_demo',
          session_id: 'sess_1',
          anonymous_id: 'anon_1',
          user_id: 'user_1',
          resolved_actor_id: 'user_1',
          start_time: '2026-12-28 10:00:00.000',
          end_time: '2026-12-28 10:01:00.000',
          entry_path: '/',
          exit_path: '/billing',
          country: 'CN',
          device_type: 'desktop',
          browser_name: 'Chrome',
          pv_count: 2,
          custom_event_count: 1,
          js_error_count: 0,
          api_error_count: 0,
          total_active_ms: 12000,
          triggered_events: ['$pageview'],
          replay_chunk_count: 2,
          replay_has_full_snapshot: 1,
          replay_events_count: 30,
          replay_byte_size: 4096,
          replay_duration_ms: 20000,
          total_count: '128',
        },
      ];

      const page1 = await chStore.listSessionsPage({
        projectId: 'proj_demo',
        limit: 50,
        offset: 0,
      });
      expect(page1.sessions).toHaveLength(1);
      expect(page1.total).toBe(128);
      expect(page1.has_more).toBe(true);
      expect(executed).toHaveLength(1);
      expect(executed[0].query).toContain('count() OVER () AS total_count');

      // Out-of-range page (offset > 0 with empty rows) triggers fallback count query without limit/offset
      nextRows = [];
      const emptyPage = await chStore.listSessionsPage({
        projectId: 'proj_demo',
        limit: 50,
        offset: 500,
      });
      expect(emptyPage.sessions).toEqual([]);
      expect(emptyPage.total).toBe(128);
      expect(emptyPage.has_more).toBe(false);
      expect(executed).toHaveLength(3);
      expect(executed[2].query).toContain('SELECT count() AS total_count');
      expect(executed[2].params).not.toHaveProperty('limit');
      expect(executed[2].params).not.toHaveProperty('offset');
    } finally {
      await chStore.close();
    }
  });
});
