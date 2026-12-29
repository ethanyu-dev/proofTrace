import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AlertDispatcher,
  DEFAULT_DEMO_PROJECT_ID,
  DirectAsyncQueueAdapter,
  LocalFsReplayBlobStore,
  MetricsRegistry,
  SqliteUnifiedStore,
  StructuredLogger,
  type StorageRuntime,
} from '@prooftrace/storage';
import { createConsoleApiApp } from '../src/app.js';
import { resolveSecurityAgentConfigFromEnv } from '../src/security-agent.js';
import { resolveOpsAgentConfigFromEnv } from '../src/ops-agent.js';
import {
  encryptFeishuPayloadForTest,
  resolveFeishuBotConfigFromEnv,
} from '../src/feishu-bot.js';
import type { NormalizedEvent } from '@prooftrace/protocol';

function makeTestEvent(overrides: Partial<NormalizedEvent> & { event_id: string }): NormalizedEvent {
  const now = overrides.event_time_ms ?? Date.now();
  const iso = overrides.event_time ?? new Date(now).toISOString();
  return {
    project_id: DEFAULT_DEMO_PROJECT_ID,
    event_time: iso,
    event_time_ms: now,
    client_ts: now,
    ingested_at: iso,
    event_id: overrides.event_id,
    seq_id: 1,
    event_type: '$pageview',
    event_name: '$pageview',
    session_id: 'sess_default',
    tab_id: 'tab_1',
    anonymous_id: 'anon_default',
    user_id: '',
    url: 'https://app.test/',
    url_path: '/',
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
    active_duration_ms: 0,
    max_scroll_pct: 0,
    http_status: 0,
    net_duration_ms: 0,
    trace_id: '',
    error_fingerprint: '',
    error_message: '',
    props_str: {},
    props_num: {},
    ...overrides,
  };
}

describe('Ops Analyst Agent (isolated config), enhanced funnels, MCP tools & Feishu DM Bot', () => {
  let tmpDir: string;
  let store: SqliteUnifiedStore;
  let storage: StorageRuntime;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prooftrace-ops-agent-'));
    store = new SqliteUnifiedStore({
      dbPath: path.join(tmpDir, 'test.sqlite'),
      seedDemoProject: true,
    });
    await store.init();
    const blobs = new LocalFsReplayBlobStore(path.join(tmpDir, 'blobs'));
    await blobs.init();
    const queue = new DirectAsyncQueueAdapter(store, store, false);
    const metrics = new MetricsRegistry();
    const logger = new StructuredLogger({ service: 'test', level: 'error' });
    const alerts = new AlertDispatcher({ logger });
    storage = {
      analytics: store,
      controlPlane: store,
      blobs,
      queue,
      storageDriver: 'sqlite',
      metrics,
      logger,
      alerts,
      checkHealth: async () => ({ status: 'ok', dependencies: {} }),
      close: async () => {
        metrics.close();
        await store.close();
      },
    };
  });

  afterEach(async () => {
    if (storage) await storage.close();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('keeps OPS_AGENT_* and SECURITY_AGENT_* configurations completely isolated (separate endpoints, keys, models, and disable flags)', () => {
    const env = {
      // Security uses Gemini native on custom proxy
      SECURITY_AGENT_PROVIDER: 'gemini',
      SECURITY_AGENT_LLM_BASE_URL: 'https://sec-gemini.internal/v1beta',
      SECURITY_AGENT_LLM_API_KEY: 'sec-key-1',
      SECURITY_AGENT_LLM_MODEL: 'gemini-helium',
      // Ops uses OpenAI-compatible endpoint with completely different model/key
      OPS_AGENT_PROVIDER: 'openai_compatible',
      OPS_AGENT_LLM_BASE_URL: 'https://ops-llm.internal/v1',
      OPS_AGENT_LLM_API_KEY: 'ops-key-2',
      OPS_AGENT_LLM_MODEL: 'gpt-4.1',
      OPS_AGENT_MAX_TOOL_ROUNDS: '7',
    };

    const sec = resolveSecurityAgentConfigFromEnv(env);
    const ops = resolveOpsAgentConfigFromEnv(env);

    expect(sec.provider).toBe('gemini');
    expect(sec.baseUrl).toBe('https://sec-gemini.internal/v1beta');
    expect(sec.apiKey).toBe('sec-key-1');
    expect(sec.model).toBe('gemini-helium');

    expect(ops.provider).toBe('openai_compatible');
    expect(ops.baseUrl).toBe('https://ops-llm.internal/v1');
    expect(ops.apiKey).toBe('ops-key-2');
    expect(ops.model).toBe('gpt-4.1');
    expect(ops.maxToolRounds).toBe(7);

    // Disabling Ops does not disable Security when global GEMINI_API_KEY is present
    const disabledOpsEnv = {
      GEMINI_API_KEY: 'global-gem-key',
      OPS_AGENT_PROVIDER: 'none',
    };
    expect(resolveSecurityAgentConfigFromEnv(disabledOpsEnv).provider).toBe('gemini');
    expect(resolveOpsAgentConfigFromEnv(disabledOpsEnv).provider).toBe('none');

    // Setting SECURITY_AGENT_LLM_* alone does NOT leak into OPS_AGENT
    const secOnlyEnv = {
      SECURITY_AGENT_LLM_BASE_URL: 'https://sec-only.test/v1',
      SECURITY_AGENT_LLM_API_KEY: 'sec-only-key',
      SECURITY_AGENT_LLM_MODEL: 'sec-model',
    };
    expect(resolveSecurityAgentConfigFromEnv(secOnlyEnv).provider).toBe('openai_compatible');
    expect(resolveOpsAgentConfigFromEnv(secOnlyEnv).provider).toBe('none');
  });

  it('supports url_path_prefix, props_str filters, brand scoping in funnel engine & exposes run_funnel / get_funnel_step_sessions / search_sessions via MCP', async () => {
    const now = Date.now();
    await storage.analytics.insertEvents([
      // Actor 1 (novita): /pricing/pro -> $api_action (biz_success=true) -> completes
      makeTestEvent({
        event_time_ms: now - 60_000,
        event_id: 'ev_1',
        seq_id: 1,
        event_type: '$pageview',
        event_name: '$pageview',
        session_id: 'sess_n1',
        anonymous_id: 'anon_n1',
        user_id: 'user_n1',
        url: 'https://app.test/pricing/pro',
        url_path: '/pricing/pro',
        active_duration_ms: 5000,
        max_scroll_pct: 80,
        props_str: { brand: 'novita', runtime_mode: 'standalone' },
      }),
      makeTestEvent({
        event_time_ms: now - 50_000,
        event_id: 'ev_2',
        seq_id: 2,
        event_type: 'custom',
        event_name: '$api_action',
        session_id: 'sess_n1',
        anonymous_id: 'anon_n1',
        user_id: 'user_n1',
        url: 'https://app.test/pricing/pro',
        url_path: '/pricing/pro',
        http_status: 200,
        net_duration_ms: 120,
        props_str: {
          brand: 'novita',
          runtime_mode: 'standalone',
          api_path: '/api/v1/orders/create',
          biz_success: 'true',
        },
      }),
      // Actor 2 (novita): /pricing/team -> $api_action (biz_success=false) -> drops at step 2
      makeTestEvent({
        event_time_ms: now - 40_000,
        event_id: 'ev_3',
        seq_id: 1,
        event_type: '$pageview',
        event_name: '$pageview',
        session_id: 'sess_n2',
        anonymous_id: 'anon_n2',
        user_id: 'user_n2',
        url: 'https://app.test/pricing/team',
        url_path: '/pricing/team',
        active_duration_ms: 4000,
        max_scroll_pct: 50,
        props_str: { brand: 'novita', runtime_mode: 'standalone' },
      }),
      makeTestEvent({
        event_time_ms: now - 30_000,
        event_id: 'ev_4',
        seq_id: 2,
        event_type: 'custom',
        event_name: '$api_action',
        session_id: 'sess_n2',
        anonymous_id: 'anon_n2',
        user_id: 'user_n2',
        url: 'https://app.test/pricing/team',
        url_path: '/pricing/team',
        http_status: 200,
        net_duration_ms: 150,
        props_str: {
          brand: 'novita',
          runtime_mode: 'standalone',
          api_path: '/api/v1/orders/create',
          biz_success: 'false',
        },
      }),
      // Actor 3 (other brand ppio): should be excluded by brand='novita'
      makeTestEvent({
        event_time_ms: now - 20_000,
        event_id: 'ev_5',
        seq_id: 1,
        event_type: '$pageview',
        event_name: '$pageview',
        session_id: 'sess_p1',
        anonymous_id: 'anon_p1',
        user_id: 'user_p1',
        url: 'https://app.test/pricing/pro',
        url_path: '/pricing/pro',
        active_duration_ms: 2000,
        max_scroll_pct: 20,
        props_str: { brand: 'ppio', runtime_mode: 'wujie' },
      }),
    ]);

    const app = createConsoleApiApp({ storage });
    const steps = [
      { label: '定价系列页', event_type: '$pageview', url_path_prefix: '/pricing' },
      {
        label: '下单成功',
        event_type: 'custom',
        event_name: '$api_action',
        prop_filters: [
          { key: 'api_path', op: 'contains', value: 'orders/create' },
          { key: 'biz_success', op: 'eq', value: 'true' },
        ],
      },
    ];

    // MCP run_funnel
    const funnelMcp = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'run_funnel',
          arguments: {
            project_id: DEFAULT_DEMO_PROJECT_ID,
            brand: 'novita',
            hours: 24,
            steps,
          },
        },
      }),
    });
    expect(funnelMcp.status).toBe(200);
    const funnelJson = (await funnelMcp.json()) as {
      result: { structuredContent: { result: { steps: Array<{ actors_reached: number }> } } };
    };
    expect(funnelJson.result.structuredContent.result.steps.map((s) => s.actors_reached)).toEqual([
      2, 1,
    ]);

    // MCP get_funnel_step_sessions (dropped at step 2 -> sess_n2)
    const dropMcp = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'get_funnel_step_sessions',
          arguments: {
            project_id: DEFAULT_DEMO_PROJECT_ID,
            brand: 'novita',
            hours: 24,
            steps,
            step_index: 2,
            outcome: 'dropped',
          },
        },
      }),
    });
    const dropJson = (await dropMcp.json()) as {
      result: { structuredContent: { total_actors: number; sessions: Array<{ session_id: string }> } };
    };
    expect(dropJson.result.structuredContent.total_actors).toBe(1);
    expect(dropJson.result.structuredContent.sessions[0].session_id).toBe('sess_n2');

    // MCP search_sessions
    const searchMcp = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'search_sessions',
          arguments: {
            project_id: DEFAULT_DEMO_PROJECT_ID,
            brand: 'ppio',
            hours: 24,
          },
        },
      }),
    });
    const searchJson = (await searchMcp.json()) as {
      result: { structuredContent: { count: number; sessions: Array<{ session_id: string }> } };
    };
    expect(searchJson.result.structuredContent.count).toBe(1);
    expect(searchJson.result.structuredContent.sessions[0].session_id).toBe('sess_p1');

    // SafeSQL blocks reading newly added control-plane tables
    const sqlRes = await app.request('/api/agent/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project_id: DEFAULT_DEMO_PROJECT_ID,
        sql: 'SELECT * FROM agent_messages',
      }),
    });
    expect(sqlRes.status).toBe(400);
  });

  it('runs Ops Agent multi-round conversation via SSE, captures rich funnel blocks, and persists team-shared saved_analyses', async () => {
    const now = Date.now();
    await storage.analytics.insertEvents([
      makeTestEvent({
        event_time_ms: now - 30_000,
        event_id: 'ev_chat_1',
        session_id: 'sess_c1',
        anonymous_id: 'anon_c1',
        user_id: 'user_c1',
        url: 'https://demo.test/pricing',
        url_path: '/pricing',
        active_duration_ms: 8000,
        max_scroll_pct: 100,
      }),
    ]);

    let callNum = 0;
    const mockOpsFetch = vi.fn(async () => {
      callNum++;
      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'tc_1',
                      type: 'function',
                      function: {
                        name: 'run_funnel',
                        arguments: JSON.stringify({
                          title: '近7天定价页到登录转化',
                          hours: 168,
                          steps: [
                            { label: '访问定价页', event_type: '$pageview', url_path: '/pricing' },
                            { label: '绑定身份', event_type: '$identify' },
                          ],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 300, completion_tokens: 60 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '近 7 天共 1 位用户访问 `/pricing`，暂未完成身份绑定。',
              },
            },
          ],
          usage: { prompt_tokens: 450, completion_tokens: 40 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const app = createConsoleApiApp({
      storage,
      opsAgentConfig: resolveOpsAgentConfigFromEnv({
        OPS_AGENT_PROVIDER: 'openai_compatible',
        OPS_AGENT_LLM_BASE_URL: 'https://ops-mock.test/v1',
        OPS_AGENT_LLM_API_KEY: 'ops-secret',
        OPS_AGENT_LLM_MODEL: 'ops-analyst-1',
      }),
      opsAgentFetchFn: mockOpsFetch,
    });

    // Create thread
    const createRes = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/agent/threads`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
    );
    expect(createRes.status).toBe(201);
    const { thread } = (await createRes.json()) as { thread: { id: string } };

    // Stream message via SSE
    const sseRes = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/agent/threads/${thread.id}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({ content: '帮我分析定价页转化漏斗', stream: true }),
      }
    );
    expect(sseRes.status).toBe(200);
    const sseBody = await sseRes.text();
    expect(sseBody).toContain('event: block');
    expect(sseBody).toContain('"type":"funnel"');
    expect(sseBody).toContain('event: done');

    // Thread persisted with rich block and auto-title
    const detailRes = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/agent/threads/${thread.id}`
    );
    const detail = (await detailRes.json()) as {
      thread: { title: string; message_count: number };
      messages: Array<{ role: string; blocks: Array<{ type: string }> }>;
    };
    expect(detail.thread.title).toContain('帮我分析定价页转化漏斗');
    expect(detail.thread.message_count).toBe(2);
    expect(detail.messages[1].blocks[0].type).toBe('funnel');

    // Save analysis to ControlPlane DB
    const saveRes = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/saved-analyses`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '定价页核心转化',
          kind: 'funnel',
          spec: { days: 7, seconds: '1800', steps: [{ event_type: '$pageview', url_path: '/pricing' }] },
          source_thread_id: thread.id,
          pinned: true,
        }),
      }
    );
    expect(saveRes.status).toBe(201);
    const listSaved = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/saved-analyses?kind=funnel`
    );
    const savedJson = (await listSaved.json()) as { items: Array<{ id: string; pinned: boolean }> };
    expect(savedJson.items).toHaveLength(1);
    expect(savedJson.items[0].pinned).toBe(true);
  });

  it('handles Feishu DM encrypted webhook, signature verification, event dedupe, multi-project picker, RBAC isolation, and card save', async () => {
    // Create a second visible team project AND a third private project owned by someone else
    const projTeam = await storage.controlPlane.createProject({
      id: 'proj_team_ops',
      name: 'CloudPlatform Ops',
      environment: 'prod',
      visibility: 'team',
      owner_user_id: 'usr_owner',
      owner_name: 'Owner',
    });
    const projPrivate = await storage.controlPlane.createProject({
      id: 'proj_secret_priv',
      name: 'Private Secret App',
      environment: 'prod',
      visibility: 'private',
      owner_user_id: 'usr_owner',
      owner_name: 'Owner',
    });

    const encryptKey = 'feishu-test-encrypt-key-2026';
    const verificationToken = 'feishu-verify-token-xyz';
    const tenantKey = 'tenant_corp_1';
    const appId = 'cli_test_app_1';

    const feishuCalls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    let msgCounter = 0;
    const mockFeishuFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const method = (init?.method || 'GET').toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      feishuCalls.push({ method, url: urlStr, body });

      if (urlStr.includes('tenant_access_token')) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't-mock-token', expire: 7200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/contact/v3/users/')) {
        return new Response(
          JSON.stringify({ code: 0, data: { user: { name: '运营小王' } } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (method === 'POST' && urlStr.includes('/im/v1/messages')) {
        msgCounter++;
        return new Response(
          JSON.stringify({ code: 0, data: { message_id: `om_card_${msgCounter}` } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (method === 'PATCH' && urlStr.includes('/im/v1/messages/')) {
        return new Response(JSON.stringify({ code: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as unknown as typeof fetch;

    const mockOpsFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '已分析 **CloudPlatform Ops**：近 7 天运行正常，暂无严重流失故障。',
              },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 35 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    const app = createConsoleApiApp({
      storage,
      auth: {
        feishuSso: {
          appId,
          appSecret: 'sec_app_secret',
          tenantKey,
          adminOpenIds: [],
        },
        publicUrl: 'https://prooftrace.corp.test',
      },
      opsAgentConfig: resolveOpsAgentConfigFromEnv({
        OPS_AGENT_PROVIDER: 'openai_compatible',
        OPS_AGENT_LLM_BASE_URL: 'https://ops-mock.test/v1',
        OPS_AGENT_LLM_API_KEY: 'ops-secret',
        OPS_AGENT_LLM_MODEL: 'ops-dm-model',
      }),
      opsAgentFetchFn: mockOpsFetch,
      feishuBotConfig: resolveFeishuBotConfigFromEnv({
        PROOFTRACE_FEISHU_APP_ID: appId,
        PROOFTRACE_FEISHU_APP_SECRET: 'sec_app_secret',
        PROOFTRACE_FEISHU_TENANT_KEY: tenantKey,
        PROOFTRACE_FEISHU_ENCRYPT_KEY: encryptKey,
        PROOFTRACE_FEISHU_VERIFICATION_TOKEN: verificationToken,
        PROOFTRACE_PUBLIC_URL: 'https://prooftrace.corp.test',
      }),
      feishuBotFetchFn: mockFeishuFetch,
    });

    const signEncrypted = (obj: Record<string, unknown>) => {
      const rawBody = JSON.stringify({
        encrypt: encryptFeishuPayloadForTest(encryptKey, JSON.stringify(obj)),
      });
      const timestamp = '1735380000';
      const nonce = 'nonce_abc';
      const signature = crypto
        .createHash('sha256')
        .update(timestamp + nonce + encryptKey + rawBody, 'utf8')
        .digest('hex');
      return { rawBody, timestamp, nonce, signature };
    };

    // 1. URL verification challenge (encrypted + signed)
    const chal = signEncrypted({
      type: 'url_verification',
      challenge: 'chal_9988',
      token: verificationToken,
    });
    const chalRes = await app.request('/api/integrations/feishu/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': chal.timestamp,
        'X-Lark-Request-Nonce': chal.nonce,
        'X-Lark-Signature': chal.signature,
      },
      body: chal.rawBody,
    });
    expect(chalRes.status).toBe(200);
    expect(await chalRes.json()).toEqual({ challenge: 'chal_9988' });

    // 2. Reject bad signature
    const badSigRes = await app.request('/api/integrations/feishu/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': chal.timestamp,
        'X-Lark-Request-Nonce': chal.nonce,
        'X-Lark-Signature': 'deadbeef',
      },
      body: chal.rawBody,
    });
    expect(badSigRes.status).toBe(401);

    // 3. Reject cross-tenant event
    const foreignTenant = signEncrypted({
      schema: '2.0',
      header: {
        event_id: 'ev_foreign_1',
        event_type: 'im.message.receive_v1',
        token: verificationToken,
        tenant_key: 'evil_other_tenant',
      },
      event: {},
    });
    const foreignRes = await app.request('/api/integrations/feishu/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': foreignTenant.timestamp,
        'X-Lark-Request-Nonce': foreignTenant.nonce,
        'X-Lark-Signature': foreignTenant.signature,
      },
      body: foreignTenant.rawBody,
    });
    expect(foreignRes.status).toBe(403);

    // 4. First DM from unregistered enterprise colleague -> auto-provisioned with least-privilege
    // default role ('viewer'), sees zero projects until explicitly added to project_members!
    const firstDmEvent = signEncrypted({
      schema: '2.0',
      header: {
        event_id: 'ev_dm_000',
        event_type: 'im.message.receive_v1',
        token: verificationToken,
        tenant_key: tenantKey,
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: 'ou_xiaowang' },
        },
        message: {
          chat_id: 'oc_p2p_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '帮我看看近7天整体流量和转化情况' }),
        },
      },
    });
    const firstDmRes = await app.request('/api/integrations/feishu/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': firstDmEvent.timestamp,
        'X-Lark-Request-Nonce': firstDmEvent.nonce,
        'X-Lark-Signature': firstDmEvent.signature,
      },
      body: firstDmEvent.rawBody,
    });
    expect(firstDmRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));
    const provisioned = await storage.controlPlane.getUserByProviderSubject(
      `feishu:${appId}`,
      'ou_xiaowang',
      tenantKey
    );
    expect(provisioned?.role).toBe('viewer');
    const noAccessCard = feishuCalls.find(
      (c) => c.method === 'POST' && c.url.includes('/im/v1/messages')
    );
    expect(String(noAccessCard?.body?.content ?? '')).toContain('暂无可访问项目');

    // Grant viewer membership on Demo + CloudPlatform Ops (NOT Private Secret App)
    await storage.controlPlane.upsertProjectMember({
      project_id: DEFAULT_DEMO_PROJECT_ID,
      user_id: provisioned!.id,
      role: 'viewer',
      added_by: 'usr_owner',
    });
    await storage.controlPlane.upsertProjectMember({
      project_id: projTeam.id,
      user_id: provisioned!.id,
      role: 'viewer',
      added_by: 'usr_owner',
    });
    feishuCalls.length = 0;

    // Next DM sees 2 authorized projects (Demo + CloudPlatform Ops), NOT Private Secret App -> sends project picker card!
    const dmEvent = signEncrypted({
      schema: '2.0',
      header: {
        event_id: 'ev_dm_001',
        event_type: 'im.message.receive_v1',
        token: verificationToken,
        tenant_key: tenantKey,
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: 'ou_xiaowang' },
        },
        message: {
          chat_id: 'oc_p2p_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '帮我看看近7天整体流量和转化情况' }),
        },
      },
    });

    const dmRes = await app.request('/api/integrations/feishu/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': dmEvent.timestamp,
        'X-Lark-Request-Nonce': dmEvent.nonce,
        'X-Lark-Signature': dmEvent.signature,
      },
      body: dmEvent.rawBody,
    });
    expect(dmRes.status).toBe(200);

    // Duplicate event_id must be ignored idempotently
    const dupRes = await app.request('/api/integrations/feishu/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': dmEvent.timestamp,
        'X-Lark-Request-Nonce': dmEvent.nonce,
        'X-Lark-Signature': dmEvent.signature,
      },
      body: dmEvent.rawBody,
    });
    expect(await dupRes.json()).toEqual({ ok: true, duplicate: true });

    // Wait briefly for async DM handler to send project picker card
    await new Promise((r) => setTimeout(r, 80));
    const pickerCall = feishuCalls.find(
      (c) => c.method === 'POST' && c.url.includes('/im/v1/messages')
    );
    expect(pickerCall).toBeDefined();
    const pickerContent = String(pickerCall!.body?.content ?? '');
    expect(pickerContent).toContain('CloudPlatform Ops');
    expect(pickerContent).not.toContain('Private Secret App'); // RBAC enforced!

    // 5. Attempting to select forbidden private project via card callback is denied
    const forbidCard = signEncrypted({
      schema: '2.0',
      header: { token: verificationToken, tenant_key: tenantKey },
      event: {
        operator: { open_id: 'ou_xiaowang' },
        context: { open_chat_id: 'oc_p2p_1' },
        action: { value: { action: 'select_project', project_id: projPrivate.id } },
      },
    });
    const forbidCardRes = await app.request('/api/integrations/feishu/card', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': forbidCard.timestamp,
        'X-Lark-Request-Nonce': forbidCard.nonce,
        'X-Lark-Signature': forbidCard.signature,
      },
      body: forbidCard.rawBody,
    });
    expect((await forbidCardRes.json()) as { toast: { type: string } }).toMatchObject({
      toast: { type: 'error' },
    });

    // 6. Selecting allowed team project resumes pending_question -> sends placeholder card -> patches final result card with Web deep link!
    const pickOkCard = signEncrypted({
      schema: '2.0',
      header: { token: verificationToken, tenant_key: tenantKey },
      event: {
        operator: { open_id: 'ou_xiaowang' },
        context: { open_chat_id: 'oc_p2p_1' },
        action: { value: { action: 'select_project', project_id: projTeam.id } },
      },
    });
    const pickOkRes = await app.request('/api/integrations/feishu/card', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': pickOkCard.timestamp,
        'X-Lark-Request-Nonce': pickOkCard.nonce,
        'X-Lark-Signature': pickOkCard.signature,
      },
      body: pickOkCard.rawBody,
    });
    expect(pickOkRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 120));
    const patchCall = feishuCalls.find(
      (c) => c.method === 'PATCH' && c.url.includes('/im/v1/messages/')
    );
    expect(patchCall).toBeDefined();
    const patchedCard = String(patchCall!.body?.content ?? '');
    expect(patchedCard).toContain('CloudPlatform Ops');
    expect(patchedCard).toContain('https://prooftrace.corp.test/projects/proj_team_ops/agent?thread=');

    // And the Feishu DM conversation is synced in agent_threads with source='feishu_dm'
    const threads = await storage.controlPlane.listAgentThreads(projTeam.id, {
      source: 'feishu_dm',
    });
    expect(threads).toHaveLength(1);
    expect(threads[0].message_count).toBe(2);
  });

  it('rejects plaintext/unsigned Feishu webhooks when only encryptKey is set, rejects missing tenant_key, and blocks cross-user save_analysis IDOR while honoring block_index', async () => {
    const projTeam = await storage.controlPlane.createProject({
      id: 'proj_sec_check',
      name: 'Sec Check Ops',
      environment: 'prod',
      visibility: 'team',
      owner_user_id: 'usr_owner',
      owner_name: 'Owner',
    });

    const encryptKey = 'only-encrypt-key-secret';
    const tenantKey = 'tenant_strict_1';
    const appId = 'cli_strict_1';

    const mockFeishuFetch = vi.fn(async (url: string | URL | Request) => {
      const urlStr = String(url);
      if (urlStr.includes('tenant_access_token')) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't-strict', expire: 7200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/contact/v3/users/')) {
        return new Response(
          JSON.stringify({ code: 0, data: { user: { name: 'Colleague' } } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as unknown as typeof fetch;

    // Configure ONLY encryptKey (no verificationToken)
    const app = createConsoleApiApp({
      storage,
      auth: {
        feishuSso: { appId, appSecret: 'sec_secret', tenantKey, adminOpenIds: [] },
      },
      feishuBotConfig: resolveFeishuBotConfigFromEnv({
        PROOFTRACE_FEISHU_APP_ID: appId,
        PROOFTRACE_FEISHU_APP_SECRET: 'sec_secret',
        PROOFTRACE_FEISHU_TENANT_KEY: tenantKey,
        PROOFTRACE_FEISHU_ENCRYPT_KEY: encryptKey,
      }),
      feishuBotFetchFn: mockFeishuFetch,
    });

    const signEncrypted = (obj: Record<string, unknown>) => {
      const rawBody = JSON.stringify({
        encrypt: encryptFeishuPayloadForTest(encryptKey, JSON.stringify(obj)),
      });
      const timestamp = '1735380001';
      const nonce = 'nonce_strict';
      const signature = crypto
        .createHash('sha256')
        .update(timestamp + nonce + encryptKey + rawBody, 'utf8')
        .digest('hex');
      return { rawBody, timestamp, nonce, signature };
    };

    // 1. Plaintext JSON without X-Lark-Signature MUST be rejected (401)
    const plaintextBypass = await app.request('/api/integrations/feishu/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schema: '2.0',
        header: { event_id: 'ev_spoof', event_type: 'im.message.receive_v1', tenant_key: tenantKey },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_spoof' } },
          message: { chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: '{"text":"hi"}' },
        },
      }),
    });
    expect(plaintextBypass.status).toBe(401);

    // 2. Encrypted event missing X-Lark-Signature (when verificationToken is absent) MUST be rejected (401)
    const encryptedNoSig = JSON.stringify({
      encrypt: encryptFeishuPayloadForTest(
        encryptKey,
        JSON.stringify({
          schema: '2.0',
          header: { event_id: 'ev_nosig', event_type: 'im.message.receive_v1', tenant_key: tenantKey },
          event: {},
        })
      ),
    });
    const noSigRes = await app.request('/api/integrations/feishu/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: encryptedNoSig,
    });
    expect(noSigRes.status).toBe(401);

    // 3. Signed encrypted event missing header.tenant_key MUST be rejected (403)
    const missingTenant = signEncrypted({
      schema: '2.0',
      header: { event_id: 'ev_no_tenant', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_x' } },
        message: { chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: '{"text":"hi"}' },
      },
    });
    const missingTenantRes = await app.request('/api/integrations/feishu/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': missingTenant.timestamp,
        'X-Lark-Request-Nonce': missingTenant.nonce,
        'X-Lark-Signature': missingTenant.signature,
      },
      body: missingTenant.rawBody,
    });
    expect(missingTenantRes.status).toBe(403);

    // 4. Provision User A & User B as viewer members of the same project; create User A's private DM thread with 2 savable blocks
    const userA = await storage.controlPlane.upsertUser({
      provider: `feishu:${appId}`,
      subject: 'ou_alice',
      tenant_key: tenantKey,
      name: 'Alice',
      initial_role: 'viewer',
    });
    const userB = await storage.controlPlane.upsertUser({
      provider: `feishu:${appId}`,
      subject: 'ou_bob',
      tenant_key: tenantKey,
      name: 'Bob',
      initial_role: 'viewer',
    });
    await storage.controlPlane.upsertProjectMember({
      project_id: projTeam.id,
      user_id: userA.id,
      role: 'viewer',
      added_by: 'usr_owner',
    });
    await storage.controlPlane.upsertProjectMember({
      project_id: projTeam.id,
      user_id: userB.id,
      role: 'viewer',
      added_by: 'usr_owner',
    });
    const threadA = await storage.controlPlane.createAgentThread({
      project_id: projTeam.id,
      user_id: userA.id,
      user_name: userA.name,
      source: 'feishu_dm',
      feishu_chat_id: 'oc_alice',
      title: 'Alice Private Analysis',
    });
    const msgA = await storage.controlPlane.appendAgentMessage({
      thread_id: threadA.id,
      project_id: projTeam.id,
      role: 'assistant',
      content: '对比分析完成',
      blocks: [
        {
          type: 'module_usage',
          title: 'Novita 定价模块耗时',
          request: {
            group_by: 'module_key',
            hours: 72,
            brand: 'novita',
            runtime_mode: 'wujie',
            module_group: 'pricing',
          },
          report: {
            project_id: projTeam.id,
            from_ts_ms: 0,
            to_ts_ms: 1,
            group_by: 'module_key',
            rows: [],
          },
        },
        {
          type: 'cohort',
          title: '发布前后时间窗对比',
          request: {
            dimension: 'time_window',
            hours: 336,
            module_group: 'checkout',
            left: { label: '发布前', from_ts_ms: 1_700_000_000_000, to_ts_ms: 1_700_600_000_000 },
            right: { label: '发布后', from_ts_ms: 1_700_600_000_000, to_ts_ms: 1_701_200_000_000 },
          },
          result: {
            project_id: projTeam.id,
            dimension: 'time_window',
            left: {
              label: '发布前',
              unique_actors: 10,
              session_count: 15,
              total_deduped_active_ms: 1000,
              avg_active_ms_per_actor: 100,
              write_action_count: 5,
              write_error_rate_pct: 2,
              avg_first_write_ms: 400,
              ai_tool_call_count: 0,
              js_error_count: 0,
              api_error_count: 0,
            },
            right: {
              label: '发布后',
              unique_actors: 12,
              session_count: 18,
              total_deduped_active_ms: 1200,
              avg_active_ms_per_actor: 100,
              write_action_count: 6,
              write_error_rate_pct: 1,
              avg_first_write_ms: 350,
              ai_tool_call_count: 0,
              js_error_count: 0,
              api_error_count: 0,
            },
            deltas: {
              avg_active_ms_per_actor_pct: 0,
              write_error_rate_pp: -1,
              avg_first_write_ms_pct: -12.5,
            },
          },
        },
      ],
    });

    // User B (another member in same team project) tries to save from Alice's thread -> DENIED
    const bobIdorCard = signEncrypted({
      schema: '2.0',
      header: { tenant_key: tenantKey },
      event: {
        operator: { open_id: 'ou_bob' },
        context: { open_chat_id: 'oc_bob' },
        action: {
          value: {
            action: 'save_analysis',
            project_id: projTeam.id,
            thread_id: threadA.id,
            message_id: msgA.id,
            block_index: 1,
          },
        },
      },
    });
    const bobIdorRes = await app.request('/api/integrations/feishu/card', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': bobIdorCard.timestamp,
        'X-Lark-Request-Nonce': bobIdorCard.nonce,
        'X-Lark-Signature': bobIdorCard.signature,
      },
      body: bobIdorCard.rawBody,
    });
    expect(await bobIdorRes.json()).toMatchObject({ toast: { type: 'error' } });
    expect(await storage.controlPlane.listSavedAnalyses(projTeam.id)).toHaveLength(0);

    // Alice saves block_index: 1 (cohort) -> honors block_index and preserves exact time_window request!
    const aliceSaveCohort = signEncrypted({
      schema: '2.0',
      header: { tenant_key: tenantKey },
      event: {
        operator: { open_id: 'ou_alice' },
        context: { open_chat_id: 'oc_alice' },
        action: {
          value: {
            action: 'save_analysis',
            project_id: projTeam.id,
            thread_id: threadA.id,
            message_id: msgA.id,
            block_index: 1,
          },
        },
      },
    });
    const aliceSaveRes = await app.request('/api/integrations/feishu/card', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': aliceSaveCohort.timestamp,
        'X-Lark-Request-Nonce': aliceSaveCohort.nonce,
        'X-Lark-Signature': aliceSaveCohort.signature,
      },
      body: aliceSaveCohort.rawBody,
    });
    expect(await aliceSaveRes.json()).toMatchObject({ toast: { type: 'success' } });
    const saved = await storage.controlPlane.listSavedAnalyses(projTeam.id);
    expect(saved).toHaveLength(1);
    expect(saved[0].kind).toBe('cohort');
    expect(saved[0].spec).toMatchObject({
      dimension: 'time_window',
      hours: 336,
      module_group: 'checkout',
      left: { label: '发布前', from_ts_ms: 1_700_000_000_000, to_ts_ms: 1_700_600_000_000 },
      right: { label: '发布后', from_ts_ms: 1_700_600_000_000, to_ts_ms: 1_701_200_000_000 },
    });
  });

  it('preserves insertion order for same-ms messages and leaves no dangling user turn when LLM fails', async () => {
    // 1. Same-millisecond message ordering (even if assistant ID sorts alphabetically before user ID)
    const thr = await storage.controlPlane.createAgentThread({
      project_id: DEFAULT_DEMO_PROJECT_ID,
      user_id: 'local',
      user_name: 'Local',
      title: 'Order Test',
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    try {
      await storage.controlPlane.appendAgentMessage({
        id: 'msg_zzzz_user',
        thread_id: thr.id,
        project_id: DEFAULT_DEMO_PROJECT_ID,
        role: 'user',
        content: 'first question',
      });
      await storage.controlPlane.appendAgentMessage({
        id: 'msg_0000_assistant',
        thread_id: thr.id,
        project_id: DEFAULT_DEMO_PROJECT_ID,
        role: 'assistant',
        content: 'first answer',
      });
    } finally {
      vi.useRealTimers();
    }
    const ordered = await storage.controlPlane.listAgentMessages(thr.id, 10);
    expect(ordered.map((m) => m.role)).toEqual(['user', 'assistant']);

    // 2. Failed LLM turn leaves DB clean; retry succeeds cleanly with preserved tool filters
    let attempt = 0;
    const flakyFetch = vi.fn(async () => {
      attempt++;
      if (attempt === 1) {
        return new Response('upstream 503', { status: 503 });
      }
      if (attempt === 2) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'tc_mod',
                      type: 'function',
                      function: {
                        name: 'get_module_usage_breakdown',
                        arguments: JSON.stringify({
                          hours: 48,
                          brand: 'novita',
                          module_group: 'pricing',
                          group_by: 'module_key',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '已完成 Novita 定价模块 48h 耗时分析。',
              },
            },
          ],
          usage: { prompt_tokens: 150, completion_tokens: 20 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const app = createConsoleApiApp({
      storage,
      opsAgentConfig: resolveOpsAgentConfigFromEnv({
        OPS_AGENT_PROVIDER: 'openai_compatible',
        OPS_AGENT_LLM_BASE_URL: 'https://flaky-ops.test/v1',
        OPS_AGENT_LLM_API_KEY: 'ops-secret',
        OPS_AGENT_LLM_MODEL: 'ops-flaky-1',
      }),
      opsAgentFetchFn: flakyFetch,
    });

    const createRes = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/agent/threads`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
    );
    const { thread } = (await createRes.json()) as { thread: { id: string } };

    // First attempt fails -> HTTP 502 and 0 messages persisted
    const failRes = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/agent/threads/${thread.id}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '分析 Novita 定价模块耗时', stream: false }),
      }
    );
    expect(failRes.status).toBe(502);
    expect(await storage.controlPlane.listAgentMessages(thread.id)).toHaveLength(0);

    // Retry succeeds -> exactly [user, assistant] with full module_usage request filters captured
    const okRes = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/agent/threads/${thread.id}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '分析 Novita 定价模块耗时', stream: false }),
      }
    );
    expect(okRes.status).toBe(200);
    const msgs = await storage.controlPlane.listAgentMessages(thread.id);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs[1].blocks[0]).toMatchObject({
      type: 'module_usage',
      request: {
        hours: 48,
        brand: 'novita',
        module_group: 'pricing',
        group_by: 'module_key',
      },
    });
    expect(msgs[1].tool_trace[0].result_summary).toContain('统计');
  });

  it('supports PATCH thread renaming, pairs overflow tool calls to prevent LLM 400, and respects AbortSignal', async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    let callNum = 0;
    const overflowFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      callNum++;
      const parsed = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      sentPayloads.push(parsed);

      if (callNum === 1) {
        // Return 5 tool calls when maxToolsPerRound is 4
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [1, 2, 3, 4, 5].map((n) => ({
                    id: `tc_ov_${n}`,
                    type: 'function',
                    function: {
                      name: 'get_overview_metrics',
                      arguments: JSON.stringify({ hours: 24 * n }),
                    },
                  })),
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '已汇总前 4 轮工具结果。',
              },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 30 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const app = createConsoleApiApp({
      storage,
      opsAgentConfig: resolveOpsAgentConfigFromEnv({
        OPS_AGENT_PROVIDER: 'openai_compatible',
        OPS_AGENT_LLM_BASE_URL: 'https://overflow-ops.test/v1',
        OPS_AGENT_LLM_API_KEY: 'ops-secret',
        OPS_AGENT_LLM_MODEL: 'ops-ov-1',
      }),
      opsAgentFetchFn: overflowFetch,
    });

    const createRes = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/agent/threads`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
    );
    const { thread } = (await createRes.json()) as { thread: { id: string } };

    // Rename thread via PATCH
    const renameRes = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/agent/threads/${thread.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '周报转化复盘' }),
      }
    );
    expect(renameRes.status).toBe(200);
    const renamedJson = (await renameRes.json()) as { thread: { title: string } };
    expect(renamedJson.thread.title).toBe('周报转化复盘');

    // Empty title rejected
    const badRenameRes = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/agent/threads/${thread.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '   ' }),
      }
    );
    expect(badRenameRes.status).toBe(400);

    // Overflow tool calls: all 5 tool_call_ids receive paired role=tool responses on round 2
    const chatRes = await app.request(
      `/api/projects/${DEFAULT_DEMO_PROJECT_ID}/agent/threads/${thread.id}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '对比多时间窗口指标', stream: false }),
      }
    );
    expect(chatRes.status).toBe(200);
    const round2Messages = (sentPayloads[1]?.messages ?? []) as Array<{
      role: string;
      tool_call_id?: string;
      content?: string;
    }>;
    const toolResponses = round2Messages.filter((m) => m.role === 'tool');
    expect(toolResponses.map((m) => m.tool_call_id)).toEqual([
      'tc_ov_1',
      'tc_ov_2',
      'tc_ov_3',
      'tc_ov_4',
      'tc_ov_5',
    ]);
    expect(toolResponses[4].content).toContain('Per-round tool budget');

    // Semantic summary stored on tool_trace instead of raw "xxx chars"
    const chatJson = (await chatRes.json()) as {
      assistant_message: { tool_trace: Array<{ result_summary: string }> };
    };
    expect(chatJson.assistant_message.tool_trace).toHaveLength(4);
    expect(chatJson.assistant_message.tool_trace[0].result_summary).toContain('独立用户');
  });
});
