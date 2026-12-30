import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { gzipSync, strToU8 } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createStorageFromEnv,
  DEFAULT_DEMO_API_KEY,
  type StorageRuntime,
} from '@prooftrace/storage';
import { createIngestGatewayApp } from '@prooftrace/ingest-gateway';
import { createConsoleApiApp } from '../src/app.js';

describe('@prooftrace/console-api end-to-end HTTP lifecycle', () => {
  let tmpDir: string;
  let storage: StorageRuntime;
  let app: Hono;
  const sentAlertWebhooks: Array<{ url: string; body: Record<string, unknown> }> = [];

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prooftrace-console-test-'));
    storage = await createStorageFromEnv({
      STORAGE_DRIVER: 'sqlite',
      BLOB_DRIVER: 'local',
      QUEUE_DRIVER: 'direct',
      LOCAL_DATA_DIR: tmpDir,
      SQLITE_PATH: ':memory:',
    });
    app = new Hono();
    app.route('/', createIngestGatewayApp({ storage, disableRateLimit: true }).app);
    app.route(
      '/',
      createConsoleApiApp({
        storage,
        enableDemoApi: true,
        alertFetchFn: (async (url: string | URL, init?: RequestInit) => {
          sentAlertWebhooks.push({
            url: String(url),
            body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
          });
          return new Response(JSON.stringify({ code: 0 }), { status: 200 });
        }) as typeof fetch,
      })
    );
  });

  afterAll(async () => {
    await storage.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('correlates custom events, errors, stitched identity, HLS keyframe replay stream, and GDPR deletion', async () => {
    const t0 = Date.now() - 25_000;

    // 1. Ingest pre-login anonymous actions + API 502 error
    await app.request('/v1/e', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: t0 + 10_000,
        context: { anonymous_id: 'anon_e2e_1', session_id: 'sess_e2e_1', tab_id: 'tab_main' },
        events: [
          { event_id: '0193ce92-0100-7000-b001-000000000001', seq_id: 1, event_type: '$pageview', event_name: '$pageview', client_ts: t0, url: 'https://shop.test/pricing' },
          { event_id: '0193ce92-0100-7000-b001-000000000002', seq_id: 2, event_type: 'custom', event_name: 'select_plan', client_ts: t0 + 3000, url: 'https://shop.test/pricing', props: { plan: 'pro', price: 99 } },
          { event_id: '0193ce92-0100-7000-b001-000000000003', seq_id: 3, event_type: '$network', event_name: '$api_error', client_ts: t0 + 14_000, url: 'https://shop.test/checkout', http_status: 502, net_duration_ms: 620, trace_id: 'trace_abc123', error_message: 'POST /pay 502' },
        ],
      }),
    });

    // 2. Upload 3 replay chunks (chunk 0 = keyframe @ t0, chunk 1 = incremental @ t0+5s, chunk 2 = keyframe @ t0+12s)
    const chunks = [
      { idx: 0, start: t0, end: t0 + 4000, full: '1', evs: [{ type: 4, timestamp: t0 }, { type: 2, timestamp: t0 + 100 }] },
      { idx: 1, start: t0 + 5000, end: t0 + 9000, full: '0', evs: [{ type: 3, timestamp: t0 + 6000 }] },
      { idx: 2, start: t0 + 12_000, end: t0 + 16_000, full: '1', evs: [{ type: 4, timestamp: t0 + 12_000 }, { type: 2, timestamp: t0 + 12_100 }, { type: 3, timestamp: t0 + 14_000 }] },
    ];
    for (const ch of chunks) {
      const res = await app.request('/v1/r', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/gzip',
          'X-Api-Key': DEFAULT_DEMO_API_KEY,
          'X-Session-Id': 'sess_e2e_1',
          'X-Tab-Id': 'tab_main',
          'X-Chunk-Index': String(ch.idx),
          'X-Start-Client-Ts': String(ch.start),
          'X-End-Client-Ts': String(ch.end),
          'X-Has-Full-Snapshot': ch.full,
          'X-Events-Count': String(ch.evs.length),
        },
        body: gzipSync(strToU8(JSON.stringify(ch.evs))),
      });
      expect(res.status).toBe(202);
    }

    // 3. User signs in -> $identify
    await app.request('/v1/e', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: t0 + 18_000,
        context: { anonymous_id: 'anon_e2e_1', user_id: 'user_bob_42', session_id: 'sess_e2e_1', tab_id: 'tab_main' },
        events: [
          { event_id: '0193ce92-0100-7000-b001-000000000004', seq_id: 4, event_type: '$identify', event_name: '$identify', client_ts: t0 + 17_000, url: 'https://shop.test/profile' },
        ],
      }),
    });

    // 4. Filter sessions by custom event + errors + replay (and meaningfulReplay=1)
    const sessRes = await app.request(
      '/api/sessions?projectId=proj_demo&eventName=select_plan&hasErrors=1&hasReplay=1&meaningfulReplay=1'
    );
    const sessJson = (await sessRes.json()) as {
      sessions: Array<{
        session_id: string;
        resolved_actor_id: string;
        replay_chunk_count: number;
        replay_playable?: boolean;
        replay_events_count?: number;
      }>;
    };
    expect(sessJson.sessions.length).toBe(1);
    expect(sessJson.sessions[0].resolved_actor_id).toBe('user_bob_42');
    expect(sessJson.sessions[0].replay_chunk_count).toBe(3);
    expect(sessJson.sessions[0].replay_playable).toBe(true);
    expect(sessJson.sessions[0].replay_events_count).toBe(6);

    // 5. HLS-like keyframe seek stream from t0+14_000 -> starts cleanly at keyframe chunk #2 (skipping chunks 0 & 1!)
    const streamRes = await app.request(`/api/replays/sess_e2e_1/stream?projectId=proj_demo&fromTs=${t0 + 14_000}`);
    const streamJson = (await streamRes.json()) as { keyframe_chunk_index: number; loaded_chunks: number; total_chunks: number; events: unknown[] };
    expect(streamJson.total_chunks).toBe(3);
    expect(streamJson.keyframe_chunk_index).toBe(2);
    expect(streamJson.loaded_chunks).toBe(1);
    expect(streamJson.events.length).toBe(3);

    // 6. User stitched timeline returns all 4 events (3 anonymous + 1 logged-in)
    const userRes = await app.request('/api/users/user_bob_42/timeline?projectId=proj_demo');
    const userJson = (await userRes.json()) as { events: unknown[]; linked_anonymous_ids: string[] };
    expect(userJson.events.length).toBe(4);
    expect(userJson.linked_anonymous_ids).toEqual(['anon_e2e_1']);

    // 7. GDPR Delete purges events & all 3 replay blobs
    const delRes = await app.request('/api/privacy/actor/user_bob_42?projectId=proj_demo', {
      method: 'DELETE',
    });
    const delJson = (await delRes.json()) as { deleted: boolean; purged_replay_chunks: number };
    expect(delJson.deleted).toBe(true);
    expect(delJson.purged_replay_chunks).toBe(3);

    const afterDelStream = await app.request('/api/replays/sess_e2e_1/stream?projectId=proj_demo');
    expect(afterDelStream.status).toBe(404);
  });

  it('serves Phase 1 user/module analytics, Phase 3 Semantic Catalog, narrative compression, guarded SQL, and MCP JSON-RPC 2.0', async () => {
    const t0 = Date.now() - 90_000;

    // 1. Register project semantic catalog (simulating admin-cloudplatform route + Spec sync)
    const putCatalogRes = await app.request('/api/projects/proj_demo/catalog', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_name: 'admin-cloudplatform',
        modules: [
          {
            module_group: 'api-product',
            module_key: 'api-product-multimodal',
            label: '多模态产品',
            path: '/api-product/multimodal',
            sub_modules: ['config', 'product'],
            spec_summary: 'Configure multimodal OpenAPI schemas, pricing JSON, and AI-assisted examples.',
          },
          {
            module_group: 'pricing',
            module_key: 'pricing-discount',
            label: '折扣管理',
            path: '/pricing/discount',
            spec_summary: 'Single and batch serial discount edits with redline verification.',
          },
        ],
        events: [
          {
            event_name: '$api_action',
            event_type: 'custom',
            description: 'Admin platform API write or AI tool invocation.',
          },
        ],
      }),
    });
    expect(putCatalogRes.status).toBe(200);

    // 2. Ingest realistic admin ops telemetry across 2 tabs with overlapping active intervals
    const ingestRes = await app.request('/v1/e', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: t0 + 60_000,
        context: {
          anonymous_id: 'anon_ops_1',
          user_id: 'ops_zhangsan',
          session_id: 'sess_ops_1',
          tab_id: 'tab_a',
        },
        events: [
          {
            event_id: '0193ce92-0200-7000-b001-000000000001',
            seq_id: 1,
            event_type: '$pageview',
            event_name: '$pageview',
            client_ts: t0,
            url: 'https://console.novita.test/api-product/multimodal',
            path: '/api-product/multimodal',
            props: {
              brand: 'novita',
              runtime_mode: 'standalone',
              module_group: 'api-product',
              module_key: 'api-product-multimodal',
              module_label: '多模态产品',
              sub_module: 'config',
              display_name: '张三',
            },
          },
          {
            event_id: '0193ce92-0200-7000-b001-000000000002',
            seq_id: 2,
            event_type: '$heartbeat',
            event_name: '$heartbeat',
            client_ts: t0 + 30_000,
            url: 'https://console.novita.test/api-product/multimodal',
            path: '/api-product/multimodal',
            active_duration_ms: 30_000,
            props: {
              brand: 'novita',
              runtime_mode: 'standalone',
              module_group: 'api-product',
              module_key: 'api-product-multimodal',
              module_label: '多模态产品',
              sub_module: 'config',
              active_start_ts: t0,
              active_end_ts: t0 + 30_000,
              wall_duration_ms: 30_000,
              slice_reason: 'heartbeat',
            },
          },
          {
            event_id: '0193ce92-0200-7000-b001-000000000003',
            seq_id: 3,
            event_type: '$subview',
            event_name: '$subview',
            client_ts: t0 + 30_500,
            url: 'https://console.novita.test/api-product/multimodal',
            path: '/api-product/multimodal',
            props: {
              brand: 'novita',
              runtime_mode: 'standalone',
              module_group: 'api-product',
              module_key: 'api-product-multimodal',
              module_label: '多模态产品',
              sub_module: 'product',
              prev_sub_module: 'config',
            },
          },
          {
            event_id: '0193ce92-0200-7000-b001-000000000004',
            seq_id: 4,
            event_type: 'custom',
            event_name: '$api_action',
            client_ts: t0 + 40_000,
            url: 'https://console.novita.test/api-product/multimodal',
            path: '/api-product/multimodal',
            http_status: 200,
            net_duration_ms: 320,
            props: {
              brand: 'novita',
              runtime_mode: 'standalone',
              module_group: 'api-product',
              module_key: 'api-product-multimodal',
              module_label: '多模态产品',
              sub_module: 'product',
              method: 'POST',
              api_path: '/v1/admin/fusion/create',
              is_mutation: true,
              biz_success: true,
              category: 'write',
              duration_ms: 320,
            },
          },
          {
            event_id: '0193ce92-0200-7000-b001-000000000005',
            seq_id: 5,
            event_type: '$pageleave',
            event_name: '$pageleave',
            client_ts: t0 + 45_000,
            url: 'https://console.novita.test/api-product/multimodal',
            path: '/api-product/multimodal',
            active_duration_ms: 15_000,
            props: {
              brand: 'novita',
              runtime_mode: 'standalone',
              module_group: 'api-product',
              module_key: 'api-product-multimodal',
              module_label: '多模态产品',
              sub_module: 'product',
              active_start_ts: t0 + 30_000,
              active_end_ts: t0 + 45_000,
              wall_duration_ms: 15_000,
              leave_reason: 'spa_navigation',
            },
          },
        ],
      }),
    });
    expect(ingestRes.status).toBe(202);

    // 3. Query REST Analytics Endpoints
    const usersRes = await app.request('/api/analytics/users?projectId=proj_demo&hours=24');
    expect(usersRes.status).toBe(200);
    const usersJson = (await usersRes.json()) as {
      users: Array<{ actor_id: string; deduped_active_ms: number; write_action_count: number }>;
      total_active_users: number;
      total_deduped_active_ms: number;
    };
    const zhangsan = usersJson.users.find((u) => u.actor_id === 'ops_zhangsan')!;
    expect(zhangsan.deduped_active_ms).toBe(45_000);
    expect(zhangsan.write_action_count).toBe(1);
    expect(usersJson.total_active_users).toBeGreaterThanOrEqual(1);
    expect(usersJson.total_deduped_active_ms).toBeGreaterThanOrEqual(45_000);

    const modRes = await app.request(
      '/api/analytics/modules?projectId=proj_demo&hours=24&groupBy=sub_module'
    );
    expect(modRes.status).toBe(200);
    const modJson = (await modRes.json()) as {
      rows: Array<{ module_key: string; sub_module: string; total_active_ms: number }>;
    };
    expect(
      modJson.rows.find((r) => r.sub_module === 'config')?.total_active_ms
    ).toBe(30_000);
    expect(
      modJson.rows.find((r) => r.sub_module === 'product')?.total_active_ms
    ).toBe(15_000);

    const filteredModRes = await app.request(
      '/api/analytics/modules?projectId=proj_demo&hours=24&groupBy=sub_module&q=ops_zhangsan'
    );
    expect(filteredModRes.status).toBe(200);
    const filteredModJson = (await filteredModRes.json()) as {
      rows: Array<{ sub_module: string; total_active_ms: number }>;
    };
    expect(filteredModJson.rows.find((r) => r.sub_module === 'config')?.total_active_ms).toBe(
      30_000
    );

    const emptyModRes = await app.request(
      '/api/analytics/modules?projectId=proj_demo&hours=24&groupBy=sub_module&q=nobody_matches'
    );
    expect(emptyModRes.status).toBe(200);
    const emptyModJson = (await emptyModRes.json()) as { rows: unknown[]; total_visits: number };
    expect(emptyModJson.rows).toHaveLength(0);
    expect(emptyModJson.total_visits).toBe(0);

    // 4. Query Agent Catalog & Narrative & Guarded SQL
    const catRes = await app.request('/api/agent/catalog?projectId=proj_demo');
    const catJson = (await catRes.json()) as {
      app_name: string;
      modules: unknown[];
      metrics_glossary: unknown[];
    };
    expect(catJson.app_name).toBe('admin-cloudplatform');
    expect(catJson.modules.length).toBe(2);
    expect(catJson.metrics_glossary.length).toBeGreaterThanOrEqual(6);

    const sqlOkRes = await app.request('/api/agent/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project_id: 'proj_demo',
        sql: 'SELECT user_id, SUM(active_duration_ms) AS active_ms FROM events GROUP BY user_id',
      }),
    });
    expect(sqlOkRes.status).toBe(200);
    const sqlOkJson = (await sqlOkRes.json()) as { row_count: number; rows: Array<Record<string, unknown>> };
    expect(sqlOkJson.rows.some((r) => r.user_id === 'ops_zhangsan' && Number(r.active_ms) === 45_000)).toBe(true);

    const sqlBadRes = await app.request('/api/agent/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project_id: 'proj_demo',
        sql: 'SELECT * FROM projects',
      }),
    });
    expect(sqlBadRes.status).toBe(400);

    // 5. Exercise Streamable HTTP MCP JSON-RPC 2.0 endpoint
    const mcpInit = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    });
    expect(mcpInit.status).toBe(200);
    const mcpInitJson = (await mcpInit.json()) as { result: { serverInfo: { name: string } } };
    expect(mcpInitJson.result.serverInfo.name).toBe('prooftrace-analytics-mcp');

    const mcpTools = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const mcpToolsJson = (await mcpTools.json()) as { result: { tools: Array<{ name: string }> } };
    expect(mcpToolsJson.result.tools.map((t) => t.name)).toContain('get_user_activity_summary');
    expect(mcpToolsJson.result.tools.map((t) => t.name)).toContain('run_readonly_sql');

    const mcpCall = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'get_behavior_narrative',
          arguments: { project_id: 'proj_demo', session_id: 'sess_ops_1' },
        },
      }),
    });
    const mcpCallJson = (await mcpCall.json()) as {
      result: { isError: boolean; structuredContent: { summary_text: string; deduped_active_ms: number } };
    };
    expect(mcpCallJson.result.isError).toBe(false);
    expect(mcpCallJson.result.structuredContent.deduped_active_ms).toBe(45_000);
    expect(mcpCallJson.result.structuredContent.summary_text).toContain('ops_zhangsan');

    const mcpResRead = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: 'prooftrace://projects/proj_demo/metrics-guide' },
      }),
    });
    const mcpResJson = (await mcpResRead.json()) as {
      result: { contents: Array<{ text: string }> };
    };
    expect(mcpResJson.result.contents[0].text).toContain('deduped_active_ms');

    // 6. Verify observability headers, /readyz, /metrics, and admin ops health/alerts API
    expect(usersRes.headers.get('x-request-id')).toBeTruthy();
    expect(usersRes.headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    const readyRes = await app.request('/readyz');
    expect(readyRes.status).toBe(200);

    const metricsText = await (await app.request('/metrics')).text();
    expect(metricsText).toContain('prooftrace_http_requests_total');
    expect(metricsText).toContain('prooftrace_mcp_tool_calls_total');
    expect(metricsText).toContain('prooftrace_replay_stream_chunks_fetched');

    const opsHealthRes = await app.request('/api/admin/ops/health');
    expect(opsHealthRes.status).toBe(200);
    const opsHealth = (await opsHealthRes.json()) as {
      status: string;
      alerts: unknown[];
      dependencies: Record<string, { ok: boolean }>;
      engine: { engine: string; top_projects_24h: Array<{ project_id: string }> };
    };
    expect(['ok', 'warning', 'critical']).toContain(opsHealth.status);
    expect(Array.isArray(opsHealth.alerts)).toBe(true);
    expect(opsHealth.dependencies.sqlite.ok).toBe(true);
    expect(opsHealth.engine.engine).toBe('sqlite');

    const alertCheckRes = await app.request('/api/admin/ops/alerts/check', { method: 'POST' });
    expect(alertCheckRes.status).toBe(200);
    const alertCheckJson = (await alertCheckRes.json()) as { dispatched: { sent: number; resolved: number } };
    expect(typeof alertCheckJson.dispatched.sent).toBe('number');

    // 7. Verify POST /api/funnel/sessions drill-down & paginated/filtered GET /api/sessions
    const funnelSessRes = await app.request('/api/funnel/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project_id: 'proj_demo',
        window_seconds: 1800,
        from_ts_ms: t0 - 60_000,
        to_ts_ms: Date.now() + 60_000,
        steps: [
          { event_type: '$pageview', url_path: '/api-product/multimodal' },
          { event_type: 'custom', event_name: 'never_happened_event' },
        ],
        step_index: 2,
        outcome: 'dropped',
      }),
    });
    expect(funnelSessRes.status).toBe(200);
    const funnelSessJson = (await funnelSessRes.json()) as {
      total_actors: number;
      sessions: Array<{ session_id: string }>;
    };
    expect(funnelSessJson.total_actors).toBeGreaterThanOrEqual(1);
    expect(funnelSessJson.sessions.map((s) => s.session_id)).toContain('sess_ops_1');

    const badFunnelSess = await app.request('/api/funnel/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project_id: 'proj_demo',
        steps: [{ event_type: '$pageview' }],
        step_index: 1,
        outcome: 'dropped',
      }),
    });
    expect(badFunnelSess.status).toBe(400);

    const filteredSessRes = await app.request(
      '/api/sessions?projectId=proj_demo&brand=novita&runtimeMode=standalone&urlPath=/api-product&sortBy=active_ms&limit=1&offset=0'
    );
    expect(filteredSessRes.status).toBe(200);
    const filteredSessJson = (await filteredSessRes.json()) as {
      sessions: Array<{ session_id: string }>;
      total: number;
      has_more: boolean;
      limit: number;
      offset: number;
    };
    expect(filteredSessJson.sessions.length).toBe(1);
    expect(filteredSessJson.sessions[0].session_id).toBe('sess_ops_1');
    expect(filteredSessJson.total).toBe(1);
    expect(filteredSessJson.has_more).toBe(false);
    expect(filteredSessJson.limit).toBe(1);
    expect(filteredSessJson.offset).toBe(0);

    // Insert a second session so pagination returns total > limit and has_more toggles across pages
    await storage.analytics.insertEvents([
      {
        project_id: 'proj_demo',
        event_time: new Date(t0 + 60_000).toISOString(),
        event_time_ms: t0 + 60_000,
        client_ts: t0 + 60_000,
        ingested_at: new Date(t0 + 60_500).toISOString(),
        event_id: '0193ce92-0200-7000-b001-000000000099',
        seq_id: 1,
        event_type: '$pageview',
        event_name: '$pageview',
        session_id: 'sess_ops_2',
        tab_id: 'tab_ops_2',
        anonymous_id: 'anon_ops_2',
        user_id: 'ops_lisi',
        url: 'https://console.novita.test/billing',
        url_path: '/billing',
        referrer_domain: '',
        utm_source: '',
        utm_medium: '',
        utm_campaign: '',
        country: 'CN',
        region: '',
        device_type: 'desktop',
        os_name: 'macOS',
        browser_name: 'Chrome',
        release_version: '1.0.0',
        active_duration_ms: 5_000,
        max_scroll_pct: 50,
        http_status: 0,
        net_duration_ms: 0,
        trace_id: '',
        error_fingerprint: '',
        error_message: '',
        props_str: { brand: 'novita', runtime_mode: 'standalone' },
        props_num: {},
      },
    ]);

    const allPagedSessRes = await app.request('/api/sessions?projectId=proj_demo&limit=1&offset=0');
    expect(allPagedSessRes.status).toBe(200);
    const allPagedSessJson = (await allPagedSessRes.json()) as {
      sessions: Array<{ session_id: string }>;
      total: number;
      has_more: boolean;
      limit: number;
      offset: number;
    };
    expect(allPagedSessJson.sessions.length).toBe(1);
    expect(allPagedSessJson.total).toBe(2);
    expect(allPagedSessJson.has_more).toBe(true);

    const allPagedSessPage2Res = await app.request(
      '/api/sessions?projectId=proj_demo&limit=1&offset=1'
    );
    expect(allPagedSessPage2Res.status).toBe(200);
    const allPagedSessPage2Json = (await allPagedSessPage2Res.json()) as {
      sessions: Array<{ session_id: string }>;
      total: number;
      has_more: boolean;
      limit: number;
      offset: number;
    };
    expect(allPagedSessPage2Json.sessions.length).toBe(1);
    expect(allPagedSessPage2Json.total).toBe(2);
    expect(allPagedSessPage2Json.has_more).toBe(false);
  });

  it('serves Error Issues triage, API Health endpoints, trace_url_template validation, and Route B1 MCP tools', async () => {
    const now = Date.now();
    await storage.analytics.insertEvents([
      {
        project_id: 'proj_demo',
        event_time: new Date(now - 20_000).toISOString(),
        event_time_ms: now - 20_000,
        client_ts: now - 20_000,
        ingested_at: new Date(now - 19_000).toISOString(),
        event_id: 'ev_b1_err_1',
        seq_id: 1,
        event_type: '$error',
        event_name: '$js_error',
        session_id: 'sess_b1_1',
        tab_id: 'tab_1',
        anonymous_id: 'anon_b1_1',
        user_id: 'ops_user_1',
        url: 'https://admin.example.com/pricing',
        url_path: '/pricing',
        referrer_domain: '',
        utm_source: '',
        utm_medium: '',
        utm_campaign: '',
        country: 'CN',
        region: '',
        device_type: 'desktop',
        os_name: 'macOS',
        browser_name: 'Chrome',
        release_version: '2.4.0',
        active_duration_ms: 0,
        max_scroll_pct: 0,
        http_status: 0,
        net_duration_ms: 0,
        trace_id: '',
        error_fingerprint: 'err_b1_fp_1',
        error_message: 'TypeError: discount is undefined',
        props_str: {
          brand: 'novita',
          runtime_mode: 'wujie',
          module_key: 'pricing',
          culprit: 'applyDiscount (/assets/Pricing.js:88)',
          handled: 'false',
          frames_json: JSON.stringify([
            { file: '/assets/Pricing.js', fn: 'applyDiscount', line: 88, col: 5, in_app: true },
          ]),
        },
        props_num: {},
      },
      {
        project_id: 'proj_demo',
        event_time: new Date(now - 15_000).toISOString(),
        event_time_ms: now - 15_000,
        client_ts: now - 15_000,
        ingested_at: new Date(now - 14_000).toISOString(),
        event_id: 'ev_b1_net_1',
        seq_id: 2,
        event_type: '$network',
        event_name: '$api_biz_error',
        session_id: 'sess_b1_1',
        tab_id: 'tab_1',
        anonymous_id: 'anon_b1_1',
        user_id: 'ops_user_1',
        url: 'https://admin.example.com/pricing',
        url_path: '/pricing',
        referrer_domain: '',
        utm_source: '',
        utm_medium: '',
        utm_campaign: '',
        country: 'CN',
        region: '',
        device_type: 'desktop',
        os_name: 'macOS',
        browser_name: 'Chrome',
        release_version: '2.4.0',
        active_duration_ms: 0,
        max_scroll_pct: 0,
        http_status: 200,
        net_duration_ms: 680,
        trace_id: 'tr_b1_biz_999',
        error_fingerprint: 'net_biz_POST_40001_/api/v1/discounts/:id',
        error_message: 'POST /api/v1/discounts/:id biz error (40001)',
        props_str: {
          method: 'POST',
          api_path: '/api/v1/discounts/551122',
          api_route: '/api/v1/discounts/:id',
          brand: 'novita',
          runtime_mode: 'wujie',
          module_key: 'pricing',
          biz_success: 'false',
          biz_error_code: '40001',
          biz_error_message: 'Invalid tier',
        },
        props_num: { sample_weight: 1 },
      },
    ]);

    // Reject dangerous javascript: trace_url_template
    const badTraceRes = await app.request('/api/projects/proj_demo', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trace_url_template: 'javascript:alert(1)' }),
    });
    expect(badTraceRes.status).toBe(400);

    // Accept valid https:// trace_url_template
    const goodTraceRes = await app.request('/api/projects/proj_demo', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trace_url_template: 'https://grafana.internal/explore?traceId={{trace_id}}',
      }),
    });
    expect(goodTraceRes.status).toBe(200);
    const goodTraceJson = (await goodTraceRes.json()) as {
      project: { trace_url_template: string };
    };
    expect(goodTraceJson.project.trace_url_template).toBe(
      'https://grafana.internal/explore?traceId={{trace_id}}'
    );

    // List Error Issues
    const listRes = await app.request('/api/projects/proj_demo/issues?hours=24&brand=novita');
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      items: Array<{ fingerprint: string; status: string; occurrences: number }>;
      counts_by_status: Record<string, number>;
    };
    expect(listJson.items.some((i) => i.fingerprint === 'err_b1_fp_1')).toBe(true);

    // Issue Detail
    const detailRes = await app.request('/api/projects/proj_demo/issues/err_b1_fp_1?hours=24');
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      issue: { fingerprint: string };
      samples: Array<{ frames: Array<{ fn: string }> }>;
    };
    expect(detailJson.issue.fingerprint).toBe('err_b1_fp_1');
    expect(detailJson.samples[0].frames[0].fn).toBe('applyDiscount');

    // Patch & Bulk update issue status
    const patchRes = await app.request('/api/projects/proj_demo/issues/err_b1_fp_1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'resolved', resolved_in_release: '2.4.0', note: 'Patched' }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { issue: { status: string; note: string } };
    expect(patchJson.issue.status).toBe('resolved');
    expect(patchJson.issue.note).toBe('Patched');

    const bulkRes = await app.request('/api/projects/proj_demo/issues/bulk', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fingerprints: ['err_b1_fp_1'], status: 'open' }),
    });
    expect(bulkRes.status).toBe(200);
    expect(((await bulkRes.json()) as { updated_count: number }).updated_count).toBe(1);

    // API Health list + endpoint detail
    const healthRes = await app.request('/api/projects/proj_demo/api-health?hours=24&brand=novita');
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      endpoints: Array<{ method: string; api_route: string; biz_err_count: number }>;
    };
    expect(
      healthJson.endpoints.some(
        (e) => e.method === 'POST' && e.api_route === '/api/v1/discounts/:id' && e.biz_err_count === 1
      )
    ).toBe(true);

    const apiDetailRes = await app.request(
      '/api/projects/proj_demo/api-health/detail?method=POST&route=%2Fapi%2Fv1%2Fdiscounts%2F%3Aid&hours=24'
    );
    expect(apiDetailRes.status).toBe(200);
    const apiDetailJson = (await apiDetailRes.json()) as {
      samples: Array<{ trace_id: string; biz_error_code: string }>;
    };
    expect(apiDetailJson.samples[0].trace_id).toBe('tr_b1_biz_999');
    expect(apiDetailJson.samples[0].biz_error_code).toBe('40001');

    // MCP tools: triage_error_issues + get_api_health_report
    const mcpIssueRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: {
          name: 'triage_error_issues',
          arguments: { project_id: 'proj_demo', fingerprint: 'err_b1_fp_1', hours: 24 },
        },
      }),
    });
    expect(mcpIssueRes.status).toBe(200);
    const mcpIssueJson = (await mcpIssueRes.json()) as {
      result: { structuredContent: { issue: { fingerprint: string } } };
    };
    expect(mcpIssueJson.result.structuredContent.issue.fingerprint).toBe('err_b1_fp_1');

    const mcpApiRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: {
          name: 'get_api_health_report',
          arguments: {
            project_id: 'proj_demo',
            method: 'POST',
            api_route: '/api/v1/discounts/:id',
            hours: 24,
          },
        },
      }),
    });
    expect(mcpApiRes.status).toBe(200);
    const mcpApiJson = (await mcpApiRes.json()) as {
      result: { structuredContent: { samples: Array<{ trace_id: string }> } };
    };
    expect(mcpApiJson.result.structuredContent.samples[0].trace_id).toBe('tr_b1_biz_999');
  });

  it('serves Route B2 SourceMap upload + read-time symbolication + alert rules and Route B3 vitals/frustrations + MCP tool', async () => {
    const t0 = Date.now() - 10_000;

    // 1. Upload gzipped SourceMap v3 for release 4.0.0
    const srcContent = [
      'export function runCheckout(cart) {',
      '  const items = cart.items;',
      '  return items.total.toFixed(2);',
      '}',
    ].join('\n');
    const rawMap = JSON.stringify({
      version: 3,
      debugId: 'deadbeef-1111-4222-a333-444444444444',
      sources: ['src/pages/Checkout.tsx'],
      sourcesContent: [srcContent],
      names: ['runCheckout'],
      // VLQ: genCol=10, srcIdx=0, origLine=2 (1-based line 3), origCol=9, nameIdx=0
      mappings: 'UAESA',
    });
    const gzMap = gzipSync(strToU8(rawMap));

    const uploadRes = await app.request('/api/projects/proj_demo/releases/4.0.0/sourcemaps', {
      method: 'POST',
      headers: {
        'content-type': 'application/gzip',
        'x-prooftrace-filename': 'checkout-400.js.map',
        'x-prooftrace-url-path': '/assets/checkout-400.js',
        'x-prooftrace-debug-id': 'deadbeef-1111-4222-a333-444444444444',
      },
      body: gzMap,
    });
    expect(uploadRes.status).toBe(201);

    // Reject invalid non-v3 SourceMap payload
    const badMapRes = await app.request('/api/projects/proj_demo/releases/4.0.0/sourcemaps', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file_name: 'bad.map', url_path: '/bad.js', content: '{"hello":1}' }),
    });
    expect(badMapRes.status).toBe(400);

    const listSmRes = await app.request('/api/projects/proj_demo/releases/sourcemaps');
    expect(listSmRes.status).toBe(200);
    const listSmJson = (await listSmRes.json()) as {
      releases: Array<{ release_version: string; file_count: number }>;
    };
    expect(listSmJson.releases.some((r) => r.release_version === '4.0.0' && r.file_count === 1)).toBe(true);

    // 2. Ingest minified error + B3 vitals, soft-nav, long task, and frustration events
    const ingestRes = await app.request('/v1/e', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sdk: { name: '@prooftrace/sdk-web', version: '0.4.0' },
        sent_at: Date.now(),
        context: {
          anonymous_id: 'anon_b2b3_1',
          user_id: 'u_b2b3_1',
          session_id: 'sess_b2b3_1',
          tab_id: 'tab_1',
          release: '4.0.0',
        },
        events: [
          {
            event_id: 'ev_b2_sym_1',
            seq_id: 1,
            client_ts: t0,
            event_type: '$error',
            event_name: '$js_error',
            url: 'https://app.novita.ai/checkout',
            path: '/checkout',
            error_fingerprint: 'err_b2_sym_fp',
            error_message: 'TypeError: Cannot read toFixed',
            props: {
              brand: 'novita',
              runtime_mode: 'wujie',
              module_key: '/checkout',
              frames_json: JSON.stringify([
                { file: 'https://cdn.novita.ai/assets/checkout-400.js', fn: 'r', line: 1, col: 10, in_app: true },
              ]),
              debug_ids: JSON.stringify({
                'https://cdn.novita.ai/assets/checkout-400.js': 'deadbeef-1111-4222-a333-444444444444',
              }),
            },
          },
          {
            event_id: 'ev_b3_lcp_1',
            seq_id: 2,
            client_ts: t0 + 500,
            event_type: '$vital',
            event_name: '$web_vital',
            url: 'https://app.novita.ai/checkout',
            path: '/checkout',
            props: { metric: 'LCP', value: 4200, rating: 'poor', brand: 'novita', runtime_mode: 'wujie', module_key: '/checkout' },
          },
          {
            event_id: 'ev_b3_route_1',
            seq_id: 3,
            client_ts: t0 + 800,
            event_type: '$vital',
            event_name: '$route_perf',
            url: 'https://app.novita.ai/checkout',
            path: '/checkout',
            props: {
              from_module_key: '/pricing',
              module_key: '/checkout',
              transition_type: 'wujie_subapp',
              route_change_ms: 310,
              api_settle_ms: 640,
              long_task_count: 1,
              total_blocking_ms: 90,
              brand: 'novita',
            },
          },
          {
            event_id: 'ev_b3_rage_1',
            seq_id: 4,
            client_ts: t0 + 1200,
            event_type: '$frustration',
            event_name: '$rage_click',
            url: 'https://app.novita.ai/checkout',
            path: '/checkout',
            props: {
              target_selector: 'button[data-testid="confirm-pay"]',
              target_tag: 'button',
              module_key: '/checkout',
              brand: 'novita',
              click_count: 3,
            },
          },
        ],
      }),
    });
    expect(ingestRes.status).toBe(202);

    // 3. Issue detail automatically returns symbolicated original TS/TSX frame + source_context!
    const detailRes = await app.request('/api/projects/proj_demo/issues/err_b2_sym_fp?hours=24');
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      samples: Array<{
        frames: Array<{
          symbolicated?: boolean;
          orig_file?: string;
          orig_fn?: string;
          orig_line?: number;
          source_context?: { line: string };
        }>;
      }>;
    };
    expect(detailJson.samples[0].frames[0]).toMatchObject({
      symbolicated: true,
      orig_file: 'src/pages/Checkout.tsx',
      orig_fn: 'runCheckout',
      orig_line: 3,
    });
    expect(detailJson.samples[0].frames[0].source_context?.line).toContain('items.total.toFixed(2)');

    // 4. Project Alert Rules: SSRF check + CRUD + test push + evaluate
    const badRuleRes = await app.request('/api/projects/proj_demo/alert-rules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad SSRF',
        rule_type: 'error_spike',
        webhook_url: 'http://169.254.169.254/latest/meta-data/',
      }),
    });
    expect(badRuleRes.status).toBe(400);

    const createRuleRes = await app.request('/api/projects/proj_demo/alert-rules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Checkout LCP 劣化告警',
        rule_type: 'vitals_regression',
        channel: 'feishu',
        webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/demo-123',
        window_minutes: 60,
        threshold_count: 1,
        threshold_latency_ms: 4000,
      }),
    });
    expect(createRuleRes.status).toBe(201);
    const createdRuleId = ((await createRuleRes.json()) as { rule: { id: string } }).rule.id;

    const createWebhookRuleRes = await app.request('/api/projects/proj_demo/alert-rules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '通用 Webhook 回归告警',
        rule_type: 'error_regression',
        channel: 'webhook',
        webhook_url: 'https://hooks.example.com/prooftrace/alerts',
      }),
    });
    expect(createWebhookRuleRes.status).toBe(201);
    const webhookRuleId = ((await createWebhookRuleRes.json()) as { rule: { id: string } }).rule.id;

    // Partial PATCH (toggle enabled) must preserve channel='webhook' instead of resetting to 'feishu'
    const patchWebhookRes = await app.request(
      `/api/projects/proj_demo/alert-rules/${webhookRuleId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      }
    );
    expect(patchWebhookRes.status).toBe(200);
    const patchedWebhookRule = (
      (await patchWebhookRes.json()) as { rule: { enabled: boolean; channel: string } }
    ).rule;
    expect(patchedWebhookRule.enabled).toBe(false);
    expect(patchedWebhookRule.channel).toBe('webhook');

    const testPushRes = await app.request(
      `/api/projects/proj_demo/alert-rules/${createdRuleId}/test`,
      { method: 'POST' }
    );
    expect(testPushRes.status).toBe(200);
    expect(((await testPushRes.json()) as { delivered: boolean }).delivered).toBe(true);

    const evalRes = await app.request('/api/projects/proj_demo/alert-rules/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ignore_cooldown: true }),
    });
    expect(evalRes.status).toBe(200);
    const evalJson = (await evalRes.json()) as { triggered_events: Array<{ delivered: boolean }> };
    expect(evalJson.triggered_events).toHaveLength(1);
    expect(evalJson.triggered_events[0].delivered).toBe(true);
    expect(sentAlertWebhooks.length).toBeGreaterThanOrEqual(2);

    // Admin global sweep endpoint evaluates all projects with enabled rules (respecting cooldown)
    const globalSweepRes = await app.request('/api/admin/ops/project-alerts/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ignore_cooldown: false }),
    });
    expect(globalSweepRes.status).toBe(200);
    const globalSweepJson = (await globalSweepRes.json()) as {
      projects_checked: number;
      evaluated_rules: number;
      triggered_events: unknown[];
    };
    expect(globalSweepJson.projects_checked).toBeGreaterThanOrEqual(1);
    expect(globalSweepJson.evaluated_rules).toBeGreaterThanOrEqual(1);
    expect(globalSweepJson.triggered_events).toHaveLength(0);

    // 5. B3 HTTP endpoints & MCP get_web_vitals_report
    const vitalsRes = await app.request('/api/projects/proj_demo/vitals/summary?hours=24&brand=novita');
    expect(vitalsRes.status).toBe(200);
    const vitalsJson = (await vitalsRes.json()) as {
      metrics: Array<{ metric: string; p75: number }>;
    };
    expect(vitalsJson.metrics.find((m) => m.metric === 'LCP')?.p75).toBe(4200);

    const routesRes = await app.request('/api/projects/proj_demo/vitals/routes?hours=24');
    expect(routesRes.status).toBe(200);
    const routesJson = (await routesRes.json()) as {
      routes: Array<{ module_key: string; transition_type: string }>;
    };
    expect(routesJson.routes.some((r) => r.module_key === '/checkout')).toBe(true);

    const frustRes = await app.request('/api/projects/proj_demo/frustrations?hours=24');
    expect(frustRes.status).toBe(200);
    const frustJson = (await frustRes.json()) as {
      total_rage_clicks: number;
      hotspots: Array<{ target_selector: string }>;
    };
    expect(frustJson.total_rage_clicks).toBe(1);
    expect(frustJson.hotspots[0].target_selector).toBe('button[data-testid="confirm-pay"]');

    const mcpVitalsRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: {
          name: 'get_web_vitals_report',
          arguments: { project_id: 'proj_demo', hours: 24, brand: 'novita' },
        },
      }),
    });
    expect(mcpVitalsRes.status).toBe(200);
    const mcpVitalsJson = (await mcpVitalsRes.json()) as {
      result: {
        structuredContent: {
          vitals: { metrics: Array<{ metric: string; p75: number }> };
          frustrations: { total_rage_clicks: number };
        };
      };
    };
    expect(mcpVitalsJson.result.structuredContent.vitals.metrics.find((m) => m.metric === 'LCP')?.p75).toBe(4200);
    expect(mcpVitalsJson.result.structuredContent.frustrations.total_rage_clicks).toBe(1);

    // 6. Delete release SourceMaps cleanly
    const delSmRes = await app.request('/api/projects/proj_demo/releases/4.0.0/sourcemaps', {
      method: 'DELETE',
    });
    expect(delSmRes.status).toBe(200);
    expect(((await delSmRes.json()) as { deleted_count: number }).deleted_count).toBe(1);
  });

  it('sanitizes external replay stylesheets against project allowed_origins and returns css_diagnostics', async () => {
    const createRes = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Official Website',
        environment: 'prod',
        allowed_origins: ['https://www.novita.ai', '*.novita.ai'],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      project: { id: string; public_api_key: string };
    };

    const t0 = Date.now() - 5_000;
    const replayEvents = [
      {
        type: 4,
        timestamp: t0,
        data: { href: 'https://www.novita.ai/', width: 1440, height: 900 },
      },
      {
        type: 2,
        timestamp: t0 + 10,
        data: {
          node: {
            type: 0,
            id: 1,
            childNodes: [
              {
                type: 2,
                id: 2,
                tagName: 'head',
                attributes: {},
                childNodes: [
                  {
                    type: 2,
                    id: 3,
                    tagName: 'link',
                    attributes: {
                      rel: 'stylesheet',
                      href: '/_next/static/css/site.css',
                      crossorigin: 'anonymous',
                      integrity: 'sha384-fake',
                    },
                  },
                  {
                    type: 2,
                    id: 4,
                    tagName: 'link',
                    attributes: {
                      rel: 'stylesheet',
                      href: 'https://cdn.novita.ai/assets/layout.css',
                    },
                  },
                  {
                    type: 2,
                    id: 5,
                    tagName: 'link',
                    attributes: {
                      rel: 'stylesheet',
                      href: 'https://untrusted-tracker.evil/steal.css',
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    ];

    const uploadRes = await app.request('/v1/r', {
      method: 'POST',
      headers: {
        Origin: 'https://www.novita.ai',
        'Content-Type': 'application/gzip',
        'X-Api-Key': created.project.public_api_key,
        'X-Session-Id': 'sess_css_sanitize_1',
        'X-Tab-Id': 'tab_site',
        'X-Chunk-Index': '0',
        'X-Start-Client-Ts': String(t0),
        'X-End-Client-Ts': String(t0 + 100),
        'X-Has-Full-Snapshot': '1',
        'X-Events-Count': String(replayEvents.length),
      },
      body: gzipSync(strToU8(JSON.stringify(replayEvents))),
    });
    expect(uploadRes.status).toBe(202);

    const streamRes = await app.request(
      `/api/replays/sess_css_sanitize_1/stream?projectId=${created.project.id}`
    );
    expect(streamRes.status).toBe(200);
    const streamJson = (await streamRes.json()) as {
      events: Array<{ type: number; data: { node?: { childNodes: Array<{ childNodes: Array<{ attributes: Record<string, unknown> }> }> } } }>;
      css_diagnostics: {
        allowed_external_stylesheets: number;
        blocked_external_stylesheets: number;
        blocked_origins: string[];
      };
    };

    const headLinks = streamJson.events[1].data.node!.childNodes[0].childNodes;
    expect(headLinks[0].attributes.href).toBe('https://www.novita.ai/_next/static/css/site.css');
    expect(headLinks[0].attributes.crossorigin).toBeUndefined();
    expect(headLinks[0].attributes.integrity).toBeUndefined();
    expect(headLinks[0].attributes.referrerpolicy).toBe('no-referrer');
    expect(headLinks[1].attributes.href).toBe('https://cdn.novita.ai/assets/layout.css');
    expect(headLinks[2].attributes.href).toBeUndefined();
    expect(headLinks[2].attributes['data-pt-blocked-stylesheet']).toBe('untrusted');

    expect(streamJson.css_diagnostics.allowed_external_stylesheets).toBe(2);
    expect(streamJson.css_diagnostics.blocked_external_stylesheets).toBe(1);
    expect(streamJson.css_diagnostics.blocked_origins).toEqual(['https://untrusted-tracker.evil']);
  });

  it('evaluates ANALYTICS_QUERY_TRUNCATED from sliding window in /api/admin/ops/health and auto-resolves when cleared', async () => {
    const truncWindow = storage.metrics.windowedCounter('analytics_truncated', 15 * 60_000, 60_000);
    truncWindow.clear();
    truncWindow.inc('proj_demo', 2);

    const activeRes = await app.request('/api/admin/ops/health');
    expect(activeRes.status).toBe(200);
    const activeJson = (await activeRes.json()) as {
      alerts: Array<{ code: string; project_id?: string; message: string }>;
    };
    const truncAlert = activeJson.alerts.find(
      (a) => a.code === 'ANALYTICS_QUERY_TRUNCATED' && a.project_id === 'proj_demo'
    );
    expect(truncAlert).toBeDefined();
    expect(truncAlert?.message).toContain('近 15 分钟内');

    // Even if lifetime counter stays non-zero, clearing/expiring the sliding window resolves the alert
    storage.metrics
      .counter('prooftrace_analytics_truncated_total', 'Total analytics queries truncated')
      .inc({ project_id: 'proj_demo', operation: 'funnel' }, 1);
    truncWindow.clear();

    const resolvedRes = await app.request('/api/admin/ops/health');
    expect(resolvedRes.status).toBe(200);
    const resolvedJson = (await resolvedRes.json()) as {
      alerts: Array<{ code: string; project_id?: string }>;
    };
    expect(
      resolvedJson.alerts.some(
        (a) => a.code === 'ANALYTICS_QUERY_TRUNCATED' && a.project_id === 'proj_demo'
      )
    ).toBe(false);
  });

  it('serves direct immutable gzip replay chunks and supports maxChunks + settled Cache-Control on /stream', async () => {
    const { gzipSync, gunzipSync } = await import('node:zlib');
    const oldTs = Date.now() - 10 * 60_000;
    const chunk0Key = 'replays/proj_demo/2026-12-22/sess_cdn_chunk/tab_1_0.json.gz';
    const chunk1Key = 'replays/proj_demo/2026-12-22/sess_cdn_chunk/tab_1_1.json.gz';
    const events0 = [{ type: 2, timestamp: oldTs, data: { node: { type: 0, id: 1, childNodes: [] } } }];
    const events1 = [{ type: 3, timestamp: oldTs + 1500, data: { source: 0 } }];

    await storage.blobs.putChunk(chunk0Key, new Uint8Array(gzipSync(Buffer.from(JSON.stringify(events0)))));
    await storage.blobs.putChunk(chunk1Key, new Uint8Array(gzipSync(Buffer.from(JSON.stringify(events1)))));
    await storage.analytics.insertReplayChunkMeta({
      project_id: 'proj_demo',
      session_id: 'sess_cdn_chunk',
      tab_id: 'tab_1',
      chunk_index: 0,
      start_client_ts: oldTs,
      end_client_ts: oldTs + 500,
      has_full_snapshot: true,
      events_count: 1,
      byte_size: 120,
      object_key: chunk0Key,
      created_at: new Date(oldTs).toISOString(),
    });
    await storage.analytics.insertReplayChunkMeta({
      project_id: 'proj_demo',
      session_id: 'sess_cdn_chunk',
      tab_id: 'tab_1',
      chunk_index: 1,
      start_client_ts: oldTs + 1000,
      end_client_ts: oldTs + 1500,
      has_full_snapshot: false,
      events_count: 1,
      byte_size: 100,
      object_key: chunk1Key,
      created_at: new Date(oldTs + 1500).toISOString(),
    });

    const rawChunkRes = await app.request(
      '/api/replays/sess_cdn_chunk/chunks/0?projectId=proj_demo&tabId=tab_1'
    );
    expect(rawChunkRes.status).toBe(200);
    expect(rawChunkRes.headers.get('content-encoding')).toBe('gzip');
    expect(rawChunkRes.headers.get('cache-control')).toContain('immutable');
    const decoded = JSON.parse(gunzipSync(Buffer.from(await rawChunkRes.arrayBuffer())).toString('utf8'));
    expect(decoded).toEqual(events0);

    const streamRes = await app.request(
      '/api/replays/sess_cdn_chunk/stream?projectId=proj_demo&maxChunks=1'
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('cache-control')).toBe('private, max-age=300');
    const streamBody = (await streamRes.json()) as {
      loaded_chunks: number;
      total_chunks: number;
      next_chunk_offset: number;
      truncated: boolean;
      events: unknown[];
    };
    expect(streamBody.total_chunks).toBe(2);
    expect(streamBody.loaded_chunks).toBe(1);
    expect(streamBody.next_chunk_offset).toBe(1);
    expect(streamBody.truncated).toBe(true);
    expect(streamBody.events).toEqual(events0);

    // Streaming append via chunkOffset=1 returns strictly chunk #1 (no keyframe backtrack / overlap!)
    const nextRes = await app.request(
      '/api/replays/sess_cdn_chunk/stream?projectId=proj_demo&chunkOffset=1&maxChunks=1'
    );
    expect(nextRes.status).toBe(200);
    const nextBody = (await nextRes.json()) as {
      loaded_chunks: number;
      total_chunks: number;
      next_chunk_offset: number;
      truncated: boolean;
      events: unknown[];
    };
    expect(nextBody.total_chunks).toBe(2);
    expect(nextBody.loaded_chunks).toBe(1);
    expect(nextBody.next_chunk_offset).toBe(2);
    expect(nextBody.truncated).toBe(false);
    expect(nextBody.events).toEqual(events1);

    // Requesting past the end returns empty events with 200 (never 404 or duplicate tail)
    const eofRes = await app.request(
      '/api/replays/sess_cdn_chunk/stream?projectId=proj_demo&chunkOffset=2'
    );
    expect(eofRes.status).toBe(200);
    const eofBody = (await eofRes.json()) as {
      loaded_chunks: number;
      next_chunk_offset: number;
      truncated: boolean;
      events: unknown[];
    };
    expect(eofBody.loaded_chunks).toBe(0);
    expect(eofBody.next_chunk_offset).toBe(2);
    expect(eofBody.truncated).toBe(false);
    expect(eofBody.events).toEqual([]);
  });
});
