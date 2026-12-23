// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ModuleUsageReport,
  ProjectConfig,
  SessionSummary,
  UserActivitySummary,
} from '@prooftrace/protocol';
import { App } from '../src/App';
import { ModuleAnalyticsView } from '../src/ModuleAnalyticsView';
import { SessionsListView } from '../src/SessionsListView';
import { consoleApi } from '../src/api';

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
];

function makeMockUsers(count: number): UserActivitySummary[] {
  return Array.from({ length: count }, (_, idx) => ({
    actor_id: `actor_${String(idx + 1).padStart(2, '0')}`,
    display_name: `User ${idx + 1}`,
    linked_anonymous_ids: [],
    brands: ['novita'],
    runtime_modes: ['standalone'],
    first_seen_ms: 1_767_225_600_000,
    last_seen_ms: 1_767_229_200_000,
    active_days: 3,
    session_count: 5,
    deduped_active_ms: (count - idx) * 60_000,
    raw_active_ms: (count - idx) * 65_000,
    wall_span_ms: (count - idx) * 90_000,
    module_visits: 10,
    write_action_count: 4,
    write_success_count: 4,
    write_error_count: 0,
    ai_tool_call_count: 1,
    error_count: 0,
    top_modules: [{ module_key: 'orders', active_ms: 30_000, visits: 3 }],
  }));
}

function makeMockModuleReport(): ModuleUsageReport {
  return {
    project_id: 'proj_a',
    hours: 168,
    group_by: 'module_key',
    total_visits: 42,
    total_active_ms: 180_000,
    total_write_actions: 10,
    rows: [
      {
        module_key: 'orders',
        module_label: '订单管理',
        module_group: 'commerce',
        sub_module: '',
        normalized_path: '/orders',
        visit_count: 42,
        unique_actors: 25,
        total_active_ms: 180_000,
        avg_active_ms_per_visit: 4_285,
        p50_visit_active_ms: 3_900,
        p90_visit_active_ms: 8_100,
        write_action_count: 10,
        write_success_count: 9,
        write_error_count: 1,
        avg_first_write_ms: 12_000,
        ai_tool_call_count: 2,
        ai_tool_total_ms: 1_800,
        js_error_count: 0,
        api_error_count: 1,
      },
    ],
  };
}

describe('dashboard layout & tabs optimizations', () => {
  let host: HTMLDivElement;
  let root: Root;
  let currentPath = '';

  function LocationObserver() {
    const loc = useLocation();
    currentPath = `${loc.pathname}${loc.search}`;
    return null;
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    currentPath = '';
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('places 模块操作耗时分布 before 目标用户平台停留排行 and paginates the user dwell table', async () => {
    const users = makeMockUsers(25);
    const getUsersSpy = vi.spyOn(consoleApi, 'getUsersActivity').mockResolvedValue({
      project_id: 'proj_a',
      hours: 168,
      users,
    });
    const getModulesSpy = vi
      .spyOn(consoleApi, 'getModuleUsage')
      .mockResolvedValue(makeMockModuleReport());

    await act(async () => {
      root.render(
        createElement(ModuleAnalyticsView, {
          projectId: 'proj_a',
          onInspectActor: vi.fn(),
          onInspectNarrative: vi.fn(),
        })
      );
    });
    await flushLazy();

    expect(getUsersSpy).toHaveBeenCalledTimes(1);
    expect(getModulesSpy).toHaveBeenCalledTimes(1);

    // 模块操作耗时分布 must appear BEFORE 目标用户平台停留排行 in DOM order
    const moduleTable = host.querySelector('[data-testid="module-usage-table"]')!;
    const userTable = host.querySelector('[data-testid="user-dwell-table"]')!;
    expect(moduleTable).not.toBeNull();
    expect(userTable).not.toBeNull();
    expect(
      Boolean(moduleTable.compareDocumentPosition(userTable) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);
    expect(host.textContent).toContain('点击用户行即可按该用户下钻上方模块耗时分布');

    // Page 1 shows first 10 users out of 25
    const getRowActorIds = () =>
      Array.from(host.querySelectorAll('[data-testid="user-dwell-table"] tbody tr')).map(
        (tr) => tr.querySelector('.geist-mono')?.textContent?.split(' · ')[0]?.trim() ?? ''
      );

    expect(getRowActorIds()).toHaveLength(10);
    expect(getRowActorIds()[0]).toBe('actor_01');
    expect(getRowActorIds()[9]).toBe('actor_10');

    const pagination = host.querySelector('[data-testid="user-dwell-pagination"]')!;
    expect(pagination.textContent).toContain('第 1 / 3 页');
    expect(pagination.textContent).toContain('显示第 1–10 条，共 25 人');

    // Go to page 2
    const nextBtn = Array.from(pagination.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('下一页')
    )!;
    await act(async () => nextBtn.click());
    expect(getRowActorIds()).toHaveLength(10);
    expect(getRowActorIds()[0]).toBe('actor_11');
    expect(getRowActorIds()[9]).toBe('actor_20');
    expect(pagination.textContent).toContain('第 2 / 3 页');

    // Go to page 3 (last 5 users)
    await act(async () => nextBtn.click());
    expect(getRowActorIds()).toHaveLength(5);
    expect(getRowActorIds()[0]).toBe('actor_21');
    expect(getRowActorIds()[4]).toBe('actor_25');
    expect(nextBtn.disabled).toBe(true);

    // Switch page size to 20 -> resets to page 1 with 20 rows
    const pageSizeSelect = pagination.querySelector<HTMLSelectElement>('select')!;
    const setSelectValue = Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      'value'
    )!.set!;
    await act(async () => {
      setSelectValue.call(pageSizeSelect, '20');
      pageSizeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(getRowActorIds()).toHaveLength(20);
    expect(getRowActorIds()[0]).toBe('actor_01');
    expect(pagination.textContent).toContain('第 1 / 2 页');
  });

  it('orders 性能与体验 first in 稳定性与性能 and selects it by default', async () => {
    vi.spyOn(consoleApi, 'getAuthConfig').mockResolvedValue({
      auth_required: false,
      local: false,
      feishu: false,
    });
    vi.spyOn(consoleApi, 'getMe').mockResolvedValue({ auth_required: false, user: null });
    vi.spyOn(consoleApi, 'listProjects').mockResolvedValue({ projects: PROJECTS });
    vi.spyOn(consoleApi, 'getOverview').mockResolvedValue({
      total_events: 0,
      total_pageviews: 0,
      total_custom_events: 0,
      total_errors: 0,
      total_api_errors: 0,
      unique_actors: 0,
      total_sessions: 0,
      sessions_with_replay: 0,
      avg_active_duration_ms: 0,
      timeseries: [],
      top_custom_events: [],
      top_errors: [],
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

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/projects/proj_a/overview'] },
          createElement(LocationObserver),
          createElement(App)
        )
      );
    });
    await flushLazy();

    // Click top nav 稳定性与性能 tab
    const stabilityTab = host.querySelector<HTMLAnchorElement>('[data-testid="tab-stability"]')!;
    await act(async () => stabilityTab.click());
    await flushLazy();

    expect(currentPath).toBe('/projects/proj_a/stability/vitals');
    expect(document.title).toBe('性能与体验 · Alpha · ProofTrace');

    const subTabs = Array.from(
      host.querySelectorAll<HTMLAnchorElement>('nav[aria-label="稳定性模块视图"] a')
    );
    expect(subTabs.map((el) => el.textContent?.trim())).toEqual([
      '性能与体验',
      '错误追踪',
      'API 健康',
    ]);
    expect(subTabs[0].className).toContain('active');
    expect(host.querySelector('[data-testid="vitals-frustration-view"]')).not.toBeNull();

    // Direct /projects/proj_a/stability URL also redirects to /stability/vitals
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { key: 'direct-stability', initialEntries: ['/projects/proj_a/stability'] },
          createElement(LocationObserver),
          createElement(App)
        )
      );
    });
    await flushLazy();
    expect(currentPath).toBe('/projects/proj_a/stability/vitals');
  });

  it('defaults 会话回放 to sessions with replay, supports toggling off, and renders full UUID cleanly', async () => {
    const fullUuid = '01a297f0-d31c-79f3-a673-9f8e7d6c5b4a';
    const mockSession: SessionSummary = {
      project_id: 'proj_a',
      session_id: 'sess_replay_1',
      anonymous_id: fullUuid,
      user_id: '',
      resolved_actor_id: fullUuid,
      start_time: '2026-12-21T09:31:12.000Z',
      last_event_time: '2026-12-21T09:32:00.000Z',
      entry_path: '/en/workspace/very-long-segment-name/settings/integrations/webhooks',
      exit_path: '/en/workspace/very-long-segment-name/settings/billing/invoices',
      pv_count: 1,
      custom_event_count: 0,
      js_error_count: 0,
      api_error_count: 0,
      total_active_ms: 1200,
      device_type: 'desktop',
      browser_name: 'Chrome',
      triggered_events: [],
      has_replay: true,
      replay_chunk_count: 3,
    };

    const listSpy = vi
      .spyOn(consoleApi, 'listSessions')
      .mockResolvedValue({ sessions: [mockSession], has_more: false });

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/projects/proj_a/sessions'] },
          createElement(LocationObserver),
          createElement(SessionsListView, {
            projectId: 'proj_a',
            schema: null,
            onOpenSession: vi.fn(),
            onAuthExpired: vi.fn(),
          })
        )
      );
    });
    await flushLazy();

    // Defaults to hasReplay: true & meaningfulReplay: true
    expect(listSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: 'proj_a', hasReplay: true, meaningfulReplay: true })
    );
    const replayToggle = host.querySelector<HTMLButtonElement>(
      '[data-testid="filter-has-replay-btn"]'
    )!;
    const meaningfulToggle = host.querySelector<HTMLButtonElement>(
      '[data-testid="filter-meaningful-replay-btn"]'
    )!;
    expect(replayToggle.className).toContain('active');
    expect(replayToggle.getAttribute('aria-pressed')).toBe('true');
    expect(meaningfulToggle.className).toContain('active');
    expect(meaningfulToggle.getAttribute('aria-pressed')).toBe('true');

    // Full UUID is preserved in DOM with single-line class and title tooltip inside scroll container
    expect(host.querySelector('.v-table-scroll [data-testid="sessions-table"]')).not.toBeNull();
    const actorIdEl = host.querySelector<HTMLElement>('.v-sessions-actor-id')!;
    expect(actorIdEl.textContent).toBe(fullUuid);
    expect(actorIdEl.getAttribute('title')).toBe(fullUuid);

    // Toggling off 过滤无效录像 updates URL to ?meaningful=0 and keeps hasReplay: true
    await act(async () => meaningfulToggle.click());
    await flushLazy();
    expect(currentPath).toBe('/projects/proj_a/sessions?meaningful=0');
    expect(meaningfulToggle.getAttribute('aria-pressed')).toBe('false');
    expect(listSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: 'proj_a', hasReplay: true, meaningfulReplay: undefined })
    );

    // Toggling off 仅有 rrweb 录像 updates URL to ?replay=0 and queries hasReplay: false
    await act(async () => replayToggle.click());
    await flushLazy();
    expect(currentPath).toBe('/projects/proj_a/sessions?replay=0');
    expect(replayToggle.getAttribute('aria-pressed')).toBe('false');
    expect(listSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: 'proj_a', hasReplay: false, meaningfulReplay: undefined })
    );

    // Toggling back on restores clean URL and hasReplay: true + meaningfulReplay: true
    await act(async () => replayToggle.click());
    await flushLazy();
    expect(currentPath).toBe('/projects/proj_a/sessions');
    expect(replayToggle.getAttribute('aria-pressed')).toBe('true');
    expect(listSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: 'proj_a', hasReplay: true, meaningfulReplay: true })
    );
  });
});
