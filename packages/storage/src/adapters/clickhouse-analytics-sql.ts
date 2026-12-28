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
 * Skips high-volume `$vital` / `$frustration` and healthy `$network` (`$api_request` / `$api_slow`)
 * granules at the primary-key level before decompressing `props_str`/`props_num`.
 */
export const CH_ANALYTICS_PREWHERE = `PREWHERE project_id = {projectId:String}
  AND event_type IN ('$pageview', '$pageleave', '$heartbeat', '$subview', 'custom', '$error', '$identify', '$network')
  AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
  AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
  AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
  AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
  AND (event_type != '$network' OR (event_name NOT IN ('$api_request', '$api_slow') AND (http_status >= 400 OR http_status = 0)))`;

/**
 * Tighter PREWHERE block for visit active-duration & first-write state machines:
 * omits `$network`, `$error`, and `$identify` completely (which cannot open/close visits,
 * carry dwell time, or record write actions) and filters non-write `custom` rows early.
 */
export const CH_VISIT_STATS_PREWHERE = `PREWHERE project_id = {projectId:String}
  AND event_type IN ('$pageview', '$pageleave', '$heartbeat', '$subview', 'custom')
  AND toStartOfHour(event_time) >= toStartOfHour(parseDateTime64BestEffort({fromIso:String}, 3, 'UTC'))
  AND toStartOfHour(event_time) <= toStartOfHour(parseDateTime64BestEffort({toIso:String}, 3, 'UTC'))
  AND event_time >= parseDateTime64BestEffort({fromIso:String}, 3, 'UTC')
  AND event_time <= parseDateTime64BestEffort({toIso:String}, 3, 'UTC')
  AND (
    event_type IN ('$pageview', '$pageleave', '$heartbeat', '$subview')
    OR active_duration_ms > 0
    OR event_name IN ('$api_action', 'config.complete', 'config.submit')
  )`;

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

/**
 * Single-lookup wall duration columns (avoids repeating `props_num[...]` scans per row).
 */
const CH_WALL_DURATION_COLS_SQL = `
  props_num['wall_duration_ms'] AS _pn_wall_ms,
  props_num['total_duration_ms'] AS _pn_total_ms,
  if(
    mapContains(props_num, 'wall_duration_ms') AND isFinite(_pn_wall_ms) AND _pn_wall_ms >= 0,
    toUInt64(round(_pn_wall_ms)),
    if(
      mapContains(props_num, 'total_duration_ms') AND isFinite(_pn_total_ms) AND _pn_total_ms >= 0,
      toUInt64(round(_pn_total_ms)),
      toUInt64(active_duration_ms)
    )
  ) AS wall_ms`;

/**
 * Single-lookup active interval columns (avoids expanding `props_num['active_start_ts']` /
 * `props_num['active_end_ts']` 12+ times inside `groupArrayIf` predicates).
 */
const CH_ACTIVE_INTERVAL_COLS_SQL = `
  toInt64(toUnixTimestamp64Milli(event_time)) AS _ev_time_ms,
  (active_duration_ms > 0 AND mapContains(props_num, 'active_start_ts') AND mapContains(props_num, 'active_end_ts')) AS _has_iv_keys,
  if(_has_iv_keys, props_num['active_start_ts'], toFloat64(0)) AS _pn_iv_start,
  if(_has_iv_keys, props_num['active_end_ts'], toFloat64(0)) AS _pn_iv_end,
  (_has_iv_keys AND isFinite(_pn_iv_start) AND isFinite(_pn_iv_end) AND _pn_iv_end > _pn_iv_start) AS _valid_iv_bounds,
  if(_valid_iv_bounds, toInt64(floor(_pn_iv_start)), _ev_time_ms - toInt64(active_duration_ms)) AS iv_start,
  least(
    if(_valid_iv_bounds, toInt64(floor(_pn_iv_end)), _ev_time_ms),
    iv_start + toInt64(86400000)
  ) AS iv_end`;

/**
 * Lazy SQL equivalent of `resolveRowModule` + `deriveDefaultModuleFromPath`.
 * ClickHouse `if()` evaluates both branches eagerly, so we guard inputs to `replaceRegexpAll`
 * and `splitByChar` with empty strings whenever explicit `props_str['module_*']` keys are present
 * (99.99%+ of rows in production), eliminating per-row regex and array allocation overhead.
 */
function buildModuleProjectionSql(opts: {
  needGroup: boolean;
  needKey: boolean;
  needLabel: boolean;
  needNormPath: boolean;
  needSubMod?: boolean;
}): string {
  const lines: string[] = [];
  const fbConds: string[] = [];
  if (opts.needGroup) {
    lines.push(`props_str['module_group'] AS _exp_mod_group`);
    fbConds.push(`_exp_mod_group = ''`);
  }
  if (opts.needKey) {
    lines.push(`props_str['module_key'] AS _exp_mod_key`);
    fbConds.push(`_exp_mod_key = ''`);
  }
  if (opts.needLabel) {
    lines.push(`props_str['module_label'] AS _exp_mod_label`);
    fbConds.push(`_exp_mod_label = ''`);
  }

  const needsParts = opts.needGroup || opts.needKey;
  const needsAnyPath = opts.needNormPath || fbConds.length > 0;

  if (needsAnyPath) {
    if (opts.needNormPath) {
      lines.push(
        `if(props_str['normalized_path'] != '', props_str['normalized_path'], if(toString(url_path) != '', toString(url_path), '/')) AS _raw_path`
      );
      lines.push(
        `(startsWith(_raw_path, '/') AND position(_raw_path, '//') = 0 AND (_raw_path = '/' OR NOT endsWith(_raw_path, '/')) AND _raw_path = trimBoth(_raw_path)) AS _raw_path_clean`
      );
      lines.push(`if(_raw_path_clean, '', trimBoth(_raw_path)) AS _dirty_trimmed`);
      lines.push(
        `replaceRegexpOne(replaceRegexpAll(if(empty(_dirty_trimmed), '', if(startsWith(_dirty_trimmed, '/'), _dirty_trimmed, concat('/', _dirty_trimmed))), '/{2,}', '/'), '/+$', '') AS _dirty_clean`
      );
      lines.push(
        `if(_raw_path_clean, _raw_path, if(empty(_dirty_clean), '/', _dirty_clean)) AS norm_path`
      );
      if (needsParts) {
        const partsConds: string[] = [];
        if (opts.needGroup) partsConds.push(`_exp_mod_group = ''`);
        if (opts.needKey) partsConds.push(`_exp_mod_key = ''`);
        lines.push(
          `arrayFilter(x -> x != '', splitByChar('/', if(${partsConds.join(' OR ')}, norm_path, ''))) AS _parts`
        );
      }
    } else {
      lines.push(`(${fbConds.join(' OR ')}) AS _needs_path_fb`);
      lines.push(
        `if(_needs_path_fb, if(props_str['normalized_path'] != '', props_str['normalized_path'], if(toString(url_path) != '', toString(url_path), '/')), '') AS _raw_path`
      );
      lines.push(
        `(_needs_path_fb AND startsWith(_raw_path, '/') AND position(_raw_path, '//') = 0 AND (_raw_path = '/' OR NOT endsWith(_raw_path, '/')) AND _raw_path = trimBoth(_raw_path)) AS _raw_path_clean`
      );
      lines.push(`if(_needs_path_fb AND NOT _raw_path_clean, trimBoth(_raw_path), '') AS _dirty_trimmed`);
      lines.push(
        `replaceRegexpOne(replaceRegexpAll(if(empty(_dirty_trimmed), '', if(startsWith(_dirty_trimmed, '/'), _dirty_trimmed, concat('/', _dirty_trimmed))), '/{2,}', '/'), '/+$', '') AS _dirty_clean`
      );
      lines.push(
        `if(_needs_path_fb, if(_raw_path_clean, _raw_path, if(empty(_dirty_clean), '/', _dirty_clean)), '') AS _fb_norm_path`
      );
      if (needsParts) {
        const partsConds: string[] = [];
        if (opts.needGroup) partsConds.push(`_exp_mod_group = ''`);
        if (opts.needKey) partsConds.push(`_exp_mod_key = ''`);
        lines.push(
          `arrayFilter(x -> x != '', splitByChar('/', if(${partsConds.join(' OR ')}, _fb_norm_path, ''))) AS _parts`
        );
      }
    }
  }

  const normPathCol = opts.needNormPath ? 'norm_path' : '_fb_norm_path';
  if (opts.needGroup) {
    lines.push(`if(_exp_mod_group != '', _exp_mod_group, if(empty(_parts), 'root', _parts[1])) AS mod_group`);
  }
  if (opts.needKey) {
    lines.push(
      `if(_exp_mod_key != '', _exp_mod_key, if(empty(_parts), 'home', arrayStringConcat(arraySlice(_parts, 1, 2), '-'))) AS mod_key`
    );
  }
  if (opts.needLabel) {
    lines.push(
      `if(_exp_mod_label != '', _exp_mod_label, if(${normPathCol} = '/', 'Home', ${normPathCol})) AS mod_label`
    );
  }
  if (opts.needSubMod) {
    lines.push(`props_str['sub_module'] AS sub_mod`);
  }
  return lines.join(',\n        ');
}

/**
 * Resolves `(module_group, module_label, normalized_path)` from a single post-aggregation
 * `argMin` raw tuple `(exp_group, exp_label, exp_norm_path, raw_url_path)` so path normalization
 * runs only on the ~10-200 grouped output buckets rather than hundreds of thousands of raw events.
 */
function buildPostAggMetaResolveSql(metaAlias: string): string {
  return `
    if(${metaAlias}.3 != '', ${metaAlias}.3, if(${metaAlias}.4 != '', ${metaAlias}.4, '/')) AS _meta_raw_path,
    replaceRegexpOne(
      replaceRegexpAll(
        if(startsWith(trimBoth(_meta_raw_path), '/'), trimBoth(_meta_raw_path), concat('/', trimBoth(_meta_raw_path))),
        '/{2,}',
        '/'
      ),
      '/+$',
      ''
    ) AS _meta_clean_path,
    if(empty(_meta_clean_path), '/', _meta_clean_path) AS normalized_path,
    arrayFilter(x -> x != '', splitByChar('/', normalized_path)) AS _meta_parts,
    if(${metaAlias}.1 != '', ${metaAlias}.1, if(empty(_meta_parts), 'root', _meta_parts[1])) AS module_group,
    if(${metaAlias}.2 != '', ${metaAlias}.2, if(normalized_path = '/', 'Home', normalized_path)) AS module_label`;
}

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

/**
 * Single scan of `events` grouped by `(actor_id, session_id)` then rolled up to `actor_id`,
 * producing both cross-session deduped active time (`arrayFold`) and exact cross-midnight
 * `wall_span_ms` so the separate `user_activity_wall_span` table scan is no longer needed.
 */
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
      wall_span_ms,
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
        wall_span_ms,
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
          actor_id,
          (minIf(sess_first_display, sess_first_display.3 != '')).3 AS display_name,
          arraySlice(arrayDistinct(arrayFlatten(groupArray(sess_anons))), 1, 100) AS linked_anonymous_ids,
          count() AS session_count,
          length(arrayDistinct(arrayFlatten(groupArray(sess_days)))) AS active_days,
          ${buildIntervalMergeFoldExpr('arrayFlatten(groupArray(sess_ivs))')} AS merged_iv,
          sum(raw_active_ms) AS raw_active_ms,
          sum(sess_wall_ms) AS wall_span_ms,
          sum(pageview_count) AS pageview_count,
          sum(custom_event_count) AS custom_event_count,
          sum(write_action_count) AS write_action_count,
          sum(write_success_count) AS write_success_count,
          sum(write_error_count) AS write_error_count,
          sum(ai_tool_call_count) AS ai_tool_call_count,
          sum(js_error_count) AS js_error_count,
          sum(api_error_count) AS api_error_count,
          min(first_seen_ms) AS first_seen_ms,
          max(last_seen_ms) AS last_seen_ms,
          arraySlice(arrayDistinct(arrayFlatten(groupArray(sess_brands))), 1, 20) AS brands,
          arraySlice(arrayDistinct(arrayFlatten(groupArray(sess_modes))), 1, 20) AS runtime_modes
        FROM (
          SELECT
            actor_id,
            session_id,
            minIf(tuple(client_ts, seq_id, _display_name), _display_name != '') AS sess_first_display,
            groupUniqArrayIf(100)(anonymous_id, anonymous_id != '') AS sess_anons,
            groupUniqArray(toDate(event_time, 'UTC')) AS sess_days,
            greatest(toInt64(0), max(_ev_time_ms) - min(_ev_time_ms)) AS sess_wall_ms,
            groupArrayIf((iv_start, iv_end), active_duration_ms > 0 AND iv_end > iv_start) AS sess_ivs,
            sum(toUInt64(active_duration_ms)) AS raw_active_ms,
            countIf(event_type = '$pageview') AS pageview_count,
            countIf(event_type = 'custom') AS custom_event_count,
            countIf(event_type = 'custom' AND is_write = 1) AS write_action_count,
            countIf(event_type = 'custom' AND is_write = 1 AND is_write_succ = 1) AS write_success_count,
            countIf(event_type = 'custom' AND is_write = 1 AND is_write_succ = 0) AS write_error_count,
            countIf(event_type = 'custom' AND is_ai_tool = 1) AS ai_tool_call_count,
            countIf(event_type = '$error') AS js_error_count,
            countIf(event_type = '$network' AND (http_status >= 400 OR http_status = 0)) AS api_error_count,
            min(_ev_time_ms) AS first_seen_ms,
            max(_ev_time_ms) AS last_seen_ms,
            groupUniqArrayIf(20)(_brand, _brand != '') AS sess_brands,
            groupUniqArrayIf(20)(_runtime_mode, _runtime_mode != '') AS sess_modes
          FROM (
            SELECT
              ${CH_RESOLVED_ACTOR_EXPR} AS actor_id,
              session_id,
              client_ts,
              seq_id,
              event_time,
              event_type,
              anonymous_id,
              active_duration_ms,
              http_status,
              ${CH_DISPLAY_NAME_EXPR} AS _display_name,
              ${CH_ACTIVE_INTERVAL_COLS_SQL},
              toUInt8(${CH_IS_WRITE_EXPR}) AS is_write,
              toUInt8(${CH_IS_WRITE_SUCCESS_EXPR}) AS is_write_succ,
              toUInt8(${CH_IS_AI_TOOL_EXPR}) AS is_ai_tool,
              props_str['brand'] AS _brand,
              props_str['runtime_mode'] AS _runtime_mode
            FROM events
            ${CH_ANALYTICS_PREWHERE}
            ${whereClause}
          )
          GROUP BY actor_id, session_id
        )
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
          actor_id,
          toString(toDate(event_time, 'UTC')) AS day_key,
          session_id,
          greatest(toInt64(0), max(_ev_time_ms) - min(_ev_time_ms)) AS sess_wall_ms,
          groupArrayIf((iv_start, iv_end), active_duration_ms > 0 AND iv_end > iv_start) AS sess_ivs,
          sum(toUInt64(active_duration_ms)) AS raw_active_ms,
          countIf(event_type = '$pageview') AS pageviews,
          countIf(event_type = 'custom' AND is_write = 1) AS write_actions,
          countIf(
            event_type = '$error'
            OR (event_type = '$network' AND (http_status >= 400 OR http_status = 0))
            OR (event_type = 'custom' AND is_write = 1 AND is_write_succ = 0)
          ) AS errors
        FROM (
          SELECT
            ${CH_RESOLVED_ACTOR_EXPR} AS actor_id,
            event_time,
            session_id,
            event_type,
            active_duration_ms,
            http_status,
            ${CH_ACTIVE_INTERVAL_COLS_SQL},
            toUInt8(${CH_IS_WRITE_EXPR}) AS is_write,
            toUInt8(${CH_IS_WRITE_SUCCESS_EXPR}) AS is_write_succ
          FROM events
          ${CH_ANALYTICS_PREWHERE}
          ${whereClause}
        )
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

  // Only `mod_key` is needed per row; resolve `(module_group, module_label)` post-aggregation
  // from a single `argMin` tuple so path/label fallbacks only run on the compact grouped rows.
  const query = `
    SELECT
      actor_id,
      module_key,
      module_group,
      module_label,
      active_ms,
      wall_ms,
      visit_count,
      write_action_count,
      write_error_count
    FROM (
      SELECT
        actor_id,
        module_key,
        ${buildPostAggMetaResolveSql('first_meta')},
        active_ms,
        wall_ms,
        visit_count,
        write_action_count,
        write_error_count
      FROM (
        SELECT
          actor_id,
          mod_key AS module_key,
          argMin(
            tuple(props_str_mod_group, props_str_mod_label, props_str_norm_path, raw_url_path),
            tuple(client_ts, seq_id)
          ) AS first_meta,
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
            ${CH_WALL_DURATION_COLS_SQL},
            toUInt8(${CH_IS_WRITE_EXPR}) AS is_write,
            toUInt8(${CH_IS_WRITE_SUCCESS_EXPR}) AS is_write_succ,
            props_str['module_group'] AS props_str_mod_group,
            props_str['module_label'] AS props_str_mod_label,
            props_str['normalized_path'] AS props_str_norm_path,
            toString(url_path) AS raw_url_path,
            ${buildModuleProjectionSql({
              needGroup: false,
              needKey: true,
              needLabel: false,
              needNormPath: false,
            })}
          FROM events
          ${CH_ANALYTICS_PREWHERE}
          ${whereClause}
        )
        GROUP BY actor_id, mod_key
        HAVING active_ms > 0 OR visit_count > 0 OR write_action_count > 0
      )
    )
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
    const rawWallSpanMs = wallByActor.get(actorId) ?? Number(r.wall_span_ms ?? 0);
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

/**
 * Reusable single-pass linear `arraySplit` visit state machine over `(session_id, tab_id)`.
 * Eliminates the 4 cascading global `Sorting` + 5 `Window` stages while reproducing exact
 * `computeModuleUsageReportInternal` semantics:
 * - Each visit opens on `is_visit_start = 1` (`$pageview`, or `$subview` when `groupBy = 'sub_module'`).
 * - A visit closes right before the next `is_visit_start = 1` or right after `is_spa_leave = 1`.
 * - Only events matching the opening event's `group_key` contribute to `visit_active_ms` and `first_write_ms`.
 */
function buildArraySplitPerVisitCtes(params: {
  sourceSql: string;
  includeGroupKey: boolean;
}): string {
  const groupKeyCol = params.includeGroupKey ? `visit_evs[1].6 AS group_key,` : '';
  return `
    tab_visits AS (
      SELECT
        arrayJoin(
          arrayFilter(
            c -> c[1].7 = 1,
            arraySplit(
              (ev, is_start, prev_spa) -> (is_start = 1 OR prev_spa = 1),
              evs,
              arrayMap(e -> e.7, evs),
              arrayPushFront(arrayPopBack(arrayMap(e -> e.8, evs)), toUInt8(0))
            )
          )
        ) AS visit_evs
      FROM (
        SELECT
          session_id,
          tab_id,
          arraySort(x -> (x.1, x.2), groupArray((
            client_ts,
            seq_id,
            event_time_ms,
            toUInt64(active_duration_ms),
            slice_end_ts,
            group_key,
            is_visit_start,
            is_spa_leave,
            is_succ_write
          ))) AS evs
        FROM (${params.sourceSql})
        GROUP BY session_id, tab_id
      )
    ),
    per_visit AS (
      SELECT
        ${groupKeyCol}
        visit_evs[1].3 AS enter_ts,
        arrayFilter(e -> e.6 = visit_evs[1].6, visit_evs) AS same_evs,
        arraySum(e -> e.4, same_evs) AS visit_active_ms,
        arrayFirstIndex(e -> e.9 = 1, same_evs) AS fw_idx,
        if(fw_idx > 0, arraySlice(same_evs, 1, fw_idx), []) AS fw_prefix,
        if(fw_idx > 0, same_evs[fw_idx].3, toInt64(0)) AS fw_ts,
        if(fw_idx > 0, arraySum(e -> e.4, fw_prefix), toUInt64(0)) AS fw_run_active,
        if(
          fw_idx > 0,
          greatest(enter_ts, arrayMax(arrayMap(e -> if(e.4 > 0, e.5, enter_ts), fw_prefix))),
          enter_ts
        ) AS fw_last_slice_end,
        if(
          fw_idx > 0,
          if(
            fw_run_active > 0,
            least(
              greatest(toInt64(0), fw_ts - enter_ts),
              toInt64(fw_run_active) + least(greatest(toInt64(0), fw_ts - fw_last_slice_end), toInt64(60000))
            ),
            greatest(toInt64(0), fw_ts - enter_ts)
          ),
          toInt64(0)
        ) AS first_write_ms_raw,
        toUInt8(fw_idx > 0) AS has_first_write
      FROM tab_visits
    )`;
}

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

  const needGroupPerRow = groupBy === 'module_group' || Boolean(filter.moduleGroup);
  const needKeyPerRow = groupBy !== 'module_group' || Boolean(filter.moduleKey);
  const needSubModPerRow = groupBy === 'sub_module';
  const visitNeedsActor = groupBy === 'actor' || Boolean(filter.actorId) || hasActorQuery;

  const bucketModuleProjection = buildModuleProjectionSql({
    needGroup: needGroupPerRow,
    needKey: needKeyPerRow,
    needLabel: false,
    needNormPath: false,
    needSubMod: needSubModPerRow,
  });
  const visitModuleProjection = buildModuleProjectionSql({
    needGroup: needGroupPerRow,
    needKey: needKeyPerRow,
    needLabel: false,
    needNormPath: false,
    needSubMod: needSubModPerRow,
  });

  const maxOutputRows = groupBy === 'actor' ? 5000 : 2000;

  const matchedActorsWhereClause = hasActorQuery
    ? appendCommonWhereFilters(
        {
          actorId: filter.actorId,
          brand: filter.brand,
          runtimeMode: filter.runtimeMode,
        },
        params
      )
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
        FROM (
          SELECT
            ${CH_RESOLVED_ACTOR_EXPR} AS actor_id,
            client_ts,
            seq_id,
            anonymous_id,
            ${CH_DISPLAY_NAME_EXPR} AS _display_name
          FROM events
          ${CH_ANALYTICS_PREWHERE}
          ${matchedActorsWhereClause}
        )
        GROUP BY actor_id
      )
      WHERE positionCaseInsensitive(actor_id, {actorQuery:String}) > 0
        OR positionCaseInsensitive(display_name, {actorQuery:String}) > 0
        OR arrayExists(id -> positionCaseInsensitive(id, {actorQuery:String}) > 0, linked_anonymous_ids)
    ),`
    : '';

  const bucketRawMetaSelect =
    groupBy === 'module_group'
      ? ''
      : `
        props_str['module_group'] AS _raw_mod_group,
        props_str['module_label'] AS _raw_mod_label,
        props_str['normalized_path'] AS _raw_norm_path,
        toString(url_path) AS _raw_url_path,`;

  const bucketInnerMetaAgg =
    groupBy === 'module_group'
      ? ''
      : groupBy === 'sub_module'
        ? `
        argMin(
          tuple(_raw_mod_group, _raw_mod_label, _raw_norm_path, _raw_url_path, mod_key, if(sub_mod != '', sub_mod, '(default)')),
          tuple(client_ts, seq_id)
        ) AS first_meta,`
        : groupBy === 'actor'
          ? `
        argMin(
          tuple(_raw_mod_group, _raw_mod_label, _raw_norm_path, _raw_url_path, mod_key, actor_id),
          tuple(client_ts, seq_id)
        ) AS first_meta,`
          : `
        argMin(
          tuple(_raw_mod_group, _raw_mod_label, _raw_norm_path, _raw_url_path),
          tuple(client_ts, seq_id)
        ) AS first_meta,`;

  const bucketOuterMetaCols =
    groupBy === 'module_group'
      ? `
        group_key AS module_group,
        group_key AS module_key,
        group_key AS module_label,
        '' AS sub_module,
        concat('/', group_key) AS normalized_path,
        '' AS bucket_actor_id,`
      : groupBy === 'sub_module'
        ? `
        ${buildPostAggMetaResolveSql('first_meta')},
        first_meta.5 AS module_key,
        first_meta.6 AS sub_module,
        '' AS bucket_actor_id,`
        : groupBy === 'actor'
          ? `
        ${buildPostAggMetaResolveSql('first_meta')},
        first_meta.5 AS module_key,
        '' AS sub_module,
        first_meta.6 AS bucket_actor_id,`
          : `
        ${buildPostAggMetaResolveSql('first_meta')},
        group_key AS module_key,
        '' AS sub_module,
        '' AS bucket_actor_id,`;

  const visitSourceSql = `
          SELECT
            session_id,
            tab_id,
            client_ts,
            seq_id,
            event_time_ms,
            active_duration_ms,
            slice_end_ts,
            ${groupKeyExpr} AS group_key,
            is_visit_start,
            is_spa_leave,
            is_succ_write
          FROM (
            SELECT
              session_id,
              tab_id,
              client_ts,
              seq_id,
              toInt64(toUnixTimestamp64Milli(event_time)) AS event_time_ms,
              active_duration_ms,
              ${visitNeedsActor ? `${CH_RESOLVED_ACTOR_EXPR} AS actor_id,` : ''}
              props_num['active_end_ts'] AS _pn_active_end_ts,
              if(
                mapContains(props_num, 'active_end_ts') AND isFinite(_pn_active_end_ts) AND _pn_active_end_ts > 0,
                toInt64(_pn_active_end_ts),
                toInt64(toUnixTimestamp64Milli(event_time))
              ) AS slice_end_ts,
              toUInt8(${visitStartCond}) AS is_visit_start,
              toUInt8(event_type = '$pageleave' AND props_str['leave_reason'] = 'spa_navigation') AS is_spa_leave,
              toUInt8(event_type = 'custom' AND ${CH_IS_WRITE_EXPR} AND ${CH_IS_WRITE_SUCCESS_EXPR}) AS is_succ_write,
              ${visitModuleProjection}
            FROM events
            ${CH_VISIT_STATS_PREWHERE}
            ${whereClause}
          )
          ${baseWhereClause}`;

  const query = `
    WITH${matchedActorsCte}
    bucket_agg AS (
      SELECT
        group_key,
        ${bucketOuterMetaCols}
        unique_actors,
        session_count,
        visit_count,
        total_active_ms,
        total_wall_ms,
        write_action_count,
        write_success_count,
        write_error_count,
        ai_tool_call_count,
        ai_tool_total_ms,
        js_error_count,
        api_error_count
      FROM (
        SELECT
          ${groupKeyExpr} AS group_key,
          ${bucketInnerMetaAgg}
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
        FROM (
          SELECT
            client_ts,
            seq_id,
            event_type,
            session_id,
            ${CH_RESOLVED_ACTOR_EXPR} AS actor_id,
            active_duration_ms,
            ${CH_WALL_DURATION_COLS_SQL},
            http_status,
            props_num['duration_ms'] AS _pn_ai_dur_ms,
            if(
              mapContains(props_num, 'duration_ms') AND isFinite(_pn_ai_dur_ms),
              toFloat64(_pn_ai_dur_ms),
              toFloat64(net_duration_ms)
            ) AS ai_dur_ms,
            toUInt8(${CH_IS_WRITE_EXPR}) AS is_write,
            toUInt8(${CH_IS_WRITE_SUCCESS_EXPR}) AS is_write_succ,
            toUInt8(${CH_IS_AI_TOOL_EXPR}) AS is_ai_tool,
            ${bucketRawMetaSelect}
            ${bucketModuleProjection}
          FROM events
          ${CH_ANALYTICS_PREWHERE}
          ${whereClause}
        )
        ${baseWhereClause}
        GROUP BY group_key
      )
    ),
    ${buildArraySplitPerVisitCtes({ sourceSql: visitSourceSql, includeGroupKey: true })},
    visit_stats AS (
      SELECT
        group_key,
        count() AS closed_visits,
        groupArray(visit_active_ms) AS visit_active_arr,
        groupArrayIf(first_write_ms_raw, has_first_write = 1) AS first_write_arr
      FROM per_visit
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
  const cohortModProjection = needsModulePostFilter
    ? `,
          ${buildModuleProjectionSql({
            needGroup: Boolean(req.module_group),
            needKey: Boolean(req.module_key),
            needLabel: false,
            needNormPath: false,
          })}`
    : '';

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
          ${CH_ACTIVE_INTERVAL_COLS_SQL},
          toUInt8(${CH_IS_WRITE_EXPR}) AS is_write,
          toUInt8(${CH_IS_WRITE_SUCCESS_EXPR}) AS is_write_succ,
          toUInt8(${CH_IS_AI_TOOL_EXPR}) AS is_ai_tool${cohortModProjection}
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
        ${CH_ACTIVE_INTERVAL_COLS_SQL},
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

  const visitSourceSql = `
          SELECT
            session_id,
            tab_id,
            client_ts,
            seq_id,
            event_time_ms,
            active_duration_ms,
            slice_end_ts,
            mod_key AS group_key,
            is_visit_start,
            is_spa_leave,
            is_succ_write
          FROM (
            SELECT
              session_id,
              tab_id,
              client_ts,
              seq_id,
              toInt64(toUnixTimestamp64Milli(event_time)) AS event_time_ms,
              active_duration_ms,
              props_num['active_end_ts'] AS _pn_active_end_ts,
              if(
                mapContains(props_num, 'active_end_ts') AND isFinite(_pn_active_end_ts) AND _pn_active_end_ts > 0,
                toInt64(_pn_active_end_ts),
                toInt64(toUnixTimestamp64Milli(event_time))
              ) AS slice_end_ts,
              toUInt8(event_type = '$pageview') AS is_visit_start,
              toUInt8(event_type = '$pageleave' AND props_str['leave_reason'] = 'spa_navigation') AS is_spa_leave,
              toUInt8(event_type = 'custom' AND ${CH_IS_WRITE_EXPR} AND ${CH_IS_WRITE_SUCCESS_EXPR}) AS is_succ_write,
              ${buildModuleProjectionSql({
                needGroup: Boolean(req.module_group),
                needKey: true,
                needLabel: false,
                needNormPath: false,
              })}
            FROM events
            ${CH_VISIT_STATS_PREWHERE}
            ${whereClause}
          )
          ${postModuleWhere}`;

  const query = `
    WITH
    ${buildArraySplitPerVisitCtes({ sourceSql: visitSourceSql, includeGroupKey: false })},
    agg AS (
      SELECT
        count() AS visit_count,
        groupArray(visit_active_ms) AS visit_active_arr,
        groupArrayIf(first_write_ms_raw, has_first_write = 1) AS first_write_arr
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
