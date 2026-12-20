import {
  rateWebVital,
  truncateString,
  type ErrorIssueListResult,
  type ErrorIssueRecord,
  type ErrorIssueStatus,
  type ErrorIssueSummary,
  type ErrorStackFrame,
  type NormalizedEvent,
  type ReleaseSourceMapRecord,
  type StabilityBreakdownItem,
  type WebVitalMetricName,
} from '@prooftrace/protocol';
import type {
  ErrorIssueAggregateRow,
  ErrorIssueQueryFilter,
  ErrorIssueUpsertInput,
} from './interfaces.js';

export const REGRESSION_GRACE_MS = 10 * 60 * 1000; // 10 minutes after resolution

/**
 * Extracts deduplicated control-plane `error_issues` upsert items from a batch of normalized events.
 */
export function extractErrorIssueUpsertsFromEvents(
  events: NormalizedEvent[]
): ErrorIssueUpsertInput[] {
  const byKey = new Map<string, ErrorIssueUpsertInput>();
  for (const ev of events) {
    if (ev.event_type !== '$error') continue;
    const fp = (ev.error_fingerprint || '').trim();
    if (!fp) continue;
    const key = `${ev.project_id}\0${fp}`;
    const title = truncateString(
      (ev.error_message || ev.event_name || 'Unknown error').split('\n')[0].trim() || 'Unknown error',
      256
    );
    const culprit = truncateString(
      ev.props_str?.culprit || ev.props_str?.source || ev.url_path || '',
      512
    );
    const level =
      ev.event_name === '$resource_error'
        ? 'warning'
        : ev.props_str?.handled === 'false'
          ? 'error'
          : 'error';
    const existing = byKey.get(key);
    if (!existing || ev.event_time > existing.event_time) {
      byKey.set(key, {
        project_id: ev.project_id,
        fingerprint: fp,
        title,
        culprit,
        event_name: ev.event_name || '$js_error',
        level,
        event_time: ev.event_time,
        release_version: ev.release_version || '',
        session_id: ev.session_id || '',
        event_id: ev.event_id || '',
      });
    }
  }
  return Array.from(byKey.values());
}

/**
 * Evaluates whether a newly arriving error occurrence should flip a `resolved` issue to `regressed`.
 */
export function shouldFlipResolvedToRegressed(params: {
  currentStatus: ErrorIssueStatus;
  resolvedInRelease: string;
  resolvedAt: string | null;
  incomingRelease: string;
  incomingEventTime: string;
}): boolean {
  if (params.currentStatus !== 'resolved') return false;
  const incomingMs = Date.parse(params.incomingEventTime);
  const resolvedMs = params.resolvedAt ? Date.parse(params.resolvedAt) : NaN;
  if (Number.isFinite(incomingMs) && Number.isFinite(resolvedMs)) {
    // Ignore stale buffered events that happened BEFORE the issue was resolved
    if (incomingMs < resolvedMs) return false;
  }
  if (
    params.incomingRelease &&
    params.resolvedInRelease &&
    params.incomingRelease !== params.resolvedInRelease
  ) {
    return true;
  }
  if (Number.isFinite(incomingMs) && Number.isFinite(resolvedMs)) {
    return incomingMs >= resolvedMs + REGRESSION_GRACE_MS;
  }
  return false;
}

export function parseFramesJson(raw?: string): ErrorStackFrame[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const frames: ErrorStackFrame[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      frames.push({
        file: String(obj.file ?? ''),
        fn: String(obj.fn ?? '<anonymous>'),
        line: Number(obj.line ?? 0) || 0,
        col: Number(obj.col ?? 0) || 0,
        in_app: obj.in_app !== false,
      });
    }
    return frames;
  } catch {
    return [];
  }
}

export function parseBreadcrumbsJson(
  raw?: string
): Array<{ ts: number; category: string; message: string; data?: Record<string, unknown> }> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const result: Array<{
      ts: number;
      category: string;
      message: string;
      data?: Record<string, unknown>;
    }> = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      result.push({
        ts: Number(obj.ts ?? 0) || 0,
        category: String(obj.category ?? 'custom'),
        message: String(obj.message ?? ''),
        ...(obj.data && typeof obj.data === 'object'
          ? { data: obj.data as Record<string, unknown> }
          : {}),
      });
    }
    return result;
  } catch {
    return [];
  }
}

export function buildBreakdownItems(
  counts: Map<string, number>,
  total: number,
  limit = 8
): StabilityBreakdownItem[] {
  const denom = Math.max(1, total);
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value, count]) => ({
      value: value || '(unknown)',
      count,
      pct: Number(((count / denom) * 100).toFixed(1)),
    }));
}

export function buildMergedErrorIssueSummary(
  projectId: string,
  agg: ErrorIssueAggregateRow,
  meta?: ErrorIssueRecord | null
): ErrorIssueSummary {
  const nowIso = new Date().toISOString();
  const base: ErrorIssueRecord = meta ?? {
    project_id: projectId,
    fingerprint: agg.fingerprint,
    title: agg.sample_title || agg.sample_event_name || agg.fingerprint,
    culprit: agg.sample_culprit || '',
    event_name: agg.sample_event_name || '$js_error',
    status: 'open',
    level: agg.sample_event_name === '$resource_error' ? 'warning' : 'error',
    assignee_user_id: '',
    assignee_name: '',
    first_seen_at: agg.first_seen_at || nowIso,
    last_seen_at: agg.last_seen_at || nowIso,
    first_seen_release: agg.first_seen_release || '',
    last_seen_release: agg.last_seen_release || '',
    resolved_in_release: '',
    resolved_at: null,
    ignored_until: null,
    sample_session_id: agg.sample_session_id || '',
    sample_event_id: agg.sample_event_id || '',
    note: '',
    updated_at: agg.last_seen_at || nowIso,
  };

  // Auto-unignore if ignored_until has already elapsed
  let effectiveStatus = base.status;
  if (
    effectiveStatus === 'ignored' &&
    base.ignored_until &&
    Date.parse(base.ignored_until) <= Date.now()
  ) {
    effectiveStatus = 'open';
  }

  return {
    ...base,
    status: effectiveStatus,
    title: base.title || agg.sample_title || agg.fingerprint,
    culprit: base.culprit || agg.sample_culprit || '',
    first_seen_at:
      base.first_seen_at && agg.first_seen_at && agg.first_seen_at < base.first_seen_at
        ? agg.first_seen_at
        : base.first_seen_at || agg.first_seen_at,
    last_seen_at:
      agg.last_seen_at && (!base.last_seen_at || agg.last_seen_at > base.last_seen_at)
        ? agg.last_seen_at
        : base.last_seen_at || agg.last_seen_at,
    first_seen_release: base.first_seen_release || agg.first_seen_release,
    last_seen_release: agg.last_seen_release || base.last_seen_release,
    sample_session_id: agg.sample_session_id || base.sample_session_id,
    sample_event_id: agg.sample_event_id || base.sample_event_id,
    occurrences: agg.occurrences,
    affected_actors: agg.affected_actors,
    affected_sessions: agg.affected_sessions,
    top_brands: agg.top_brands,
    top_runtime_modes: agg.top_runtime_modes,
    top_modules: agg.top_modules,
    sparkline: agg.sparkline,
  };
}

/**
 * Joins OLAP aggregates with OLTP `error_issues` control-plane metadata, applies status/text filters,
 * computes status tab counts, sorts, and paginates deterministically.
 */
export function mergeErrorIssuesList(
  filter: ErrorIssueQueryFilter,
  aggregates: ErrorIssueAggregateRow[],
  metaRows: ErrorIssueRecord[]
): ErrorIssueListResult {
  const metaByFp = new Map<string, ErrorIssueRecord>();
  for (const m of metaRows) {
    metaByFp.set(m.fingerprint, m);
  }

  const q = (filter.query || '').trim().toLowerCase();
  const allMerged: ErrorIssueSummary[] = [];

  for (const agg of aggregates) {
    const merged = buildMergedErrorIssueSummary(filter.projectId, agg, metaByFp.get(agg.fingerprint));
    if (q) {
      const hay = `${merged.title} ${merged.culprit} ${merged.fingerprint} ${merged.event_name} ${merged.last_seen_release} ${merged.top_modules.join(' ')}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    allMerged.push(merged);
  }

  const counts_by_status: Record<ErrorIssueStatus, number> = {
    open: 0,
    regressed: 0,
    resolved: 0,
    ignored: 0,
  };
  for (const item of allMerged) {
    counts_by_status[item.status] = (counts_by_status[item.status] ?? 0) + 1;
  }

  const targetStatus = filter.status ?? 'open';
  const filtered =
    targetStatus === 'all'
      ? allMerged
      : targetStatus === 'open'
        ? allMerged.filter((i) => i.status === 'open' || i.status === 'regressed')
        : allMerged.filter((i) => i.status === targetStatus);

  const sortBy = filter.sortBy ?? 'last_seen';
  filtered.sort((a, b) => {
    // When viewing default open inbox, prioritize regressed issues on ties
    if (sortBy === 'occurrences') {
      return b.occurrences - a.occurrences || b.last_seen_at.localeCompare(a.last_seen_at);
    }
    if (sortBy === 'affected_actors') {
      return b.affected_actors - a.affected_actors || b.occurrences - a.occurrences;
    }
    if (sortBy === 'first_seen') {
      return b.first_seen_at.localeCompare(a.first_seen_at) || b.occurrences - a.occurrences;
    }
    return b.last_seen_at.localeCompare(a.last_seen_at) || b.occurrences - a.occurrences;
  });

  const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
  const offset = Math.max(0, filter.offset ?? 0);
  const sliced = filtered.slice(offset, offset + limit);

  return {
    project_id: filter.projectId,
    from_ts_ms: filter.fromTsMs,
    to_ts_ms: filter.toTsMs,
    items: sliced,
    total: filtered.length,
    counts_by_status,
    has_more: offset + sliced.length < filtered.length,
  };
}

export const ALL_WEB_VITAL_METRICS: readonly WebVitalMetricName[] = [
  'LCP',
  'INP',
  'CLS',
  'FCP',
  'TTFB',
] as const;

export function roundVitalMetricValue(metric: WebVitalMetricName, raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return metric === 'CLS' ? Number(raw.toFixed(3)) : Math.round(raw);
}

export function computeFloatPercentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  if (p <= 0) return sorted[0];
  if (p >= 100) return sorted[sorted.length - 1];
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function pickBestSourceMapMatch(
  candidates: ReleaseSourceMapRecord[],
  rawUrlOrFile: string
): ReleaseSourceMapRecord | null {
  if (candidates.length === 0) return null;
  let cleaned = (rawUrlOrFile || '').trim();
  try {
    if (/^https?:\/\//i.test(cleaned)) {
      cleaned = new URL(cleaned).pathname || cleaned;
    } else {
      cleaned = cleaned.split('#')[0].split('?')[0];
    }
  } catch {
    cleaned = cleaned.split('#')[0].split('?')[0];
  }
  cleaned = cleaned.replace(/\\/g, '/');
  if (!cleaned.startsWith('/')) cleaned = `/${cleaned}`;
  const baseName = cleaned.split('/').pop() || '';

  // 1. Exact url_path match
  const exact = candidates.find((c) => c.url_path === cleaned);
  if (exact) return exact;
  // 2. Suffix path match (handles CDN/sub-app path prefixes like /sub-app/assets/index.js vs /assets/index.js)
  const suffix = candidates.find(
    (c) => cleaned.endsWith(c.url_path) || c.url_path.endsWith(cleaned)
  );
  if (suffix) return suffix;
  // 3. Basename match (handles dist root differences)
  if (baseName) {
    const byBase = candidates.find(
      (c) => c.file_name === baseName || c.file_name === `${baseName}.map` || c.url_path.endsWith(`/${baseName}`)
    );
    if (byBase) return byBase;
  }
  return null;
}

export function parseDebugIdsJson(raw: string | undefined): Record<string, string> | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const out: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && k && v) {
        out[k] = v;
        count++;
        if (count >= 64) break;
      }
    }
    return count > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

export { rateWebVital };
