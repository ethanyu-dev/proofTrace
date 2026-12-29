import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@prooftrace/protocol';
import {
  DisabledReplayBlobStore,
  LocalFsReplayBlobStore,
  RedisStreamQueueAdapter,
  S3ReplayBlobStore,
  SourceMapSymbolicator,
  SqlGuardError,
  SqliteUnifiedStore,
  buildSourceMapObjectKey,
  createStorageFromEnv,
  evaluateProjectAlertRules,
  extractErrorIssueUpsertsFromEvents,
  isNonRetryableInitError,
  mergeErrorIssuesList,
  prepareSafeReadonlySql,
  runProjectAlertsEvaluationCycle,
  sanitizeDependenciesForProbe,
  startProjectAlertScheduler,
  testProjectAlertRule,
} from '../src/index.js';
import { ensureClickHouseUuid } from '../src/adapters/clickhouse.js';
import { RedisIngestWorker } from '../../../apps/ingest-worker/src/worker.js';

function makeEvent(overrides: Partial<NormalizedEvent>): NormalizedEvent {
  const ts = overrides.event_time_ms ?? Date.now();
  return {
    project_id: overrides.project_id ?? 'proj_demo',
    event_time: new Date(ts).toISOString(),
    event_time_ms: ts,
    client_ts: overrides.client_ts ?? ts,
    ingested_at: new Date(ts).toISOString(),
    event_id: overrides.event_id ?? `ev_${Math.random().toString(36).slice(2)}`,
    seq_id: overrides.seq_id ?? 1,
    event_type: overrides.event_type ?? 'custom',
    event_name: overrides.event_name ?? 'test_event',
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
    active_duration_ms: overrides.active_duration_ms ?? 0,
    max_scroll_pct: overrides.max_scroll_pct ?? 0,
    http_status: overrides.http_status ?? 0,
    net_duration_ms: overrides.net_duration_ms ?? 0,
    trace_id: overrides.trace_id ?? '',
    error_fingerprint: overrides.error_fingerprint ?? '',
    error_message: overrides.error_message ?? '',
    props_str: overrides.props_str ?? {},
    props_num: overrides.props_num ?? {},
  };
}

describe('@prooftrace/storage', () => {
  let tmpDir: string;
  let store: SqliteUnifiedStore;
  let blobs: LocalFsReplayBlobStore;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prooftrace-storage-test-'));
    store = new SqliteUnifiedStore({ dbPath: ':memory:', seedDemoProject: true });
    blobs = new LocalFsReplayBlobStore(path.join(tmpDir, 'replays'));
    await store.init();
    await blobs.init();
  });

  afterAll(async () => {
    await store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('stitches pre-login anonymous events with post-login events and aligns rrweb offsets', async () => {
    const base = Date.now() - 30_000;
    await store.insertEvents([
      makeEvent({
        event_id: 'ev_1',
        seq_id: 1,
        event_type: '$pageview',
        event_name: '$pageview',
        url_path: '/pricing',
        anonymous_id: 'anon_alice',
        user_id: '',
        session_id: 'sess_alice',
        client_ts: base,
        event_time_ms: base,
      }),
      makeEvent({
        event_id: 'ev_2',
        seq_id: 2,
        event_type: 'custom',
        event_name: 'select_plan',
        url_path: '/pricing',
        anonymous_id: 'anon_alice',
        user_id: '',
        session_id: 'sess_alice',
        client_ts: base + 5_000,
        event_time_ms: base + 5_000,
        props_str: { plan: 'pro' },
        props_num: { price: 99 },
      }),
      makeEvent({
        event_id: 'ev_3',
        seq_id: 3,
        event_type: '$identify',
        event_name: '$identify',
        url_path: '/profile',
        anonymous_id: 'anon_alice',
        user_id: 'user_alice',
        session_id: 'sess_alice',
        client_ts: base + 10_000,
        event_time_ms: base + 10_000,
      }),
      makeEvent({
        event_id: 'ev_4',
        seq_id: 4,
        event_type: 'custom',
        event_name: 'submit_order',
        url_path: '/checkout',
        anonymous_id: 'anon_alice',
        user_id: 'user_alice',
        session_id: 'sess_alice',
        client_ts: base + 15_000,
        event_time_ms: base + 15_000,
      }),
    ]);

    await store.upsertIdentityMappings([
      {
        project_id: 'proj_demo',
        anonymous_id: 'anon_alice',
        canonical_user_id: 'user_alice',
        updated_at: new Date().toISOString(),
      },
    ]);

    const gz = new Uint8Array(
      gzipSync(Buffer.from(JSON.stringify([{ type: 4, timestamp: base }, { type: 2, timestamp: base + 10 }])))
    );
    const objKey = 'replays/proj_demo/2026-12-16/sess_alice/tab_1_0.json.gz';
    await blobs.putChunk(objKey, gz);
    await store.insertReplayChunkMeta({
      project_id: 'proj_demo',
      session_id: 'sess_alice',
      tab_id: 'tab_1',
      chunk_index: 0,
      start_client_ts: base,
      end_client_ts: base + 20_000,
      has_full_snapshot: true,
      events_count: 2,
      byte_size: gz.byteLength,
      object_key: objKey,
      created_at: new Date().toISOString(),
    });

    const timeline = await store.getActorTimeline('proj_demo', 'user_alice');
    expect(timeline.length).toBe(4);
    // Pre-login anonymous event #1 is stitched to user_alice without mutating raw user_id!
    expect(timeline[0].user_id).toBe('');
    expect(timeline[0].resolved_actor_id).toBe('user_alice');
    // Event at +15s gets seek offset = 15000 - 2000 = 13000ms
    expect(timeline[3].seek_replay_offset_ms).toBe(13_000);

    // Verify GDPR deletion removes events, mappings, and returns object keys for blob purge
    const { deletedObjectKeys } = await store.deleteActorData('proj_demo', 'user_alice');
    expect(deletedObjectKeys).toEqual([objKey]);
    await blobs.deleteChunks(deletedObjectKeys);
    expect(await blobs.getChunk(objKey)).toBeNull();
    expect((await store.getActorTimeline('proj_demo', 'user_alice')).length).toBe(0);
  });

  it('computes conversion funnel with drop-off error attribution', async () => {
    const t0 = Date.now() - 20_000;
    await store.insertEvents([
      // User 1 converts all 3 steps
      makeEvent({ event_id: 'f1', seq_id: 1, session_id: 'fs1', anonymous_id: 'u1', event_type: '$pageview', event_name: '$pageview', url_path: '/pricing', event_time_ms: t0 }),
      makeEvent({ event_id: 'f2', seq_id: 2, session_id: 'fs1', anonymous_id: 'u1', event_type: 'custom', event_name: 'submit_order', event_time_ms: t0 + 1000 }),
      makeEvent({ event_id: 'f3', seq_id: 3, session_id: 'fs1', anonymous_id: 'u1', event_type: 'custom', event_name: 'payment_succeeded', event_time_ms: t0 + 2000 }),
      // User 2 hits 502 error right after submit_order and drops off
      makeEvent({ event_id: 'f4', seq_id: 1, session_id: 'fs2', anonymous_id: 'u2', event_type: '$pageview', event_name: '$pageview', url_path: '/pricing', event_time_ms: t0 }),
      makeEvent({ event_id: 'f5', seq_id: 2, session_id: 'fs2', anonymous_id: 'u2', event_type: 'custom', event_name: 'submit_order', event_time_ms: t0 + 1000 }),
      makeEvent({
        event_id: 'f6',
        seq_id: 3,
        session_id: 'fs2',
        anonymous_id: 'u2',
        event_type: '$network',
        event_name: '$api_error',
        http_status: 502,
        error_fingerprint: 'net_POST_502_/demo-api/checkout-fail',
        error_message: 'POST /demo-api/checkout-fail failed (502)',
        event_time_ms: t0 + 1500,
      }),
    ]);

    const funnel = await store.runFunnel({
      project_id: 'proj_demo',
      window_seconds: 600,
      from_ts_ms: t0 - 1000,
      to_ts_ms: t0 + 60_000,
      steps: [
        { label: 'Pricing', event_type: '$pageview', url_path: '/pricing' },
        { label: 'Submit', event_type: 'custom', event_name: 'submit_order' },
        { label: 'Paid', event_type: 'custom', event_name: 'payment_succeeded' },
      ],
    });

    expect(funnel.steps.map((s) => s.actors_reached)).toEqual([2, 2, 1]);
    expect(funnel.steps[2].conversion_from_start_pct).toBe(50);
    // Drop-off error after step 2 (Submit) should attribute the 502 payment failure!
    expect(funnel.steps[1].dropoff_errors.length).toBe(1);
    expect(funnel.steps[1].dropoff_errors[0].affected_actors).toBe(1);
    expect(funnel.steps[1].dropoff_errors[0].message).toContain('502');
  });

  it('signs AWS SigV4 requests cleanly in S3ReplayBlobStore (R2/S3/MinIO)', async () => {
    const captured: Array<{ url: string; method: string; auth: string | null }> = [];
    const s3 = new S3ReplayBlobStore({
      endpoint: 'https://r2.example.cloudflarestorage.com',
      bucket: 'prooftrace-replays',
      region: 'auto',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
      fetcher: async (input) => {
        const req = input as Request;
        captured.push({
          url: req.url,
          method: req.method,
          auth: req.headers.get('authorization'),
        });
        if (req.method === 'GET') {
          return new Response(new Uint8Array([31, 139, 8, 0]), { status: 200 });
        }
        return new Response(null, { status: 200 });
      },
    });

    await s3.putChunk('replays/p1/s1/0.json.gz', new Uint8Array([31, 139, 8, 0]));
    const loaded = await s3.getChunk('replays/p1/s1/0.json.gz');
    await s3.deleteChunks(['replays/p1/s1/0.json.gz']);

    expect(loaded?.byteLength).toBe(4);
    expect(captured.length).toBe(3);
    for (const c of captured) {
      expect(c.url).toBe('https://r2.example.cloudflarestorage.com/prooftrace-replays/replays/p1/s1/0.json.gz');
      expect(c.auth).toContain('AWS4-HMAC-SHA256');
    }
  });

  it('produces and consumes batches end-to-end over real Redis Streams + RedisIngestWorker', async () => {
    let redisProc: ChildProcess | null = null;
    let redisUrl = process.env.TEST_REDIS_URL;

    if (!redisUrl) {
      const candidates = ['/opt/homebrew/bin/redis-server', '/usr/local/bin/redis-server', 'redis-server'];
      let started = false;
      for (const bin of candidates) {
        try {
          const proc = spawn(bin, [
            '--port',
            '16399',
            '--save',
            '',
            '--appendonly',
            'no',
            '--loglevel',
            'warning',
          ]);
          started = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(true), 350);
            proc.once('error', () => {
              clearTimeout(timer);
              resolve(false);
            });
          });
          if (started) {
            redisProc = proc;
            redisUrl = 'redis://127.0.0.1:16399';
            break;
          }
        } catch {
          // Try next binary candidate
        }
      }
      if (!redisUrl) return; // Skip only if no Redis server or TEST_REDIS_URL is available
    }

    const streamSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const queue = new RedisStreamQueueAdapter({
      redisUrl,
      streamKey: `test:behavior:events:${streamSuffix}`,
      consumerGroup: `test-group-${streamSuffix}`,
    });
    const workerStore = new SqliteUnifiedStore({ dbPath: ':memory:', seedDemoProject: true });
    await workerStore.init();

    try {
      const worker = new RedisIngestWorker({
        redisQueue: queue,
        analytics: workerStore,
        controlPlane: workerStore,
        batchFlushSize: 2,
        batchFlushMs: 500,
        blockMs: 200,
      });
      await worker.init();

      const now = Date.now();
      await queue.enqueue({
        events: [
          makeEvent({ event_id: 'rs_1', seq_id: 1, session_id: 'rs_sess', anonymous_id: 'rs_anon', event_name: 'redis_ev_1', event_time_ms: now }),
          makeEvent({ event_id: 'rs_2', seq_id: 2, session_id: 'rs_sess', anonymous_id: 'rs_anon', event_name: 'redis_ev_2', event_time_ms: now + 500 }),
        ],
        identities: [
          { project_id: 'proj_demo', anonymous_id: 'rs_anon', canonical_user_id: 'rs_user', updated_at: new Date().toISOString() },
        ],
        schemas: [
          { project_id: 'proj_demo', event_name: 'redis_ev_1', prop_key: '__event__', value_type: 'string', last_seen_at: new Date().toISOString() },
        ],
      });

      expect(await queue.getStreamLength()).toBe(1);
      const flushed = await worker.tick(true);
      expect(flushed).toBe(2);
      expect(worker.processedEventsTotal).toBe(2);

      const timeline = await workerStore.getActorTimeline('proj_demo', 'rs_user');
      expect(timeline.length).toBe(2);
      expect(timeline.map((e) => e.event_name)).toEqual(['redis_ev_1', 'redis_ev_2']);
    } finally {
      await queue.close();
      await workerStore.close();
      redisProc?.kill('SIGTERM');
    }
  });

  it('computes deduped user dwell, per-module/sub-module metrics, cohort comparison, narrative compression, semantic catalog, and guarded read-only SQL', async () => {
    const isoStore = new SqliteUnifiedStore({ dbPath: ':memory:', seedDemoProject: true });
    await isoStore.init();

    try {
      await isoStore.createProject({ id: 'proj_secret', name: 'Other Secret Project' });
      const base = Date.now() - 120_000;

      // Seed secret project event to verify cross-tenant SQL isolation
      await isoStore.insertEvents([
        makeEvent({
          project_id: 'proj_secret',
          event_id: 'sec_1',
          user_id: 'secret_ceo',
          event_type: '$pageview',
          event_name: '$pageview',
          event_time_ms: base,
        }),
      ]);

      // Seed realistic admin-cloudplatform events across 2 overlapping tabs & 2 brands
      await isoStore.insertEvents([
        // Alice on novita: Tab 1 enters /api-product/multimodal, active [0, 30s], calls AI tool, 1 failed write, 1 success write at +25s
        makeEvent({
          event_id: 'a1',
          seq_id: 1,
          session_id: 'sess_a1',
          tab_id: 'tab_1',
          user_id: 'alice',
          anonymous_id: 'anon_a',
          event_type: '$pageview',
          event_name: '$pageview',
          url_path: '/api-product/multimodal',
          event_time_ms: base,
          client_ts: base,
          props_str: {
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'api-product',
            module_key: 'api-product-multimodal',
            module_label: '多模态产品',
            sub_module: 'config',
            normalized_path: '/api-product/multimodal',
            display_name: 'Alice Ops',
          },
        }),
        makeEvent({
          event_id: 'a2',
          seq_id: 2,
          session_id: 'sess_a1',
          tab_id: 'tab_1',
          user_id: 'alice',
          anonymous_id: 'anon_a',
          event_type: 'custom',
          event_name: '$api_action',
          url_path: '/api-product/multimodal',
          event_time_ms: base + 12_000,
          client_ts: base + 12_000,
          http_status: 200,
          net_duration_ms: 4_500,
          props_str: {
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'api-product',
            module_key: 'api-product-multimodal',
            module_label: '多模态产品',
            sub_module: 'config',
            api_path: '/server/ai-tools/schema-create',
            method: 'POST',
            category: 'ai_tool',
            is_mutation: 'false',
            biz_success: 'true',
          },
          props_num: { duration_ms: 4_500 },
        }),
        makeEvent({
          event_id: 'a3',
          seq_id: 3,
          session_id: 'sess_a1',
          tab_id: 'tab_1',
          user_id: 'alice',
          anonymous_id: 'anon_a',
          event_type: 'custom',
          event_name: '$api_action',
          url_path: '/api-product/multimodal',
          event_time_ms: base + 18_000,
          client_ts: base + 18_000,
          http_status: 200,
          net_duration_ms: 300,
          props_str: {
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'api-product',
            module_key: 'api-product-multimodal',
            module_label: '多模态产品',
            sub_module: 'config',
            api_path: '/v1/admin/fusion/create',
            method: 'POST',
            category: 'write',
            is_mutation: 'true',
            biz_success: 'false',
            biz_error_code: '400',
            biz_error_message: 'Invalid OpenAPI Schema',
          },
          props_num: { duration_ms: 300 },
        }),
        makeEvent({
          event_id: 'a4',
          seq_id: 4,
          session_id: 'sess_a1',
          tab_id: 'tab_1',
          user_id: 'alice',
          anonymous_id: 'anon_a',
          event_type: 'custom',
          event_name: '$api_action',
          url_path: '/api-product/multimodal',
          event_time_ms: base + 25_000,
          client_ts: base + 25_000,
          http_status: 200,
          net_duration_ms: 280,
          props_str: {
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'api-product',
            module_key: 'api-product-multimodal',
            module_label: '多模态产品',
            sub_module: 'config',
            api_path: '/v1/admin/fusion/create',
            method: 'POST',
            category: 'write',
            is_mutation: 'true',
            biz_success: 'true',
          },
          props_num: { duration_ms: 280 },
        }),
        makeEvent({
          event_id: 'a5',
          seq_id: 5,
          session_id: 'sess_a1',
          tab_id: 'tab_1',
          user_id: 'alice',
          anonymous_id: 'anon_a',
          event_type: '$heartbeat',
          event_name: '$heartbeat',
          url_path: '/api-product/multimodal',
          event_time_ms: base + 30_000,
          client_ts: base + 30_000,
          active_duration_ms: 30_000,
          props_str: {
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'api-product',
            module_key: 'api-product-multimodal',
            module_label: '多模态产品',
            sub_module: 'config',
          },
          props_num: {
            active_start_ts: base,
            active_end_ts: base + 30_000,
            wall_duration_ms: 30_000,
          },
        }),
        // Overlapping Tab 2 for Alice: [20s, 40s] (overlaps 10s with Tab 1 -> deduped total should be 40s, raw = 50s!)
        makeEvent({
          event_id: 'a6',
          seq_id: 1,
          session_id: 'sess_a1',
          tab_id: 'tab_2',
          user_id: 'alice',
          anonymous_id: 'anon_a',
          event_type: '$pageview',
          event_name: '$pageview',
          url_path: '/pricing/discount',
          event_time_ms: base + 20_000,
          client_ts: base + 20_000,
          props_str: {
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'pricing',
            module_key: 'pricing-discount',
            module_label: '折扣管理',
          },
        }),
        makeEvent({
          event_id: 'a7',
          seq_id: 2,
          session_id: 'sess_a1',
          tab_id: 'tab_2',
          user_id: 'alice',
          anonymous_id: 'anon_a',
          event_type: '$pageleave',
          event_name: '$pageleave',
          url_path: '/pricing/discount',
          event_time_ms: base + 40_000,
          client_ts: base + 40_000,
          active_duration_ms: 20_000,
          props_str: {
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'pricing',
            module_key: 'pricing-discount',
            module_label: '折扣管理',
            leave_reason: 'spa_navigation',
          },
          props_num: {
            active_start_ts: base + 20_000,
            active_end_ts: base + 40_000,
            wall_duration_ms: 20_000,
          },
        }),
        // Bob on ppio (wujie): spends 15s on pricing-discount
        makeEvent({
          event_id: 'b1',
          seq_id: 1,
          session_id: 'sess_b1',
          tab_id: 'tab_b',
          user_id: 'bob',
          anonymous_id: 'anon_b',
          event_type: '$pageview',
          event_name: '$pageview',
          url_path: '/pricing/discount',
          event_time_ms: base + 5_000,
          client_ts: base + 5_000,
          props_str: {
            brand: 'ppio',
            runtime_mode: 'wujie',
            module_group: 'pricing',
            module_key: 'pricing-discount',
            module_label: '折扣管理',
          },
        }),
        makeEvent({
          event_id: 'b2',
          seq_id: 2,
          session_id: 'sess_b1',
          tab_id: 'tab_b',
          user_id: 'bob',
          anonymous_id: 'anon_b',
          event_type: '$pageleave',
          event_name: '$pageleave',
          url_path: '/pricing/discount',
          event_time_ms: base + 20_000,
          client_ts: base + 20_000,
          active_duration_ms: 15_000,
          props_str: {
            brand: 'ppio',
            runtime_mode: 'wujie',
            module_group: 'pricing',
            module_key: 'pricing-discount',
            module_label: '折扣管理',
            leave_reason: 'unmount',
          },
          props_num: {
            active_start_ts: base + 5_000,
            active_end_ts: base + 20_000,
            wall_duration_ms: 15_000,
          },
        }),
      ]);

      // 1. User activity summary: Alice deduped_active_ms = 40_000 (not 50_000!)
      const users = await isoStore.getUserActivitySummaries({
        projectId: 'proj_demo',
        fromTsMs: base - 10_000,
        toTsMs: base + 120_000,
      });
      expect(users.length).toBe(2);
      const alice = users.find((u) => u.actor_id === 'alice')!;
      expect(alice.display_name).toBe('Alice Ops');
      expect(alice.deduped_active_ms).toBe(40_000);
      expect(alice.raw_active_ms).toBe(50_000);
      expect(alice.write_action_count).toBe(2);
      expect(alice.write_success_count).toBe(1);
      expect(alice.write_error_count).toBe(1);
      expect(alice.ai_tool_call_count).toBe(1);

      // 1b. User activity report preserves unbounded totals even when limited to Top 1
      const limitedUserReport = await isoStore.getUserActivityReport({
        projectId: 'proj_demo',
        fromTsMs: base - 10_000,
        toTsMs: base + 120_000,
        limit: 1,
      });
      expect(limitedUserReport.users.length).toBe(1);
      expect(limitedUserReport.users[0].actor_id).toBe('alice');
      expect(limitedUserReport.total_active_users).toBe(2);
      expect(limitedUserReport.total_deduped_active_ms).toBe(55_000);

      // 2. Module usage report
      const modReport = await isoStore.getModuleUsageReport({
        projectId: 'proj_demo',
        fromTsMs: base - 10_000,
        toTsMs: base + 120_000,
        groupBy: 'module_key',
      });
      const discountRow = modReport.rows.find((r) => r.module_key === 'pricing-discount')!;
      expect(discountRow.total_active_ms).toBe(35_000);
      expect(discountRow.unique_actors).toBe(2);

      // 2b. Module usage report supports actorQuery (display_name / actor_id fuzzy filter)
      const aliceModReport = await isoStore.getModuleUsageReport({
        projectId: 'proj_demo',
        fromTsMs: base - 10_000,
        toTsMs: base + 120_000,
        actorQuery: 'Alice',
        groupBy: 'module_key',
      });
      const aliceDiscountRow = aliceModReport.rows.find((r) => r.module_key === 'pricing-discount')!;
      expect(aliceDiscountRow.total_active_ms).toBe(20_000);
      expect(aliceDiscountRow.unique_actors).toBe(1);

      const multiRow = modReport.rows.find((r) => r.module_key === 'api-product-multimodal')!;
      expect(multiRow.avg_first_write_ms).toBe(25_000);
      expect(multiRow.ai_tool_call_count).toBe(1);
      expect(multiRow.write_error_count).toBe(1);

      // 3. Cohort comparison: novita vs ppio
      const cmp = await isoStore.compareCohorts({
        project_id: 'proj_demo',
        dimension: 'brand',
        from_ts_ms: base - 10_000,
        to_ts_ms: base + 120_000,
        left: { value: 'novita', label: 'Novita' },
        right: { value: 'ppio', label: 'PPIO' },
      });
      expect(cmp.left.total_deduped_active_ms).toBe(40_000);
      expect(cmp.right.total_deduped_active_ms).toBe(15_000);

      // 4. Narrative compression collapses heartbeats & captures writes/AI/errors
      const narrative = await isoStore.getSessionNarrative('proj_demo', { sessionId: 'sess_a1' });
      expect(narrative.collapsed_heartbeats).toBe(2);
      expect(narrative.deduped_active_ms).toBe(40_000);
      expect(narrative.steps.some((s) => s.category === 'ai_tool')).toBe(true);
      expect(narrative.steps.some((s) => s.category === 'write' && s.summary.includes('FAILED'))).toBe(true);
      expect(narrative.summary_text).toContain('Actor alice');

      // 5. Semantic catalog persistence
      await isoStore.upsertProjectSemanticCatalog('proj_demo', {
        project_id: 'proj_demo',
        app_name: 'admin-cloudplatform',
        updated_at: new Date().toISOString(),
        modules: [
          {
            module_group: 'api-product',
            module_key: 'api-product-multimodal',
            label: '多模态产品',
            path: '/api-product/multimodal',
            spec_summary: 'Manage multimodal product OpenAPI schemas and pricing configs.',
          },
        ],
        events: [],
        metrics_glossary: [],
      });
      const loadedCatalog = await isoStore.getProjectSemanticCatalog('proj_demo');
      expect(loadedCatalog?.app_name).toBe('admin-cloudplatform');
      expect(loadedCatalog?.modules.length).toBe(1);

      // 6. Guarded Read-Only SQL: allows scoped SELECT & CTE, blocks cross-tenant & mutations
      const qRes = await isoStore.runReadonlySql(
        'proj_demo',
        `WITH e AS (SELECT user_id, active_duration_ms FROM events)
         SELECT user_id, SUM(active_duration_ms) AS total_ms
         FROM e GROUP BY user_id ORDER BY total_ms DESC`
      );
      expect(qRes.row_count).toBe(2);
      expect(qRes.rows.every((r) => r.user_id !== 'secret_ceo')).toBe(true);

      // Attempting to filter another project_id still returns 0 rows because of tenant scoping!
      const crossTenant = await isoStore.runReadonlySql(
        'proj_demo',
        `SELECT * FROM events WHERE project_id = 'proj_secret'`
      );
      expect(crossTenant.row_count).toBe(0);

      // Forbidden tables / mutations / multi-statements must throw SqlGuardError
      await expect(
        isoStore.runReadonlySql('proj_demo', 'SELECT * FROM projects')
      ).rejects.toThrow(SqlGuardError);
      await expect(
        isoStore.runReadonlySql('proj_demo', 'DELETE FROM events')
      ).rejects.toThrow(SqlGuardError);
      await expect(
        isoStore.runReadonlySql('proj_demo', 'SELECT 1; DROP TABLE events')
      ).rejects.toThrow(SqlGuardError);
      await expect(
        isoStore.runReadonlySql('proj_demo', 'PRAGMA table_info(events)')
      ).rejects.toThrow(SqlGuardError);
      await expect(
        isoStore.runReadonlySql('proj_demo', 'SELECT * FROM events e, projects p')
      ).rejects.toThrow(SqlGuardError);
      await expect(
        isoStore.runReadonlySql('proj_demo', 'SELECT * FROM (SELECT 1) a, projects')
      ).rejects.toThrow(SqlGuardError);
      await expect(
        isoStore.runReadonlySql('proj_demo', 'SELECT * FROM events SETTINGS readonly = 0')
      ).rejects.toThrow(SqlGuardError);

      // Phase 0 SQL sandbox escape regression tests (all 4+ exploit vectors must be blocked!)
      // 1. CTE global/UNION/self shadowing
      await expect(
        isoStore.runReadonlySql(
          'proj_demo',
          "SELECT project_id, user_id FROM events UNION ALL SELECT * FROM (WITH events AS (SELECT '', '') SELECT * FROM events)"
        )
      ).rejects.toThrow(SqlGuardError);
      await expect(
        isoStore.runReadonlySql('proj_demo', 'WITH events AS (SELECT * FROM events) SELECT * FROM events')
      ).rejects.toThrow(SqlGuardError);
      await expect(
        isoStore.runReadonlySql(
          'proj_demo',
          "SELECT id, public_api_key FROM projects UNION ALL SELECT * FROM (WITH projects AS (SELECT '', '') SELECT * FROM projects)"
        )
      ).rejects.toThrow(SqlGuardError);
      // 2. SQLite backslash string-escape differential
      await expect(
        isoStore.runReadonlySql(
          'proj_demo',
          "SELECT '\\' UNION SELECT public_api_key FROM projects /*'*/"
        )
      ).rejects.toThrow(SqlGuardError);
      // 3. SQLite parenthesized table expression & bracketed identifiers
      await expect(
        isoStore.runReadonlySql('proj_demo', 'SELECT * FROM (projects)')
      ).rejects.toThrow(SqlGuardError);
      await expect(
        isoStore.runReadonlySql('proj_demo', 'SELECT * FROM (events)')
      ).rejects.toThrow(SqlGuardError);
      await expect(
        isoStore.runReadonlySql('proj_demo', 'SELECT * FROM [projects]')
      ).rejects.toThrow(SqlGuardError);
      // 4. ClickHouse dictGet* / merge() / sleep() / RECURSIVE / nested comments / bare IN table
      expect(() =>
        prepareSafeReadonlySql({
          sql: "SELECT dictGetString('identity_dict', 'canonical_user_id', ('proj_secret', 'anon_1'))",
          projectId: 'proj_demo',
          dialect: 'clickhouse',
        })
      ).toThrow(SqlGuardError);
      expect(() =>
        prepareSafeReadonlySql({
          sql: "SELECT * FROM merge(currentDatabase(), 'events')",
          projectId: 'proj_demo',
          dialect: 'clickhouse',
        })
      ).toThrow(SqlGuardError);
      expect(() =>
        prepareSafeReadonlySql({
          sql: 'WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n < 100) SELECT * FROM c',
          projectId: 'proj_demo',
          dialect: 'sqlite',
        })
      ).toThrow(SqlGuardError);
      expect(() =>
        prepareSafeReadonlySql({
          sql: 'SELECT /* /* nested */ */ * FROM events',
          projectId: 'proj_demo',
          dialect: 'clickhouse',
        })
      ).toThrow(SqlGuardError);
      expect(() =>
        prepareSafeReadonlySql({
          sql: 'SELECT * FROM events WHERE user_id IN projects',
          projectId: 'proj_demo',
          dialect: 'clickhouse',
        })
      ).toThrow(SqlGuardError);

      // Legitimate scalar FROM expressions must still work
      expect(() =>
        prepareSafeReadonlySql({
          sql: "SELECT TRIM(BOTH '/' FROM url_path) AS p FROM events",
          projectId: 'proj_demo',
          dialect: 'clickhouse',
        })
      ).not.toThrow();

      // ClickHouse UUID normalization must prevent non-UUID poison pills
      const validUuid = '0193ce92-0100-7000-a001-000000000001';
      expect(ensureClickHouseUuid(validUuid)).toBe(validUuid);
      const mappedA = ensureClickHouseUuid('ev_legacy_non_uuid_123');
      const mappedB = ensureClickHouseUuid('ev_legacy_non_uuid_123');
      expect(mappedA).toBe(mappedB);
      expect(mappedA).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);

      // S3 ping treats HTTP 403 (object-scoped R2/S3 credentials) as healthy reachable endpoint
      const s3ObjectScoped = new S3ReplayBlobStore({
        endpoint: 'https://r2.example.cloudflarestorage.com',
        bucket: 'prooftrace-replays',
        region: 'auto',
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'SECRETEXAMPLE',
        fetcher: async () => new Response('Forbidden', { status: 403 }),
      });
      expect((await s3ObjectScoped.ping()).ok).toBe(true);

      // S3 multi-key delete uses batch POST ?delete with Content-MD5 and falls back on 501
      const batchCalls: Array<{ method: string; url: string; md5: string | null }> = [];
      const s3Batch = new S3ReplayBlobStore({
        endpoint: 'https://r2.example.cloudflarestorage.com',
        bucket: 'prooftrace-replays',
        region: 'auto',
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'SECRETEXAMPLE',
        fetcher: async (input) => {
          const req = input as Request;
          batchCalls.push({
            method: req.method,
            url: req.url,
            md5: req.headers.get('content-md5'),
          });
          return new Response('<DeleteResult/>', { status: 200 });
        },
      });
      await s3Batch.deleteChunks(['replays/p1/a.json.gz', 'replays/p1/b.json.gz']);
      expect(batchCalls.length).toBe(1);
      expect(batchCalls[0].method).toBe('POST');
      expect(batchCalls[0].url).toBe('https://r2.example.cloudflarestorage.com/prooftrace-replays?delete');
      expect(batchCalls[0].md5).toBeTruthy();

      // Fallback to individual DELETE when S3 gateway returns 501 for batch DeleteObjects
      const fallbackMethods: string[] = [];
      const s3Fallback = new S3ReplayBlobStore({
        endpoint: 'https://r2.example.cloudflarestorage.com',
        bucket: 'prooftrace-replays',
        region: 'auto',
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'SECRETEXAMPLE',
        fetcher: async (input) => {
          const req = input as Request;
          fallbackMethods.push(req.method);
          if (req.method === 'POST') return new Response('Not Implemented', { status: 501 });
          return new Response(null, { status: 204 });
        },
      });
      await s3Fallback.deleteChunks(['replays/p1/a.json.gz', 'replays/p1/b.json.gz']);
      expect(fallbackMethods).toEqual(['POST', 'DELETE', 'DELETE']);

      // Probe dependency error redaction hides raw backend details in production
      const redacted = sanitizeDependenciesForProbe(
        {
          postgres: { ok: false, latency_ms: 12, error: 'password auth failed for user postgres@internal' },
          redis: { ok: true, latency_ms: 1.5 },
        },
        false
      );
      expect(redacted.postgres.error).toBe('unavailable');
      expect(redacted.redis.ok).toBe(true);
    } finally {
      await isoStore.close();
    }
  });

  it('supports accurate funnel step dropped/converted session drill-down and extended session filtering/sorting', async () => {
    const base = Date.now() - 120_000;
    await store.insertEvents([
      // Dropped user on step 2 (brand=novita, runtime_mode=wujie)
      makeEvent({
        project_id: 'proj_demo',
        session_id: 'sess_fn_drop',
        anonymous_id: 'anon_fn_drop',
        event_type: '$pageview',
        event_name: '$pageview',
        url_path: '/billing',
        event_time_ms: base,
        client_ts: base,
        active_duration_ms: 5_000,
        props_str: { brand: 'novita', runtime_mode: 'wujie' },
      }),
      makeEvent({
        project_id: 'proj_demo',
        session_id: 'sess_fn_drop',
        anonymous_id: 'anon_fn_drop',
        seq_id: 2,
        event_type: '$error',
        event_name: '$js_error',
        url_path: '/billing',
        error_message: 'Billing crash',
        event_time_ms: base + 2_000,
        client_ts: base + 2_000,
        props_str: { brand: 'novita', runtime_mode: 'wujie' },
      }),
      // Converted user (brand=ppio, runtime_mode=standalone)
      makeEvent({
        project_id: 'proj_demo',
        session_id: 'sess_fn_conv',
        anonymous_id: 'anon_fn_conv',
        event_type: '$pageview',
        event_name: '$pageview',
        url_path: '/billing',
        event_time_ms: base + 10_000,
        client_ts: base + 10_000,
        active_duration_ms: 95_000,
        props_str: { brand: 'ppio', runtime_mode: 'standalone' },
      }),
      makeEvent({
        project_id: 'proj_demo',
        session_id: 'sess_fn_conv',
        anonymous_id: 'anon_fn_conv',
        seq_id: 2,
        event_type: '$pageview',
        event_name: '$pageview',
        url_path: '/billing/done',
        event_time_ms: base + 25_000,
        client_ts: base + 25_000,
        props_str: { brand: 'ppio', runtime_mode: 'standalone' },
      }),
    ]);

    const funnelBase = {
      project_id: 'proj_demo',
      window_seconds: 1800,
      from_ts_ms: base - 10_000,
      to_ts_ms: base + 60_000,
      steps: [
        { event_type: '$pageview' as const, url_path: '/billing' },
        { event_type: '$pageview' as const, url_path: '/billing/done' },
      ],
    };

    const dropped = await store.getFunnelStepSessions({
      ...funnelBase,
      step_index: 2,
      outcome: 'dropped',
    });
    expect(dropped.total_actors).toBe(1);
    expect(dropped.sessions.map((s) => s.session_id)).toEqual(['sess_fn_drop']);

    const converted = await store.getFunnelStepSessions({
      ...funnelBase,
      step_index: 2,
      outcome: 'converted',
    });
    expect(converted.total_actors).toBe(1);
    expect(converted.sessions.map((s) => s.session_id)).toEqual(['sess_fn_conv']);

    const wujieList = await store.listSessions({
      projectId: 'proj_demo',
      fromTsMs: base - 10_000,
      toTsMs: base + 60_000,
      brand: 'novita',
      runtimeMode: 'wujie',
      urlPath: '/billing',
    });
    expect(wujieList.map((s) => s.session_id)).toEqual(['sess_fn_drop']);

    const sortedByActive = await store.listSessions({
      projectId: 'proj_demo',
      fromTsMs: base - 10_000,
      toTsMs: base + 60_000,
      urlPath: '/billing',
      sortBy: 'active_ms',
    });
    expect(sortedByActive[0].session_id).toBe('sess_fn_conv');

    const paged = await store.listSessions({
      projectId: 'proj_demo',
      fromTsMs: base - 10_000,
      toTsMs: base + 60_000,
      urlPath: '/billing',
      sortBy: 'active_ms',
      limit: 1,
      offset: 1,
    });
    expect(paged.map((s) => s.session_id)).toEqual(['sess_fn_drop']);

    const page1 = await store.listSessionsPage({
      projectId: 'proj_demo',
      fromTsMs: base - 10_000,
      toTsMs: base + 60_000,
      urlPath: '/billing',
      sortBy: 'active_ms',
      limit: 1,
      offset: 0,
    });
    expect(page1.total).toBe(2);
    expect(page1.has_more).toBe(true);
    expect(page1.sessions.map((s) => s.session_id)).toEqual(['sess_fn_conv']);

    const page2 = await store.listSessionsPage({
      projectId: 'proj_demo',
      fromTsMs: base - 10_000,
      toTsMs: base + 60_000,
      urlPath: '/billing',
      sortBy: 'active_ms',
      limit: 1,
      offset: 1,
    });
    expect(page2.total).toBe(2);
    expect(page2.has_more).toBe(false);
    expect(page2.sessions.map((s) => s.session_id)).toEqual(['sess_fn_drop']);

    const outOfRange = await store.listSessionsPage({
      projectId: 'proj_demo',
      fromTsMs: base - 10_000,
      toTsMs: base + 60_000,
      urlPath: '/billing',
      sortBy: 'active_ms',
      limit: 1,
      offset: 5,
    });
    expect(outOfRange.total).toBe(2);
    expect(outOfRange.has_more).toBe(false);
    expect(outOfRange.sessions).toEqual([]);
  });

  it('filters out unplayable, bot, instant static bounce, and pure long-idle replays when meaningfulReplay is enabled', async () => {
    const now = Date.now();
    const project = await store.createProject({ name: 'Replay Quality Filter Project' });
    const pid = project.id;

    // 1. Meaningful active session (active 25s, 45 rrweb events, 20s replay span)
    await store.insertEvents([
      makeEvent({
        project_id: pid,
        session_id: 'sess_q_good',
        event_type: '$pageview',
        event_name: '$pageview',
        event_time_ms: now - 40_000,
        active_duration_ms: 0,
      }),
      makeEvent({
        project_id: pid,
        session_id: 'sess_q_good',
        event_type: '$pageleave',
        event_name: '$pageleave',
        event_time_ms: now - 15_000,
        active_duration_ms: 25_000,
      }),
    ]);
    await store.insertReplayChunkMeta({
      project_id: pid,
      session_id: 'sess_q_good',
      tab_id: 't1',
      chunk_index: 0,
      start_client_ts: now - 40_000,
      end_client_ts: now - 20_000,
      has_full_snapshot: true,
      events_count: 45,
      byte_size: 24_000,
      object_key: 'replays/q/good_0.json.gz',
      created_at: new Date(now - 20_000).toISOString(),
    });

    // 2. Short session WITH JS error (always meaningful!)
    await store.insertEvents([
      makeEvent({
        project_id: pid,
        session_id: 'sess_q_err',
        event_type: '$error',
        event_name: '$js_error',
        event_time_ms: now - 30_000,
        active_duration_ms: 1_500,
      }),
    ]);
    await store.insertReplayChunkMeta({
      project_id: pid,
      session_id: 'sess_q_err',
      tab_id: 't1',
      chunk_index: 0,
      start_client_ts: now - 31_000,
      end_client_ts: now - 30_000,
      has_full_snapshot: true,
      events_count: 4,
      byte_size: 12_000,
      object_key: 'replays/q/err_0.json.gz',
      created_at: new Date(now - 30_000).toISOString(),
    });

    // 3. Unplayable session (missing FullSnapshot)
    await store.insertEvents([
      makeEvent({
        project_id: pid,
        session_id: 'sess_q_broken',
        event_type: '$pageview',
        event_name: '$pageview',
        event_time_ms: now - 28_000,
        active_duration_ms: 15_000,
      }),
    ]);
    await store.insertReplayChunkMeta({
      project_id: pid,
      session_id: 'sess_q_broken',
      tab_id: 't1',
      chunk_index: 1,
      start_client_ts: now - 28_000,
      end_client_ts: now - 20_000,
      has_full_snapshot: false,
      events_count: 30,
      byte_size: 1_500,
      object_key: 'replays/q/broken_1.json.gz',
      created_at: new Date(now - 20_000).toISOString(),
    });

    // 4. Bot session with static snapshot
    await store.insertEvents([
      makeEvent({
        project_id: pid,
        session_id: 'sess_q_bot',
        device_type: 'bot',
        event_type: '$pageview',
        event_name: '$pageview',
        event_time_ms: now - 25_000,
        active_duration_ms: 3_000,
      }),
    ]);
    await store.insertReplayChunkMeta({
      project_id: pid,
      session_id: 'sess_q_bot',
      tab_id: 't1',
      chunk_index: 0,
      start_client_ts: now - 25_000,
      end_client_ts: now - 24_900,
      has_full_snapshot: true,
      events_count: 2,
      byte_size: 130_000,
      object_key: 'replays/q/bot_0.json.gz',
      created_at: new Date(now - 24_900).toISOString(),
    });

    // 5. Pure long-idle hang (10m open, 2s active, 0 errors, 0 custom events)
    await store.insertEvents([
      makeEvent({
        project_id: pid,
        session_id: 'sess_q_idle',
        event_type: '$pageview',
        event_name: '$pageview',
        event_time_ms: now - 650_000,
        active_duration_ms: 2_000,
      }),
    ]);
    await store.insertReplayChunkMeta({
      project_id: pid,
      session_id: 'sess_q_idle',
      tab_id: 't1',
      chunk_index: 0,
      start_client_ts: now - 650_000,
      end_client_ts: now - 50_000,
      has_full_snapshot: true,
      events_count: 20,
      byte_size: 1_500_000,
      object_key: 'replays/q/idle_0.json.gz',
      created_at: new Date(now - 50_000).toISOString(),
    });

    // 6. Instant static bounce (<5s, 2 rrweb events, 1 PV, 0 errors)
    await store.insertEvents([
      makeEvent({
        project_id: pid,
        session_id: 'sess_q_bounce',
        event_type: '$pageview',
        event_name: '$pageview',
        event_time_ms: now - 20_000,
        active_duration_ms: 1_200,
      }),
    ]);
    await store.insertReplayChunkMeta({
      project_id: pid,
      session_id: 'sess_q_bounce',
      tab_id: 't1',
      chunk_index: 0,
      start_client_ts: now - 20_000,
      end_client_ts: now - 19_800,
      has_full_snapshot: true,
      events_count: 2,
      byte_size: 90_000,
      object_key: 'replays/q/bounce_0.json.gz',
      created_at: new Date(now - 19_800).toISOString(),
    });

    // All sessions (no replay filter) returns all 6; broken has replay_playable=false & has_replay=false
    const all = await store.listSessions({ projectId: pid, fromTsMs: now - 700_000, toTsMs: now + 10_000 });
    expect(all).toHaveLength(6);
    const broken = all.find((s) => s.session_id === 'sess_q_broken');
    expect(broken?.has_replay).toBe(false);
    expect(broken?.replay_playable).toBe(false);
    expect(broken?.replay_chunk_count).toBe(1);

    // hasReplay=true excludes only unplayable broken session
    const playable = await store.listSessions({
      projectId: pid,
      fromTsMs: now - 700_000,
      toTsMs: now + 10_000,
      hasReplay: true,
    });
    expect(playable.map((s) => s.session_id).sort()).toEqual([
      'sess_q_bot',
      'sess_q_bounce',
      'sess_q_err',
      'sess_q_good',
      'sess_q_idle',
    ]);

    // meaningfulReplay=true keeps ONLY genuinely useful recordings (active & error)!
    const meaningful = await store.listSessions({
      projectId: pid,
      fromTsMs: now - 700_000,
      toTsMs: now + 10_000,
      hasReplay: true,
      meaningfulReplay: true,
    });
    expect(meaningful.map((s) => s.session_id).sort()).toEqual(['sess_q_err', 'sess_q_good']);
    const good = meaningful.find((s) => s.session_id === 'sess_q_good');
    expect(good?.replay_events_count).toBe(45);
    expect(good?.replay_byte_size).toBe(24_000);
    expect(good?.replay_duration_ms).toBe(20_000);
  });

  it('tracks Error Issues lifecycle with auto-regression and aggregates API Health with HTTP/biz errors & percentiles', async () => {
    const now = Date.now();
    const t0 = now - 120_000;
    const project = await store.createProject({
      name: 'Stability Test Project',
      environment: 'prod',
      trace_url_template: 'https://grafana.internal/explore?traceId={{trace_id}}',
    });
    expect(project.trace_url_template).toBe(
      'https://grafana.internal/explore?traceId={{trace_id}}'
    );

    const errEv1 = makeEvent({
      project_id: project.id,
      session_id: 'sess_err_1',
      anonymous_id: 'anon_e1',
      user_id: 'alice',
      event_type: '$error',
      event_name: '$js_error',
      url_path: '/pricing/discount',
      release_version: '1.0.0',
      error_fingerprint: 'err_aabbccdd',
      error_message: 'TypeError: Cannot read price',
      event_time_ms: t0,
      client_ts: t0,
      props_str: {
        brand: 'novita',
        runtime_mode: 'wujie',
        module_key: 'pricing-discount',
        culprit: 'calcPrice (/assets/Pricing.js:42)',
        handled: 'false',
        stack: 'TypeError: Cannot read price\n    at calcPrice (/assets/Pricing.js:42:10)',
        frames_json: JSON.stringify([
          { file: '/assets/Pricing.js', fn: 'calcPrice', line: 42, col: 10, in_app: true },
        ]),
        breadcrumbs: JSON.stringify([
          { ts: t0 - 1000, category: 'console', message: '[warn] missing tier' },
        ]),
      },
    });
    const errEv2 = makeEvent({
      project_id: project.id,
      session_id: 'sess_err_2',
      anonymous_id: 'anon_e2',
      user_id: 'bob',
      event_type: '$error',
      event_name: '$js_error',
      url_path: '/pricing/discount',
      release_version: '1.0.0',
      error_fingerprint: 'err_aabbccdd',
      error_message: 'TypeError: Cannot read price',
      event_time_ms: t0 + 10_000,
      client_ts: t0 + 10_000,
      props_str: {
        brand: 'ppio',
        runtime_mode: 'standalone',
        module_key: 'pricing-discount',
      },
    });

    const netEvents = [
      makeEvent({
        project_id: project.id,
        session_id: 'sess_err_1',
        anonymous_id: 'anon_e1',
        event_type: '$network',
        event_name: '$api_request',
        http_status: 200,
        net_duration_ms: 120,
        event_time_ms: t0 + 1000,
        client_ts: t0 + 1000,
        props_str: {
          method: 'POST',
          api_path: '/api/v1/orders/1001',
          api_route: '/api/v1/orders/:id',
          brand: 'novita',
          runtime_mode: 'wujie',
          module_key: 'pricing-discount',
          biz_success: 'true',
        },
        props_num: { sample_weight: 5 },
      }),
      makeEvent({
        project_id: project.id,
        session_id: 'sess_err_1',
        anonymous_id: 'anon_e1',
        event_type: '$network',
        event_name: '$api_error',
        http_status: 502,
        net_duration_ms: 2400,
        trace_id: 'tr_order_502',
        error_message: 'POST /api/v1/orders/:id failed (502)',
        event_time_ms: t0 + 2000,
        client_ts: t0 + 2000,
        props_str: {
          method: 'POST',
          api_path: '/api/v1/orders/1002',
          api_route: '/api/v1/orders/:id',
          brand: 'novita',
          runtime_mode: 'wujie',
          module_key: 'pricing-discount',
          biz_success: 'false',
        },
        props_num: { sample_weight: 1 },
      }),
      makeEvent({
        project_id: project.id,
        session_id: 'sess_err_2',
        anonymous_id: 'anon_e2',
        event_type: '$network',
        event_name: '$api_biz_error',
        http_status: 200,
        net_duration_ms: 450,
        trace_id: 'tr_order_biz',
        error_message: 'POST /api/v1/orders/:id biz error (40001): Quota exceeded',
        event_time_ms: t0 + 3000,
        client_ts: t0 + 3000,
        props_str: {
          method: 'POST',
          api_path: '/api/v1/orders/1003',
          api_route: '/api/v1/orders/:id',
          brand: 'ppio',
          runtime_mode: 'standalone',
          module_key: 'pricing-discount',
          biz_success: 'false',
          biz_error_code: '40001',
          biz_error_message: 'Quota exceeded',
        },
        props_num: { sample_weight: 1 },
      }),
    ];

    await store.insertEvents([errEv1, errEv2, ...netEvents]);
    await store.upsertErrorIssues(extractErrorIssueUpsertsFromEvents([errEv1, errEv2]));

    const aggs = await store.getErrorIssuesAggregates({
      projectId: project.id,
      fromTsMs: t0 - 60_000,
      toTsMs: now + 60_000,
    });
    expect(aggs).toHaveLength(1);
    expect(aggs[0].occurrences).toBe(2);
    expect(aggs[0].affected_actors).toBe(2);

    // Resolve issue in release 1.0.0
    const resolved = await store.updateErrorIssue(project.id, 'err_aabbccdd', {
      status: 'resolved',
      resolved_in_release: '1.0.0',
      note: 'Fixed null guard in PR #99',
    });
    expect(resolved?.status).toBe('resolved');
    expect(resolved?.note).toBe('Fixed null guard in PR #99');

    // Stale event from BEFORE resolved_at must NOT regress the issue
    const staleUpsert = await store.upsertErrorIssues([
      {
        project_id: project.id,
        fingerprint: 'err_aabbccdd',
        title: 'TypeError: Cannot read price',
        culprit: 'calcPrice',
        event_name: '$js_error',
        event_time: new Date(t0 - 5000).toISOString(),
        release_version: '1.0.1',
        session_id: 'sess_stale',
        event_id: 'ev_stale',
      },
    ]);
    expect(staleUpsert.regressed).toHaveLength(0);
    expect((await store.getErrorIssueMeta(project.id, 'err_aabbccdd'))?.status).toBe('resolved');

    // New occurrence in release 1.1.0 AFTER resolved_at MUST automatically flip to regressed!
    const regUpsert = await store.upsertErrorIssues([
      {
        project_id: project.id,
        fingerprint: 'err_aabbccdd',
        title: 'TypeError: Cannot read price',
        culprit: 'calcPrice',
        event_name: '$js_error',
        event_time: new Date(Date.now() + 2000).toISOString(),
        release_version: '1.1.0',
        session_id: 'sess_reg_1',
        event_id: 'ev_reg_1',
      },
    ]);
    expect(regUpsert.regressed).toHaveLength(1);
    const metaAfter = await store.getErrorIssueMeta(project.id, 'err_aabbccdd');
    expect(metaAfter?.status).toBe('regressed');

    const merged = mergeErrorIssuesList(
      { projectId: project.id, fromTsMs: t0 - 60_000, toTsMs: now + 60_000, status: 'open' },
      aggs,
      metaAfter ? [metaAfter] : []
    );
    expect(merged.counts_by_status.regressed).toBe(1);
    expect(merged.items).toHaveLength(1);

    const detail = await store.getErrorIssueDetailAnalytics(
      project.id,
      'err_aabbccdd',
      t0 - 60_000,
      now + 60_000
    );
    expect(detail.samples).toHaveLength(2);
    expect(detail.samples[1].frames[0].fn).toBe('calcPrice');
    expect(detail.samples[1].breadcrumbs[0].category).toBe('console');
    expect(detail.breakdowns.brand.map((b) => b.value).sort()).toEqual(['novita', 'ppio']);

    // API Health summary & endpoint drill-down
    const apiHealth = await store.getApiHealthReport({
      projectId: project.id,
      fromTsMs: t0 - 60_000,
      toTsMs: now + 60_000,
    });
    expect(apiHealth.total_weighted_requests).toBe(7); // 5 + 1 + 1
    expect(apiHealth.total_errors).toBe(2); // 502 + biz 40001
    expect(apiHealth.endpoints).toHaveLength(1);
    expect(apiHealth.endpoints[0]).toMatchObject({
      method: 'POST',
      api_route: '/api/v1/orders/:id',
      http_5xx_count: 1,
      biz_err_count: 1,
    });

    const apiDetail = await store.getApiHealthEndpointDetail({
      projectId: project.id,
      method: 'POST',
      apiRoute: '/api/v1/orders/:id',
      fromTsMs: t0 - 60_000,
      toTsMs: now + 60_000,
    });
    expect(apiDetail.samples.some((s) => s.trace_id === 'tr_order_502')).toBe(true);
    expect(apiDetail.samples.some((s) => s.biz_error_code === '40001')).toBe(true);
    expect(apiDetail.status_breakdown.some((s) => s.kind === 'biz_error')).toBe(true);
  });

  it('supports Route B2 SourceMap symbolication with cache/debugId, project alert rules, and Route B3 vitals/frustration analytics', async () => {
    const project = await store.createProject({
      name: 'Route B2B3 Test Project',
      environment: 'prod',
      visibility: 'team',
    });

    // 1. SourceMap v3 upload + on-demand symbolication + persistent cache + debug_id priority
    const sourceCode = [
      'export interface Order {',
      '  id: string;',
      '  price?: number;',
      '}',
      '',
      'export function calculatePrice(order: Order) {',
      '  return order.price!.toFixed(2);',
      '}',
      'export const DONE = true;',
    ].join('\n');

    const mapJson = JSON.stringify({
      version: 3,
      debugId: 'aaaaaaaa-bbbb-4ccc-addd-eeeeeeeeeeee',
      sources: ['src/checkout/pricing.ts'],
      sourcesContent: [sourceCode],
      names: ['calculatePrice'],
      // VLQ: genCol=10, srcIdx=0, origLine=6 (1-based line 7), origCol=12, nameIdx=0
      mappings: 'UAMYA',
    });
    const gzMap = gzipSync(Buffer.from(mapJson, 'utf8'));
    const objectKey = buildSourceMapObjectKey(project.id, '2.0.0', 'sha_test_1');
    await blobs.putChunk(objectKey, new Uint8Array(gzMap));

    await store.upsertReleaseSourceMap({
      project_id: project.id,
      release_version: '2.0.0',
      file_name: 'pricing-1234.js.map',
      url_path: '/assets/pricing-1234.js',
      debug_id: 'aaaaaaaa-bbbb-4ccc-addd-eeeeeeeeeeee',
      object_key: objectKey,
      byte_size: gzMap.byteLength,
      sha256: 'sha_test_1',
      uploaded_by: 'ci-bot',
    });

    const symbolicator = new SourceMapSymbolicator(store, blobs);
    const symFrames = await symbolicator.symbolicateFrames({
      projectId: project.id,
      releaseVersion: '2.0.0',
      frames: [
        {
          file: 'https://cdn.other-domain.com/renamed/pricing.js',
          fn: 't',
          line: 1,
          col: 11,
          in_app: true,
        },
      ],
      debugIdsByFile: {
        'https://cdn.other-domain.com/renamed/pricing.js': 'aaaaaaaa-bbbb-4ccc-addd-eeeeeeeeeeee',
      },
    });
    expect(symFrames[0].symbolicated).toBe(true);
    expect(symFrames[0].orig_file).toBe('src/checkout/pricing.ts');
    expect(symFrames[0].orig_fn).toBe('calculatePrice');
    expect(symFrames[0].orig_line).toBe(7);
    expect(symFrames[0].orig_col).toBe(13);
    expect(symFrames[0].source_context?.line).toContain('order.price!.toFixed(2)');
    expect(symFrames[0].source_context?.pre.length).toBeGreaterThan(0);

    // Delete blob and verify persistent DB cache STILL resolves the same frame cleanly
    await blobs.deleteChunks([objectKey]);
    const symbolicatorFreshLru = new SourceMapSymbolicator(store, blobs);
    const cachedFrames = await symbolicatorFreshLru.symbolicateFrames({
      projectId: project.id,
      releaseVersion: '2.0.0',
      frames: [
        {
          file: 'https://cdn.other-domain.com/renamed/pricing.js',
          fn: 't',
          line: 1,
          col: 11,
          in_app: true,
        },
      ],
      debugIdsByFile: {
        'https://cdn.other-domain.com/renamed/pricing.js': 'aaaaaaaa-bbbb-4ccc-addd-eeeeeeeeeeee',
      },
    });
    expect(cachedFrames[0].symbolicated).toBe(true);
    expect(cachedFrames[0].orig_file).toBe('src/checkout/pricing.ts');

    // 2. Route B3 Vitals, Soft-Nav, Long Task & Frustration analytics
    const now = Date.now();
    const t0 = now - 5 * 60_000;
    await store.insertReplayChunkMeta({
      project_id: project.id,
      session_id: 'sess_frust_1',
      tab_id: 'tab_1',
      chunk_index: 0,
      start_client_ts: t0,
      end_client_ts: t0 + 30_000,
      has_full_snapshot: true,
      events_count: 10,
      byte_size: 256,
      object_key: 'replays/test_frust.json.gz',
      created_at: new Date(t0).toISOString(),
    });

    await store.insertEvents([
      makeEvent({
        project_id: project.id,
        session_id: 'sess_v1',
        event_type: '$vital',
        event_name: '$web_vital',
        url_path: '/checkout',
        release_version: '2.0.0',
        device_type: 'desktop',
        event_time_ms: t0 + 1_000,
        client_ts: t0 + 1_000,
        props_str: { metric: 'LCP', rating: 'poor', brand: 'novita', runtime_mode: 'wujie', module_key: '/checkout' },
        props_num: { value: 4500 },
      }),
      makeEvent({
        project_id: project.id,
        session_id: 'sess_v2',
        event_type: '$vital',
        event_name: '$web_vital',
        url_path: '/checkout',
        release_version: '2.0.0',
        device_type: 'desktop',
        event_time_ms: t0 + 2_000,
        client_ts: t0 + 2_000,
        props_str: { metric: 'CLS', rating: 'good', brand: 'novita', runtime_mode: 'wujie', module_key: '/checkout' },
        props_num: { value: 0.04 },
      }),
      makeEvent({
        project_id: project.id,
        session_id: 'sess_v1',
        event_type: '$vital',
        event_name: '$route_perf',
        url_path: '/checkout',
        release_version: '2.0.0',
        event_time_ms: t0 + 3_000,
        client_ts: t0 + 3_000,
        props_str: {
          from_module_key: '/pricing',
          module_key: '/checkout',
          transition_type: 'wujie_subapp',
          brand: 'novita',
          runtime_mode: 'wujie',
        },
        props_num: {
          route_change_ms: 420,
          api_settle_ms: 890,
          long_task_count: 2,
          total_blocking_ms: 180,
        },
      }),
      makeEvent({
        project_id: project.id,
        session_id: 'sess_v1',
        event_type: '$vital',
        event_name: '$long_task',
        url_path: '/checkout',
        release_version: '2.0.0',
        event_time_ms: t0 + 3_200,
        client_ts: t0 + 3_200,
        props_str: {
          script_url: 'https://cdn.novita.ai/assets/heavy-table.js',
          module_key: '/checkout',
          brand: 'novita',
        },
        props_num: { duration_ms: 190, blocking_ms: 140 },
      }),
      makeEvent({
        project_id: project.id,
        session_id: 'sess_frust_1',
        tab_id: 'tab_1',
        anonymous_id: 'anon_frust_1',
        event_type: '$frustration',
        event_name: '$rage_click',
        url_path: '/checkout',
        release_version: '2.0.0',
        event_time_ms: t0 + 10_000,
        client_ts: t0 + 10_000,
        props_str: {
          target_selector: 'button[data-testid="pay-now"]',
          target_tag: 'button',
          module_key: '/checkout',
          brand: 'novita',
          runtime_mode: 'wujie',
        },
        props_num: { click_count: 4, window_ms: 650 },
      }),
    ]);

    const vitals = await store.getWebVitalsSummary({
      projectId: project.id,
      fromTsMs: t0 - 60_000,
      toTsMs: now + 60_000,
    });
    const lcp = vitals.metrics.find((m) => m.metric === 'LCP');
    expect(lcp?.sample_count).toBe(1);
    expect(lcp?.p75).toBe(4500);
    expect(lcp?.rating).toBe('poor');
    expect(vitals.by_module[0].key).toBe('/checkout');

    const routes = await store.getRoutePerfSummary({
      projectId: project.id,
      fromTsMs: t0 - 60_000,
      toTsMs: now + 60_000,
    });
    expect(routes.routes).toHaveLength(1);
    expect(routes.routes[0].transition_type).toBe('wujie_subapp');
    expect(routes.routes[0].route_change_p75_ms).toBe(420);
    expect(routes.long_tasks_total).toBe(1);
    expect(routes.long_task_scripts[0].script_url).toContain('heavy-table.js');

    const frust = await store.getFrustrationSummary({
      projectId: project.id,
      fromTsMs: t0 - 60_000,
      toTsMs: now + 60_000,
    });
    expect(frust.total_rage_clicks).toBe(1);
    expect(frust.hotspots[0].target_selector).toBe('button[data-testid="pay-now"]');
    expect(frust.hotspots[0].sample_has_replay).toBe(true);
    expect(frust.hotspots[0].sample_seek_replay_offset_ms).toBe(8000);

    // 3. Project Alert Rules: test push + vitals_regression evaluation + cooldown suppression
    const rule = await store.createProjectAlertRule(project.id, {
      name: 'LCP 劣化飞书告警',
      rule_type: 'vitals_regression',
      channel: 'feishu',
      webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook-123',
      window_minutes: 30,
      cooldown_minutes: 60,
      threshold_count: 1,
      threshold_latency_ms: 4000,
    });

    const deliveredBodies: Array<Record<string, unknown>> = [];
    const mockFetch = (async (_url: string | URL, init?: RequestInit) => {
      deliveredBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ code: 0, msg: 'success' }), { status: 200 });
    }) as typeof fetch;

    const testEv = await testProjectAlertRule({
      project,
      rule,
      controlPlane: store,
      publicConsoleUrl: 'https://prooftrace.example.com',
      fetchFn: mockFetch,
    });
    expect(testEv.delivered).toBe(true);
    expect(deliveredBodies[0].msg_type).toBe('interactive');

    const eval1 = await evaluateProjectAlertRules({
      project,
      analytics: store,
      controlPlane: store,
      publicConsoleUrl: 'https://prooftrace.example.com',
      fetchFn: mockFetch,
    });
    expect(eval1.evaluated_rules).toBe(1);
    expect(eval1.triggered_events).toHaveLength(1);
    expect(eval1.triggered_events[0].delivered).toBe(true);

    // Immediate second evaluation must respect cooldown and trigger 0 alerts
    const eval2 = await evaluateProjectAlertRules({
      project,
      analytics: store,
      controlPlane: store,
      publicConsoleUrl: 'https://prooftrace.example.com',
      fetchFn: mockFetch,
    });
    expect(eval2.triggered_events).toHaveLength(0);

    // Multi-replica atomic claim & background scheduler cycle
    const projB = await store.createProject({
      name: 'Background Alert Cycle Project',
      environment: 'prod',
      visibility: 'team',
    });
    const projDisabled = await store.createProject({
      name: 'Disabled Rule Project',
      environment: 'prod',
      visibility: 'team',
    });
    await store.createProjectAlertRule(projDisabled.id, {
      name: 'Disabled Rule',
      rule_type: 'error_spike',
      enabled: false,
      webhook_url: 'https://hooks.example.com/disabled',
      threshold_count: 1,
    });
    const ruleB = await store.createProjectAlertRule(projB.id, {
      name: 'Concurrent Error Spike',
      rule_type: 'error_spike',
      channel: 'webhook',
      webhook_url: 'https://hooks.example.com/concurrent',
      window_minutes: 30,
      cooldown_minutes: 60,
      threshold_count: 1,
    });

    const enabledProjects = await store.listProjectIdsWithEnabledAlertRules();
    expect(enabledProjects).toContain(projB.id);
    expect(enabledProjects).not.toContain(projDisabled.id);

    await store.insertEvents([
      makeEvent({
        project_id: projB.id,
        event_type: '$error',
        event_name: '$js_error',
        error_fingerprint: 'err_race_1',
        error_message: 'Concurrent spike error',
        event_time_ms: Date.now() - 5_000,
        client_ts: Date.now() - 5_000,
      }),
    ]);

    let raceDeliveries = 0;
    const raceFetch = (async () => {
      raceDeliveries++;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    // Two concurrent replicas evaluating the same project MUST trigger only once
    const [raceA, raceB] = await Promise.all([
      runProjectAlertsEvaluationCycle({
        analytics: store,
        controlPlane: store,
        publicConsoleUrl: 'https://prooftrace.example.com',
        fetchFn: raceFetch,
      }),
      runProjectAlertsEvaluationCycle({
        analytics: store,
        controlPlane: store,
        publicConsoleUrl: 'https://prooftrace.example.com',
        fetchFn: raceFetch,
      }),
    ]);
    expect(raceA.triggered_events.length + raceB.triggered_events.length).toBe(1);
    expect(raceDeliveries).toBe(1);

    // Direct atomic claim check while inside cooldown returns false
    const secondClaim = await store.claimProjectAlertRuleTrigger(
      projB.id,
      ruleB.id,
      new Date().toISOString(),
      60
    );
    expect(secondClaim).toBe(false);

    // Scheduler starts cleanly, executes runNow(), and stops cleanly
    const scheduler = startProjectAlertScheduler({
      analytics: store,
      controlPlane: store,
      intervalMs: 60_000,
      initialDelayMs: 60_000,
      fetchFn: raceFetch,
    });
    const schedRes = await scheduler.runNow();
    expect(schedRes?.projects_checked).toBeGreaterThanOrEqual(2);
    expect(schedRes?.triggered_events).toHaveLength(0);
    scheduler.stop();
  });

  it('supports BLOB_DRIVER=none without touching filesystem and fails fast on non-retryable fs errors', async () => {
    const blockerFile = path.join(tmpDir, 'not-a-directory');
    await fs.writeFile(blockerFile, 'blocker');

    // BLOB_DRIVER=none (used by ingest-worker) must succeed even when LOCAL_DATA_DIR is unwritable/invalid
    const workerStorage = await createStorageFromEnv({
      SERVICE_NAME: 'ingest-worker-test',
      STORAGE_DRIVER: 'sqlite',
      SQLITE_PATH: ':memory:',
      QUEUE_DRIVER: 'direct',
      BLOB_DRIVER: 'none',
      LOCAL_DATA_DIR: path.join(blockerFile, 'unwritable-data'),
    });

    try {
      expect(workerStorage.blobs).toBeInstanceOf(DisabledReplayBlobStore);
      const health = await workerStorage.checkHealth();
      expect(health.ok).toBe(true);
      expect(Object.keys(health.dependencies).some((k) => k.startsWith('blobs_'))).toBe(false);
      await expect(workerStorage.blobs.putChunk('replays/a.gz', new Uint8Array([1]))).rejects.toThrow(
        /BLOB_DRIVER=none/
      );
      await expect(workerStorage.blobs.getChunk('replays/a.gz')).rejects.toThrow(/BLOB_DRIVER=none/);
      await expect(workerStorage.blobs.deleteChunks(['replays/a.gz'])).rejects.toThrow(/BLOB_DRIVER=none/);
    } finally {
      await workerStorage.close();
    }

    // Invalid BLOB_DRIVER should fail with a clear configuration error
    await expect(
      createStorageFromEnv({
        STORAGE_DRIVER: 'sqlite',
        SQLITE_PATH: ':memory:',
        QUEUE_DRIVER: 'direct',
        BLOB_DRIVER: 'gcs',
      })
    ).rejects.toThrow(/Unsupported BLOB_DRIVER/);

    // Non-retryable fs errors (ENOTDIR / EACCES / EROFS / EPERM) must fail immediately without 12-attempt backoff
    expect(isNonRetryableInitError(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe(true);
    expect(isNonRetryableInitError(Object.assign(new Error('ro'), { code: 'EROFS' }))).toBe(true);
    expect(isNonRetryableInitError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBe(false);

    const startMs = performance.now();
    await expect(
      createStorageFromEnv({
        STORAGE_DRIVER: 'sqlite',
        SQLITE_PATH: ':memory:',
        QUEUE_DRIVER: 'direct',
        BLOB_DRIVER: 'local',
        LOCAL_DATA_DIR: path.join(blockerFile, 'cannot-mkdir'),
        STORAGE_INIT_RETRIES: '12',
      })
    ).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(performance.now() - startMs).toBeLessThan(1000);

    // Also verify EACCES fast-fail on a read-only parent directory when running as non-root
    if (process.getuid?.() !== 0) {
      const roDir = path.join(tmpDir, 'readonly-parent');
      await fs.mkdir(roDir, { recursive: true });
      await fs.chmod(roDir, 0o555);
      try {
        const eaccesStart = performance.now();
        await expect(
          createStorageFromEnv({
            STORAGE_DRIVER: 'sqlite',
            SQLITE_PATH: ':memory:',
            QUEUE_DRIVER: 'direct',
            BLOB_DRIVER: 'local',
            LOCAL_DATA_DIR: path.join(roDir, '.data'),
            STORAGE_INIT_RETRIES: '12',
          })
        ).rejects.toMatchObject({ code: 'EACCES' });
        expect(performance.now() - eaccesStart).toBeLessThan(1000);
      } finally {
        await fs.chmod(roDir, 0o755);
      }
    }
  });
});
