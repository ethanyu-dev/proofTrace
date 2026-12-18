// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectConfig, TimelineEvent } from '@prooftrace/protocol';
import { App } from '../src/App';
import { consoleApi } from '../src/api';
import {
  buildAgentPath,
  buildJourneyPath,
  buildSessionDetailPath,
  buildSessionsPath,
  getPageTitleForPathname,
  resolveBehaviorModeFromPathname,
  resolveTabFromPathname,
  ROUTES,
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
    allowed_origins: ['*'],
    created_at: '2026-01-01T00:00:00.000Z',
    replay_mode: 'always',
    replay_sample_rate: 1,
    rate_limit_qps: 50,
    retention_days: 30,
  },
];

describe('console route helpers', () => {
  it('maps pathnames to active route tabs, behavior modes, and page titles', () => {
    expect(resolveTabFromPathname('/')).toBe('overview');
    expect(resolveTabFromPathname('/overview')).toBe('overview');
    expect(resolveTabFromPathname('/analytics')).toBe('analytics');
    expect(resolveTabFromPathname('/sessions')).toBe('sessions');
    expect(resolveTabFromPathname('/sessions/sess_123')).toBe('sessions');
    expect(resolveTabFromPathname('/behavior')).toBe('behavior');
    expect(resolveTabFromPathname('/behavior/funnel')).toBe('behavior');
    expect(resolveTabFromPathname('/behavior/journey')).toBe('behavior');
    expect(resolveTabFromPathname('/agent')).toBe('agent');
    expect(resolveTabFromPathname('/projects')).toBe('projects');

    expect(resolveBehaviorModeFromPathname('/behavior')).toBe('funnel');
    expect(resolveBehaviorModeFromPathname('/behavior/funnel')).toBe('funnel');
    expect(resolveBehaviorModeFromPathname('/behavior/journey')).toBe('user');
    expect(resolveBehaviorModeFromPathname('/overview')).toBeNull();

    expect(getPageTitleForPathname('/sessions/sess_123')).toBe('会话回放 · ProofTrace');
    expect(getPageTitleForPathname('/behavior/journey')).toBe('用户旅程 · ProofTrace');
    expect(getPageTitleForPathname('/projects')).toBe('项目管理与密钥 · ProofTrace');
  });

  it('builds safely encoded deep-link URLs', () => {
    expect(buildSessionsPath({ eventName: 'submit order', hasErrors: true, hasReplay: true, q: 'u/1' })).toBe(
      '/sessions?q=u%2F1&event=submit+order&errors=1&replay=1'
    );
    expect(buildSessionDetailPath('sess/42', { tabId: 'tab 1', eventId: 'ev#9' })).toBe(
      '/sessions/sess%2F42?tab=tab+1&event=ev%239'
    );
    expect(buildJourneyPath('user/8848@corp')).toBe('/behavior/journey?actor=user%2F8848%40corp');
    expect(buildAgentPath('user_8848')).toBe('/agent?actor=user_8848');
    expect(buildJourneyPath('')).toBe(ROUTES.behaviorJourney);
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
    const match = Array.from(host.querySelectorAll<HTMLAnchorElement>('a')).find(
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
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('redirects / to /overview, lazy-fetches only overview data, and switches routes across tabs', async () => {
    await mountAt('/');
    expect(currentPath).toBe('/overview');
    expect(navLink('总览看板').getAttribute('aria-current')).toBe('page');
    expect(document.title).toBe('总览看板 · ProofTrace');
    expect(consoleApi.getOverview).toHaveBeenCalledTimes(1);
    expect(consoleApi.listSessions).not.toHaveBeenCalled();
    expect(consoleApi.getUsersActivity).not.toHaveBeenCalled();
    expect(consoleApi.getAgentCatalog).not.toHaveBeenCalled();

    await act(async () => navLink('停留与模块耗时').click());
    await flushLazy();
    expect(currentPath).toBe('/analytics');
    expect(navLink('停留与模块耗时').getAttribute('aria-current')).toBe('page');
    expect(consoleApi.getModuleUsage).toHaveBeenCalledTimes(1);

    await act(async () => navLink('Agent 分析台 / MCP').click());
    await flushLazy();
    expect(currentPath).toBe('/agent');
    expect(consoleApi.getAgentCatalog).toHaveBeenCalledTimes(1);

    await act(async () => navLink('项目管理与密钥').click());
    await flushLazy();
    expect(currentPath).toBe('/projects');
    expect(navLink('项目管理与密钥').getAttribute('aria-current')).toBe('page');
  });

  it('navigates from overview custom event and error rows into filtered /sessions URLs', async () => {
    await mountAt('/overview');
    const eventRow = host.querySelector<HTMLElement>('.v-bar-row');
    expect(eventRow?.textContent).toContain('submit_order');
    await act(async () => eventRow!.click());
    await flushLazy();

    expect(currentPath).toBe('/sessions?event=submit_order');
    expect(consoleApi.listSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: 'proj_a', eventName: 'submit_order' })
    );
  });

  it('supports deep-linking to /sessions/:sessionId and resets cleanly on project switch', async () => {
    await mountAt('/sessions/sess_42?tab=tab_1&event=ev_9');
    expect(currentPath).toBe('/sessions/sess_42?tab=tab_1&event=ev_9');
    expect(navLink('会话与画面回放').getAttribute('aria-current')).toBe('page');
    expect(consoleApi.getSessionTimeline).toHaveBeenCalledWith('proj_a', 'sess_42');
    expect(consoleApi.getReplayStream).toHaveBeenCalledWith('proj_a', 'sess_42', 'tab_1');
    expect(host.textContent).toContain('Actor: user_42');

    // Switching projects leaves the old project's session detail URL
    const projectSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Project selector"]')!;
    await act(async () => {
      projectSelect.value = 'proj_b';
      projectSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushLazy();
    expect(currentPath).toBe('/sessions');
  });

  it('supports deep-linking directly to /behavior/journey?actor=... and /agent?actor=...', async () => {
    await mountAt('/behavior/journey?actor=user_42');
    expect(currentPath).toBe('/behavior/journey?actor=user_42');
    expect(navLink('漏斗与用户旅程').getAttribute('aria-current')).toBe('page');
    expect(consoleApi.getActorTimeline).toHaveBeenCalledWith('proj_a', 'user_42');
    expect(consoleApi.runFunnel).not.toHaveBeenCalled();

    await mountAt('/agent?actor=user_42');
    expect(currentPath).toBe('/agent?actor=user_42');
    expect(consoleApi.getAgentNarrative).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj_a', actorId: 'user_42' })
    );
  });

  it('redirects unknown paths to /overview while keeping deep links intact behind LoginGate', async () => {
    await mountAt('/does-not-exist');
    expect(currentPath).toBe('/overview');

    vi.mocked(consoleApi.getAuthConfig).mockResolvedValue({
      auth_required: true,
      local: true,
      feishu: true,
    });
    vi.mocked(consoleApi.getMe).mockResolvedValue({ auth_required: true, user: null });

    await mountAt('/sessions/sess_42?event=ev_9');
    expect(currentPath).toBe('/sessions/sess_42?event=ev_9');
    expect(host.querySelector('[data-testid="feishu-login-btn"]')).not.toBeNull();
  });
});
