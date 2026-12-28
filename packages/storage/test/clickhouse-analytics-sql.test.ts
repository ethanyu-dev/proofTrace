import { describe, expect, it } from 'vitest';
import {
  assembleCohortSnapshot,
  assembleModuleUsageReport,
  assembleUserActivityReport,
  assembleUserActivitySummaries,
  buildCohortActorSummaryQuery,
  buildCohortVisitSummaryQuery,
  buildModuleUsageReportQuery,
  buildUserActivityDailyQuery,
  buildUserActivityTopActorsQuery,
  buildUserActivityTopModulesQuery,
  buildUserActivityWallSpanQuery,
  computeCohortPctDelta,
  unwrapClickHouseJsonRows,
} from '../src/adapters/clickhouse-analytics-sql.js';

const FROM_MS = Date.parse('2026-12-01T00:00:00.000Z');
const TO_MS = Date.parse('2026-12-08T00:00:00.000Z');

describe('clickhouse-analytics-sql', () => {
  describe('unwrapClickHouseJsonRows', () => {
    it('unwraps JSONCompact { meta, data } payloads into row objects', () => {
      const compact = {
        meta: [
          { name: 'actor_id', type: 'String' },
          { name: 'sessions', type: 'UInt64' },
          { name: 'avg_ms', type: 'Nullable(Float64)' },
        ],
        data: [
          ['user-1', '4', 1234.5],
          ['user-2', 1, null],
        ],
      };

      expect(unwrapClickHouseJsonRows(compact)).toEqual([
        { actor_id: 'user-1', sessions: '4', avg_ms: 1234.5 },
        { actor_id: 'user-2', sessions: 1, avg_ms: null },
      ]);
    });

    it('passes through JSONEachRow arrays and returns [] for unexpected inputs', () => {
      const rows = [{ a: 1 }, { a: 2 }];
      expect(unwrapClickHouseJsonRows(rows)).toBe(rows);
      expect(unwrapClickHouseJsonRows(null)).toEqual([]);
      expect(unwrapClickHouseJsonRows({})).toEqual([]);
      expect(unwrapClickHouseJsonRows('invalid')).toEqual([]);
    });
  });

  describe('User activity pushdown builders & assembler', () => {
    it('builds PREWHERE + UTC date + arrayFold queries with actorQuery and filters', () => {
      const built = buildUserActivityTopActorsQuery({
        projectId: 'proj_1',
        fromTsMs: FROM_MS,
        toTsMs: TO_MS,
        brand: 'Acme',
        runtimeMode: 'prod',
        actorQuery: 'alice',
        limit: 50,
      });

      expect(built.query).toContain('PREWHERE project_id = {projectId:String}');
      expect(built.query).toContain("event_name NOT IN ('$api_request', '$api_slow')");
      expect(built.query).toContain("toDate(event_time, 'UTC')");
      expect(built.query).toContain('arrayFold(');
      expect(built.query).toContain('sum(sess_wall_ms) AS wall_span_ms');
      expect(built.query).toContain('positionCaseInsensitive(actor_id, {actorQuery:String}) > 0');
      expect(built.query).toContain('count() OVER () AS total_active_users');
      expect(built.query).toContain('sum(deduped_active_ms) OVER () AS total_deduped_active_ms');
      expect(built.query).toContain('LIMIT {limit:UInt32}');
      expect(built.query_params).toMatchObject({
        projectId: 'proj_1',
        brand: 'Acme',
        runtimeMode: 'prod',
        actorQuery: 'alice',
        limit: 50,
      });
    });

    it('caps user activity limit at 1000 and builds single-scan daily + top-15 module queries', () => {
      const top = buildUserActivityTopActorsQuery({
        projectId: 'proj_1',
        fromTsMs: FROM_MS,
        toTsMs: TO_MS,
        limit: 9999,
      });
      expect(top.query_params.limit).toBe(1000);

      const wall = buildUserActivityWallSpanQuery(
        { projectId: 'proj_1', fromTsMs: FROM_MS, toTsMs: TO_MS },
        ['u1', 'u2']
      );
      expect(wall.query).toContain('IN ({topActors:Array(String)})');
      expect(wall.query_params.topActors).toEqual(['u1', 'u2']);

      // Empty topActors must fail closed rather than dropping the filter and scanning all actors
      const emptyWall = buildUserActivityWallSpanQuery(
        { projectId: 'proj_1', fromTsMs: FROM_MS, toTsMs: TO_MS },
        []
      );
      expect(emptyWall.query).toContain('WHERE 1 = 0');

      const daily = buildUserActivityDailyQuery(
        { projectId: 'proj_1', fromTsMs: FROM_MS, toTsMs: TO_MS },
        ['u1']
      );
      expect(daily.query).toContain('arrayFlatten(groupArray(sess_ivs))');
      expect(daily.query).toContain("toString(toDate(event_time, 'UTC'))");
      expect((daily.query.match(/FROM events/g) ?? []).length).toBe(1);

      const mods = buildUserActivityTopModulesQuery(
        { projectId: 'proj_1', fromTsMs: FROM_MS, toTsMs: TO_MS },
        ['u1']
      );
      expect(mods.query).toContain('LIMIT 15 BY actor_id');
    });

    it('assembles user activity summaries with display_name fallback and wall_span >= deduped_active_ms', () => {
      const summaries = assembleUserActivitySummaries(
        'proj_1',
        [
          {
            actor_id: 'u1',
            display_name: '  ',
            linked_anonymous_ids: ['anon-1', ''],
            session_count: '2',
            active_days: '1',
            deduped_active_ms: '30000',
            raw_active_ms: '45000',
            pageview_count: '3',
            custom_event_count: '5',
            write_action_count: '2',
            write_success_count: '1',
            write_error_count: '1',
            ai_tool_call_count: '1',
            js_error_count: '1',
            api_error_count: '2',
            first_seen_ms: String(FROM_MS),
            last_seen_ms: String(TO_MS),
            brands: ['Acme'],
            runtime_modes: ['prod'],
          },
        ],
        [{ actor_id: 'u1', wall_span_ms: '25000' }],
        [
          {
            actor_id: 'u1',
            date: '2026-12-01',
            deduped_active_ms: '30000',
            raw_active_ms: '45000',
            wall_span_ms: '25000',
            sessions: '2',
            pageviews: '3',
            write_actions: '2',
            errors: '4',
          },
        ],
        [
          {
            actor_id: 'u1',
            module_group: 'billing',
            module_key: 'billing-invoices',
            module_label: 'Invoices',
            active_ms: '20000',
            wall_ms: '25000',
            visit_count: '2',
            write_action_count: '2',
            write_error_count: '1',
          },
        ]
      );

      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({
        project_id: 'proj_1',
        actor_id: 'u1',
        display_name: 'u1',
        linked_anonymous_ids: ['anon-1'],
        deduped_active_ms: 30000,
        raw_active_ms: 45000,
        wall_span_ms: 30000,
        first_seen: '2026-12-01T00:00:00.000Z',
        last_seen: '2026-12-08T00:00:00.000Z',
      });
      expect(summaries[0].daily_breakdown).toHaveLength(1);
      expect(summaries[0].top_modules).toHaveLength(1);

      const report = assembleUserActivityReport(
        'proj_1',
        [
          {
            actor_id: 'u1',
            display_name: 'Alice',
            linked_anonymous_ids: ['anon-1'],
            session_count: '2',
            active_days: '1',
            deduped_active_ms: '30000',
            raw_active_ms: '45000',
            pageview_count: '3',
            custom_event_count: '5',
            write_action_count: '2',
            write_success_count: '1',
            write_error_count: '1',
            ai_tool_call_count: '1',
            js_error_count: '1',
            api_error_count: '2',
            first_seen_ms: String(FROM_MS),
            last_seen_ms: String(TO_MS),
            brands: ['Acme'],
            runtime_modes: ['prod'],
            total_active_users: '350',
            total_deduped_active_ms: '127020000',
          },
        ],
        [{ actor_id: 'u1', wall_span_ms: '35000' }],
        [],
        []
      );
      expect(report.users).toHaveLength(1);
      expect(report.total_active_users).toBe(350);
      expect(report.total_deduped_active_ms).toBe(127_020_000);

      // Uses topActorRows.wall_span_ms directly when wallRows is omitted/empty
      const integratedWall = assembleUserActivitySummaries(
        'proj_1',
        [
          {
            actor_id: 'u2',
            display_name: 'Bob',
            linked_anonymous_ids: ['anon-2'],
            session_count: '1',
            active_days: '1',
            deduped_active_ms: '10000',
            raw_active_ms: '10000',
            wall_span_ms: '42000',
            pageview_count: '1',
            custom_event_count: '0',
            write_action_count: '0',
            write_success_count: '0',
            write_error_count: '0',
            ai_tool_call_count: '0',
            js_error_count: '0',
            api_error_count: '0',
            first_seen_ms: String(FROM_MS),
            last_seen_ms: String(TO_MS),
            brands: [],
            runtime_modes: [],
          },
        ],
        [],
        [],
        []
      );
      expect(integratedWall[0].wall_span_ms).toBe(42_000);
    });
  });

  describe('Module usage pushdown builder & assembler', () => {
    it('supports all 4 groupBy modes and preserves fallback path resolution when filtering by module', () => {
      for (const groupBy of ['module_key', 'module_group', 'sub_module', 'actor'] as const) {
        const built = buildModuleUsageReportQuery({
          projectId: 'proj_1',
          fromTsMs: FROM_MS,
          toTsMs: TO_MS,
          groupBy,
          moduleGroup: 'settings',
          moduleKey: 'settings-team',
        });

        expect(built.query).toContain('PREWHERE project_id = {projectId:String}');
        expect(built.query).toContain("event_name NOT IN ('$api_request', '$api_slow')");
        expect(built.query).toContain("event_type IN ('$pageview', '$pageleave', '$heartbeat', '$subview', 'custom')");
        expect(built.query).toContain('arraySplit(');
        expect(built.query).not.toContain('row_number() OVER');
        expect(built.query).toContain(
          "(props_str['module_group'] = {moduleGroup:String} OR props_str['module_group'] = '')"
        );
        expect(built.query).toContain(
          'WHERE mod_group = {moduleGroup:String} AND mod_key = {moduleKey:String}'
        );
        expect(built.query).toContain('arrayAvg(v.first_write_arr)');
        if (groupBy === 'sub_module') {
          expect(built.query).toContain("event_type = '$subview'");
        }
        if (groupBy === 'actor') {
          expect(built.query).toContain('LIMIT 5000');
        } else {
          expect(built.query).toContain('LIMIT 2000');
        }
      }

      // Default module_key mode skips identity_dict lookup inside the visit_stats branch
      const defaultModQ = buildModuleUsageReportQuery({
        projectId: 'proj_1',
        fromTsMs: FROM_MS,
        toTsMs: TO_MS,
      });
      const visitPart = defaultModQ.query.split('tab_visits AS')[1] ?? '';
      expect(visitPart).not.toContain('identity_dict');
      expect(visitPart).not.toContain("'$network'");

      const withQuery = buildModuleUsageReportQuery({
        projectId: 'proj_1',
        fromTsMs: FROM_MS,
        toTsMs: TO_MS,
        actorQuery: '  Alice  ',
      });
      expect(withQuery.query).toContain('matched_actors AS');
      expect(withQuery.query).toContain('actor_id IN (SELECT actor_id FROM matched_actors)');
      expect(withQuery.query_params.actorQuery).toBe('Alice');
    });

    it('uses JS half-up Math.round for avg_first_write_ms and ai_tool_total_ms parity', () => {
      const report = assembleModuleUsageReport(
        { projectId: 'proj_1', fromTsMs: FROM_MS, toTsMs: TO_MS, groupBy: 'actor' },
        [
          {
            module_group: 'sandbox',
            module_key: 'sandbox-regions',
            module_label: 'Regions',
            sub_module: '',
            normalized_path: '/sandbox/regions',
            actor_id: 'u1',
            unique_actors: '1',
            session_count: '2',
            visit_count: '4',
            total_active_ms: '10002',
            p50_visit_active_ms: '2500.5',
            p90_visit_active_ms: '4000',
            total_wall_ms: '12000',
            write_action_count: '3',
            write_success_count: '2',
            write_error_count: '1',
            avg_first_write_ms: 9732.5,
            p50_first_write_ms: 9732.5,
            ai_tool_call_count: '2',
            ai_tool_total_ms: 420.5,
            js_error_count: '0',
            api_error_count: '1',
          },
          {
            module_group: 'home',
            module_key: 'home',
            module_label: 'Home',
            sub_module: '',
            normalized_path: '/',
            actor_id: 'u2',
            unique_actors: '1',
            session_count: '1',
            visit_count: '0',
            total_active_ms: '0',
            p50_visit_active_ms: '0',
            p90_visit_active_ms: '0',
            total_wall_ms: '0',
            write_action_count: '0',
            write_success_count: '0',
            write_error_count: '0',
            avg_first_write_ms: null,
            p50_first_write_ms: null,
            ai_tool_call_count: '0',
            ai_tool_total_ms: 0,
            js_error_count: '0',
            api_error_count: '0',
          },
        ]
      );

      expect(report.total_active_ms).toBe(10002);
      expect(report.total_visits).toBe(4);
      expect(report.total_write_actions).toBe(3);
      expect(report.rows[0]).toMatchObject({
        actor_id: 'u1',
        avg_active_ms_per_visit: 2501, // 10002 / 4 = 2500.5 -> half-up 2501
        p50_visit_active_ms: 2501,
        avg_first_write_ms: 9733, // 9732.5 -> half-up 9733 (not banker's 9732)
        p50_first_write_ms: 9733,
        ai_tool_total_ms: 421,
      });
      expect(report.rows[1].avg_active_ms_per_visit).toBe(0);
      expect(report.rows[1].avg_first_write_ms).toBeNull();
    });
  });

  describe('Cohort comparison pushdown builders & assemblers', () => {
    it('builds dimension-specific WHERE filters across all 5 dimensions', () => {
      const dims = [
        { dimension: 'time_window', value: undefined, expected: '' },
        { dimension: 'brand', value: 'Acme', expected: "lower(props_str['brand']) = lower({brand:String})" },
        {
          dimension: 'runtime_mode',
          value: 'staging',
          expected: "lower(props_str['runtime_mode']) = lower({runtimeMode:String})",
        },
        { dimension: 'actor_id', value: 'Alice', expected: 'lower(' },
        {
          dimension: 'release_version',
          value: 'v1.2.0',
          expected: 'lower(toString(release_version)) = lower({releaseVersion:String})',
        },
      ] as const;

      for (const d of dims) {
        const req = {
          project_id: 'proj_1',
          dimension: d.dimension,
          left: { label: 'L', value: d.value },
          right: { label: 'R', value: d.value },
          module_group: 'billing',
        };
        const actorQ = buildCohortActorSummaryQuery(req, req.left, FROM_MS, TO_MS);
        const visitQ = buildCohortVisitSummaryQuery(req, req.left, FROM_MS, TO_MS);

        expect(actorQ.query).toContain('PREWHERE project_id = {projectId:String}');
        expect(actorQ.query).toContain("event_name NOT IN ('$api_request', '$api_slow')");
        expect(actorQ.query).toContain('WHERE mod_group = {moduleGroup:String}');
        expect(visitQ.query).toContain('WHERE mod_group = {moduleGroup:String}');
        expect(visitQ.query).toContain('arraySplit(');
        expect(visitQ.query).not.toContain('row_number() OVER');
        if (d.expected) {
          expect(actorQ.query).toContain(d.expected);
          expect(visitQ.query).toContain(d.expected);
        }
      }
    });

    it('assembles cohort snapshots and computes pct deltas safely', () => {
      const snap = assembleCohortSnapshot(
        'Week 1',
        {
          unique_actors: '4',
          session_count: '10',
          total_deduped_active_ms: '10002',
          write_action_count: '8',
          write_error_count: '1',
          ai_tool_call_count: '3',
          error_count: '2',
        },
        {
          visit_count: '12',
          p50_visit_active_ms: '800.5',
          p90_visit_active_ms: '2100',
          avg_first_write_ms: 1500.5,
        }
      );

      expect(snap).toEqual({
        label: 'Week 1',
        unique_actors: 4,
        session_count: 10,
        total_deduped_active_ms: 10002,
        avg_active_ms_per_actor: 2501,
        avg_active_ms_per_session: 1000,
        visit_count: 12,
        p50_visit_active_ms: 801,
        p90_visit_active_ms: 2100,
        write_action_count: 8,
        write_error_rate_pct: 12.5,
        avg_first_write_ms: 1501,
        ai_tool_call_count: 3,
        error_count: 2,
      });

      const emptySnap = assembleCohortSnapshot('Empty', undefined, undefined);
      expect(emptySnap.unique_actors).toBe(0);
      expect(emptySnap.avg_first_write_ms).toBeNull();
      expect(emptySnap.write_error_rate_pct).toBe(0);

      expect(computeCohortPctDelta(100, 125)).toBe(25);
      expect(computeCohortPctDelta(0, 50)).toBeNull();
      expect(computeCohortPctDelta(null, 50)).toBeNull();
      expect(computeCohortPctDelta(50, null)).toBeNull();
    });
  });
});
