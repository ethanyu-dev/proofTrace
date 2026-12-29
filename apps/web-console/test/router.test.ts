// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectConfig, TimelineEvent } from '@prooftrace/protocol';
import { App } from '../src/App';
import { consoleApi } from '../src/api';
import {
  buildAdminAuditPath,
  buildLegacyRedirectPath,
  buildLoginPath,
  buildProjectAgentPath,
  buildProjectAnalyticsPath,
  buildProjectFunnelPath,
  buildProjectJourneyPath,
  buildProjectOverviewPath,
  buildProjectSessionDetailPath,
  buildProjectSessionsPath,
  buildProjectSettingsPath,
  buildProjectStabilityApiPath,
  buildProjectStabilityIssueDetailPath,
  buildProjectStabilityIssuesPath,
  buildProjectStabilityVitalsPath,
  buildSwitchProjectPath,
  extractWorkspaceInviteTokenFromPath,
  getPageTitleForPathname,
  parseConsolePathname,
  resolveBehaviorModeFromPathname,
  resolveProjectIdFromPathname,
  resolveTabFromPathname,
  sanitizeLoginNext,
  STABILITY_ROUTE_TABS,
} from '../src/routes';

vi.mock('../src/ReplayViewer', () => ({ ReplayViewer: () => null }));

async function flushLazy(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await vi.dynamicImportSettled();
      await Promise.resolve();
    });
  }
}

const PROJECTS: ProjectConfig[] = [
  {
    id: 'proj_a',
    name: 'Alpha',
    environment: 'prod',
    visibility: 'team',
    public_api_key: 'pk_live_alpha_1234567890',
    owner_user_id: 'owner',
    owner_name: 'Owner',
    allowed_origins: ['*'],
    created_at: '2026-01-01T00:00:00.000Z',
    replay_mode: 'on_error',
    replay_sample_rate: 0,
    rate_limit_qps: 50,
    retention_days: 90,
  },
  {
    id: 'proj_b',
    name: 'Beta',
    environment: 'test',
    visibility: 'private',
    public_api_key: 'pk_test_beta_1234567890',
    owner_user_id: 'owner',
    owner_name: 'Owner',
    allowed_origins: ['https://beta.example.com'],
    created_at: '2026-01-01T00:00:00.000Z',
    replay_mode: 'always',
    replay_sample_rate: 1,
    rate_limit_qps: 50,
    retention_days: 30,
  },
];

describe('console route helpers', () => {
  it('parses workspace and project-scoped pathnames, behavior modes, and page titles', () => {
    expect(parseConsolePathname('/')).toEqual({
      scope: 'workspace',
      projectId: null,
      tab: 'projects',
      behaviorMode: null,
      stabilityMode: null,
      issueFingerprint: null,
      sessionId: null,
    });
    expect(parseConsolePathname('/projects')).toMatchObject({ scope: 'workspace', tab: 'projects' });
    expect(parseConsolePathname('/members')).toMatchObject({ scope: 'workspace', tab: 'members' });
    expect(parseConsolePathname('/tokens')).toMatchObject({ scope: 'workspace', tab: 'tokens' });
    expect(parseConsolePathname('/audit')).toMatchObject({ scope: 'workspace', tab: 'audit' });
    expect(parseConsolePathname('/guide')).toMatchObject({ scope: 'workspace', tab: 'guide' });
    expect(getPageTitleForPathname('/members')).toBe('成员管理 · ProofTrace');
    expect(getPageTitleForPathname('/audit')).toBe('审计中心 · ProofTrace');
    expect(buildAdminAuditPath({ projectId: 'proj_a', tab: 'control_plane' })).toBe(
      '/audit?project=proj_a&tab=control_plane'
    );
    expect(extractWorkspaceInviteTokenFromPath('/?ws_invite=winv_abc')).toBe('winv_abc');

    expect(resolveProjectIdFromPathname('/projects/proj_a/overview')).toBe('proj_a');
    expect(resolveTabFromPathname('/projects/proj_a/overview')).toBe('overview');
    expect(resolveTabFromPathname('/projects/proj_a/analytics')).toBe('analytics');
    expect(resolveTabFromPathname('/projects/proj_a/stability/issues')).toBe('stability');
    expect(resolveTabFromPathname('/projects/proj_a/stability/issues/err_deadbeef')).toBe('stability');
    expect(resolveTabFromPathname('/projects/proj_a/stability/api')).toBe('stability');
    expect(parseConsolePathname('/projects/proj_a/stability/issues/err_deadbeef')).toEqual({
      scope: 'project',
      projectId: 'proj_a',
      tab: 'stability',
      behaviorMode: null,
      stabilityMode: 'issues',
      issueFingerprint: 'err_deadbeef',
      sessionId: null,
    });
    expect(parseConsolePathname('/projects/proj_a/stability/api')).toEqual({
      scope: 'project',
      projectId: 'proj_a',
      tab: 'stability',
      behaviorMode: null,
      stabilityMode: 'api',
      issueFingerprint: null,
      sessionId: null,
    });
    expect(resolveTabFromPathname('/projects/proj_a/sessions')).toBe('sessions');
    expect(resolveTabFromPathname('/projects/proj_a/sessions/sess_123')).toBe('sessions');
    expect(resolveTabFromPathname('/projects/proj_a/behavior/funnel')).toBe('behavior');
    expect(resolveTabFromPathname('/projects/proj_a/behavior/journey')).toBe('behavior');
    expect(resolveTabFromPathname('/projects/proj_a/agent')).toBe('agent');
    expect(resolveTabFromPathname('/projects/proj_a/settings')).toBe('settings');

    expect(resolveBehaviorModeFromPathname('/projects/proj_a/behavior')).toBe('funnel');
    expect(resolveBehaviorModeFromPathname('/projects/proj_a/behavior/funnel')).toBe('funnel');
    expect(resolveBehaviorModeFromPathname('/projects/proj_a/behavior/journey')).toBe('user');
    expect(resolveBehaviorModeFromPathname('/projects/proj_a/overview')).toBeNull();

    expect(parseConsolePathname('/login')).toEqual({
      scope: 'auth',
      projectId: null,
      tab: 'login',
      behaviorMode: null,
      stabilityMode: null,
      issueFingerprint: null,
      sessionId: null,
    });
    expect(getPageTitleForPathname('/login')).toBe('登录 · ProofTrace');
    expect(buildLoginPath()).toBe('/login');
    expect(buildLoginPath({ next: '/' })).toBe('/login');
    expect(buildLoginPath({ next: '/projects' })).toBe('/login');
    expect(buildLoginPath({ next: '/projects/proj_a/sessions/sess_42?event=ev_9' })).toBe(
      '/login?next=%2Fprojects%2Fproj_a%2Fsessions%2Fsess_42%3Fevent%3Dev_9'
    );
    expect(buildLoginPath({ next: '/?invite=inv_1' })).toBe('/login?next=%2F%3Finvite%3Dinv_1');
    expect(sanitizeLoginNext('//evil.com')).toBeNull();
    expect(sanitizeLoginNext('/login?next=/projects')).toBeNull();

    expect(getPageTitleForPathname('/projects')).toBe('项目工作台 · ProofTrace');
    expect(getPageTitleForPathname('/tokens')).toBe('个人 MCP 令牌 · ProofTrace');
    expect(getPageTitleForPathname('/guide')).toBe('接入说明 · ProofTrace');
    expect(getPageTitleForPathname('/projects/proj_a/sessions/sess_123', 'Alpha')).toBe(
      '会话回放详情 · Alpha · ProofTrace'
    );
    expect(getPageTitleForPathname('/projects/proj_b/behavior/journey', 'Beta')).toBe(
      '用户旅程 · Beta · ProofTrace'
    );
    expect(getPageTitleForPathname('/projects/proj_a/settings', 'Alpha')).toBe(
      '项目设置 · Alpha · ProofTrace'
    );
    expect(getPageTitleForPathname('/projects/proj_a/stability/issues', 'Alpha')).toBe(
      '错误追踪 · Alpha · ProofTrace'
    );
    expect(getPageTitleForPathname('/projects/proj_a/stability/issues/err_1', 'Alpha')).toBe(
      '错误详情 · Alpha · ProofTrace'
    );
    expect(getPageTitleForPathname('/projects/proj_a/stability/api', 'Alpha')).toBe(
      'API 健康 · Alpha · ProofTrace'
    );
    expect(getPageTitleForPathname('/projects/proj_a/stability', 'Alpha')).toBe(
      '性能与体验 · Alpha · ProofTrace'
    );
    expect(getPageTitleForPathname('/projects/proj_a/stability/vitals', 'Alpha')).toBe(
      '性能与体验 · Alpha · ProofTrace'
    );
    expect(parseConsolePathname('/projects/proj_a/stability')).toEqual({
      scope: 'project',
      projectId: 'proj_a',
      tab: 'stability',
      behaviorMode: null,
      stabilityMode: 'vitals',
      issueFingerprint: null,
      sessionId: null,
    });
    expect(parseConsolePathname('/projects/proj_a/stability/vitals')).toEqual({
      scope: 'project',
      projectId: 'proj_a',
      tab: 'stability',
      behaviorMode: null,
      stabilityMode: 'vitals',
      issueFingerprint: null,
      sessionId: null,
    });
    expect(STABILITY_ROUTE_TABS.map((t) => ({ mode: t.mode, label: t.label }))).toEqual([
      { mode: 'vitals', label: '性能与体验' },
      { mode: 'issues', label: '错误追踪' },
      { mode: 'api', label: 'API 健康' },
    ]);
  });

  it('builds distinct project-scoped URLs and preserves module context on project switch', () => {
    expect(buildProjectOverviewPath('proj_a')).not.toBe(buildProjectOverviewPath('proj_b'));
    expect(buildProjectAnalyticsPath('proj_a')).toBe('/projects/proj_a/analytics');
    expect(buildProjectStabilityIssuesPath('proj_a')).toBe('/projects/proj_a/stability/issues');
    expect(buildProjectStabilityIssueDetailPath('proj_a', 'err_1')).toBe(
      '/projects/proj_a/stability/issues/err_1'
    );
    expect(buildProjectStabilityApiPath('proj_a', { method: 'post', route: '/api/v1/orders/:id' })).toBe(
      '/projects/proj_a/stability/api?method=POST&route=%2Fapi%2Fv1%2Forders%2F%3Aid'
    );
    expect(buildSwitchProjectPath('/projects/proj_a/stability/issues/err_1', 'proj_b')).toBe(
      '/projects/proj_b/stability/issues'
    );
    expect(buildSwitchProjectPath('/projects/proj_a/stability/api', 'proj_b')).toBe(
      '/projects/proj_b/stability/api'
    );
    expect(buildProjectStabilityVitalsPath('proj_a')).toBe('/projects/proj_a/stability/vitals');
    expect(buildSwitchProjectPath('/projects/proj_a/stability', 'proj_b')).toBe(
      '/projects/proj_b/stability/vitals'
    );
    expect(buildSwitchProjectPath('/projects/proj_a/stability/vitals', 'proj_b')).toBe(
      '/projects/proj_b/stability/vitals'
    );
    expect(buildProjectSessionsPath('proj_a', { hasReplay: false })).toBe(
      '/projects/proj_a/sessions?replay=0'
    );
    expect(buildProjectFunnelPath('proj_b')).toBe('/projects/proj_b/behavior/funnel');
    expect(buildProjectSettingsPath('proj_a', 'sdk')).toBe('/projects/proj_a/settings?section=sdk');

    expect(
      buildProjectSessionsPath('proj_a', {
        eventName: 'submit order',
        hasErrors: true,
        hasReplay: true,
        q: 'u/1',
      })
    ).toBe('/projects/proj_a/sessions?q=u%2F1&event=submit+order&errors=1&replay=1');
    expect(
      buildProjectSessionDetailPath('proj_a', 'sess/42', { tabId: 'tab 1', eventId: 'ev#9' })
    ).toBe('/projects/proj_a/sessions/sess%2F42?tab=tab+1&event=ev%239');
    expect(buildProjectJourneyPath('proj_a', 'user/8848@corp')).toBe(
      '/projects/proj_a/behavior/journey?actor=user%2F8848%40corp'
    );
    expect(buildProjectAgentPath('proj_b', 'user_8848')).toBe(
      '/projects/proj_b/agent?actor=user_8848'
    );

    // Switching projects keeps the same feature module and drops project-specific entities
    expect(buildSwitchProjectPath('/projects/proj_a/overview', 'proj_b')).toBe(
      '/projects/proj_b/overview'
    );
    expect(buildSwitchProjectPath('/projects/proj_a/analytics', 'proj_b')).toBe(
      '/projects/proj_b/analytics'
    );
    expect(buildSwitchProjectPath('/projects/proj_a/sessions/sess_42', 'proj_b')).toBe(
      '/projects/proj_b/sessions'
    );
    expect(buildSwitchProjectPath('/projects/proj_a/behavior/journey', 'proj_b')).toBe(
      '/projects/proj_b/behavior/journey'
    );
    expect(buildSwitchProjectPath('/projects/proj_a/settings', 'proj_b')).toBe(
      '/projects/proj_b/settings'
    );
    expect(buildSwitchProjectPath('/projects', 'proj_b')).toBe('/projects/proj_b/overview');

    // Legacy URL redirects map cleanly to project-scoped paths
    expect(buildLegacyRedirectPath('/overview', '', 'proj_a')).toBe('/projects/proj_a/overview');
    expect(buildLegacyRedirectPath('/sessions/sess_42', '?tab=tab_1', 'proj_a')).toBe(
      '/projects/proj_a/sessions/sess_42?tab=tab_1'
    );
    expect(buildLegacyRedirectPath('/behavior/journey', '?actor=user_42', 'proj_b')).toBe(
      '/projects/proj_b/behavior/journey?actor=user_42'
    );

    // Login redirect sanitizer must preserve '+' and '@' produced by ProofTrace URL builders
    expect(sanitizeLoginNext('/projects/proj_a/sessions?event=submit+order&errors=1')).toBe(
      '/projects/proj_a/sessions?event=submit+order&errors=1'
    );
    expect(sanitizeLoginNext('/projects/proj_a/behavior/journey?actor=alice@corp.com')).toBe(
      '/projects/proj_a/behavior/journey?actor=alice@corp.com'
    );
  });
});

describe('console frontend router integration', () => {
  let host: HTMLDivElement;
  let root: Root;
  let currentPath = '';
  let mountSeq = 0;

  function LocationObserver() {
    const loc = useLocation();
    currentPath = `${loc.pathname}${loc.search}`;
    return null;
  }

  const mountAt = async (initialEntry: string) => {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { key: ++mountSeq, initialEntries: [initialEntry] },
          createElement(LocationObserver),
          createElement(App)
        )
      );
    });
    await flushLazy();
  };

  const navLink = (text: string) => {
    const match = Array.from(host.querySelectorAll<HTMLAnchorElement>('header nav a')).find(
      (a) => a.textContent?.includes(text) && !a.closest('[hidden]')
    );
    expect(match, text).toBeDefined();
    return match!;
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    currentPath = '';

    vi.spyOn(consoleApi, 'getAuthConfig').mockResolvedValue({
      auth_required: false,
      local: false,
      feishu: false,
    });
    vi.spyOn(consoleApi, 'getMe').mockResolvedValue({ auth_required: false, user: null });
    vi.spyOn(consoleApi, 'listProjects').mockResolvedValue({ projects: PROJECTS });
    vi.spyOn(consoleApi, 'getOverview').mockResolvedValue({
      total_events: 12,
      total_pageviews: 5,
      total_custom_events: 4,
      total_errors: 1,
      total_api_errors: 1,
      unique_actors: 2,
      total_sessions: 3,
      sessions_with_replay: 1,
      avg_active_duration_ms: 4200,
      timeseries: [],
      top_custom_events: [{ event_name: 'submit_order', count: 4, unique_actors: 2 }],
      top_errors: [
        {
          error_fingerprint: 'fp_502',
          error_message: 'Checkout 502',
          count: 2,
          affected_sessions: 1,
        },
      ],
    });
    vi.spyOn(consoleApi, 'getSchema').mockResolvedValue({
      project_id: 'proj_a',
      events: [{ event_name: 'submit_order', properties: [] }],
    });
    vi.spyOn(consoleApi, 'listSessions').mockResolvedValue({ sessions: [] });
    vi.spyOn(consoleApi, 'getSessionTimeline').mockResolvedValue({
      session_id: 'sess_42',
      replay_chunks: [],
      events: [
        {
          event_id: 'ev_9',
          event_time: '2026-01-01T00:00:00.000Z',
          event_time_ms: 1767225600000,
          client_ts: 1767225600000,
          seq_id: 1,
          project_id: 'proj_a',
          session_id: 'sess_42',
          tab_id: 'tab_1',
          anonymous_id: 'anon_1',
          user_id: 'user_42',
          resolved_actor_id: 'user_42',
          event_type: 'custom',
          event_name: 'submit_order',
          url_path: '/checkout',
          active_duration_ms: 0,
          max_scroll_pct: 0,
          http_status: 0,
          net_duration_ms: 0,
          trace_id: '',
          error_message: '',
          seek_replay_offset_ms: -1,
          props_str: {},
          props_num: {},
        } as unknown as TimelineEvent,
      ],
    });
    vi.spyOn(consoleApi, 'getReplayStream').mockResolvedValue({
      session_id: 'sess_42',
      tab_id: 'tab_1',
      available_tabs: ['tab_1'],
      total_chunks: 0,
      loaded_chunks: 0,
      keyframe_chunk_index: 0,
      start_client_ts: 0,
      end_client_ts: 0,
      events: [],
    });
    vi.spyOn(consoleApi, 'getUsersActivity').mockResolvedValue({
      project_id: 'proj_a',
      hours: 168,
      users: [],
    });
    vi.spyOn(consoleApi, 'getModuleUsage').mockResolvedValue({
      project_id: 'proj_a',
      hours: 168,
      group_by: 'module_key',
      total_visits: 0,
      total_active_ms: 0,
      rows: [],
    });
    vi.spyOn(consoleApi, 'runFunnel').mockResolvedValue({ steps: [], window_seconds: 1800 });
    vi.spyOn(consoleApi, 'getActorTimeline').mockResolvedValue({
      actor_id: 'user_42',
      session_ids: ['sess_42'],
      linked_anonymous_ids: ['anon_1'],
      events: [],
    });
    vi.spyOn(consoleApi, 'getUserActivitySummary').mockResolvedValue({
      project_id: 'proj_a',
      actor_id: 'user_42',
      hours: 720,
      summary: null,
    });
    vi.spyOn(consoleApi, 'getAgentCatalog').mockResolvedValue({
      project_id: 'proj_a',
      app_name: 'Alpha',
      modules: [],
      metrics_glossary: [],
      events: [],
      sql_tables: [],
    });
    vi.spyOn(consoleApi, 'getAgentTools').mockResolvedValue({
      mcp_endpoint: '/mcp',
      protocol: '2025-03-26',
      tools: [],
    });
    vi.spyOn(consoleApi, 'listAgentThreads').mockResolvedValue({
      threads: [],
      ops_agent_status: {
        configured: true,
        provider: 'gemini',
        model: 'gemini-helium',
        feishu_bot_configured: false,
      },
    });
    vi.spyOn(consoleApi, 'getOpsAgentSuggestions').mockResolvedValue({ suggestions: [] });
    vi.spyOn(consoleApi, 'listSavedAnalyses').mockResolvedValue({ items: [] });
    vi.spyOn(consoleApi, 'getAgentNarrative').mockResolvedValue({
      project_id: 'proj_a',
      actor_id: 'user_42',
      summary_text: 'User checked out',
      total_raw_events: 5,
      collapsed_heartbeats: 2,
      deduped_active_ms: 3000,
      wall_span_ms: 5000,
      module_segments: [],
      steps: [],
    });
    vi.spyOn(consoleApi, 'listProjectMembers').mockResolvedValue({
      project_id: 'proj_a',
      owner_user_id: 'owner',
      owner_name: 'Owner',
      members: [],
    });
    vi.spyOn(consoleApi, 'listProjectInvites').mockResolvedValue({
      project_id: 'proj_a',
      invites: [],
    });
    vi.spyOn(consoleApi, 'getWebVitalsSummary').mockResolvedValue({
      project_id: 'proj_a',
      from_ts_ms: 0,
      to_ts_ms: 0,
      metrics: [],
      by_module: [],
      by_release: [],
      by_brand: [],
      by_device: [],
    });
    vi.spyOn(consoleApi, 'getRoutePerfSummary').mockResolvedValue({
      project_id: 'proj_a',
      from_ts_ms: 0,
      to_ts_ms: 0,
      routes: [],
      long_tasks_total: 0,
      long_task_scripts: [],
    });
    vi.spyOn(consoleApi, 'getFrustrationSummary').mockResolvedValue({
      project_id: 'proj_a',
      from_ts_ms: 0,
      to_ts_ms: 0,
      total_rage_clicks: 0,
      total_dead_clicks: 0,
      affected_sessions: 0,
      hotspots: [],
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('lands on the dedicated /projects selection panel, keeps header clean, and enters distinct project URLs', async () => {
    await mountAt('/');
    expect(currentPath).toBe('/projects');
    expect(document.title).toBe('项目工作台 · ProofTrace');
    expect(consoleApi.getOverview).not.toHaveBeenCalled();

    // Header should not display Demo site or Refresh data top-level buttons
    const headerText = host.querySelector('header')?.textContent ?? '';
    expect(headerText).not.toContain('Demo 站点');
    expect(headerText).not.toContain('刷新数据');

    // Dedicated project cards expose distinct per-project URLs
    const cardA = host.querySelector<HTMLElement>('[data-testid="project-card-proj_a"]')!;
    const cardB = host.querySelector<HTMLElement>('[data-testid="project-card-proj_b"]')!;
    expect(cardA).not.toBeNull();
    expect(cardB).not.toBeNull();
    expect(cardA.querySelector('a[href="/projects/proj_a/sessions"]')).not.toBeNull();
    expect(cardB.querySelector('a[href="/projects/proj_b/sessions"]')).not.toBeNull();

    // Clicking the copy-key button inside a card must NOT navigate away from /projects
    const copyBtn = cardA.querySelector<HTMLButtonElement>('.v-project-key-copy')!;
    await act(async () => copyBtn.click());
    expect(currentPath).toBe('/projects');

    // Clicking anywhere on the card body enters /projects/proj_a/overview and lazy-fetches overview only
    const cardBody = cardA.querySelector<HTMLElement>('.v-project-card-meta')!;
    await act(async () => cardBody.click());
    await flushLazy();
    expect(currentPath).toBe('/projects/proj_a/overview');
    expect(navLink('总览').getAttribute('aria-current')).toBe('page');
    expect(document.title).toBe('总览 · Alpha · ProofTrace');
    expect(consoleApi.getOverview).toHaveBeenCalledWith('proj_a', 24);
    expect(consoleApi.listSessions).not.toHaveBeenCalled();

    // Module tabs stay under /projects/proj_a/*
    await act(async () => navLink('停留与耗时').click());
    await flushLazy();
    expect(currentPath).toBe('/projects/proj_a/analytics');
    expect(consoleApi.getModuleUsage).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj_a' })
    );

    await act(async () => navLink('AI 分析').click());
    await flushLazy();
    expect(currentPath).toBe('/projects/proj_a/agent');
    expect(consoleApi.listAgentThreads).toHaveBeenCalledWith('proj_a');

    await act(async () => navLink('项目设置').click());
    await flushLazy();
    expect(currentPath).toBe('/projects/proj_a/settings');
    expect(navLink('项目设置').getAttribute('aria-current')).toBe('page');
  });

  it('navigates from overview custom event rows into project-scoped filtered sessions URL', async () => {
    await mountAt('/projects/proj_a/overview');
    const eventRow = host.querySelector<HTMLElement>('.v-bar-row');
    expect(eventRow?.textContent).toContain('submit_order');
    await act(async () => eventRow!.click());
    await flushLazy();

    expect(currentPath).toBe('/projects/proj_a/sessions?event=submit_order');
    expect(consoleApi.listSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: 'proj_a', eventName: 'submit_order', hasReplay: true })
    );
  });

  it('supports project-scoped session deep links and switches project via ProjectSwitcher panel', async () => {
    await mountAt('/projects/proj_a/sessions/sess_42?tab=tab_1&event=ev_9');
    expect(currentPath).toBe('/projects/proj_a/sessions/sess_42?tab=tab_1&event=ev_9');
    expect(navLink('会话回放').getAttribute('aria-current')).toBe('page');
    expect(consoleApi.getSessionTimeline).toHaveBeenCalledWith('proj_a', 'sess_42');
    expect(consoleApi.getReplayStream).toHaveBeenCalledWith('proj_a', 'sess_42', 'tab_1');
    expect(host.textContent).toContain('Actor: user_42');

    // Open the floating Project Switcher panel and switch to Beta
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="project-switcher-trigger"]')!;
    await act(async () => trigger.click());
    expect(host.querySelector('[data-testid="project-switcher-panel"]')).not.toBeNull();

    const betaItem = host.querySelector<HTMLButtonElement>('[data-testid="switcher-project-proj_b"]')!;
    await act(async () => betaItem.click());
    await flushLazy();

    // Switches cleanly to Beta's sessions list, leaving Alpha's session detail behind
    expect(currentPath).toBe('/projects/proj_b/sessions');
    expect(consoleApi.listSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: 'proj_b', hasReplay: true })
    );
  });

  it('supports project-scoped deep links for journey and agent, plus legacy URL redirects', async () => {
    await mountAt('/projects/proj_b/behavior/journey?actor=user_42');
    expect(currentPath).toBe('/projects/proj_b/behavior/journey?actor=user_42');
    expect(navLink('漏斗与旅程').getAttribute('aria-current')).toBe('page');
    expect(consoleApi.getActorTimeline).toHaveBeenCalledWith('proj_b', 'user_42');
    expect(consoleApi.runFunnel).not.toHaveBeenCalled();

    await mountAt('/projects/proj_a/agent?actor=user_42');
    expect(currentPath).toBe('/projects/proj_a/agent?actor=user_42');
    expect(consoleApi.getAgentNarrative).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj_a', actorId: 'user_42' })
    );

    // Legacy URL /overview redirects to last visited project's overview
    await mountAt('/overview');
    expect(currentPath).toBe('/projects/proj_a/overview');
  });

  it('handles unknown projects, redirects unknown paths to /projects, and routes unauthenticated access through /login', async () => {
    await mountAt('/projects/nonexistent/overview');
    expect(currentPath).toBe('/projects/nonexistent/overview');
    expect(host.textContent).toContain('找不到该项目或暂无访问权限');

    await mountAt('/does-not-exist');
    expect(currentPath).toBe('/projects');

    // Open local mode (no auth required) visiting /login redirects straight to /projects
    await mountAt('/login');
    expect(currentPath).toBe('/projects');

    vi.mocked(consoleApi.getAuthConfig).mockResolvedValue({
      auth_required: true,
      local: true,
      feishu: true,
    });
    vi.mocked(consoleApi.getMe).mockResolvedValue({ auth_required: true, user: null });

    // Unauthenticated root visit lands cleanly on /login
    await mountAt('/');
    expect(currentPath).toBe('/login');
    expect(document.title).toBe('登录 · ProofTrace');
    expect(host.querySelector('[data-testid="feishu-login-btn"]')).not.toBeNull();

    // Unauthenticated deep link redirects to /login?next=...
    await mountAt('/projects/proj_a/sessions/sess_42?event=ev_9');
    expect(currentPath).toBe(
      '/login?next=%2Fprojects%2Fproj_a%2Fsessions%2Fsess_42%3Fevent%3Dev_9'
    );
    expect(host.querySelector('[data-testid="feishu-login-btn"]')).not.toBeNull();

    // Logging in with local token navigates back to the preserved deep link
    vi.spyOn(consoleApi, 'loginLocal').mockResolvedValue({
      ok: true,
      user: {
        id: 'u_admin',
        name: 'Local Admin',
        avatar_url: '',
        role: 'admin',
        provider: 'local',
        csrf: 'csrf_tok',
      },
    });
    vi.spyOn(consoleApi, 'logout').mockResolvedValue({ ok: true });

    const tokenInput = host.querySelector<HTMLInputElement>('#local-admin-token-input')!;
    const setNativeValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )!.set!;
    await act(async () => {
      setNativeValue.call(tokenInput, 'secret_token');
      tokenInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="local-login-btn"]')!.click();
    });
    await flushLazy();
    expect(currentPath).toBe('/projects/proj_a/sessions/sess_42?event=ev_9');

    // Explicit logout resets URL directly to /login (no stale project path or next param)
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="account-menu-trigger"]')!.click();
    });
    const logoutBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).find(
      (b) => b.textContent?.includes('退出登录')
    )!;
    await act(async () => logoutBtn.click());
    await flushLazy();
    expect(currentPath).toBe('/login');
    expect(host.querySelector('[data-testid="login-page"]')).not.toBeNull();
  });

  it('shows 接入说明 tab in workspace subnav and switches HTML, React, and custom events guides with project auto-fill', async () => {
    // 1. Authenticated workspace shows 全部项目 -> 个人 MCP 令牌 -> 接入说明 in order
    vi.mocked(consoleApi.getAuthConfig).mockResolvedValue({
      auth_required: true,
      local: true,
      feishu: true,
    });
    vi.mocked(consoleApi.getMe).mockResolvedValue({
      auth_required: true,
      user: {
        id: 'u_dada',
        name: '达达',
        avatar_url: '',
        role: 'admin',
        provider: 'feishu',
        csrf: 'csrf_tok',
      },
    });

    await mountAt('/projects');
    const workspaceTabs = Array.from(
      host.querySelectorAll<HTMLAnchorElement>('header nav[aria-label="工作台导航"] a')
    );
    expect(workspaceTabs.map((el) => el.dataset.testid)).toEqual([
      'tab-projects',
      'tab-members',
      'tab-tokens',
      'tab-audit',
      'tab-guide',
    ]);
    const guideTab = workspaceTabs.find((el) => el.dataset.testid === 'tab-guide')!;
    expect(guideTab.textContent).toContain('接入说明');

    // Click 接入说明 tab
    await act(async () => guideTab.click());
    await flushLazy();
    expect(currentPath).toBe('/guide');
    expect(document.title).toBe('接入说明 · ProofTrace');
    expect(guideTab.getAttribute('aria-current')).toBe('page');
    expect(host.textContent).toContain('新项目接入四步走');

    // Switch to 普通 HTML 接入 section and verify selected project's API Key is auto-filled
    const htmlNav = host.querySelector<HTMLButtonElement>('[data-testid="guide-nav-html"]')!;
    await act(async () => htmlNav.click());
    expect(currentPath).toBe('/guide?section=html');
    expect(host.textContent).toContain('/sdk/latest/prooftrace-sdk.js');
    expect(host.textContent).toContain('pk_live_alpha_1234567890');

    // Switch ingest route to China acceleration and verify snippets switch to ingest-cn.prooftrace.dev
    const cnRouteBtn = host.querySelector<HTMLButtonElement>('[data-testid="guide-route-cn"]')!;
    await act(async () => cnRouteBtn.click());
    expect(host.textContent).toContain('https://ingest-cn.prooftrace.dev/sdk/latest/prooftrace-sdk.js');
    expect(host.textContent).toContain("endpoint: 'https://ingest-cn.prooftrace.dev'");
    const globalRouteBtn = host.querySelector<HTMLButtonElement>('[data-testid="guide-route-global"]')!;
    await act(async () => globalRouteBtn.click());

    // Switch to React 项目接入 section
    const reactNav = host.querySelector<HTMLButtonElement>('[data-testid="guide-nav-react"]')!;
    await act(async () => reactNav.click());
    expect(currentPath).toBe('/guide?section=react');
    expect(host.textContent).toContain('pnpm add @prooftrace/sdk-react');
    expect(host.textContent).toContain('ProofTraceProvider');
    expect(host.textContent).toContain('ProofTraceErrorBoundary');
    expect(host.textContent).toContain('CheckoutPanel');
    // Verify syntax highlighting tokens render inside code blocks
    expect(host.querySelectorAll('.v-code-pre .v-tok-keyword').length).toBeGreaterThan(0);
    expect(host.querySelectorAll('.v-code-pre .v-tok-string').length).toBeGreaterThan(0);

    // Switch to Next.js 项目接入 section
    const nextNav = host.querySelector<HTMLButtonElement>('[data-testid="guide-nav-nextjs"]')!;
    await act(async () => nextNav.click());
    expect(currentPath).toBe('/guide?section=nextjs');
    expect(host.textContent).toContain('pnpm add @prooftrace/sdk-nextjs');
    expect(host.textContent).toContain('withProofTrace');
    expect(host.textContent).toContain('ProofTraceNextProvider');
    expect(host.textContent).toContain('createNextRequestErrorHandler');
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="next-custom-tab-server"]')!.click();
    });
    expect(host.textContent).toContain('trackServerEvent');

    // Switch to 自定义事件配置 section and verify React custom event demos & tab switcher
    const customNav = host.querySelector<HTMLButtonElement>('[data-testid="guide-nav-custom-events"]')!;
    await act(async () => customNav.click());
    expect(currentPath).toBe('/guide?section=custom-events');
    expect(host.textContent).toContain('Schema-less');
    expect(host.textContent).toContain('createTypedProofTraceHooks');
    expect(host.textContent).toContain('PricingCheckoutCard');
    expect(host.textContent).toContain('triggerEvents');
    expect(host.textContent).toContain('/api/projects/proj_a/catalog');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="react-custom-tab-exposure"]')!.click();
    });
    expect(host.textContent).toContain('UpgradeModal');
    expect(host.textContent).toContain('useTrackExposure');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="react-custom-tab-mutation"]')!.click();
    });
    expect(host.textContent).toContain('useSavePricingRule');
    expect(host.textContent).toContain('trackApiAction');

    // Switch to 稳定性与 SourceMap section and verify v0.4.0 CLI/Vite/Vitals/MCP guidance
    const stabilityNav = host.querySelector<HTMLButtonElement>('[data-testid="guide-nav-stability"]')!;
    await act(async () => stabilityNav.click());
    expect(currentPath).toBe('/guide?section=stability');
    expect(host.textContent).toContain('@prooftrace/cli');
    expect(host.textContent).toContain('prooftraceSourceMapPlugin');
    expect(host.textContent).toContain('proj_a');
    expect(host.textContent).toContain('healthSampleRate');
    expect(host.textContent).toContain('markRouteReady');
    expect(host.textContent).toContain('triage_error_issues');
    expect(host.textContent).toContain('get_web_vitals_report');
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="stability-sourcemap-tab-cli"]')!.click();
    });
    expect(host.textContent).toContain('sourcemaps upload');
    expect(host.textContent).toContain('--delete-after-upload');

    // Deep link with ?project=proj_b pre-fills Beta's API key
    await mountAt('/guide?section=html&project=proj_b');
    expect(host.textContent).toContain('pk_test_beta_1234567890');
    expect(host.querySelectorAll('.v-code-pre .v-tok-tag').length).toBeGreaterThan(0);

    // Selecting "使用通用占位符示例" switches cleanly to placeholder values and stays selected
    const projectSelect = host.querySelector<HTMLSelectElement>('#guide-project-select')!;
    expect(projectSelect.value).toBe('proj_b');
    const setSelectValue = Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      'value'
    )!.set!;
    await act(async () => {
      setSelectValue.call(projectSelect, '');
      projectSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(projectSelect.value).toBe('');
    expect(currentPath).toBe('/guide?section=html&project=none');
    expect(host.textContent).toContain('pk_live_YOUR_PROJECT_API_KEY');
    expect(host.textContent).not.toContain('pk_test_beta_1234567890');

    // Placeholder choice persists across section switches and allows switching back to a real project
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="guide-nav-nextjs"]')!.click();
    });
    expect(currentPath).toBe('/guide?section=nextjs&project=none');
    expect(host.querySelector<HTMLSelectElement>('#guide-project-select')!.value).toBe('');
    expect(host.textContent).toContain('pk_live_YOUR_PROJECT_API_KEY');

    await act(async () => {
      setSelectValue.call(projectSelect, 'proj_a');
      projectSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(projectSelect.value).toBe('proj_a');
    expect(currentPath).toBe('/guide?section=nextjs&project=proj_a');
    expect(host.textContent).toContain('pk_live_alpha_1234567890');
  });
});
