import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { gzipSync, strToU8 } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createStorageFromEnv,
  DEFAULT_DEMO_API_KEY,
  type StorageRuntime,
} from '@behavior-infra/storage';
import { createIngestGatewayApp } from '@behavior-infra/ingest-gateway';
import { createConsoleApiApp } from '../src/app.js';

describe('@behavior-infra/console-api end-to-end HTTP lifecycle', () => {
  let tmpDir: string;
  let storage: StorageRuntime;
  let app: Hono;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'behavior-console-test-'));
    storage = await createStorageFromEnv({
      STORAGE_DRIVER: 'sqlite',
      BLOB_DRIVER: 'local',
      QUEUE_DRIVER: 'direct',
      LOCAL_DATA_DIR: tmpDir,
      SQLITE_PATH: ':memory:',
    });
    app = new Hono();
    app.route('/', createIngestGatewayApp({ storage, disableRateLimit: true }).app);
    app.route('/', createConsoleApiApp({ storage, enableDemoApi: true }));
  });

  afterAll(async () => {
    await storage.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('correlates custom events, errors, stitched identity, HLS keyframe replay stream, and GDPR deletion', async () => {
    const t0 = Date.now() - 25_000;

    // 1. Ingest pre-login anonymous actions + API 502 error
    await app.request('/v1/e', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: t0 + 10_000,
        context: { anonymous_id: 'anon_e2e_1', session_id: 'sess_e2e_1', tab_id: 'tab_main' },
        events: [
          { event_id: '0193ce92-0100-7000-b001-000000000001', seq_id: 1, event_type: '$pageview', event_name: '$pageview', client_ts: t0, url: 'https://shop.test/pricing' },
          { event_id: '0193ce92-0100-7000-b001-000000000002', seq_id: 2, event_type: 'custom', event_name: 'select_plan', client_ts: t0 + 3000, url: 'https://shop.test/pricing', props: { plan: 'pro', price: 99 } },
          { event_id: '0193ce92-0100-7000-b001-000000000003', seq_id: 3, event_type: '$network', event_name: '$api_error', client_ts: t0 + 14_000, url: 'https://shop.test/checkout', http_status: 502, net_duration_ms: 620, trace_id: 'trace_abc123', error_message: 'POST /pay 502' },
        ],
      }),
    });

    // 2. Upload 3 replay chunks (chunk 0 = keyframe @ t0, chunk 1 = incremental @ t0+5s, chunk 2 = keyframe @ t0+12s)
    const chunks = [
      { idx: 0, start: t0, end: t0 + 4000, full: '1', evs: [{ type: 4, timestamp: t0 }, { type: 2, timestamp: t0 + 100 }] },
      { idx: 1, start: t0 + 5000, end: t0 + 9000, full: '0', evs: [{ type: 3, timestamp: t0 + 6000 }] },
      { idx: 2, start: t0 + 12_000, end: t0 + 16_000, full: '1', evs: [{ type: 4, timestamp: t0 + 12_000 }, { type: 2, timestamp: t0 + 12_100 }, { type: 3, timestamp: t0 + 14_000 }] },
    ];
    for (const ch of chunks) {
      const res = await app.request('/v1/r', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/gzip',
          'X-Api-Key': DEFAULT_DEMO_API_KEY,
          'X-Session-Id': 'sess_e2e_1',
          'X-Tab-Id': 'tab_main',
          'X-Chunk-Index': String(ch.idx),
          'X-Start-Client-Ts': String(ch.start),
          'X-End-Client-Ts': String(ch.end),
          'X-Has-Full-Snapshot': ch.full,
          'X-Events-Count': String(ch.evs.length),
        },
        body: gzipSync(strToU8(JSON.stringify(ch.evs))),
      });
      expect(res.status).toBe(202);
    }

    // 3. User signs in -> $identify
    await app.request('/v1/e', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: t0 + 18_000,
        context: { anonymous_id: 'anon_e2e_1', user_id: 'user_bob_42', session_id: 'sess_e2e_1', tab_id: 'tab_main' },
        events: [
          { event_id: '0193ce92-0100-7000-b001-000000000004', seq_id: 4, event_type: '$identify', event_name: '$identify', client_ts: t0 + 17_000, url: 'https://shop.test/profile' },
        ],
      }),
    });

    // 4. Filter sessions by custom event + errors + replay
    const sessRes = await app.request('/api/sessions?projectId=proj_demo&eventName=select_plan&hasErrors=1&hasReplay=1');
    const sessJson = (await sessRes.json()) as { sessions: Array<{ session_id: string; resolved_actor_id: string; replay_chunk_count: number }> };
    expect(sessJson.sessions.length).toBe(1);
    expect(sessJson.sessions[0].resolved_actor_id).toBe('user_bob_42');
    expect(sessJson.sessions[0].replay_chunk_count).toBe(3);

    // 5. HLS-like keyframe seek stream from t0+14_000 -> starts cleanly at keyframe chunk #2 (skipping chunks 0 & 1!)
    const streamRes = await app.request(`/api/replays/sess_e2e_1/stream?projectId=proj_demo&fromTs=${t0 + 14_000}`);
    const streamJson = (await streamRes.json()) as { keyframe_chunk_index: number; loaded_chunks: number; total_chunks: number; events: unknown[] };
    expect(streamJson.total_chunks).toBe(3);
    expect(streamJson.keyframe_chunk_index).toBe(2);
    expect(streamJson.loaded_chunks).toBe(1);
    expect(streamJson.events.length).toBe(3);

    // 6. User stitched timeline returns all 4 events (3 anonymous + 1 logged-in)
    const userRes = await app.request('/api/users/user_bob_42/timeline?projectId=proj_demo');
    const userJson = (await userRes.json()) as { events: unknown[]; linked_anonymous_ids: string[] };
    expect(userJson.events.length).toBe(4);
    expect(userJson.linked_anonymous_ids).toEqual(['anon_e2e_1']);

    // 7. GDPR Delete purges events & all 3 replay blobs
    const delRes = await app.request('/api/privacy/actor/user_bob_42?projectId=proj_demo', {
      method: 'DELETE',
    });
    const delJson = (await delRes.json()) as { deleted: boolean; purged_replay_chunks: number };
    expect(delJson.deleted).toBe(true);
    expect(delJson.purged_replay_chunks).toBe(3);

    const afterDelStream = await app.request('/api/replays/sess_e2e_1/stream?projectId=proj_demo');
    expect(afterDelStream.status).toBe(404);
  });
});
