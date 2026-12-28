import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { createEdgeIngestHandler, type ExecutionContextLike, type R2BucketLike } from '../src/index.js';

function createMemoryCache(): Cache {
  const store = new Map<string, Response>();
  return {
    async match(req: RequestInfo | URL) {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
      const hit = store.get(key);
      return hit ? hit.clone() : undefined;
    },
    async put(req: RequestInfo | URL, res: Response) {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
      store.set(key, res.clone());
    },
    async delete(req: RequestInfo | URL) {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
      return store.delete(key);
    },
  } as unknown as Cache;
}

function createWaitUntilCollector() {
  const promises: Promise<unknown>[] = [];
  const ctx: ExecutionContextLike = {
    waitUntil(p) {
      promises.push(p);
    },
  };
  return {
    ctx,
    flush: async () => {
      await Promise.all(promises.splice(0, promises.length));
    },
  };
}

describe('prooftrace-edge-ingest Cloudflare Worker', () => {
  it('answers OPTIONS /v1/* preflight at edge with 0 origin requests', async () => {
    const fetcher = vi.fn();
    const handler = createEdgeIngestHandler({ fetcher, cache: createMemoryCache() });
    const { ctx } = createWaitUntilCollector();

    const res = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/v1/r', {
        method: 'OPTIONS',
        headers: { Origin: 'https://app.example.com' },
      }),
      {},
      ctx
    );

    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(res.headers.get('access-control-expose-headers')).toBe('Retry-After, X-Request-Id');
    expect(res.headers.get('x-prooftrace-edge')).toBe('preflight');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('caches GET /v1/config per (api_key, origin) and enables fast-ack with retry on subsequent /v1/e and /v1/r', async () => {
    const cache = createMemoryCache();
    let originCalls = 0;
    let replayOriginAttempts = 0;

    const fetcher = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      originCalls++;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/v1/config')) {
        return new Response(
          JSON.stringify({
            project_id: 'proj_1',
            config: { replay_mode: 'sample', replay_sample_rate: 0.25 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/v1/r')) {
        replayOriginAttempts++;
        if (replayOriginAttempts === 1) {
          return new Response('Temporary origin error', { status: 502 });
        }
        return new Response(
          JSON.stringify({
            accepted: true,
            config: { replay_mode: 'sample', replay_sample_rate: 0.25 },
          }),
          { status: 202, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          accepted: 1,
          config: { replay_mode: 'sample', replay_sample_rate: 0.25 },
        }),
        { status: 202, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const handler = createEdgeIngestHandler({ fetcher, cache });
    const { ctx, flush } = createWaitUntilCollector();
    const env = { ENABLE_EDGE_FAST_ACK: '1', CONFIG_CACHE_TTL_SEC: '30', AUTH_CACHE_TTL_SEC: '60' };

    // 1. First GET /v1/config misses cache, hits origin, and warms both config & auth caches
    const cfg1 = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/v1/config?api_key=pk_live_abc', {
        method: 'GET',
        headers: { Origin: 'https://shop.cn' },
      }),
      env,
      ctx
    );
    await flush();
    expect(cfg1.status).toBe(200);
    expect(cfg1.headers.get('x-prooftrace-edge')).toBe('config-miss');
    expect(originCalls).toBe(1);

    // 2. Second GET /v1/config is served entirely from Edge Cache (0 origin calls!)
    const cfg2 = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/v1/config?api_key=pk_live_abc', {
        method: 'GET',
        headers: { Origin: 'https://shop.cn' },
      }),
      env,
      ctx
    );
    expect(cfg2.status).toBe(200);
    expect(cfg2.headers.get('x-prooftrace-edge')).toBe('config-hit');
    expect(originCalls).toBe(1);

    // 3. Subsequent POST /v1/r from verified (api_key, origin) gets immediate edge fast-ack
    //    while waitUntil forwards and automatically retries the first 502 error!
    const gz = gzipSync(Buffer.from(JSON.stringify([{ type: 4, timestamp: 1 }, { type: 2, timestamp: 2 }])));
    const rRes = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/v1/r', {
        method: 'POST',
        headers: {
          Origin: 'https://shop.cn',
          'Content-Type': 'application/gzip',
          'X-Api-Key': 'pk_live_abc',
          'X-Session-Id': 'sess_1',
          'X-Tab-Id': 'tab_1',
          'X-Chunk-Index': '0',
          'X-Start-Client-Ts': '1000',
          'X-End-Client-Ts': '2000',
          'X-Has-Full-Snapshot': '1',
          'X-Events-Count': '2',
        },
        body: gz as unknown as BodyInit,
      }),
      env,
      ctx
    );
    expect(rRes.status).toBe(202);
    expect(rRes.headers.get('x-prooftrace-edge')).toBe('fast-ack');
    const rBody = (await rRes.json()) as { accepted: boolean; edge_buffered: boolean; config: { replay_mode: string } };
    expect(rBody.edge_buffered).toBe(true);
    expect(rBody.config.replay_mode).toBe('sample');

    await flush();
    expect(replayOriginAttempts).toBe(2); // Attempt 1 (502) + retry Attempt 2 (202)
  });

  it('rejects oversized payloads and invalid gzip replay bodies at edge without touching origin', async () => {
    const fetcher = vi.fn();
    const handler = createEdgeIngestHandler({ fetcher, cache: createMemoryCache() });
    const { ctx } = createWaitUntilCollector();

    const badGzip = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/v1/r', {
        method: 'POST',
        headers: {
          'X-Api-Key': 'pk_live_abc',
          'X-Session-Id': 's1',
          'X-Chunk-Index': '0',
          'X-Start-Client-Ts': '1',
          'X-End-Client-Ts': '2',
          'X-Events-Count': '1',
        },
        body: 'plain-text-not-gzip',
      }),
      {},
      ctx
    );
    expect(badGzip.status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();

    const tooLarge = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/v1/e', {
        method: 'POST',
        headers: { 'Content-Length': String(600 * 1024) },
        body: 'x',
      }),
      {},
      ctx
    );
    expect(tooLarge.status).toBe(413);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('serves self-hosted SDK ESM bundles from R2 with immutable caching and edge cache hits', async () => {
    const cache = createMemoryCache();
    let r2Reads = 0;
    const mockBucket: R2BucketLike = {
      async get(key: string) {
        r2Reads++;
        if (key !== 'sdk/v0.4.2/prooftrace-sdk.mjs') return null;
        const payload = new TextEncoder().encode('export function createTracker() {}');
        return {
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(payload);
              controller.close();
            },
          }),
          httpEtag: '"etag-v042"',
        };
      },
    };

    const handler = createEdgeIngestHandler({ fetcher: vi.fn(), cache });
    const { ctx, flush } = createWaitUntilCollector();

    const r1 = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/sdk/v0.4.2/prooftrace-sdk.js'),
      { SDK_CDN_BUCKET: mockBucket },
      ctx
    );
    await flush();
    expect(r1.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(r1.headers.get('access-control-allow-origin')).toBe('*');
    expect(r1.headers.get('x-prooftrace-edge')).toBe('sdk-cdn-r2');
    expect(await r1.text()).toContain('createTracker');
    expect(r2Reads).toBe(1);

    const r2 = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/sdk/v0.4.2/prooftrace-sdk.js'),
      { SDK_CDN_BUCKET: mockBucket },
      ctx
    );
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-prooftrace-edge')).toBe('sdk-cdn-hit');
    expect(r2Reads).toBe(1); // Served from edge cache without hitting R2 again
  });

  it('self-seeds R2 from ingest-gateway origin on R2 miss', async () => {
    const cache = createMemoryCache();
    const stored = new Map<string, Uint8Array>();
    const mockBucket: R2BucketLike = {
      async get(key: string) {
        const hit = stored.get(key);
        if (!hit) return null;
        return {
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(hit);
              controller.close();
            },
          }),
        };
      },
      async put(key: string, value: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | string) {
        if (value instanceof ArrayBuffer) stored.set(key, new Uint8Array(value));
      },
    };
    const fetcher = vi.fn(async () => new Response('export const seeded = 1;', { status: 200 })) as unknown as typeof fetch;
    const handler = createEdgeIngestHandler({ fetcher, cache });
    const { ctx, flush } = createWaitUntilCollector();

    const res = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/sdk/latest/prooftrace-sdk.js'),
      { SDK_CDN_BUCKET: mockBucket },
      ctx
    );
    await flush();
    expect(res.status).toBe(200);
    expect(res.headers.get('x-prooftrace-edge')).toBe('sdk-cdn-origin-seed');
    expect(await res.text()).toContain('seeded');
    expect(stored.has('sdk/latest/prooftrace-sdk.mjs')).toBe(true);
  });

  it('fast-acks /v1/e via X-Api-Key header without body gunzip and preserves extended v0.4.2 config fields', async () => {
    const cache = createMemoryCache();
    const fullCfg = {
      replay_mode: 'sample',
      replay_sample_rate: 0.25,
      network_health_sample_rate: 0.1,
      vitals_sample_rate: 0.5,
    };
    const fetcher = vi.fn(async () =>
      new Response(JSON.stringify({ accepted: 1, config: fullCfg }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      })
    ) as unknown as typeof fetch;

    const handler = createEdgeIngestHandler({ fetcher, cache });
    const { ctx, flush } = createWaitUntilCollector();

    // First call warms auth cache using X-Api-Key header directly (opaque gzip body)
    const opaqueGzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]);
    const r1 = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/v1/e', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          'X-Api-Key': 'pk_fast_header_key',
          Origin: 'https://demo.prooftrace.dev',
        },
        body: opaqueGzip,
      }),
      { ENABLE_EDGE_FAST_ACK: '1' },
      ctx
    );
    await flush();
    expect(r1.status).toBe(202);
    expect(r1.headers.get('x-prooftrace-edge')).toBe('origin-sync');

    // Second call fast-acks immediately using cached auth + preserves extended config fields
    const r2 = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/v1/e', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          'X-Api-Key': 'pk_fast_header_key',
          Origin: 'https://demo.prooftrace.dev',
        },
        body: opaqueGzip,
      }),
      { ENABLE_EDGE_FAST_ACK: '1' },
      ctx
    );
    expect(r2.status).toBe(202);
    expect(r2.headers.get('x-prooftrace-edge')).toBe('fast-ack');
    const json = (await r2.json()) as { config?: typeof fullCfg };
    expect(json.config).toEqual(fullCfg);
    await flush();
  });

  it('rejects /v1/r at edge with 403 without forwarding to origin when cached project config has replay_mode off', async () => {
    const cache = createMemoryCache();
    const offCfg = { replay_mode: 'off', replay_sample_rate: 0 };
    const fetcher = vi.fn(async () =>
      new Response(JSON.stringify({ project_id: 'proj_off', config: offCfg }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    ) as unknown as typeof fetch;

    const handler = createEdgeIngestHandler({ fetcher, cache });
    const { ctx, flush } = createWaitUntilCollector();

    // Warm edge auth+config cache via GET /v1/config
    const cfgRes = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/v1/config?api_key=pk_replay_off', {
        method: 'GET',
        headers: { Origin: 'https://app.example.com' },
      }),
      { ENABLE_EDGE_FAST_ACK: '1' },
      ctx
    );
    await flush();
    expect(cfgRes.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Subsequent POST /v1/r is rejected directly at edge with 403 and zero origin traffic
    const validGzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]);
    const replayRes = await handler.fetch(
      new Request('https://ingest.prooftrace.dev/v1/r', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.com',
          'X-Api-Key': 'pk_replay_off',
          'X-Session-Id': 'sess_1',
          'X-Chunk-Index': '0',
          'X-Start-Client-Ts': '1000',
          'X-End-Client-Ts': '2000',
          'X-Events-Count': '5',
        },
        body: validGzip,
      }),
      { ENABLE_EDGE_FAST_ACK: '1' },
      ctx
    );
    await flush();

    expect(replayRes.status).toBe(403);
    expect(replayRes.headers.get('x-prooftrace-edge')).toBe('edge-replay-off');
    expect(fetcher).toHaveBeenCalledTimes(1); // Origin never called for /v1/r!
    const body = (await replayRes.json()) as { config?: typeof offCfg };
    expect(body.config).toEqual(offCfg);
  });

  it('strips spoofed x-pt-edge-* headers and signs authoritative cf security telemetry with HMAC-SHA256', async () => {
    const cache = createMemoryCache();
    let forwardedHeaders: Headers | null = null;
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      forwardedHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({ accepted: 1 }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const handler = createEdgeIngestHandler({ fetcher, cache });
    const { ctx, flush } = createWaitUntilCollector();

    const req = new Request('https://ingest.prooftrace.dev/v1/e', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': 'pk_edge_sig_test',
        'cf-connecting-ip': '203.0.113.50',
        'x-pt-edge-asn': '99999', // Client spoof attempt
        'x-prooftrace-edge-sig': 'deadbeef', // Client spoof attempt
      },
      body: JSON.stringify({ api_key: 'pk_edge_sig_test', sent_at: Date.now(), context: {}, events: [] }),
    }) as Request & { cf?: Record<string, unknown> };
    req.cf = {
      country: 'SG',
      colo: 'SIN',
      asn: 13335,
      asOrganization: 'Cloudflare',
      botManagement: { score: 85, ja4: 't13d1516h2' },
      threatScore: 5,
    };

    const res = await handler.fetch(
      req,
      { ENABLE_EDGE_FAST_ACK: '0', EDGE_SIGNING_SECRET: 'super-secret-edge-key' },
      ctx
    );
    await flush();
    expect(res.status).toBe(202);
    expect(forwardedHeaders?.get('x-pt-edge-asn')).toBe('13335');
    expect(forwardedHeaders?.get('x-pt-edge-as-org')).toBe('Cloudflare');
    expect(forwardedHeaders?.get('x-pt-edge-bot-score')).toBe('85');
    expect(forwardedHeaders?.get('x-pt-edge-ja4')).toBe('t13d1516h2');
    expect(forwardedHeaders?.get('x-prooftrace-edge-sig')).toMatch(/^[0-9a-f]{64}$/);
    expect(forwardedHeaders?.get('x-prooftrace-edge-sig')).not.toBe('deadbeef');
    expect(forwardedHeaders?.get('x-prooftrace-edge-ts')).toMatch(/^\d+$/);
  });
});
