import { Hono } from 'hono';
import { gunzipSync } from 'fflate';
import {
  BatchEnvelopeSchema,
  calibrateEventTimestamp,
  extractDomain,
  maskIpAddress,
  MAX_EVENT_BATCH_BYTES,
  MAX_REPLAY_CHUNK_BYTES,
  MAX_REPLAY_DECOMPRESSED_BYTES,
  ReplayChunkHeadersSchema,
  sanitizeProperties,
  sanitizeUrl,
  truncateString,
  type EventSchemaEntry,
  type IdentityMapping,
  type NormalizedEvent,
  type ProjectConfig,
} from '@prooftrace/protocol';
import type { StorageRuntime } from '@prooftrace/storage';
import { IngestMetrics } from './metrics.js';
import { TokenBucketLimiter } from './rate-limit.js';
import { extractGeoFromHeaders, parseUserAgent } from './ua.js';

export interface IngestGatewayOptions {
  storage: StorageRuntime;
  maxDistinctEventNamesPerProject?: number; // High-cardinality explosion guardrail
  disableRateLimit?: boolean;
}

const PROJECT_CACHE_TTL_MS = 30_000;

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

function safeGunzipWithLimit(compressed: Uint8Array, maxOutputBytes: number): Uint8Array {
  // Check Gzip magic bytes 0x1f 0x8b
  if (compressed.byteLength < 2 || compressed[0] !== 0x1f || compressed[1] !== 0x8b) {
    throw new Error('Invalid gzip header');
  }
  const out = gunzipSync(compressed);
  if (out.byteLength > maxOutputBytes) {
    throw new Error(`Decompressed payload exceeds ${maxOutputBytes} byte safety limit`);
  }
  return out;
}

export function createIngestGatewayApp(options: IngestGatewayOptions) {
  const { storage } = options;
  const maxDistinctNames = options.maxDistinctEventNamesPerProject ?? 2000;
  const metrics = new IngestMetrics();
  const limiter = new TokenBucketLimiter();

  const projectCache = new Map<string, { project: ProjectConfig; expiresAt: number }>();
  const knownEventNamesByProject = new Map<string, Set<string>>();

  async function resolveProject(apiKey: string): Promise<ProjectConfig | null> {
    const now = Date.now();
    const cached = projectCache.get(apiKey);
    if (cached && cached.expiresAt > now) {
      return cached.project;
    }
    const project = await storage.controlPlane.getProjectByApiKey(apiKey);
    if (project) {
      projectCache.set(apiKey, { project, expiresAt: now + PROJECT_CACHE_TTL_MS });
    }
    return project;
  }

  async function ensureEventNameSet(projectId: string): Promise<Set<string>> {
    let set = knownEventNamesByProject.get(projectId);
    if (!set) {
      const existing = await storage.controlPlane.listEventSchemas(projectId);
      set = new Set(existing.map((e) => e.event_name));
      knownEventNamesByProject.set(projectId, set);
    }
    return set;
  }

  const app = new Hono();

  // Dynamic CORS handling for ingest endpoints only (/v1/*), so unified deployments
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
      'Content-Type, Content-Encoding, X-Api-Key, X-Session-Id, X-Tab-Id, X-Chunk-Index, X-Start-Client-Ts, X-End-Client-Ts, X-Has-Full-Snapshot, X-Events-Count'
    );
    c.header('Access-Control-Max-Age', '86400');

    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }
    return next();
  });

  app.get('/health', (c) =>
    c.json({
      status: 'ok',
      queue_mode: storage.queue.mode,
      timestamp: new Date().toISOString(),
    })
  );

  app.get('/metrics', (c) =>
    c.text(metrics.renderPrometheus(), 200, {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
    })
  );

  // ==================== Structured Event Batch Endpoint ====================
  app.post('/v1/e', async (c) => {
    const reqStart = performance.now();
    const serverRecvTs = Date.now();
    metrics.requestCount++;

    try {
      const rawBuf = new Uint8Array(await c.req.arrayBuffer());
      if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_EVENT_BATCH_BYTES) {
        metrics.eventsDropped++;
        return c.json({ error: 'Payload empty or exceeds 512KB limit' }, 413);
      }

      let jsonBytes: Uint8Array = rawBuf;
      const contentEncoding = (c.req.header('content-encoding') || '').toLowerCase();
      if (contentEncoding.includes('gzip')) {
        try {
          jsonBytes = safeGunzipWithLimit(rawBuf, MAX_EVENT_BATCH_BYTES * 8);
        } catch {
          metrics.eventsDropped++;
          return c.json({ error: 'Invalid gzip body' }, 400);
        }
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(new TextDecoder().decode(jsonBytes));
      } catch {
        metrics.eventsDropped++;
        return c.json({ error: 'Malformed JSON body' }, 400);
      }

      const parsed = BatchEnvelopeSchema.safeParse(rawJson);
      if (!parsed.success) {
        metrics.eventsDropped++;
        return c.json(
          { error: 'Validation failed', details: parsed.error.issues.slice(0, 5) },
          400
        );
      }

      const envelope = parsed.data;
      metrics.eventsReceived += envelope.events.length;

      const project = await resolveProject(envelope.api_key);
      if (!project) {
        metrics.authRejectedRequests++;
        metrics.eventsDropped += envelope.events.length;
        return c.json({ error: 'Invalid api_key' }, 401);
      }

      const origin = c.req.header('origin');
      if (!isOriginAllowed(origin, project.allowed_origins)) {
        metrics.authRejectedRequests++;
        metrics.eventsDropped += envelope.events.length;
        return c.json({ error: 'Origin not allowed for project' }, 403);
      }

      // Multi-dimensional Rate Limiting (Project QPS + Masked IP + Session burst)
      if (!options.disableRateLimit) {
        const rawIp =
          c.req.header('cf-connecting-ip') ||
          c.req.header('x-forwarded-for') ||
          c.req.header('x-real-ip') ||
          '127.0.0.1';
        const maskedIp = maskIpAddress(rawIp);

        const projectAllowed = limiter.consume(
          `proj:${project.id}`,
          envelope.events.length,
          project.rate_limit_qps,
          project.rate_limit_qps * 3
        );
        const sessionAllowed = limiter.consume(
          `sess:${project.id}:${envelope.context.session_id}`,
          envelope.events.length,
          25,
          100
        );
        const ipAllowed = limiter.consume(`ip:${maskedIp}`, 1, 50, 150);

        if (!projectAllowed || !sessionAllowed || !ipAllowed) {
          metrics.rateLimitedRequests++;
          metrics.eventsDropped += envelope.events.length;
          return c.json({ error: 'Rate limit exceeded' }, 429);
        }
      }

      const uaInfo = parseUserAgent(c.req.header('user-agent') || '');
      const geoInfo = extractGeoFromHeaders(c.req.raw.headers);
      const ingestedAtIso = new Date(serverRecvTs).toISOString();
      const referrerDomain = extractDomain(envelope.context.referrer);
      const knownNames = await ensureEventNameSet(project.id);

      const normalizedEvents: NormalizedEvent[] = [];
      const identities: IdentityMapping[] = [];
      const schemaEntries: EventSchemaEntry[] = [];
      const seenSchemaKeys = new Set<string>();

      const ctxUserId = (envelope.context.user_id || '').trim();
      if (ctxUserId) {
        identities.push({
          project_id: project.id,
          anonymous_id: envelope.context.anonymous_id,
          canonical_user_id: ctxUserId,
          updated_at: ingestedAtIso,
        });
      }

      for (const rawEv of envelope.events) {
        const calibratedMs = calibrateEventTimestamp({
          clientTs: rawEv.client_ts,
          sentAt: envelope.sent_at,
          serverRecvTs,
        });

        const { url: cleanUrl, path: cleanPath } = sanitizeUrl(rawEv.url);
        const { props_str, props_num, discovered } = sanitizeProperties(rawEv.props);

        let finalEventName = rawEv.event_name;
        if (rawEv.event_type === 'custom') {
          if (!knownNames.has(finalEventName)) {
            if (knownNames.size >= maxDistinctNames) {
              props_str['$original_event_name'] = finalEventName;
              finalEventName = '$overflow_event';
              metrics.overflowEventsCapped++;
            } else {
              knownNames.add(finalEventName);
            }
          }

          for (const d of discovered) {
            const sk = `${finalEventName}:${d.key}`;
            if (!seenSchemaKeys.has(sk)) {
              seenSchemaKeys.add(sk);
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
            const sk = `${finalEventName}:__event__`;
            if (!seenSchemaKeys.has(sk)) {
              seenSchemaKeys.add(sk);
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
          identities.push({
            project_id: project.id,
            anonymous_id: envelope.context.anonymous_id,
            canonical_user_id: identifiedUser,
            updated_at: ingestedAtIso,
          });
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

      const enqueuePromise = storage.queue.enqueue({
        events: normalizedEvents,
        identities,
        schemas: schemaEntries,
      });

      // On Vercel / Cloudflare Workers runtimes with executionCtx.waitUntil, return 202 immediately
      let usedWaitUntil = false;
      try {
        if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
          c.executionCtx.waitUntil(enqueuePromise);
          usedWaitUntil = true;
        }
      } catch {
        // Standalone Node/Hono throws when accessing executionCtx without runtime binding
      }

      if (!usedWaitUntil) {
        await enqueuePromise;
      }

      metrics.eventsAccepted += normalizedEvents.length;
      return c.json({ accepted: normalizedEvents.length }, 202);
    } finally {
      metrics.requestLatencySumMs += performance.now() - reqStart;
    }
  });

  // ==================== rrweb Session Replay Chunk Endpoint ====================
  app.post('/v1/r', async (c) => {
    const reqStart = performance.now();
    metrics.requestCount++;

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
        return c.json(
          { error: 'Invalid replay headers', details: headerParsed.error.issues.slice(0, 5) },
          400
        );
      }

      const meta = headerParsed.data;
      const project = await resolveProject(meta.api_key);
      if (!project) {
        metrics.authRejectedRequests++;
        return c.json({ error: 'Invalid api_key' }, 401);
      }

      const origin = c.req.header('origin');
      if (!isOriginAllowed(origin, project.allowed_origins)) {
        metrics.authRejectedRequests++;
        return c.json({ error: 'Origin not allowed' }, 403);
      }

      if (!options.disableRateLimit) {
        const allowed = limiter.consume(`replay:${project.id}:${meta.session_id}`, 1, 0.5, 25);
        if (!allowed) {
          metrics.rateLimitedRequests++;
          return c.json({ error: 'Replay rate limit exceeded' }, 429);
        }
      }

      const gzipBytes = new Uint8Array(await c.req.arrayBuffer());
      if (gzipBytes.byteLength === 0 || gzipBytes.byteLength > MAX_REPLAY_CHUNK_BYTES) {
        return c.json({ error: 'Replay chunk empty or exceeds 2MB limit' }, 413);
      }

      // Zip-bomb & Gzip validity guard
      try {
        safeGunzipWithLimit(gzipBytes, MAX_REPLAY_DECOMPRESSED_BYTES);
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : 'Invalid gzip replay payload' },
          400
        );
      }

      const nowIso = new Date().toISOString();
      const dateStr = nowIso.slice(0, 10);
      const safeSession = meta.session_id.replace(/[^a-zA-Z0-9_-]/g, '');
      const safeTab = meta.tab_id.replace(/[^a-zA-Z0-9_-]/g, '');
      const objectKey = `replays/${project.id}/${dateStr}/${safeSession}/${safeTab}_${meta.chunk_index}_${Math.floor(meta.start_client_ts)}.json.gz`;

      const persistPromise = Promise.all([
        storage.blobs.putChunk(objectKey, gzipBytes),
        storage.analytics.insertReplayChunkMeta({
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
        }),
      ]);

      let usedWaitUntil = false;
      try {
        if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
          c.executionCtx.waitUntil(persistPromise);
          usedWaitUntil = true;
        }
      } catch {
        // Standalone Node
      }
      if (!usedWaitUntil) {
        await persistPromise;
      }

      metrics.replayChunksAccepted++;
      metrics.replayBytesTotal += gzipBytes.byteLength;

      return c.json({ accepted: true, object_key: objectKey, byte_size: gzipBytes.byteLength }, 202);
    } finally {
      metrics.requestLatencySumMs += performance.now() - reqStart;
    }
  });

  function invalidateProjectCache(apiKey?: string): void {
    if (apiKey) {
      projectCache.delete(apiKey);
    } else {
      projectCache.clear();
    }
  }

  return { app, metrics, invalidateProjectCache };
}
