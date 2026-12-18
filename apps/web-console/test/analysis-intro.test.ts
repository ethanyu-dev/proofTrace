// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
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

describe('analysis onboarding in the console', () => {
  let host: HTMLDivElement;
  let root: Root;
  let page = 0;
  const open = async (userId?: string, path = '/projects/p/overview') => {
    window.history.replaceState({}, '', path);
    vi.mocked(consoleApi.getMe).mockResolvedValue({
      auth_required: !!userId,
      user: userId ? { id: userId, name: userId, role: 'member', provider: 'local', avatar_url: '', csrf: '' } : null,
    });
    vi.mocked(consoleApi.getAuthConfig).mockResolvedValue({
      auth_required: !!userId, local: !!userId, feishu: false,
    });
    // A new mount simulates reloading the app while keeping this browser's preferences.
    await act(async () => root.render(createElement(App, { key: ++page })));
    await flushLazy();
  };
  const intro = () => host.querySelector('section[aria-label="分析入门"]');
  const control = (name: string) => {
    const match = Array.from(host.querySelectorAll<HTMLElement>('button, a')).find(
      el => el.textContent?.trim() === name && !el.closest('[hidden]')
    );
    expect(match, name).toBeDefined();
    return match!;
  };
  const click = async (name: string) => {
    await act(async () => control(name).click());
    await flushLazy();
  };
  const expectStep = (step: number, mode: string) => {
    expect(intro()?.closest('[hidden]')).toBeNull();
    expect(intro()?.textContent).toContain(`0${step} / 03`);
    expect(control(mode).getAttribute('aria-current')).toBe('page');
    expect(window.location.pathname).toBe(
      mode === '转化漏斗' ? '/projects/p/behavior/funnel' : '/projects/p/behavior/journey'
    );
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.history.replaceState({}, '', '/projects/p/overview');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    vi.spyOn(consoleApi, 'getAuthConfig');
    vi.spyOn(consoleApi, 'getMe');
    vi.spyOn(consoleApi, 'listProjects').mockResolvedValue({ projects: [{
      id: 'p', name: 'Shop', environment: 'dev', visibility: 'team', public_api_key: 'test',
      owner_user_id: 'owner', owner_name: 'Owner', allowed_origins: [], created_at: '',
      replay_mode: 'off', replay_sample_rate: 0, rate_limit_qps: 1, retention_days: 7,
    }] });
    vi.spyOn(consoleApi, 'getOverview').mockResolvedValue({
      total_events: 0, total_pageviews: 0, total_custom_events: 0, total_errors: 0, total_api_errors: 0,
      unique_actors: 0, total_sessions: 0, sessions_with_replay: 0, avg_active_duration_ms: 0,
      timeseries: [], top_custom_events: [], top_errors: [],
    });
    vi.spyOn(consoleApi, 'getSchema').mockResolvedValue({ project_id: 'p', events: [] });
    vi.spyOn(consoleApi, 'listSessions').mockResolvedValue({ sessions: [] });
    vi.spyOn(consoleApi, 'runFunnel').mockResolvedValue({ steps: [], window_seconds: 1800 });
    vi.spyOn(consoleApi, 'getUsersActivity').mockResolvedValue({ project_id: 'p', hours: 720, users: [] });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    delete document.documentElement.dataset.theme;
    window.history.replaceState({}, '', '/');
  });

  it('starts on entering analysis and moves between the real funnel and journey views', async () => {
    await open();
    expect(window.location.pathname).toBe('/projects/p/overview');
    expect(consoleApi.runFunnel).not.toHaveBeenCalled();
    expect(consoleApi.getUsersActivity).not.toHaveBeenCalled();
    await click('漏斗与旅程');
    expectStep(1, '转化漏斗');
    expect(consoleApi.runFunnel).toHaveBeenCalledTimes(1);
    await click('沿用当前步骤');
    expectStep(2, '转化漏斗');
    expect(consoleApi.getUsersActivity).not.toHaveBeenCalled();
    await click('查看用户旅程');
    expectStep(3, '用户旅程');
    expect(consoleApi.getUsersActivity).toHaveBeenCalledTimes(1);
    await click('上一步');
    expectStep(2, '转化漏斗');
    await click('上一步');
    expectStep(1, '转化漏斗');
    expect(consoleApi.runFunnel).toHaveBeenCalledTimes(1);
  });

  it('remembers completion across reloads and restarts from the overview', async () => {
    await open('alice');
    await click('分析入门');
    await click('沿用当前步骤');
    await click('查看用户旅程');
    await click('完成引导');
    expect(intro()).toBeNull();
    expect(control('用户旅程').getAttribute('aria-current')).toBe('page');
    await open('alice');
    await click('漏斗与旅程');
    expect(intro()).toBeNull();
    await click('总览');
    await click('分析入门');
    expectStep(1, '转化漏斗');
  });

  it('keeps skips separate for local mode and each signed-in user', async () => {
    for (const user of [undefined, 'alice', 'bob']) {
      await open(user);
      await click('漏斗与旅程');
      expectStep(1, '转化漏斗');
      await click('跳过引导');
      expect(intro()).toBeNull();
      await open(user);
      await click('漏斗与旅程');
      expect(intro()).toBeNull();
    }
  });

  it('can restart from the journey instructions and restores the current step when help closes', async () => {
    await open();
    await click('漏斗与旅程');
    await click('跳过引导');
    await click('用户旅程');
    await click('使用说明');
    await click('重新开始引导');
    expectStep(1, '转化漏斗');
    expect(control('使用说明').getAttribute('aria-expanded')).toBe('false');
    await click('沿用当前步骤');
    await click('使用说明');
    expect(intro()).toBeNull();
    await click('使用说明');
    expectStep(2, '转化漏斗');
  });

  it('retains dismissal within the page when storage is blocked', async () => {
    const deny = () => { throw new DOMException('Storage disabled', 'SecurityError'); };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(deny);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(deny);
    await open('alice');
    await click('漏斗与旅程');
    expectStep(1, '转化漏斗');
    await click('跳过引导');
    await click('总览');
    await click('漏斗与旅程');
    expect(intro()).toBeNull();
    await click('使用说明');
    await click('重新开始引导');
    expectStep(1, '转化漏斗');
  });
});
