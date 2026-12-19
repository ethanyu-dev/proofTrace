// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FunnelRequest, FunnelResult, SessionSummary } from '@prooftrace/protocol';
import { consoleApi } from '../src/api';
import { FunnelView } from '../src/FunnelView';
import {
  buildFunnelRequest,
  decodeFunnelDraftParam,
  deleteSavedFunnel,
  dropCount,
  encodeFunnelDraftParam,
  largestDrop,
  loadSavedFunnels,
  saveNamedFunnel,
  templateDraft,
  templates,
  validateDraft,
  windows,
} from '../src/funnel';

const draft = { days: 7, seconds: '1800', steps: templates.checkout.steps };

function compute(request: FunnelRequest, counts = [48, 39, 32, 25, 12]): FunnelResult {
  return {
    window_seconds: request.window_seconds,
    steps: request.steps.map((s, i) => ({
      step: i + 1, label: s.label || s.event_name || s.url_path || s.event_type,
      actors_reached: counts[i],
      conversion_from_start_pct: counts[0] ? counts[i] / counts[0] * 100 : 0,
      conversion_from_prev_pct: i && counts[i - 1] ? counts[i] / counts[i - 1] * 100 : 100,
      dropoff_errors: i === 3 ? [{
        event_type: '$network', event_name: 'checkout', message: 'API 502', affected_actors: 8,
      }] : [],
    })),
  };
}

describe('funnel configuration', () => {
  it('provides valid ranges and ordered steps for every named business template', () => {
    for (const [id, template] of Object.entries(templates)) {
      const config = templateDraft(template);
      expect([1, 7, 30]).toContain(config.days);
      expect(windows.has(Number(config.seconds))).toBe(true);
      expect(Number(config.seconds)).toBeLessThanOrEqual(config.days * 86400);
      expect(config.steps.length).toBeGreaterThan(1);
      if (id !== 'action') expect(validateDraft(config)).toBe('');
    }
    expect(templates.invite.steps.map(s => s.event_name)).toEqual(['invite_link_opened', 'invite_accepted']);
    expect(templates.coupon.steps.map(s => s.event_name)).toEqual(['apply_coupon', 'submit_order', 'payment_succeeded']);
  });

  it('separates the report period from the conversion window and strips stale conditions', () => {
    const request = buildFunnelRequest('p', { ...draft, steps: [
      { event_type: '$pageview', url_path: ' /cart ', event_name: 'old' },
      { event_type: 'custom', event_name: ' order ', url_path: '/old' },
      { event_type: '$identify', event_name: 'old', url_path: '/old' },
    ] }, 1_000_000_000);
    expect(request.to_ts_ms - request.from_ts_ms).toBe(604_800_000);
    expect(request.window_seconds).toBe(1800);
    expect(request.steps).toEqual([
      { event_type: '$pageview', url_path: '/cart' },
      { event_type: 'custom', event_name: 'order' },
      { event_type: '$identify', label: '$identify' },
    ]);
  });

  it('validates event names, step limits and exact integer window bounds', () => {
    for (const seconds of ['', '9', '10.3', '2592001']) expect(validateDraft({ ...draft, seconds })).toBeTruthy();
    for (const seconds of ['10', '2592000']) expect(validateDraft({ ...draft, seconds })).toBe('');
    expect(validateDraft({ ...draft, steps: templates.action.steps })).toContain('第 2 步');
    expect(validateDraft({ ...draft, steps: Array(11).fill(draft.steps[0]) })).toBeTruthy();
    expect(validateDraft({ ...draft, steps: [] })).toBeTruthy();
    expect(validateDraft({ ...draft, steps: [{ event_type: '$pageview' }] })).toBe('');
  });

  it('selects the largest absolute drop and handles ties and zero denominators', () => {
    const req = buildFunnelRequest('p', draft, Date.now());
    expect(largestDrop(compute(req).steps)).toBe(4);
    expect(dropCount(compute(req).steps, 4)).toBe(13);
    expect(largestDrop(compute(req, [60, 30, 30, 0, 0]).steps)).toBe(1);
    expect(largestDrop(compute(req, [0, 0, 0, 0, 0]).steps)).toBe(0);
  });

  it('round-trips funnel drafts through URL-safe base64url share tokens and rejects invalid tokens', () => {
    const encoded = encodeFunnelDraftParam(draft);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    const decoded = decodeFunnelDraftParam(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded?.days).toBe(7);
    expect(decoded?.seconds).toBe('1800');
    expect(decoded?.steps.length).toBe(5);
    expect(decoded?.steps[0].label).toBe('访问首页');

    expect(decodeFunnelDraftParam('')).toBeNull();
    expect(decodeFunnelDraftParam('not-valid-base64!!!')).toBeNull();
  });

  it('persists, reloads, and deletes saved project funnels in localStorage', () => {
    window.localStorage.clear();
    const saved = saveNamedFunnel('proj_save_test', '核心支付路径', draft);
    expect(saved.length).toBe(1);
    expect(loadSavedFunnels('proj_save_test')[0].name).toBe('核心支付路径');
    const afterDel = deleteSavedFunnel('proj_save_test', saved[0].id);
    expect(afterDel.length).toBe(0);
  });
});

describe('FunnelView', () => {
  let host: HTMLDivElement;
  let root: Root;
  const props = {
    projectId: 'proj_demo',
    schema: { project_id: 'proj_demo', events: [{ event_name: 'purchase', properties: [] }] },
    onAuthExpired: vi.fn(), onInspectActor: vi.fn(), onInspectSession: vi.fn(),
  };
  const render = (refreshVersion = 0) => act(async () => {
    root.render(createElement(FunnelView, { ...props, refreshVersion }));
  });
  const button = (name: string) => Array.from(host.querySelectorAll('button'))
    .find(b => b.getAttribute('aria-label') === name || b.textContent?.trim() === name)!;
  const click = (name: string) => act(async () => { button(name).click(); });

  // jsdom has HTMLDialogElement but lacks the native top-layer methods.
  const needsDialog = !HTMLDialogElement.prototype.showModal;
  beforeAll(() => {
    if (needsDialog) Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) { this.open = true; },
      close(this: HTMLDialogElement) { this.open = false; },
    });
  });
  afterAll(() => {
    if (needsDialog) {
      Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
      Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
    }
  });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    vi.spyOn(consoleApi, 'runFunnel').mockImplementation(async req => compute(req, [48, 39, 32, 25, 12, 4]));
    vi.spyOn(consoleApi, 'getFunnelStepSessions').mockImplementation(async (req) => ({
      step_index: req.step_index,
      outcome: req.outcome,
      total_actors: req.outcome === 'dropped' ? 13 : 12,
      sessions: [
        {
          project_id: 'proj_demo',
          session_id: req.outcome === 'dropped' ? 's_drop_1' : 's_conv_1',
          resolved_actor_id: req.outcome === 'dropped' ? 'acct_drop' : 'acct_conv',
          entry_path: '/',
          exit_path: '/checkout',
          js_error_count: 0,
          api_error_count: req.outcome === 'dropped' ? 1 : 0,
          has_replay: true,
        } as SessionSummary,
      ],
    }));
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('preserves an unfinished draft on cancel and ignores other projects’ catalogs', async () => {
    await act(async () => root.render(createElement(FunnelView, {
      ...props, schema: { ...props.schema, project_id: 'other' },
    })));
    await click('添加步骤');
    await click('业务模板');
    await click('API 首次调用');
    const dialog = host.querySelector('dialog[open]')!;
    expect(dialog.textContent).toContain('暂时无法获取项目事件目录');
    expect(dialog.textContent).not.toContain('purchase');
    expect(dialog.querySelector('select')).toBeNull();
    await click('取消');
    expect(host.querySelector('dialog')).toBeNull();
    expect(host.textContent).toContain('第 6 步需要选择或填写事件名');
    expect(consoleApi.runFunnel).toHaveBeenCalledTimes(1);
  });

  it('maps project events in the preview and only runs the applied steps and window on submit', async () => {
    await render();
    await click('业务模板');
    await click('试用转付费');
    const dialog = host.querySelector('dialog')!;
    expect(dialog.textContent).toContain('已匹配 0 / 2');
    const select = dialog.querySelector<HTMLSelectElement>('[aria-label="为第 2 步选择项目事件"]')!;
    await act(async () => {
      select.value = 'purchase';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('邀请入组');
    await click('试用转付费');
    expect(dialog.textContent).toContain('已匹配 1 / 2');
    expect(templates.trial.steps[1].event_name).toBe('payment_succeeded');
    await click('使用模板');
    expect(host.textContent).toContain('项目未收录第 1 步');
    expect(host.textContent).toContain('条件已修改');
    expect(consoleApi.runFunnel).toHaveBeenCalledTimes(1);
    await click('核对事件');
    expect(host.querySelector<HTMLInputElement>('.fn-editor input')?.value).toBe('trial_started');
    await click('运行分析');
    expect(consoleApi.runFunnel).toHaveBeenCalledTimes(2);
    const submitted = vi.mocked(consoleApi.runFunnel).mock.calls[1][0];
    expect(submitted.window_seconds).toBe(2592000);
    expect(submitted.to_ts_ms - submitted.from_ts_ms).toBe(30 * 86400_000);
    expect(submitted.steps.map(s => s.event_name)).toEqual(['trial_started', 'purchase']);
  });

  it('takes an unfinished key-event template to the right editor and allows restoring the report', async () => {
    await render();
    await click('业务模板');
    await click('访问与关键事件');
    await click('使用模板');
    expect(host.querySelector('.fn-editor')).toBeTruthy();
    expect(button('运行分析').disabled).toBe(true);
    await click('purchase');
    expect(button('运行分析').disabled).toBe(false);
    await click('还原条件');
    expect(host.querySelectorAll('.fn-step')).toHaveLength(5);
    expect(consoleApi.runFunnel).toHaveBeenCalledTimes(1);
  });

  it('guides a first-time user from a template through a valid run before suggesting the journey', async () => {
    const onNavigate = vi.fn();
    const show = (step: 1 | 2) => act(async () => root.render(createElement(FunnelView, {
      ...props, intro: { step, onNavigate, onDismiss: vi.fn() },
    })));
    await show(1);
    await click('选择模板');
    await click('访问与关键事件');
    await click('使用模板');
    expect(onNavigate).toHaveBeenCalledWith(2);
    await show(2);
    expect(button('运行当前漏斗').disabled).toBe(true);
    expect(button('查看用户旅程')).toBeUndefined();
    await click('purchase');
    expect(button('运行当前漏斗').disabled).toBe(false);
    await click('运行当前漏斗');
    expect(consoleApi.runFunnel).toHaveBeenCalledTimes(2);
    expect(vi.mocked(consoleApi.runFunnel).mock.calls[1][0].steps[1].event_name).toBe('purchase');
    await click('查看用户旅程');
    expect(onNavigate).toHaveBeenLastCalledWith(3);
  });

  it('keeps the submitted snapshot while editing and runs only on submit', async () => {
    await render();
    await click('添加步骤');
    expect(button('运行分析').disabled).toBe(true);
    expect(host.textContent).toContain('条件已修改');
    await click('purchase');
    await click('上移步骤');
    await click('完成');
    expect(consoleApi.runFunnel).toHaveBeenCalledTimes(1);
    await click('运行分析');
    expect(consoleApi.runFunnel).toHaveBeenCalledTimes(2);
    const submitted = vi.mocked(consoleApi.runFunnel).mock.calls[1][0];
    expect(submitted.steps[4]).toEqual({ event_type: 'custom', event_name: 'purchase' });
    expect(host.textContent).not.toContain('条件已修改');
  });

  it('shows errors on the correct transition and drills into accurate dropped/converted sessions for any step type', async () => {
    await render();
    expect(host.textContent).toContain('提交订单 → 支付成功');
    expect(host.textContent).toContain('API 502');
    expect(host.textContent).toContain('流失 13 人');
    await click('查看精准流失会话');
    expect(consoleApi.getFunnelStepSessions).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: 'proj_demo',
        step_index: 5,
        outcome: 'dropped',
        limit: 15,
      })
    );
    await click('acct_drop');
    expect(props.onInspectActor).toHaveBeenCalledWith('acct_drop');

    // Switch to converted cohort on the same step
    await click('转化人群');
    expect(consoleApi.getFunnelStepSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        step_index: 5,
        outcome: 'converted',
      })
    );
    expect(host.textContent).toContain('acct_conv');

    await render(1);
    expect(host.textContent).not.toContain('acct_conv');

    // Step 2 (index 1, $pageview -> $pageview) also supports accurate drill-down now
    await act(async () => { host.querySelectorAll<HTMLButtonElement>('.fn-column')[1].click(); });
    expect(host.textContent).not.toContain('API 502');
    expect(button('查看精准流失会话')).toBeTruthy();
  });

  it('distinguishes no entries from a failed run and keeps the last successful result', async () => {
    vi.mocked(consoleApi.runFunnel).mockImplementationOnce(async req => compute(req, [0, 0, 0, 0, 0]));
    await render();
    expect(host.textContent).toContain('还没有用户进入漏斗');
    await click('运行分析');
    vi.mocked(consoleApi.runFunnel).mockRejectedValueOnce(new Error('offline'));
    await click('运行分析');
    expect(host.textContent).toContain('分析失败');
    expect(host.textContent).toContain('API 502');
  });
});
