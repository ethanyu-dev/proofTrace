import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@prooftrace/protocol';
import { ClickHouseAnalyticsStore, PostgresControlPlaneStore, SqlGuardError } from '../src/index.js';

const TEST_CLICKHOUSE_URL = process.env.TEST_CLICKHOUSE_URL?.trim();
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim();

function makeEvent(overrides: Partial<NormalizedEvent>): NormalizedEvent {
  const ts = overrides.event_time_ms ?? overrides.client_ts ?? Date.now();
  return {
    project_id: overrides.project_id ?? 'proj_ch_test',
    event_time: overrides.event_time ?? new Date(ts).toISOString(),
    event_time_ms: ts,
    client_ts: overrides.client_ts ?? ts,
    ingested_at: overrides.ingested_at ?? new Date(ts).toISOString(),
    event_id: overrides.event_id ?? crypto.randomUUID(),
    seq_id: overrides.seq_id ?? 1,
    event_type: overrides.event_type ?? '$pageview',
    event_name: overrides.event_name ?? '$pageview',
    session_id: overrides.session_id ?? 'sess_ch_1',
    tab_id: overrides.tab_id ?? 'tab_1',
    anonymous_id: overrides.anonymous_id ?? 'anon_ch_1',
    user_id: overrides.user_id ?? '',
    url: overrides.url ?? 'https://app.test/',
    url_path: overrides.url_path ?? '/',
    referrer_domain: overrides.referrer_domain ?? '',
    utm_source: overrides.utm_source ?? '',
    utm_medium: overrides.utm_medium ?? '',
    utm_campaign: overrides.utm_campaign ?? '',
    country: overrides.country ?? 'CN',
    region: overrides.region ?? 'SH',
    device_type: overrides.device_type ?? 'desktop',
    os_name: overrides.os_name ?? 'macOS',
    browser_name: overrides.browser_name ?? 'Chrome',
    release_version: overrides.release_version ?? '1.0.0',
    active_duration_ms: overrides.active_duration_ms ?? 0,
    max_scroll_pct: overrides.max_scroll_pct ?? 0,
    http_status: overrides.http_status ?? 0,
    net_duration_ms: overrides.net_duration_ms ?? 0,
    trace_id: overrides.trace_id ?? '',
    error_fingerprint: overrides.error_fingerprint ?? '',
    error_message: overrides.error_message ?? '',
    props_str: overrides.props_str ?? {},
    props_num: overrides.props_num ?? {},
  };
}

describe.skipIf(!TEST_DATABASE_URL)('PostgreSQL ControlPlaneStore real integration', () => {
  let pgStore: PostgresControlPlaneStore;
  const suffix = crypto.randomBytes(4).toString('hex');

  beforeAll(async () => {
    pgStore = new PostgresControlPlaneStore(TEST_DATABASE_URL!, {
      seedDemoProject: false,
      maxConnections: 5,
    });
    await pgStore.init();
  });

  afterAll(async () => {
    await pgStore.close();
  });

  it('initializes schema idempotently and supports projects, users, members, invites, and catalogs', async () => {
    await pgStore.init();
    const health = await pgStore.ping();
    expect(health.ok).toBe(true);

    const owner = await pgStore.upsertUser({
      provider: 'feishu',
      subject: `sub_owner_${suffix}`,
      tenant_key: `tenant_${suffix}`,
      name: 'Owner User',
      initial_role: 'admin',
    });
    const member = await pgStore.upsertUser({
      provider: 'feishu',
      subject: `sub_member_${suffix}`,
      tenant_key: `tenant_${suffix}`,
      name: 'Member User',
      initial_role: 'member',
    });

    const project = await pgStore.createProject({
      id: `proj_pg_${suffix}`,
      name: `PG Test ${suffix}`,
      environment: 'prod',
      visibility: 'private',
      owner_user_id: owner.id,
      owner_name: owner.name,
      replay_mode: 'on_error',
    });
    expect(project.id).toBe(`proj_pg_${suffix}`);

    const fetchedByKey = await pgStore.getProjectByApiKey(project.public_api_key);
    expect(fetchedByKey?.id).toBe(project.id);

    const invite = await pgStore.createProjectInvite({
      id: `inv_${suffix}`,
      project_id: project.id,
      token_digest: crypto.createHash('sha256').update(`tok_${suffix}`).digest('hex'),
      role: 'editor',
      created_by: owner.id,
      created_by_name: owner.name,
      max_uses: 2,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(invite.project_id).toBe(project.id);

    const redeemed = await pgStore.redeemProjectInvite(
      crypto.createHash('sha256').update(`tok_${suffix}`).digest('hex'),
      member.id
    );
    expect(redeemed?.role).toBe('editor');

    const catalog = await pgStore.upsertProjectSemanticCatalog(project.id, {
      project_id: project.id,
      app_name: 'Ops Console',
      modules: [
        {
          module_group: 'billing',
          module_key: 'billing-orders',
          label: 'Orders',
          path: '/billing/orders',
        },
      ],
      events: [],
      metrics_glossary: [],
      notes: 'integration test',
      updated_at: new Date().toISOString(),
    });
    expect(catalog.modules.length).toBe(1);

    // Route B1: project trace_url_template + error_issues control-plane lifecycle & auto-regression
    const updatedProj = await pgStore.updateProject(project.id, {
      trace_url_template: 'https://tempo.internal/trace/{{trace_id}}',
    });
    expect(updatedProj?.trace_url_template).toBe('https://tempo.internal/trace/{{trace_id}}');

    const nowIso = new Date().toISOString();
    await pgStore.upsertErrorIssues([
      {
        project_id: project.id,
        fingerprint: 'err_pg_test_1',
        title: 'TypeError: pg issue',
        culprit: 'Checkout.tsx:12',
        event_name: '$js_error',
        event_time: nowIso,
        release_version: '1.0.0',
        session_id: 'sess_pg_1',
        event_id: 'ev_pg_1',
      },
    ]);
    const resolvedPg = await pgStore.updateErrorIssue(project.id, 'err_pg_test_1', {
      status: 'resolved',
      resolved_in_release: '1.0.0',
      note: 'resolved in pg test',
    });
    expect(resolvedPg?.status).toBe('resolved');

    const regressedPg = await pgStore.upsertErrorIssues([
      {
        project_id: project.id,
        fingerprint: 'err_pg_test_1',
        title: 'TypeError: pg issue',
        culprit: 'Checkout.tsx:12',
        event_name: '$js_error',
        event_time: new Date(Date.now() + 5000).toISOString(),
        release_version: '1.1.0',
        session_id: 'sess_pg_2',
        event_id: 'ev_pg_2',
      },
    ]);
    expect(regressedPg.regressed).toHaveLength(1);
    const metaPg = await pgStore.getErrorIssueMeta(project.id, 'err_pg_test_1');
    expect(metaPg?.status).toBe('regressed');

    // Route B2: PostgreSQL SourceMaps, symbolication cache, and project alert rules/events
    const smRec = await pgStore.upsertReleaseSourceMap({
      project_id: project.id,
      release_version: '2.0.0',
      file_name: 'app.js.map',
      url_path: '/assets/app.js',
      debug_id: 'ch-pg-debug-id-1',
      object_key: `sourcemaps/${project.id}/2.0.0/sha1.map.gz`,
      byte_size: 1024,
      sha256: 'sha1',
      uploaded_by: 'ci',
    });
    expect(smRec.debug_id).toBe('ch-pg-debug-id-1');
    const foundSm = await pgStore.findSourceMapForFrame(
      project.id,
      '2.0.0',
      'https://cdn.example.com/assets/app.js',
      'ch-pg-debug-id-1'
    );
    expect(foundSm?.id).toBe(smRec.id);

    await pgStore.upsertSymbolicatedFramesCache([
      {
        project_id: project.id,
        release_version: '2.0.0',
        frame_hash: 'fh_pg_test_1',
        orig_file: 'src/App.tsx',
        orig_fn: 'renderApp',
        orig_line: 42,
        orig_col: 7,
        source_context: { pre: ['const a = 1;'], line: 'return a.toFixed();', post: ['}'] },
        sourcemap_id: smRec.id,
      },
    ]);
    const cachedFrames = await pgStore.getSymbolicatedFramesCache(project.id, '2.0.0', ['fh_pg_test_1']);
    expect(cachedFrames.get('fh_pg_test_1')?.orig_file).toBe('src/App.tsx');

    const alertRule = await pgStore.createProjectAlertRule(project.id, {
      name: 'PG Integration Rule',
      rule_type: 'error_spike',
      channel: 'webhook',
      webhook_url: 'https://hooks.example.com/notify',
      threshold_count: 5,
    });
    expect((await pgStore.listProjectAlertRules(project.id)).some((r) => r.id === alertRule.id)).toBe(
      true
    );
    expect(await pgStore.listProjectIdsWithEnabledAlertRules()).toContain(project.id);
    const pgClaim1 = await pgStore.claimProjectAlertRuleTrigger(
      project.id,
      alertRule.id,
      new Date().toISOString(),
      30
    );
    expect(pgClaim1).toBe(true);
    const pgClaim2 = await pgStore.claimProjectAlertRuleTrigger(
      project.id,
      alertRule.id,
      new Date().toISOString(),
      30
    );
    expect(pgClaim2).toBe(false);
    const alertEv = await pgStore.recordProjectAlertEvent({
      rule_id: alertRule.id,
      project_id: project.id,
      rule_type: 'error_spike',
      severity: 'warning',
      title: 'Test alert',
      message: 'Triggered in PG integration',
      fingerprint: 'err_pg_test_1',
      metric_value: '10',
      threshold_value: '5',
      delivered: true,
    });
    expect((await pgStore.listProjectAlertEvents(project.id)).some((e) => e.id === alertEv.id)).toBe(
      true
    );

    const deleted = await pgStore.deleteProject(project.id);
    expect(deleted).toBe(true);
  });
});

describe.skipIf(!TEST_CLICKHOUSE_URL)('ClickHouse AnalyticsStore real integration', () => {
  let chStore: ClickHouseAnalyticsStore;
  const projectId = `proj_ch_${crypto.randomBytes(4).toString('hex')}`;

  beforeAll(async () => {
    chStore = new ClickHouseAnalyticsStore({
      url: TEST_CLICKHOUSE_URL!,
      username: process.env.TEST_CLICKHOUSE_USER ?? 'default',
      password: process.env.TEST_CLICKHOUSE_PASSWORD ?? '',
      database: process.env.TEST_CLICKHOUSE_DATABASE ?? 'default',
      defaultAsyncInsert: false,
      replayMetaAsyncInsert: false,
    });
    await chStore.init();
  });

  afterAll(async () => {
    await chStore.deleteProjectData(projectId).catch(() => {});
    await chStore.close();
  });

  it('keeps distinct unmapped anonymous users separate, runs funnel + drop-off sessions, enforces safe-sql, and purges GDPR actor data', async () => {
    const ping = await chStore.ping();
    expect(ping.ok).toBe(true);

    const baseTs = Date.now() - 120_000;
    const events: NormalizedEvent[] = [
      // Actor 1: anonymous only, drops after /pricing with an API 502 error
      makeEvent({
        project_id: projectId,
        session_id: 'sess_anon_drop',
        anonymous_id: 'anon_drop_1',
        event_type: '$pageview',
        event_name: '$pageview',
        url_path: '/pricing',
        client_ts: baseTs,
        event_time: new Date(baseTs).toISOString(),
        active_duration_ms: 12_000,
        props_str: { brand: 'novita', runtime_mode: 'wujie' },
      }),
      makeEvent({
        project_id: projectId,
        session_id: 'sess_anon_drop',
        anonymous_id: 'anon_drop_1',
        seq_id: 2,
        event_type: '$network',
        event_name: '$api_error',
        url_path: '/pricing',
        http_status: 502,
        net_duration_ms: 1850,
        trace_id: 'tr_ch_502',
        error_fingerprint: 'http_502_checkout',
        error_message: 'POST /api/checkout 502',
        client_ts: baseTs + 5_000,
        event_time: new Date(baseTs + 5_000).toISOString(),
        props_str: {
          brand: 'novita',
          runtime_mode: 'wujie',
          method: 'POST',
          api_path: '/api/v1/checkout/9981',
          api_route: '/api/v1/checkout/:id',
          module_key: 'pricing',
          biz_success: 'false',
        },
        props_num: { sample_weight: 1 },
      }),
      makeEvent({
        project_id: projectId,
        session_id: 'sess_anon_drop',
        anonymous_id: 'anon_drop_1',
        seq_id: 3,
        event_type: '$error',
        event_name: '$js_error',
        url_path: '/pricing',
        release_version: '2.0.0',
        error_fingerprint: 'err_ch_crash_1',
        error_message: 'TypeError: Cannot submit null cart',
        client_ts: baseTs + 6_000,
        event_time: new Date(baseTs + 6_000).toISOString(),
        props_str: {
          brand: 'novita',
          runtime_mode: 'wujie',
          module_key: 'pricing',
          culprit: 'submitCart (/assets/Pricing.js:99)',
          handled: 'false',
          frames_json: JSON.stringify([
            { file: '/assets/Pricing.js', fn: 'submitCart', line: 99, col: 4, in_app: true },
          ]),
        },
      }),
      // Actor 2: distinct anonymous user who converts
      makeEvent({
        project_id: projectId,
        session_id: 'sess_anon_conv',
        anonymous_id: 'anon_conv_2',
        event_type: '$pageview',
        event_name: '$pageview',
        url_path: '/pricing',
        client_ts: baseTs + 10_000,
        event_time: new Date(baseTs + 10_000).toISOString(),
        active_duration_ms: 45_000,
        props_str: { brand: 'ppio', runtime_mode: 'standalone' },
      }),
      makeEvent({
        project_id: projectId,
        session_id: 'sess_anon_conv',
        anonymous_id: 'anon_conv_2',
        seq_id: 2,
        event_type: 'custom',
        event_name: 'submit_order',
        url_path: '/checkout',
        client_ts: baseTs + 20_000,
        event_time: new Date(baseTs + 20_000).toISOString(),
        props_str: { brand: 'ppio', runtime_mode: 'standalone' },
      }),
      // Actor 3: anonymous stitched to canonical user_id
      makeEvent({
        project_id: projectId,
        session_id: 'sess_stitched',
        anonymous_id: 'anon_stitched_3',
        event_type: '$pageview',
        event_name: '$pageview',
        url_path: '/pricing',
        client_ts: baseTs + 30_000,
        event_time: new Date(baseTs + 30_000).toISOString(),
        props_str: { brand: 'novita', runtime_mode: 'wujie' },
      }),
    ];

    await chStore.insertEvents(events, { asyncInsert: false });
    await chStore.upsertIdentityMappings([
      {
        project_id: projectId,
        anonymous_id: 'anon_stitched_3',
        canonical_user_id: 'user_stitched_3',
        updated_at: new Date().toISOString(),
      },
    ]);

    const overview = await chStore.getOverviewMetrics(projectId, baseTs - 60_000, Date.now() + 60_000);
    // All 3 distinct actors must be counted (regression test for empty-string dictGetOrDefault collapse)
    expect(overview.unique_actors).toBe(3);

    const wujieSessions = await chStore.listSessions({
      projectId,
      fromTsMs: baseTs - 60_000,
      toTsMs: Date.now() + 60_000,
      brand: 'novita',
      runtimeMode: 'wujie',
      sortBy: 'errors',
    });
    expect(wujieSessions.length).toBe(2);
    expect(wujieSessions[0].session_id).toBe('sess_anon_drop');

    const wujiePage = await chStore.listSessionsPage({
      projectId,
      fromTsMs: baseTs - 60_000,
      toTsMs: Date.now() + 60_000,
      brand: 'novita',
      runtimeMode: 'wujie',
      sortBy: 'errors',
      limit: 1,
      offset: 0,
    });
    expect(wujiePage.total).toBe(2);
    expect(wujiePage.has_more).toBe(true);
    expect(wujiePage.sessions).toHaveLength(1);
    expect(wujiePage.sessions[0].session_id).toBe('sess_anon_drop');

    const funnelReq = {
      project_id: projectId,
      window_seconds: 1800,
      from_ts_ms: baseTs - 60_000,
      to_ts_ms: Date.now() + 60_000,
      steps: [
        { event_type: '$pageview' as const, url_path: '/pricing' },
        { event_type: 'custom' as const, event_name: 'submit_order' },
      ],
    };
    const funnel = await chStore.runFunnel(funnelReq);
    expect(funnel.steps[0].actors_reached).toBe(3);
    expect(funnel.steps[1].actors_reached).toBe(1);
    expect(funnel.steps[0].dropoff_errors.length).toBeGreaterThanOrEqual(1);
    expect(funnel.steps[0].dropoff_errors[0].message).toContain('502');

    const droppedSessions = await chStore.getFunnelStepSessions({
      ...funnelReq,
      step_index: 2,
      outcome: 'dropped',
      limit: 10,
    });
    expect(droppedSessions.total_actors).toBe(2);
    expect(droppedSessions.sessions.map((s) => s.session_id)).toContain('sess_anon_drop');
    expect(droppedSessions.sessions.map((s) => s.session_id)).not.toContain('sess_anon_conv');

    const convertedSessions = await chStore.getFunnelStepSessions({
      ...funnelReq,
      step_index: 2,
      outcome: 'converted',
      limit: 10,
    });
    expect(convertedSessions.total_actors).toBe(1);
    expect(convertedSessions.sessions[0].session_id).toBe('sess_anon_conv');

    const sqlRes = await chStore.runReadonlySql(
      projectId,
      `SELECT event_type, count() AS cnt FROM events GROUP BY event_type WITH TOTALS`
    );
    expect(sqlRes.rows.length).toBeGreaterThan(0);

    // Route B1: ClickHouse error_issues_hourly_agg & api_hourly_agg MVs + detail drill-downs
    const issueAggs = await chStore.getErrorIssuesAggregates({
      projectId,
      fromTsMs: baseTs - 60_000,
      toTsMs: Date.now() + 60_000,
      brand: 'novita',
      runtimeMode: 'wujie',
    });
    expect(issueAggs.length).toBe(1);
    expect(issueAggs[0].fingerprint).toBe('err_ch_crash_1');
    expect(issueAggs[0].occurrences).toBe(1);
    expect(issueAggs[0].sparkline.length).toBeGreaterThanOrEqual(1);

    const issueDetail = await chStore.getErrorIssueDetailAnalytics(
      projectId,
      'err_ch_crash_1',
      baseTs - 60_000,
      Date.now() + 60_000
    );
    expect(issueDetail.samples).toHaveLength(1);
    expect(issueDetail.samples[0].frames[0].fn).toBe('submitCart');

    const apiHealth = await chStore.getApiHealthReport({
      projectId,
      fromTsMs: baseTs - 60_000,
      toTsMs: Date.now() + 60_000,
    });
    expect(apiHealth.endpoints.length).toBe(1);
    expect(apiHealth.endpoints[0]).toMatchObject({
      method: 'POST',
      api_route: '/api/v1/checkout/:id',
      http_5xx_count: 1,
    });

    const apiDetail = await chStore.getApiHealthEndpointDetail({
      projectId,
      method: 'POST',
      apiRoute: '/api/v1/checkout/:id',
      fromTsMs: baseTs - 60_000,
      toTsMs: Date.now() + 60_000,
    });
    expect(apiDetail.samples).toHaveLength(1);
    expect(apiDetail.samples[0].trace_id).toBe('tr_ch_502');

    // Route B3: ClickHouse vitals_hourly_agg MV, route_perf, and frustrations
    await chStore.insertEvents([
      makeEvent({
        project_id: projectId,
        session_id: 'sess_b3_1',
        anonymous_id: 'anon_b3_1',
        event_type: '$vital',
        event_name: '$web_vital',
        url_path: '/pricing',
        release_version: '2.0.0',
        device_type: 'desktop',
        event_time_ms: baseTs + 40_000,
        client_ts: baseTs + 40_000,
        props_str: { metric: 'LCP', rating: 'needs-improvement', brand: 'novita', runtime_mode: 'wujie', module_key: '/pricing' },
        props_num: { value: 2900 },
      }),
      makeEvent({
        project_id: projectId,
        session_id: 'sess_b3_1',
        anonymous_id: 'anon_b3_1',
        event_type: '$vital',
        event_name: '$route_perf',
        url_path: '/checkout',
        release_version: '2.0.0',
        event_time_ms: baseTs + 41_000,
        client_ts: baseTs + 41_000,
        props_str: { from_module_key: '/pricing', module_key: '/checkout', transition_type: 'wujie_subapp', brand: 'novita' },
        props_num: { route_change_ms: 350, api_settle_ms: 720, long_task_count: 1, total_blocking_ms: 95 },
      }),
      makeEvent({
        project_id: projectId,
        session_id: 'sess_b3_1',
        anonymous_id: 'anon_b3_1',
        event_type: '$frustration',
        event_name: '$rage_click',
        url_path: '/checkout',
        release_version: '2.0.0',
        event_time_ms: baseTs + 42_000,
        client_ts: baseTs + 42_000,
        props_str: { target_selector: 'button#submit', target_tag: 'button', module_key: '/checkout', brand: 'novita' },
        props_num: { click_count: 3, window_ms: 500 },
      }),
    ]);

    const chVitals = await chStore.getWebVitalsSummary({
      projectId,
      fromTsMs: baseTs - 60_000,
      toTsMs: Date.now() + 60_000,
    });
    const chLcp = chVitals.metrics.find((m) => m.metric === 'LCP');
    expect(chLcp?.sample_count).toBe(1);
    expect(chLcp?.p75).toBeGreaterThanOrEqual(2800);

    const chRoutes = await chStore.getRoutePerfSummary({
      projectId,
      fromTsMs: baseTs - 60_000,
      toTsMs: Date.now() + 60_000,
    });
    expect(chRoutes.routes.some((r) => r.module_key === '/checkout' && r.transition_type === 'wujie_subapp')).toBe(
      true
    );

    const chFrust = await chStore.getFrustrationSummary({
      projectId,
      fromTsMs: baseTs - 60_000,
      toTsMs: Date.now() + 60_000,
    });
    expect(chFrust.total_rage_clicks).toBe(1);
    expect(chFrust.hotspots[0].target_selector).toBe('button#submit');

    // SQL-pushed analytics parity: multi-tab interval merge, module visit state machine, and cohort comparison
    const dwellBase = baseTs - 300_000;
    await chStore.insertEvents(
      [
        // Alice Tab 1: [0..30s] active on /pricing/discount
        makeEvent({
          project_id: projectId,
          session_id: 'sess_dwell_a',
          tab_id: 'tab_1',
          user_id: 'alice_dwell',
          anonymous_id: 'anon_dwell_a',
          seq_id: 1,
          event_type: '$pageview',
          event_name: '$pageview',
          url_path: '/pricing/discount',
          event_time_ms: dwellBase,
          client_ts: dwellBase,
          props_str: {
            display_name: 'Alice Dwell',
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'pricing',
            module_key: 'pricing-discount',
            module_label: 'Discount',
          },
        }),
        makeEvent({
          project_id: projectId,
          session_id: 'sess_dwell_a',
          tab_id: 'tab_1',
          user_id: 'alice_dwell',
          anonymous_id: 'anon_dwell_a',
          seq_id: 2,
          event_type: '$heartbeat',
          event_name: '$heartbeat',
          url_path: '/pricing/discount',
          event_time_ms: dwellBase + 30_000,
          client_ts: dwellBase + 30_000,
          active_duration_ms: 30_000,
          props_str: {
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'pricing',
            module_key: 'pricing-discount',
            module_label: 'Discount',
          },
          props_num: {
            active_start_ts: dwellBase,
            active_end_ts: dwellBase + 30_000,
            wall_duration_ms: 30_000,
          },
        }),
        // Alice Tab 2 overlapping [20s..40s] => deduped = 40_000ms (raw = 50_000ms) + first successful write at +25s
        makeEvent({
          project_id: projectId,
          session_id: 'sess_dwell_a',
          tab_id: 'tab_2',
          user_id: 'alice_dwell',
          anonymous_id: 'anon_dwell_a',
          seq_id: 1,
          event_type: '$pageview',
          event_name: '$pageview',
          url_path: '/api-product/multimodal',
          event_time_ms: dwellBase + 20_000,
          client_ts: dwellBase + 20_000,
          props_str: {
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'api-product',
            module_key: 'api-product-multimodal',
            module_label: 'Multimodal',
            sub_module: 'schema',
          },
        }),
        makeEvent({
          project_id: projectId,
          session_id: 'sess_dwell_a',
          tab_id: 'tab_2',
          user_id: 'alice_dwell',
          anonymous_id: 'anon_dwell_a',
          seq_id: 2,
          event_type: '$heartbeat',
          event_name: '$heartbeat',
          url_path: '/api-product/multimodal',
          event_time_ms: dwellBase + 40_000,
          client_ts: dwellBase + 40_000,
          active_duration_ms: 20_000,
          props_str: {
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'api-product',
            module_key: 'api-product-multimodal',
            module_label: 'Multimodal',
            sub_module: 'schema',
          },
          props_num: {
            active_start_ts: dwellBase + 20_000,
            active_end_ts: dwellBase + 40_000,
            wall_duration_ms: 20_000,
          },
        }),
        makeEvent({
          project_id: projectId,
          session_id: 'sess_dwell_a',
          tab_id: 'tab_2',
          user_id: 'alice_dwell',
          anonymous_id: 'anon_dwell_a',
          seq_id: 3,
          event_type: 'custom',
          event_name: '$api_action',
          url_path: '/api-product/multimodal',
          event_time_ms: dwellBase + 45_000,
          client_ts: dwellBase + 45_000,
          props_str: {
            brand: 'novita',
            runtime_mode: 'standalone',
            module_group: 'api-product',
            module_key: 'api-product-multimodal',
            module_label: 'Multimodal',
            sub_module: 'schema',
            is_mutation: 'true',
            biz_success: 'true',
            category: 'ai_tool',
          },
          props_num: { duration_ms: 320 },
        }),
        // Bob in ppio brand: 15_000ms active on path-derived fallback route
        makeEvent({
          project_id: projectId,
          session_id: 'sess_dwell_b',
          tab_id: 'tab_b',
          user_id: 'bob_dwell',
          anonymous_id: 'anon_dwell_b',
          seq_id: 1,
          event_type: '$pageview',
          event_name: '$pageview',
          url_path: '/pricing/discount',
          event_time_ms: dwellBase + 5_000,
          client_ts: dwellBase + 5_000,
          props_str: { brand: 'ppio', runtime_mode: 'wujie' },
        }),
        makeEvent({
          project_id: projectId,
          session_id: 'sess_dwell_b',
          tab_id: 'tab_b',
          user_id: 'bob_dwell',
          anonymous_id: 'anon_dwell_b',
          seq_id: 2,
          event_type: '$pageleave',
          event_name: '$pageleave',
          url_path: '/pricing/discount',
          event_time_ms: dwellBase + 20_000,
          client_ts: dwellBase + 20_000,
          active_duration_ms: 15_000,
          props_str: { brand: 'ppio', runtime_mode: 'wujie', leave_reason: 'spa_navigation' },
          props_num: {
            active_start_ts: dwellBase + 5_000,
            active_end_ts: dwellBase + 20_000,
            wall_duration_ms: 15_000,
          },
        }),
      ],
      { asyncInsert: false }
    );

    const dwellUsers = await chStore.getUserActivitySummaries({
      projectId,
      fromTsMs: dwellBase - 10_000,
      toTsMs: dwellBase + 120_000,
    });
    const aliceDwell = dwellUsers.find((u) => u.actor_id === 'alice_dwell');
    expect(aliceDwell).toBeDefined();
    expect(aliceDwell?.display_name).toBe('Alice Dwell');
    expect(aliceDwell?.deduped_active_ms).toBe(40_000);
    expect(aliceDwell?.raw_active_ms).toBe(50_000);
    expect(aliceDwell?.write_action_count).toBe(1);
    expect(aliceDwell?.write_success_count).toBe(1);
    expect(aliceDwell?.ai_tool_call_count).toBe(1);
    expect(aliceDwell?.daily_breakdown.length).toBeGreaterThanOrEqual(1);
    expect(aliceDwell?.top_modules.length).toBe(2);

    const searchedUsers = await chStore.getUserActivitySummaries({
      projectId,
      fromTsMs: dwellBase - 10_000,
      toTsMs: dwellBase + 120_000,
      actorQuery: 'Alice Dwell',
    });
    expect(searchedUsers.map((u) => u.actor_id)).toEqual(['alice_dwell']);

    const limitedDwellReport = await chStore.getUserActivityReport({
      projectId,
      fromTsMs: dwellBase - 10_000,
      toTsMs: dwellBase + 120_000,
      limit: 1,
    });
    expect(limitedDwellReport.users.map((u) => u.actor_id)).toEqual(['alice_dwell']);
    expect(limitedDwellReport.total_active_users).toBe(2);
    expect(limitedDwellReport.total_deduped_active_ms).toBe(55_000);

    const dwellModReport = await chStore.getModuleUsageReport({
      projectId,
      fromTsMs: dwellBase - 10_000,
      toTsMs: dwellBase + 120_000,
      groupBy: 'module_key',
    });
    const chDiscount = dwellModReport.rows.find((r) => r.module_key === 'pricing-discount');
    expect(chDiscount?.total_active_ms).toBe(45_000);
    expect(chDiscount?.unique_actors).toBe(2);

    const aliceModReport = await chStore.getModuleUsageReport({
      projectId,
      fromTsMs: dwellBase - 10_000,
      toTsMs: dwellBase + 120_000,
      actorQuery: 'Alice Dwell',
      groupBy: 'module_key',
    });
    const aliceDiscount = aliceModReport.rows.find((r) => r.module_key === 'pricing-discount');
    expect(aliceDiscount?.total_active_ms).toBe(30_000);
    expect(aliceDiscount?.unique_actors).toBe(1);
    const chMulti = dwellModReport.rows.find((r) => r.module_key === 'api-product-multimodal');
    expect(chMulti?.avg_first_write_ms).toBe(25_000);
    expect(chMulti?.ai_tool_call_count).toBe(1);
    expect(chMulti?.ai_tool_total_ms).toBe(320);

    const subModReport = await chStore.getModuleUsageReport({
      projectId,
      fromTsMs: dwellBase - 10_000,
      toTsMs: dwellBase + 120_000,
      groupBy: 'sub_module',
      moduleKey: 'api-product-multimodal',
    });
    expect(subModReport.rows).toHaveLength(1);
    expect(subModReport.rows[0].sub_module).toBe('schema');

    const chCohortCmp = await chStore.compareCohorts({
      project_id: projectId,
      dimension: 'brand',
      from_ts_ms: dwellBase - 10_000,
      to_ts_ms: dwellBase + 120_000,
      left: { value: 'novita', label: 'Novita' },
      right: { value: 'ppio', label: 'PPIO' },
    });
    expect(chCohortCmp.left.total_deduped_active_ms).toBe(40_000);
    expect(chCohortCmp.right.total_deduped_active_ms).toBe(15_000);
    expect(chCohortCmp.left.avg_first_write_ms).toBe(25_000);

    await expect(
      chStore.runReadonlySql(
        projectId,
        `SELECT dictGetString('identity_dict', 'canonical_user_id', ('other', 'a')) FROM events`
      )
    ).rejects.toThrow(SqlGuardError);

    await chStore.deleteActorData(projectId, 'user_stitched_3');
    const afterDeleteTimeline = await chStore.getActorTimeline(
      projectId,
      'user_stitched_3',
      baseTs - 60_000
    );
    expect(afterDeleteTimeline.length).toBe(0);
  });
});
