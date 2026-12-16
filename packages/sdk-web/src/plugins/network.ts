import { sanitizeUrl, truncateString } from '@prooftrace/protocol';
import type { NetworkPluginConfig, TrackerKernel, TrackerPlugin } from '../types.js';

function extractTraceIdFromHeaders(getHeader: (name: string) => string | null): string {
  const traceparent = getHeader('traceparent');
  if (traceparent) {
    // W3C Trace Context: 00-<32-hex-trace-id>-<16-hex-span-id>-<flags>
    const parts = traceparent.split('-');
    if (parts.length >= 2 && parts[1].length >= 16) {
      return parts[1];
    }
  }
  return getHeader('x-trace-id') || getHeader('x-request-id') || '';
}

export class NetworkPlugin implements TrackerPlugin {
  readonly name = 'network';
  private kernel!: TrackerKernel;
  private readonly slowThresholdMs: number;
  private readonly captureAll: boolean;
  private readonly ignoreUrls: Array<string | RegExp>;

  private origFetch: typeof window.fetch | null = null;
  private origXhrOpen: typeof XMLHttpRequest.prototype.open | null = null;
  private origXhrSend: typeof XMLHttpRequest.prototype.send | null = null;

  constructor(config: NetworkPluginConfig = {}) {
    this.slowThresholdMs = config.slowThresholdMs ?? 2_000;
    this.captureAll = config.captureAll ?? false;
    this.ignoreUrls = config.ignoreUrls ?? [];
  }

  setup(kernel: TrackerKernel): void {
    if (typeof window === 'undefined') return;
    this.kernel = kernel;

    this.patchFetch();
    this.patchXhr();
  }

  private shouldIgnore(rawUrl: string): boolean {
    if (!rawUrl) return true;
    const ingestBase = this.kernel.config.endpoint.replace(/\/+$/, '');
    try {
      const resolved = new URL(rawUrl, window.location.origin);
      const ingestUrl = new URL(ingestBase, window.location.origin);
      if (resolved.origin === ingestUrl.origin) {
        const ingestPrefix = ingestUrl.pathname.replace(/\/+$/, '');
        const isTelemetryPath =
          resolved.pathname === `${ingestPrefix}/v1/e` ||
          resolved.pathname === `${ingestPrefix}/v1/r`;
        if (isTelemetryPath) return true;
        // If ingest is hosted on a dedicated separate origin, ignore all requests to it
        if (ingestUrl.origin !== window.location.origin) return true;
      }
    } catch {
      if (ingestBase && (rawUrl.startsWith(`${ingestBase}/v1/e`) || rawUrl.startsWith(`${ingestBase}/v1/r`))) {
        return true;
      }
    }
    for (const pattern of this.ignoreUrls) {
      if (typeof pattern === 'string' && rawUrl.includes(pattern)) return true;
      if (pattern instanceof RegExp && pattern.test(rawUrl)) return true;
    }
    return false;
  }

  private patchFetch(): void {
    if (typeof window.fetch !== 'function') return;
    this.origFetch = window.fetch.bind(window);
    const origFetch = this.origFetch;

    window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (this.shouldIgnore(rawUrl)) {
        return origFetch(input, init);
      }

      const method = (
        init?.method ||
        (typeof input === 'object' && 'method' in input ? input.method : 'GET')
      ).toUpperCase();
      const startTs = Date.now();

      try {
        const res = await origFetch(input, init);
        const durationMs = Date.now() - startTs;
        const traceId = extractTraceIdFromHeaders((n) => res.headers.get(n));

        let errorBody = '';
        if (res.status >= 400) {
          try {
            const cloned = res.clone();
            errorBody = truncateString(await cloned.text(), 512);
          } catch {
            // Opaque/non-readable body
          }
        }

        this.recordRequest({
          method,
          rawUrl,
          status: res.status,
          durationMs,
          traceId,
          errorBody,
        });
        return res;
      } catch (err: unknown) {
        const durationMs = Date.now() - startTs;
        this.recordRequest({
          method,
          rawUrl,
          status: 0,
          durationMs,
          traceId: '',
          errorBody: err instanceof Error ? err.message : 'Network error',
        });
        throw err;
      }
    };
  }

  private patchXhr(): void {
    if (typeof XMLHttpRequest === 'undefined') return;
    this.origXhrOpen = XMLHttpRequest.prototype.open;
    this.origXhrSend = XMLHttpRequest.prototype.send;
    const origOpen = this.origXhrOpen;
    const origSend = this.origXhrSend;
    const plugin = this;

    interface TrackedXhr extends XMLHttpRequest {
      __pt_meta?: { method: string; url: string; startTs: number };
    }

    XMLHttpRequest.prototype.open = function (
      this: TrackedXhr,
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ) {
      this.__pt_meta = {
        method: String(method || 'GET').toUpperCase(),
        url: String(url),
        startTs: 0,
      };
      return (origOpen as (...args: unknown[]) => void).call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function (this: TrackedXhr, body?: Document | XMLHttpRequestBodyInit | null) {
      const meta = this.__pt_meta;
      if (meta && !plugin.shouldIgnore(meta.url)) {
        meta.startTs = Date.now();
        this.addEventListener('loadend', () => {
          const durationMs = Date.now() - meta.startTs;
          const traceId = extractTraceIdFromHeaders((name) => {
            try {
              return this.getResponseHeader(name);
            } catch {
              return null;
            }
          });
          let errorBody = '';
          if (this.status === 0 || this.status >= 400) {
            try {
              errorBody = truncateString(String(this.responseText || ''), 512);
            } catch {
              // Binary responseType
            }
          }
          plugin.recordRequest({
            method: meta.method,
            rawUrl: meta.url,
            status: this.status,
            durationMs,
            traceId,
            errorBody,
          });
        });
      }
      return origSend.call(this, body);
    };
  }

  private recordRequest(info: {
    method: string;
    rawUrl: string;
    status: number;
    durationMs: number;
    traceId: string;
    errorBody: string;
  }): void {
    const absoluteUrl = (() => {
      try {
        return new URL(info.rawUrl, window.location.origin).toString();
      } catch {
        return info.rawUrl;
      }
    })();
    const { url: cleanApiUrl, path: apiPath } = sanitizeUrl(absoluteUrl);
    const { url: pageUrl, path: pagePath } = sanitizeUrl(window.location.href);

    const isError = info.status === 0 || info.status >= 400;
    const isSlow = info.durationMs >= this.slowThresholdMs;

    this.kernel.addBreadcrumb({
      category: 'network',
      message: `${info.method} ${apiPath} -> ${info.status} (${info.durationMs}ms)`,
      data: { status: info.status, traceId: info.traceId },
    });

    if (!isError && !isSlow && !this.captureAll) {
      return;
    }

    const eventName = isError ? '$api_error' : '$api_slow';
    const fingerprint = isError
      ? `net_${info.method}_${info.status}_${apiPath}`
      : `net_slow_${info.method}_${apiPath}`;

    this.kernel.enqueueEvent({
      event_type: '$network',
      event_name: eventName,
      url: pageUrl,
      path: pagePath,
      http_status: info.status,
      net_duration_ms: info.durationMs,
      trace_id: info.traceId,
      error_fingerprint: fingerprint,
      error_message: isError
        ? `${info.method} ${apiPath} failed (${info.status})`
        : `${info.method} ${apiPath} slow (${info.durationMs}ms)`,
      props: {
        method: info.method,
        api_url: cleanApiUrl,
        api_path: apiPath,
        status_code: info.status,
        duration_ms: info.durationMs,
        trace_id: info.traceId,
        ...(info.errorBody ? { error_body: info.errorBody } : {}),
      },
    });
  }

  teardown(): void {
    if (typeof window !== 'undefined' && this.origFetch) {
      window.fetch = this.origFetch;
      this.origFetch = null;
    }
    if (typeof XMLHttpRequest !== 'undefined') {
      if (this.origXhrOpen) {
        XMLHttpRequest.prototype.open = this.origXhrOpen;
        this.origXhrOpen = null;
      }
      if (this.origXhrSend) {
        XMLHttpRequest.prototype.send = this.origXhrSend;
        this.origXhrSend = null;
      }
    }
  }
}
