import {
  computePercentile,
  deriveDefaultModuleFromPath,
  mergeActiveIntervals,
  type CohortCompareRequest,
  type CohortCompareResult,
  type CohortMetricSnapshot,
  type ModuleUsageReport,
  type ModuleUsageRow,
  type NarrativeModuleSegment,
  type NarrativeStep,
  type ReplayChunkMeta,
  type SessionNarrativeResult,
  type TimeInterval,
  type TimelineEvent,
  type UserActivityReport,
  type UserActivitySummary,
  type UserDailyBreakdownItem,
  type UserModuleBreakdownItem,
} from '@prooftrace/protocol';

export interface AnalyticsEventRow {
  event_id: string;
  seq_id: number;
  event_time: string;
  event_time_ms: number;
  client_ts: number;
  event_type: string;
  event_name: string;
  session_id: string;
  tab_id: string;
  anonymous_id: string;
  user_id: string;
  resolved_actor_id: string;
  url: string;
  url_path: string;
  release_version: string;
  active_duration_ms: number;
  max_scroll_pct: number;
  http_status: number;
  net_duration_ms: number;
  trace_id: string;
  error_fingerprint: string;
  error_message: string;
  props_str: Record<string, string>;
  props_num: Record<string, number>;
}

export interface UserActivityQueryFilter {
  projectId: string;
  fromTsMs: number;
  toTsMs: number;
  actorId?: string;
  actorQuery?: string;
  brand?: string;
  runtimeMode?: string;
  limit?: number;
}

export interface ModuleUsageQueryFilter {
  projectId: string;
  fromTsMs: number;
  toTsMs: number;
  actorId?: string;
  actorQuery?: string;
  brand?: string;
  runtimeMode?: string;
  moduleGroup?: string;
  moduleKey?: string;
  groupBy?: 'module_key' | 'module_group' | 'sub_module' | 'actor';
}

interface ResolvedRowModule {
  module_group: string;
  module_key: string;
  module_label: string;
  sub_module: string;
  normalized_path: string;
}

type DerivedPathInfo = ReturnType<typeof deriveDefaultModuleFromPath>;

function resolveRowModule(
  r: AnalyticsEventRow,
  pathCache?: Map<string, DerivedPathInfo>
): ResolvedRowModule {
  const normalized_path = r.props_str.normalized_path || r.url_path || '/';
  const explicitGroup = r.props_str.module_group;
  const explicitKey = r.props_str.module_key;
  const explicitLabel = r.props_str.module_label;
  if (explicitGroup && explicitKey && explicitLabel) {
    return {
      module_group: explicitGroup,
      module_key: explicitKey,
      module_label: explicitLabel,
      sub_module: r.props_str.sub_module || '',
      normalized_path,
    };
  }
  let fallback = pathCache?.get(normalized_path);
  if (!fallback) {
    fallback = deriveDefaultModuleFromPath(normalized_path);
    pathCache?.set(normalized_path, fallback);
  }
  return {
    module_group: explicitGroup || fallback.module_group,
    module_key: explicitKey || fallback.module_key,
    module_label: explicitLabel || fallback.module_label || normalized_path,
    sub_module: r.props_str.sub_module || '',
    normalized_path,
  };
}

function isWriteActionEvent(r: AnalyticsEventRow): boolean {
  if (r.event_name === '$api_action') {
    return r.props_str.is_mutation === 'true' || r.props_num.is_mutation === 1;
  }
  return r.event_name === 'config.complete' || r.event_name === 'config.submit';
}

function isWriteSuccessEvent(r: AnalyticsEventRow): boolean {
  if (r.event_name === '$api_action') {
    return r.props_str.biz_success === 'true' || r.props_num.biz_success === 1;
  }
  return r.props_str.status === 'success';
}

function isAiToolEvent(r: AnalyticsEventRow): boolean {
  return r.event_name === '$api_action' && r.props_str.category === 'ai_tool';
}

function extractActiveInterval(r: AnalyticsEventRow): TimeInterval | null {
  if (r.active_duration_ms <= 0) return null;
  const start = r.props_num.active_start_ts;
  const end = r.props_num.active_end_ts;
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
    return { start, end };
  }
  return {
    start: r.event_time_ms - r.active_duration_ms,
    end: r.event_time_ms,
  };
}

function extractWallDurationMs(r: AnalyticsEventRow): number {
  const w = r.props_num.wall_duration_ms ?? r.props_num.total_duration_ms;
  if (Number.isFinite(w) && w >= 0) return Math.round(w);
  return r.active_duration_ms;
}

function matchesCommonFilters(
  r: AnalyticsEventRow,
  filters: { brand?: string; runtimeMode?: string; actorId?: string }
): boolean {
  if (filters.actorId && r.resolved_actor_id !== filters.actorId) return false;
  const brand = filters.brand?.trim();
  if (brand && (r.props_str.brand || '').toLowerCase() !== brand.toLowerCase()) {
    return false;
  }
  const runtimeMode = filters.runtimeMode?.trim();
  if (
    runtimeMode &&
    (r.props_str.runtime_mode || '').toLowerCase() !== runtimeMode.toLowerCase()
  ) {
    return false;
  }
  return true;
}

function collectMatchingActorIds(
  rows: AnalyticsEventRow[],
  filter: { brand?: string; runtimeMode?: string; actorId?: string; actorQuery?: string }
): Set<string> | null {
  const q = filter.actorQuery?.trim().toLowerCase();
  if (!q) return null;
  const matched = new Set<string>();
  const displayNameSeen = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!matchesCommonFilters(r, filter)) continue;
    const actor = r.resolved_actor_id;
    if (matched.has(actor)) continue;
    if (
      actor.toLowerCase().includes(q) ||
      (r.anonymous_id && r.anonymous_id.toLowerCase().includes(q))
    ) {
      matched.add(actor);
      continue;
    }
    if (!displayNameSeen.has(actor)) {
      const candidate =
        r.props_str.display_name ||
        r.props_str.displayName ||
        r.props_str.user_name ||
        r.props_str.name ||
        '';
      if (candidate) {
        displayNameSeen.add(actor);
        if (candidate.toLowerCase().includes(q)) {
          matched.add(actor);
        }
      }
    }
  }
  return matched;
}

function pctDelta(left: number | null, right: number | null): number | null {
  if (left === null || right === null || left === 0) return null;
  return Number((((right - left) / left) * 100).toFixed(2));
}

function formatDurationShort(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

export function computeUserActivityReport(
  projectId: string,
  rawRows: AnalyticsEventRow[],
  filter: UserActivityQueryFilter
): UserActivityReport {
  const rows = rawRows.filter((r) => matchesCommonFilters(r, filter));

  interface ActorAcc {
    actor_id: string;
    display_name: string;
    anonIds: Set<string>;
    sessions: Map<string, { startMs: number; endMs: number }>;
    intervals: TimeInterval[];
    raw_active_ms: number;
    pageview_count: number;
    custom_event_count: number;
    write_action_count: number;
    write_success_count: number;
    write_error_count: number;
    ai_tool_call_count: number;
    js_error_count: number;
    api_error_count: number;
    first_seen_ms: number;
    first_seen: string;
    last_seen_ms: number;
    last_seen: string;
    brands: Set<string>;
    runtime_modes: Set<string>;
    modules: Map<string, UserModuleBreakdownItem>;
    daily: Map<
      string,
      {
        date: string;
        intervals: TimeInterval[];
        raw_active_ms: number;
        sessions: Map<string, { startMs: number; endMs: number }>;
        pageviews: number;
        write_actions: number;
        errors: number;
      }
    >;
  }

  const byActor = new Map<string, ActorAcc>();
  const pathCache = new Map<string, DerivedPathInfo>();

  for (const r of rows) {
    const actor = r.resolved_actor_id;
    let acc = byActor.get(actor);
    if (!acc) {
      acc = {
        actor_id: actor,
        display_name: '',
        anonIds: new Set<string>(),
        sessions: new Map(),
        intervals: [],
        raw_active_ms: 0,
        pageview_count: 0,
        custom_event_count: 0,
        write_action_count: 0,
        write_success_count: 0,
        write_error_count: 0,
        ai_tool_call_count: 0,
        js_error_count: 0,
        api_error_count: 0,
        first_seen_ms: r.event_time_ms,
        first_seen: r.event_time,
        last_seen_ms: r.event_time_ms,
        last_seen: r.event_time,
        brands: new Set<string>(),
        runtime_modes: new Set<string>(),
        modules: new Map(),
        daily: new Map(),
      };
      byActor.set(actor, acc);
    }

    if (r.anonymous_id) acc.anonIds.add(r.anonymous_id);
    if (!acc.display_name) {
      const candidate =
        r.props_str.display_name ||
        r.props_str.displayName ||
        r.props_str.user_name ||
        r.props_str.name ||
        '';
      if (candidate) acc.display_name = candidate;
    }
    if (r.props_str.brand) acc.brands.add(r.props_str.brand);
    if (r.props_str.runtime_mode) acc.runtime_modes.add(r.props_str.runtime_mode);

    if (r.event_time_ms < acc.first_seen_ms) {
      acc.first_seen_ms = r.event_time_ms;
      acc.first_seen = r.event_time;
    }
    if (r.event_time_ms > acc.last_seen_ms) {
      acc.last_seen_ms = r.event_time_ms;
      acc.last_seen = r.event_time;
    }

    // Track session wall span
    const sess = acc.sessions.get(r.session_id);
    if (!sess) {
      acc.sessions.set(r.session_id, { startMs: r.event_time_ms, endMs: r.event_time_ms });
    } else {
      if (r.event_time_ms < sess.startMs) sess.startMs = r.event_time_ms;
      if (r.event_time_ms > sess.endMs) sess.endMs = r.event_time_ms;
    }

    const dayKey = r.event_time.slice(0, 10);
    let day = acc.daily.get(dayKey);
    if (!day) {
      day = {
        date: dayKey,
        intervals: [],
        raw_active_ms: 0,
        sessions: new Map(),
        pageviews: 0,
        write_actions: 0,
        errors: 0,
      };
      acc.daily.set(dayKey, day);
    }
    const daySess = day.sessions.get(r.session_id);
    if (!daySess) {
      day.sessions.set(r.session_id, { startMs: r.event_time_ms, endMs: r.event_time_ms });
    } else {
      if (r.event_time_ms < daySess.startMs) daySess.startMs = r.event_time_ms;
      if (r.event_time_ms > daySess.endMs) daySess.endMs = r.event_time_ms;
    }

    const mod = resolveRowModule(r, pathCache);
    let modAcc = acc.modules.get(mod.module_key);
    if (!modAcc) {
      modAcc = {
        module_group: mod.module_group,
        module_key: mod.module_key,
        module_label: mod.module_label,
        active_ms: 0,
        wall_ms: 0,
        visit_count: 0,
        write_action_count: 0,
        write_error_count: 0,
      };
      acc.modules.set(mod.module_key, modAcc);
    }

    const iv = extractActiveInterval(r);
    if (iv) {
      acc.intervals.push(iv);
      acc.raw_active_ms += r.active_duration_ms;
      day.intervals.push(iv);
      day.raw_active_ms += r.active_duration_ms;
      modAcc.active_ms += r.active_duration_ms;
      modAcc.wall_ms += extractWallDurationMs(r);
    }

    if (r.event_type === '$pageview') {
      acc.pageview_count++;
      day.pageviews++;
      modAcc.visit_count++;
    } else if (r.event_type === 'custom') {
      acc.custom_event_count++;
      if (isWriteActionEvent(r)) {
        acc.write_action_count++;
        day.write_actions++;
        modAcc.write_action_count++;
        if (isWriteSuccessEvent(r)) {
          acc.write_success_count++;
        } else {
          acc.write_error_count++;
          modAcc.write_error_count++;
          day.errors++;
        }
      }
      if (isAiToolEvent(r)) {
        acc.ai_tool_call_count++;
      }
    } else if (r.event_type === '$error') {
      acc.js_error_count++;
      day.errors++;
    } else if (r.event_type === '$network' && (r.http_status >= 400 || r.http_status === 0)) {
      acc.api_error_count++;
      day.errors++;
    }
  }

  let results: UserActivitySummary[] = [];
  const normalizedActorQuery = filter.actorQuery?.trim().toLowerCase() || '';
  for (const acc of byActor.values()) {
    if (normalizedActorQuery) {
      const matched =
        acc.actor_id.toLowerCase().includes(normalizedActorQuery) ||
        acc.display_name.toLowerCase().includes(normalizedActorQuery) ||
        Array.from(acc.anonIds).some((id) => id.toLowerCase().includes(normalizedActorQuery));
      if (!matched) continue;
    }

    let wall_span_ms = 0;
    for (const s of acc.sessions.values()) {
      wall_span_ms += Math.max(0, s.endMs - s.startMs);
    }

    const deduped_active_ms = mergeActiveIntervals(acc.intervals);

    const daily_breakdown: UserDailyBreakdownItem[] = Array.from(acc.daily.values())
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => {
        let dayWall = 0;
        for (const s of d.sessions.values()) {
          dayWall += Math.max(0, s.endMs - s.startMs);
        }
        return {
          date: d.date,
          deduped_active_ms: mergeActiveIntervals(d.intervals),
          raw_active_ms: d.raw_active_ms,
          wall_span_ms: dayWall,
          sessions: d.sessions.size,
          pageviews: d.pageviews,
          write_actions: d.write_actions,
          errors: d.errors,
        };
      });

    const top_modules = Array.from(acc.modules.values())
      .filter((m) => m.active_ms > 0 || m.visit_count > 0 || m.write_action_count > 0)
      .sort((a, b) => b.active_ms - a.active_ms || b.visit_count - a.visit_count)
      .slice(0, 15);

    results.push({
      project_id: projectId,
      actor_id: acc.actor_id,
      display_name: acc.display_name || acc.actor_id,
      linked_anonymous_ids: Array.from(acc.anonIds),
      session_count: acc.sessions.size,
      active_days: acc.daily.size,
      deduped_active_ms,
      raw_active_ms: acc.raw_active_ms,
      wall_span_ms: Math.max(wall_span_ms, deduped_active_ms),
      pageview_count: acc.pageview_count,
      custom_event_count: acc.custom_event_count,
      write_action_count: acc.write_action_count,
      write_success_count: acc.write_success_count,
      write_error_count: acc.write_error_count,
      ai_tool_call_count: acc.ai_tool_call_count,
      js_error_count: acc.js_error_count,
      api_error_count: acc.api_error_count,
      first_seen: acc.first_seen,
      last_seen: acc.last_seen,
      brands: Array.from(acc.brands),
      runtime_modes: Array.from(acc.runtime_modes),
      top_modules,
      daily_breakdown,
    });
  }

  results.sort(
    (a, b) => b.deduped_active_ms - a.deduped_active_ms || b.session_count - a.session_count
  );
  const total_active_users = results.length;
  const total_deduped_active_ms = results.reduce((sum, u) => sum + u.deduped_active_ms, 0);
  if (filter.limit && filter.limit > 0) {
    results = results.slice(0, filter.limit);
  }
  return {
    users: results,
    total_active_users,
    total_deduped_active_ms,
  };
}

export function computeUserActivitySummaries(
  projectId: string,
  rawRows: AnalyticsEventRow[],
  filter: UserActivityQueryFilter
): UserActivitySummary[] {
  return computeUserActivityReport(projectId, rawRows, filter).users;
}

export function computeModuleUsageReport(
  projectId: string,
  rawRows: AnalyticsEventRow[],
  filter: ModuleUsageQueryFilter
): ModuleUsageReport {
  return computeModuleUsageReportInternal(projectId, rawRows, filter).report;
}

function computeModuleUsageReportInternal(
  projectId: string,
  rawRows: AnalyticsEventRow[],
  filter: ModuleUsageQueryFilter
): {
  report: ModuleUsageReport;
  allVisitActiveSamples: number[];
  allFirstWriteSamples: number[];
} {
  const groupBy = filter.groupBy ?? 'module_key';
  const matchedActors = collectMatchingActorIds(rawRows, filter);
  const pathCache = new Map<string, DerivedPathInfo>();
  const prepared: Array<{ row: AnalyticsEventRow; mod: ResolvedRowModule }> = [];
  let isSorted = true;
  let prevTs = -Infinity;
  let prevSeq = -Infinity;

  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i];
    if (!matchesCommonFilters(r, filter)) continue;
    if (matchedActors && !matchedActors.has(r.resolved_actor_id)) continue;
    const mod = resolveRowModule(r, pathCache);
    if (filter.moduleGroup && mod.module_group !== filter.moduleGroup) continue;
    if (filter.moduleKey && mod.module_key !== filter.moduleKey) continue;
    if (isSorted) {
      if (r.client_ts < prevTs || (r.client_ts === prevTs && r.seq_id < prevSeq)) {
        isSorted = false;
      } else {
        prevTs = r.client_ts;
        prevSeq = r.seq_id;
      }
    }
    prepared.push({ row: r, mod });
  }
  if (!isSorted) {
    prepared.sort((a, b) => a.row.client_ts - b.row.client_ts || a.row.seq_id - b.row.seq_id);
  }

  interface VisitState {
    groupKey: string;
    module_group: string;
    module_key: string;
    module_label: string;
    sub_module: string;
    normalized_path: string;
    actor_id: string;
    session_id: string;
    enterTs: number;
    lastSliceEndTs: number;
    activeMs: number;
    wallMs: number;
    firstWriteRecorded: boolean;
    firstWriteMs: number | null;
  }

  interface BucketAcc {
    module_group: string;
    module_key: string;
    module_label: string;
    sub_module: string;
    normalized_path: string;
    actor_id?: string;
    actors: Set<string>;
    sessions: Set<string>;
    visitActiveSamples: number[];
    firstWriteSamples: number[];
    visit_count: number;
    total_active_ms: number;
    total_wall_ms: number;
    write_action_count: number;
    write_success_count: number;
    write_error_count: number;
    ai_tool_call_count: number;
    ai_tool_total_ms: number;
    js_error_count: number;
    api_error_count: number;
  }

  const buckets = new Map<string, BucketAcc>();
  const activeVisitByTab = new Map<string, VisitState>();

  const computeGroupKey = (mod: ResolvedRowModule, actorId: string): string => {
    if (groupBy === 'module_group') return mod.module_group;
    if (groupBy === 'sub_module') return `${mod.module_key}::${mod.sub_module || '(default)'}`;
    if (groupBy === 'actor') return `${actorId}::${mod.module_key}`;
    return mod.module_key;
  };

  const getOrCreateBucket = (
    groupKey: string,
    mod: ResolvedRowModule,
    actorId: string
  ): BucketAcc => {
    let b = buckets.get(groupKey);
    if (!b) {
      const rowMeta =
        groupBy === 'module_group'
          ? {
              module_group: mod.module_group,
              module_key: mod.module_group,
              module_label: mod.module_group,
              sub_module: '',
              normalized_path: `/${mod.module_group}`,
            }
          : groupBy === 'sub_module'
            ? {
                module_group: mod.module_group,
                module_key: mod.module_key,
                module_label: mod.module_label,
                sub_module: mod.sub_module || '(default)',
                normalized_path: mod.normalized_path,
              }
            : groupBy === 'actor'
              ? {
                  module_group: mod.module_group,
                  module_key: mod.module_key,
                  module_label: mod.module_label,
                  sub_module: '',
                  normalized_path: mod.normalized_path,
                  actor_id: actorId,
                }
              : {
                  module_group: mod.module_group,
                  module_key: mod.module_key,
                  module_label: mod.module_label,
                  sub_module: '',
                  normalized_path: mod.normalized_path,
                };
      b = {
        ...rowMeta,
        actors: new Set<string>(),
        sessions: new Set<string>(),
        visitActiveSamples: [],
        firstWriteSamples: [],
        visit_count: 0,
        total_active_ms: 0,
        total_wall_ms: 0,
        write_action_count: 0,
        write_success_count: 0,
        write_error_count: 0,
        ai_tool_call_count: 0,
        ai_tool_total_ms: 0,
        js_error_count: 0,
        api_error_count: 0,
      };
      buckets.set(groupKey, b);
    }
    return b;
  };

  const finalizeVisit = (tabKey: string) => {
    const visit = activeVisitByTab.get(tabKey);
    if (!visit) return;
    const b = buckets.get(visit.groupKey);
    if (b) {
      b.visitActiveSamples.push(visit.activeMs);
      if (visit.firstWriteMs !== null) {
        b.firstWriteSamples.push(visit.firstWriteMs);
      }
    }
    activeVisitByTab.delete(tabKey);
  };

  for (let i = 0; i < prepared.length; i++) {
    const { row: r, mod } = prepared[i];
    const groupKey = computeGroupKey(mod, r.resolved_actor_id);
    const b = getOrCreateBucket(groupKey, mod, r.resolved_actor_id);
    const tabKey = `${r.session_id}::${r.tab_id}`;

    b.actors.add(r.resolved_actor_id);
    b.sessions.add(r.session_id);

    if (r.event_type === '$pageview' || (r.event_type === '$subview' && groupBy === 'sub_module')) {
      finalizeVisit(tabKey);
      b.visit_count++;
      activeVisitByTab.set(tabKey, {
        groupKey,
        module_group: mod.module_group,
        module_key: mod.module_key,
        module_label: mod.module_label,
        sub_module: mod.sub_module,
        normalized_path: mod.normalized_path,
        actor_id: r.resolved_actor_id,
        session_id: r.session_id,
        enterTs: r.event_time_ms,
        lastSliceEndTs: r.event_time_ms,
        activeMs: 0,
        wallMs: 0,
        firstWriteRecorded: false,
        firstWriteMs: null,
      });
    }

    if (r.active_duration_ms > 0) {
      const wall = extractWallDurationMs(r);
      b.total_active_ms += r.active_duration_ms;
      b.total_wall_ms += wall;
      const curVisit = activeVisitByTab.get(tabKey);
      if (curVisit && curVisit.groupKey === groupKey) {
        curVisit.activeMs += r.active_duration_ms;
        curVisit.wallMs += wall;
        const sliceEnd = r.props_num.active_end_ts;
        curVisit.lastSliceEndTs = Math.max(
          curVisit.lastSliceEndTs,
          Number.isFinite(sliceEnd) && sliceEnd > 0 ? sliceEnd : r.event_time_ms
        );
      }
    }

    if (r.event_type === 'custom') {
      if (isWriteActionEvent(r)) {
        b.write_action_count++;
        if (isWriteSuccessEvent(r)) {
          b.write_success_count++;
          const curVisit = activeVisitByTab.get(tabKey);
          if (curVisit && curVisit.groupKey === groupKey && !curVisit.firstWriteRecorded) {
            curVisit.firstWriteRecorded = true;
            const elapsed = Math.max(0, r.event_time_ms - curVisit.enterTs);
            if (curVisit.activeMs > 0) {
              const tailDelta = Math.max(0, r.event_time_ms - curVisit.lastSliceEndTs);
              curVisit.firstWriteMs = Math.min(elapsed, curVisit.activeMs + Math.min(tailDelta, 60_000));
            } else {
              curVisit.firstWriteMs = elapsed;
            }
          }
        } else {
          b.write_error_count++;
        }
      }
      if (isAiToolEvent(r)) {
        b.ai_tool_call_count++;
        b.ai_tool_total_ms += Number(r.props_num.duration_ms ?? r.net_duration_ms ?? 0);
      }
    } else if (r.event_type === '$error') {
      b.js_error_count++;
    } else if (r.event_type === '$network' && (r.http_status >= 400 || r.http_status === 0)) {
      b.api_error_count++;
    }

    if (r.event_type === '$pageleave' && r.props_str.leave_reason === 'spa_navigation') {
      finalizeVisit(tabKey);
    }
  }

  for (const tabKey of Array.from(activeVisitByTab.keys())) {
    finalizeVisit(tabKey);
  }

  let total_active_ms = 0;
  let total_visits = 0;
  let total_write_actions = 0;

  const allVisitActiveSamples: number[] = [];
  const allFirstWriteSamples: number[] = [];
  const outRows: ModuleUsageRow[] = Array.from(buckets.values())
    .map((b) => {
      const visits = Math.max(b.visit_count, b.visitActiveSamples.length);
      total_active_ms += b.total_active_ms;
      total_visits += visits;
      total_write_actions += b.write_action_count;
      for (const s of b.visitActiveSamples) allVisitActiveSamples.push(s);
      for (const fw of b.firstWriteSamples) allFirstWriteSamples.push(fw);

      const avgFirstWrite =
        b.firstWriteSamples.length > 0
          ? Math.round(
              b.firstWriteSamples.reduce((s, v) => s + v, 0) / b.firstWriteSamples.length
            )
          : null;
      const p50FirstWrite =
        b.firstWriteSamples.length > 0 ? computePercentile(b.firstWriteSamples, 50) : null;

      return {
        module_group: b.module_group,
        module_key: b.module_key,
        module_label: b.module_label,
        sub_module: b.sub_module,
        normalized_path: b.normalized_path,
        ...(b.actor_id ? { actor_id: b.actor_id } : {}),
        unique_actors: b.actors.size,
        session_count: b.sessions.size,
        visit_count: visits,
        total_active_ms: b.total_active_ms,
        avg_active_ms_per_visit: visits > 0 ? Math.round(b.total_active_ms / visits) : 0,
        p50_visit_active_ms: computePercentile(b.visitActiveSamples, 50),
        p90_visit_active_ms: computePercentile(b.visitActiveSamples, 90),
        total_wall_ms: b.total_wall_ms,
        write_action_count: b.write_action_count,
        write_success_count: b.write_success_count,
        write_error_count: b.write_error_count,
        avg_first_write_ms: avgFirstWrite,
        p50_first_write_ms: p50FirstWrite,
        ai_tool_call_count: b.ai_tool_call_count,
        ai_tool_total_ms: Math.round(b.ai_tool_total_ms),
        js_error_count: b.js_error_count,
        api_error_count: b.api_error_count,
      };
    })
    .sort((a, b) => b.total_active_ms - a.total_active_ms || b.visit_count - a.visit_count);

  return {
    report: {
      project_id: projectId,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
      group_by: groupBy,
      total_active_ms,
      total_visits,
      total_write_actions,
      rows: outRows,
    },
    allVisitActiveSamples,
    allFirstWriteSamples,
  };
}

function computeCohortSnapshot(
  projectId: string,
  label: string,
  rows: AnalyticsEventRow[],
  fromTsMs: number,
  toTsMs: number,
  moduleGroup?: string,
  moduleKey?: string
): CohortMetricSnapshot {
  const filtered = rows.filter((r) => {
    const mod = resolveRowModule(r);
    if (moduleGroup && mod.module_group !== moduleGroup) return false;
    if (moduleKey && mod.module_key !== moduleKey) return false;
    return true;
  });

  const users = computeUserActivitySummaries(projectId, filtered, {
    projectId,
    fromTsMs,
    toTsMs,
  });
  const { report: modReport, allVisitActiveSamples, allFirstWriteSamples } =
    computeModuleUsageReportInternal(projectId, filtered, {
      projectId,
      fromTsMs,
      toTsMs,
      moduleGroup,
      moduleKey,
      groupBy: 'module_key',
    });

  const totalDeduped = users.reduce((s, u) => s + u.deduped_active_ms, 0);
  const totalSessions = users.reduce((s, u) => s + u.session_count, 0);
  const writeActions = users.reduce((s, u) => s + u.write_action_count, 0);
  const writeErrors = users.reduce((s, u) => s + u.write_error_count, 0);
  const aiCalls = users.reduce((s, u) => s + u.ai_tool_call_count, 0);
  const totalErrors = users.reduce(
    (s, u) => s + u.js_error_count + u.api_error_count + u.write_error_count,
    0
  );

  return {
    label,
    unique_actors: users.length,
    session_count: totalSessions,
    total_deduped_active_ms: totalDeduped,
    avg_active_ms_per_actor: users.length > 0 ? Math.round(totalDeduped / users.length) : 0,
    avg_active_ms_per_session: totalSessions > 0 ? Math.round(totalDeduped / totalSessions) : 0,
    visit_count: modReport.total_visits,
    p50_visit_active_ms: computePercentile(allVisitActiveSamples, 50),
    p90_visit_active_ms: computePercentile(allVisitActiveSamples, 90),
    write_action_count: writeActions,
    write_error_rate_pct:
      writeActions > 0 ? Number(((writeErrors / writeActions) * 100).toFixed(2)) : 0,
    avg_first_write_ms:
      allFirstWriteSamples.length > 0
        ? Math.round(
            allFirstWriteSamples.reduce((s, v) => s + v, 0) / allFirstWriteSamples.length
          )
        : null,
    ai_tool_call_count: aiCalls,
    error_count: totalErrors,
  };
}

function filterRowsForCohortSelector(
  rows: AnalyticsEventRow[],
  req: CohortCompareRequest,
  sel: CohortCompareRequest['left']
): AnalyticsEventRow[] {
  const start = sel.from_ts_ms ?? req.from_ts_ms;
  const end = sel.to_ts_ms ?? req.to_ts_ms;
  return rows.filter((r) => {
    if (r.event_time_ms < start || r.event_time_ms > end) return false;
    if (req.dimension === 'time_window') return true;
    const val = (sel.value || '').toLowerCase();
    if (!val) return true;
    if (req.dimension === 'brand') return (r.props_str.brand || '').toLowerCase() === val;
    if (req.dimension === 'runtime_mode') {
      return (r.props_str.runtime_mode || '').toLowerCase() === val;
    }
    if (req.dimension === 'actor_id') return r.resolved_actor_id.toLowerCase() === val;
    if (req.dimension === 'release_version') return r.release_version.toLowerCase() === val;
    return true;
  });
}

export function computeCohortComparisonFromSplitRows(
  leftSourceRows: AnalyticsEventRow[],
  rightSourceRows: AnalyticsEventRow[],
  req: CohortCompareRequest
): CohortCompareResult {
  const leftLabel = req.left.label || req.left.value || 'Cohort A';
  const rightLabel = req.right.label || req.right.value || 'Cohort B';

  const left = computeCohortSnapshot(
    req.project_id,
    leftLabel,
    filterRowsForCohortSelector(leftSourceRows, req, req.left),
    req.left.from_ts_ms ?? req.from_ts_ms,
    req.left.to_ts_ms ?? req.to_ts_ms,
    req.module_group,
    req.module_key
  );
  const right = computeCohortSnapshot(
    req.project_id,
    rightLabel,
    filterRowsForCohortSelector(rightSourceRows, req, req.right),
    req.right.from_ts_ms ?? req.from_ts_ms,
    req.right.to_ts_ms ?? req.to_ts_ms,
    req.module_group,
    req.module_key
  );

  return {
    project_id: req.project_id,
    dimension: req.dimension,
    module_filter: req.module_key || req.module_group,
    left,
    right,
    deltas: {
      avg_active_ms_per_actor_pct: pctDelta(
        left.avg_active_ms_per_actor,
        right.avg_active_ms_per_actor
      ),
      p50_visit_active_ms_pct: pctDelta(left.p50_visit_active_ms, right.p50_visit_active_ms),
      write_error_rate_pp: Number(
        (right.write_error_rate_pct - left.write_error_rate_pct).toFixed(2)
      ),
      avg_first_write_ms_pct: pctDelta(left.avg_first_write_ms, right.avg_first_write_ms),
    },
  };
}

export function computeCohortComparison(
  allRows: AnalyticsEventRow[],
  req: CohortCompareRequest
): CohortCompareResult {
  return computeCohortComparisonFromSplitRows(allRows, allRows, req);
}

export function buildSessionNarrative(params: {
  projectId: string;
  scope: 'session' | 'actor';
  targetId: string;
  events: TimelineEvent[];
  replayChunks: ReplayChunkMeta[];
  maxSteps?: number;
}): SessionNarrativeResult {
  const { projectId, scope, targetId, events, replayChunks } = params;
  const maxSteps = Math.min(200, Math.max(10, params.maxSteps ?? 80));

  if (events.length === 0) {
    return {
      project_id: projectId,
      scope,
      target_id: targetId,
      actor_id: scope === 'actor' ? targetId : '',
      session_ids: scope === 'session' ? [targetId] : [],
      start_time: '',
      end_time: '',
      deduped_active_ms: 0,
      wall_span_ms: 0,
      total_raw_events: 0,
      collapsed_heartbeats: 0,
      summary_text: 'No recorded events found in the specified window.',
      module_segments: [],
      steps: [],
      replay_hints: [],
    };
  }

  const sorted = [...events].sort((a, b) => a.client_ts - b.client_ts || a.seq_id - b.seq_id);
  const firstTs = sorted[0].event_time_ms;
  const sessionIds = Array.from(new Set(sorted.map((e) => e.session_id)));
  const actorId = sorted[sorted.length - 1].resolved_actor_id || sorted[0].resolved_actor_id;

  const intervals: TimeInterval[] = [];
  const sessionSpans = new Map<string, { start: number; end: number }>();
  const moduleSegments: NarrativeModuleSegment[] = [];
  const steps: NarrativeStep[] = [];
  let collapsedHeartbeats = 0;

  let totalWrites = 0;
  let failedWrites = 0;
  let aiCalls = 0;
  let totalErrors = 0;

  const errorOffsetsBySessionTab = new Map<string, number[]>();

  const findOrOpenSegment = (ev: TimelineEvent): NarrativeModuleSegment => {
    const mod = resolveRowModule(ev);
    const last = moduleSegments[moduleSegments.length - 1];
    if (
      last &&
      last.module_key === mod.module_key &&
      last.sub_module === mod.sub_module &&
      last.tab_id === ev.tab_id &&
      ev.event_type !== '$pageview'
    ) {
      last.left_at = ev.event_time;
      return last;
    }
    const seg: NarrativeModuleSegment = {
      module_group: mod.module_group,
      module_key: mod.module_key,
      module_label: mod.module_label,
      sub_module: mod.sub_module,
      url_path: mod.normalized_path,
      tab_id: ev.tab_id,
      entered_at: ev.event_time,
      left_at: ev.event_time,
      active_ms: 0,
      wall_ms: 0,
      write_success_count: 0,
      write_error_count: 0,
      ai_tool_call_count: 0,
      error_count: 0,
    };
    moduleSegments.push(seg);
    return seg;
  };

  for (const ev of sorted) {
    const span = sessionSpans.get(ev.session_id);
    if (!span) {
      sessionSpans.set(ev.session_id, { start: ev.event_time_ms, end: ev.event_time_ms });
    } else {
      if (ev.event_time_ms < span.start) span.start = ev.event_time_ms;
      if (ev.event_time_ms > span.end) span.end = ev.event_time_ms;
    }

    const iv = extractActiveInterval(ev);
    if (iv) intervals.push(iv);

    const mod = resolveRowModule(ev);
    const seg = findOrOpenSegment(ev);
    if (ev.active_duration_ms > 0) {
      seg.active_ms += ev.active_duration_ms;
      seg.wall_ms += extractWallDurationMs(ev);
    }

    const offsetSec = Math.max(0, Number(((ev.event_time_ms - firstTs) / 1000).toFixed(1)));
    const pushStep = (step: Omit<NarrativeStep, 'offset_sec' | 'timestamp' | 'session_id' | 'tab_id' | 'module_key' | 'seek_replay_offset_ms'>) => {
      if (steps.length >= maxSteps) return;
      steps.push({
        offset_sec: offsetSec,
        timestamp: ev.event_time,
        session_id: ev.session_id,
        tab_id: ev.tab_id,
        module_key: mod.module_key,
        seek_replay_offset_ms: ev.seek_replay_offset_ms,
        ...step,
      });
    };

    const recordReplayErrorOffset = () => {
      if (ev.seek_replay_offset_ms >= 0) {
        const key = `${ev.session_id}::${ev.tab_id}`;
        const arr = errorOffsetsBySessionTab.get(key) ?? [];
        arr.push(ev.seek_replay_offset_ms);
        errorOffsetsBySessionTab.set(key, arr);
      }
    };

    if (ev.event_type === '$heartbeat') {
      collapsedHeartbeats++;
      continue;
    }

    if (ev.event_type === '$pageleave') {
      collapsedHeartbeats++;
      continue;
    }

    if (ev.event_type === '$pageview') {
      pushStep({
        category: 'navigation',
        summary: `Enter ${mod.module_label} (${mod.normalized_path})${mod.sub_module ? ` [tab: ${mod.sub_module}]` : ''}`,
      });
    } else if (ev.event_type === '$subview') {
      pushStep({
        category: 'submodule',
        summary: `Switch sub-module ${ev.props_str.prev_sub_module || '(default)'} -> ${mod.sub_module || '(default)'}`,
      });
    } else if (ev.event_type === '$identify') {
      pushStep({
        category: 'identify',
        summary: `Authenticated as ${ev.resolved_actor_id}`,
      });
    } else if (ev.event_type === '$error') {
      seg.error_count++;
      totalErrors++;
      recordReplayErrorOffset();
      pushStep({
        category: 'error',
        summary: `JS Error: ${ev.error_message || ev.event_name}`,
        detail: { fingerprint: ev.error_fingerprint },
      });
    } else if (ev.event_type === '$network') {
      const isErr = ev.http_status >= 400 || ev.http_status === 0;
      if (isErr) {
        seg.error_count++;
        totalErrors++;
        recordReplayErrorOffset();
      }
      pushStep({
        category: 'error',
        summary: `API ${isErr ? 'Error' : 'Slow'}: ${ev.error_message || `${ev.http_status} (${ev.net_duration_ms}ms)`}`,
        detail: {
          http_status: ev.http_status,
          duration_ms: ev.net_duration_ms,
          trace_id: ev.trace_id || undefined,
        },
      });
    } else if (ev.event_type === 'custom') {
      if (isAiToolEvent(ev)) {
        seg.ai_tool_call_count++;
        aiCalls++;
        const ok = isWriteSuccessEvent(ev);
        const dur = Number(ev.props_num.duration_ms ?? ev.net_duration_ms ?? 0);
        pushStep({
          category: 'ai_tool',
          summary: `AI Tool ${ev.props_str.api_path || ev.event_name} ${ok ? 'succeeded' : 'failed'} (${dur}ms)`,
          detail: { api_path: ev.props_str.api_path, duration_ms: dur, biz_success: ok },
        });
      } else if (isWriteActionEvent(ev)) {
        totalWrites++;
        const ok = isWriteSuccessEvent(ev);
        if (ok) {
          seg.write_success_count++;
        } else {
          seg.write_error_count++;
          failedWrites++;
          totalErrors++;
          recordReplayErrorOffset();
        }
        const apiPath = ev.props_str.api_path || ev.event_name;
        const method = ev.props_str.method || 'WRITE';
        const dur = Number(ev.props_num.duration_ms ?? ev.net_duration_ms ?? 0);
        const errMsg = ev.props_str.biz_error_message || ev.error_message || '';
        pushStep({
          category: 'write',
          summary: `${method} ${apiPath} -> ${ok ? 'OK' : `FAILED (${ev.props_str.biz_error_code || ev.http_status}${errMsg ? `: ${errMsg}` : ''})`} (${dur}ms)`,
          detail: {
            method,
            api_path: apiPath,
            biz_success: ok,
            entity_type: ev.props_str.entity_type || undefined,
            entity_id: ev.props_str.entity_id || undefined,
          },
        });
      } else {
        pushStep({
          category: 'custom',
          summary: `Event ${ev.event_name}`,
          detail: { ...ev.props_str, ...ev.props_num },
        });
      }
    }
  }

  const dedupedActiveMs = mergeActiveIntervals(intervals);
  let wallSpanMs = 0;
  for (const s of sessionSpans.values()) {
    wallSpanMs += Math.max(0, s.end - s.start);
  }
  wallSpanMs = Math.max(wallSpanMs, dedupedActiveMs);

  const uniqueModules = new Set(moduleSegments.map((s) => s.module_key));
  const topSeg = [...moduleSegments].sort((a, b) => b.active_ms - a.active_ms)[0];

  const summaryParts = [
    `Actor ${actorId} stayed ${formatDurationShort(dedupedActiveMs)} active (${formatDurationShort(wallSpanMs)} wall span) across ${sessionIds.length} session(s) and ${uniqueModules.size} module(s).`,
    topSeg && topSeg.active_ms > 0
      ? `Most time spent in ${topSeg.module_label} (${topSeg.module_key}: ${formatDurationShort(topSeg.active_ms)}).`
      : '',
    `Write actions: ${totalWrites} (${failedWrites} failed).`,
    aiCalls > 0 ? `AI tool calls: ${aiCalls}.` : '',
    totalErrors > 0 ? `Total errors/failures: ${totalErrors}.` : 'No errors recorded.',
  ].filter(Boolean);

  // Build replay hints per (session, tab)
  const replayTabSet = new Set(replayChunks.map((c) => `${c.session_id}::${c.tab_id}`));
  const seenSessionTabs = new Set(sorted.map((e) => `${e.session_id}::${e.tab_id}`));
  const replay_hints = Array.from(seenSessionTabs).map((key) => {
    const [sid, tid] = key.split('::');
    return {
      session_id: sid,
      tab_id: tid,
      has_replay: replayTabSet.has(key),
      error_seek_offsets_ms: errorOffsetsBySessionTab.get(key) ?? [],
    };
  });

  return {
    project_id: projectId,
    scope,
    target_id: targetId,
    actor_id: actorId,
    session_ids: sessionIds,
    start_time: sorted[0].event_time,
    end_time: sorted[sorted.length - 1].event_time,
    deduped_active_ms: dedupedActiveMs,
    wall_span_ms: wallSpanMs,
    total_raw_events: sorted.length,
    collapsed_heartbeats: collapsedHeartbeats,
    summary_text: summaryParts.join(' '),
    module_segments: moduleSegments,
    steps,
    replay_hints,
  };
}
