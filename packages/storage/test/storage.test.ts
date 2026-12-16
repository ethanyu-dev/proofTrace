import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@behavior-infra/protocol';
import {
  LocalFsReplayBlobStore,
  RedisStreamQueueAdapter,
  S3ReplayBlobStore,
  SqliteUnifiedStore,
} from '../src/index.js';
import { RedisIngestWorker } from '../../../apps/ingest-worker/src/worker.js';

function makeEvent(overrides: Partial<NormalizedEvent>): NormalizedEvent {
  const ts = overrides.event_time_ms ?? Date.now();
  return {
    project_id: 'proj_demo',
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

describe('@behavior-infra/storage', () => {
  let tmpDir: string;
  let store: SqliteUnifiedStore;
  let blobs: LocalFsReplayBlobStore;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'behavior-storage-test-'));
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
      bucket: 'behavior-replays',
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
      expect(c.url).toBe('https://r2.example.cloudflarestorage.com/behavior-replays/replays/p1/s1/0.json.gz');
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
});
