import {
  sanitizeUrl,
  truncateString,
  type BatchEnvelope,
  type RawTelemetryEvent,
} from '@prooftrace/protocol';

declare const __PROOFTRACE_NEXTJS_SDK_VERSION__: string | undefined;

export const NEXTJS_SERVER_SDK_NAME = '@prooftrace/sdk-nextjs/server';
export const NEXTJS_SERVER_SDK_VERSION: string =
  typeof __PROOFTRACE_NEXTJS_SDK_VERSION__ === 'string'
    ? __PROOFTRACE_NEXTJS_SDK_VERSION__
    : '0.3.0';

const DEFAULT_INGEST_ENDPOINT = 'https://ingest.prooftrace.dev';

export type HeadersLike =
  | Headers
  | Record<string, string | string[] | undefined>
  | { get(name: string): string | null | undefined };

export interface ServerTrackerConfig {
  /** Defaults to `process.env.PROOFTRACE_API_KEY || process.env.NEXT_PUBLIC_PROOFTRACE_API_KEY`. */
  apiKey?: string;
  /** Defaults to `process.env.PROOFTRACE_INGEST_ENDPOINT || process.env.NEXT_PUBLIC_PROOFTRACE_ENDPOINT || 'https://ingest.prooftrace.dev'`. */
  endpoint?: string;
  /** Defaults to `process.env.PROOFTRACE_RELEASE || process.env.NEXT_PUBLIC_PROOFTRACE_RELEASE`. */
  release?: string;
  /** HTTP request timeout in milliseconds (default 5000). */
  timeoutMs?: number;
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

function resolveEnvConfig(config?: ServerTrackerConfig) {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = (
    config?.apiKey ??
    env?.PROOFTRACE_API_KEY ??
    env?.NEXT_PUBLIC_PROOFTRACE_API_KEY ??
    ''
  ).trim();
  const endpoint = (
    config?.endpoint ??
    env?.PROOFTRACE_INGEST_ENDPOINT ??
    env?.NEXT_PUBLIC_PROOFTRACE_ENDPOINT ??
    DEFAULT_INGEST_ENDPOINT
  )
    .trim()
    .replace(/\/+$/, '');
  const release = (
    config?.release ??
    env?.PROOFTRACE_RELEASE ??
    env?.NEXT_PUBLIC_PROOFTRACE_RELEASE ??
    ''
  ).trim();

  return {
    apiKey,
    endpoint: endpoint || DEFAULT_INGEST_ENDPOINT,
    release,
    timeoutMs: config?.timeoutMs ?? 5_000,
    globalProperties: config?.globalProperties ?? {},
    fetchFn: config?.fetchFn ?? globalThis.fetch,
    debug: config?.debug ?? false,
  };
}

export class ServerTracker {
  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly release: string;
  private readonly timeoutMs: number;
  private readonly globalProperties: Record<string, unknown>;
  private readonly fetchFn: typeof fetch;
  private readonly debug: boolean;
  private seq = 0;

  constructor(config?: ServerTrackerConfig) {
    const resolved = resolveEnvConfig(config);
    this.apiKey = resolved.apiKey;
    this.endpoint = resolved.endpoint;
    this.release = resolved.release;
    this.timeoutMs = resolved.timeoutMs;
    this.globalProperties = { ...resolved.globalProperties };
    this.fetchFn = resolved.fetchFn;
    this.debug = resolved.debug;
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

    const envelope = this.buildEnvelope(events, ctx);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer =
      controller && this.timeoutMs > 0
        ? setTimeout(() => controller.abort(), this.timeoutMs)
        : null;

    try {
      const res = await this.fetchFn(`${this.endpoint}/v1/e`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': this.apiKey,
          ...(readHeader(ctx?.headers, 'user-agent')
            ? { 'User-Agent': readHeader(ctx?.headers, 'user-agent') }
            : {}),
        },
        body: JSON.stringify(envelope),
        signal: controller?.signal,
      });

      if (res.ok || res.status === 202) {
        return { ok: true, status: res.status };
      }
      const errText = await res.text().catch(() => '');
      if (this.debug) {
        // eslint-disable-next-line no-console
        console.debug(`[ProofTrace/server] ingest failed (${res.status}): ${errText}`);
      }
      return { ok: false, status: res.status, error: errText || `HTTP ${res.status}` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.debug) {
        // eslint-disable-next-line no-console
        console.debug(`[ProofTrace/server] ingest network error: ${msg}`);
      }
      return { ok: false, error: msg };
    } finally {
      if (timer) clearTimeout(timer);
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
  };
}
