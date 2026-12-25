import {
  classifySecurityCategory,
  computeSecurityFingerprint,
  defaultSecuritySeverity,
  sanitizeUrl,
  truncateString,
  type BatchEnvelope,
  type RawTelemetryEvent,
  type SecurityCategory,
  type SecurityEventName,
  type SecurityRiskEvaluateRequest,
  type SecurityRiskEvaluateResponse,
  type SecuritySeverity,
} from '@prooftrace/protocol';

declare const __PROOFTRACE_NEXTJS_SDK_VERSION__: string | undefined;

export const NEXTJS_SERVER_SDK_NAME = '@prooftrace/sdk-nextjs/server';
export const NEXTJS_SERVER_SDK_VERSION: string =
  typeof __PROOFTRACE_NEXTJS_SDK_VERSION__ === 'string'
    ? __PROOFTRACE_NEXTJS_SDK_VERSION__
    : '0.3.0';

const DEFAULT_INGEST_ENDPOINT = 'https://ingest.prooftrace.dev';
const CN_INGEST_ENDPOINT = 'https://ingest-cn.prooftrace.dev';
const DEFAULT_SERVER_TIMEOUT_MS = 2_000;
const DEFAULT_SERVER_MAX_IN_FLIGHT = 20;
const DEFAULT_SERVER_FAILURE_THRESHOLD = 3;
const DEFAULT_SERVER_BASE_COOLDOWN_MS = 15_000;
const DEFAULT_SERVER_MAX_COOLDOWN_MS = 120_000;

export interface ServerCircuitBreakerConfig {
  /** Consecutive transient failures before opening the circuit (default 3). */
  failureThreshold?: number;
  /** Initial cooldown in milliseconds after circuit opens (default 15000). */
  baseCooldownMs?: number;
  /** Maximum exponential backoff cooldown in milliseconds (default 120000). */
  maxCooldownMs?: number;
}

export type HeadersLike =
  | Headers
  | Record<string, string | string[] | undefined>
  | { get(name: string): string | null | undefined };

export interface ServerTrackerConfig {
  /** Defaults to `process.env.PROOFTRACE_API_KEY || process.env.NEXT_PUBLIC_PROOFTRACE_API_KEY`. */
  apiKey?: string;
  /** Optional server-only secret key (`sk_*`, defaults to `process.env.PROOFTRACE_SECRET_KEY`) for `server_verified` security events and `evaluateRisk()`. */
  secretKey?: string;
  /** Defaults to `process.env.PROOFTRACE_INGEST_ENDPOINT || process.env.NEXT_PUBLIC_PROOFTRACE_ENDPOINT` or the `region` preset. */
  endpoint?: string;
  /** Preset ingest routing region when `endpoint` is omitted (`'global'` default, or `'cn'` for `https://ingest-cn.prooftrace.dev`). */
  region?: 'global' | 'cn';
  /** Defaults to `process.env.PROOFTRACE_RELEASE || process.env.NEXT_PUBLIC_PROOFTRACE_RELEASE`. */
  release?: string;
  /** HTTP request timeout in milliseconds (default 2000). */
  timeoutMs?: number;
  /** Maximum concurrent in-flight server ingest requests (default 20). */
  maxInFlightRequests?: number;
  /** Circuit breaker configuration to fail open in 0ms during ingest outages. */
  circuitBreaker?: ServerCircuitBreakerConfig;
  /** Default global properties attached to every server event. */
  globalProperties?: Record<string, unknown>;
  /** Optional custom fetch implementation (useful for testing or custom runtimes). */
  fetchFn?: typeof fetch;
  /** Emit debug logs to console.debug on send failures (default false). */
  debug?: boolean;
}

export interface ServerEventContextInput {
  userId?: string;
  anonymousId?: string;
  sessionId?: string;
  tabId?: string;
  headers?: HeadersLike;
  referrer?: string;
}

export interface ServerTrackOptions extends ServerEventContextInput {
  path?: string;
  url?: string;
  traceId?: string;
  props?: Record<string, unknown>;
  clientTs?: number;
}

export interface ServerErrorOptions extends ServerEventContextInput {
  path?: string;
  url?: string;
  traceId?: string;
  routerKind?: string;
  routePath?: string;
  routeType?: string;
  digest?: string;
  props?: Record<string, unknown>;
}

export interface ServerSecurityEventOptions extends ServerEventContextInput {
  eventName: SecurityEventName;
  category?: SecurityCategory;
  severity?: SecuritySeverity;
  title?: string;
  targetHost?: string;
  apiRoute?: string;
  anomalyKind?: string;
  outcome?: 'attempt' | 'success' | 'fail';
  path?: string;
  url?: string;
  traceId?: string;
  props?: Record<string, unknown>;
  clientTs?: number;
}

export interface ServerSendResult {
  ok: boolean;
  status?: number;
  skipped?: boolean;
  error?: string;
}

export interface NextRequestErrorRequest {
  path: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface NextRequestErrorContext {
  routerKind: 'Pages Router' | 'App Router' | string;
  routePath: string;
  routeType: 'render' | 'route' | 'action' | 'middleware' | string;
  renderSource?: string;
  revalidateReason?: string;
  renderType?: string;
}

export type NextRequestErrorHandler = (
  err: unknown,
  request: NextRequestErrorRequest,
  context: NextRequestErrorContext
) => Promise<void>;

function readHeader(headers: HeadersLike | undefined, name: string): string {
  if (!headers) return '';
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return String((headers as { get(n: string): string | null | undefined }).get(name) ?? '').trim();
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (k.toLowerCase() === lower) {
      if (Array.isArray(v)) return (v[0] ?? '').trim();
      return String(v ?? '').trim();
    }
  }
  return '';
}

/**
 * Extracts W3C `traceparent` trace ID or `x-trace-id` / `x-request-id` from incoming Next.js headers.
 */
export function extractTraceIdFromHeaders(headers?: HeadersLike): string {
  const traceparent = readHeader(headers, 'traceparent');
  if (traceparent) {
    const parts = traceparent.split('-');
    if (parts.length >= 2 && parts[1].length >= 16) {
      return parts[1];
    }
  }
  return readHeader(headers, 'x-trace-id') || readHeader(headers, 'x-request-id') || '';
}

function readCookieFromHeaders(headers: HeadersLike | undefined, name: string): string {
  const cookieHeader = readHeader(headers, 'cookie');
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return '';
}

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function generateId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  }
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

function isNextControlFlowDigest(digest: string): boolean {
  return (
    digest.startsWith('NEXT_REDIRECT') ||
    digest === 'NEXT_NOT_FOUND' ||
    digest.startsWith('NEXT_HTTP_ERROR_FALLBACK;')
  );
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function parseRetryAfterMs(headerVal: string | null | undefined): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

function readResponseHeader(res: Response, name: string): string | null {
  try {
    return typeof res.headers?.get === 'function' ? res.headers.get(name) : null;
  } catch {
    return null;
  }
}

function resolveEnvConfig(config?: ServerTrackerConfig) {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = (
    config?.apiKey ??
    env?.PROOFTRACE_API_KEY ??
    env?.NEXT_PUBLIC_PROOFTRACE_API_KEY ??
    ''
  ).trim();
  const secretKey = (config?.secretKey ?? env?.PROOFTRACE_SECRET_KEY ?? '').trim();
  const rawRegion = (
    config?.region ??
    env?.PROOFTRACE_REGION ??
    env?.NEXT_PUBLIC_PROOFTRACE_REGION ??
    'global'
  )
    .trim()
    .toLowerCase();
  const regionDefaultEndpoint = rawRegion === 'cn' ? CN_INGEST_ENDPOINT : DEFAULT_INGEST_ENDPOINT;
  const endpoint = (
    config?.endpoint ??
    env?.PROOFTRACE_INGEST_ENDPOINT ??
    env?.NEXT_PUBLIC_PROOFTRACE_ENDPOINT ??
    regionDefaultEndpoint
  )
    .trim()
    .replace(/\/+$/, '');
  const release = (
    config?.release ??
    env?.PROOFTRACE_RELEASE ??
    env?.NEXT_PUBLIC_PROOFTRACE_RELEASE ??
    ''
  ).trim();

  const baseCooldownMs = Math.max(
    0,
    config?.circuitBreaker?.baseCooldownMs ?? DEFAULT_SERVER_BASE_COOLDOWN_MS
  );
  const maxCooldownMs = Math.max(
    baseCooldownMs,
    config?.circuitBreaker?.maxCooldownMs ?? DEFAULT_SERVER_MAX_COOLDOWN_MS
  );

  return {
    apiKey,
    secretKey,
    endpoint: endpoint || DEFAULT_INGEST_ENDPOINT,
    release,
    timeoutMs:
      config?.timeoutMs !== undefined ? Math.max(0, config.timeoutMs) : DEFAULT_SERVER_TIMEOUT_MS,
    maxInFlightRequests: Math.max(
      1,
      config?.maxInFlightRequests ?? DEFAULT_SERVER_MAX_IN_FLIGHT
    ),
    failureThreshold: Math.max(
      1,
      config?.circuitBreaker?.failureThreshold ?? DEFAULT_SERVER_FAILURE_THRESHOLD
    ),
    baseCooldownMs,
    maxCooldownMs,
    globalProperties: config?.globalProperties ?? {},
    fetchFn: config?.fetchFn ?? globalThis.fetch,
    debug: config?.debug ?? false,
  };
}

interface ServerRequestSlot {
  isHalfOpenProbe: boolean;
}

type ServerRequestOutcome = 'success' | 'transient_failure' | 'non_retriable';

export class ServerTracker {
  private readonly apiKey: string;
  private readonly secretKey: string;
  private readonly endpoint: string;
  private readonly release: string;
  private readonly timeoutMs: number;
  private readonly maxInFlightRequests: number;
  private readonly failureThreshold: number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly globalProperties: Record<string, unknown>;
  private readonly fetchFn: typeof fetch | undefined;
  private readonly debug: boolean;
  private seq = 0;
  private activeRequests = 0;
  private consecutiveFailures = 0;
  private openTrips = 0;
  private circuitOpenUntilTs = 0;
  private halfOpenProbeInFlight = false;

  constructor(config?: ServerTrackerConfig) {
    const resolved = resolveEnvConfig(config);
    this.apiKey = resolved.apiKey;
    this.secretKey = resolved.secretKey;
    this.endpoint = resolved.endpoint;
    this.release = resolved.release;
    this.timeoutMs = resolved.timeoutMs;
    this.maxInFlightRequests = resolved.maxInFlightRequests;
    this.failureThreshold = resolved.failureThreshold;
    this.baseCooldownMs = resolved.baseCooldownMs;
    this.maxCooldownMs = resolved.maxCooldownMs;
    this.globalProperties = { ...resolved.globalProperties };
    this.fetchFn = resolved.fetchFn;
    this.debug = resolved.debug;
  }

  isCircuitOpen(now = Date.now()): boolean {
    if (this.circuitOpenUntilTs === 0) return false;
    if (now < this.circuitOpenUntilTs) return true;
    return this.halfOpenProbeInFlight;
  }

  private acquireSlot(): ServerRequestSlot | null {
    const now = Date.now();
    if (this.isCircuitOpen(now)) return null;
    if (this.activeRequests >= this.maxInFlightRequests) return null;
    const isHalfOpenProbe = this.circuitOpenUntilTs > 0;
    if (isHalfOpenProbe) {
      this.halfOpenProbeInFlight = true;
    }
    this.activeRequests += 1;
    return { isHalfOpenProbe };
  }

  private releaseSlot(
    slot: ServerRequestSlot,
    outcome: ServerRequestOutcome,
    retryAfterMs: number | null = null
  ): void {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    if (slot.isHalfOpenProbe) {
      this.halfOpenProbeInFlight = false;
    }

    if (outcome === 'success' || outcome === 'non_retriable') {
      this.consecutiveFailures = 0;
      this.openTrips = 0;
      this.circuitOpenUntilTs = 0;
      return;
    }

    this.consecutiveFailures += 1;
    if (slot.isHalfOpenProbe || this.consecutiveFailures >= this.failureThreshold) {
      this.openTrips += 1;
      const expBackoff = Math.min(
        this.maxCooldownMs,
        this.baseCooldownMs * 2 ** Math.min(this.openTrips - 1, 10)
      );
      const cooldownMs =
        retryAfterMs !== null
          ? Math.min(this.maxCooldownMs, Math.max(expBackoff, retryAfterMs))
          : expBackoff;
      this.circuitOpenUntilTs = Date.now() + cooldownMs;
    }
  }

  private nextSeq(): number {
    this.seq = (this.seq + 1) % 2_147_483_000;
    return this.seq;
  }

  private buildEnvelope(
    events: RawTelemetryEvent[],
    ctx?: ServerEventContextInput
  ): BatchEnvelope {
    const userId = ctx?.userId?.trim().slice(0, 128) || '';
    const cookieAnonId = readCookieFromHeaders(ctx?.headers, '_pt_anon_id').trim().slice(0, 128);
    const cookieSessionId = readCookieFromHeaders(ctx?.headers, '_pt_session_id').trim().slice(0, 128);
    const anonymousId =
      ctx?.anonymousId?.trim().slice(0, 128) ||
      cookieAnonId ||
      (userId ? `srv_${fnv1aHex(userId)}` : generateId('srv_anon'));
    const sessionId =
      ctx?.sessionId?.trim().slice(0, 128) ||
      cookieSessionId ||
      generateId('srv_sess');
    const referrer = ctx?.referrer ?? readHeader(ctx?.headers, 'referer');

    return {
      api_key: this.apiKey,
      sdk: {
        name: NEXTJS_SERVER_SDK_NAME,
        version: NEXTJS_SERVER_SDK_VERSION,
      },
      sent_at: Date.now(),
      context: {
        anonymous_id: anonymousId,
        user_id: userId,
        session_id: sessionId,
        tab_id: ctx?.tabId?.trim().slice(0, 64) || 'server',
        release: this.release,
        referrer: referrer ? truncateString(sanitizeUrl(referrer).url, 2048) : '',
      },
      events,
    };
  }

  async sendBatch(
    events: RawTelemetryEvent[],
    ctx?: ServerEventContextInput
  ): Promise<ServerSendResult> {
    if (!this.apiKey) {
      return { ok: false, skipped: true, error: 'Missing ProofTrace apiKey' };
    }
    if (events.length === 0) {
      return { ok: true, skipped: true };
    }
    if (typeof this.fetchFn !== 'function') {
      return { ok: false, skipped: true, error: 'fetch is unavailable' };
    }

    let bodyStr: string;
    try {
      const envelope = this.buildEnvelope(events, ctx);
      bodyStr = JSON.stringify(envelope);
    } catch (err) {
      return {
        ok: false,
        skipped: true,
        error: err instanceof Error ? err.message : 'Failed to serialize event batch',
      };
    }

    const slot = this.acquireSlot();
    if (!slot) {
      return {
        ok: false,
        skipped: true,
        error: this.isCircuitOpen()
          ? 'ProofTrace ingest circuit open'
          : 'ProofTrace max in-flight requests reached',
      };
    }

    const controller =
      this.timeoutMs > 0 && typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    let outcome: ServerRequestOutcome = 'transient_failure';
    let retryAfterMs: number | null = null;

    const workPromise = (async (): Promise<ServerSendResult> => {
      const res = await this.fetchFn!(`${this.endpoint}/v1/e`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': this.apiKey,
          ...(this.secretKey ? { 'X-Secret-Key': this.secretKey } : {}),
          ...(readHeader(ctx?.headers, 'user-agent')
            ? { 'User-Agent': readHeader(ctx?.headers, 'user-agent') }
            : {}),
        },
        body: bodyStr,
        signal: controller?.signal,
      });

      if (res.ok || res.status === 202) {
        outcome = 'success';
        return { ok: true, status: res.status };
      }

      const errText = await res.text().catch(() => '');
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        outcome = 'non_retriable';
      } else {
        outcome = 'transient_failure';
        retryAfterMs = parseRetryAfterMs(readResponseHeader(res, 'retry-after'));
      }
      if (this.debug) {
        // eslint-disable-next-line no-console
        console.debug(`[ProofTrace/server] ingest failed (${res.status}): ${errText}`);
      }
      return { ok: false, status: res.status, error: errText || `HTTP ${res.status}` };
    })();

    try {
      if (this.timeoutMs > 0) {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (settled) return;
            try {
              controller?.abort();
            } catch {
              // Ignore abort errors
            }
            reject(new Error(`ProofTrace server ingest timed out after ${this.timeoutMs}ms`));
          }, this.timeoutMs);
        });
        const result = await Promise.race([workPromise, timeoutPromise]);
        settled = true;
        return result;
      }

      const result = await workPromise;
      settled = true;
      return result;
    } catch (err) {
      settled = true;
      outcome = 'transient_failure';
      void workPromise.catch(() => {});
      const msg = err instanceof Error ? err.message : String(err);
      if (this.debug) {
        // eslint-disable-next-line no-console
        console.debug(`[ProofTrace/server] ingest network error: ${msg}`);
      }
      return { ok: false, error: msg };
    } finally {
      if (timer !== null) clearTimeout(timer);
      this.releaseSlot(slot, outcome, retryAfterMs);
    }
  }

  /**
   * Reports a custom server-side business event from Next.js Server Actions, Route Handlers, or Webhooks.
   */
  async track(eventName: string, options: ServerTrackOptions = {}): Promise<ServerSendResult> {
    const cleanName = eventName.trim().slice(0, 128);
    if (!cleanName) {
      return { ok: false, skipped: true, error: 'Empty event name' };
    }

    const now = options.clientTs ?? Date.now();
    const cleanedUrl = options.url ? sanitizeUrl(options.url) : null;
    const cleanedPath = options.path ? sanitizeUrl(options.path).path : '';
    const path = cleanedPath || cleanedUrl?.path || '/';
    const traceId = options.traceId?.trim() || extractTraceIdFromHeaders(options.headers) || undefined;

    const event: RawTelemetryEvent = {
      event_id: generateUuid(),
      seq_id: this.nextSeq(),
      event_type: 'custom',
      event_name: cleanName,
      client_ts: now,
      url: cleanedUrl?.url ?? path,
      path,
      trace_id: traceId,
      props: {
        runtime: 'nextjs_server',
        ...this.globalProperties,
        ...(options.props ?? {}),
      },
    };

    return this.sendBatch([event], options);
  }

  /**
   * Emits a server-side `$identify` event linking an `anonymousId` to a canonical authenticated `userId`.
   */
  async identify(
    userId: string,
    anonymousId: string,
    traits?: Record<string, unknown>,
    options?: Omit<ServerEventContextInput, 'userId' | 'anonymousId'> & { path?: string; url?: string }
  ): Promise<ServerSendResult> {
    const cleanUserId = userId.trim();
    const cleanAnonId = anonymousId.trim();
    if (!cleanUserId || !cleanAnonId) {
      return { ok: false, skipped: true, error: 'userId and anonymousId are required' };
    }

    const now = Date.now();
    const cleanedUrl = options?.url ? sanitizeUrl(options.url) : null;
    const path = options?.path?.trim() || cleanedUrl?.path || '/';

    const event: RawTelemetryEvent = {
      event_id: generateUuid(),
      seq_id: this.nextSeq(),
      event_type: '$identify',
      event_name: '$identify',
      client_ts: now,
      url: cleanedUrl?.url ?? path,
      path,
      props: {
        identified_user_id: cleanUserId,
        runtime: 'nextjs_server',
        ...this.globalProperties,
        ...(traits ?? {}),
      },
    };

    return this.sendBatch([event], {
      ...options,
      userId: cleanUserId,
      anonymousId: cleanAnonId,
    });
  }

  /**
   * Reports a caught server-side error (SSR render, Route Handler, Server Action, or `onRequestError`).
   */
  async captureError(
    error: unknown,
    options: ServerErrorOptions = {}
  ): Promise<ServerSendResult> {
    const errObj = error instanceof Error ? error : new Error(String(error));
    const errName = errObj.name || 'Error';
    const message = errObj.message || 'Server error';
    const stack = errObj.stack || '';
    const topFrame = stack.split('\n')[1]?.trim() ?? options.routePath ?? options.path ?? '';
    const fingerprint = `srv_err_${fnv1aHex(`${errName}|${message}|${topFrame}`)}`;

    const digest =
      options.digest ??
      (typeof error === 'object' && error !== null && 'digest' in error
        ? String((error as { digest?: unknown }).digest ?? '')
        : '');
    if (digest && isNextControlFlowDigest(digest)) {
      return { ok: true, skipped: true };
    }

    const now = Date.now();
    const cleanedUrl = options.url ? sanitizeUrl(options.url) : null;
    const cleanedPath = options.path ? sanitizeUrl(options.path).path : '';
    const path = options.routePath?.trim() || cleanedPath || cleanedUrl?.path || '/';
    const traceId = options.traceId?.trim() || extractTraceIdFromHeaders(options.headers) || undefined;

    const event: RawTelemetryEvent = {
      event_id: generateUuid(),
      seq_id: this.nextSeq(),
      event_type: '$error',
      event_name: '$server_error',
      client_ts: now,
      url: cleanedUrl?.url ?? path,
      path,
      trace_id: traceId,
      error_fingerprint: fingerprint,
      error_message: truncateString(`${errName}: ${message}`, 1024),
      props: {
        runtime: 'nextjs_server',
        error_name: errName,
        stack: truncateString(stack, 1800),
        ...(options.routerKind ? { router_kind: options.routerKind } : {}),
        ...(options.routePath ? { route_path: options.routePath } : {}),
        ...(options.routeType ? { route_type: options.routeType } : {}),
        ...(digest ? { digest } : {}),
        ...this.globalProperties,
        ...(options.props ?? {}),
      },
    };

    return this.sendBatch([event], options);
  }

  /**
   * Reports a trusted server-side `$security` event (login/MFA outcome, permission change,
   * sensitive export, API abuse). Automatically upgraded to `server_verified` when `secretKey` (`sk_*`) is set.
   */
  async trackSecurityEvent(options: ServerSecurityEventOptions): Promise<ServerSendResult> {
    const now = options.clientTs ?? Date.now();
    const cleanedUrl = options.url ? sanitizeUrl(options.url) : null;
    const cleanedPath = options.path ? sanitizeUrl(options.path).path : '';
    const path = cleanedPath || cleanedUrl?.path || '/';
    const traceId = options.traceId?.trim() || extractTraceIdFromHeaders(options.headers) || undefined;
    const category = options.category ?? classifySecurityCategory(options.eventName);
    const severity = options.severity ?? defaultSecuritySeverity(options.eventName);
    const fingerprint = computeSecurityFingerprint({
      eventName: options.eventName,
      category,
      targetHost: options.targetHost,
      apiRoute: options.apiRoute,
      anomalyKind: options.anomalyKind,
      urlPath: path,
    });

    const event: RawTelemetryEvent = {
      event_id: generateUuid(),
      seq_id: this.nextSeq(),
      event_type: '$security',
      event_name: options.eventName,
      client_ts: now,
      url: cleanedUrl?.url ?? path,
      path,
      trace_id: traceId,
      props: {
        runtime: 'nextjs_server',
        sec_category: category,
        sec_severity: severity,
        sec_fingerprint: fingerprint,
        ...(options.title ? { sec_title: truncateString(options.title, 256) } : {}),
        ...(options.targetHost ? { sec_target_host: options.targetHost } : {}),
        ...(options.apiRoute ? { api_route: options.apiRoute } : {}),
        ...(options.anomalyKind ? { anomaly_kind: options.anomalyKind } : {}),
        ...(options.outcome ? { outcome: options.outcome } : {}),
        ...this.globalProperties,
        ...(options.props ?? {}),
      },
    };

    return this.sendBatch([event], options);
  }

  /**
   * Calls ProofTrace real-time risk evaluation (`POST /v1/risk/evaluate`) using `secretKey` (`sk_*`).
   * Strictly **Fail-Open**: times out rapidly (default `300ms`) and returns `{ action: 'allow', degraded: true }`
   * on network/circuit failures so business login/checkout paths are never blocked by telemetry outages.
   */
  async evaluateRisk(
    req: SecurityRiskEvaluateRequest,
    options?: { headers?: HeadersLike; timeoutMs?: number }
  ): Promise<SecurityRiskEvaluateResponse> {
    const failOpen = (): SecurityRiskEvaluateResponse => ({
      project_id: '',
      risk_score: 0,
      risk_level: 'low',
      action: 'allow',
      dry_run_actions: [],
      matched_rules: [],
      directive: { risk_score: 0, risk_level: 'low', action: 'allow', ttl_sec: 30 },
      evaluated_at: new Date().toISOString(),
      degraded: true,
    });

    if (!this.secretKey || typeof this.fetchFn !== 'function') {
      return failOpen();
    }
    const slot = this.acquireSlot();
    if (!slot) {
      return failOpen();
    }

    const timeoutMs = Math.max(50, options?.timeoutMs ?? Math.min(300, this.timeoutMs || 300));
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let outcome: ServerRequestOutcome = 'transient_failure';

    const cookieAnonId = readCookieFromHeaders(options?.headers, '_pt_anon_id').trim();
    const cookieSessionId = readCookieFromHeaders(options?.headers, '_pt_session_id').trim();
    const traceId = req.trace_id || extractTraceIdFromHeaders(options?.headers) || undefined;
    const payload: SecurityRiskEvaluateRequest = {
      ...req,
      anonymous_id: req.anonymous_id || cookieAnonId || undefined,
      session_id: req.session_id || cookieSessionId || undefined,
      trace_id: traceId,
      user_agent: req.user_agent || readHeader(options?.headers, 'user-agent') || undefined,
    };

    try {
      const fetchPromise = this.fetchFn(`${this.endpoint}/v1/risk/evaluate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Secret-Key': this.secretKey,
        },
        body: JSON.stringify(payload),
        signal: controller?.signal,
      });

      const res = await Promise.race([
        fetchPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            try {
              controller?.abort();
            } catch {
              // Ignore
            }
            reject(new Error(`Risk evaluation timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);

      if (res.ok) {
        outcome = 'success';
        return (await res.json()) as SecurityRiskEvaluateResponse;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        outcome = 'non_retriable';
      }
      return failOpen();
    } catch {
      outcome = 'transient_failure';
      return failOpen();
    } finally {
      if (timer !== null) clearTimeout(timer);
      this.releaseSlot(slot, outcome, null);
    }
  }
}

export function createServerTracker(config?: ServerTrackerConfig): ServerTracker {
  return new ServerTracker(config);
}

let defaultServerTracker: ServerTracker | null = null;

/**
 * Convenience helper for one-line server event reporting using environment variables
 * (`PROOFTRACE_API_KEY` or `NEXT_PUBLIC_PROOFTRACE_API_KEY`).
 */
export async function trackServerEvent(
  eventName: string,
  options?: ServerTrackOptions
): Promise<ServerSendResult> {
  if (!defaultServerTracker) {
    defaultServerTracker = new ServerTracker();
  }
  return defaultServerTracker.track(eventName, options);
}

/**
 * Drop-in Next.js 15+ `instrumentation.ts` `onRequestError` handler.
 *
 * ```ts
 * // instrumentation.ts
 * import { createNextRequestErrorHandler } from '@prooftrace/sdk-nextjs/server';
 * export const onRequestError = createNextRequestErrorHandler();
 * ```
 */
export function createNextRequestErrorHandler(
  config?: ServerTrackerConfig
): NextRequestErrorHandler {
  const tracker = new ServerTracker(config);

  return async (err, request, context) => {
    try {
      await tracker.captureError(err, {
        path: request.path,
        url: request.path,
        headers: request.headers,
        routerKind: context.routerKind,
        routePath: context.routePath,
        routeType: context.routeType,
        props: {
          http_method: request.method,
          ...(context.renderSource ? { render_source: context.renderSource } : {}),
          ...(context.renderType ? { render_type: context.renderType } : {}),
        },
      });
    } catch {
      // Never allow telemetry errors to propagate out of Next.js instrumentation hooks
    }
  };
}
