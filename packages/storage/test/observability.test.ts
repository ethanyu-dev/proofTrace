import { spawn, type ChildProcess } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@prooftrace/protocol';
import {
  AlertDispatcher,
  ClickHouseAnalyticsStore,
  GzipValidationError,
  MetricsRegistry,
  RedisStreamQueueAdapter,
  SqliteUnifiedStore,
  StructuredLogger,
  computeModuleUsageReport,
  evaluateOperationalAlerts,
  isMetricsAuthorized,
  runWithRequestContext,
  safeGunzipStreamWithLimit,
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

  it('deduplicates concurrent analytics queries via singleflight/cache, filters PK event_types, and enforces explicit async_insert settings', async () => {
    const store = new ClickHouseAnalyticsStore({
      url: 'http://127.0.0.1:8123',
      replayMetaAsyncTimeoutMs: 10_000,
      analyticsCacheTtlMs: 15_000,
    });

    const queryCalls: Array<{ query: string }> = [];
    const insertCalls: Array<{ table: string; settings?: Record<string, unknown> }> = [];
    const now = Date.now();
    const fakeClient = {
      async query(args: { query: string }) {
        queryCalls.push({ query: args.query });
        await new Promise((r) => setTimeout(r, 15));
        return {
          async json() {
            return [
              {
                seq_id: 1,
                event_time: new Date(now - 60_000).toISOString().replace('T', ' ').replace('Z', ''),
                client_ts: now - 60_000,
                event_type: '$pageview',
                event_name: '$pageview',
                session_id: 's1',
                tab_id: 't1',
                anonymous_id: 'a1',
                user_id: 'u1',
                resolved_actor_id: 'u1',
                url_path: '/billing',
                release_version: '1.0.0',
                active_duration_ms: 5000,
                http_status: 0,
                net_duration_ms: 0,
                p_normalized_path: '/billing',
                p_module_group: 'billing',
                p_module_key: 'billing-home',
                p_module_label: 'Billing',
              },
            ];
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

    // Concurrent /users + /modules with slight timestamp drift share a single ClickHouse query via singleflight
    const [users, modReport] = await Promise.all([
      store.getUserActivitySummaries({ projectId: 'proj_sf', fromTsMs, toTsMs }),
      store.getModuleUsageReport({ projectId: 'proj_sf', fromTsMs: fromTsMs + 50, toTsMs: toTsMs + 50 }),
    ]);

    expect(queryCalls.length).toBe(1);
    expect(queryCalls[0].query).toContain("event_type IN ('$pageview', '$pageleave', '$heartbeat', '$subview', 'custom', '$error', '$identify', '$network')");
    expect(users.length).toBe(1);
    expect(users[0].actor_id).toBe('u1');
    expect(modReport.total_visits).toBe(1);

    // Subsequent call within TTL reuses cache without issuing another ClickHouse query
    await store.getModuleUsageReport({ projectId: 'proj_sf', fromTsMs, toTsMs });
    expect(queryCalls.length).toBe(1);

    // insertEvents passes explicit async_insert: 0 when asyncInsert: false AND invalidates cache
    await store.insertEvents([makeEvent({ project_id: 'proj_sf' })], { asyncInsert: false });
    expect(insertCalls[0]).toEqual({ table: 'events', settings: { async_insert: 0 } });

    await store.getUserActivitySummaries({ projectId: 'proj_sf', fromTsMs, toTsMs });
    expect(queryCalls.length).toBe(2);

    // insertReplayChunkMeta uses 10s async_insert timeout & 10MB buffer size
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
    expect(typeof webhookCalls[0].body.sign).toBe('string');

    // Second notify within cooldown should deduplicate
    const second = await dispatcher.notify(alerts);
    expect(second.sent).toBe(0);
    expect(webhookCalls.length).toBe(1);

    // Clearing all alerts emits RESOLVED notification
    const cleared = await dispatcher.notify([]);
    expect(cleared.resolved).toBe(alerts.length);
    expect(webhookCalls.length).toBe(2);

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
    } finally {
      await queue.close();
      await store.close();
      redisProc?.kill('SIGTERM');
    }
  });
});
