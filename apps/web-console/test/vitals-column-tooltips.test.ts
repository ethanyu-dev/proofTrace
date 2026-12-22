// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectConfig, WebVitalsSummaryResult } from '@prooftrace/protocol';
import { VitalsFrustrationView } from '../src/VitalsFrustrationView';
import { consoleApi } from '../src/api';

const PROJECT: ProjectConfig = {
  id: 'proj_vitals',
  name: 'Vitals Demo',
  environment: 'prod',
  visibility: 'team',
  public_api_key: 'pk_live_vitals_1234567890',
  owner_user_id: 'owner',
  owner_name: 'Owner',
  allowed_origins: ['*'],
  created_at: '2026-01-01T00:00:00.000Z',
  replay_mode: 'on_error',
  replay_sample_rate: 0,
  rate_limit_qps: 50,
  retention_days: 90,
};

const MOCK_VITALS: WebVitalsSummaryResult = {
  project_id: 'proj_vitals',
  from_ts_ms: 1_767_225_600_000,
  to_ts_ms: 1_767_830_400_000,
  metrics: [
    {
      metric: 'LCP',
      sample_count: 523,
      p50: 2350,
      p75: 4000,
      p90: 6200,
      p95: 8480,
      good_pct: 55.1,
      ni_pct: 25.0,
      poor_pct: 19.9,
      rating: 'needs-improvement',
    },
    {
      metric: 'INP',
      sample_count: 200,
      p50: 64,
      p75: 104,
      p90: 280,
      p95: 400,
      good_pct: 89.5,
      ni_pct: 8.5,
      poor_pct: 2.0,
      rating: 'good',
    },
    {
      metric: 'CLS',
      sample_count: 386,
      p50: 0.006,
      p75: 0.024,
      p90: 0.06,
      p95: 0.085,
      good_pct: 95.6,
      ni_pct: 3.1,
      poor_pct: 1.3,
      rating: 'good',
    },
    {
      metric: 'FCP',
      sample_count: 740,
      p50: 2000,
      p75: 3090,
      p90: 5500,
      p95: 7270,
      good_pct: 43.9,
      ni_pct: 30.1,
      poor_pct: 26.0,
      rating: 'poor',
    },
    {
      metric: 'TTFB',
      sample_count: 991,
      p50: 534,
      p75: 1540,
      p90: 3200,
      p95: 4630,
      good_pct: 61.8,
      ni_pct: 22.0,
      poor_pct: 16.2,
      rating: 'needs-improvement',
    },
  ],
  by_module: [
    {
      key: 'home',
      sample_count: 1880,
      lcp_p75: 5060,
      inp_p75: 432,
      cls_p75: 0.059,
      fcp_p75: 3070,
      ttfb_p75: 1540,
      poor_pct: 23.5,
    },
  ],
  by_release: [],
  by_brand: [],
  by_device: [],
};

async function flushRender(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('VitalsFrustrationView breakdown column tooltips', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);

    vi.spyOn(consoleApi, 'getWebVitalsSummary').mockResolvedValue(MOCK_VITALS);
    vi.spyOn(consoleApi, 'getRoutePerfSummary').mockResolvedValue({
      project_id: 'proj_vitals',
      from_ts_ms: 0,
      to_ts_ms: 0,
      routes: [],
      long_tasks_total: 0,
      long_task_scripts: [],
    });
    vi.spyOn(consoleApi, 'getFrustrationSummary').mockResolvedValue({
      project_id: 'proj_vitals',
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
  });

  it('renders ? help icons on the 6 metric columns and shows Chinese explanations on hover', async () => {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(VitalsFrustrationView, {
            project: PROJECT,
            onAuthExpired: vi.fn(),
          })
        )
      );
    });
    await flushRender();

    const table = host.querySelector('[data-testid="vitals-breakdown-table"]')!;
    expect(table).not.toBeNull();

    const headers = Array.from(table.querySelectorAll('thead th'));
    expect(headers).toHaveLength(8);
    // 维度 and 样本量 should not have help triggers
    expect(headers[0].querySelector('.v-help-trigger')).toBeNull();
    expect(headers[1].querySelector('.v-help-trigger')).toBeNull();

    const expectedColumns: Array<{
      key: string;
      label: string;
      expectedTitle: string;
      expectedSnippet: string;
    }> = [
      {
        key: 'lcp_p75',
        label: 'LCP P75',
        expectedTitle: '最大内容绘制（LCP · P75）',
        expectedSnippet: '良好 ≤ 2.5s',
      },
      {
        key: 'inp_p75',
        label: 'INP P75',
        expectedTitle: '交互响应延迟（INP · P75）',
        expectedSnippet: '良好 ≤ 200ms',
      },
      {
        key: 'cls_p75',
        label: 'CLS P75',
        expectedTitle: '累积布局偏移（CLS · P75）',
        expectedSnippet: '良好 ≤ 0.1',
      },
      {
        key: 'fcp_p75',
        label: 'FCP P75',
        expectedTitle: '首次内容绘制（FCP · P75）',
        expectedSnippet: '良好 ≤ 1.8s',
      },
      {
        key: 'ttfb_p75',
        label: 'TTFB P75',
        expectedTitle: '首字节耗时（TTFB · P75）',
        expectedSnippet: '良好 ≤ 800ms',
      },
      {
        key: 'poor_pct',
        label: '劣化占比',
        expectedTitle: '劣化样本占比（Poor 比例）',
        expectedSnippet: '告警 ≥ 20%',
      },
    ];

    for (const [idx, col] of expectedColumns.entries()) {
      const th = headers[idx + 2];
      const trigger = th.querySelector<HTMLButtonElement>(
        `[data-testid="vitals-col-${col.key}-trigger"]`
      )!;
      expect(trigger).not.toBeNull();
      expect(trigger.getAttribute('aria-label')).toBe(`查看 ${col.label} 指标说明`);
      // Trigger sits to the right of the column label span
      const wrap = th.querySelector('.v-th-help')!;
      expect(wrap.children[0].textContent).toBe(col.label);
      expect(wrap.children[1]).toBe(trigger);

      // Hover opens portal tooltip in document.body
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const tooltip = document.body.querySelector<HTMLElement>(
        `[data-testid="vitals-col-${col.key}-tooltip"]`
      )!;
      expect(tooltip).not.toBeNull();
      expect(tooltip.getAttribute('role')).toBe('tooltip');
      expect(trigger.getAttribute('aria-describedby')).toBe(tooltip.id);
      expect(tooltip.textContent).toContain(col.expectedTitle);
      expect(tooltip.textContent).toContain(col.expectedSnippet);

      // Mouse leave closes tooltip
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      });
      expect(
        document.body.querySelector(`[data-testid="vitals-col-${col.key}-tooltip"]`)
      ).toBeNull();
      expect(trigger.getAttribute('aria-describedby')).toBeNull();
    }
  });

  it('supports keyboard focus/Escape dismissal and clamps tooltip inside viewport edge', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true });

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(VitalsFrustrationView, {
            project: PROJECT,
            onAuthExpired: vi.fn(),
          })
        )
      );
    });
    await flushRender();

    const poorTrigger = host.querySelector<HTMLButtonElement>(
      '[data-testid="vitals-col-poor_pct-trigger"]'
    )!;
    // Simulate rightmost column near right edge of viewport
    vi.spyOn(poorTrigger, 'getBoundingClientRect').mockReturnValue({
      top: 220,
      bottom: 238,
      left: 960,
      right: 978,
      width: 18,
      height: 18,
      x: 960,
      y: 220,
      toJSON: () => ({}),
    });
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.getAttribute('role') === 'tooltip') {
        return {
          top: 0,
          bottom: 96,
          left: 0,
          right: 280,
          width: 280,
          height: 96,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      }
      return origGetRect.call(this);
    });

    await act(async () => {
      poorTrigger.focus();
    });

    const tooltip = document.body.querySelector<HTMLElement>(
      '[data-testid="vitals-col-poor_pct-tooltip"]'
    )!;
    expect(tooltip).not.toBeNull();
    expect(tooltip.getAttribute('data-placement')).toBe('top');
    // Clamped to 1000 - 280 - 12 = 708px so it never overflows right viewport edge
    expect(tooltip.style.left).toBe('708px');
    expect(tooltip.style.visibility).toBe('visible');

    // Escape closes tooltip
    await act(async () => {
      poorTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="vitals-col-poor_pct-tooltip"]')).toBeNull();
  });
});
