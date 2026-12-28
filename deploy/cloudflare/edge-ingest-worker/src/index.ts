/**
 * ProofTrace Edge Ingest & SDK CDN Worker (Cloudflare Workers)
 *
 * Deployed on `ingest.prooftrace.dev/*` in front of the Railway Singapore origin to accelerate
 * Asia / China / Global telemetry ingestion and eliminate cross-ocean bottlenecks:
 *
 * 1. Zero-origin-RTT CORS preflight (`OPTIONS /v1/*`): answered directly at the nearest Cloudflare PoP.
 * 2. Edge-cached remote SDK config (`GET /v1/config`): cached per `(sha256(api_key), origin)` for 30s.
 * 3. Verified Fast-Ack (`POST /v1/e`, `POST /v1/r`): for `(api_key, origin)` pairs already verified
 *    by the origin within the past 60s, validates size/headers/gzip magic at edge, returns HTTP 202
 *    immediately (~30-150ms vs 500-2000ms), and forwards to origin in `ctx.waitUntil()` with automatic
 *    2x retry on 5xx / timeout — slashing Asia/China HTTP 499 client-abort drop rates.
 *    Unverified keys/origins pass through synchronously so auth rejections (401/403) propagate immediately
 *    and valid responses warm the 60s auth cache.
 * 4. Self-hosted Global Edge SDK CDN (`GET /sdk/*`): serves the standalone browser ESM bundle of
 *    `@prooftrace/sdk-web` from Cloudflare R2 + Edge Cache (replacing `esm.sh`).
 */

export interface R2ObjectBodyLike {
  body: ReadableStream<Uint8Array> | null;
  httpEtag?: string;
  size?: number;
  httpMetadata?: { contentType?: string };
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put?(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | string,
    options?: { httpMetadata?: { contentType?: string; cacheControl?: string } }
  ): Promise<unknown>;
}

export interface WorkerEnv {
  SDK_CDN_BUCKET?: R2BucketLike;
  ENABLE_EDGE_FAST_ACK?: string;
  CONFIG_CACHE_TTL_SEC?: string;
  AUTH_CACHE_TTL_SEC?: string;
  ORIGIN_TIMEOUT_MS?: string;
  /** Optional explicit origin override (leave unset in production to route to same-zone DNS origin). */
  ORIGIN_BASE_URL?: string;
  /** Optional shared HMAC secret used to sign `x-pt-edge-*` security headers forwarded to origin. */
  EDGE_SIGNING_SECRET?: string;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface RequestWithCf extends Request {
  cf?: {
    country?: string;
    region?: string;
    colo?: string;
    asn?: number | string;
    asOrganization?: string;
    botManagement?: {
      score?: number;
      ja4?: string;
    };
    threatScore?: number;
  };
}

interface CacheStorageWithDefault extends CacheStorage {
  default: Cache;
}

interface CachedAuthRecord {
  verified: true;
  config?: {
    replay_mode: string;
    replay_sample_rate: number;
    [key: string]: unknown;
  };
  cachedAt: number;
}

const MAX_EVENT_BATCH_BYTES = 512 * 1024; // 512 KB (matches @prooftrace/protocol)
const MAX_REPLAY_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB (matches @prooftrace/protocol)
const MAX_EVENT_DECOMPRESSED_BYTES = MAX_EVENT_BATCH_BYTES * 8;
const ALLOWED_CORS_METHODS = 'POST, GET, OPTIONS';
const ALLOWED_CORS_HEADERS =
  'Content-Type, Content-Encoding, X-Api-Key, X-Secret-Key, X-Session-Id, X-Tab-Id, X-Chunk-Index, X-Start-Client-Ts, X-End-Client-Ts, X-Has-Full-Snapshot, X-Events-Count, X-Request-Id, traceparent';
const CACHE_HOST = 'https://edge-cache.prooftrace.internal';

function buildCorsHeaders(origin: string | null): Headers {
  const headers = new Headers();
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Vary', 'Origin');
  } else {
    headers.set('Access-Control-Allow-Origin', '*');
  }
  headers.set('Access-Control-Allow-Methods', ALLOWED_CORS_METHODS);
  headers.set('Access-Control-Allow-Headers', ALLOWED_CORS_HEADERS);
  headers.set('Access-Control-Expose-Headers', 'Retry-After, X-Request-Id');
  headers.set('Access-Control-Max-Age', '86400');
  return headers;
}

function jsonResponse(
  payload: unknown,
  status: number,
  origin: string | null,
  extraHeaders?: Record<string, string>
): Response {
  const headers = buildCorsHeaders(origin);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function buildCacheKeyRequest(namespace: string, apiKey: string, origin: string | null): Promise<Request> {
  const keyHash = await sha256Hex(apiKey);
  const originHash = await sha256Hex(origin || '*');
  return new Request(`${CACHE_HOST}/${namespace}/${keyHash}/${originHash}`, { method: 'GET' });
}

function getEdgeCache(overrideCache?: Cache | null): Cache | null {
  if (overrideCache !== undefined) return overrideCache;
  try {
    const cs = caches as unknown as CacheStorageWithDefault | undefined;
    return cs?.default ?? null;
  } catch {
    return null;
  }
}

/**
 * Reads a request body stream up to `maxBytes` without unbounded memory buffering.
 * Returns `{ ok: false, reason: 'too_large' }` as soon as accumulated bytes exceed `maxBytes`.
 */
async function readBoundedBody(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: 'empty' | 'too_large' }> {
  const rawCl = request.headers.get('content-length');
  if (rawCl !== null) {
    const cl = Number(rawCl);
    if (Number.isFinite(cl)) {
      if (cl <= 0) return { ok: false, reason: 'empty' };
      if (cl > maxBytes) return { ok: false, reason: 'too_large' };
    }
  }

  if (!request.body) {
    return { ok: false, reason: 'empty' };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    return { ok: false, reason: 'empty' };
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

function hasGzipMagic(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * Extracts `api_key` from a bounded `/v1/e` payload (plain JSON or gzipped JSON).
 * Only reads up to `MAX_EVENT_DECOMPRESSED_BYTES` to protect Worker memory against zip bombs.
 */
async function extractEventApiKey(bytes: Uint8Array, contentEncoding: string): Promise<string | null> {
  let jsonBytes = bytes;

  if (contentEncoding.toLowerCase().includes('gzip')) {
    if (!hasGzipMagic(bytes) || typeof DecompressionStream === 'undefined') {
      return null;
    }
    try {
      const ds = new DecompressionStream('gzip');
      const writer = ds.writable.getWriter();
      const writePromise = writer.write(bytes as unknown as BufferSource).then(() => writer.close());
      const reader = ds.readable.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      let overflow = false;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > MAX_EVENT_DECOMPRESSED_BYTES) {
            overflow = true;
            await reader.cancel();
            break;
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      await writePromise.catch(() => {});
      if (overflow) return null;

      const out = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
      }
      jsonBytes = out;
    } catch {
      return null;
    }
  }

  try {
    const parsed = JSON.parse(new TextDecoder().decode(jsonBytes)) as { api_key?: unknown };
    return typeof parsed?.api_key === 'string' && parsed.api_key.trim().length > 0
      ? parsed.api_key.trim()
      : null;
  } catch {
    return null;
  }
}

function buildOriginUrl(requestUrl: string, env: WorkerEnv): string {
  const override = env.ORIGIN_BASE_URL?.trim();
  if (!override) return requestUrl;
  const incoming = new URL(requestUrl);
  const base = new URL(override);
  base.pathname = incoming.pathname;
  base.search = incoming.search;
  return base.toString();
}

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function attachSignedEdgeSecurityHeaders(
  headers: Headers,
  request: RequestWithCf,
  env: WorkerEnv
): Promise<Headers> {
  const asn = request.cf?.asn !== undefined ? String(request.cf.asn) : '';
  const asOrg = request.cf?.asOrganization || '';
  const botScore =
    request.cf?.botManagement?.score !== undefined ? String(request.cf.botManagement.score) : '';
  const threatScore =
    request.cf?.threatScore !== undefined ? String(request.cf.threatScore) : '';
  const ja4 = request.cf?.botManagement?.ja4 || '';
  const colo = request.cf?.colo || 'unknown';
  const clientIp = headers.get('x-real-ip') || request.headers.get('cf-connecting-ip') || '';

  // Strip any client-spoofed edge headers before setting authoritative edge values
  headers.delete('x-pt-edge-asn');
  headers.delete('x-pt-edge-as-org');
  headers.delete('x-pt-edge-bot-score');
  headers.delete('x-pt-edge-threat-score');
  headers.delete('x-pt-edge-ja4');
  headers.delete('x-prooftrace-edge-sig');
  headers.delete('x-prooftrace-edge-ts');

  if (asn) headers.set('x-pt-edge-asn', asn);
  if (asOrg) headers.set('x-pt-edge-as-org', asOrg);
  if (botScore) headers.set('x-pt-edge-bot-score', botScore);
  if (threatScore) headers.set('x-pt-edge-threat-score', threatScore);
  if (ja4) headers.set('x-pt-edge-ja4', ja4);
  headers.set('x-prooftrace-edge-colo', colo);

  const signingSecret = env.EDGE_SIGNING_SECRET?.trim();
  if (signingSecret) {
    const tsStr = String(Math.floor(Date.now() / 1000));
    const payload = [tsStr, clientIp, asn, asOrg, botScore, threatScore, ja4, colo].join('|');
    const sig = await hmacSha256Hex(signingSecret, payload);
    headers.set('x-prooftrace-edge-ts', tsStr);
    headers.set('x-prooftrace-edge-sig', sig);
  }
  return headers;
}

function buildOriginHeaders(request: RequestWithCf, extra?: Record<string, string>): Headers {
  const headers = new Headers(request.headers);
  // Preserve accurate client geo & IP for Railway ingest-gateway
  const country = request.cf?.country || request.headers.get('cf-ipcountry') || '';
  const region = request.cf?.region || request.headers.get('cf-region') || '';
  const clientIp = request.headers.get('cf-connecting-ip') || '';
  if (country && !headers.has('x-geo-country')) {
    headers.set('x-geo-country', country);
  }
  if (region && !headers.has('x-geo-region')) {
    headers.set('x-geo-region', region);
  }
  if (clientIp && !headers.has('x-real-ip')) {
    headers.set('x-real-ip', clientIp);
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      headers.set(k, v);
    }
  }
  return headers;
}

async function fetchOriginWithTimeout(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetcher(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readAuthCache(
  cache: Cache | null,
  apiKey: string,
  origin: string | null
): Promise<CachedAuthRecord | null> {
  if (!cache) return null;
  try {
    const keyReq = await buildCacheKeyRequest('auth', apiKey, origin);
    const hit = await cache.match(keyReq);
    if (!hit) return null;
    const data = (await hit.json()) as CachedAuthRecord;
    return data?.verified ? data : null;
  } catch {
    return null;
  }
}

async function writeAuthCache(
  cache: Cache | null,
  apiKey: string,
  origin: string | null,
  config: CachedAuthRecord['config'],
  ttlSec: number
): Promise<void> {
  if (!cache || ttlSec <= 0) return;
  try {
    const keyReq = await buildCacheKeyRequest('auth', apiKey, origin);
    const record: CachedAuthRecord = {
      verified: true,
      config,
      cachedAt: Date.now(),
    };
    const resp = new Response(JSON.stringify(record), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': `public, max-age=${ttlSec}`,
      },
    });
    await cache.put(keyReq, resp);
  } catch {
    // Cache write failures are non-fatal
  }
}

async function evictAuthCache(
  cache: Cache | null,
  apiKey: string,
  origin: string | null
): Promise<void> {
  if (!cache) return;
  try {
    const keyReq = await buildCacheKeyRequest('auth', apiKey, origin);
    await cache.delete(keyReq);
  } catch {
    // Ignore
  }
}

function extractRemoteConfigFromOriginBody(rawJson: unknown): CachedAuthRecord['config'] | undefined {
  if (!rawJson || typeof rawJson !== 'object') return undefined;
  const cfg = (rawJson as { config?: unknown }).config;
  if (!cfg || typeof cfg !== 'object') return undefined;
  const obj = cfg as Record<string, unknown>;
  if (typeof obj.replay_mode !== 'string' || typeof obj.replay_sample_rate !== 'number') {
    return undefined;
  }
  return {
    ...obj,
    replay_mode: obj.replay_mode,
    replay_sample_rate: obj.replay_sample_rate,
  };
}

function resolveSdkObjectKey(pathname: string): { key: string; contentType: string; cacheControl: string } | null {
  if (pathname === '/sdk/manifest.json') {
    return {
      key: 'sdk/manifest.json',
      contentType: 'application/json; charset=utf-8',
      cacheControl: 'public, max-age=60, s-maxage=300, stale-while-revalidate=3600',
    };
  }
  if (
    pathname === '/sdk/latest' ||
    pathname === '/sdk/latest/prooftrace-sdk.js' ||
    pathname === '/sdk/latest/prooftrace-sdk.mjs' ||
    pathname === '/sdk/prooftrace-sdk.js'
  ) {
    return {
      key: 'sdk/latest/prooftrace-sdk.mjs',
      contentType: 'application/javascript; charset=utf-8',
      cacheControl: 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
    };
  }
  const versionMatch = pathname.match(
    /^\/sdk\/v([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)(?:\/(?:prooftrace-sdk\.m?js)?)?$/
  );
  if (versionMatch) {
    return {
      key: `sdk/v${versionMatch[1]}/prooftrace-sdk.mjs`,
      contentType: 'application/javascript; charset=utf-8',
      cacheControl: 'public, max-age=31536000, immutable',
    };
  }
  return null;
}

async function handleSdkCdnRequest(
  request: RequestWithCf,
  env: WorkerEnv,
  ctx: ExecutionContextLike,
  cache: Cache | null,
  fetcher: typeof fetch,
  pathname: string
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Max-Age': '86400',
        'X-ProofTrace-Edge': 'sdk-preflight',
      },
    });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const target = resolveSdkObjectKey(pathname);
  if (!target) {
    return new Response(JSON.stringify({ error: 'Unknown SDK asset path' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
    });
  }

  const cacheKey = new Request(`${CACHE_HOST}/v2/${target.key}`, { method: 'GET' });
  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set('X-ProofTrace-Edge', 'sdk-cdn-hit');
      return new Response(request.method === 'HEAD' ? null : cached.body, {
        status: cached.status,
        headers,
      });
    }
  }

  if (env.SDK_CDN_BUCKET) {
    const obj = await env.SDK_CDN_BUCKET.get(target.key);
    if (obj && obj.body) {
      const headers = new Headers({
        'Content-Type': obj.httpMetadata?.contentType || target.contentType,
        'Cache-Control': target.cacheControl,
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'X-ProofTrace-Edge': 'sdk-cdn-r2',
      });
      if (obj.httpEtag) {
        headers.set('ETag', obj.httpEtag);
      }

      const response = new Response(obj.body, { status: 200, headers });
      if (cache) {
        const toCache = response.clone();
        ctx.waitUntil(cache.put(cacheKey, toCache).catch(() => {}));
      }
      return request.method === 'HEAD' ? new Response(null, { status: 200, headers }) : response;
    }
  }

  // R2 miss fallback: fetch once from ingest-gateway origin (/sdk/*) and self-seed R2 + Edge Cache
  const originUrl = buildOriginUrl(request.url, env);
  const upstream = await fetchOriginWithTimeout(
    fetcher,
    originUrl,
    { method: 'GET', headers: buildOriginHeaders(request) },
    10_000
  );
  if (!upstream.ok || !upstream.body) {
    return new Response(
      JSON.stringify({ error: 'SDK bundle not yet published to R2 or origin', key: target.key }),
      {
        status: 404,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'X-ProofTrace-Edge': 'sdk-cdn-miss',
        },
      }
    );
  }

  const bodyBytes = await upstream.arrayBuffer();
  const headers = new Headers({
    'Content-Type': target.contentType,
    'Cache-Control': target.cacheControl,
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'X-ProofTrace-Edge': 'sdk-cdn-origin-seed',
  });
  const response = new Response(bodyBytes, { status: 200, headers });

  const bgTasks: Promise<unknown>[] = [];
  if (env.SDK_CDN_BUCKET?.put) {
    bgTasks.push(
      env.SDK_CDN_BUCKET.put(target.key, bodyBytes.slice(0), {
        httpMetadata: { contentType: target.contentType, cacheControl: target.cacheControl },
      }).catch(() => {})
    );
  }
  if (cache) {
    bgTasks.push(cache.put(cacheKey, response.clone()).catch(() => {}));
  }
  if (bgTasks.length > 0) {
    ctx.waitUntil(Promise.all(bgTasks));
  }

  return request.method === 'HEAD' ? new Response(null, { status: 200, headers }) : response;
}

export interface EdgeHandlerDeps {
  fetcher?: typeof fetch;
  cache?: Cache | null;
}

export function createEdgeIngestHandler(deps: EdgeHandlerDeps = {}) {
  const fetcher = deps.fetcher ?? fetch;

  return {
    async fetch(request: RequestWithCf, env: WorkerEnv, ctx: ExecutionContextLike): Promise<Response> {
      const url = new URL(request.url);
      const pathname = url.pathname;
      const origin = request.headers.get('origin');
      const cache = getEdgeCache(deps.cache);
      const enableFastAck = env.ENABLE_EDGE_FAST_ACK !== '0';
      const configTtlSec = Math.max(5, Math.min(300, Number(env.CONFIG_CACHE_TTL_SEC ?? 30)));
      const authTtlSec = Math.max(10, Math.min(300, Number(env.AUTH_CACHE_TTL_SEC ?? 60)));
      const originTimeoutMs = Math.max(2_000, Math.min(28_000, Number(env.ORIGIN_TIMEOUT_MS ?? 15_000)));

      try {
        // 1. Self-hosted Edge SDK CDN (`/sdk/*`)
        if (pathname === '/sdk' || pathname.startsWith('/sdk/')) {
          return await handleSdkCdnRequest(request, env, ctx, cache, fetcher, pathname);
        }

        // 2. Zero-origin-RTT CORS preflight for all `/v1/*` routes
        if (pathname.startsWith('/v1/') && request.method === 'OPTIONS') {
          const headers = buildCorsHeaders(origin);
          headers.set('X-ProofTrace-Edge', 'preflight');
          return new Response(null, { status: 204, headers });
        }

        // 3. Edge-cached Remote SDK Config (`GET /v1/config`)
        if (pathname === '/v1/config' && request.method === 'GET') {
          const apiKey = (request.headers.get('x-api-key') || url.searchParams.get('api_key') || '').trim();
          if (!apiKey) {
            return jsonResponse({ error: 'Missing api_key' }, 401, origin, {
              'X-ProofTrace-Edge': 'edge-reject',
            });
          }

          const configCacheKey = await buildCacheKeyRequest('config', apiKey, origin);
          if (cache) {
            const cached = await cache.match(configCacheKey);
            if (cached) {
              const outHeaders = buildCorsHeaders(origin);
              outHeaders.set('Content-Type', 'application/json; charset=utf-8');
              outHeaders.set('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=60');
              outHeaders.set('X-ProofTrace-Edge', 'config-hit');
              return new Response(cached.body, { status: 200, headers: outHeaders });
            }
          }

          const originUrl = buildOriginUrl(request.url, env);
          const upstream = await fetchOriginWithTimeout(
            fetcher,
            originUrl,
            {
              method: 'GET',
              headers: buildOriginHeaders(request),
            },
            originTimeoutMs
          );

          const bodyText = await upstream.text();
          const outHeaders = buildCorsHeaders(origin);
          outHeaders.set('Content-Type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
          outHeaders.set('X-ProofTrace-Edge', 'config-miss');

          if (upstream.status === 200) {
            outHeaders.set('Cache-Control', `public, max-age=0, s-maxage=${configTtlSec}, stale-while-revalidate=60`);
            let parsedConfig: CachedAuthRecord['config'] | undefined;
            try {
              parsedConfig = extractRemoteConfigFromOriginBody(JSON.parse(bodyText));
            } catch {
              // Ignore non-JSON
            }
            if (cache) {
              const cacheResp = new Response(bodyText, {
                status: 200,
                headers: {
                  'Content-Type': 'application/json; charset=utf-8',
                  'Cache-Control': `public, max-age=${configTtlSec}`,
                },
              });
              ctx.waitUntil(
                Promise.all([
                  cache.put(configCacheKey, cacheResp),
                  writeAuthCache(cache, apiKey, origin, parsedConfig, authTtlSec),
                ]).catch(() => {})
              );
            }
          } else {
            outHeaders.set('Cache-Control', 'no-store');
          }

          return new Response(bodyText, { status: upstream.status, headers: outHeaders });
        }

        // 4. Ingest Event Batch (`POST /v1/e`) & Replay Chunk (`POST /v1/r`)
        if ((pathname === '/v1/e' || pathname === '/v1/r') && request.method === 'POST') {
          const isReplay = pathname === '/v1/r';
          const maxBytes = isReplay ? MAX_REPLAY_CHUNK_BYTES : MAX_EVENT_BATCH_BYTES;

          const bodyRead = await readBoundedBody(request, maxBytes);
          if (!bodyRead.ok) {
            return jsonResponse(
              {
                error: isReplay
                  ? 'Replay chunk empty or exceeds 2MB limit'
                  : 'Payload empty or exceeds 512KB limit',
              },
              413,
              origin,
              { 'X-ProofTrace-Edge': 'edge-reject' }
            );
          }

          if (isReplay) {
            const hasRequiredHeaders = Boolean(
              (request.headers.get('x-api-key') || url.searchParams.get('api_key')) &&
                (request.headers.get('x-session-id') || url.searchParams.get('session_id')) &&
                (request.headers.get('x-chunk-index') || url.searchParams.get('chunk_index')) &&
                (request.headers.get('x-start-client-ts') || url.searchParams.get('start_client_ts')) &&
                (request.headers.get('x-end-client-ts') || url.searchParams.get('end_client_ts')) &&
                (request.headers.get('x-events-count') || url.searchParams.get('events_count'))
            );
            if (!hasRequiredHeaders) {
              return jsonResponse({ error: 'Invalid replay headers' }, 400, origin, {
                'X-ProofTrace-Edge': 'edge-reject',
              });
            }
            if (!hasGzipMagic(bodyRead.bytes)) {
              return jsonResponse({ error: 'Invalid gzip replay payload' }, 400, origin, {
                'X-ProofTrace-Edge': 'edge-reject',
              });
            }
          }

          const headerApiKey = (request.headers.get('x-api-key') || '').trim();
          const apiKey = isReplay
            ? headerApiKey || (url.searchParams.get('api_key') || '').trim()
            : headerApiKey ||
              (await extractEventApiKey(bodyRead.bytes, request.headers.get('content-encoding') || ''));

          const originUrl = buildOriginUrl(request.url, env);
          const forwardHeaders = await attachSignedEdgeSecurityHeaders(
            buildOriginHeaders(request, {
              'x-prooftrace-edge-colo': request.cf?.colo || 'unknown',
            }),
            request,
            env
          );

          // Check cached origin auth + remote config before forwarding
          // Requests authenticated with X-Secret-Key (server_verified) always bypass fast-ack
          // so real-time directives & auth rejections propagate synchronously.
          const hasSecretKey = Boolean((request.headers.get('x-secret-key') || '').trim());
          const cachedAuth =
            !hasSecretKey && (enableFastAck || isReplay) && apiKey
              ? await readAuthCache(cache, apiKey, origin)
              : null;

          // Zero-origin-bandwidth rejection when cached project config already disables replay
          if (isReplay && cachedAuth?.config?.replay_mode === 'off') {
            return jsonResponse(
              {
                error: 'Session replay is disabled for this project',
                config: cachedAuth.config,
              },
              403,
              origin,
              { 'X-ProofTrace-Edge': 'edge-replay-off' }
            );
          }

          if (enableFastAck && cachedAuth && apiKey) {
            const forwardWithRetry = async () => {
              const maxAttempts = 3;
              for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                try {
                  const res = await fetchOriginWithTimeout(
                    fetcher,
                    originUrl,
                    {
                      method: 'POST',
                      headers: forwardHeaders,
                      body: bodyRead.bytes as unknown as BodyInit,
                    },
                    originTimeoutMs
                  );

                  if (res.status === 202 || res.ok) {
                    const data = await res.json().catch(() => null);
                    const refreshedConfig = extractRemoteConfigFromOriginBody(data);
                    if (refreshedConfig) {
                      await writeAuthCache(cache, apiKey, origin, refreshedConfig, authTtlSec);
                    }
                    return;
                  }

                  if (res.status === 401 || res.status === 403) {
                    await evictAuthCache(cache, apiKey, origin);
                    console.error(
                      JSON.stringify({
                        message: 'origin rejected fast-acked request; evicted auth cache',
                        path: pathname,
                        status: res.status,
                        colo: request.cf?.colo || 'unknown',
                      })
                    );
                    return;
                  }

                  if (res.status < 500 && res.status !== 408 && res.status !== 429) {
                    console.error(
                      JSON.stringify({
                        message: 'origin returned non-retriable 4xx for fast-acked request',
                        path: pathname,
                        status: res.status,
                        colo: request.cf?.colo || 'unknown',
                      })
                    );
                    return;
                  }

                  if (attempt === maxAttempts) {
                    console.error(
                      JSON.stringify({
                        message: 'origin failed after retries for fast-acked request',
                        path: pathname,
                        status: res.status,
                        attempts: attempt,
                        colo: request.cf?.colo || 'unknown',
                      })
                    );
                    return;
                  }
                } catch (err) {
                  if (attempt === maxAttempts) {
                    console.error(
                      JSON.stringify({
                        message: 'origin network error after retries for fast-acked request',
                        path: pathname,
                        attempts: attempt,
                        colo: request.cf?.colo || 'unknown',
                        error: err instanceof Error ? err.message : String(err),
                      })
                    );
                    return;
                  }
                }
                await new Promise((r) => setTimeout(r, attempt * 350));
              }
            };

            ctx.waitUntil(forwardWithRetry());

            return jsonResponse(
              {
                accepted: true,
                edge_buffered: true,
                ...(cachedAuth.config ? { config: cachedAuth.config } : {}),
              },
              202,
              origin,
              { 'X-ProofTrace-Edge': 'fast-ack' }
            );
          }

          // Synchronous cold-auth pass-through: enforces real origin auth/validation and warms cache
          const upstream = await fetchOriginWithTimeout(
            fetcher,
            originUrl,
            {
              method: 'POST',
              headers: forwardHeaders,
              body: bodyRead.bytes as unknown as BodyInit,
            },
            originTimeoutMs
          );

          const bodyText = await upstream.text();
          if ((upstream.status === 202 || upstream.ok) && apiKey && cache) {
            let parsedConfig: CachedAuthRecord['config'] | undefined;
            try {
              parsedConfig = extractRemoteConfigFromOriginBody(JSON.parse(bodyText));
            } catch {
              // Ignore non-JSON
            }
            ctx.waitUntil(writeAuthCache(cache, apiKey, origin, parsedConfig, authTtlSec));
          }

          const outHeaders = new Headers(upstream.headers);
          outHeaders.set('X-ProofTrace-Edge', 'origin-sync');
          return new Response(bodyText, { status: upstream.status, headers: outHeaders });
        }

        // 5. All other routes (`/v1/risk/evaluate`, `/health`, `/readyz`, `/metrics`, etc.) -> streaming pass-through
        const originUrl = buildOriginUrl(request.url, env);
        const passHeaders = pathname.startsWith('/v1/')
          ? await attachSignedEdgeSecurityHeaders(buildOriginHeaders(request), request, env)
          : buildOriginHeaders(request);
        const upstream = await fetchOriginWithTimeout(
          fetcher,
          originUrl,
          {
            method: request.method,
            headers: passHeaders,
            body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
          },
          originTimeoutMs
        );
        const outHeaders = new Headers(upstream.headers);
        outHeaders.set('X-ProofTrace-Edge', 'passthrough');
        return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown edge error';
        console.error(
          JSON.stringify({
            message: 'edge ingest worker error',
            path: pathname,
            method: request.method,
            colo: request.cf?.colo || 'unknown',
            error: message,
          })
        );
        return jsonResponse({ error: 'Edge gateway upstream error' }, 502, origin, {
          'X-ProofTrace-Edge': 'error',
        });
      }
    },
  };
}

export default createEdgeIngestHandler();
