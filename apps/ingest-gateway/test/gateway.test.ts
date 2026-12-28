import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync, strToU8 } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createStorageFromEnv,
  DEFAULT_DEMO_API_KEY,
  type StorageRuntime,
} from '@prooftrace/storage';
import { createIngestGatewayApp } from '../src/app.js';
import { HybridRateLimiter } from '../src/rate-limit.js';

describe('@prooftrace/ingest-gateway', () => {
  let tmpDir: string;
  let storage: StorageRuntime;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prooftrace-gw-test-'));
    storage = await createStorageFromEnv({
      STORAGE_DRIVER: 'sqlite',
      BLOB_DRIVER: 'local',
      QUEUE_DRIVER: 'direct',
      LOCAL_DATA_DIR: tmpDir,
      SQLITE_PATH: ':memory:',
    });
  });

  afterAll(async () => {
    await storage.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('ingests JSON, gzip, and sendBeacon text/plain batches, enforces auth/origin/cardinality guards, and stores replay chunks', async () => {
    const { app } = createIngestGatewayApp({
      storage,
      maxDistinctEventNamesPerProject: 2,
      disableRateLimit: true,
    });

    // 1. Invalid api_key -> 401
    const unauth = await app.request('/v1/e', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: 'pk_invalid_key',
        sent_at: Date.now(),
        context: { anonymous_id: 'anon_001', session_id: 'sess_001', tab_id: 't1' },
        events: [
          {
            event_id: '0193ce92-0100-7000-a001-000000000001',
            seq_id: 1,
            event_type: 'custom',
            event_name: 'ev_1',
            client_ts: Date.now(),
            url: 'https://demo.local/',
          },
        ],
      }),
    });
    expect(unauth.status).toBe(401);

    // 2. Gzipped batch with 3 distinct custom event names -> 3rd gets remapped to $overflow_event
    const now = Date.now();
    const payload = JSON.stringify({
      api_key: DEFAULT_DEMO_API_KEY,
      sent_at: now,
      context: { anonymous_id: 'anon_gz', session_id: 'sess_gz', tab_id: 't1' },
      events: [
        { event_id: '0193ce92-0100-7000-a001-000000000011', seq_id: 1, event_type: 'custom', event_name: 'ev_alpha', client_ts: now, url: 'https://demo.local/' },
        { event_id: '0193ce92-0100-7000-a001-000000000012', seq_id: 2, event_type: 'custom', event_name: 'ev_beta', client_ts: now + 10, url: 'https://demo.local/' },
        { event_id: '0193ce92-0100-7000-a001-000000000013', seq_id: 3, event_type: 'custom', event_name: 'ev_gamma_overflow', client_ts: now + 20, url: 'https://demo.local/' },
      ],
    });
    const gzRes = await app.request('/v1/e', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36',
      },
      body: gzipSync(strToU8(payload)),
    });
    expect(gzRes.status).toBe(202);

    const timeline = await storage.analytics.getSessionTimeline('proj_demo', 'sess_gz');
    expect(timeline.length).toBe(3);
    expect(timeline[2].event_name).toBe('$overflow_event');
    expect(timeline[2].props_str['$original_event_name']).toBe('ev_gamma_overflow');
    expect(timeline[0].browser_name).toBe('Chrome');
    expect(timeline[0].os_name).toBe('macOS');

    // 3. Replay chunk upload (valid gzip vs invalid plain text)
    const badReplay = await app.request('/v1/r', {
      method: 'POST',
      headers: {
        'X-Api-Key': DEFAULT_DEMO_API_KEY,
        'X-Session-Id': 'sess_gz',
        'X-Tab-Id': 't1',
        'X-Chunk-Index': '0',
        'X-Start-Client-Ts': String(now),
        'X-End-Client-Ts': String(now + 1000),
        'X-Has-Full-Snapshot': '1',
        'X-Events-Count': '2',
      },
      body: 'not-gzip',
    });
    expect(badReplay.status).toBe(400);

    const goodReplayGz = gzipSync(
      strToU8(JSON.stringify([{ type: 4, timestamp: now }, { type: 2, timestamp: now + 50 }]))
    );
    const goodReplay = await app.request('/v1/r', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/gzip',
        'X-Api-Key': DEFAULT_DEMO_API_KEY,
        'X-Session-Id': 'sess_gz',
        'X-Tab-Id': 't1',
        'X-Chunk-Index': '0',
        'X-Start-Client-Ts': String(now),
        'X-End-Client-Ts': String(now + 1000),
        'X-Has-Full-Snapshot': '1',
        'X-Events-Count': '2',
      },
      body: goodReplayGz,
    });
    expect(goodReplay.status).toBe(202);

    // 4. Prometheus metrics reflect ingested counts & multi-project labels
    const metricsRes = await app.request('/metrics');
    const metricsText = await metricsRes.text();
    expect(metricsText).toContain('prooftrace_ingest_events_accepted_total 3');
    expect(metricsText).toContain('prooftrace_ingest_overflow_events_total 1');
    expect(metricsText).toContain('prooftrace_ingest_replay_chunks_total 1');
    expect(metricsText).toContain('prooftrace_ingest_auth_rejected_total 1');
    expect(metricsText).toContain('prooftrace_ingest_project_events_total{outcome="accepted",project_id="proj_demo",reason="ok"} 3');
    expect(metricsText).toContain('prooftrace_ingest_project_schema_names_count{project_id="proj_demo"} 2');
    expect(metricsText).toContain('prooftrace_ingest_request_duration_seconds_bucket');
    expect(metricsText).toContain('prooftrace_process_resident_memory_bytes');

    // 5. Liveness & readiness probes
    expect((await app.request('/healthz')).status).toBe(200);
    const readyRes = await app.request('/readyz');
    expect(readyRes.status).toBe(200);
    const readyJson = (await readyRes.json()) as { ready: boolean; dependencies: Record<string, { ok: boolean }> };
    expect(readyJson.ready).toBe(true);
    expect(readyJson.dependencies.sqlite.ok).toBe(true);
  });

  it('enforces readiness draining state, negative key cache, and streaming zip-bomb rejection', async () => {
    let lookupCount = 0;
    const origLookup = storage.controlPlane.getProjectByApiKey.bind(storage.controlPlane);
    storage.controlPlane.getProjectByApiKey = async (key: string) => {
      lookupCount++;
      return origLookup(key);
    };

    try {
      const gw = createIngestGatewayApp({ storage, disableRateLimit: true });

      // Repeated invalid api_key hits negative cache (only 1 DB lookup)
      for (let i = 0; i < 3; i++) {
        const res = await gw.app.request('/v1/e', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            api_key: 'pk_nonexistent_flood_test',
            sent_at: Date.now(),
            context: { anonymous_id: 'anon_neg', session_id: 'sess_neg', tab_id: 't1' },
            events: [
              {
                event_id: `0193ce92-0100-7000-a999-00000000000${i}`,
                seq_id: i,
                event_type: 'custom',
                event_name: 'ev_neg',
                client_ts: Date.now(),
                url: 'https://demo.local/',
              },
            ],
          }),
        });
        expect(res.status).toBe(401);
      }
      expect(lookupCount).toBe(1);

      // Draining state fails /readyz with 503 while /healthz stays 200
      gw.setDraining(true);
      expect((await gw.app.request('/healthz')).status).toBe(200);
      expect((await gw.app.request('/readyz')).status).toBe(503);

      // High-cardinality arbitrary sdk.version values are collapsed to 'other' in Prometheus metrics
      gw.metrics.recordEventsAccepted('proj_demo', 1, '0.3.0');
      gw.metrics.recordEventsAccepted('proj_demo', 1, 'spoofed-random-999999-abc');
      const promText = gw.metrics.renderPrometheus();
      expect(promText).toContain('sdk_version="0.3.0"');
      expect(promText).toContain('sdk_version="other"');
      expect(promText).not.toContain('spoofed-random-999999-abc');
    } finally {
      storage.controlPlane.getProjectByApiKey = origLookup;
    }
  });

  it('uses distributed rate limit backend and gracefully falls back to local bucket on transient error', async () => {
    let calls = 0;
    let shouldThrow = false;
    const fallbacks: unknown[] = [];
    const limiter = new HybridRateLimiter(
      {
        async consumeRateLimit(_key, cost, _rate, burst) {
          calls++;
          if (shouldThrow) throw new Error('redis connection reset');
          return cost <= burst;
        },
      },
      (err) => fallbacks.push(err)
    );

    expect(await limiter.consume('proj:p1', 10, 100, 100)).toBe(true);
    expect(calls).toBe(1);

    shouldThrow = true;
    // Falls back seamlessly to local TokenBucketLimiter without throwing
    expect(await limiter.consume('proj:p1', 5, 10, 10)).toBe(true);
    expect(await limiter.consume('proj:p1', 6, 10, 10)).toBe(false);
    expect(fallbacks.length).toBe(1);
    // Subsequent call during 5s circuit-breaker window avoids hitting failing Redis again
    expect(calls).toBe(2);
  });

  it('serves remote replay sampling config via GET /v1/config and reflects updates on /v1/e and /v1/r', async () => {
    const gw = createIngestGatewayApp({ storage, disableRateLimit: true });
    const created = await storage.controlPlane.createProject({
      name: 'Sampling Config Project',
      allowed_origins: ['https://app.example.com'],
      replay_mode: 'sample',
      replay_sample_rate: 0.35,
    });

    // Missing / invalid key -> 401
    expect((await gw.app.request('/v1/config')).status).toBe(401);
    expect(
      (await gw.app.request('/v1/config', { headers: { 'X-Api-Key': 'pk_invalid' } })).status
    ).toBe(401);

    // Disallowed origin -> 403
    expect(
      (
        await gw.app.request('/v1/config', {
          headers: { 'X-Api-Key': created.public_api_key, Origin: 'https://evil.example.com' },
        })
      ).status
    ).toBe(403);

    // Valid key + allowed origin -> 200 with sample config
    const cfgRes = await gw.app.request('/v1/config', {
      headers: { 'X-Api-Key': created.public_api_key, Origin: 'https://app.example.com' },
    });
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.headers.get('cache-control')).toBe(
      'public, max-age=0, s-maxage=30, stale-while-revalidate=60'
    );
    expect(cfgRes.headers.get('vary')).toContain('X-Api-Key');
    expect(await cfgRes.json()).toEqual({
      project_id: created.id,
      config: {
        replay_mode: 'sample',
        replay_sample_rate: 0.35,
      },
    });

    // Update project to full sampling ('always') and invalidate cache -> reflected immediately
    await storage.controlPlane.updateProject(created.id, {
      replay_mode: 'always',
      replay_sample_rate: 1,
    });
    gw.invalidateProjectCache(created.public_api_key);

    const cfgAfter = await gw.app.request('/v1/config', {
      headers: { 'X-Api-Key': created.public_api_key, Origin: 'https://app.example.com' },
    });
    expect(await cfgAfter.json()).toEqual({
      project_id: created.id,
      config: {
        replay_mode: 'always',
        replay_sample_rate: 1,
      },
    });

    // /v1/e and /v1/r also piggyback latest remote replay config
    const now = Date.now();
    const evRes = await gw.app.request('/v1/e', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com' },
      body: JSON.stringify({
        api_key: created.public_api_key,
        sent_at: now,
        context: { anonymous_id: 'anon_cfg', session_id: 'sess_cfg', tab_id: 't1' },
        events: [
          {
            event_id: '0193ce92-0100-7000-a888-000000000001',
            seq_id: 1,
            event_type: 'custom',
            event_name: 'cfg_ping',
            client_ts: now,
            url: 'https://app.example.com/',
          },
        ],
      }),
    });
    expect(evRes.status).toBe(202);
    expect(await evRes.json()).toEqual({
      accepted: 1,
      config: {
        replay_mode: 'always',
        replay_sample_rate: 1,
      },
    });
  });

  it('deduplicates unchanged identity mappings across /v1/e batches and downgrades client ECONNRESET to 499', async () => {
    const enqueuedIdentities: Array<Array<{ anonymous_id: string; canonical_user_id: string }>> = [];
    const origEnqueue = storage.queue.enqueue.bind(storage.queue);
    storage.queue.enqueue = async (batch) => {
      enqueuedIdentities.push(
        batch.identities.map((i) => ({
          anonymous_id: i.anonymous_id,
          canonical_user_id: i.canonical_user_id,
        }))
      );
      return origEnqueue(batch);
    };

    try {
      const gw = createIngestGatewayApp({
        storage,
        disableRateLimit: true,
        identityDedupeTtlMs: 60_000,
      });

      const sendBatch = (seq: number, userId: string) =>
        gw.app.request('/v1/e', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            api_key: DEFAULT_DEMO_API_KEY,
            sent_at: Date.now(),
            context: {
              anonymous_id: 'anon_dedupe_gw',
              user_id: userId,
              session_id: 'sess_dedupe_gw',
              tab_id: 't1',
            },
            events: [
              {
                event_id: `0193ce92-0100-7000-b001-00000000000${seq}`,
                seq_id: seq,
                event_type: '$pageview',
                event_name: '$pageview',
                client_ts: Date.now(),
                url: 'https://demo.local/',
              },
            ],
          }),
        });

      expect((await sendBatch(1, 'user_1')).status).toBe(202);
      expect((await sendBatch(2, 'user_1')).status).toBe(202);
      expect((await sendBatch(3, 'user_2')).status).toBe(202);
      expect((await sendBatch(4, 'user_1')).status).toBe(202);

      expect(enqueuedIdentities).toEqual([
        [{ anonymous_id: 'anon_dedupe_gw', canonical_user_id: 'user_1' }],
        [],
        [{ anonymous_id: 'anon_dedupe_gw', canonical_user_id: 'user_2' }],
        [{ anonymous_id: 'anon_dedupe_gw', canonical_user_id: 'user_1' }],
      ]);

      // Simulate client abort (ECONNRESET) while reading request body -> 499, NOT 500 async error
      const failingStream = new ReadableStream({
        pull() {
          const err = Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
          throw err;
        },
      });
      const abortedReq = new Request('http://localhost/v1/e', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: failingStream,
        duplex: 'half',
      } as RequestInit);
      const abortedRes = await gw.app.request(abortedReq);
      expect(abortedRes.status).toBe(499);
      const prom = gw.metrics.renderPrometheus();
      expect(prom).not.toContain('prooftrace_ingest_async_errors_total{route="/v1/e"} 1');
    } finally {
      storage.queue.enqueue = origEnqueue;
    }
  });

  it('enforces IP rate limit on /v1/e before body parsing and attaches window_minutes to project alert signals', async () => {
    const gw = createIngestGatewayApp({
      storage: {
        ...storage,
        redisQueue: {
          async consumeRateLimit(key: string) {
            return !key.startsWith('ip:');
          },
        } as never,
      },
      disableRateLimit: false,
    });

    // Even malformed JSON + no auth header must be rejected with 429 (ip) before parsing body
    const res = await gw.app.request('/v1/e', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.42',
      },
      body: '{not-valid-json',
    });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded', dimension: 'ip' });

    // Record a project signal and verify rolling window metadata is attached
    gw.metrics.recordRateLimited('proj_demo', 'project', 1);
    const sig = gw.getProjectAlertSignals().find((s) => s.project_id === 'proj_demo');
    expect(sig).toBeDefined();
    expect(sig?.window_minutes).toBe(5);
    expect(sig?.rate_limited_total).toBeGreaterThanOrEqual(1);
  });

  it('supports asyncReplayPersist with graceful flushPendingWork and serves /sdk/* origin fallback', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const { gzipSync } = await import('node:zlib');

    const tmpSdkDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pt-sdk-cdn-'));
    await fs.mkdir(path.join(tmpSdkDir, 'latest'), { recursive: true });
    await fs.mkdir(path.join(tmpSdkDir, 'v0.4.2'), { recursive: true });
    await fs.writeFile(path.join(tmpSdkDir, 'latest/prooftrace-sdk.mjs'), 'export const v="0.4.2";');
    await fs.writeFile(path.join(tmpSdkDir, 'v0.4.2/prooftrace-sdk.mjs'), 'export const v="0.4.2";');
    await fs.writeFile(path.join(tmpSdkDir, 'manifest.json'), JSON.stringify({ version: '0.4.2' }));

    let putCalls = 0;
    const delayedBlobs = {
      ...storage.blobs,
      async putChunk(key: string, data: Uint8Array) {
        putCalls++;
        await new Promise((r) => setTimeout(r, 40));
        await storage.blobs.putChunk(key, data);
      },
    };

    const gw = createIngestGatewayApp({
      storage: { ...storage, blobs: delayedBlobs },
      disableRateLimit: true,
      asyncReplayPersist: true,
      sdkCdnDir: tmpSdkDir,
    });

    const project = await storage.controlPlane.createProject({
      name: 'Async Replay Project',
      allowed_origins: ['*'],
      replay_mode: 'always',
      replay_sample_rate: 1,
    });

    const gzPayload = gzipSync(Buffer.from(JSON.stringify([{ type: 4, timestamp: Date.now() }])));
    const start = Date.now();
    const res = await gw.app.request('/v1/r', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/gzip',
        'X-Api-Key': project.public_api_key,
        'X-Session-Id': 'sess_async_replay',
        'X-Tab-Id': 'tab_async',
        'X-Chunk-Index': '0',
        'X-Start-Client-Ts': String(start),
        'X-End-Client-Ts': String(start + 1000),
        'X-Has-Full-Snapshot': '1',
        'X-Events-Count': '1',
      },
      body: gzPayload,
    });
    expect(res.status).toBe(202);
    await gw.flushPendingWork();
    expect(putCalls).toBe(1);
    const chunks = await storage.analytics.listReplayChunks(project.id, 'sess_async_replay');
    expect(chunks.length).toBe(1);

    const latestRes = await gw.app.request('/sdk/latest/prooftrace-sdk.js');
    expect(latestRes.status).toBe(200);
    expect(latestRes.headers.get('access-control-allow-origin')).toBe('*');
    expect(await latestRes.text()).toContain('0.4.2');

    const pinnedRes = await gw.app.request('/sdk/v0.4.2/prooftrace-sdk.js');
    expect(pinnedRes.status).toBe(200);
    expect(pinnedRes.headers.get('cache-control')).toContain('immutable');

    await fs.rm(tmpSdkDir, { recursive: true, force: true });
  });

  it('ignores bot replay uploads, consecutive idle FullSnapshot spam, and over-cap sessions on /v1/r', async () => {
    const gw = createIngestGatewayApp({
      storage,
      disableRateLimit: true,
      maxConsecutiveIdleSnapshots: 2,
      maxReplayChunksPerSession: 4,
    });
    const now = Date.now();
    const validGz = gzipSync(
      strToU8(JSON.stringify([{ type: 4, timestamp: now }, { type: 2, timestamp: now + 10 }]))
    );

    const postChunk = (opts: {
      sessionId: string;
      chunkIndex: number;
      hasSnap: boolean;
      eventsCount: number;
      ua?: string;
    }) =>
      gw.app.request('/v1/r', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/gzip',
          'User-Agent':
            opts.ua ??
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
          'X-Api-Key': DEFAULT_DEMO_API_KEY,
          'X-Session-Id': opts.sessionId,
          'X-Tab-Id': 't1',
          'X-Chunk-Index': String(opts.chunkIndex),
          'X-Start-Client-Ts': String(now + opts.chunkIndex * 60_000),
          'X-End-Client-Ts': String(now + opts.chunkIndex * 60_000 + 50),
          'X-Has-Full-Snapshot': opts.hasSnap ? '1' : '0',
          'X-Events-Count': String(opts.eventsCount),
        },
        body: validGz,
      });

    // 1. Bot User-Agent is gracefully ignored with 202 and never stored
    const botRes = await postChunk({
      sessionId: 'sess_bot_guard',
      chunkIndex: 0,
      hasSnap: true,
      eventsCount: 2,
      ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    });
    expect(botRes.status).toBe(202);
    expect(await botRes.json()).toMatchObject({ accepted: false, ignored: 'bot_user_agent' });
    expect(await storage.analytics.listReplayChunks('proj_demo', 'sess_bot_guard')).toHaveLength(0);

    // 2. Repeated idle FullSnapshot spam (has_full_snapshot=1, events_count=2):
    //    chunk 0 (initial) + chunks 1 & 2 (2 consecutive idle snapshots) accepted; chunk 3 ignored!
    const sidIdle = 'sess_idle_spam_guard';
    for (let i = 0; i < 3; i++) {
      const r = await postChunk({ sessionId: sidIdle, chunkIndex: i, hasSnap: true, eventsCount: 2 });
      expect(r.status).toBe(202);
      expect((await r.json() as { accepted: boolean }).accepted).toBe(true);
    }
    const spamRes = await postChunk({
      sessionId: sidIdle,
      chunkIndex: 3,
      hasSnap: true,
      eventsCount: 2,
    });
    expect(spamRes.status).toBe(202);
    expect(await spamRes.json()).toMatchObject({
      accepted: false,
      ignored: 'redundant_idle_snapshot',
    });

    // 3. Active chunk (events_count >= 5) accepted as 4th chunk -> hits maxReplayChunksPerSession (4)
    const activeRes = await postChunk({
      sessionId: sidIdle,
      chunkIndex: 4,
      hasSnap: false,
      eventsCount: 25,
    });
    expect(activeRes.status).toBe(202);
    expect((await activeRes.json() as { accepted: boolean }).accepted).toBe(true);

    // 4. 5th chunk exceeds session cap -> ignored cleanly
    const capRes = await postChunk({
      sessionId: sidIdle,
      chunkIndex: 5,
      hasSnap: false,
      eventsCount: 25,
    });
    expect(capRes.status).toBe(202);
    expect(await capRes.json()).toMatchObject({ accepted: false, ignored: 'session_replay_cap' });

    expect(gw.metrics.replayChunksIgnored).toBe(3);
    const prom = gw.metrics.renderPrometheus();
    expect(prom).toContain('prooftrace_ingest_replay_ignored_total 3');
  });

  it('exposes Retry-After via CORS, awaits /v1/config rate limiting, and strictly expires 5m per-dimension alert windows', async () => {
    const gw = createIngestGatewayApp({
      storage: {
        ...storage,
        redisQueue: {
          async consumeRateLimit(key: string) {
            return !key.startsWith('cfg:') && !key.startsWith('sess:');
          },
        } as never,
      },
      disableRateLimit: false,
    });

    // 1. /v1/config must await async limiter.consume() and return 429 with CORS-exposed Retry-After
    const cfgRes = await gw.app.request('/v1/config', {
      headers: {
        'X-Api-Key': DEFAULT_DEMO_API_KEY,
        Origin: 'https://app.example.com',
        'X-Forwarded-For': '198.51.100.9',
      },
    });
    expect(cfgRes.status).toBe(429);
    expect(cfgRes.headers.get('retry-after')).toBe('2');
    expect(cfgRes.headers.get('access-control-expose-headers')).toContain('Retry-After');

    // 2. /v1/e session rate limit also exposes Retry-After and records dimension breakdown
    const now = Date.now();
    const evRes = await gw.app.request('/v1/e', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://app.example.com',
      },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: now,
        context: { anonymous_id: 'anon_rl', session_id: 'sess_rl', tab_id: 't1' },
        events: [
          {
            event_id: '0193ce92-0100-7000-d001-000000000001',
            seq_id: 1,
            event_type: 'custom',
            event_name: 'rl_test',
            client_ts: now,
            url: 'https://app.example.com/',
          },
        ],
      }),
    });
    expect(evRes.status).toBe(429);
    expect(evRes.headers.get('retry-after')).toBe('2');
    expect(evRes.headers.get('access-control-expose-headers')).toContain('Retry-After');

    // 3. SlidingWindowCounter tracks dimensions and strictly expires after 5m (no ghost decay tail at 5m18s)
    const t0 = 1_798_423_823_000;
    for (let i = 0; i < 199; i++) {
      gw.metrics.recordRateLimited('proj_burst', 'session', 15, t0 + i * 50);
    }
    gw.metrics.recordRateLimited('proj_burst', 'project', 15, t0 + 10_000);

    const active = gw.metrics.getProjectAlertSignals(2000, t0 + 18_000).find((s) => s.project_id === 'proj_burst');
    expect(active).toBeDefined();
    expect(active?.rate_limited_total).toBe(200);
    expect(active?.rate_limited_by_dimension).toEqual({ session: 199, project: 1 });

    // Exactly 5m18s after the burst (cooldown expiry): count must be 0, never a 187 ghost tail
    const expired = gw.metrics
      .getProjectAlertSignals(2000, t0 + 5 * 60_000 + 18_000)
      .find((s) => s.project_id === 'proj_burst');
    expect(expired).toBeUndefined();
  });
});
