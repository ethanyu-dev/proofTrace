import { sanitizeUrl, truncateString } from '@prooftrace/protocol';
import type { ErrorPluginConfig, TrackerKernel, TrackerPlugin } from '../types.js';

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function safeJsonStringify(value: unknown, fallback = '[Unserializable]'): string {
  try {
    const seen = new WeakSet<object>();
    const serialized = JSON.stringify(value, (_k, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v && typeof v === 'object') {
        if (seen.has(v as object)) return '[Circular]';
        seen.add(v as object);
      }
      return v;
    });
    return serialized ?? fallback;
  } catch {
    return fallback;
  }
}

function serializeBreadcrumbsBounded(crumbs: unknown[], maxChars = 1900): string {
  // Trim oldest breadcrumbs so the serialized string is ALWAYS valid JSON under MAX_PROP_STRING_LENGTH
  for (let start = 0; start < crumbs.length; start++) {
    const serialized = safeJsonStringify(crumbs.slice(start), '[]');
    if (serialized.length <= maxChars) return serialized;
  }
  return '[]';
}

export class ErrorPlugin implements TrackerPlugin {
  readonly name = 'error';
  private kernel!: TrackerKernel;
  private readonly maxPerMin: number;
  private fingerprintCounts = new Map<string, { count: number; windowStart: number }>();
  private errorListener: ((ev: Event) => void) | null = null;
  private rejectionListener: ((ev: PromiseRejectionEvent) => void) | null = null;

  constructor(config: ErrorPluginConfig = {}) {
    this.maxPerMin = config.maxPerFingerprintPerMin ?? 5;
  }

  setup(kernel: TrackerKernel): void {
    if (typeof window === 'undefined') return;
    this.kernel = kernel;

    // Capture phase listener catches both JS runtime ErrorEvent AND <script>/<img>/<link> resource errors
    this.errorListener = (ev: Event) => {
      if (ev instanceof ErrorEvent) {
        const errName = ev.error?.name || 'Error';
        const message = ev.message || ev.error?.message || 'Script error';
        const stack = typeof ev.error?.stack === 'string' ? ev.error.stack : `${ev.filename}:${ev.lineno}:${ev.colno}`;
        this.reportError({
          eventName: '$js_error',
          errorName: errName,
          message,
          stack,
          source: ev.filename || '',
          lineno: ev.lineno || 0,
          colno: ev.colno || 0,
        });
      } else {
        const target = ev.target as HTMLElement | null;
        if (target && ('src' in target || 'href' in target)) {
          const tag = target.tagName?.toLowerCase() || 'resource';
          const resourceUrl =
            (target as HTMLScriptElement).src || (target as HTMLLinkElement).href || '';
          const clean = sanitizeUrl(resourceUrl).url;
          this.reportError({
            eventName: '$resource_error',
            errorName: 'ResourceLoadError',
            message: `Failed to load <${tag}>: ${clean}`,
            stack: `<${tag} src="${clean}">`,
            source: clean,
          });
        }
      }
    };

    this.rejectionListener = (ev: PromiseRejectionEvent) => {
      const reason = ev.reason;
      const errName = reason instanceof Error ? reason.name : 'UnhandledRejection';
      const message =
        reason instanceof Error
          ? reason.message
          : typeof reason === 'string'
            ? reason
            : safeJsonStringify(reason ?? 'Unknown rejection', String(reason ?? 'Unknown rejection'));
      const stack = reason instanceof Error && reason.stack ? reason.stack : '';

      this.reportError({
        eventName: '$unhandled_rejection',
        errorName: errName,
        message,
        stack,
      });
    };

    window.addEventListener('error', this.errorListener, true);
    window.addEventListener('unhandledrejection', this.rejectionListener);
  }

  /**
   * Public helper for React ErrorBoundary / Vue errorHandler manual forwarding.
   */
  captureException(err: unknown, extraProps?: Record<string, unknown>): void {
    if (!this.kernel) return;
    const errorObj = err instanceof Error ? err : new Error(String(err));
    this.reportError({
      eventName: '$js_error',
      errorName: errorObj.name || 'Error',
      message: errorObj.message || 'Unknown error',
      stack: errorObj.stack || '',
      extraProps,
    });
  }

  private reportError(params: {
    eventName: string;
    errorName: string;
    message: string;
    stack: string;
    source?: string;
    lineno?: number;
    colno?: number;
    extraProps?: Record<string, unknown>;
  }): void {
    const topFrame = params.stack.split('\n')[1]?.trim() ?? params.source ?? '';
    const fingerprint = `err_${fnv1aHex(`${params.errorName}|${params.message}|${topFrame}`)}`;

    // Per-session fingerprint rate limiter to protect against infinite RAF/loop errors
    const now = Date.now();
    if (this.fingerprintCounts.size > 200) {
      for (const [fp, entry] of this.fingerprintCounts.entries()) {
        if (now - entry.windowStart >= 60_000) {
          this.fingerprintCounts.delete(fp);
        }
      }
    }
    const bucket = this.fingerprintCounts.get(fingerprint);
    if (bucket && now - bucket.windowStart < 60_000) {
      if (bucket.count >= this.maxPerMin) {
        return;
      }
      bucket.count++;
    } else {
      this.fingerprintCounts.set(fingerprint, { count: 1, windowStart: now });
    }

    const { url, path } = sanitizeUrl(typeof location !== 'undefined' ? location.href : '');
    const crumbs = this.kernel.getBreadcrumbs(10);

    this.kernel.addBreadcrumb({
      category: 'error',
      message: `${params.errorName}: ${params.message}`,
      data: { fingerprint },
    });

    this.kernel.enqueueEvent({
      event_type: '$error',
      event_name: params.eventName,
      url,
      path,
      error_fingerprint: fingerprint,
      error_message: truncateString(`${params.errorName}: ${params.message}`, 1024),
      props: {
        error_name: params.errorName,
        stack: truncateString(params.stack, 1800),
        source: params.source ?? '',
        lineno: params.lineno ?? 0,
        colno: params.colno ?? 0,
        breadcrumbs: serializeBreadcrumbsBounded(crumbs, 1900),
        ...params.extraProps,
      },
    });
  }

  onReset(): void {
    this.fingerprintCounts.clear();
  }

  teardown(): void {
    if (typeof window === 'undefined') return;
    if (this.errorListener) {
      window.removeEventListener('error', this.errorListener, true);
      this.errorListener = null;
    }
    if (this.rejectionListener) {
      window.removeEventListener('unhandledrejection', this.rejectionListener);
      this.rejectionListener = null;
    }
  }
}
