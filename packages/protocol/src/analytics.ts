import type {
  MetricGlossaryItem,
  ModuleResolution,
  SemanticEventDoc,
  SessionSummary,
  TimeInterval,
  WebVitalMetricName,
  WebVitalRating,
} from './types.js';

/**
 * Google Core Web Vitals standard thresholds.
 * Kept in this Zod-free module so browser SDK bundles stay slim without importing server validation schemas.
 */
export const WEB_VITAL_THRESHOLDS: Record<WebVitalMetricName, { good: number; poor: number }> = {
  LCP: { good: 2500, poor: 4000 },
  INP: { good: 200, poor: 500 },
  CLS: { good: 0.1, poor: 0.25 },
  FCP: { good: 1800, poor: 3000 },
  TTFB: { good: 800, poor: 1800 },
};

export function rateWebVital(metric: WebVitalMetricName, value: number): WebVitalRating {
  const t = WEB_VITAL_THRESHOLDS[metric];
  if (!t || !Number.isFinite(value)) return 'needs-improvement';
  if (value <= t.good) return 'good';
  if (value > t.poor) return 'poor';
  return 'needs-improvement';
}

/**
 * Merges overlapping [start, end] millisecond intervals and returns total deduplicated duration (ms).
 * Essential for accurately measuring platform dwell time when users keep multiple tabs or split-screen
 * windows open simultaneously.
 */
export type ReplayQualityTag =
  | 'meaningful'
  | 'idle_heavy'
  | 'low_activity'
  | 'bot'
  | 'unplayable'
  | 'none';

/**
 * Classifies a session's replay capture quality using telemetry & replay chunk metadata.
 * Matches server-side `meaningfulReplay` filtering in ClickHouse and SQLite stores.
 */
export function classifyReplayQuality(
  session: Pick<
    SessionSummary,
    | 'has_replay'
    | 'replay_chunk_count'
    | 'replay_playable'
    | 'replay_events_count'
    | 'replay_duration_ms'
    | 'device_type'
    | 'pv_count'
    | 'custom_event_count'
    | 'js_error_count'
    | 'api_error_count'
    | 'total_active_ms'
  >
): ReplayQualityTag {
  const chunks = Number(session.replay_chunk_count ?? 0);
  if (chunks <= 0) return 'none';
  const playable =
    session.replay_playable !== undefined ? Boolean(session.replay_playable) : Boolean(session.has_replay);
  if (!playable) return 'unplayable';
  if (session.device_type === 'bot') return 'bot';

  const hasErrors = session.js_error_count > 0 || session.api_error_count > 0;
  const hasCustom = session.custom_event_count > 0;
  const replayDurMs = Number(session.replay_duration_ms ?? 0);
  const replayEvents = Number(session.replay_events_count ?? 0);
  const activeMs = Number(session.total_active_ms ?? 0);

  if (!hasErrors && !hasCustom && replayDurMs >= 300_000 && activeMs < 10_000) {
    return 'idle_heavy';
  }

  if (
    hasErrors ||
    hasCustom ||
    session.pv_count >= 2 ||
    (activeMs >= 5_000 && replayEvents >= 10 && replayDurMs >= 3_000)
  ) {
    return 'meaningful';
  }

  return 'low_activity';
}

export function isMeaningfulReplaySession(
  session: Parameters<typeof classifyReplayQuality>[0]
): boolean {
  return classifyReplayQuality(session) === 'meaningful';
}

export function mergeActiveIntervals(intervals: TimeInterval[], maxSingleSpanMs = 86_400_000): number {
  const valid: TimeInterval[] = [];
  for (const iv of intervals) {
    if (!Number.isFinite(iv.start) || !Number.isFinite(iv.end)) continue;
    const start = Math.floor(iv.start);
    const end = Math.floor(iv.end);
    if (end <= start) continue;
    const clampedEnd = Math.min(end, start + maxSingleSpanMs);
    valid.push({ start, end: clampedEnd });
  }
  if (valid.length === 0) return 0;

  valid.sort((a, b) => a.start - b.start || a.end - b.end);

  let total = 0;
  let curStart = valid[0].start;
  let curEnd = valid[0].end;

  for (let i = 1; i < valid.length; i++) {
    const next = valid[i];
    if (next.start <= curEnd) {
      if (next.end > curEnd) curEnd = next.end;
    } else {
      total += curEnd - curStart;
      curStart = next.start;
      curEnd = next.end;
    }
  }
  total += curEnd - curStart;
  return total;
}

/**
 * Computes percentile (p in 0..100) from an unsorted or sorted numeric array using nearest-rank.
 */
export function computePercentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  if (p <= 0) return Math.round(sorted[0]);
  if (p >= 100) return Math.round(sorted[sorted.length - 1]);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

/**
 * Strips a configured router basename (e.g. '/product-ops' in Wujie micro-frontend mode)
 * and normalizes trailing slashes so standalone and micro-frontend routes aggregate identically.
 */
export function stripRouterBasename(rawPath: string, basename?: string): string {
  let clean = (rawPath || '/').trim();
  if (!clean.startsWith('/')) clean = `/${clean}`;
  clean = clean.replace(/\/{2,}/g, '/');

  if (basename && basename !== '/') {
    const normalizedBase = `/${basename.replace(/^\/+|\/+$/g, '')}`;
    if (clean === normalizedBase) {
      clean = '/';
    } else if (clean.startsWith(`${normalizedBase}/`)) {
      clean = clean.slice(normalizedBase.length) || '/';
    }
  }

  if (clean.length > 1 && clean.endsWith('/')) {
    clean = clean.replace(/\/+$/, '');
  }
  return clean || '/';
}

/**
 * Fallback route-to-module derivation when a host app does not provide an explicit routeResolver.
 * Example: '/pricing/discount' -> { module_group: 'pricing', module_key: 'pricing-discount' }
 */
export function deriveDefaultModuleFromPath(rawPath: string, basename?: string): ModuleResolution {
  const normalized_path = stripRouterBasename(rawPath, basename);
  const parts = normalized_path.split('/').filter(Boolean);
  if (parts.length === 0) {
    return {
      normalized_path: '/',
      module_group: 'root',
      module_key: 'home',
      module_label: 'Home',
    };
  }
  const module_group = parts[0];
  const module_key = parts.slice(0, 2).join('-');
  return {
    normalized_path,
    module_group,
    module_key,
    module_label: normalized_path,
  };
}

const UUID_SEGMENT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_ID_SEGMENT_RE = /^[0-9a-f]{24}$/i;
const LONG_HEX_SEGMENT_RE = /^[0-9a-f]{16,}$/i;
const PURE_DIGITS_SEGMENT_RE = /^\d+$/;
const VERSION_SEGMENT_RE = /^v\d+(?:\.\d+)?$/i;
const PREFIXED_ID_SEGMENT_RE =
  /^[a-z][a-z0-9]{1,11}[_-](?:[0-9a-f]{8,}|\d{4,}|[0-9a-zA-Z_-]{16,})$/i;

/**
 * Deterministically normalizes dynamic path identifiers (UUIDs, numeric IDs, ObjectIds,
 * prefixed entity IDs, and long random tokens) into low-cardinality route templates suitable
 * for API Health aggregation (e.g. `/api/v1/orders/982341/items/550e8400-...` -> `/api/v1/orders/:id/items/:uuid`).
 * Preserves explicit GraphQL/RPC suffixes like `/graphql::UpdatePricingRule`.
 */
export function normalizeApiRoute(rawPathOrUrl: string): string {
  const trimmed = (rawPathOrUrl || '').trim();
  if (!trimmed) return '/';

  let pathname = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      pathname = new URL(trimmed).pathname || '/';
    } catch {
      pathname = trimmed;
    }
  } else {
    pathname = trimmed.split('#')[0].split('?')[0];
  }

  let opSuffix = '';
  const opIdx = pathname.indexOf('::');
  if (opIdx >= 0) {
    opSuffix = pathname.slice(opIdx).slice(0, 96);
    pathname = pathname.slice(0, opIdx);
  }

  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  pathname = pathname.replace(/\/{2,}/g, '/');
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.replace(/\/+$/, '');
  }

  const segments = pathname.split('/').filter(Boolean);
  const normalizedSegments = segments.map((seg) => {
    if (VERSION_SEGMENT_RE.test(seg)) return seg;
    if (UUID_SEGMENT_RE.test(seg)) return ':uuid';
    if (PURE_DIGITS_SEGMENT_RE.test(seg)) return ':id';
    if (OBJECT_ID_SEGMENT_RE.test(seg)) return ':id';
    if (LONG_HEX_SEGMENT_RE.test(seg)) return ':hash';
    if (PREFIXED_ID_SEGMENT_RE.test(seg) && /\d/.test(seg)) return ':id';
    if (
      seg.length >= 24 &&
      !seg.includes('.') &&
      /[a-zA-Z]/.test(seg) &&
      /\d/.test(seg) &&
      /^[A-Za-z0-9_-]+$/.test(seg)
    ) {
      return ':token';
    }
    return seg;
  });

  const base = normalizedSegments.length > 0 ? `/${normalizedSegments.join('/')}` : '/';
  return `${base}${opSuffix}`.slice(0, 256);
}

export const BUILTIN_METRICS_GLOSSARY: MetricGlossaryItem[] = [
  {
    name: 'deduped_active_ms',
    unit: 'ms',
    description:
      'True active platform dwell time after merging overlapping [active_start_ts, active_end_ts] intervals across concurrent tabs or split-screen windows.',
    formula: 'interval_merge(active slices from $heartbeat and $pageleave)',
    caveats:
      'Excludes idle periods beyond idleTimeoutMs (default 60s) and background/hidden tabs. Prefer this over raw_active_ms when answering "how long did user X stay on the platform".',
  },
  {
    name: 'raw_active_ms',
    unit: 'ms',
    description: 'Simple sum of active_duration_ms across all $heartbeat and $pageleave slices.',
    formula: 'SUM(active_duration_ms)',
    caveats: 'May slightly exceed wall-clock time if the user operates two visible windows side-by-side.',
  },
  {
    name: 'wall_span_ms',
    unit: 'ms',
    description:
      'Elapsed wall-clock span between first and last event within each session (summed across sessions), including idle/thinking/switching time.',
    formula: 'SUM(session_end_ts - session_start_ts)',
  },
  {
    name: 'module_active_ms',
    unit: 'ms',
    description: 'Total active interaction time spent inside a specific module_group / module_key / sub_module.',
    formula: 'SUM(active_duration_ms) grouped by module_group, module_key, sub_module',
    caveats: 'Split cleanly at SPA route changes, sub-module tab switches ($subview), visibility changes, and periodic heartbeats.',
  },
  {
    name: 'avg_first_write_ms',
    unit: 'ms',
    description:
      'Average active time from entering a module ($pageview) until the first successful write API action ($api_action with is_mutation=true & biz_success=true) within the same session+tab.',
    formula: 'AVG(first_write_ts - module_enter_ts) across visits that performed a successful write',
    caveats:
      'Phase 1 zero-intrusion proxy for module configuration duration. Includes list browsing time before opening a modal unless explicit config.* task events are instrumented.',
  },
  {
    name: 'write_error_rate_pct',
    unit: '%',
    description: 'Percentage of write API actions that failed (HTTP >= 400, network error, or HTTP 200 business error).',
    formula: 'write_error_count / write_action_count * 100',
  },
];

export const BUILTIN_SEMANTIC_EVENTS: SemanticEventDoc[] = [
  {
    event_name: '$pageview',
    event_type: '$pageview',
    description: 'Emitted when entering an SPA route or initial page load.',
    properties: [
      { key: 'module_group', type: 'string', description: 'Top-level module domain (e.g. pricing, llm, api-product)' },
      { key: 'module_key', type: 'string', description: 'Canonical route/page identifier (e.g. pricing-discount)' },
      { key: 'module_label', type: 'string', description: 'Human-readable module title' },
      { key: 'sub_module', type: 'string', description: 'Active sub-tab or sub-section within the same route' },
      { key: 'normalized_path', type: 'string', description: 'Route path with micro-frontend basename stripped' },
      { key: 'brand', type: 'string', description: 'Brand identifier when multi-brand (e.g. novita, ppio, jiekou)' },
      { key: 'runtime_mode', type: 'string', description: 'Deployment runtime mode', enum_values: ['standalone', 'wujie'] },
    ],
  },
  {
    event_name: '$heartbeat',
    event_type: '$heartbeat',
    description:
      'Periodic incremental active dwell slice (e.g. every 30s) or sub-module switch flush. Carries non-overlapping active_duration_ms delta.',
    properties: [
      { key: 'active_start_ts', type: 'number', description: 'Epoch ms when this active interval began' },
      { key: 'active_end_ts', type: 'number', description: 'Epoch ms when this active interval ended' },
      { key: 'wall_duration_ms', type: 'number', description: 'Wall-clock ms elapsed since previous slice' },
      { key: 'slice_reason', type: 'string', description: 'Why slice was emitted', enum_values: ['heartbeat', 'submodule_switch'] },
      { key: 'module_group', type: 'string', description: 'Top-level module domain' },
      { key: 'module_key', type: 'string', description: 'Canonical module page key' },
      { key: 'sub_module', type: 'string', description: 'Sub-tab identifier' },
    ],
  },
  {
    event_name: '$pageleave',
    event_type: '$pageleave',
    description:
      'Emitted on SPA navigation, tab hidden, pagehide, or micro-frontend unmount. Carries remaining active_duration_ms since last heartbeat.',
    properties: [
      { key: 'leave_reason', type: 'string', description: 'Trigger reason', enum_values: ['spa_navigation', 'visibility_hidden', 'pagehide', 'unmount'] },
      { key: 'active_start_ts', type: 'number', description: 'Epoch ms when this final active interval began' },
      { key: 'active_end_ts', type: 'number', description: 'Epoch ms when this final active interval ended' },
      { key: 'total_duration_ms', type: 'number', description: 'Wall-clock ms since page enter / last flush' },
      { key: 'module_group', type: 'string', description: 'Top-level module domain' },
      { key: 'module_key', type: 'string', description: 'Canonical module page key' },
      { key: 'sub_module', type: 'string', description: 'Sub-tab identifier' },
    ],
  },
  {
    event_name: '$subview',
    event_type: '$subview',
    description: 'Emitted when switching sub-tabs or drawers inside the same route URL.',
    properties: [
      { key: 'module_group', type: 'string', description: 'Top-level module domain' },
      { key: 'module_key', type: 'string', description: 'Canonical module page key' },
      { key: 'sub_module', type: 'string', description: 'New active sub-tab identifier' },
      { key: 'prev_sub_module', type: 'string', description: 'Previous sub-tab identifier' },
    ],
  },
  {
    event_name: '$api_action',
    event_type: 'custom',
    description:
      'Structured business API action (especially write operations POST/PUT/PATCH/DELETE and AI tool calls), capturing HTTP-200 business errors that generic network interceptors miss.',
    properties: [
      { key: 'method', type: 'string', description: 'HTTP verb (POST, PUT, PATCH, DELETE, GET)' },
      { key: 'api_path', type: 'string', description: 'Sanitized API endpoint path' },
      { key: 'is_mutation', type: 'boolean', description: 'Whether this call mutates state (config write)' },
      { key: 'biz_success', type: 'boolean', description: 'True only if both HTTP status and business code succeeded' },
      { key: 'biz_error_code', type: 'string', description: 'Business error code when failed' },
      { key: 'biz_error_message', type: 'string', description: 'Truncated business error message when failed' },
      { key: 'category', type: 'string', description: 'Action category', enum_values: ['write', 'ai_tool', 'batch', 'read'] },
      { key: 'duration_ms', type: 'number', description: 'API request duration in ms' },
      { key: 'entity_type', type: 'string', description: 'Optional target entity type (e.g. llm_product, discount)' },
      { key: 'entity_id', type: 'string', description: 'Optional non-sensitive target entity identifier' },
    ],
  },
  {
    event_name: '$api_error',
    event_type: '$network',
    description: 'Automatic network interceptor event for HTTP >= 400 or transport failures.',
  },
  {
    event_name: '$api_slow',
    event_type: '$network',
    description: 'Automatic network interceptor event for requests exceeding slowThresholdMs.',
  },
  {
    event_name: '$identify',
    event_type: '$identify',
    description: 'Binds anonymous_id to canonical authenticated user_id for zero-UPDATE identity stitching.',
  },
];
