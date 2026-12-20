import {
  sanitizeUrl,
  truncateString,
  type ErrorStackFrame,
} from '@prooftrace/protocol';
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

function serializeBoundedArray(items: unknown[], maxChars: number): string {
  for (let start = 0; start < items.length; start++) {
    const serialized = safeJsonStringify(items.slice(start), '[]');
    if (serialized.length <= maxChars) return serialized;
  }
  return '[]';
}

function serializeBoundedPrefix(items: unknown[], maxChars: number): string {
  for (let end = items.length; end > 0; end--) {
    const serialized = safeJsonStringify(items.slice(0, end), '[]');
    if (serialized.length <= maxChars) return serialized;
  }
  return '[]';
}

const NON_APP_FRAME_RE =
  /(?:node_modules|chrome-extension:|moz-extension:|safari-extension:|@prooftrace\/sdk-|prooftrace-sdk|<anonymous>|native code|extensions::)/i;

// V8: `at fn (file:line:col)` or `at file:line:col` or `at async fn (file:line:col)`
const V8_FRAME_WITH_FN_RE = /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+?):(\d+):(\d+)\)\s*$/;
const V8_FRAME_BARE_RE = /^\s*at\s+(?:async\s+)?(.+?):(\d+):(\d+)\s*$/;
// Firefox / Safari: `fn@file:line:col` or `@file:line:col`
const GECKO_WEBKIT_FRAME_RE = /^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/;

function isInAppFile(file: string): boolean {
  if (!file) return false;
  return !NON_APP_FRAME_RE.test(file);
}

/**
 * Parses Chrome/V8, Firefox/Gecko, and Safari/WebKit stack strings into up to 12 normalized frames.
 */
export function parseStackFrames(
  stack: string,
  fallbackSource?: string,
  fallbackLine = 0,
  fallbackCol = 0
): ErrorStackFrame[] {
  const frames: ErrorStackFrame[] = [];
  if (stack) {
    const lines = stack.split('\n');
    for (const rawLine of lines) {
      if (frames.length >= 12) break;
      const line = rawLine.trim();
      if (!line) continue;

      let fn = '';
      let rawFile = '';
      let lineNo = 0;
      let colNo = 0;

      const v8WithFn = line.match(V8_FRAME_WITH_FN_RE);
      if (v8WithFn) {
        fn = v8WithFn[1].trim();
        rawFile = v8WithFn[2].trim();
        lineNo = Number(v8WithFn[3]) || 0;
        colNo = Number(v8WithFn[4]) || 0;
      } else {
        const v8Bare = line.match(V8_FRAME_BARE_RE);
        if (v8Bare) {
          fn = '<anonymous>';
          rawFile = v8Bare[1].trim();
          lineNo = Number(v8Bare[2]) || 0;
          colNo = Number(v8Bare[3]) || 0;
        } else {
          const gecko = line.match(GECKO_WEBKIT_FRAME_RE);
          if (gecko) {
            fn = gecko[1].trim() || '<anonymous>';
            rawFile = gecko[2].trim();
            lineNo = Number(gecko[3]) || 0;
            colNo = Number(gecko[4]) || 0;
          }
        }
      }

      if (!rawFile) continue;
      const cleanFile = truncateString(sanitizeUrl(rawFile).url || rawFile, 240);
      frames.push({
        file: cleanFile,
        fn: truncateString(fn || '<anonymous>', 120),
        line: lineNo,
        col: colNo,
        in_app: isInAppFile(cleanFile),
      });
    }
  }

  if (frames.length === 0 && fallbackSource) {
    const cleanSource = truncateString(sanitizeUrl(fallbackSource).url || fallbackSource, 240);
    frames.push({
      file: cleanSource,
      fn: '<global>',
      line: fallbackLine || 0,
      col: fallbackCol || 0,
      in_app: isInAppFile(cleanSource),
    });
  }

  return frames;
}

/**
 * Strips high-cardinality dynamic values (UUIDs, long hex hashes, numbers, query strings)
 * from an error message so occurrences of the same bug collapse into a single canonical issue.
 */
export function normalizeErrorMessageForFingerprint(message: string): string {
  return (message || '')
    .trim()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/https?:\/\/[^\s"'`)]+/gi, (match) => {
      const clean = sanitizeUrl(match);
      return clean.path || '<url>';
    })
    .replace(/\b0x[0-9a-f]{4,}\b/gi, '<hex>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/gi, '<hash>')
    .replace(/\b\d{2,}\b/g, '<id>')
    .replace(/\s+/g, ' ')
    .slice(0, 240);
}

/**
 * Normalizes script URLs for cross-release grouping by stripping origin, query string,
 * and Vite/Webpack chunk hashes (e.g. `https://cdn.x.com/assets/SessionDetailView-By7vQlpE.js`
 * -> `/assets/SessionDetailView.js`).
 */
export function normalizeFrameFileForFingerprint(file: string): string {
  if (!file) return '';
  let pathOnly = file;
  try {
    if (/^https?:\/\//i.test(file)) {
      pathOnly = new URL(file).pathname || file;
    } else {
      pathOnly = file.split('#')[0].split('?')[0];
    }
  } catch {
    pathOnly = file.split('#')[0].split('?')[0];
  }
  return pathOnly
    // Strip Vite/Rollup/Webpack content hashes before extension: `-By7vQlpE.js`, `.a1b2c3d4.chunk.js`
    .replace(/([.-])(?:[0-9a-f]{8,}|(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{8,16})(?=(?:\.chunk)?\.[cm]?[jt]sx?$)/gi, '')
    .slice(0, 180);
}

function matchesPatternList(value: string, patterns: Array<string | RegExp>): boolean {
  if (!value || patterns.length === 0) return false;
  for (const pat of patterns) {
    if (typeof pat === 'string') {
      if (pat && value.includes(pat)) return true;
    } else if (pat instanceof RegExp) {
      pat.lastIndex = 0;
      if (pat.test(value)) return true;
    }
  }
  return false;
}

function collectFrameDebugIds(frames: ErrorStackFrame[]): string | undefined {
  const registry = (globalThis as { _debugIds?: Record<string, unknown> })._debugIds;
  if (!registry || typeof registry !== 'object') return undefined;
  const entries = Object.entries(registry).filter(
    (kv): kv is [string, string] => typeof kv[0] === 'string' && typeof kv[1] === 'string' && kv[1].length > 0
  );
  if (entries.length === 0) return undefined;

  const matched: Record<string, string> = {};
  let count = 0;
  for (const frame of frames) {
    if (!frame.file) continue;
    let pathname = frame.file;
    try {
      if (/^https?:\/\//i.test(frame.file)) {
        pathname = new URL(frame.file).pathname;
      }
    } catch {
      pathname = frame.file.split('?')[0];
    }
    for (const [key, debugId] of entries) {
      if (
        key === frame.file ||
        key === pathname ||
        pathname.endsWith(key) ||
        frame.file.endsWith(key)
      ) {
        if (!matched[frame.file]) {
          matched[frame.file] = debugId;
          count++;
        }
        if (count >= 16) break;
      }
    }
    if (count >= 16) break;
  }

  if (count === 0 && entries.length <= 8) {
    for (const [k, v] of entries) {
      matched[k] = v;
    }
  }
  if (Object.keys(matched).length === 0) return undefined;
  const serialized = safeJsonStringify(matched, '');
  return serialized && serialized.length <= 1024 ? serialized : undefined;
}

export class ErrorPlugin implements TrackerPlugin {
  readonly name = 'error';
  private kernel!: TrackerKernel;
  private readonly maxPerMin: number;
  private readonly ignoreErrors: Array<string | RegExp>;
  private readonly denyUrls: Array<string | RegExp>;
  private readonly beforeFingerprint?: ErrorPluginConfig['beforeFingerprint'];
  private remoteIgnorePatterns: string[] = [];
  private fingerprintCounts = new Map<string, { count: number; windowStart: number }>();
  private errorListener: ((ev: Event) => void) | null = null;
  private rejectionListener: ((ev: PromiseRejectionEvent) => void) | null = null;

  constructor(config: ErrorPluginConfig = {}) {
    this.maxPerMin = config.maxPerFingerprintPerMin ?? 5;
    this.ignoreErrors = config.ignoreErrors ?? [];
    this.denyUrls = config.denyUrls ?? [];
    this.beforeFingerprint = config.beforeFingerprint;
  }

  setRemoteIgnorePatterns(patterns?: string[]): void {
    this.remoteIgnorePatterns = Array.isArray(patterns)
      ? patterns.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : [];
  }

  setup(kernel: TrackerKernel): void {
    if (typeof window === 'undefined') return;
    this.kernel = kernel;

    // Capture phase listener catches both JS runtime ErrorEvent AND <script>/<img>/<link> resource errors
    this.errorListener = (ev: Event) => {
      if (ev instanceof ErrorEvent) {
        const errName = ev.error?.name || 'Error';
        const message = ev.message || ev.error?.message || 'Script error';
        const stack =
          typeof ev.error?.stack === 'string'
            ? ev.error.stack
            : ev.filename
              ? `at ${ev.filename}:${ev.lineno || 0}:${ev.colno || 0}`
              : '';
        this.reportError({
          eventName: '$js_error',
          errorName: errName,
          message,
          stack,
          source: ev.filename || '',
          lineno: ev.lineno || 0,
          colno: ev.colno || 0,
          handled: false,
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
            handled: false,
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
        handled: false,
      });
    };

    window.addEventListener('error', this.errorListener, true);
    window.addEventListener('unhandledrejection', this.rejectionListener);
  }

  /**
   * Public helper for React ErrorBoundary / React 19 root handlers / Vue errorHandler manual forwarding.
   */
  captureException(err: unknown, extraProps?: Record<string, unknown>): void {
    if (!this.kernel) return;
    const errorObj = err instanceof Error ? err : new Error(String(err));
    const handled = typeof extraProps?.handled === 'boolean' ? extraProps.handled : true;
    this.reportError({
      eventName: '$js_error',
      errorName: errorObj.name || 'Error',
      message: errorObj.message || 'Unknown error',
      stack: errorObj.stack || '',
      handled,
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
    handled: boolean;
    extraProps?: Record<string, unknown>;
  }): void {
    const fullMessage = `${params.errorName}: ${params.message}`;
    const allIgnorePatterns: Array<string | RegExp> = [
      ...this.ignoreErrors,
      ...this.remoteIgnorePatterns,
    ];
    if (
      matchesPatternList(params.message, allIgnorePatterns) ||
      matchesPatternList(fullMessage, allIgnorePatterns)
    ) {
      return;
    }

    const frames = parseStackFrames(params.stack, params.source, params.lineno, params.colno);
    const primaryFrame = frames.find((f) => f.in_app) ?? frames[0];
    const sourceForDeny = primaryFrame?.file || params.source || '';
    if (
      matchesPatternList(params.source || '', this.denyUrls) ||
      matchesPatternList(sourceForDeny, this.denyUrls)
    ) {
      return;
    }

    const normalizedMsg = normalizeErrorMessageForFingerprint(params.message);
    const normalizedFile = normalizeFrameFileForFingerprint(
      primaryFrame?.file || params.source || ''
    );
    const frameKey = primaryFrame
      ? `${primaryFrame.fn}@${normalizedFile}`
      : normalizedFile;
    const defaultFingerprint = `err_${fnv1aHex(
      `${params.eventName}|${params.errorName}|${normalizedMsg}|${frameKey}`
    )}`;

    let fingerprint = defaultFingerprint;
    if (this.beforeFingerprint) {
      try {
        const customFp = this.beforeFingerprint({
          eventName: params.eventName,
          errorName: params.errorName,
          message: params.message,
          stack: params.stack,
          frames,
          defaultFingerprint,
        });
        if (typeof customFp === 'string' && customFp.trim()) {
          fingerprint = customFp.trim().slice(0, 128);
        }
      } catch {
        // Fallback to default fingerprint
      }
    }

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
    const crumbs = this.kernel.getBreadcrumbs(15);

    this.kernel.addBreadcrumb({
      category: 'error',
      message: fullMessage,
      data: { fingerprint },
    });

    const culprit = primaryFrame
      ? `${primaryFrame.fn && primaryFrame.fn !== '<anonymous>' ? `${primaryFrame.fn} (` : ''}${normalizedFile || primaryFrame.file}${primaryFrame.line ? `:${primaryFrame.line}` : ''}${primaryFrame.fn && primaryFrame.fn !== '<anonymous>' ? ')' : ''}`
      : normalizedFile || params.source || '';

    const debugIdsJson = collectFrameDebugIds(frames);

    this.kernel.enqueueEvent({
      event_type: '$error',
      event_name: params.eventName,
      url,
      path,
      error_fingerprint: fingerprint,
      error_message: truncateString(fullMessage, 1024),
      props: {
        error_name: params.errorName,
        handled: params.handled,
        culprit: truncateString(culprit, 512),
        stack: truncateString(params.stack, 1800),
        frames_json: frames.length > 0 ? serializeBoundedPrefix(frames, 1800) : '[]',
        ...(debugIdsJson ? { debug_ids: debugIdsJson } : {}),
        source: primaryFrame?.file || params.source || '',
        lineno: primaryFrame?.line ?? params.lineno ?? 0,
        colno: primaryFrame?.col ?? params.colno ?? 0,
        breadcrumbs: serializeBoundedArray(crumbs, 1900),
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
