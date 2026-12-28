import fs from 'node:fs/promises';
import path from 'node:path';
import { Hono } from 'hono';
import {
  BatchEnvelopeSchema,
  calibrateEventTimestamp,
  classifySecurityCategory,
  computeSecurityFingerprint,
  defaultSecuritySeverity,
  extractDomain,
  isSecuritySeverity,
  maskIpAddress,
  normalizeApiRoute,
  normalizeSecurityHost,
  MAX_EVENT_BATCH_BYTES,
  MAX_REPLAY_CHUNK_BYTES,
  MAX_REPLAY_DECOMPRESSED_BYTES,
  ReplayChunkHeadersSchema,
  sanitizeProperties,
  sanitizeUrl,
  SecurityRiskEvaluateRequestSchema,
  truncateString,
  type EventSchemaEntry,
  type IdentityMapping,
  type NormalizedEvent,
  type ProjectConfig,
  type ProjectSecurityConfig,
  type RemoteSdkConfig,
  type SecurityTrustTier,
} from '@prooftrace/protocol';
import {
  extractOrCreateRequestIds,
  isMetricsAuthorized,
  runWithRequestContext,
  safeGunzipStreamWithLimit,
  sanitizeDependenciesForProbe,
  SecurityRiskEngine,
  updateRequestContext,
  validateGzipStreamWithLimit,
  verifyEdgeSecuritySignature,
  type ProjectMetricsSignal,
  type StorageRuntime,
} from '@prooftrace/storage';
import { IngestMetrics } from './metrics.js';
import { HybridRateLimiter } from './rate-limit.js';
import { extractGeoFromHeaders, parseUserAgent } from './ua.js';

export interface IngestGatewayOptions {
  storage: StorageRuntime;
  maxDistinctEventNamesPerProject?: number; // High-cardinality explosion guardrail
  disableRateLimit?: boolean;
  /** Suppresses registering /health and /healthz when mounted alongside console-api in unified mode */
  disableHealthRoutes?: boolean;
  /** TTL for skipping duplicate PostgreSQL event_schema_registry upserts (default 10 min) */
  schemaDedupeTtlMs?: number;
  /** TTL for skipping duplicate identity_mappings upserts for unchanged (project, anon -> user) pairs (default 30 min) */
  identityDedupeTtlMs?: number;
  /** Positive project API key lookup cache TTL in ms (default 5 min) */
  projectCacheTtlMs?: number;
  /** Slow ingest log threshold in ms (default 300ms) */
  slowIngestMs?: number;
  /**
   * When true (recommended for long-lived container gateways), `/v1/r` returns HTTP 202
   * immediately after validation & gzip-integrity checks while persisting S3 blob + metadata
   * in the background with bounded concurrency, retries, and graceful shutdown draining.
   */
  asyncReplayPersist?: boolean;
  /** Backpressure ceiling for in-flight async `/v1/r` persistence tasks (default 64) */
  maxAsyncReplayInFlight?: number;
  /** Optional directory containing self-hosted browser SDK CDN assets (`v<ver>/prooftrace-sdk.mjs`, `latest/prooftrace-sdk.mjs`, `manifest.json`) */
  sdkCdnDir?: string;
  /** Ignore /v1/r replay uploads from bot/crawler/headless User-Agents (default true) */
  ignoreBotReplay?: boolean;
  /** Max consecutive idle snapshot-only chunks (has_full_snapshot=1, events_count<=3) accepted per session+tab after initial snapshot (default 2; 0 disables) */
  maxConsecutiveIdleSnapshots?: number;
  /** Max replay chunks accepted per session+tab on this gateway instance (default 400; 0 disables) */
  maxReplayChunksPerSession?: number;
  /** Max compressed replay bytes accepted per session+tab (default 50MB; 0 disables) */
  maxReplayBytesPerSession?: number;
  /** Max wall-clock span in ms for replay uploads per session+tab (default 4h; 0 disables) */
  maxReplaySessionSpanMs?: number;
  /** Shared HMAC secret verifying Cloudflare Edge Worker `x-pt-edge-*` security headers */
  edgeSigningSecret?: string;
}

const DEFAULT_PROJECT_CACHE_TTL_MS = 300_000;
const NEGATIVE_KEY_CACHE_TTL_MS = 10_000;
const MAX_NEGATIVE_CACHE_ENTRIES = 5_000;
const MAX_SCHEMA_DEDUPE_ENTRIES = 50_000;
const MAX_IDENTITY_DEDUPE_ENTRIES = 50_000;
const MAX_REPLAY_GUARD_ENTRIES = 50_000;
const REPLAY_GUARD_TTL_MS = 4 * 3_600_000;

interface ReplaySessionGuardState {
  firstSeenMs: number;
  lastSeenMs: number;
  firstClientTs: number;
  acceptedChunks: number;
  acceptedBytes: number;
  hasSeenFullSnapshot: boolean;
  consecutiveIdleSnapshots: number;
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function isClientDisconnectError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof anyErr.code === 'string' ? anyErr.code : '';
  const name = typeof anyErr.name === 'string' ? anyErr.name : '';
  const msg = typeof anyErr.message === 'string' ? anyErr.message.toLowerCase() : '';
  return (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    name === 'AbortError' ||
    msg === 'aborted' ||
    msg.includes('client disconnected')
  );
}

function isOriginAllowed(origin: string | undefined, allowedOrigins: string[]): boolean {
  if (!origin) return true; // Non-browser / server-side / same-origin no-Origin calls
  if (allowedOrigins.includes('*')) return true;
  return allowedOrigins.some((allowed) => {
    if (allowed === origin) return true;
    if (allowed.startsWith('*.')) {
      try {
        const host = new URL(origin).hostname;
        const suffix = allowed.slice(1); // '.example.com'
        return host.endsWith(suffix);
      } catch {
        return false;
      }
    }
    return false;
  });
}

async function readRequestBodyWithLimit(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  const contentLen = Number(req.headers.get('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    return null;
  }
  if (!req.body) {
    const buf = new Uint8Array(await req.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    merged.set(ch, offset);
    offset += ch.byteLength;
  }
  return merged;
}

function extractRequestClientIp(
  getHeader: (name: string) => string | undefined,
  verifiedEdgeIp?: string
): string {
  if (verifiedEdgeIp) return verifiedEdgeIp;
  const raw =
    getHeader('cf-connecting-ip') ||
    getHeader('eo-connecting-ip') ||
    getHeader('x-forwarded-for') ||
    getHeader('x-real-ip') ||
    '127.0.0.1';
  return raw.split(',')[0].trim() || '127.0.0.1';
}

function buildRemoteSdkConfig(
  project: ProjectConfig,
  secConfig?: ProjectSecurityConfig | null
): RemoteSdkConfig {
  const rate =
    project.replay_mode === 'always'
      ? 1
      : project.replay_mode === 'off'
        ? 0
        : Math.max(0, Math.min(1, Number(project.replay_sample_rate) || 0));
  return {
    replay_mode: project.replay_mode,
    replay_sample_rate: rate,
    ...(secConfig
      ? {
          replay_trigger_on_security: secConfig.replay_on_security,
          security: {
            enabled: secConfig.enabled,
            collect_csp: secConfig.collect_csp,
            collect_dom_tamper: secConfig.collect_dom_tamper,
            collect_sri: secConfig.collect_sri,
            collect_phishing: secConfig.collect_phishing,
            collect_exfil: secConfig.collect_exfil,
            collect_bot_signals: secConfig.collect_bot_signals,
            replay_on_security: secConfig.replay_on_security,
            replay_min_severity: secConfig.replay_min_severity,
            allowed_hosts: secConfig.allowed_hosts,
            allowed_script_domains: secConfig.allowed_script_domains,
            allowed_connect_domains: secConfig.allowed_connect_domains,
            allowed_frame_ancestors: secConfig.allowed_frame_ancestors,
            sensitive_routes: secConfig.sensitive_routes,
          },
        }
      : {}),
  };
}

export function createIngestGatewayApp(options: IngestGatewayOptions) {
  const { storage } = options;
  const maxDistinctNames = options.maxDistinctEventNamesPerProject ?? 2000;
  const schemaDedupeTtlMs = options.schemaDedupeTtlMs ?? 10 * 60_000;
  const identityDedupeTtlMs = options.identityDedupeTtlMs ?? 30 * 60_000;
  const rawProjectCacheTtl =
    options.projectCacheTtlMs ??
    parsePositiveIntEnv(process.env.PROJECT_CACHE_TTL_MS, DEFAULT_PROJECT_CACHE_TTL_MS);
  const projectCacheTtlMs = Math.max(
    1_000,
    Number.isFinite(rawProjectCacheTtl) ? rawProjectCacheTtl : DEFAULT_PROJECT_CACHE_TTL_MS
  );
  const rawSlowIngestMs =
    options.slowIngestMs ?? parsePositiveIntEnv(process.env.SLOW_INGEST_MS, 300);
  const asyncReplayPersist =
    options.asyncReplayPersist ?? process.env.REPLAY_ASYNC_PERSIST === '1';
  const maxAsyncReplayInFlight = Math.max(
    1,
    options.maxAsyncReplayInFlight ??
      parsePositiveIntEnv(process.env.REPLAY_ASYNC_MAX_INFLIGHT, 64)
  );
  const sdkCdnDir = options.sdkCdnDir ?? process.env.SDK_CDN_DIR?.trim() ?? '';
  const pendingAsyncPersists = new Set<Promise<void>>();
  const slowIngestMs = Number.isFinite(rawSlowIngestMs) ? rawSlowIngestMs : 300;
  const ignoreBotReplay =
    options.ignoreBotReplay ?? process.env.REPLAY_IGNORE_BOTS !== '0';
  const maxConsecutiveIdleSnapshots = Math.max(
    0,
    options.maxConsecutiveIdleSnapshots ??
      parsePositiveIntEnv(process.env.REPLAY_MAX_CONSECUTIVE_IDLE_SNAPSHOTS, 2)
  );
  const maxReplayChunksPerSession = Math.max(
    0,
    options.maxReplayChunksPerSession ??
      parsePositiveIntEnv(process.env.REPLAY_MAX_CHUNKS_PER_SESSION, 400)
  );
  const maxReplayBytesPerSession = Math.max(
    0,
    options.maxReplayBytesPerSession ??
      parsePositiveIntEnv(process.env.REPLAY_MAX_BYTES_PER_SESSION, 50 * 1024 * 1024)
  );
  const maxReplaySessionSpanMs = Math.max(
    0,
    options.maxReplaySessionSpanMs ??
      parsePositiveIntEnv(process.env.REPLAY_MAX_SESSION_SPAN_MS, 4 * 3_600_000)
  );

  const metrics = new IngestMetrics(storage.metrics);
  const logger = storage.logger.child('ingest-gateway');
  const riskEngine = new SecurityRiskEngine({
    controlPlane: storage.controlPlane,
    onError: (err, context) => {
      logger.warn('SecurityRiskEngine control-plane lookup failed (fail-open)', { context, err });
    },
  });
  const edgeSigningSecret =
    options.edgeSigningSecret ?? process.env.PROOFTRACE_EDGE_SIGNING_SECRET?.trim() ?? '';
  const edgeSigWarnAt = new Map<string, number>();

  function maybeLogEdgeSigFailure(
    route: string,
    projectId: string,
    getHeader: (name: string) => string | undefined,
    edgeSig: ReturnType<typeof verifyEdgeSecuritySignature>
  ): void {
    if (edgeSig.verified) return;
    const rawProvider = (getHeader('x-prooftrace-edge-provider') || '').trim();
    const hasSig = Boolean((getHeader('x-prooftrace-edge-sig') || '').trim());
    if (!rawProvider && !hasSig) return;

    const provider = (rawProvider || 'unknown').slice(0, 32);
    const reason = edgeSig.failureReason || 'unknown';
    const warnKey = `${provider}:${reason}`;
    const now = Date.now();
    const lastWarn = edgeSigWarnAt.get(warnKey) ?? 0;
    if (now - lastWarn < 30_000) return;
    if (edgeSigWarnAt.size >= 64) edgeSigWarnAt.clear();
    edgeSigWarnAt.set(warnKey, now);

    const tsStr = (getHeader('x-prooftrace-edge-ts') || '').trim();
    const tsSec = tsStr ? Number(tsStr) : Number.NaN;
    const tsSkewSec = Number.isFinite(tsSec) ? Math.round(now / 1000 - tsSec) : undefined;
    const ptClientIp = (getHeader('x-pt-edge-client-ip') || '').split(',')[0].trim();
    const eoIp = (getHeader('eo-connecting-ip') || '').split(',')[0].trim();
    const cfIp = (getHeader('cf-connecting-ip') || '').split(',')[0].trim();
    const realIp = (getHeader('x-real-ip') || '').split(',')[0].trim();

    logger.warn('Edge security signature verification failed', {
      route,
      project_id: projectId,
      provider,
      reason,
      has_secret: Boolean(edgeSigningSecret),
      has_sig: hasSig,
      has_ts: Boolean(tsStr),
      ...(tsSkewSec !== undefined ? { ts_skew_sec: tsSkewSec } : {}),
      has_asn: Boolean((getHeader('x-pt-edge-asn') || '').trim()),
      has_as_org: Boolean((getHeader('x-pt-edge-as-org') || '').trim()),
      has_pt_client_ip: Boolean(ptClientIp),
      has_eo_ip: Boolean(eoIp),
      has_cf_ip: Boolean(cfIp),
      has_real_ip: Boolean(realIp),
      ...(eoIp && realIp ? { eo_matches_real_ip: eoIp === realIp } : {}),
      ...(cfIp && realIp ? { cf_matches_real_ip: cfIp === realIp } : {}),
      colo: (getHeader('x-prooftrace-edge-colo') || '').trim().slice(0, 32),
    });
  }
  const limiter = new HybridRateLimiter(storage.redisQueue, (err) => {
    logger.warn('Redis distributed rate limiter failed; falling back to local token bucket', {
      err,
    });
  });

  let draining = false;

  const projectCache = new Map<string, { project: ProjectConfig; expiresAt: number }>();
  // Keep negative caches strictly separate so invalid-key floods can never evict valid projects
  const negativeKeyCache = new Map<string, number>();
  const negativeSecretKeyCache = new Map<string, number>();
  const knownEventNamesByProject = new Map<string, Set<string>>();
  // Deduplicates repetitive (project_id, event_name, prop_key) upserts against PostgreSQL
  const seenSchemaAt = new Map<string, number>();
  // Deduplicates repetitive unchanged (project_id, anonymous_id -> canonical_user_id) upserts against ClickHouse
  const seenIdentityByAnon = new Map<string, { canonicalUserId: string; ts: number }>();
  // Bounded per-(project, session, tab) state guarding against runaway idle snapshot spam & multi-day tabs
  const replaySessionGuard = new Map<string, ReplaySessionGuardState>();

  function getOrCreateReplayGuard(key: string, now: number, startClientTs: number): ReplaySessionGuardState {
    let existing = replaySessionGuard.get(key);
    if (existing && now - existing.lastSeenMs <= REPLAY_GUARD_TTL_MS) {
      existing.lastSeenMs = now;
      return existing;
    }
    if (replaySessionGuard.size >= MAX_REPLAY_GUARD_ENTRIES) {
      for (const [k, entry] of replaySessionGuard.entries()) {
        if (
          now - entry.lastSeenMs > REPLAY_GUARD_TTL_MS ||
          replaySessionGuard.size > MAX_REPLAY_GUARD_ENTRIES * 0.8
        ) {
          replaySessionGuard.delete(k);
        }
        if (replaySessionGuard.size < MAX_REPLAY_GUARD_ENTRIES * 0.7) break;
      }
    }
    existing = {
      firstSeenMs: now,
      lastSeenMs: now,
      firstClientTs: startClientTs,
      acceptedChunks: 0,
      acceptedBytes: 0,
      hasSeenFullSnapshot: false,
      consecutiveIdleSnapshots: 0,
    };
    replaySessionGuard.set(key, existing);
    return existing;
  }

  function isIdentityFresh(anonKey: string, canonicalUserId: string, now: number): boolean {
    if (identityDedupeTtlMs <= 0) return false;
    const prev = seenIdentityByAnon.get(anonKey);
    return (
      prev !== undefined &&
      prev.canonicalUserId === canonicalUserId &&
      now - prev.ts < identityDedupeTtlMs
    );
  }

  function markIdentitiesPersisted(items: IdentityMapping[], now: number): void {
    if (identityDedupeTtlMs <= 0 || items.length === 0) return;
    if (seenIdentityByAnon.size + items.length >= MAX_IDENTITY_DEDUPE_ENTRIES) {
      for (const [k, entry] of seenIdentityByAnon.entries()) {
        if (
          now - entry.ts >= identityDedupeTtlMs ||
          seenIdentityByAnon.size > MAX_IDENTITY_DEDUPE_ENTRIES * 0.8
        ) {
          seenIdentityByAnon.delete(k);
        }
        if (seenIdentityByAnon.size < MAX_IDENTITY_DEDUPE_ENTRIES * 0.7) break;
      }
    }
    for (const item of items) {
      seenIdentityByAnon.set(`${item.project_id}:${item.anonymous_id}`, {
        canonicalUserId: item.canonical_user_id,
        ts: now,
      });
    }
  }

  function isSchemaFresh(key: string, now: number): boolean {
    const prev = seenSchemaAt.get(key);
    return prev !== undefined && now - prev < schemaDedupeTtlMs;
  }

  function markSchemasPersisted(keys: string[], now: number): void {
    if (seenSchemaAt.size + keys.length >= MAX_SCHEMA_DEDUPE_ENTRIES) {
      for (const [k, ts] of seenSchemaAt.entries()) {
        if (now - ts >= schemaDedupeTtlMs || seenSchemaAt.size > MAX_SCHEMA_DEDUPE_ENTRIES * 0.8) {
          seenSchemaAt.delete(k);
        }
        if (seenSchemaAt.size < MAX_SCHEMA_DEDUPE_ENTRIES * 0.7) break;
      }
    }
    for (const k of keys) {
      seenSchemaAt.set(k, now);
    }
  }

  async function resolveProject(apiKey: string): Promise<ProjectConfig | null> {
    const authStart = performance.now();
    const now = Date.now();
    const cached = projectCache.get(apiKey);
    if (cached && cached.expiresAt > now) {
      metrics.observeStage('auth_cache_hit', performance.now() - authStart);
      return cached.project;
    }
    const negUntil = negativeKeyCache.get(apiKey);
    if (negUntil !== undefined && negUntil > now) {
      metrics.observeStage('auth_neg_cache_hit', performance.now() - authStart);
      return null;
    }
    if (negUntil !== undefined) {
      negativeKeyCache.delete(apiKey);
    }

    const project = await storage.controlPlane.getProjectByApiKey(apiKey);
    metrics.observeStage('auth_db_lookup', performance.now() - authStart);
    if (project) {
      projectCache.set(apiKey, { project, expiresAt: now + projectCacheTtlMs });
    } else {
      // Negative cache prevents invalid api_key floods from hammering PostgreSQL
      if (negativeKeyCache.size >= MAX_NEGATIVE_CACHE_ENTRIES) {
        const firstKey = negativeKeyCache.keys().next().value;
        if (firstKey) negativeKeyCache.delete(firstKey);
      }
      negativeKeyCache.set(apiKey, now + NEGATIVE_KEY_CACHE_TTL_MS);
    }
    return project;
  }

  async function resolveProjectBySecretKey(secretKey: string): Promise<ProjectConfig | null> {
    const trimmed = secretKey.trim();
    if (!trimmed) return null;
    const now = Date.now();
    const negUntil = negativeSecretKeyCache.get(trimmed);
    if (negUntil !== undefined && negUntil > now) {
      return null;
    }
    if (negUntil !== undefined) {
      negativeSecretKeyCache.delete(trimmed);
    }
    const project = await storage.controlPlane.verifyProjectSecretKey(trimmed);
    if (!project) {
      if (negativeSecretKeyCache.size >= MAX_NEGATIVE_CACHE_ENTRIES) {
        const first = negativeSecretKeyCache.keys().next().value;
        if (first) negativeSecretKeyCache.delete(first);
      }
      negativeSecretKeyCache.set(trimmed, now + NEGATIVE_KEY_CACHE_TTL_MS);
    }
    return project;
  }

  async function ensureEventNameSet(projectId: string): Promise<Set<string>> {
    let set = knownEventNamesByProject.get(projectId);
    if (!set) {
      const existing = await storage.controlPlane.listEventSchemas(projectId);
      set = new Set(existing.map((e) => e.event_name));
      knownEventNamesByProject.set(projectId, set);
      // Pre-warm seenSchemaAt so already-known properties don't hammer PG right after restart
      const now = Date.now();
      for (const e of existing) {
        seenSchemaAt.set(`${projectId}:${e.event_name}:${e.prop_key}`, now);
      }
      metrics.recordSchemaCount(projectId, set.size);
    }
    return set;
  }

  const app = new Hono();

  app.onError((err, c) => {
    const route = c.req.path;
    metrics.recordAsyncError(route);
    logger.error('Unhandled ingest gateway error', {
      route,
      method: c.req.method,
      err,
    });
    return c.json({ error: 'Internal ingest error' }, 500);
  });

  // Request correlation + CORS for ingest endpoints only (/v1/*), so unified deployments
  // mounting console-api alongside ingest-gateway do not leak wildcard CORS onto /api/* routes.
  app.use('/v1/*', async (c, next) => {
    const origin = c.req.header('origin');
    if (origin) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Vary', 'Origin');
    } else {
      c.header('Access-Control-Allow-Origin', '*');
    }
    c.header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    c.header(
      'Access-Control-Allow-Headers',
      'Content-Type, Content-Encoding, X-Api-Key, X-Secret-Key, X-Session-Id, X-Tab-Id, X-Chunk-Index, X-Start-Client-Ts, X-End-Client-Ts, X-Has-Full-Snapshot, X-Events-Count, X-Request-Id, traceparent'
    );
    c.header('Access-Control-Expose-Headers', 'Retry-After, X-Request-Id');
    c.header('Access-Control-Max-Age', '86400');

    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }

    const { requestId, traceId, traceparent } = extractOrCreateRequestIds((n) => c.req.header(n));
    c.header('X-Request-Id', requestId);
    c.header('traceparent', traceparent);

    return runWithRequestContext(
      {
        requestId,
        traceId,
        service: 'ingest-gateway',
        route: c.req.path,
        method: c.req.method,
      },
      () => next()
    );
  });

  if (!options.disableHealthRoutes) {
    app.get('/health', (c) =>
      c.json({
        status: draining ? 'draining' : 'ok',
        service: 'ingest-gateway',
        queue_mode: storage.queue.mode,
        timestamp: new Date().toISOString(),
      })
    );

    app.get('/healthz', (c) =>
      c.json({
        status: 'ok',
        service: 'ingest-gateway',
        timestamp: new Date().toISOString(),
      })
    );

    app.get('/readyz', async (c) => {
      if (draining) {
        return c.json({ status: 'draining', ready: false }, 503);
      }
      const health = await storage.checkHealth();
      const includeDetails =
        process.env.NODE_ENV !== 'production' ||
        (Boolean(process.env.METRICS_BEARER_TOKEN?.trim()) &&
          isMetricsAuthorized((n) => c.req.header(n)));
      return c.json(
        {
          status: health.ok ? 'ready' : 'degraded',
          ready: health.ok,
          queue_mode: storage.queue.mode,
          dependencies: sanitizeDependenciesForProbe(health.dependencies, includeDetails),
          timestamp: new Date().toISOString(),
        },
        health.ok ? 200 : 503
      );
    });
  }

  app.get('/metrics', (c) => {
    if (!isMetricsAuthorized((n) => c.req.header(n))) {
      return c.json({ error: 'Unauthorized metrics scrape' }, 401);
    }
    return c.text(metrics.renderPrometheus(), 200, {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
    });
  });

  // ==================== Self-Hosted Browser SDK CDN Origin Fallback ====================
  app.get('/sdk/*', async (c) => {
    if (!sdkCdnDir) {
      return c.json({ error: 'SDK CDN directory not configured on origin' }, 404);
    }
    const pathname = c.req.path;
    let relFile = '';
    let contentType = 'application/javascript; charset=utf-8';
    let cacheControl = 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400';

    if (pathname === '/sdk/manifest.json') {
      relFile = 'manifest.json';
      contentType = 'application/json; charset=utf-8';
    } else if (
      pathname === '/sdk/latest' ||
      pathname === '/sdk/latest/prooftrace-sdk.js' ||
      pathname === '/sdk/latest/prooftrace-sdk.mjs' ||
      pathname === '/sdk/prooftrace-sdk.js'
    ) {
      relFile = 'latest/prooftrace-sdk.mjs';
    } else {
      const m = pathname.match(
        /^\/sdk\/v([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)(?:\/(?:prooftrace-sdk\.m?js)?)?$/
      );
      if (m) {
        relFile = `v${m[1]}/prooftrace-sdk.mjs`;
        cacheControl = 'public, max-age=31536000, immutable';
      }
    }

    if (!relFile) {
      return c.json({ error: 'Unknown SDK asset path' }, 404);
    }

    const baseDir = path.resolve(sdkCdnDir);
    const targetPath = path.resolve(baseDir, relFile);
    if (!targetPath.startsWith(baseDir + path.sep)) {
      return c.json({ error: 'Invalid SDK asset path' }, 400);
    }

    try {
      const data = await fs.readFile(targetPath);
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': cacheControl,
          'Access-Control-Allow-Origin': '*',
          'Cross-Origin-Resource-Policy': 'cross-origin',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
      return c.json({ error: 'SDK bundle not found' }, 404);
    }
  });

  // ==================== Remote SDK Config Endpoint ====================
  app.get('/v1/config', async (c) => {
    const reqStart = performance.now();
    let statusCode = 200;
    metrics.recordRequestStart('/v1/config');

    try {
      const apiKey = (c.req.header('x-api-key') || c.req.query('api_key') || '').trim();
      if (!apiKey) {
        statusCode = 401;
        metrics.recordAuthRejected('unknown', 'invalid_api_key');
        return c.json({ error: 'Missing api_key' }, 401);
      }

      const project = await resolveProject(apiKey);
      if (!project) {
        statusCode = 401;
        metrics.recordAuthRejected('unknown', 'invalid_api_key');
        return c.json({ error: 'Invalid api_key' }, 401);
      }
      updateRequestContext({ projectId: project.id });

      const origin = c.req.header('origin');
      if (!isOriginAllowed(origin, project.allowed_origins)) {
        statusCode = 403;
        metrics.recordAuthRejected(project.id, 'origin_not_allowed');
        return c.json({ error: 'Origin not allowed for project' }, 403);
      }

      if (!options.disableRateLimit) {
        const rawIp = extractRequestClientIp((n) => c.req.header(n));
        const maskedIp = maskIpAddress(rawIp);
        const cfgAllowed = await limiter.consume(`cfg:${maskedIp}`, 1, 30, 100);
        if (!cfgAllowed) {
          statusCode = 429;
          metrics.recordRateLimited(project.id, 'ip');
          c.header('Retry-After', '2');
          return c.json({ error: 'Config rate limit exceeded' }, 429);
        }
      }

      // Allow CDN/Edge PoPs to cache per-(api_key, origin) for 30s while keeping browser fresh
      c.header('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=60');
      c.header('Vary', 'Origin, X-Api-Key');
      const secState = await riskEngine.getProjectSecurityState(project.id);
      return c.json(
        {
          project_id: project.id,
          config: buildRemoteSdkConfig(project, secState.hasPersistedConfig ? secState.config : null),
        },
        200
      );
    } catch (err) {
      statusCode = 500;
      metrics.recordAsyncError('/v1/config');
      logger.error('Failed to serve /v1/config', { err });
      return c.json({ error: 'Internal config error' }, 500);
    } finally {
      metrics.recordRequestEnd('/v1/config', statusCode, performance.now() - reqStart);
    }
  });

  // ==================== Structured Event Batch Endpoint ====================
  app.post('/v1/e', async (c) => {
    const reqStart = performance.now();
    const serverRecvTs = Date.now();
    let statusCode = 202;
    let resolvedProjectId = 'unknown';
    metrics.recordRequestStart('/v1/e');

    try {
      // Fast-path pre-authentication when X-Api-Key header is provided (avoids gunzip/JSON CPU on bogus traffic)
      const headerApiKey = c.req.header('x-api-key')?.trim();
      let preAuthedProject: ProjectConfig | null = null;
      if (headerApiKey) {
        preAuthedProject = await resolveProject(headerApiKey);
        if (!preAuthedProject) {
          statusCode = 401;
          metrics.recordAuthRejected('unknown', 'invalid_api_key', 1);
          return c.json({ error: 'Invalid api_key' }, 401);
        }
        const preOrigin = c.req.header('origin');
        if (!isOriginAllowed(preOrigin, preAuthedProject.allowed_origins)) {
          statusCode = 403;
          metrics.recordAuthRejected(preAuthedProject.id, 'origin_not_allowed', 1);
          return c.json({ error: 'Origin not allowed for project' }, 403);
        }
      }

      // Pre-parse IP rate limit guards gunzip / JSON.parse / Zod CPU from unauthenticated floods
      if (!options.disableRateLimit) {
        const rawIp = extractRequestClientIp((n) => c.req.header(n));
        const maskedIp = maskIpAddress(rawIp);
        const ipAllowed = await limiter.consume(`ip:${maskedIp}`, 1, 50, 150);
        if (!ipAllowed) {
          statusCode = 429;
          metrics.recordRateLimited(preAuthedProject?.id ?? 'unknown', 'ip', 1);
          logger.warn('Rate limited ingest request by IP before body parse', {
            project_id: preAuthedProject?.id ?? 'unknown',
            dimension: 'ip',
          });
          c.header('Retry-After', '2');
          return c.json({ error: 'Rate limit exceeded', dimension: 'ip' }, 429);
        }
      }

      const rawBuf = await readRequestBodyWithLimit(c.req.raw, MAX_EVENT_BATCH_BYTES);
      if (!rawBuf || rawBuf.byteLength === 0) {
        statusCode = 413;
        metrics.recordEventsDropped(preAuthedProject?.id ?? 'unknown', 1, 'payload_too_large');
        return c.json({ error: 'Payload empty or exceeds 512KB limit' }, 413);
      }

      let jsonBytes: Uint8Array = rawBuf;
      const contentEncoding = (c.req.header('content-encoding') || '').toLowerCase();
      if (contentEncoding.includes('gzip')) {
        const gzStart = performance.now();
        try {
          jsonBytes = await safeGunzipStreamWithLimit(rawBuf, MAX_EVENT_BATCH_BYTES * 8);
          metrics.observeStage('gunzip', performance.now() - gzStart);
        } catch {
          statusCode = 400;
          metrics.observeStage('gunzip', performance.now() - gzStart);
          metrics.recordEventsDropped('unknown', 1, 'invalid_gzip');
          return c.json({ error: 'Invalid gzip body' }, 400);
        }
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(new TextDecoder().decode(jsonBytes));
      } catch {
        statusCode = 400;
        metrics.recordEventsDropped('unknown', 1, 'malformed_json');
        return c.json({ error: 'Malformed JSON body' }, 400);
      }

      const valStart = performance.now();
      const parsed = BatchEnvelopeSchema.safeParse(rawJson);
      metrics.observeStage('validate', performance.now() - valStart);
      if (!parsed.success) {
        statusCode = 400;
        metrics.recordEventsDropped('unknown', 1, 'schema_validation');
        return c.json(
          { error: 'Validation failed', details: parsed.error.issues.slice(0, 5) },
          400
        );
      }

      const envelope = parsed.data;
      metrics.recordEventsReceived(envelope.events.length);

      const project =
        preAuthedProject && preAuthedProject.public_api_key === envelope.api_key
          ? preAuthedProject
          : await resolveProject(envelope.api_key);
      if (!project) {
        statusCode = 401;
        metrics.recordAuthRejected('unknown', 'invalid_api_key', envelope.events.length);
        return c.json({ error: 'Invalid api_key' }, 401);
      }
      resolvedProjectId = project.id;
      updateRequestContext({ projectId: project.id });

      const origin = c.req.header('origin');
      if (!isOriginAllowed(origin, project.allowed_origins)) {
        statusCode = 403;
        metrics.recordAuthRejected(project.id, 'origin_not_allowed', envelope.events.length);
        logger.warn('Rejected ingest request due to disallowed origin', {
          project_id: project.id,
          origin,
        });
        return c.json({ error: 'Origin not allowed for project' }, 403);
      }

      // Per-project & per-session Rate Limiting (IP dimension already enforced pre-parse)
      if (!options.disableRateLimit) {
        const [projectAllowed, sessionAllowed] = await Promise.all([
          limiter.consume(
            `proj:${project.id}`,
            envelope.events.length,
            project.rate_limit_qps,
            project.rate_limit_qps * 3
          ),
          limiter.consume(
            `sess:${project.id}:${envelope.context.session_id}`,
            envelope.events.length,
            25,
            100
          ),
        ]);

        if (!projectAllowed || !sessionAllowed) {
          statusCode = 429;
          const dim = !projectAllowed ? 'project' : 'session';
          metrics.recordRateLimited(project.id, dim, envelope.events.length);
          logger.warn('Rate limited ingest event batch', {
            project_id: project.id,
            dimension: dim,
            events_count: envelope.events.length,
          });
          c.header('Retry-After', '2');
          return c.json({ error: 'Rate limit exceeded', dimension: dim }, 429);
        }
      }

      const uaInfo = parseUserAgent(c.req.header('user-agent') || '');
      const geoInfo = extractGeoFromHeaders(c.req.raw.headers);

      // Verify optional server-only secret key (`sk_*`) and signed edge headers (Cloudflare / Tencent EdgeOne)
      const headerSecretKey = (c.req.header('x-secret-key') || '').trim();
      let isServerVerified = false;
      if (headerSecretKey) {
        const secretProject = await resolveProjectBySecretKey(headerSecretKey);
        if (secretProject && secretProject.id === project.id) {
          isServerVerified = true;
        } else {
          statusCode = 401;
          metrics.recordAuthRejected(project.id, 'invalid_api_key', envelope.events.length);
          return c.json({ error: 'Invalid X-Secret-Key for project' }, 401);
        }
      }

      const edgeSig = verifyEdgeSecuritySignature({
        getHeader: (n) => c.req.header(n),
        secret: edgeSigningSecret,
      });
      maybeLogEdgeSigFailure('/v1/e', project.id, (n) => c.req.header(n), edgeSig);
      const rawIp = extractRequestClientIp(
        (n) => c.req.header(n),
        edgeSig.verified ? edgeSig.clientIp : undefined
      );
      const maskedIp = maskIpAddress(rawIp);
      const batchTrustTier: SecurityTrustTier = isServerVerified
        ? 'server_verified'
        : edgeSig.verified
          ? 'edge_observed'
          : 'client_advisory';
      const secState = await riskEngine.getProjectSecurityState(project.id);
      const ipHash = riskEngine.computeProjectIpHash(
        project.id,
        rawIp,
        secState.config.ip_hash_salt_version
      );

      // Dedicated per-session rate guardrail for `$security` events to prevent alert-fatigue flooding
      const secEventsInBatch = envelope.events.filter((e) => e.event_type === '$security').length;
      if (!options.disableRateLimit && secEventsInBatch > 0 && !isServerVerified) {
        const secAllowed = await limiter.consume(
          `sec:${project.id}:${envelope.context.session_id}`,
          secEventsInBatch,
          10,
          30
        );
        if (!secAllowed) {
          statusCode = 429;
          metrics.recordRateLimited(project.id, 'session', secEventsInBatch);
          c.header('Retry-After', '5');
          return c.json({ error: 'Security telemetry rate limit exceeded', dimension: 'session' }, 429);
        }
      }

      const ingestedAtIso = new Date(serverRecvTs).toISOString();
      const referrerDomain = extractDomain(envelope.context.referrer);
      const knownNames = await ensureEventNameSet(project.id);

      const normalizedEvents: NormalizedEvent[] = [];
      const pendingIdentityMap = new Map<string, IdentityMapping>();
      const schemaEntries: EventSchemaEntry[] = [];
      const seenBatchSchemaKeys = new Set<string>();
      let batchOverflowCount = 0;

      const recordIdentityIfNeeded = (anonymousId: string, canonicalUserId: string) => {
        const anonKey = `${project.id}:${anonymousId}`;
        if (pendingIdentityMap.has(anonKey) || !isIdentityFresh(anonKey, canonicalUserId, serverRecvTs)) {
          pendingIdentityMap.set(anonKey, {
            project_id: project.id,
            anonymous_id: anonymousId,
            canonical_user_id: canonicalUserId,
            updated_at: ingestedAtIso,
          });
        }
      };

      const ctxUserId = (envelope.context.user_id || '').trim();
      if (ctxUserId) {
        recordIdentityIfNeeded(envelope.context.anonymous_id, ctxUserId);
      }

      for (const rawEv of envelope.events) {
        const calibratedMs = calibrateEventTimestamp({
          clientTs: rawEv.client_ts,
          sentAt: envelope.sent_at,
          serverRecvTs,
        });

        const { url: cleanUrl, path: cleanPath } = sanitizeUrl(rawEv.url);
        const { props_str, props_num, discovered } = sanitizeProperties(rawEv.props);
        if (
          (rawEv.event_type === '$network' || rawEv.event_name === '$api_action') &&
          !props_str.api_route
        ) {
          const rawApiTarget = props_str.api_path || props_str.api_url || rawEv.path || cleanPath;
          props_str.api_route = normalizeApiRoute(rawApiTarget);
        }

        // Security telemetry enrichment & strict Trust-Tier clamping (public pk_* can NEVER spoof server_verified/edge_observed)
        if (rawEv.event_type === '$security') {
          const category = props_str.sec_category || classifySecurityCategory(rawEv.event_name);
          const severity = isSecuritySeverity(props_str.sec_severity)
            ? props_str.sec_severity
            : defaultSecuritySeverity(rawEv.event_name);
          const targetHost = normalizeSecurityHost(
            props_str.sec_target_host ||
              props_str.blocked_host ||
              props_str.target_host ||
              props_str.resource_host ||
              props_str.observed_host ||
              ''
          );
          props_str.sec_category = category;
          props_str.sec_severity = severity;
          props_str.sec_trust_tier = isServerVerified ? 'server_verified' : 'client_advisory';
          if (targetHost) props_str.sec_target_host = targetHost;
          if (!props_str.sec_fingerprint) {
            props_str.sec_fingerprint = computeSecurityFingerprint({
              eventName: rawEv.event_name,
              category,
              targetHost,
              directive: props_str.effective_directive || props_str.violated_directive,
              apiRoute: props_str.api_route,
              anomalyKind: props_str.anomaly_kind || props_str.tamper_kind || props_str.auth_action,
              urlPath: rawEv.path ? sanitizeUrl(rawEv.path).path : cleanPath,
            });
          }
          if (ipHash) props_str.ip_hash = ipHash;
          if (maskedIp) props_str.ip_prefix = maskedIp;
          if (edgeSig.verified) {
            if (edgeSig.asn) props_str.asn = edgeSig.asn;
            if (edgeSig.asOrg) props_str.as_org = truncateString(edgeSig.asOrg, 128);
            if (edgeSig.ja4) props_str.tls_ja4 = edgeSig.ja4;
            if (edgeSig.provider) props_str.edge_provider = truncateString(edgeSig.provider, 32);
            if (edgeSig.botScore !== null) props_num.edge_bot_score = edgeSig.botScore;
            if (edgeSig.threatScore !== null) props_num.edge_threat_score = edgeSig.threatScore;
          }
          if (!props_str.sec_action) props_str.sec_action = 'observe';
        }

        let finalEventName = rawEv.event_name;
        if (rawEv.event_type === 'custom') {
          if (!knownNames.has(finalEventName)) {
            if (knownNames.size >= maxDistinctNames) {
              props_str['$original_event_name'] = finalEventName;
              finalEventName = '$overflow_event';
              metrics.recordOverflowEvent(project.id);
              batchOverflowCount++;
            } else {
              knownNames.add(finalEventName);
              metrics.recordSchemaCount(project.id, knownNames.size);
            }
          }

          for (const d of discovered) {
            const globalKey = `${project.id}:${finalEventName}:${d.key}`;
            if (!seenBatchSchemaKeys.has(globalKey) && !isSchemaFresh(globalKey, serverRecvTs)) {
              seenBatchSchemaKeys.add(globalKey);
              schemaEntries.push({
                project_id: project.id,
                event_name: finalEventName,
                prop_key: d.key,
                value_type: d.value_type,
                last_seen_at: ingestedAtIso,
              });
            }
          }
          // Register the event name itself even if it had no props
          if (discovered.length === 0) {
            const globalKey = `${project.id}:${finalEventName}:__event__`;
            if (!seenBatchSchemaKeys.has(globalKey) && !isSchemaFresh(globalKey, serverRecvTs)) {
              seenBatchSchemaKeys.add(globalKey);
              schemaEntries.push({
                project_id: project.id,
                event_name: finalEventName,
                prop_key: '__event__',
                value_type: 'string',
                last_seen_at: ingestedAtIso,
              });
            }
          }
        }

        // Capture identity mapping from explicit $identify event if user_id is inside props
        const identifiedUser =
          ctxUserId ||
          (rawEv.event_type === '$identify' ? props_str.identified_user_id || '' : '');
        if (identifiedUser && identifiedUser !== ctxUserId) {
          recordIdentityIfNeeded(envelope.context.anonymous_id, identifiedUser);
        }

        normalizedEvents.push({
          project_id: project.id,
          event_time: new Date(calibratedMs).toISOString(),
          event_time_ms: calibratedMs,
          client_ts: Math.floor(rawEv.client_ts),
          ingested_at: ingestedAtIso,
          event_id: rawEv.event_id,
          seq_id: rawEv.seq_id,
          event_type: rawEv.event_type,
          event_name: finalEventName,
          session_id: envelope.context.session_id,
          tab_id: envelope.context.tab_id,
          anonymous_id: envelope.context.anonymous_id,
          user_id: identifiedUser,
          url: cleanUrl,
          url_path: rawEv.path ? sanitizeUrl(rawEv.path).path : cleanPath,
          referrer_domain: referrerDomain,
          utm_source: envelope.context.utm?.source || '',
          utm_medium: envelope.context.utm?.medium || '',
          utm_campaign: envelope.context.utm?.campaign || '',
          country: geoInfo.country,
          region: geoInfo.region,
          device_type: uaInfo.device_type,
          os_name: uaInfo.os_name,
          browser_name: uaInfo.browser_name,
          release_version: envelope.context.release || '',
          active_duration_ms: Math.floor(rawEv.active_duration_ms ?? 0),
          max_scroll_pct: Math.min(100, Math.max(0, Math.floor(rawEv.max_scroll_pct ?? 0))),
          http_status: Math.floor(rawEv.http_status ?? 0),
          net_duration_ms: Math.floor(rawEv.net_duration_ms ?? 0),
          trace_id: truncateString(rawEv.trace_id || props_str.trace_id || '', 128),
          error_fingerprint: truncateString(rawEv.error_fingerprint || '', 128),
          error_message: truncateString(rawEv.error_message || '', 1024),
          props_str,
          props_num,
        });
      }

      if (batchOverflowCount > 0) {
        void storage.alerts.emitImmediate({
          code: 'PROJECT_OVERFLOW_EVENTS',
          fingerprint: `PROJECT_OVERFLOW_EVENTS:${project.id}`,
          severity: 'warning',
          service: 'ingest-gateway',
          project_id: project.id,
          title: `项目触发基数溢出保护: ${project.id}`,
          message: `项目 ${project.id} 已达到 ${maxDistinctNames} 个自定义事件上限，本次折叠 ${batchOverflowCount} 条事件`,
          metric_value: knownNames.size,
          threshold: maxDistinctNames,
          hint: '检查业务代码是否把动态 ID 拼进了 event_name',
        });
      }

      // Real-time risk scoring & Piggyback directive evaluation (non-blocking fail-open)
      let securityDirective = null;
      try {
        const riskObs = await riskEngine.observeIngestedBatch({
          projectId: project.id,
          events: normalizedEvents,
          ipHash,
          ipPrefix: maskedIp,
          asn: edgeSig.verified ? edgeSig.asn : '',
          country: geoInfo.country,
          trustTier: batchTrustTier,
          nowMs: serverRecvTs,
        });
        securityDirective = riskObs.directive;
        for (const hit of riskObs.highRiskTriggerEvents) {
          const triggerEv = normalizedEvents.find((e) => e.event_id === hit.event_id);
          void (async () => {
            let webhookDelivered = false;
            let webhookError = '';
            if (!hit.dry_run && secState.config.soar_webhook_url) {
              const res = await riskEngine.deliverSoarWebhook(secState.config.soar_webhook_url, {
                event: 'security_rule_triggered',
                project_id: project.id,
                rule_id: hit.rule_id,
                rule_type: hit.rule_type,
                action: hit.action,
                risk_score: hit.risk_score,
                reasons: hit.reasons,
                session_id: triggerEv?.session_id ?? envelope.context.session_id,
                actor_id: triggerEv?.user_id || triggerEv?.anonymous_id || '',
                ip_hash: ipHash,
              });
              webhookDelivered = res.delivered;
              webhookError = res.error;
            }
            await storage.controlPlane.recordSecurityEnforcementLog({
              project_id: project.id,
              event_id: hit.event_id,
              session_id: triggerEv?.session_id ?? envelope.context.session_id,
              actor_id: triggerEv?.user_id || triggerEv?.anonymous_id || '',
              ip_hash: ipHash,
              rule_id: hit.rule_id,
              rule_type: hit.rule_type,
              action: hit.action,
              dry_run: hit.dry_run,
              risk_score: hit.risk_score,
              reasons: hit.reasons,
              webhook_delivered: webhookDelivered,
              webhook_error: webhookError,
            });
          })().catch(() => {});
        }
      } catch (riskErr) {
        logger.warn('Real-time security risk evaluation failed (fail-open)', {
          project_id: project.id,
          err: riskErr,
        });
      }

      const identities = Array.from(pendingIdentityMap.values());
      const enqueueStart = performance.now();
      const pendingSchemaKeys = Array.from(seenBatchSchemaKeys);
      const enqueuePromise = storage.queue
        .enqueue({
          events: normalizedEvents,
          identities,
          schemas: schemaEntries,
        })
        .then(() => {
          metrics.observeStage('enqueue', performance.now() - enqueueStart);
          if (pendingSchemaKeys.length > 0) {
            markSchemasPersisted(pendingSchemaKeys, serverRecvTs);
          }
          if (identities.length > 0) {
            markIdentitiesPersisted(identities, serverRecvTs);
          }
        });

      // On Vercel / Cloudflare Workers runtimes with executionCtx.waitUntil, return 202 immediately
      let usedWaitUntil = false;
      try {
        if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
          c.executionCtx.waitUntil(
            enqueuePromise.catch((err) => {
              metrics.recordAsyncError('/v1/e');
              metrics.recordEventsDropped(project.id, normalizedEvents.length, 'async_enqueue_error');
              logger.error('Background waitUntil event enqueue failed', {
                project_id: project.id,
                events_count: normalizedEvents.length,
                err,
              });
            })
          );
          usedWaitUntil = true;
        }
      } catch {
        // Standalone Node/Hono throws when accessing executionCtx without runtime binding
      }

      if (!usedWaitUntil) {
        await enqueuePromise;
      }

      metrics.recordEventsAccepted(project.id, normalizedEvents.length, envelope.sdk?.version);
      statusCode = 202;
      return c.json(
        {
          accepted: normalizedEvents.length,
          config: buildRemoteSdkConfig(project, secState.hasPersistedConfig ? secState.config : null),
          ...(securityDirective ? { security_directive: securityDirective } : {}),
        },
        202
      );
    } catch (err) {
      if (isClientDisconnectError(err)) {
        statusCode = 499;
        logger.warn('Client disconnected before /v1/e batch completed', {
          project_id: resolvedProjectId,
          err,
        });
        return new Response(null, { status: 499 });
      }
      statusCode = 500;
      metrics.recordAsyncError('/v1/e');
      logger.error('Failed to process /v1/e batch', {
        project_id: resolvedProjectId,
        err,
      });
      return c.json({ error: 'Internal ingest error' }, 500);
    } finally {
      const durMs = performance.now() - reqStart;
      metrics.recordRequestEnd('/v1/e', statusCode, durMs);
      if (durMs >= slowIngestMs) {
        logger.warn('Slow /v1/e ingest request', {
          project_id: resolvedProjectId,
          status: statusCode,
          duration_ms: Number(durMs.toFixed(2)),
        });
      }
    }
  });

  // ==================== Real-Time Server Risk Evaluation Endpoint ====================
  app.post('/v1/risk/evaluate', async (c) => {
    const reqStart = performance.now();
    let statusCode = 200;
    metrics.recordRequestStart('/v1/risk/evaluate');

    try {
      const callerIp = extractRequestClientIp((n) => c.req.header(n));
      if (!options.disableRateLimit) {
        const maskedCallerIp = maskIpAddress(callerIp);
        const ipAllowed = await limiter.consume(`risk_ip:${maskedCallerIp}`, 1, 60, 200);
        if (!ipAllowed) {
          statusCode = 429;
          metrics.recordRateLimited('unknown', 'ip', 1);
          c.header('Retry-After', '2');
          return c.json({ error: 'Risk evaluation rate limit exceeded', dimension: 'ip' }, 429);
        }
      }

      const secretKey = (c.req.header('x-secret-key') || '').trim();
      if (!secretKey) {
        statusCode = 401;
        metrics.recordAuthRejected('unknown', 'invalid_api_key', 1);
        return c.json({ error: 'Missing X-Secret-Key header' }, 401);
      }

      const project = await resolveProjectBySecretKey(secretKey);
      if (!project) {
        statusCode = 401;
        metrics.recordAuthRejected('unknown', 'invalid_api_key', 1);
        return c.json({ error: 'Invalid X-Secret-Key' }, 401);
      }
      updateRequestContext({ projectId: project.id });

      const rawBuf = await readRequestBodyWithLimit(c.req.raw, 64 * 1024);
      if (!rawBuf || rawBuf.byteLength === 0) {
        statusCode = 413;
        return c.json({ error: 'Payload empty or exceeds 64KB limit' }, 413);
      }

      let bodyJson: unknown;
      try {
        bodyJson = JSON.parse(new TextDecoder().decode(rawBuf));
      } catch {
        statusCode = 400;
        return c.json({ error: 'Malformed JSON body' }, 400);
      }

      const parsed = SecurityRiskEvaluateRequestSchema.safeParse(bodyJson);
      if (!parsed.success) {
        statusCode = 400;
        return c.json(
          { error: 'Invalid risk evaluation request', details: parsed.error.issues.slice(0, 5) },
          400
        );
      }

      const reqData = parsed.data;
      const edgeSig = verifyEdgeSecuritySignature({
        getHeader: (n) => c.req.header(n),
        secret: edgeSigningSecret,
      });
      maybeLogEdgeSigFailure('/v1/risk/evaluate', project.id, (n) => c.req.header(n), edgeSig);
      const remoteIp = reqData.ip || callerIp;
      const geoInfo = extractGeoFromHeaders(c.req.raw.headers);
      const reqWithGeo = {
        ...reqData,
        country: reqData.country || (geoInfo.country !== 'LOCAL' ? geoInfo.country : ''),
        asn: reqData.asn || (edgeSig.verified ? edgeSig.asn : ''),
      };

      const evaluation = await riskEngine.evaluateRiskDecision({
        projectId: project.id,
        req: reqWithGeo,
        remoteIp,
      });

      const secState = await riskEngine.getProjectSecurityState(project.id);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const decisionEventId = crypto.randomUUID();
      const eventName =
        reqData.action_type === 'login' ||
        reqData.action_type === 'mfa' ||
        reqData.action_type === 'password_reset'
          ? '$sec_auth_event'
          : '$sec_risk_decision';
      const category = classifySecurityCategory(eventName);
      const apiRoute = reqData.api_route ? normalizeApiRoute(reqData.api_route) : '';
      const fingerprint = computeSecurityFingerprint({
        eventName,
        category,
        apiRoute,
        anomalyKind: `${reqData.action_type}:${reqData.outcome || 'attempt'}:${evaluation.action}`,
        urlPath: reqData.url_path || apiRoute || '/',
      });

      const normalizedDecisionEvent: NormalizedEvent = {
        project_id: project.id,
        event_time: nowIso,
        event_time_ms: nowMs,
        client_ts: nowMs,
        ingested_at: nowIso,
        event_id: decisionEventId,
        seq_id: 0,
        event_type: '$security',
        event_name: eventName,
        session_id: reqData.session_id || `srv_risk_${decisionEventId.slice(0, 12)}`,
        tab_id: 'server',
        anonymous_id: reqData.anonymous_id || reqData.actor_id || `ip_${evaluation.ip_hash.slice(0, 12) || 'anon'}`,
        user_id: reqData.actor_id || '',
        url: reqData.url_path || apiRoute || '/',
        url_path: reqData.url_path || apiRoute || '/',
        referrer_domain: '',
        utm_source: '',
        utm_medium: '',
        utm_campaign: '',
        country: reqWithGeo.country || geoInfo.country,
        region: geoInfo.region,
        device_type: parseUserAgent(reqData.user_agent || c.req.header('user-agent') || '').device_type,
        os_name: parseUserAgent(reqData.user_agent || c.req.header('user-agent') || '').os_name,
        browser_name: parseUserAgent(reqData.user_agent || c.req.header('user-agent') || '').browser_name,
        release_version: '',
        active_duration_ms: 0,
        max_scroll_pct: 0,
        http_status: 0,
        net_duration_ms: 0,
        trace_id: truncateString(reqData.trace_id || '', 128),
        error_fingerprint: '',
        error_message: '',
        props_str: {
          sec_category: category,
          sec_severity: evaluation.risk_level,
          sec_trust_tier: 'server_verified',
          sec_fingerprint: fingerprint,
          sec_action: evaluation.action,
          sec_title: truncateString(
            `${reqData.action_type} (${reqData.outcome || 'attempt'}) -> ${evaluation.action} [score ${evaluation.risk_score}]`,
            256
          ),
          auth_action: reqData.action_type,
          outcome: reqData.outcome || 'attempt',
          ...(apiRoute ? { api_route: apiRoute } : {}),
          ...(evaluation.ip_hash ? { ip_hash: evaluation.ip_hash } : {}),
          ...(evaluation.ip_prefix ? { ip_prefix: evaluation.ip_prefix } : {}),
          ...(reqData.asn ? { asn: reqData.asn } : {}),
          ...(evaluation.matched_rules.length > 0
            ? { matched_rules: evaluation.matched_rules.map((r) => r.rule_type).join(',') }
            : {}),
        },
        props_num: {
          risk_score: evaluation.risk_score,
        },
      };

      // Persist decision event + enforcement audit asynchronously without adding latency to risk verdict
      const persistDecision = async () => {
        if (evaluation.risk_score > 0 || evaluation.matched_rules.length > 0 || reqData.outcome === 'fail') {
          await storage.queue.enqueue({
            events: [normalizedDecisionEvent],
            identities: [],
            schemas: [],
          });
        }
        if (evaluation.matched_rules.length > 0 || evaluation.policy_match) {
          let webhookDelivered = false;
          let webhookError = '';
          const shouldWebhook =
            secState.config.soar_webhook_url &&
            (evaluation.action === 'block' || evaluation.action === 'step_up' || evaluation.action === 'challenge');
          if (shouldWebhook) {
            const res = await riskEngine.deliverSoarWebhook(secState.config.soar_webhook_url, {
              event: 'risk_decision',
              project_id: project.id,
              action_type: reqData.action_type,
              action: evaluation.action,
              risk_score: evaluation.risk_score,
              actor_id: reqData.actor_id || '',
              ip_hash: evaluation.ip_hash,
              matched_rules: evaluation.matched_rules,
            });
            webhookDelivered = res.delivered;
            webhookError = res.error;
          }
          await storage.controlPlane.recordSecurityEnforcementLog({
            project_id: project.id,
            event_id: decisionEventId,
            session_id: reqData.session_id || '',
            actor_id: reqData.actor_id || reqData.anonymous_id || '',
            ip_hash: evaluation.ip_hash,
            rule_id: evaluation.matched_rules[0]?.rule_id ?? 'policy_list',
            rule_type: evaluation.matched_rules[0]?.rule_type ?? (evaluation.policy_match?.list_type || 'policy'),
            action: evaluation.action,
            dry_run:
              evaluation.matched_rules.length > 0 &&
              evaluation.matched_rules.every((r) => r.mode === 'dry_run') &&
              !evaluation.policy_match,
            risk_score: evaluation.risk_score,
            reasons: evaluation.matched_rules.map((r) => r.reason),
            webhook_delivered: webhookDelivered,
            webhook_error: webhookError,
          });
        }
      };

      void persistDecision().catch((err) => {
        logger.warn('Failed to persist risk evaluation audit', { project_id: project.id, err });
      });

      const { ip_hash: _ih, ip_prefix: _ip, ...responseBody } = evaluation;
      return c.json(responseBody, 200);
    } catch (err) {
      statusCode = 500;
      metrics.recordAsyncError('/v1/risk/evaluate');
      logger.error('Failed to evaluate /v1/risk/evaluate', { err });
      return c.json({ error: 'Internal risk evaluation error' }, 500);
    } finally {
      metrics.recordRequestEnd('/v1/risk/evaluate', statusCode, performance.now() - reqStart);
    }
  });

  // ==================== rrweb Session Replay Chunk Endpoint ====================
  app.post('/v1/r', async (c) => {
    const reqStart = performance.now();
    let statusCode = 202;
    let resolvedProjectId = 'unknown';
    metrics.recordRequestStart('/v1/r');

    try {
      const headerParsed = ReplayChunkHeadersSchema.safeParse({
        api_key: c.req.header('x-api-key') || c.req.query('api_key'),
        session_id: c.req.header('x-session-id') || c.req.query('session_id'),
        tab_id: c.req.header('x-tab-id') || c.req.query('tab_id') || 'default',
        chunk_index: c.req.header('x-chunk-index') || c.req.query('chunk_index'),
        start_client_ts: c.req.header('x-start-client-ts') || c.req.query('start_client_ts'),
        end_client_ts: c.req.header('x-end-client-ts') || c.req.query('end_client_ts'),
        has_full_snapshot:
          c.req.header('x-has-full-snapshot') || c.req.query('has_full_snapshot') || '0',
        events_count: c.req.header('x-events-count') || c.req.query('events_count'),
      });

      if (!headerParsed.success) {
        statusCode = 400;
        metrics.recordReplayRejected('unknown', 'invalid_headers');
        return c.json(
          { error: 'Invalid replay headers', details: headerParsed.error.issues.slice(0, 5) },
          400
        );
      }

      const meta = headerParsed.data;
      const project = await resolveProject(meta.api_key);
      if (!project) {
        statusCode = 401;
        metrics.recordAuthRejected('unknown', 'invalid_api_key');
        metrics.recordReplayRejected('unknown', 'invalid_api_key');
        return c.json({ error: 'Invalid api_key' }, 401);
      }
      resolvedProjectId = project.id;
      updateRequestContext({ projectId: project.id });

      const origin = c.req.header('origin');
      if (!isOriginAllowed(origin, project.allowed_origins)) {
        statusCode = 403;
        metrics.recordAuthRejected(project.id, 'origin_not_allowed');
        metrics.recordReplayRejected(project.id, 'origin_not_allowed');
        return c.json({ error: 'Origin not allowed' }, 403);
      }

      if (project.replay_mode === 'off') {
        statusCode = 403;
        metrics.recordReplayRejected(project.id, 'replay_disabled');
        return c.json({ error: 'Session replay is disabled for this project' }, 403);
      }

      // Server-side guardrail 1: Drop replay uploads from crawlers/bots/headless browsers (return 202 so clients don't retry)
      if (ignoreBotReplay) {
        const uaInfo = parseUserAgent(c.req.header('user-agent') || '');
        if (uaInfo.device_type === 'bot') {
          statusCode = 202;
          metrics.recordReplayIgnored(project.id, 'bot');
          return c.json(
            {
              accepted: false,
              ignored: 'bot_user_agent',
              config: buildRemoteSdkConfig(project),
            },
            202
          );
        }
      }

      // Server-side guardrail 2: Guard against runaway idle checkout snapshot spam & multi-day open tabs (also protects legacy SDKs)
      const guardNow = Date.now();
      const guardKey = `${project.id}:${meta.session_id}:${meta.tab_id}`;
      const guard = getOrCreateReplayGuard(guardKey, guardNow, Math.floor(meta.start_client_ts));
      const clientSpanMs = Math.max(0, Math.floor(meta.end_client_ts) - guard.firstClientTs);
      const wallSpanMs = Math.max(0, guardNow - guard.firstSeenMs);

      if (
        (maxReplayChunksPerSession > 0 && guard.acceptedChunks >= maxReplayChunksPerSession) ||
        (maxReplayBytesPerSession > 0 && guard.acceptedBytes >= maxReplayBytesPerSession) ||
        (maxReplaySessionSpanMs > 0 &&
          (wallSpanMs > maxReplaySessionSpanMs || clientSpanMs > maxReplaySessionSpanMs))
      ) {
        statusCode = 202;
        metrics.recordReplayIgnored(project.id, 'session_cap');
        return c.json(
          {
            accepted: false,
            ignored: 'session_replay_cap',
            config: buildRemoteSdkConfig(project),
          },
          202
        );
      }

      const isIdleSnapshotOnly = meta.has_full_snapshot && meta.events_count <= 3;
      if (
        maxConsecutiveIdleSnapshots > 0 &&
        isIdleSnapshotOnly &&
        guard.hasSeenFullSnapshot &&
        guard.consecutiveIdleSnapshots >= maxConsecutiveIdleSnapshots
      ) {
        statusCode = 202;
        metrics.recordReplayIgnored(project.id, 'redundant_idle_snapshot');
        return c.json(
          {
            accepted: false,
            ignored: 'redundant_idle_snapshot',
            config: buildRemoteSdkConfig(project),
          },
          202
        );
      }

      if (!options.disableRateLimit) {
        const rawIp = extractRequestClientIp((n) => c.req.header(n));
        const maskedIp = maskIpAddress(rawIp);
        const [sessionAllowed, projectReplayAllowed, ipReplayAllowed] = await Promise.all([
          limiter.consume(`replay:${project.id}:${meta.session_id}`, 1, 0.5, 25),
          limiter.consume(`replay_proj:${project.id}`, 1, 20, 100),
          limiter.consume(`replay_ip:${maskedIp}`, 1, 5, 30),
        ]);
        if (!sessionAllowed || !projectReplayAllowed || !ipReplayAllowed) {
          statusCode = 429;
          const dim = !projectReplayAllowed ? 'project' : !sessionAllowed ? 'replay' : 'ip';
          metrics.recordRateLimited(project.id, dim);
          metrics.recordReplayRejected(project.id, 'rate_limited');
          c.header('Retry-After', '5');
          return c.json({ error: 'Replay rate limit exceeded', dimension: dim }, 429);
        }
      }

      const gzipBytes = await readRequestBodyWithLimit(c.req.raw, MAX_REPLAY_CHUNK_BYTES);
      if (!gzipBytes || gzipBytes.byteLength === 0) {
        statusCode = 413;
        metrics.recordReplayRejected(project.id, 'payload_too_large');
        return c.json({ error: 'Replay chunk empty or exceeds 2MB limit' }, 413);
      }

      // Off-main-thread zero-buffering streaming zip-bomb & Gzip validity guard
      const gzStart = performance.now();
      try {
        await validateGzipStreamWithLimit(gzipBytes, MAX_REPLAY_DECOMPRESSED_BYTES);
        metrics.observeStage('gunzip_replay', performance.now() - gzStart);
      } catch (err) {
        statusCode = 400;
        metrics.observeStage('gunzip_replay', performance.now() - gzStart);
        metrics.recordReplayRejected(project.id, 'invalid_gzip');
        return c.json(
          { error: err instanceof Error ? err.message : 'Invalid gzip replay payload' },
          400
        );
      }

      // Update per-session guardrail counters before async persistence so concurrent bursts cannot bypass caps
      guard.acceptedChunks += 1;
      guard.acceptedBytes += gzipBytes.byteLength;
      if (isIdleSnapshotOnly && guard.hasSeenFullSnapshot) {
        guard.consecutiveIdleSnapshots += 1;
      } else if (meta.events_count >= 5) {
        guard.consecutiveIdleSnapshots = 0;
      }
      if (meta.has_full_snapshot) {
        guard.hasSeenFullSnapshot = true;
      }

      const nowIso = new Date().toISOString();
      const dateStr = nowIso.slice(0, 10);
      const safeSession = meta.session_id.replace(/[^a-zA-Z0-9_-]/g, '') || 'session';
      const safeTab = meta.tab_id.replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
      const objectKey = `replays/${project.id}/${dateStr}/${safeSession}/${safeTab}_${meta.chunk_index}_${Math.floor(meta.start_client_ts)}.json.gz`;

      let s3Done = false;
      let metaDone = false;
      const persistOnce = async () => {
        const tasks: Array<Promise<void>> = [];
        if (!s3Done) {
          const s3Start = performance.now();
          tasks.push(
            storage.blobs.putChunk(objectKey, gzipBytes).then(() => {
              s3Done = true;
              metrics.observeStage('s3_put', performance.now() - s3Start);
            })
          );
        }

        if (!metaDone) {
          const metaStart = performance.now();
          tasks.push(
            storage.analytics
              .insertReplayChunkMeta({
                project_id: project.id,
                session_id: meta.session_id,
                tab_id: meta.tab_id,
                chunk_index: meta.chunk_index,
                start_client_ts: Math.floor(meta.start_client_ts),
                end_client_ts: Math.floor(meta.end_client_ts),
                has_full_snapshot: meta.has_full_snapshot,
                events_count: meta.events_count,
                byte_size: gzipBytes.byteLength,
                object_key: objectKey,
                created_at: nowIso,
              })
              .then(() => {
                metaDone = true;
                metrics.observeStage('ch_replay_meta', performance.now() - metaStart);
              })
          );
        }

        await Promise.all(tasks);
      };

      const persistWithRetry = async () => {
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            await persistOnce();
            return;
          } catch (err) {
            if (attempt === maxAttempts) {
              throw err;
            }
            await new Promise((r) => setTimeout(r, attempt * 350));
          }
        }
      };

      let usedAsync = false;
      try {
        if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
          c.executionCtx.waitUntil(
            persistWithRetry().catch((err) => {
              metrics.recordAsyncError('/v1/r');
              logger.error('Background waitUntil replay persist failed', {
                project_id: project.id,
                session_id: meta.session_id,
                object_key: objectKey,
                err,
              });
            })
          );
          usedAsync = true;
        }
      } catch {
        // Standalone Node
      }

      if (!usedAsync && asyncReplayPersist && pendingAsyncPersists.size < maxAsyncReplayInFlight) {
        const task = persistWithRetry()
          .catch((err) => {
            metrics.recordAsyncError('/v1/r');
            logger.error('Background container replay persist failed after retries', {
              project_id: project.id,
              session_id: meta.session_id,
              object_key: objectKey,
              err,
            });
          })
          .finally(() => {
            pendingAsyncPersists.delete(task);
          });
        pendingAsyncPersists.add(task);
        usedAsync = true;
      }

      if (!usedAsync) {
        await persistOnce();
      }

      metrics.recordReplayAccepted(project.id, gzipBytes.byteLength);
      statusCode = 202;
      return c.json(
        {
          accepted: true,
          object_key: objectKey,
          byte_size: gzipBytes.byteLength,
          config: buildRemoteSdkConfig(project),
        },
        202
      );
    } catch (err) {
      if (isClientDisconnectError(err)) {
        statusCode = 499;
        logger.warn('Client disconnected before /v1/r replay chunk completed', {
          project_id: resolvedProjectId,
          err,
        });
        return new Response(null, { status: 499 });
      }
      statusCode = 500;
      metrics.recordAsyncError('/v1/r');
      logger.error('Failed to process /v1/r replay chunk', {
        project_id: resolvedProjectId,
        err,
      });
      return c.json({ error: 'Internal replay ingest error' }, 500);
    } finally {
      const durMs = performance.now() - reqStart;
      metrics.recordRequestEnd('/v1/r', statusCode, durMs);
      if (durMs >= slowIngestMs * 3) {
        logger.warn('Slow /v1/r replay ingest request', {
          project_id: resolvedProjectId,
          status: statusCode,
          duration_ms: Number(durMs.toFixed(2)),
        });
      }
    }
  });

  function invalidateProjectCache(apiKey?: string, projectId?: string): void {
    if (apiKey) {
      projectCache.delete(apiKey);
      negativeKeyCache.delete(apiKey);
    } else {
      projectCache.clear();
      negativeKeyCache.clear();
    }
    negativeSecretKeyCache.clear();
    if (projectId) {
      riskEngine.invalidateProject(projectId);
    }
  }

  function setDraining(next: boolean): void {
    draining = next;
  }

  function getProjectAlertSignals(): ProjectMetricsSignal[] {
    return metrics.getProjectAlertSignals(maxDistinctNames);
  }

  async function flushPendingWork(): Promise<void> {
    if (pendingAsyncPersists.size === 0) return;
    await Promise.allSettled(Array.from(pendingAsyncPersists));
  }

  return {
    app,
    metrics,
    riskEngine,
    invalidateProjectCache,
    setDraining,
    getProjectAlertSignals,
    flushPendingWork,
  };
}
