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
    app.route('/', createConsoleApiApp({ storage, enableDemoApi: true }));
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

    // 4. Filter sessions by custom event + errors + replay
    const sessRes = await app.request('/api/sessions?projectId=proj_demo&eventName=select_plan&hasErrors=1&hasReplay=1');
    const sessJson = (await sessRes.json()) as { sessions: Array<{ session_id: string; resolved_actor_id: string; replay_chunk_count: number }> };
    expect(sessJson.sessions.length).toBe(1);
    expect(sessJson.sessions[0].resolved_actor_id).toBe('user_bob_42');
    expect(sessJson.sessions[0].replay_chunk_count).toBe(3);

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
    };
    const zhangsan = usersJson.users.find((u) => u.actor_id === 'ops_zhangsan')!;
    expect(zhangsan.deduped_active_ms).toBe(45_000);
    expect(zhangsan.write_action_count).toBe(1);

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
      has_more: boolean;
      limit: number;
      offset: number;
    };
    expect(filteredSessJson.sessions.length).toBe(1);
    expect(filteredSessJson.sessions[0].session_id).toBe('sess_ops_1');
    expect(filteredSessJson.limit).toBe(1);
    expect(filteredSessJson.offset).toBe(0);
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
});
