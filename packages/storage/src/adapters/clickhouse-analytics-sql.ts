import type {
  CohortCompareRequest,
  CohortMetricSnapshot,
  ModuleUsageReport,
  ModuleUsageRow,
  UserActivityReport,
  UserActivitySummary,
  UserDailyBreakdownItem,
  UserModuleBreakdownItem,
} from '@prooftrace/protocol';
import type { ModuleUsageQueryFilter, UserActivityQueryFilter } from '../analytics-compute.js';

export interface BuiltClickHouseQuery {
  query: string;
  query_params: Record<string, unknown>;
}

/**
 * Unwraps ClickHouse HTTP response payloads into plain row objects.
 * Supports both `JSONCompact` (`{ meta, data }`, single V8 JSON.parse with ~35% smaller wire size)
 * and `JSONEachRow` / test-mock arrays (`T[]`).
 */
export function unwrapClickHouseJsonRows<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) {
    return raw as T[];
  }
  if (
    raw &&
    typeof raw === 'object' &&
    Array.isArray((raw as { data?: unknown }).data) &&
    Array.isArray((raw as { meta?: unknown }).meta)
  ) {
    const compact = raw as {
      meta: Array<{ name: string }>;
      data: unknown[][];
    };
    const colCount = compact.meta.length;
    const cols = new Array<string>(colCount);
    for (let i = 0; i < colCount; i++) {
      cols[i] = compact.meta[i].name;
    }
    const data = compact.data;
    const out = new Array<T>(data.length);
    for (let r = 0; r < data.length; r++) {
      const tuple = data[r];
      const obj: Record<string, unknown> = {};
      for (let c = 0; c < colCount; c++) {
        obj[cols[c]] = tuple[c];
      }
      out[r] = obj as T;
    }
    return out;
  }
  return [];
}

/**
 * Resolves canonical actor ID consistently across all ClickHouse analytics queries,
 * defending against empty-string dictionary misses collapsing distinct anonymous users.
 */
export const CH_RESOLVED_ACTOR_EXPR = `coalesce(
  nullIf(user_id, ''),
  nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''),
  anonymous_id
)`;

/**
 * Selective primitive PREWHERE block aligned with `events` primary key:
 * `ORDER BY (project_id, event_type, event_name, toStartOfHour(event_time), session_id, client_ts, seq_id)`.
 * Skips high-volume `$vital` / `$frustration` / 2xx `$network` rows before decompressing `props_str`/`props_num`.
 */
export const CH_ANALYTICS_PREWHERE = `PREWHERE project_id = {projectId:String}
  AND event_type IN ('$pageview', '$pageleave', '$heartbeat', '$subview', 'custom', '$error', '$identify', '$network')
  AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
  AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
  AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
  AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
  AND (event_type != '$network' OR http_status >= 400 OR http_status = 0)`;

const CH_IS_WRITE_EXPR = `(
  (event_name = '$api_action' AND (props_str['is_mutation'] = 'true' OR (mapContains(props_num, 'is_mutation') AND props_num['is_mutation'] = 1)))
  OR event_name IN ('config.complete', 'config.submit')
)`;

const CH_IS_WRITE_SUCCESS_EXPR = `if(
  event_name = '$api_action',
  (props_str['biz_success'] = 'true' OR (mapContains(props_num, 'biz_success') AND props_num['biz_success'] = 1)),
  props_str['status'] = 'success'
)`;

const CH_IS_AI_TOOL_EXPR = `(event_name = '$api_action' AND props_str['category'] = 'ai_tool')`;

const CH_DISPLAY_NAME_EXPR = `coalesce(
  nullIf(props_str['display_name'], ''),
  nullIf(props_str['displayName'], ''),
  nullIf(props_str['user_name'], ''),
  props_str['name']
)`;

const CH_WALL_DURATION_EXPR = `if(
  mapContains(props_num, 'wall_duration_ms') AND isFinite(props_num['wall_duration_ms']) AND props_num['wall_duration_ms'] >= 0,
  toUInt64(round(props_num['wall_duration_ms'])),
  if(
    mapContains(props_num, 'total_duration_ms') AND isFinite(props_num['total_duration_ms']) AND props_num['total_duration_ms'] >= 0,
    toUInt64(round(props_num['total_duration_ms'])),
    toUInt64(active_duration_ms)
  )
)`;

const CH_IV_START_EXPR = `if(
  mapContains(props_num, 'active_start_ts') AND mapContains(props_num, 'active_end_ts')
    AND isFinite(props_num['active_start_ts']) AND isFinite(props_num['active_end_ts'])
    AND props_num['active_end_ts'] > props_num['active_start_ts'],
  toInt64(floor(props_num['active_start_ts'])),
  toInt64(toUnixTimestamp64Milli(event_time)) - toInt64(active_duration_ms)
)`;

const CH_IV_END_EXPR = `least(
  if(
    mapContains(props_num, 'active_start_ts') AND mapContains(props_num, 'active_end_ts')
      AND isFinite(props_num['active_start_ts']) AND isFinite(props_num['active_end_ts'])
      AND props_num['active_end_ts'] > props_num['active_start_ts'],
    toInt64(floor(props_num['active_end_ts'])),
    toInt64(toUnixTimestamp64Milli(event_time))
  ),
  (${CH_IV_START_EXPR}) + toInt64(86400000)
)`;

/**
 * Exact SQL equivalent of `resolveRowModule` + `deriveDefaultModuleFromPath`.
 */
const CH_MODULE_PROJECTION_SQL = `
  if(props_str['normalized_path'] != '', props_str['normalized_path'], if(toString(url_path) != '', toString(url_path), '/')) AS _raw_path,
  replaceRegexpOne(
    replaceRegexpAll(
      if(startsWith(trimBoth(_raw_path), '/'), trimBoth(_raw_path), concat('/', trimBoth(_raw_path))),
      '/{2,}',
      '/'
    ),
    '/+$',
    ''
  ) AS _clean_path,
  if(_clean_path = '', '/', _clean_path) AS norm_path,
  arrayFilter(x -> x != '', splitByChar('/', norm_path)) AS _parts,
  if(props_str['module_group'] != '', props_str['module_group'], if(empty(_parts), 'root', _parts[1])) AS mod_group,
  if(props_str['module_key'] != '', props_str['module_key'], if(empty(_parts), 'home', arrayStringConcat(arraySlice(_parts, 1, 2), '-'))) AS mod_key,
  if(props_str['module_label'] != '', props_str['module_label'], if(empty(_parts), 'Home', norm_path)) AS mod_label,
  props_str['sub_module'] AS sub_mod
`;

/**
 * Exact SQL equivalent of `mergeActiveIntervals` using ClickHouse `arrayFold` (CH 23.8+).
 * Returns `Tuple(Int64, Int64, Int64, UInt8)` = `(total_ms, cur_start, cur_end, has_cur)`.
 */
function buildIntervalMergeFoldExpr(arrayExpr: string): string {
  return `arrayFold(
    (acc, iv) ->
      if(acc.4 = 0,
        (toInt64(0), iv.1, iv.2, toUInt8(1)),
        if(iv.1 <= acc.3,
          (acc.1, acc.2, greatest(acc.3, iv.2), toUInt8(1)),
          (acc.1 + (acc.3 - acc.2), iv.1, iv.2, toUInt8(1))
        )
      ),
    arraySort(x -> (x.1, x.2), ${arrayExpr}),
    (toInt64(0), toInt64(0), toInt64(0), toUInt8(0))
  )`;
}

function finalizeMergedIntervalExpr(colName: string): string {
  return `if(${colName}.4 = 1, ${colName}.1 + (${colName}.3 - ${colName}.2), toInt64(0))`;
}

/**
 * Nearest-rank percentile matching `computePercentile(values, p)` in `@prooftrace/protocol`.
 */
function nearestRankPercentileExpr(arrayCol: string, p: number, nullable = false): string {
  const frac = p / 100;
  const elem = `arrayElement(arraySort(${arrayCol}), greatest(1, toUInt64(ceil(${frac} * length(${arrayCol})))))`;
  return nullable
    ? `if(length(${arrayCol}) > 0, toNullable(${elem}), NULL)`
    : `if(length(${arrayCol}) > 0, ${elem}, 0)`;
}

function toClickHouseDateTimeUtc(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

function appendCommonWhereFilters(
  filters: {
    actorId?: string;
    actorIdCaseInsensitive?: boolean;
    brand?: string;
    runtimeMode?: string;
    releaseVersion?: string;
    moduleGroupPreFilter?: string;
    moduleKeyPreFilter?: string;
    topActors?: string[];
  },
  params: Record<string, unknown>
): string {
  const clauses: string[] = [];
  if (filters.actorId) {
    if (filters.actorIdCaseInsensitive) {
      clauses.push(`lower(${CH_RESOLVED_ACTOR_EXPR}) = lower({actorId:String})`);
    } else {
      clauses.push(`${CH_RESOLVED_ACTOR_EXPR} = {actorId:String}`);
    }
    params.actorId = filters.actorId;
  }
  if (filters.topActors !== undefined) {
    if (filters.topActors.length > 0) {
      clauses.push(`${CH_RESOLVED_ACTOR_EXPR} IN ({topActors:Array(String)})`);
      params.topActors = filters.topActors;
    } else {
      clauses.push('1 = 0');
    }
  }
  if (filters.brand) {
    clauses.push(`lower(props_str['brand']) = lower({brand:String})`);
    params.brand = filters.brand;
  }
  if (filters.runtimeMode) {
    clauses.push(`lower(props_str['runtime_mode']) = lower({runtimeMode:String})`);
    params.runtimeMode = filters.runtimeMode;
  }
  if (filters.releaseVersion) {
    clauses.push(`lower(toString(release_version)) = lower({releaseVersion:String})`);
    params.releaseVersion = filters.releaseVersion;
  }
  // Keep rows with empty explicit module_group/module_key so path-derived fallback still runs before post-filtering.
  if (filters.moduleGroupPreFilter) {
    clauses.push(
      `(props_str['module_group'] = {moduleGroup:String} OR props_str['module_group'] = '')`
    );
    params.moduleGroup = filters.moduleGroupPreFilter;
  }
  if (filters.moduleKeyPreFilter) {
    clauses.push(
      `(props_str['module_key'] = {moduleKey:String} OR props_str['module_key'] = '')`
    );
    params.moduleKey = filters.moduleKeyPreFilter;
  }
  return clauses.length > 0 ? `WHERE ${clauses.join('\n  AND ')}` : '';
}

function buildResolvedModulePostWhere(
  moduleGroup: string | undefined,
  moduleKey: string | undefined
): string {
  const conds: string[] = [];
  if (moduleGroup) conds.push(`mod_group = {moduleGroup:String}`);
  if (moduleKey) conds.push(`mod_key = {moduleKey:String}`);
  return conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
}

// ==================== 1. User Activity Summaries Pushdown ====================

export function buildUserActivityTopActorsQuery(
  filter: UserActivityQueryFilter & { fromTsMs: number; toTsMs: number }
): BuiltClickHouseQuery {
  const params: Record<string, unknown> = {
    projectId: filter.projectId,
    fromIso: toClickHouseDateTimeUtc(filter.fromTsMs),
    toIso: toClickHouseDateTimeUtc(filter.toTsMs),
    limit: filter.limit && filter.limit > 0 ? Math.min(1000, Math.floor(filter.limit)) : 1000,
  };
  const whereClause = appendCommonWhereFilters(
    {
      actorId: filter.actorId,
      brand: filter.brand,
      runtimeMode: filter.runtimeMode,
    },
    params
  );

  let outerWhere = '';
  if (filter.actorQuery?.trim()) {
    params.actorQuery = filter.actorQuery.trim();
    outerWhere = `WHERE positionCaseInsensitive(actor_id, {actorQuery:String}) > 0
  OR positionCaseInsensitive(display_name, {actorQuery:String}) > 0
  OR arrayExists(id -> positionCaseInsensitive(id, {actorQuery:String}) > 0, linked_anonymous_ids)`;
  }

  const query = `
    SELECT
      actor_id,
      display_name,
      linked_anonymous_ids,
      session_count,
      active_days,
      deduped_active_ms,
      raw_active_ms,
      pageview_count,
      custom_event_count,
      write_action_count,
      write_success_count,
      write_error_count,
      ai_tool_call_count,
      js_error_count,
      api_error_count,
      first_seen_ms,
      last_seen_ms,
      brands,
      runtime_modes,
      count() OVER () AS total_active_users,
      sum(deduped_active_ms) OVER () AS total_deduped_active_ms
    FROM (
      SELECT
        actor_id,
        display_name,
        linked_anonymous_ids,
        session_count,
        active_days,
        ${finalizeMergedIntervalExpr('merged_iv')} AS deduped_active_ms,
        raw_active_ms,
        pageview_count,
        custom_event_count,
        write_action_count,
        write_success_count,
        write_error_count,
        ai_tool_call_count,
        js_error_count,
        api_error_count,
        first_seen_ms,
        last_seen_ms,
        brands,
        runtime_modes
      FROM (
        SELECT
          ${CH_RESOLVED_ACTOR_EXPR} AS actor_id,
          argMinIf(
            ${CH_DISPLAY_NAME_EXPR},
            tuple(client_ts, seq_id),
            ${CH_DISPLAY_NAME_EXPR} != ''
          ) AS display_name,
          groupUniqArrayIf(100)(anonymous_id, anonymous_id != '') AS linked_anonymous_ids,
          uniqExact(session_id) AS session_count,
          uniqExact(toDate(event_time, 'UTC')) AS active_days,
          ${buildIntervalMergeFoldExpr(`groupArrayIf((${CH_IV_START_EXPR}, ${CH_IV_END_EXPR}), active_duration_ms > 0 AND (${CH_IV_END_EXPR}) > (${CH_IV_START_EXPR}))`)} AS merged_iv,
          sum(toUInt64(active_duration_ms)) AS raw_active_ms,
          countIf(event_type = '$pageview') AS pageview_count,
          countIf(event_type = 'custom') AS custom_event_count,
          countIf(event_type = 'custom' AND ${CH_IS_WRITE_EXPR}) AS write_action_count,
          countIf(event_type = 'custom' AND ${CH_IS_WRITE_EXPR} AND ${CH_IS_WRITE_SUCCESS_EXPR}) AS write_success_count,
          countIf(event_type = 'custom' AND ${CH_IS_WRITE_EXPR} AND NOT ${CH_IS_WRITE_SUCCESS_EXPR}) AS write_error_count,
          countIf(event_type = 'custom' AND ${CH_IS_AI_TOOL_EXPR}) AS ai_tool_call_count,
          countIf(event_type = '$error') AS js_error_count,
          countIf(event_type = '$network' AND (http_status >= 400 OR http_status = 0)) AS api_error_count,
          min(toInt64(toUnixTimestamp64Milli(event_time))) AS first_seen_ms,
          max(toInt64(toUnixTimestamp64Milli(event_time))) AS last_seen_ms,
          groupUniqArrayIf(20)(props_str['brand'], props_str['brand'] != '') AS brands,
          groupUniqArrayIf(20)(props_str['runtime_mode'], props_str['runtime_mode'] != '') AS runtime_modes
        FROM events
        ${CH_ANALYTICS_PREWHERE}
        ${whereClause}
        GROUP BY actor_id
      )
      ${outerWhere}
    )
    ORDER BY deduped_active_ms DESC, session_count DESC, actor_id ASC
    LIMIT {limit:UInt32}
  `;

  return { query, query_params: params };
}

export function buildUserActivityWallSpanQuery(
  filter: UserActivityQueryFilter & { fromTsMs: number; toTsMs: number },
  topActors: string[]
): BuiltClickHouseQuery {
  const params: Record<string, unknown> = {
    projectId: filter.projectId,
    fromIso: toClickHouseDateTimeUtc(filter.fromTsMs),
    toIso: toClickHouseDateTimeUtc(filter.toTsMs),
  };
  const whereClause = appendCommonWhereFilters(
    {
      topActors,
      brand: filter.brand,
      runtimeMode: filter.runtimeMode,
    },
    params
  );

  const query = `
    SELECT
      actor_id,
      sum(greatest(toInt64(0), max_ms - min_ms)) AS wall_span_ms
    FROM (
      SELECT
        ${CH_RESOLVED_ACTOR_EXPR} AS actor_id,
        session_id,
        min(toInt64(toUnixTimestamp64Milli(event_time))) AS min_ms,
        max(toInt64(toUnixTimestamp64Milli(event_time))) AS max_ms
      FROM events
      ${CH_ANALYTICS_PREWHERE}
      ${whereClause}
      GROUP BY actor_id, session_id
    )
    GROUP BY actor_id
  `;

  return { query, query_params: params };
}

export function buildUserActivityDailyQuery(
  filter: UserActivityQueryFilter & { fromTsMs: number; toTsMs: number },
  topActors: string[]
): BuiltClickHouseQuery {
  const params: Record<string, unknown> = {
    projectId: filter.projectId,
    fromIso: toClickHouseDateTimeUtc(filter.fromTsMs),
    toIso: toClickHouseDateTimeUtc(filter.toTsMs),
  };
  const whereClause = appendCommonWhereFilters(
    {
      topActors,
      brand: filter.brand,
      runtimeMode: filter.runtimeMode,
    },
    params
  );

  // Single scan of `events` grouped by (actor, UTC day, session), then rolled up to (actor, day)
  // so both session wall spans and cross-tab/cross-session interval merges are exact without self-join.
  const query = `
    SELECT
      actor_id,
      day_key AS date,
      ${finalizeMergedIntervalExpr('merged_iv')} AS deduped_active_ms,
      raw_active_ms,
      wall_span_ms,
      sessions,
      pageviews,
      write_actions,
      errors
    FROM (
      SELECT
        actor_id,
        day_key,
        ${buildIntervalMergeFoldExpr('arrayFlatten(groupArray(sess_ivs))')} AS merged_iv,
        sum(raw_active_ms) AS raw_active_ms,
        sum(sess_wall_ms) AS wall_span_ms,
        count() AS sessions,
        sum(pageviews) AS pageviews,
        sum(write_actions) AS write_actions,
        sum(errors) AS errors
      FROM (
        SELECT
          ${CH_RESOLVED_ACTOR_EXPR} AS actor_id,
          toString(toDate(event_time, 'UTC')) AS day_key,
          session_id,
          greatest(toInt64(0), max(toInt64(toUnixTimestamp64Milli(event_time))) - min(toInt64(toUnixTimestamp64Milli(event_time)))) AS sess_wall_ms,
          groupArrayIf((${CH_IV_START_EXPR}, ${CH_IV_END_EXPR}), active_duration_ms > 0 AND (${CH_IV_END_EXPR}) > (${CH_IV_START_EXPR})) AS sess_ivs,
          sum(toUInt64(active_duration_ms)) AS raw_active_ms,
          countIf(event_type = '$pageview') AS pageviews,
          countIf(event_type = 'custom' AND ${CH_IS_WRITE_EXPR}) AS write_actions,
          countIf(
            event_type = '$error'
            OR (event_type = '$network' AND (http_status >= 400 OR http_status = 0))
            OR (event_type = 'custom' AND ${CH_IS_WRITE_EXPR} AND NOT ${CH_IS_WRITE_SUCCESS_EXPR})
          ) AS errors
        FROM events
        ${CH_ANALYTICS_PREWHERE}
        ${whereClause}
        GROUP BY actor_id, day_key, session_id
      )
      GROUP BY actor_id, day_key
    )
    ORDER BY actor_id ASC, date ASC
  `;

  return { query, query_params: params };
}

export function buildUserActivityTopModulesQuery(
  filter: UserActivityQueryFilter & { fromTsMs: number; toTsMs: number },
  topActors: string[]
): BuiltClickHouseQuery {
  const params: Record<string, unknown> = {
    projectId: filter.projectId,
    fromIso: toClickHouseDateTimeUtc(filter.fromTsMs),
    toIso: toClickHouseDateTimeUtc(filter.toTsMs),
  };
  const whereClause = appendCommonWhereFilters(
    {
      topActors,
      brand: filter.brand,
      runtimeMode: filter.runtimeMode,
    },
    params
  );

  const query = `
    SELECT
      actor_id,
      mod_key AS module_key,
      argMin(mod_group, tuple(client_ts, seq_id)) AS module_group,
      argMin(mod_label, tuple(client_ts, seq_id)) AS module_label,
      sum(toUInt64(active_duration_ms)) AS active_ms,
      sum(if(active_duration_ms > 0, wall_ms, toUInt64(0))) AS wall_ms,
      countIf(event_type = '$pageview') AS visit_count,
      countIf(event_type = 'custom' AND is_write = 1) AS write_action_count,
      countIf(event_type = 'custom' AND is_write = 1 AND is_write_succ = 0) AS write_error_count
    FROM (
      SELECT
        ${CH_RESOLVED_ACTOR_EXPR} AS actor_id,
        client_ts,
        seq_id,
        event_type,
        active_duration_ms,
        ${CH_WALL_DURATION_EXPR} AS wall_ms,
        toUInt8(${CH_IS_WRITE_EXPR}) AS is_write,
        toUInt8(${CH_IS_WRITE_SUCCESS_EXPR}) AS is_write_succ,
        ${CH_MODULE_PROJECTION_SQL}
      FROM events
      ${CH_ANALYTICS_PREWHERE}
      ${whereClause}
    )
    GROUP BY actor_id, mod_key
    HAVING active_ms > 0 OR visit_count > 0 OR write_action_count > 0
    ORDER BY actor_id ASC, active_ms DESC, visit_count DESC, module_key ASC
    LIMIT 15 BY actor_id
  `;

  return { query, query_params: params };
}

export function assembleUserActivitySummaries(
  projectId: string,
  topActorRows: Array<Record<string, unknown>>,
  wallRows: Array<Record<string, unknown>>,
  dailyRows: Array<Record<string, unknown>>,
  moduleRows: Array<Record<string, unknown>>
): UserActivitySummary[] {
  const wallByActor = new Map<string, number>();
  for (const r of wallRows) {
    wallByActor.set(String(r.actor_id ?? ''), Number(r.wall_span_ms ?? 0));
  }

  const dailyByActor = new Map<string, UserDailyBreakdownItem[]>();
  for (const r of dailyRows) {
    const aid = String(r.actor_id ?? '');
    const list = dailyByActor.get(aid) ?? [];
    list.push({
      date: String(r.date ?? ''),
      deduped_active_ms: Number(r.deduped_active_ms ?? 0),
      raw_active_ms: Number(r.raw_active_ms ?? 0),
      wall_span_ms: Number(r.wall_span_ms ?? 0),
      sessions: Number(r.sessions ?? 0),
      pageviews: Number(r.pageviews ?? 0),
      write_actions: Number(r.write_actions ?? 0),
      errors: Number(r.errors ?? 0),
    });
    dailyByActor.set(aid, list);
  }

  const modulesByActor = new Map<string, UserModuleBreakdownItem[]>();
  for (const r of moduleRows) {
    const aid = String(r.actor_id ?? '');
    const list = modulesByActor.get(aid) ?? [];
    list.push({
      module_group: String(r.module_group ?? 'root'),
      module_key: String(r.module_key ?? 'home'),
      module_label: String(r.module_label ?? ''),
      active_ms: Number(r.active_ms ?? 0),
      wall_ms: Number(r.wall_ms ?? 0),
      visit_count: Number(r.visit_count ?? 0),
      write_action_count: Number(r.write_action_count ?? 0),
      write_error_count: Number(r.write_error_count ?? 0),
    });
    modulesByActor.set(aid, list);
  }

  const toIso = (msRaw: unknown): string => {
    const n = Number(msRaw);
    return Number.isFinite(n) ? new Date(n).toISOString() : new Date(0).toISOString();
  };

  return topActorRows.map((r) => {
    const actorId = String(r.actor_id ?? '');
    const dedupedActiveMs = Number(r.deduped_active_ms ?? 0);
    const rawWallSpanMs = wallByActor.get(actorId) ?? 0;
    const displayName = String(r.display_name ?? '').trim();

    return {
      project_id: projectId,
      actor_id: actorId,
      display_name: displayName || actorId,
      linked_anonymous_ids: Array.isArray(r.linked_anonymous_ids)
        ? r.linked_anonymous_ids.map(String).filter(Boolean)
        : [],
      session_count: Number(r.session_count ?? 0),
      active_days: Number(r.active_days ?? 0),
      deduped_active_ms: dedupedActiveMs,
      raw_active_ms: Number(r.raw_active_ms ?? 0),
      wall_span_ms: Math.max(rawWallSpanMs, dedupedActiveMs),
      pageview_count: Number(r.pageview_count ?? 0),
      custom_event_count: Number(r.custom_event_count ?? 0),
      write_action_count: Number(r.write_action_count ?? 0),
      write_success_count: Number(r.write_success_count ?? 0),
      write_error_count: Number(r.write_error_count ?? 0),
      ai_tool_call_count: Number(r.ai_tool_call_count ?? 0),
      js_error_count: Number(r.js_error_count ?? 0),
      api_error_count: Number(r.api_error_count ?? 0),
      first_seen: toIso(r.first_seen_ms),
      last_seen: toIso(r.last_seen_ms),
      brands: Array.isArray(r.brands) ? r.brands.map(String).filter(Boolean) : [],
      runtime_modes: Array.isArray(r.runtime_modes)
        ? r.runtime_modes.map(String).filter(Boolean)
        : [],
      top_modules: modulesByActor.get(actorId) ?? [],
      daily_breakdown: dailyByActor.get(actorId) ?? [],
    };
  });
}

export function assembleUserActivityReport(
  projectId: string,
  topActorRows: Array<Record<string, unknown>>,
  wallRows: Array<Record<string, unknown>>,
  dailyRows: Array<Record<string, unknown>>,
  moduleRows: Array<Record<string, unknown>>
): UserActivityReport {
  const users = assembleUserActivitySummaries(
    projectId,
    topActorRows,
    wallRows,
    dailyRows,
    moduleRows
  );
  const firstRow = topActorRows[0];
  const rawTotalUsers = firstRow?.total_active_users;
  const rawTotalDeduped = firstRow?.total_deduped_active_ms;
  const total_active_users =
    rawTotalUsers !== undefined && rawTotalUsers !== null && Number.isFinite(Number(rawTotalUsers))
      ? Number(rawTotalUsers)
      : users.length;
  const total_deduped_active_ms =
    rawTotalDeduped !== undefined &&
    rawTotalDeduped !== null &&
    Number.isFinite(Number(rawTotalDeduped))
      ? Number(rawTotalDeduped)
      : users.reduce((sum, u) => sum + u.deduped_active_ms, 0);
  return {
    users,
    total_active_users,
    total_deduped_active_ms,
  };
}

// ==================== 2. Module Usage Report Pushdown ====================

export function buildModuleUsageReportQuery(
  filter: ModuleUsageQueryFilter & { fromTsMs: number; toTsMs: number }
): BuiltClickHouseQuery {
  const groupBy = filter.groupBy ?? 'module_key';
  const params: Record<string, unknown> = {
    projectId: filter.projectId,
    fromIso: toClickHouseDateTimeUtc(filter.fromTsMs),
    toIso: toClickHouseDateTimeUtc(filter.toTsMs),
  };

  const whereClause = appendCommonWhereFilters(
    {
      actorId: filter.actorId,
      brand: filter.brand,
      runtimeMode: filter.runtimeMode,
      moduleGroupPreFilter: filter.moduleGroup,
      moduleKeyPreFilter: filter.moduleKey,
    },
    params
  );
  const hasActorQuery = Boolean(filter.actorQuery?.trim());
  if (hasActorQuery) {
    params.actorQuery = filter.actorQuery!.trim();
  }
  const baseConds: string[] = [];
  if (hasActorQuery) {
    baseConds.push(`actor_id IN (SELECT actor_id FROM matched_actors)`);
  }
  if (filter.moduleGroup) baseConds.push(`mod_group = {moduleGroup:String}`);
  if (filter.moduleKey) baseConds.push(`mod_key = {moduleKey:String}`);
  const baseWhereClause = baseConds.length > 0 ? `WHERE ${baseConds.join(' AND ')}` : '';

  const groupKeyExpr =
    groupBy === 'module_group'
      ? 'mod_group'
      : groupBy === 'sub_module'
        ? `concat(mod_key, '::', if(sub_mod != '', sub_mod, '(default)'))`
        : groupBy === 'actor'
          ? `concat(actor_id, '::', mod_key)`
          : 'mod_key';

  const visitStartCond =
    groupBy === 'sub_module'
      ? `(event_type = '$pageview' OR event_type = '$subview')`
      : `(event_type = '$pageview')`;

  const bucketMetaCols =
    groupBy === 'module_group'
      ? `
        group_key AS module_group,
        group_key AS module_key,
        group_key AS module_label,
        '' AS sub_module,
        concat('/', group_key) AS normalized_path,
        '' AS bucket_actor_id`
      : groupBy === 'sub_module'
        ? `
        argMin(mod_group, tuple(client_ts, seq_id)) AS module_group,
        argMin(mod_key, tuple(client_ts, seq_id)) AS module_key,
        argMin(mod_label, tuple(client_ts, seq_id)) AS module_label,
        argMin(if(sub_mod != '', sub_mod, '(default)'), tuple(client_ts, seq_id)) AS sub_module,
        argMin(norm_path, tuple(client_ts, seq_id)) AS normalized_path,
        '' AS bucket_actor_id`
        : groupBy === 'actor'
          ? `
        argMin(mod_group, tuple(client_ts, seq_id)) AS module_group,
        argMin(mod_key, tuple(client_ts, seq_id)) AS module_key,
        argMin(mod_label, tuple(client_ts, seq_id)) AS module_label,
        '' AS sub_module,
        argMin(norm_path, tuple(client_ts, seq_id)) AS normalized_path,
        argMin(actor_id, tuple(client_ts, seq_id)) AS bucket_actor_id`
          : `
        argMin(mod_group, tuple(client_ts, seq_id)) AS module_group,
        argMin(mod_key, tuple(client_ts, seq_id)) AS module_key,
        argMin(mod_label, tuple(client_ts, seq_id)) AS module_label,
        '' AS sub_module,
        argMin(norm_path, tuple(client_ts, seq_id)) AS normalized_path,
        '' AS bucket_actor_id`;

  const maxOutputRows = groupBy === 'actor' ? 5000 : 2000;

  // Uses window functions over (session_id, tab_id) ordered by (client_ts, seq_id) to reproduce
  // the exact visit active-duration & first-write state machine inside ClickHouse.
  const actorQuerySelectCols = hasActorQuery
    ? `anonymous_id,\n        ${CH_DISPLAY_NAME_EXPR} AS _display_name,`
    : '';
  const matchedActorsCte = hasActorQuery
    ? `
    matched_actors AS (
      SELECT actor_id
      FROM (
        SELECT
          actor_id,
          argMinIf(_display_name, tuple(client_ts, seq_id), _display_name != '') AS display_name,
          groupUniqArrayIf(100)(anonymous_id, anonymous_id != '') AS linked_anonymous_ids
        FROM raw_resolved
        GROUP BY actor_id
      )
      WHERE positionCaseInsensitive(actor_id, {actorQuery:String}) > 0
        OR positionCaseInsensitive(display_name, {actorQuery:String}) > 0
        OR arrayExists(id -> positionCaseInsensitive(id, {actorQuery:String}) > 0, linked_anonymous_ids)
    ),`
    : '';

  const query = `
    WITH raw_resolved AS (
      SELECT
        client_ts,
        seq_id,
        toInt64(toUnixTimestamp64Milli(event_time)) AS event_time_ms,
        event_type,
        session_id,
        tab_id,
        ${CH_RESOLVED_ACTOR_EXPR} AS actor_id,
        ${actorQuerySelectCols}
        active_duration_ms,
        ${CH_WALL_DURATION_EXPR} AS wall_ms,
        http_status,
        props_str['leave_reason'] AS leave_reason,
        if(
          mapContains(props_num, 'active_end_ts') AND isFinite(props_num['active_end_ts']) AND props_num['active_end_ts'] > 0,
          toInt64(props_num['active_end_ts']),
          toInt64(toUnixTimestamp64Milli(event_time))
        ) AS slice_end_ts,
        if(
          mapContains(props_num, 'duration_ms') AND isFinite(props_num['duration_ms']),
          toFloat64(props_num['duration_ms']),
          toFloat64(net_duration_ms)
        ) AS ai_dur_ms,
        toUInt8(${CH_IS_WRITE_EXPR}) AS is_write,
        toUInt8(${CH_IS_WRITE_SUCCESS_EXPR}) AS is_write_succ,
        toUInt8(${CH_IS_AI_TOOL_EXPR}) AS is_ai_tool,
        ${CH_MODULE_PROJECTION_SQL}
      FROM events
      ${CH_ANALYTICS_PREWHERE}
      ${whereClause}
    ),${matchedActorsCte}
    base AS (
      SELECT
        client_ts,
        seq_id,
        event_time_ms,
        event_type,
        session_id,
        tab_id,
        actor_id,
        active_duration_ms,
        wall_ms,
        http_status,
        leave_reason,
        slice_end_ts,
        ai_dur_ms,
        is_write,
        is_write_succ,
        is_ai_tool,
        mod_group,
        mod_key,
        mod_label,
        sub_mod,
        norm_path,
        ${groupKeyExpr} AS group_key
      FROM raw_resolved
      ${baseWhereClause}
    ),
    ordered AS (
      SELECT
        session_id,
        tab_id,
        group_key,
        event_time_ms,
        active_duration_ms,
        slice_end_ts,
        event_type,
        is_write,
        is_write_succ,
        row_number() OVER (PARTITION BY session_id, tab_id ORDER BY client_ts ASC, seq_id ASC) AS rn,
        toUInt8(${visitStartCond}) AS is_visit_start,
        toUInt8(event_type = '$pageleave' AND leave_reason = 'spa_navigation') AS is_spa_leave
      FROM base
    ),
    visited AS (
      SELECT
        session_id,
        tab_id,
        rn,
        group_key,
        event_time_ms,
        active_duration_ms,
        slice_end_ts,
        event_type,
        is_write,
        is_write_succ,
        max(if(is_visit_start = 1, rn, toUInt64(0))) OVER (
          PARTITION BY session_id, tab_id ORDER BY rn ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ) AS open_rn,
        max(if(is_spa_leave = 1, rn, toUInt64(0))) OVER (
          PARTITION BY session_id, tab_id ORDER BY rn ASC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ) AS close_before_rn
      FROM ordered
    ),
    in_visit AS (
      SELECT
        session_id,
        tab_id,
        open_rn,
        rn,
        group_key,
        event_time_ms,
        active_duration_ms,
        slice_end_ts,
        event_type,
        is_write,
        is_write_succ,
        first_value(group_key) OVER (PARTITION BY session_id, tab_id, open_rn ORDER BY rn ASC) AS visit_group_key,
        first_value(event_time_ms) OVER (PARTITION BY session_id, tab_id, open_rn ORDER BY rn ASC) AS enter_ts
      FROM visited
      WHERE open_rn > close_before_rn
    ),
    visit_running AS (
      SELECT
        session_id,
        tab_id,
        open_rn,
        rn,
        visit_group_key,
        enter_ts,
        event_time_ms,
        active_duration_ms,
        event_type,
        is_write,
        is_write_succ,
        sum(toUInt64(active_duration_ms)) OVER (
          PARTITION BY session_id, tab_id, open_rn ORDER BY rn ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ) AS run_active_ms,
        max(if(active_duration_ms > 0, slice_end_ts, enter_ts)) OVER (
          PARTITION BY session_id, tab_id, open_rn ORDER BY rn ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ) AS run_last_slice_end_ts
      FROM in_visit
      WHERE group_key = visit_group_key
    ),
    per_visit AS (
      SELECT
        visit_group_key AS group_key,
        sum(toUInt64(active_duration_ms)) AS visit_active_ms,
        argMinIf(
          if(
            run_active_ms > 0,
            least(
              greatest(toInt64(0), event_time_ms - enter_ts),
              toInt64(run_active_ms) + least(greatest(toInt64(0), event_time_ms - run_last_slice_end_ts), toInt64(60000))
            ),
            greatest(toInt64(0), event_time_ms - enter_ts)
          ),
          rn,
          event_type = 'custom' AND is_write = 1 AND is_write_succ = 1
        ) AS first_write_ms_raw,
        countIf(event_type = 'custom' AND is_write = 1 AND is_write_succ = 1) AS has_first_write
      FROM visit_running
      GROUP BY session_id, tab_id, open_rn, visit_group_key
    ),
    visit_stats AS (
      SELECT
        group_key,
        count() AS closed_visits,
        groupArray(visit_active_ms) AS visit_active_arr,
        groupArrayIf(first_write_ms_raw, has_first_write > 0) AS first_write_arr
      FROM per_visit
      GROUP BY group_key
    ),
    bucket_agg AS (
      SELECT
        group_key,
        ${bucketMetaCols},
        uniqExact(actor_id) AS unique_actors,
        uniqExact(session_id) AS session_count,
        countIf(${visitStartCond}) AS visit_count,
        sum(toUInt64(active_duration_ms)) AS total_active_ms,
        sum(if(active_duration_ms > 0, wall_ms, toUInt64(0))) AS total_wall_ms,
        countIf(event_type = 'custom' AND is_write = 1) AS write_action_count,
        countIf(event_type = 'custom' AND is_write = 1 AND is_write_succ = 1) AS write_success_count,
        countIf(event_type = 'custom' AND is_write = 1 AND is_write_succ = 0) AS write_error_count,
        countIf(event_type = 'custom' AND is_ai_tool = 1) AS ai_tool_call_count,
        sumIf(ai_dur_ms, event_type = 'custom' AND is_ai_tool = 1) AS ai_tool_total_ms,
        countIf(event_type = '$error') AS js_error_count,
        countIf(event_type = '$network' AND (http_status >= 400 OR http_status = 0)) AS api_error_count
      FROM base
      GROUP BY group_key
    )
    SELECT
      b.module_group AS module_group,
      b.module_key AS module_key,
      b.module_label AS module_label,
      b.sub_module AS sub_module,
      b.normalized_path AS normalized_path,
      b.bucket_actor_id AS actor_id,
      b.unique_actors AS unique_actors,
      b.session_count AS session_count,
      greatest(b.visit_count, ifNull(v.closed_visits, 0)) AS visit_count,
      b.total_active_ms AS total_active_ms,
      ${nearestRankPercentileExpr('v.visit_active_arr', 50)} AS p50_visit_active_ms,
      ${nearestRankPercentileExpr('v.visit_active_arr', 90)} AS p90_visit_active_ms,
      b.total_wall_ms AS total_wall_ms,
      b.write_action_count AS write_action_count,
      b.write_success_count AS write_success_count,
      b.write_error_count AS write_error_count,
      if(length(v.first_write_arr) > 0, toNullable(arrayAvg(v.first_write_arr)), NULL) AS avg_first_write_ms,
      ${nearestRankPercentileExpr('v.first_write_arr', 50, true)} AS p50_first_write_ms,
      b.ai_tool_call_count AS ai_tool_call_count,
      b.ai_tool_total_ms AS ai_tool_total_ms,
      b.js_error_count AS js_error_count,
      b.api_error_count AS api_error_count
    FROM bucket_agg AS b
    LEFT JOIN visit_stats AS v ON b.group_key = v.group_key
    ORDER BY b.total_active_ms DESC, visit_count DESC, b.module_key ASC
    LIMIT ${maxOutputRows}
  `;

  return { query, query_params: params };
}

export function assembleModuleUsageReport(
  filter: ModuleUsageQueryFilter,
  rawRows: Array<Record<string, unknown>>
): ModuleUsageReport {
  const groupBy = filter.groupBy ?? 'module_key';
  let total_active_ms = 0;
  let total_visits = 0;
  let total_write_actions = 0;

  const roundNullable = (v: unknown): number | null => {
    if (v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n) : null;
  };

  const rows: ModuleUsageRow[] = rawRows.map((r) => {
    const visits = Number(r.visit_count ?? 0);
    const activeMs = Number(r.total_active_ms ?? 0);
    const writeActions = Number(r.write_action_count ?? 0);
    const actorId = String(r.actor_id ?? '');

    total_active_ms += activeMs;
    total_visits += visits;
    total_write_actions += writeActions;

    return {
      module_group: String(r.module_group ?? 'root'),
      module_key: String(r.module_key ?? 'home'),
      module_label: String(r.module_label ?? ''),
      sub_module: String(r.sub_module ?? ''),
      normalized_path: String(r.normalized_path ?? '/'),
      ...(groupBy === 'actor' && actorId ? { actor_id: actorId } : {}),
      unique_actors: Number(r.unique_actors ?? 0),
      session_count: Number(r.session_count ?? 0),
      visit_count: visits,
      total_active_ms: activeMs,
      avg_active_ms_per_visit: visits > 0 ? Math.round(activeMs / visits) : 0,
      p50_visit_active_ms: Math.round(Number(r.p50_visit_active_ms ?? 0)),
      p90_visit_active_ms: Math.round(Number(r.p90_visit_active_ms ?? 0)),
      total_wall_ms: Number(r.total_wall_ms ?? 0),
      write_action_count: writeActions,
      write_success_count: Number(r.write_success_count ?? 0),
      write_error_count: Number(r.write_error_count ?? 0),
      avg_first_write_ms: roundNullable(r.avg_first_write_ms),
      p50_first_write_ms: roundNullable(r.p50_first_write_ms),
      ai_tool_call_count: Number(r.ai_tool_call_count ?? 0),
      ai_tool_total_ms: Math.round(Number(r.ai_tool_total_ms ?? 0)),
      js_error_count: Number(r.js_error_count ?? 0),
      api_error_count: Number(r.api_error_count ?? 0),
    };
  });

  return {
    project_id: filter.projectId,
    from_ts_ms: filter.fromTsMs,
    to_ts_ms: filter.toTsMs,
    group_by: groupBy,
    total_active_ms,
    total_visits,
    total_write_actions,
    rows,
  };
}

// ==================== 3. Cohort Comparison Pushdown ====================

function buildCohortCommonFilters(
  req: CohortCompareRequest,
  sel: CohortCompareRequest['left'],
  fromTsMs: number,
  toTsMs: number
): { params: Record<string, unknown>; whereClause: string; postModuleWhere: string } {
  const params: Record<string, unknown> = {
    projectId: req.project_id,
    fromIso: toClickHouseDateTimeUtc(fromTsMs),
    toIso: toClickHouseDateTimeUtc(toTsMs),
  };
  const val = sel.value?.trim() || undefined;
  const whereClause = appendCommonWhereFilters(
    {
      brand: req.dimension === 'brand' ? val : undefined,
      runtimeMode: req.dimension === 'runtime_mode' ? val : undefined,
      actorId: req.dimension === 'actor_id' ? val : undefined,
      actorIdCaseInsensitive: req.dimension === 'actor_id',
      releaseVersion: req.dimension === 'release_version' ? val : undefined,
      moduleGroupPreFilter: req.module_group,
      moduleKeyPreFilter: req.module_key,
    },
    params
  );
  const postModuleWhere = buildResolvedModulePostWhere(req.module_group, req.module_key);
  return { params, whereClause, postModuleWhere };
}

export function buildCohortActorSummaryQuery(
  req: CohortCompareRequest,
  sel: CohortCompareRequest['left'],
  fromTsMs: number,
  toTsMs: number
): BuiltClickHouseQuery {
  const { params, whereClause, postModuleWhere } = buildCohortCommonFilters(
    req,
    sel,
    fromTsMs,
    toTsMs
  );

  const needsModulePostFilter = Boolean(req.module_group || req.module_key);
  const innerSource = needsModulePostFilter
    ? `
      SELECT
        actor_id,
        session_id,
        event_type,
        active_duration_ms,
        http_status,
        iv_start,
        iv_end,
        is_write,
        is_write_succ,
        is_ai_tool
      FROM (
        SELECT
          ${CH_RESOLVED_ACTOR_EXPR} AS actor_id,
          session_id,
          event_type,
          active_duration_ms,
          http_status,
          ${CH_IV_START_EXPR} AS iv_start,
          ${CH_IV_END_EXPR} AS iv_end,
          toUInt8(${CH_IS_WRITE_EXPR}) AS is_write,
          toUInt8(${CH_IS_WRITE_SUCCESS_EXPR}) AS is_write_succ,
          toUInt8(${CH_IS_AI_TOOL_EXPR}) AS is_ai_tool,
          ${CH_MODULE_PROJECTION_SQL}
        FROM events
        ${CH_ANALYTICS_PREWHERE}
        ${whereClause}
      )
      ${postModuleWhere}`
    : `
      SELECT
        ${CH_RESOLVED_ACTOR_EXPR} AS actor_id,
        session_id,
        event_type,
        active_duration_ms,
        http_status,
        ${CH_IV_START_EXPR} AS iv_start,
        ${CH_IV_END_EXPR} AS iv_end,
        toUInt8(${CH_IS_WRITE_EXPR}) AS is_write,
        toUInt8(${CH_IS_WRITE_SUCCESS_EXPR}) AS is_write_succ,
        toUInt8(${CH_IS_AI_TOOL_EXPR}) AS is_ai_tool
      FROM events
      ${CH_ANALYTICS_PREWHERE}
      ${whereClause}`;

  const query = `
    SELECT
      count() AS unique_actors,
      sum(session_count) AS session_count,
      sum(${finalizeMergedIntervalExpr('merged_iv')}) AS total_deduped_active_ms,
      sum(write_action_count) AS write_action_count,
      sum(write_error_count) AS write_error_count,
      sum(ai_tool_call_count) AS ai_tool_call_count,
      sum(error_count) AS error_count
    FROM (
      SELECT
        actor_id,
        uniqExact(session_id) AS session_count,
        ${buildIntervalMergeFoldExpr(`groupArrayIf((iv_start, iv_end), active_duration_ms > 0 AND iv_end > iv_start)`)} AS merged_iv,
        countIf(event_type = 'custom' AND is_write = 1) AS write_action_count,
        countIf(event_type = 'custom' AND is_write = 1 AND is_write_succ = 0) AS write_error_count,
        countIf(event_type = 'custom' AND is_ai_tool = 1) AS ai_tool_call_count,
        countIf(
          event_type = '$error'
          OR (event_type = '$network' AND (http_status >= 400 OR http_status = 0))
          OR (event_type = 'custom' AND is_write = 1 AND is_write_succ = 0)
        ) AS error_count
      FROM (${innerSource})
      GROUP BY actor_id
    )
  `;

  return { query, query_params: params };
}

export function buildCohortVisitSummaryQuery(
  req: CohortCompareRequest,
  sel: CohortCompareRequest['left'],
  fromTsMs: number,
  toTsMs: number
): BuiltClickHouseQuery {
  const { params, whereClause, postModuleWhere } = buildCohortCommonFilters(
    req,
    sel,
    fromTsMs,
    toTsMs
  );

  const query = `
    WITH raw_resolved AS (
      SELECT
        client_ts,
        seq_id,
        toInt64(toUnixTimestamp64Milli(event_time)) AS event_time_ms,
        event_type,
        session_id,
        tab_id,
        active_duration_ms,
        props_str['leave_reason'] AS leave_reason,
        if(
          mapContains(props_num, 'active_end_ts') AND isFinite(props_num['active_end_ts']) AND props_num['active_end_ts'] > 0,
          toInt64(props_num['active_end_ts']),
          toInt64(toUnixTimestamp64Milli(event_time))
        ) AS slice_end_ts,
        toUInt8(${CH_IS_WRITE_EXPR}) AS is_write,
        toUInt8(${CH_IS_WRITE_SUCCESS_EXPR}) AS is_write_succ,
        ${CH_MODULE_PROJECTION_SQL}
      FROM events
      ${CH_ANALYTICS_PREWHERE}
      ${whereClause}
    ),
    base AS (
      SELECT
        client_ts,
        seq_id,
        event_time_ms,
        event_type,
        session_id,
        tab_id,
        active_duration_ms,
        leave_reason,
        slice_end_ts,
        is_write,
        is_write_succ,
        mod_key AS group_key
      FROM raw_resolved
      ${postModuleWhere}
    ),
    ordered AS (
      SELECT
        session_id,
        tab_id,
        group_key,
        event_time_ms,
        active_duration_ms,
        slice_end_ts,
        event_type,
        is_write,
        is_write_succ,
        row_number() OVER (PARTITION BY session_id, tab_id ORDER BY client_ts ASC, seq_id ASC) AS rn,
        toUInt8(event_type = '$pageview') AS is_visit_start,
        toUInt8(event_type = '$pageleave' AND leave_reason = 'spa_navigation') AS is_spa_leave
      FROM base
    ),
    visited AS (
      SELECT
        session_id,
        tab_id,
        rn,
        group_key,
        event_time_ms,
        active_duration_ms,
        slice_end_ts,
        event_type,
        is_write,
        is_write_succ,
        max(if(is_visit_start = 1, rn, toUInt64(0))) OVER (
          PARTITION BY session_id, tab_id ORDER BY rn ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ) AS open_rn,
        max(if(is_spa_leave = 1, rn, toUInt64(0))) OVER (
          PARTITION BY session_id, tab_id ORDER BY rn ASC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ) AS close_before_rn
      FROM ordered
    ),
    in_visit AS (
      SELECT
        session_id,
        tab_id,
        open_rn,
        rn,
        group_key,
        event_time_ms,
        active_duration_ms,
        slice_end_ts,
        event_type,
        is_write,
        is_write_succ,
        first_value(group_key) OVER (PARTITION BY session_id, tab_id, open_rn ORDER BY rn ASC) AS visit_group_key,
        first_value(event_time_ms) OVER (PARTITION BY session_id, tab_id, open_rn ORDER BY rn ASC) AS enter_ts
      FROM visited
      WHERE open_rn > close_before_rn
    ),
    visit_running AS (
      SELECT
        session_id,
        tab_id,
        open_rn,
        rn,
        visit_group_key,
        enter_ts,
        event_time_ms,
        active_duration_ms,
        event_type,
        is_write,
        is_write_succ,
        sum(toUInt64(active_duration_ms)) OVER (
          PARTITION BY session_id, tab_id, open_rn ORDER BY rn ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ) AS run_active_ms,
        max(if(active_duration_ms > 0, slice_end_ts, enter_ts)) OVER (
          PARTITION BY session_id, tab_id, open_rn ORDER BY rn ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ) AS run_last_slice_end_ts
      FROM in_visit
      WHERE group_key = visit_group_key
    ),
    per_visit AS (
      SELECT
        sum(toUInt64(active_duration_ms)) AS visit_active_ms,
        argMinIf(
          if(
            run_active_ms > 0,
            least(
              greatest(toInt64(0), event_time_ms - enter_ts),
              toInt64(run_active_ms) + least(greatest(toInt64(0), event_time_ms - run_last_slice_end_ts), toInt64(60000))
            ),
            greatest(toInt64(0), event_time_ms - enter_ts)
          ),
          rn,
          event_type = 'custom' AND is_write = 1 AND is_write_succ = 1
        ) AS first_write_ms_raw,
        countIf(event_type = 'custom' AND is_write = 1 AND is_write_succ = 1) AS has_first_write
      FROM visit_running
      GROUP BY session_id, tab_id, open_rn, visit_group_key
    ),
    agg AS (
      SELECT
        count() AS visit_count,
        groupArray(visit_active_ms) AS visit_active_arr,
        groupArrayIf(first_write_ms_raw, has_first_write > 0) AS first_write_arr
      FROM per_visit
    )
    SELECT
      visit_count,
      ${nearestRankPercentileExpr('visit_active_arr', 50)} AS p50_visit_active_ms,
      ${nearestRankPercentileExpr('visit_active_arr', 90)} AS p90_visit_active_ms,
      if(length(first_write_arr) > 0, toNullable(arrayAvg(first_write_arr)), NULL) AS avg_first_write_ms
    FROM agg
  `;

  return { query, query_params: params };
}

export function assembleCohortSnapshot(
  label: string,
  actorRow: Record<string, unknown> | undefined,
  visitRow: Record<string, unknown> | undefined
): CohortMetricSnapshot {
  const uniqueActors = Number(actorRow?.unique_actors ?? 0);
  const sessionCount = Number(actorRow?.session_count ?? 0);
  const totalDeduped = Number(actorRow?.total_deduped_active_ms ?? 0);
  const writeActions = Number(actorRow?.write_action_count ?? 0);
  const writeErrors = Number(actorRow?.write_error_count ?? 0);
  const aiCalls = Number(actorRow?.ai_tool_call_count ?? 0);
  const totalErrors = Number(actorRow?.error_count ?? 0);

  const rawAvgFirstWrite = visitRow?.avg_first_write_ms;
  const avgFirstWriteMs =
    rawAvgFirstWrite === null || rawAvgFirstWrite === undefined
      ? null
      : Number.isFinite(Number(rawAvgFirstWrite))
        ? Math.round(Number(rawAvgFirstWrite))
        : null;

  return {
    label,
    unique_actors: uniqueActors,
    session_count: sessionCount,
    total_deduped_active_ms: totalDeduped,
    avg_active_ms_per_actor: uniqueActors > 0 ? Math.round(totalDeduped / uniqueActors) : 0,
    avg_active_ms_per_session: sessionCount > 0 ? Math.round(totalDeduped / sessionCount) : 0,
    visit_count: Number(visitRow?.visit_count ?? 0),
    p50_visit_active_ms: Math.round(Number(visitRow?.p50_visit_active_ms ?? 0)),
    p90_visit_active_ms: Math.round(Number(visitRow?.p90_visit_active_ms ?? 0)),
    write_action_count: writeActions,
    write_error_rate_pct:
      writeActions > 0 ? Number(((writeErrors / writeActions) * 100).toFixed(2)) : 0,
    avg_first_write_ms: avgFirstWriteMs,
    ai_tool_call_count: aiCalls,
    error_count: totalErrors,
  };
}

export function computeCohortPctDelta(left: number | null, right: number | null): number | null {
  if (left === null || right === null || left === 0) return null;
  return Number((((right - left) / left) * 100).toFixed(2));
}
