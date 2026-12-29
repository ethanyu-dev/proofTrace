// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FunnelRequest, FunnelResult, SavedAnalysisRecord, SessionSummary } from '@prooftrace/protocol';
import { consoleApi } from '../src/api';
import { FunnelReport } from '../src/FunnelReport';
import {
  buildFunnelRequest,
  draftFromFunnelRequest,
  draftFromSavedAnalysis,
  dropCount,
  largestDrop,
  specFromFunnelDraft,
  validateDraft,
  type FunnelDraft,
} from '../src/funnel';

const sampleDraft: FunnelDraft = {
  days: 7,
  seconds: '1800',
  steps: [
    { label: '访问首页', event_type: '$pageview', url_path: '/' },
    { label: '浏览定价页', event_type: '$pageview', url_path: '/pricing' },
    { label: '选择套餐', event_type: 'custom', event_name: 'select_plan' },
    { label: '提交订单', event_type: 'custom', event_name: 'submit_order' },
    { label: '支付成功', event_type: 'custom', event_name: 'payment_succeeded' },
  ],
};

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

describe('funnel helper functions', () => {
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
            prop_filters: [
              { key: '', op: 'eq', value: '' },
              { key: 'api_path', op: 'contains', value: '/orders' },
            ],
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
      expect(validateDraft({ ...sampleDraft, seconds })).toBeTruthy();
    }
    for (const seconds of ['10', '2592000']) {
      expect(validateDraft({ ...sampleDraft, seconds })).toBe('');
    }
    expect(
      validateDraft({
        ...sampleDraft,
        steps: [{ event_type: '$pageview' }, { event_type: 'custom' }],
      })
    ).toContain('第 2 步');
    expect(
      validateDraft({
        ...sampleDraft,
        steps: [{ event_type: '$pageview', url_path_prefix: 'pricing' }],
      })
    ).toContain('路径前缀');
    expect(validateDraft({ ...sampleDraft, steps: Array(11).fill(sampleDraft.steps[0]) })).toBeTruthy();
    expect(validateDraft({ ...sampleDraft, steps: [] })).toBeTruthy();
    expect(validateDraft({ ...sampleDraft, steps: [{ event_type: '$pageview' }] })).toBe('');
  });

  it('selects the largest absolute drop and handles ties and zero denominators', () => {
    const req = buildFunnelRequest('p', sampleDraft, Date.now());
    expect(largestDrop(compute(req).steps)).toBe(4);
    expect(dropCount(compute(req).steps, 4)).toBe(13);
    expect(largestDrop(compute(req, [60, 30, 30, 0, 0]).steps)).toBe(1);
    expect(largestDrop(compute(req, [0, 0, 0, 0, 0]).steps)).toBe(0);
  });

  it('round-trips funnel drafts through request and saved analysis specs while stripping blank prop_filters', () => {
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
          prop_filters: [
            { key: '', op: 'eq', value: '' },
            { key: '  ', op: 'contains', value: 'ignored' },
            { key: ' biz_success ', op: 'eq', value: 'true' },
          ],
        },
      ],
    };

    const req = buildFunnelRequest('proj_demo', richDraft, 1_700_000_000_000);
    const backFromReq = draftFromFunnelRequest(req);
    expect(backFromReq.brand).toBe('novita');
    expect(backFromReq.steps[1].prop_filters).toEqual([
      { key: 'biz_success', op: 'eq', value: 'true' },
    ]);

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
    const decoded = draftFromSavedAnalysis(fakeSaved);
    expect(decoded?.steps[1].prop_filters).toEqual([
      { key: 'biz_success', op: 'eq', value: 'true' },
    ]);
  });
});

describe('FunnelReport (embedded inside AI Analytics)', () => {
  let host: HTMLDivElement;
  let root: Root;
  const links = {
    onAuthExpired: vi.fn(),
    onInspectActor: vi.fn(),
    onInspectSession: vi.fn(),
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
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

  it('renders funnel metrics, dropoff errors, and drills into dropped/converted step sessions', async () => {
    const req = buildFunnelRequest('proj_demo', sampleDraft, 1_700_000_000_000);
    const result = compute(req);
    await act(async () => {
      root.render(
        createElement(FunnelReport, {
          ...links,
          title: '结账核心转化',
          report: { draft: sampleDraft, request: req, result, version: 0 },
        })
      );
    });

    expect(host.textContent).toContain('结账核心转化');
    expect(host.textContent).toContain('API 502');
    expect(host.textContent).toContain('流失最多');

    const loadDroppedBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '查看精准流失会话'
    )!;
    await act(async () => {
      loadDroppedBtn.click();
    });

    expect(consoleApi.getFunnelStepSessions).toHaveBeenCalledWith(
      expect.objectContaining({ step_index: 5, outcome: 'dropped' })
    );
    expect(host.textContent).toContain('acct_drop');

    const actorBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('acct_drop')
    )!;
    await act(async () => {
      actorBtn.click();
    });
    expect(links.onInspectActor).toHaveBeenCalledWith('acct_drop');
  });
});
