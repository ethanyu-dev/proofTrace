// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ModuleUsageReport,
  OverviewMetrics,
  ProjectConfig,
  SessionSummary,
  UserActivitySummary,
} from '@prooftrace/protocol';
import { App } from '../src/App';
import { ModuleAnalyticsView, safeDecodeDisplayPath } from '../src/ModuleAnalyticsView';
import { OverviewView } from '../src/OverviewView';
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

  it('safely decodes percent-encoded URLs and protects dwell/module tables against long URLs', async () => {
    const encodedChinesePath =
      '/billing%EF%BC%8C%E9%80%90%E5%BC%A0%E7%82%B9%E5%BC%80%E8%BF%99%E4%B8%A4%E5%BC%A0%E5%88%B8%EF%BC%8C%E6%9F%A5%E7%9C%8B%EF%BC%9A';
    const decodedChinesePath = '/billing，逐张点开这两张券，查看：';
    const longTokenPath =
      '/Y2OTk1ZWEwZDFmODdiMTU2MWYzOWZlODg3NmUzMDgwNDhiODkyN2VhNGIyZGI3NmUwMTViNmRkODdlNjVlOCIsImV4cGlyZXMiOjE3OTc5NDQwNDMzODl9.NFj2bkQZezQXn5H9ozPrwreCPdfHhkN83fjc-KvQoZU';

    expect(safeDecodeDisplayPath(encodedChinesePath)).toBe(decodedChinesePath);
    expect(safeDecodeDisplayPath('/price/50%off/%E6%9F%A5%E7%9C%8B')).toBe('/price/50%off/查看');
    expect(safeDecodeDisplayPath(longTokenPath)).toBe(longTokenPath);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const users = makeMockUsers(1);
    users[0].top_modules = [
      {
        module_group: encodedChinesePath.slice(1),
        module_key: encodedChinesePath.slice(1),
        module_label: encodedChinesePath,
        active_ms: 2_000,
        wall_ms: 2_000,
        visit_count: 1,
        write_action_count: 0,
        write_error_count: 0,
      },
      {
        module_group: longTokenPath.slice(1),
        module_key: longTokenPath.slice(1),
        module_label: longTokenPath,
        active_ms: 1_000,
        wall_ms: 1_000,
        visit_count: 1,
        write_action_count: 0,
        write_error_count: 0,
      },
    ];

    vi.spyOn(consoleApi, 'getUsersActivity').mockResolvedValue({
      project_id: 'proj_a',
      hours: 168,
      users,
    });
    vi.spyOn(consoleApi, 'getModuleUsage').mockImplementation(async ({ groupBy }) => ({
      project_id: 'proj_a',
      from_ts_ms: 0,
      to_ts_ms: 0,
      group_by: groupBy ?? 'module_key',
      total_visits: 44,
      total_active_ms: 183_000,
      total_write_actions: 10,
      rows: [
        {
          module_key: 'orders',
          module_label: '订单管理',
          module_group: 'commerce',
          sub_module: '',
          normalized_path: '/orders',
          ...(groupBy === 'actor' ? { actor_id: 'actor_very_long_uuid_01a297f0-d31c-79f3' } : {}),
          visit_count: 42,
          unique_actors: 25,
          session_count: 25,
          total_active_ms: 180_000,
          total_wall_ms: 180_000,
          avg_active_ms_per_visit: 4_285,
          p50_visit_active_ms: 3_900,
          p90_visit_active_ms: 8_100,
          write_action_count: 10,
          write_success_count: 9,
          write_error_count: 1,
          avg_first_write_ms: 12_000,
          p50_first_write_ms: 10_000,
          ai_tool_call_count: 2,
          ai_tool_total_ms: 1_800,
          js_error_count: 0,
          api_error_count: 1,
        },
        {
          module_key: encodedChinesePath.slice(1),
          module_label: encodedChinesePath,
          module_group: encodedChinesePath.slice(1),
          sub_module: '',
          normalized_path: encodedChinesePath,
          ...(groupBy === 'actor' ? { actor_id: 'actor_very_long_uuid_01a297f0-d31c-79f3' } : {}),
          visit_count: 1,
          unique_actors: 1,
          session_count: 1,
          total_active_ms: 2_000,
          total_wall_ms: 2_000,
          avg_active_ms_per_visit: 2_000,
          p50_visit_active_ms: 2_000,
          p90_visit_active_ms: 2_000,
          write_action_count: 0,
          write_success_count: 0,
          write_error_count: 0,
          avg_first_write_ms: null,
          p50_first_write_ms: null,
          ai_tool_call_count: 0,
          ai_tool_total_ms: 0,
          js_error_count: 0,
          api_error_count: 0,
        },
        {
          module_key: longTokenPath.slice(1),
          module_label: longTokenPath,
          module_group: longTokenPath.slice(1),
          sub_module: '',
          normalized_path: longTokenPath,
          ...(groupBy === 'actor' ? { actor_id: 'actor_very_long_uuid_01a297f0-d31c-79f3' } : {}),
          visit_count: 1,
          unique_actors: 1,
          session_count: 1,
          total_active_ms: 1_000,
          total_wall_ms: 1_000,
          avg_active_ms_per_visit: 1_000,
          p50_visit_active_ms: 1_000,
          p90_visit_active_ms: 1_000,
          write_action_count: 0,
          write_success_count: 0,
          write_error_count: 0,
          avg_first_write_ms: null,
          p50_first_write_ms: null,
          ai_tool_call_count: 0,
          ai_tool_total_ms: 0,
          js_error_count: 0,
          api_error_count: 0,
        },
      ],
    }));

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

    const moduleTable = host.querySelector<HTMLTableElement>('[data-testid="module-usage-table"]')!;
    expect(moduleTable.className).toContain('v-module-usage-table');
    expect(moduleTable.querySelectorAll('colgroup col')).toHaveLength(6);

    const rows = Array.from(moduleTable.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(3);

    // Row 0 (normal short path): no expand button, normal group · path meta
    expect(rows[0].querySelector('.v-module-path-label')?.textContent).toBe('订单管理');
    expect(rows[0].querySelector('.v-module-path-meta')?.textContent).toContain('commerce');
    expect(rows[0].querySelector('.v-module-path-meta')?.textContent).toContain('/orders');
    expect(rows[0].querySelector('button[aria-expanded]')).toBeNull();

    // Row 1 (percent-encoded Chinese URL): decoded label, raw path preserved in meta + tooltip
    const encodedLabel = rows[1].querySelector<HTMLElement>('.v-module-path-label')!;
    expect(encodedLabel.textContent).toBe(decodedChinesePath);
    expect(encodedLabel.getAttribute('title')).toContain(encodedChinesePath);
    expect(rows[1].querySelector('.v-module-path-meta')?.textContent).toBe(
      `原始: ${encodedChinesePath}`
    );

    // Row 2 (long token URL): redundant group collapsed into char count, expand/copy controls present
    const tokenLabel = rows[2].querySelector<HTMLElement>('.v-module-path-label')!;
    expect(tokenLabel.textContent).toBe(longTokenPath);
    expect(tokenLabel.getAttribute('title')).toBe(longTokenPath);
    expect(rows[2].querySelector('.v-module-path-meta')?.textContent).toBe(
      `原始路径 · ${longTokenPath.length} 字符`
    );

    // Copy button copies exact raw normalized_path
    const copyBtn = rows[2].querySelector<HTMLButtonElement>('button[aria-label="复制完整路径"]')!;
    await act(async () => copyBtn.click());
    expect(writeText).toHaveBeenCalledWith(longTokenPath);

    // Expand toggle toggles .expanded class in-place without changing table column count
    const expandBtn = rows[2].querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(expandBtn.getAttribute('aria-expanded')).toBe('false');
    await act(async () => expandBtn.click());
    expect(expandBtn.getAttribute('aria-expanded')).toBe('true');
    expect(rows[2].className).toContain('v-module-row-expanded');
    expect(tokenLabel.className).toContain('expanded');

    // User dwell table top_modules chips are protected with truncatable spans & decoded display
    const userTable = host.querySelector<HTMLTableElement>('[data-testid="user-dwell-table"]')!;
    expect(userTable.className).toContain('v-user-dwell-table');
    expect(userTable.querySelectorAll('colgroup col')).toHaveLength(7);
    const chipNames = Array.from(
      userTable.querySelectorAll<HTMLElement>('.v-dwell-module-chip-name')
    ).map((el) => el.textContent);
    expect(chipNames).toEqual([decodedChinesePath.slice(1), longTokenPath.slice(1)]);

    // Switching to 按人 × 模块 applies has-actor 7-col layout and truncates actor_id
    const actorGroupBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[aria-label="Module grouping"] button')
    ).find((b) => b.textContent?.includes('按人 × 模块'))!;
    await act(async () => actorGroupBtn.click());
    await flushLazy();
    expect(moduleTable.className).toContain('has-actor');
    expect(moduleTable.querySelectorAll('colgroup col')).toHaveLength(7);
    const actorCell = moduleTable.querySelector<HTMLElement>('.v-module-actor-id')!;
    expect(actorCell.textContent).toBe('actor_very_long_uuid_01a297f0-d31c-79f3');
    expect(actorCell.getAttribute('title')).toBe('actor_very_long_uuid_01a297f0-d31c-79f3');
  });

  it('shows unbounded dwell KPI totals, syncs KPI on user focus & filters, and debounces/trims brand & search', async () => {
    vi.useFakeTimers();
    try {
      const top200Users = makeMockUsers(200);
      top200Users[0].deduped_active_ms = 4_500_000; // 1h 15m
      const totalUnboundedMs = 127_020_000; // 35h 17m across 350 total users

      let resolveDeferredUsers:
        | ((val: {
            project_id: string;
            hours: number;
            users: UserActivitySummary[];
            total_active_users: number;
            total_deduped_active_ms: number;
          }) => void)
        | null = null;

      const getUsersSpy = vi
        .spyOn(consoleApi, 'getUsersActivity')
        .mockImplementationOnce(async () => ({
          project_id: 'proj_a',
          hours: 168,
          users: top200Users,
          total_active_users: 350,
          total_deduped_active_ms: totalUnboundedMs,
        }))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveDeferredUsers = resolve;
            })
        )
        .mockImplementation(async ({ hours }) => ({
          project_id: 'proj_a',
          hours: hours ?? 24,
          users: top200Users.slice(1, 3),
          total_active_users: 2,
          total_deduped_active_ms: 900_000,
        }));

      const getSummarySpy = vi
        .spyOn(consoleApi, 'getUserActivitySummary')
        .mockResolvedValue({
          project_id: 'proj_a',
          actor_id: 'actor_01',
          hours: 24,
          summary: {
            ...top200Users[0],
            deduped_active_ms: 1_800_000, // 30m in 24h window outside top 200
          },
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
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const kpiUsers = () => host.querySelector<HTMLElement>('[data-testid="kpi-active-users"]')!;
      const kpiDeduped = () =>
        host.querySelector<HTMLElement>('[data-testid="kpi-deduped-active-time"]')!;

      // Unbounded server totals are displayed instead of truncated Top 200 sums
      expect(kpiUsers().querySelector('.v-kpi-value')?.textContent).toBe('350');
      expect(kpiUsers().querySelector('.v-kpi-sub')?.textContent).toBe('下方列表展示 Top 200 活跃用户');
      expect(kpiDeduped().querySelector('.v-kpi-value')?.textContent).toBe('35h 17m');
      expect(kpiDeduped().querySelector('.v-kpi-sub')?.textContent).toContain('全员累计 · 人均 ');
      expect(kpiDeduped().querySelector('.v-kpi-sub')?.textContent).toContain('区间合并去重');
      expect(host.querySelector('[data-testid="user-dwell-pagination"]')?.textContent).toContain(
        '共 200 / 350 人'
      );

      // Focusing a user row updates BOTH user KPI cards immediately without an extra summary request
      const firstUserRow = host.querySelector<HTMLTableRowElement>(
        '[data-testid="user-dwell-table"] tbody tr'
      )!;
      await act(async () => firstUserRow.click());
      await act(async () => {
        await Promise.resolve();
      });
      expect(kpiUsers().querySelector('.v-kpi-value')?.textContent).toBe('1');
      expect(kpiUsers().querySelector('.v-kpi-sub')?.textContent).toContain('已聚焦单个用户');
      expect(kpiDeduped().querySelector('.v-kpi-value')?.textContent).toBe('1h 15m');
      expect(kpiDeduped().querySelector('.v-kpi-sub')?.textContent).toBe(
        '单用户去重 · 区间合并 · 剔除空闲'
      );
      expect(getSummarySpy).not.toHaveBeenCalled();
      expect(getModulesSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: 'proj_a', actorId: 'actor_01', q: undefined })
      );

      // Switching time window to 24h shows loading feedback while pending and falls back to summary API if focused user leaves Top 200
      const btn24h = Array.from(
        host.querySelectorAll<HTMLButtonElement>('[aria-label="Time range"] button')
      ).find((b) => b.textContent === '24h')!;
      await act(async () => btn24h.click());
      expect(kpiUsers().className).toContain('v-kpi-cell-loading');
      expect(kpiUsers().getAttribute('aria-busy')).toBe('true');

      await act(async () => {
        resolveDeferredUsers?.({
          project_id: 'proj_a',
          hours: 24,
          users: top200Users.slice(1, 5), // actor_01 is not in returned Top 200
          total_active_users: 210,
          total_deduped_active_ms: 10_000_000,
        });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(getSummarySpy).toHaveBeenCalledWith('proj_a', 'actor_01', 24, {
        brand: undefined,
        runtimeMode: undefined,
      });
      expect(kpiDeduped().querySelector('.v-kpi-value')?.textContent).toBe('30m');
      expect(kpiUsers().querySelector('.v-kpi-value')?.textContent).toBe('1');

      // Typing into brand input is debounced and trimmed before calling both users & modules endpoints
      const setInputValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value'
      )!.set!;
      const brandInput = host.querySelector<HTMLInputElement>('input[placeholder*="brand"]')!;
      const callsBeforeBrand = getUsersSpy.mock.calls.length;
      const modCallsBeforeBrand = getModulesSpy.mock.calls.length;
      await act(async () => {
        setInputValue.call(brandInput, '  novita  ');
        brandInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(getUsersSpy.mock.calls.length).toBe(callsBeforeBrand);
      expect(getModulesSpy.mock.calls.length).toBe(modCallsBeforeBrand);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(310);
      });
      expect(getUsersSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: 'proj_a', hours: 24, brand: 'novita' })
      );
      expect(getModulesSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectId: 'proj_a',
          hours: 24,
          actorId: 'actor_01',
          brand: 'novita',
        })
      );

      // Typing into actor search clears focused user and passes trimmed q to BOTH users and modules endpoints
      const searchInput = host.querySelector<HTMLInputElement>(
        'input[placeholder="搜索用户 ID / 姓名..."]'
      )!;
      await act(async () => {
        setInputValue.call(searchInput, '  actor_02  ');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(310);
      });
      expect(getUsersSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: 'proj_a', hours: 24, brand: 'novita', q: 'actor_02' })
      );
      expect(getModulesSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectId: 'proj_a',
          hours: 24,
          actorId: undefined,
          brand: 'novita',
          q: 'actor_02',
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('contains long error fingerprints and messages inside the OverviewView top-errors card without horizontal blowout', async () => {
    const longFingerprint =
      '$unhandled_rejection:AbortError:/_next/static/chunks/4fd46462.a4e3ba1e277eca1f.js:1:13937';
    const longMessage =
      'AbortError: The user aborted a request to /api/v1/models-console/llm-playground/completions?stream=true';
    const longEventName =
      'models_console_llm_playground_streaming_response_completed_with_long_identifier';

    const mockOverview: OverviewMetrics = {
      total_events: 1500,
      total_pageviews: 420,
      total_custom_events: 180,
      total_errors: 1296,
      total_api_errors: 14,
      unique_actors: 88,
      total_sessions: 192,
      sessions_with_replay: 45,
      avg_active_duration_ms: 42_000,
      timeseries: [],
      top_custom_events: [
        { event_name: longEventName, count: 64, unique_actors: 22 },
      ],
      top_errors: [
        {
          error_fingerprint: '$resource_error:ResourceLoadError:/:0:0',
          error_message: 'ResourceLoadError',
          count: 899,
          affected_sessions: 33,
        },
        {
          error_fingerprint: longFingerprint,
          error_message: longMessage,
          count: 34,
          affected_sessions: 2,
        },
      ],
    };

    vi.spyOn(consoleApi, 'getOverview').mockResolvedValue(mockOverview);
    const onSelectIssue = vi.fn();

    await act(async () => {
      root.render(
        createElement(OverviewView, {
          projectId: 'proj_a',
          onStartIntro: vi.fn(),
          onSelectEvent: vi.fn(),
          onSelectErrors: vi.fn(),
          onSelectIssue,
          onAuthExpired: vi.fn(),
        })
      );
    });
    await flushLazy();

    const errorsTable = host.querySelector<HTMLTableElement>(
      '[data-testid="overview-top-errors-table"]'
    )!;
    expect(errorsTable).not.toBeNull();
    expect(errorsTable.className).toContain('v-overview-errors-table');
    expect(errorsTable.closest('.v-table-scroll')).not.toBeNull();
    expect(errorsTable.closest('.g-card.v-overview-card')).not.toBeNull();
    expect(errorsTable.querySelectorAll('colgroup col')).toHaveLength(3);

    const rows = Array.from(errorsTable.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(2);

    const msgEl = rows[1].querySelector<HTMLElement>('.v-overview-err-msg')!;
    const fpEl = rows[1].querySelector<HTMLElement>('.v-overview-err-fp')!;
    expect(msgEl.textContent).toBe(longMessage);
    expect(msgEl.getAttribute('title')).toBe(longMessage);
    expect(fpEl.textContent).toBe(longFingerprint);
    expect(fpEl.getAttribute('title')).toBe(longFingerprint);

    const numCells = rows[1].querySelectorAll<HTMLElement>('.v-overview-err-num-cell');
    expect(numCells).toHaveLength(2);
    expect(numCells[0].textContent).toBe('34');
    expect(numCells[1].textContent).toBe('2');

    await act(async () => rows[1].click());
    expect(onSelectIssue).toHaveBeenCalledWith(longFingerprint);

    const customEventLabel = host.querySelector<HTMLElement>('.v-bar-row-label')!;
    expect(customEventLabel.textContent).toBe(longEventName);
    expect(customEventLabel.getAttribute('title')).toBe(longEventName);

    const css = readFileSync(resolve(__dirname, '../src/styles.css'), 'utf8');
    expect(css).toMatch(/\.v-overview-card\s*\{[^}]*overflow:\s*hidden;/);
    expect(css).toMatch(/\.v-overview-errors-table\s*\{[^}]*table-layout:\s*fixed;/);
    expect(css).toMatch(/\.v-overview-err-fp\s*\{[^}]*text-overflow:\s*ellipsis;/);
    expect(css).toMatch(/\.v-overview-err-msg\s*\{[^}]*text-overflow:\s*ellipsis;/);
  });

  it('displays true unbounded total (or 50+ fallback) on the 会话回放 tab badge instead of page size 50', async () => {
    vi.spyOn(consoleApi, 'getAuthConfig').mockResolvedValue({
      auth_required: false,
      local: false,
      feishu: false,
    });
    vi.spyOn(consoleApi, 'getMe').mockResolvedValue({ auth_required: false, user: null });
    vi.spyOn(consoleApi, 'listProjects').mockResolvedValue({ projects: PROJECTS });
    vi.spyOn(consoleApi, 'getSchema').mockResolvedValue({ project_id: 'proj_a', events: [] });

    const makeMockSessions = (count: number, prefix: string): SessionSummary[] =>
      Array.from({ length: count }, (_, idx) => ({
        project_id: 'proj_a',
        session_id: `${prefix}_${idx + 1}`,
        anonymous_id: `anon_${prefix}_${idx + 1}`,
        user_id: '',
        resolved_actor_id: `anon_${prefix}_${idx + 1}`,
        start_time: '2026-12-28T09:00:00.000Z',
        end_time: '2026-12-28T09:02:00.000Z',
        entry_path: '/pricing',
        exit_path: '/billing',
        country: 'CN',
        device_type: 'desktop',
        browser_name: 'Chrome',
        pv_count: 2,
        custom_event_count: 1,
        js_error_count: 0,
        api_error_count: 0,
        total_active_ms: 15_000,
        triggered_events: [],
        has_replay: true,
        replay_chunk_count: 2,
      }));

    const listSpy = vi
      .spyOn(consoleApi, 'listSessions')
      .mockImplementation(async ({ offset = 0 }) => {
        if (offset === 0) {
          return {
            sessions: makeMockSessions(50, 'p1'),
            total: 128,
            has_more: true,
            limit: 50,
            offset: 0,
          };
        }
        return {
          sessions: makeMockSessions(28, 'p3'),
          total: 128,
          has_more: false,
          limit: 50,
          offset,
        };
      });

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/projects/proj_a/sessions'] },
          createElement(LocationObserver),
          createElement(App)
        )
      );
    });
    await flushLazy();

    // Tab badge displays true total 128 rather than page size 50
    const badge = host.querySelector<HTMLElement>('[data-testid="tab-sessions-count"]');
    expect(badge?.textContent).toBe('128');
    expect(badge?.getAttribute('title')).toContain('128');

    // Pagination footer displays page ratio, slice range, and true total
    const pagination = host.querySelector<HTMLElement>('[data-testid="sessions-pagination"]');
    expect(pagination?.textContent).toContain('第 1 / 3 页');
    expect(pagination?.textContent).toContain('1–50');
    expect(pagination?.textContent).toContain('共 128 条');

    // Navigating to next page keeps the tab badge at 128 even when the page returns fewer rows
    const nextBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('下一页')
    )!;
    await act(async () => nextBtn.click());
    await flushLazy();
    expect(host.querySelector<HTMLElement>('[data-testid="tab-sessions-count"]')?.textContent).toBe(
      '128'
    );

    // Fallback when server omits `total` but sets `has_more: true`: renders "50+" instead of misleading "50"
    listSpy.mockResolvedValueOnce({
      sessions: makeMockSessions(50, 'legacy'),
      has_more: true,
      limit: 50,
      offset: 0,
    });
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { key: 'legacy-sessions-badge', initialEntries: ['/projects/proj_a/sessions'] },
          createElement(LocationObserver),
          createElement(App)
        )
      );
    });
    await flushLazy();
    expect(host.querySelector<HTMLElement>('[data-testid="tab-sessions-count"]')?.textContent).toBe(
      '50+'
    );
  });
});
