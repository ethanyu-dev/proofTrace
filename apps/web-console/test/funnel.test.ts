// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FunnelRequest, FunnelResult, SavedAnalysisRecord, SessionSummary } from '@prooftrace/protocol';
import { consoleApi } from '../src/api';
import { FunnelView } from '../src/FunnelView';
import {
  buildFunnelRequest,
  decodeFunnelDraftParam,
  defaultFunnelDraft,
  draftFromSavedAnalysis,
  dropCount,
  encodeFunnelDraftParam,
  largestDrop,
  specFromFunnelDraft,
  validateDraft,
  type FunnelDraft,
} from '../src/funnel';

const draft: FunnelDraft = defaultFunnelDraft('proj_demo');

function compute(request: FunnelRequest, counts = [48, 39, 32, 25, 12]): FunnelResult {
  return {
    window_seconds: request.window_seconds,
    steps: request.steps.map((s, i) => ({
      step: i + 1,
      label: s.label || s.event_name || s.url_path || s.url_path_prefix || s.event_type,
      actors_reached: counts[i] ?? 0,
      conversion_from_start_pct: counts[0] ? ((counts[i] ?? 0) / counts[0]) * 100 : 0,
      conversion_from_prev_pct:
        i && counts[i - 1] ? ((counts[i] ?? 0) / counts[i - 1]) * 100 : 100,
      dropoff_errors:
        i === 3
          ? [
              {
                event_type: '$network',
                event_name: 'checkout',
                message: 'API 502',
                affected_actors: 8,
              },
            ]
          : [],
    })),
  };
}

describe('funnel configuration', () => {
  it('provides clean starter drafts without hardcoded business templates on non-demo projects', () => {
    const demoDraft = defaultFunnelDraft('proj_demo');
    expect(demoDraft.steps.length).toBe(5);
    expect(validateDraft(demoDraft)).toBe('');

    const prodDraft = defaultFunnelDraft('proj_real_app');
    expect(prodDraft.steps.map((s) => s.event_type)).toEqual(['$pageview', '$identify']);
    expect(validateDraft(prodDraft)).toBe('');
  });

  it('separates report period from conversion window, supports prefix/prop filters and global brand/runtime filters', () => {
    const request = buildFunnelRequest(
      'p',
      {
        days: 7,
        seconds: '1800',
        brand: ' novita ',
        runtime_mode: 'wujie',
        steps: [
          { event_type: '$pageview', url_path_prefix: ' /pricing ' },
          {
            event_type: 'custom',
            event_name: ' $api_action ',
            prop_filters: [{ key: 'api_path', op: 'contains', value: '/orders' }],
          },
          { event_type: '$identify' },
        ],
      },
      1_000_000_000
    );
    expect(request.to_ts_ms - request.from_ts_ms).toBe(604_800_000);
    expect(request.window_seconds).toBe(1800);
    expect(request.brand).toBe('novita');
    expect(request.runtime_mode).toBe('wujie');
    expect(request.steps).toEqual([
      { event_type: '$pageview', url_path_prefix: '/pricing' },
      {
        event_type: 'custom',
        event_name: '$api_action',
        prop_filters: [{ key: 'api_path', op: 'contains', value: '/orders' }],
      },
      { event_type: '$identify', label: '$identify' },
    ]);
  });

  it('validates event names, path prefixes, step limits and exact integer window bounds', () => {
    for (const seconds of ['', '9', '10.3', '2592001']) {
      expect(validateDraft({ ...draft, seconds })).toBeTruthy();
    }
    for (const seconds of ['10', '2592000']) {
      expect(validateDraft({ ...draft, seconds })).toBe('');
    }
    expect(
      validateDraft({ ...draft, steps: [{ event_type: '$pageview' }, { event_type: 'custom' }] })
    ).toContain('第 2 步');
    expect(
      validateDraft({ ...draft, steps: [{ event_type: '$pageview', url_path_prefix: 'pricing' }] })
    ).toContain('路径前缀');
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

  it('round-trips funnel drafts with prefix/props/brand through URL share tokens and saved analysis specs', () => {
    const richDraft: FunnelDraft = {
      days: 30,
      seconds: '3600',
      brand: 'novita',
      runtime_mode: 'standalone',
      steps: [
        { label: '定价区', event_type: '$pageview', url_path_prefix: '/pricing' },
        {
          label: '提交成功',
          event_type: 'custom',
          event_name: '$api_action',
          prop_filters: [{ key: 'biz_success', op: 'eq', value: 'true' }],
        },
      ],
    };
    const encoded = encodeFunnelDraftParam(richDraft);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    const decoded = decodeFunnelDraftParam(encoded);
    expect(decoded).toEqual(richDraft);

    const fakeSaved: SavedAnalysisRecord = {
      id: 'ana_1',
      project_id: 'proj_demo',
      name: '定价核心转化',
      description: '',
      kind: 'funnel',
      spec: specFromFunnelDraft(richDraft),
      source_thread_id: '',
      pinned: false,
      created_by: 'u1',
      created_by_name: 'Alice',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    expect(draftFromSavedAnalysis(fakeSaved)).toEqual(richDraft);

    expect(decodeFunnelDraftParam('')).toBeNull();
    expect(decodeFunnelDraftParam('not-valid-base64!!!')).toBeNull();

    // Blank placeholder prop_filters rows are stripped from both saved specs and share URLs
    const draftWithEmptyProp: FunnelDraft = {
      ...richDraft,
      steps: [
        {
          ...richDraft.steps[1],
          prop_filters: [
            { key: '', op: 'eq', value: '' },
            { key: '  ', op: 'contains', value: 'ignored' },
            { key: ' biz_success ', op: 'eq', value: 'true' },
          ],
        },
      ],
    };
    const cleanedSpec = specFromFunnelDraft(draftWithEmptyProp) as {
      steps: Array<{ prop_filters?: Array<{ key: string; op: string; value: string }> }>;
    };
    expect(cleanedSpec.steps[0].prop_filters).toEqual([
      { key: 'biz_success', op: 'eq', value: 'true' },
    ]);
    const roundTripped = decodeFunnelDraftParam(encodeFunnelDraftParam(draftWithEmptyProp));
    expect(roundTripped?.steps[0].prop_filters).toEqual([
      { key: 'biz_success', op: 'eq', value: 'true' },
    ]);
  });
});

describe('FunnelView', () => {
  let host: HTMLDivElement;
  let root: Root;
  const props = {
    projectId: 'proj_demo',
    schema: { project_id: 'proj_demo', events: [{ event_name: 'purchase', properties: [] }] },
    onOpenAgent: vi.fn(),
    onAuthExpired: vi.fn(),
    onInspectActor: vi.fn(),
    onInspectSession: vi.fn(),
  };
  const render = (refreshVersion = 0) =>
    act(async () => {
      root.render(createElement(FunnelView, { ...props, refreshVersion }));
    });
  const button = (name: string) =>
    Array.from(host.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === name || b.textContent?.trim() === name
    )!;
  const click = (name: string) =>
    act(async () => {
      button(name).click();
    });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    vi.spyOn(consoleApi, 'listSavedAnalyses').mockResolvedValue({ items: [] });
    vi.spyOn(consoleApi, 'createSavedAnalysis').mockImplementation(async (projectId, payload) => ({
      item: {
        id: 'ana_saved_1',
        project_id: projectId,
        name: payload.name,
        description: payload.description ?? '',
        kind: payload.kind,
        spec: payload.spec,
        source_thread_id: '',
        pinned: false,
        created_by: 'u1',
        created_by_name: 'Ops',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    }));
    vi.spyOn(consoleApi, 'deleteSavedAnalysis').mockResolvedValue({ deleted: true });
    vi.spyOn(consoleApi, 'runFunnel').mockImplementation(async (req) =>
      compute(req, [48, 39, 32, 25, 12, 4])
    );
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

  it('offers AI funnel shortcut instead of hardcoded templates and saves funnels to server control plane', async () => {
    await render();
    expect(host.textContent).not.toContain('业务模板');
    await click('AI 生成漏斗');
    expect(props.onOpenAgent).toHaveBeenCalledTimes(1);

    await click('保存到项目共享漏斗');
    const nameInput = host.querySelector<HTMLInputElement>(
      'input[placeholder="漏斗名称，如：支付核心路径"]'
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      setter?.call(nameInput, '支付核心路径');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('保存');
    expect(consoleApi.createSavedAnalysis).toHaveBeenCalledWith(
      'proj_demo',
      expect.objectContaining({ name: '支付核心路径', kind: 'funnel' })
    );
    expect(host.textContent).toContain('支付核心路径');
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

  it('shows errors on the correct transition and drills into accurate dropped/converted sessions', async () => {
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
  });

  it('distinguishes no entries from a failed run and keeps the last successful result', async () => {
    vi.mocked(consoleApi.runFunnel).mockImplementationOnce(async (req) =>
      compute(req, [0, 0, 0, 0, 0])
    );
    await render();
    expect(host.textContent).toContain('还没有用户进入漏斗');
    await click('运行分析');
    vi.mocked(consoleApi.runFunnel).mockRejectedValueOnce(new Error('offline'));
    await click('运行分析');
    expect(host.textContent).toContain('分析失败');
    expect(host.textContent).toContain('API 502');
  });
});
