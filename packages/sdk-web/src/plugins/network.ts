import { normalizeApiRoute, sanitizeUrl, truncateString } from '@prooftrace/protocol';
import type {
  JsonErrorInspectionResult,
  NetworkPluginConfig,
  TrackerKernel,
  TrackerPlugin,
} from '../types.js';
import {
  matchesIgnoreUrlPattern,
  resolveNetworkIgnorePatterns,
} from './network-ignore-presets.js';

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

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
  private readonly localHealthSampleRate?: number;
  private remoteHealthSampleRate?: number;
  private readonly normalizeEndpoint?: NetworkPluginConfig['normalizeEndpoint'];
  private readonly captureMutations: boolean;
  private readonly inspectJsonError?: NetworkPluginConfig['inspectJsonError'];
  private readonly presetIgnoreUrls: RegExp[];
  private ignoreUrls: Array<string | RegExp>;
  private remoteIgnoreUrls: string[] = [];

  private origFetch: typeof window.fetch | null = null;
  private patchedFetch: typeof window.fetch | null = null;
  private origXhrOpen: typeof XMLHttpRequest.prototype.open | null = null;
  private patchedXhrOpen: typeof XMLHttpRequest.prototype.open | null = null;
  private origXhrSend: typeof XMLHttpRequest.prototype.send | null = null;
  private patchedXhrSend: typeof XMLHttpRequest.prototype.send | null = null;
  private readonly pendingInspections = new Set<Promise<void>>();

  private trackInspection(task: Promise<void>): void {
    this.pendingInspections.add(task);
    void task.finally(() => {
      this.pendingInspections.delete(task);
    });
  }

  hasPendingInspections(): boolean {
    return this.pendingInspections.size > 0;
  }

  async onFlush(useBeacon = false): Promise<void> {
    if (this.pendingInspections.size === 0) return;
    await Promise.race([
      Promise.all(Array.from(this.pendingInspections)),
      new Promise<void>((resolve) => setTimeout(resolve, useBeacon ? 50 : 250)),
    ]);
  }

  constructor(config: NetworkPluginConfig = {}) {
    this.slowThresholdMs = config.slowThresholdMs ?? 2_000;
    this.captureAll = config.captureAll ?? false;
    this.localHealthSampleRate =
      typeof config.healthSampleRate === 'number' && Number.isFinite(config.healthSampleRate)
        ? Math.min(1, Math.max(0, config.healthSampleRate))
        : undefined;
    this.normalizeEndpoint = config.normalizeEndpoint;
    this.captureMutations = config.captureMutations ?? false;
    this.inspectJsonError = config.inspectJsonError;
    this.presetIgnoreUrls = resolveNetworkIgnorePatterns(config.ignoreDefaultAnalytics ?? true);
    this.ignoreUrls = [...(config.ignoreUrls ?? [])];
  }

  setRemoteHealthSampleRate(rate?: number): void {
    if (typeof rate === 'number' && Number.isFinite(rate)) {
      this.remoteHealthSampleRate = Math.min(1, Math.max(0, rate));
    }
  }

  setRemoteIgnoreUrls(patterns?: string[]): void {
    this.remoteIgnoreUrls = Array.isArray(patterns)
      ? patterns.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : [];
  }

  setIgnoreUrls(patterns: Array<string | RegExp>): void {
    this.ignoreUrls = [...patterns];
  }

  addIgnoreUrls(patterns: Array<string | RegExp>): void {
    if (patterns.length === 0) return;
    this.ignoreUrls = [...this.ignoreUrls, ...patterns];
  }

  private getEffectiveHealthSampleRate(): number {
    if (this.localHealthSampleRate !== undefined) return this.localHealthSampleRate;
    if (this.remoteHealthSampleRate !== undefined) return this.remoteHealthSampleRate;
    return this.captureAll ? 1 : 0;
  }

  setup(kernel: TrackerKernel): void {
    if (typeof window === 'undefined') return;
    this.kernel = kernel;

    this.patchFetch();
    this.patchXhr();
  }

  private shouldIgnore(rawUrl: string): boolean {
    if (!rawUrl) return true;
    const ingestBases = [
      this.kernel.config.endpoint,
      ...(this.kernel.config.fallbackEndpoints ?? []),
    ]
      .map((ep) => ep?.trim().replace(/\/+$/, ''))
      .filter((ep): ep is string => Boolean(ep));

    let resolvedUrl: URL | null = null;
    try {
      resolvedUrl = new URL(rawUrl, window.location.origin);
    } catch {
      resolvedUrl = null;
    }

    for (const ingestBase of ingestBases) {
      try {
        const resolved = resolvedUrl ?? new URL(rawUrl, window.location.origin);
        const ingestUrl = new URL(ingestBase, window.location.origin);
        if (resolved.origin === ingestUrl.origin) {
          const ingestPrefix = ingestUrl.pathname.replace(/\/+$/, '');
          const isTelemetryPath =
            resolved.pathname === `${ingestPrefix}/v1/e` ||
            resolved.pathname === `${ingestPrefix}/v1/r` ||
            resolved.pathname === `${ingestPrefix}/v1/config`;
          if (isTelemetryPath) return true;
          // If ingest is hosted on a dedicated separate origin, ignore all requests to it
          if (ingestUrl.origin !== window.location.origin) return true;
        }
      } catch {
        if (
          rawUrl.startsWith(`${ingestBase}/v1/e`) ||
          rawUrl.startsWith(`${ingestBase}/v1/r`) ||
          rawUrl.startsWith(`${ingestBase}/v1/config`)
        ) {
          return true;
        }
      }
    }

    const resolvedHref = resolvedUrl ? resolvedUrl.href : rawUrl;
    const resolvedHostname = resolvedUrl ? resolvedUrl.hostname : '';

    for (const pattern of this.presetIgnoreUrls) {
      if (matchesIgnoreUrlPattern(pattern, rawUrl, resolvedHref, resolvedHostname)) return true;
    }
    for (const pattern of this.ignoreUrls) {
      if (matchesIgnoreUrlPattern(pattern, rawUrl, resolvedHref, resolvedHostname)) return true;
    }
    for (const pattern of this.remoteIgnoreUrls) {
      if (matchesIgnoreUrlPattern(pattern, rawUrl, resolvedHref, resolvedHostname)) return true;
    }
    return false;
  }

  private patchFetch(): void {
    if (typeof window.fetch !== 'function') return;
    const rawOrigFetch = window.fetch;
    this.origFetch = rawOrigFetch;
    const origFetch = rawOrigFetch.bind(window);

    const wrappedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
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
        const durationMs = Math.min(3_600_000, Math.max(0, Date.now() - startTs));
        const traceId = extractTraceIdFromHeaders((n) => res.headers.get(n));
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        const isStreaming =
          contentType.includes('text/event-stream') ||
          contentType.includes('application/x-ndjson') ||
          contentType.includes('application/stream+json');

        // Inspect response bodies asynchronously on a clone so we NEVER block returning `res`
        // to the application or hang streaming/SSE responses.
        if (res.status >= 400 && !isStreaming) {
          let cloned: Response | null = null;
          try {
            cloned = res.clone();
          } catch {
            cloned = null;
          }
          if (cloned) {
            this.trackInspection(
              cloned
                .text()
                .then((txt) => truncateString(txt, 512))
                .catch(() => '')
                .then((errorBody) => {
                  this.recordRequest({
                    method,
                    rawUrl,
                    status: res.status,
                    durationMs,
                    traceId,
                    errorBody,
                    jsonBizError: null,
                  });
                })
            );
          } else {
            this.recordRequest({
              method,
              rawUrl,
              status: res.status,
              durationMs,
              traceId,
              errorBody: '',
              jsonBizError: null,
            });
          }
        } else if (this.inspectJsonError && contentType.includes('application/json') && !isStreaming) {
          let cloned: Response | null = null;
          try {
            cloned = res.clone();
          } catch {
            cloned = null;
          }
          if (cloned) {
            this.trackInspection(
              cloned
                .json()
                .then((body) => {
                  const absoluteUrl = new URL(rawUrl, window.location.origin).toString();
                  const { url: cleanUrl, path: apiPath } = sanitizeUrl(absoluteUrl);
                  const inspected = this.inspectJsonError?.(body, {
                    method,
                    url: cleanUrl,
                    path: apiPath,
                    status: res.status,
                  });
                  return inspected?.isError ? inspected : null;
                })
                .catch(() => null)
                .then((jsonBizError) => {
                  this.recordRequest({
                    method,
                    rawUrl,
                    status: res.status,
                    durationMs,
                    traceId,
                    errorBody: '',
                    jsonBizError,
                  });
                })
            );
          } else {
            this.recordRequest({
              method,
              rawUrl,
              status: res.status,
              durationMs,
              traceId,
              errorBody: '',
              jsonBizError: null,
            });
          }
        } else {
          this.recordRequest({
            method,
            rawUrl,
            status: res.status,
            durationMs,
            traceId,
            errorBody: '',
            jsonBizError: null,
          });
        }

        return res;
      } catch (err: unknown) {
        // Ignore intentional request cancellations (AbortController / React Query route switches)
        const isAbort =
          init?.signal?.aborted ||
          (err instanceof Error && err.name === 'AbortError') ||
          (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError');
        if (!isAbort) {
          const durationMs = Math.min(3_600_000, Math.max(0, Date.now() - startTs));
          this.recordRequest({
            method,
            rawUrl,
            status: 0,
            durationMs,
            traceId: '',
            errorBody: err instanceof Error ? err.message : 'Network error',
            jsonBizError: null,
          });
        }
        throw err;
      }
    };
    this.patchedFetch = wrappedFetch;
    window.fetch = wrappedFetch;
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

    const wrappedOpen = function (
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
    this.patchedXhrOpen = wrappedOpen as typeof XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = this.patchedXhrOpen;

    const wrappedSend = function (
      this: TrackedXhr,
      body?: Document | XMLHttpRequestBodyInit | null
    ) {
      const meta = this.__pt_meta;
      if (meta && !plugin.shouldIgnore(meta.url)) {
        meta.startTs = Date.now();
        let wasAborted = false;
        this.addEventListener(
          'abort',
          () => {
            wasAborted = true;
          },
          { once: true }
        );
        this.addEventListener(
          'loadend',
          () => {
            if (wasAborted) return;
            const durationMs = Math.min(3_600_000, Math.max(0, Date.now() - meta.startTs));
            const traceId = extractTraceIdFromHeaders((name) => {
              try {
                return this.getResponseHeader(name);
              } catch {
                return null;
              }
            });
            let errorBody = '';
            let jsonBizError: JsonErrorInspectionResult | null = null;
            if (this.status === 0 || this.status >= 400) {
              try {
                const rawText =
                  this.responseType === '' || this.responseType === 'text'
                    ? String(this.responseText || '')
                    : this.responseType === 'json' && this.response !== null
                      ? JSON.stringify(this.response)
                      : '';
                errorBody = truncateString(rawText, 512);
              } catch {
                // Binary responseType
              }
            } else if (plugin.inspectJsonError) {
              try {
                const ct = this.getResponseHeader('content-type') || '';
                if (ct.includes('application/json')) {
                  const parsed =
                    this.responseType === 'json'
                      ? this.response
                      : (this.responseType === '' || this.responseType === 'text') && this.responseText
                        ? JSON.parse(this.responseText)
                        : null;
                  if (parsed !== null && parsed !== undefined) {
                    const absoluteUrl = new URL(meta.url, window.location.origin).toString();
                    const { url: cleanUrl, path: apiPath } = sanitizeUrl(absoluteUrl);
                    const inspected = plugin.inspectJsonError(parsed, {
                      method: meta.method,
                      url: cleanUrl,
                      path: apiPath,
                      status: this.status,
                    });
                    if (inspected?.isError) jsonBizError = inspected;
                  }
                }
              } catch {
                // Ignore non-JSON
              }
            }
            plugin.recordRequest({
              method: meta.method,
              rawUrl: meta.url,
              status: this.status,
              durationMs,
              traceId,
              errorBody,
              jsonBizError,
            });
          },
          { once: true }
        );
      }
      return origSend.call(this, body);
    };
    this.patchedXhrSend = wrappedSend;
    XMLHttpRequest.prototype.send = wrappedSend;
  }

  private recordRequest(info: {
    method: string;
    rawUrl: string;
    status: number;
    durationMs: number;
    traceId: string;
    errorBody: string;
    jsonBizError: JsonErrorInspectionResult | null;
  }): void {
    const absoluteUrl = (() => {
      try {
        return new URL(info.rawUrl, window.location.origin).toString();
      } catch {
        return info.rawUrl;
      }
    })();
    const { url: cleanApiUrl, path: apiPath } = sanitizeUrl(absoluteUrl);
    const defaultRoute = normalizeApiRoute(apiPath);
    let apiRoute = defaultRoute;
    if (this.normalizeEndpoint) {
      try {
        const customRoute = this.normalizeEndpoint({
          method: info.method,
          url: cleanApiUrl,
          path: apiPath,
          defaultRoute,
        });
        if (typeof customRoute === 'string' && customRoute.trim()) {
          apiRoute = truncateString(customRoute.trim(), 256);
        }
      } catch {
        apiRoute = defaultRoute;
      }
    }
    const { url: pageUrl, path: rawPagePath } = sanitizeUrl(window.location.href);
    const pagePath = this.kernel.getCurrentModuleContext()?.normalized_path || rawPagePath;

    const isHttpError = info.status === 0 || info.status >= 400;
    const isBizError = Boolean(info.jsonBizError?.isError);
    const isSlow = info.durationMs >= this.slowThresholdMs;
    const isMutation = MUTATION_METHODS.has(info.method);

    this.kernel.addBreadcrumb({
      category: 'network',
      message: `${info.method} ${apiPath} -> ${info.status}${isBizError ? ` (biz_err:${info.jsonBizError?.code ?? 'err'})` : ''} (${info.durationMs}ms)`,
      data: { status: info.status, traceId: info.traceId, apiRoute },
    });

    // Emit structured $api_action for mutations (when enabled) or HTTP-200 business errors
    if ((this.captureMutations && isMutation) || isBizError) {
      const bizSuccess = !isHttpError && !isBizError;
      this.kernel.enqueueEvent({
        event_type: 'custom',
        event_name: '$api_action',
        url: pageUrl,
        path: pagePath,
        http_status: info.status,
        net_duration_ms: info.durationMs,
        trace_id: info.traceId,
        error_message: !bizSuccess
          ? truncateString(
              info.jsonBizError?.message ||
                (isHttpError ? `${info.method} ${apiPath} failed (${info.status})` : ''),
              512
            )
          : undefined,
        props: {
          method: info.method,
          api_url: cleanApiUrl,
          api_path: apiPath,
          api_route: apiRoute,
          is_mutation: isMutation,
          biz_success: bizSuccess,
          category: isMutation ? 'write' : 'read',
          duration_ms: info.durationMs,
          status_code: info.status,
          ...(info.jsonBizError?.code !== undefined
            ? { biz_error_code: String(info.jsonBizError.code) }
            : {}),
          ...(info.jsonBizError?.message
            ? { biz_error_message: truncateString(info.jsonBizError.message, 512) }
            : {}),
          ...(info.traceId ? { trace_id: info.traceId } : {}),
        },
      });
    }

    // Decide whether to emit a `$network` telemetry event for API Health aggregation:
    // - HTTP errors, HTTP-200 business errors, and slow requests are ALWAYS captured (`sample_weight = 1`).
    // - Healthy fast requests are captured according to `healthSampleRate` / `captureAll` with inverse-probability `sample_weight`.
    let sampleWeight = 1;
    if (!isHttpError && !isBizError && !isSlow) {
      const rate = this.getEffectiveHealthSampleRate();
      if (rate <= 0) {
        return;
      }
      if (rate < 1 && Math.random() >= rate) {
        return;
      }
      sampleWeight = rate < 1 ? Number((1 / rate).toFixed(4)) : 1;
    }

    const eventName = isHttpError
      ? '$api_error'
      : isBizError
        ? '$api_biz_error'
        : isSlow
          ? '$api_slow'
          : '$api_request';
    const fingerprint = (
      isHttpError
        ? `net_${info.method}_${info.status}_${apiRoute}`
        : isBizError
          ? `net_biz_${info.method}_${String(info.jsonBizError?.code ?? 'err')}_${apiRoute}`
          : isSlow
            ? `net_slow_${info.method}_${apiRoute}`
            : `net_ok_${info.method}_${apiRoute}`
    ).slice(0, 128);

    this.kernel.enqueueEvent({
      event_type: '$network',
      event_name: eventName,
      url: pageUrl,
      path: pagePath,
      http_status: info.status,
      net_duration_ms: info.durationMs,
      trace_id: info.traceId,
      error_fingerprint: fingerprint,
      error_message: isHttpError
        ? `${info.method} ${apiRoute} failed (${info.status})`
        : isBizError
          ? truncateString(
              `${info.method} ${apiRoute} biz error (${info.jsonBizError?.code ?? 'err'}): ${info.jsonBizError?.message ?? ''}`,
              512
            )
          : isSlow
            ? `${info.method} ${apiRoute} slow (${info.durationMs}ms)`
            : `${info.method} ${apiRoute} (${info.status}, ${info.durationMs}ms)`,
      props: {
        method: info.method,
        api_url: cleanApiUrl,
        api_path: apiPath,
        api_route: apiRoute,
        status_code: info.status,
        duration_ms: info.durationMs,
        trace_id: info.traceId,
        is_mutation: isMutation,
        biz_success: !isHttpError && !isBizError,
        sample_weight: sampleWeight,
        ...(info.jsonBizError?.code !== undefined
          ? { biz_error_code: String(info.jsonBizError.code) }
          : {}),
        ...(info.jsonBizError?.message
          ? { biz_error_message: truncateString(info.jsonBizError.message, 512) }
          : {}),
        ...(info.errorBody ? { error_body: info.errorBody } : {}),
      },
    });
  }

  teardown(): void {
    if (typeof window !== 'undefined' && this.origFetch) {
      if (!this.patchedFetch || window.fetch === this.patchedFetch) {
        window.fetch = this.origFetch;
      }
      this.origFetch = null;
      this.patchedFetch = null;
    }
    if (typeof XMLHttpRequest !== 'undefined') {
      if (this.origXhrOpen) {
        if (!this.patchedXhrOpen || XMLHttpRequest.prototype.open === this.patchedXhrOpen) {
          XMLHttpRequest.prototype.open = this.origXhrOpen;
        }
        this.origXhrOpen = null;
        this.patchedXhrOpen = null;
      }
      if (this.origXhrSend) {
        if (!this.patchedXhrSend || XMLHttpRequest.prototype.send === this.patchedXhrSend) {
          XMLHttpRequest.prototype.send = this.origXhrSend;
        }
        this.origXhrSend = null;
        this.patchedXhrSend = null;
      }
    }
  }
}
