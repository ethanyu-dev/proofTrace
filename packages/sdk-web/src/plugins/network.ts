import { sanitizeUrl, truncateString } from '@prooftrace/protocol';
import type {
  JsonErrorInspectionResult,
  NetworkPluginConfig,
  TrackerKernel,
  TrackerPlugin,
} from '../types.js';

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
  private readonly captureMutations: boolean;
  private readonly inspectJsonError?: NetworkPluginConfig['inspectJsonError'];
  private readonly ignoreUrls: Array<string | RegExp>;

  private origFetch: typeof window.fetch | null = null;
  private origXhrOpen: typeof XMLHttpRequest.prototype.open | null = null;
  private origXhrSend: typeof XMLHttpRequest.prototype.send | null = null;
  private readonly pendingInspections = new Set<Promise<void>>();

  private trackInspection(task: Promise<void>): void {
    this.pendingInspections.add(task);
    void task.finally(() => {
      this.pendingInspections.delete(task);
    });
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
    this.captureMutations = config.captureMutations ?? false;
    this.inspectJsonError = config.inspectJsonError;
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
      if (
        ingestBase &&
        (rawUrl.startsWith(`${ingestBase}/v1/e`) || rawUrl.startsWith(`${ingestBase}/v1/r`))
      ) {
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

    XMLHttpRequest.prototype.send = function (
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
    const { url: pageUrl, path: rawPagePath } = sanitizeUrl(window.location.href);
    const pagePath = this.kernel.getCurrentModuleContext()?.normalized_path || rawPagePath;

    const isHttpError = info.status === 0 || info.status >= 400;
    const isBizError = Boolean(info.jsonBizError?.isError);
    const isSlow = info.durationMs >= this.slowThresholdMs;
    const isMutation = MUTATION_METHODS.has(info.method);

    this.kernel.addBreadcrumb({
      category: 'network',
      message: `${info.method} ${apiPath} -> ${info.status}${isBizError ? ` (biz_err:${info.jsonBizError?.code ?? 'err'})` : ''} (${info.durationMs}ms)`,
      data: { status: info.status, traceId: info.traceId },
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

    if (!isHttpError && !isSlow && !this.captureAll) {
      return;
    }

    const eventName = isHttpError ? '$api_error' : isSlow ? '$api_slow' : '$api_request';
    const fingerprint = (
      isHttpError
        ? `net_${info.method}_${info.status}_${apiPath}`
        : isSlow
          ? `net_slow_${info.method}_${apiPath}`
          : `net_ok_${info.method}_${apiPath}`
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
        ? `${info.method} ${apiPath} failed (${info.status})`
        : isSlow
          ? `${info.method} ${apiPath} slow (${info.durationMs}ms)`
          : `${info.method} ${apiPath} (${info.status}, ${info.durationMs}ms)`,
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
