// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApiHealthDetailResult,
  ApiHealthSummary,
  ErrorIssueDetail,
  OverviewMetrics,
  ProjectConfig,
} from '@prooftrace/protocol';
import { consoleApi } from '../src/api';
import { ApiHealthView } from '../src/ApiHealthView';
import { ErrorIssueDetailView } from '../src/ErrorIssueDetailView';
import {
  computeTooltipAnchor,
  EventThroughputChart,
  formatCompactCount,
  formatHourAxisLabel,
  formatHourBucketRange,
  type ThroughputBucket,
} from '../src/EventThroughputChart';
import { formatLatencyTick } from '../src/HourlyBarChart';
import { OverviewView } from '../src/OverviewView';

const PROJECT: ProjectConfig = {
  id: 'proj_test',
  name: 'Chart Test Project',
  environment: 'prod',
  visibility: 'team',
  public_api_key: 'pk_live_test_1234567890',
  owner_user_id: 'owner',
  owner_name: 'Owner',
  allowed_origins: ['*'],
  created_at: '2026-01-01T00:00:00.000Z',
  replay_mode: 'on_error',
  replay_sample_rate: 0,
  rate_limit_qps: 50,
  retention_days: 90,
};

const SAMPLE_BUCKETS: ThroughputBucket[] = [
  {
    bucket: '2026-12-23T08:00:00Z',
    pageviews: 120,
    custom_events: 15,
    errors: 0,
  },
  {
    bucket: '2026-12-23T09:00:00Z',
    pageviews: 340,
    custom_events: 42,
    errors: 3,
  },
  {
    bucket: '2026-12-23T10:00:00Z',
    pageviews: 1250,
    custom_events: 88,
    errors: 12,
  },
];

function createStubCanvasContext(): CanvasRenderingContext2D {
  const noop = () => {};
  const ctx = {
    canvas: document.createElement('canvas'),
    save: noop,
    restore: noop,
    scale: noop,
    translate: noop,
    rotate: noop,
    transform: noop,
    setTransform: noop,
    resetTransform: noop,
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    bezierCurveTo: noop,
    quadraticCurveTo: noop,
    arc: noop,
    arcTo: noop,
    rect: noop,
    roundRect: noop,
    fill: noop,
    stroke: noop,
    clip: noop,
    setLineDash: noop,
    getLineDash: () => [],
    fillText: noop,
    strokeText: noop,
    measureText: (text: string) => ({ width: text.length * 6 } as TextMetrics),
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
    font: '12px sans-serif',
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
  };
  return ctx as unknown as CanvasRenderingContext2D;
}

function mockCanvas2dContext(): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    const stubCtx = createStubCanvasContext();
    Object.defineProperty(stubCtx, 'canvas', { value: this, configurable: true });
    return stubCtx;
  });
}

async function flushRender(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('HourlyBarChart & EventThroughputChart helpers', () => {
  it('formats compact counts and latency ticks for Y-axis scales', () => {
    expect(formatCompactCount(0)).toBe('0');
    expect(formatCompactCount(42)).toBe('42');
    expect(formatCompactCount(999)).toBe('999');
    expect(formatCompactCount(1200)).toBe('1.2k');
    expect(formatCompactCount(12_400)).toBe('12k');
    expect(formatCompactCount(1_500_000)).toBe('1.5M');
    expect(formatCompactCount(Number.NaN)).toBe('0');

    expect(formatLatencyTick(0)).toBe('0');
    expect(formatLatencyTick(240)).toBe('240ms');
    expect(formatLatencyTick(1250)).toBe('1.3s');
    expect(formatLatencyTick(12_000)).toBe('12s');
  });

  it('formats hour axis labels and ranges with safe fallback on invalid strings', () => {
    expect(formatHourAxisLabel('2026-12-23T09:00:00Z')).toMatch(/^\d{2}:00$/);
    expect(formatHourBucketRange('2026-12-23T09:00:00Z')).toMatch(
      /^\d{2}-\d{2} \d{2}:00 – \d{2}:00$/
    );
    expect(formatHourAxisLabel('invalid-bucket')).toBe('invalid-bucket');
    expect(formatHourBucketRange('invalid-bucket')).toBe('invalid-bucket');
  });

  it('positions hover tooltip to the right normally and flips to the left near the right edge', () => {
    const rightSide = computeTooltipAnchor({
      dataIndex: 1,
      caretX: 120,
      caretY: 60,
      chartWidth: 800,
      chartHeight: 176,
    });
    expect(rightSide.side).toBe('right');
    expect(rightSide.left).toBe(134);
    expect(rightSide.top).toBeGreaterThanOrEqual(8);

    const leftSide = computeTooltipAnchor({
      dataIndex: 23,
      caretX: 760,
      caretY: 160,
      chartWidth: 800,
      chartHeight: 176,
    });
    expect(leftSide.side).toBe('left');
    expect(leftSide.left).toBeLessThan(760);
    expect(leftSide.left + 224).toBeLessThanOrEqual(800);
    expect(leftSide.top).toBeGreaterThanOrEqual(8);
  });
});

describe('Chart.js hourly bar charts across Overview, ErrorIssueDetail, and ApiHealth', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
  });

  it('renders EventThroughputChart canvas, shows tooltip on hover, and hides on mouse leave', async () => {
    mockCanvas2dContext();

    await act(async () => {
      root.render(createElement(EventThroughputChart, { timeseries: SAMPLE_BUCKETS }));
    });

    const canvas = host.querySelector<HTMLCanvasElement>('canvas.v-chart-canvas')!;
    expect(canvas).not.toBeNull();

    const { Chart } = await import('chart.js');
    const chart = Chart.getChart(canvas);
    expect(chart).toBeDefined();
    expect(chart?.data.datasets).toHaveLength(3);
    expect(chart?.data.datasets.map((d) => d.label)).toEqual(['PV', 'Custom', 'Errors']);

    const externalHandler = chart?.options.plugins?.tooltip?.external;
    expect(typeof externalHandler).toBe('function');

    await act(async () => {
      externalHandler?.call(chart!.tooltip, {
        chart: Object.assign(chart!, { width: 800, height: 176 }),
        tooltip: {
          opacity: 1,
          caretX: 700,
          caretY: 50,
          dataPoints: [{ dataIndex: 2 }],
        } as never,
      });
    });

    const tooltip = host.querySelector<HTMLElement>('[data-testid="event-throughput-tooltip"]')!;
    expect(tooltip).not.toBeNull();
    expect(tooltip.getAttribute('role')).toBe('tooltip');
    expect(tooltip.getAttribute('data-side')).toBe('left');
    expect(tooltip.textContent).toContain(formatHourBucketRange('2026-12-23T10:00:00Z'));
    expect(tooltip.textContent).toContain('共 1,350');
    expect(tooltip.textContent).toContain('1,250');
    expect(tooltip.textContent).toContain('88');
    expect(tooltip.textContent).toContain('12');
    expect(tooltip.querySelector('.v-chart-tooltip-val.is-error')?.textContent).toBe('12');

    const wrap = host.querySelector<HTMLElement>('[data-testid="event-throughput-chart"]')!;
    await act(async () => {
      wrap.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="event-throughput-tooltip"]')).toBeNull();
  });

  it('toggles EventThroughputChart series visibility from legend buttons', async () => {
    mockCanvas2dContext();

    await act(async () => {
      root.render(createElement(EventThroughputChart, { timeseries: SAMPLE_BUCKETS }));
    });

    const canvas = host.querySelector<HTMLCanvasElement>('canvas.v-chart-canvas')!;
    const { Chart } = await import('chart.js');
    const chart = Chart.getChart(canvas)!;

    const pvBtn = host.querySelector<HTMLButtonElement>('[data-testid="throughput-legend-pageviews"]')!;
    const customBtn = host.querySelector<HTMLButtonElement>('[data-testid="throughput-legend-custom_events"]')!;
    const errBtn = host.querySelector<HTMLButtonElement>('[data-testid="throughput-legend-errors"]')!;

    expect(pvBtn.getAttribute('aria-pressed')).toBe('true');
    expect(chart.isDatasetVisible(0)).toBe(true);

    await act(async () => pvBtn.click());
    expect(pvBtn.getAttribute('aria-pressed')).toBe('false');
    expect(pvBtn.className).toContain('is-hidden');
    expect(chart.isDatasetVisible(0)).toBe(false);
    expect(chart.isDatasetVisible(1)).toBe(true);

    await act(async () => {
      customBtn.click();
      errBtn.click();
    });
    expect(host.textContent).toContain('已隐藏全部系列');

    await act(async () => errBtn.click());
    expect(host.textContent).not.toContain('已隐藏全部系列');
    expect(chart.isDatasetVisible(2)).toBe(true);
  });

  it('renders Chart.js trend bar chart with hover tooltip in ErrorIssueDetailView', async () => {
    mockCanvas2dContext();

    const mockDetail: ErrorIssueDetail = {
      project_id: PROJECT.id,
      from_ts_ms: 1_767_225_600_000,
      to_ts_ms: 1_767_312_000_000,
      issue: {
        project_id: PROJECT.id,
        fingerprint: 'err_fp_1',
        title: 'TypeError: Cannot read properties of undefined',
        event_name: '$error',
        culprit: 'checkout.ts:42',
        level: 'error',
        status: 'open',
        assignee_user_id: '',
        assignee_name: '',
        note: '',
        resolved_in_release: '',
        resolved_at: null,
        ignored_until: null,
        sample_session_id: 'sess_1',
        sample_event_id: 'ev_1',
        updated_at: '2026-12-23T10:00:00Z',
        occurrences: 27,
        affected_actors: 9,
        affected_sessions: 11,
        first_seen_at: '2026-12-23T08:00:00Z',
        last_seen_at: '2026-12-23T10:00:00Z',
        first_seen_release: '1.2.0',
        last_seen_release: '1.2.1',
        top_brands: [],
        top_runtime_modes: [],
        top_modules: [],
        sparkline: [],
      },
      timeseries: [
        { bucket: '2026-12-23T08:00:00Z', count: 5, affected_actors: 2 },
        { bucket: '2026-12-23T09:00:00Z', count: 14, affected_actors: 6 },
      ],
      breakdowns: {
        brand: [],
        runtime_mode: [],
        release_version: [],
        browser_name: [],
        module_key: [],
      },
      samples: [],
    };
    vi.spyOn(consoleApi, 'getErrorIssueDetail').mockResolvedValue(mockDetail);

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ErrorIssueDetailView, {
            project: PROJECT,
            fingerprint: 'err_fp_1',
            canEdit: false,
            authRequired: false,
            onAuthExpired: vi.fn(),
          })
        )
      );
    });
    await flushRender();

    const chartWrap = host.querySelector<HTMLElement>('[data-testid="error-trend-chart"]')!;
    expect(chartWrap).not.toBeNull();
    const canvas = chartWrap.querySelector<HTMLCanvasElement>('canvas.v-chart-canvas')!;
    const { Chart } = await import('chart.js');
    const chart = Chart.getChart(canvas)!;
    expect(chart).toBeDefined();
    expect(chart.data.datasets).toHaveLength(1);
    expect(chart.data.datasets[0].data).toEqual([5, 14]);

    const externalHandler = chart.options.plugins?.tooltip?.external;
    await act(async () => {
      externalHandler?.call(chart.tooltip, {
        chart: Object.assign(chart, { width: 640, height: 148 }),
        tooltip: {
          opacity: 1,
          caretX: 280,
          caretY: 44,
          dataPoints: [{ dataIndex: 1 }],
        } as never,
      });
    });

    const tooltip = host.querySelector<HTMLElement>('[data-testid="error-trend-tooltip"]')!;
    expect(tooltip).not.toBeNull();
    expect(tooltip.textContent).toContain(formatHourBucketRange('2026-12-23T09:00:00Z'));
    expect(tooltip.textContent).toContain('触发次数');
    expect(tooltip.textContent).toContain('14');
    expect(tooltip.textContent).toContain('影响用户');
    expect(tooltip.textContent).toContain('6');
  });

  it('renders Chart.js P95 latency chart with per-bar error coloring and tooltip in ApiHealthView', async () => {
    mockCanvas2dContext();

    const mockSummary: ApiHealthSummary = {
      project_id: PROJECT.id,
      from_ts_ms: 1_767_225_600_000,
      to_ts_ms: 1_767_312_000_000,
      total_weighted_requests: 1600,
      total_raw_samples: 1600,
      total_errors: 12,
      overall_error_rate_pct: 0.75,
      http_5xx_rate_pct: 0.31,
      biz_error_rate_pct: 0.19,
      global_p95_ms: 420,
      has_more: false,
      endpoints: [
        {
          method: 'POST',
          api_route: '/api/orders',
          weighted_requests: 1600,
          raw_samples: 1600,
          error_count: 12,
          http_4xx_count: 4,
          http_5xx_count: 5,
          net_err_count: 0,
          biz_err_count: 3,
          slow_count: 2,
          error_rate_pct: 0.75,
          http_5xx_rate_pct: 0.31,
          biz_error_rate_pct: 0.19,
          p50_ms: 110,
          p90_ms: 340,
          p95_ms: 420,
          p99_ms: 880,
          top_modules: ['orders'],
          top_brands: ['novita'],
        },
      ],
    };

    const mockDetail: ApiHealthDetailResult = {
      project_id: PROJECT.id,
      from_ts_ms: 1_767_225_600_000,
      to_ts_ms: 1_767_312_000_000,
      method: 'POST',
      api_route: '/api/orders',
      summary: mockSummary.endpoints[0],
      timeseries: [
        {
          bucket: '2026-12-23T08:00:00Z',
          weighted_requests: 640,
          errors: 0,
          biz_errors: 0,
          p50_ms: 95,
          p95_ms: 210,
          p99_ms: 340,
        },
        {
          bucket: '2026-12-23T09:00:00Z',
          weighted_requests: 960,
          errors: 12,
          biz_errors: 3,
          p50_ms: 140,
          p95_ms: 1250,
          p99_ms: 2400,
        },
      ],
      status_breakdown: [],
      samples: [],
    };

    vi.spyOn(consoleApi, 'getApiHealth').mockResolvedValue(mockSummary);
    vi.spyOn(consoleApi, 'getApiHealthDetail').mockResolvedValue(mockDetail);

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/projects/proj_test/stability/api?method=POST&route=%2Fapi%2Forders'] },
          createElement(ApiHealthView, {
            project: PROJECT,
            onAuthExpired: vi.fn(),
          })
        )
      );
    });
    await flushRender();

    const chartWrap = host.querySelector<HTMLElement>('[data-testid="api-latency-chart"]')!;
    expect(chartWrap).not.toBeNull();
    const canvas = chartWrap.querySelector<HTMLCanvasElement>('canvas.v-chart-canvas')!;
    const { Chart } = await import('chart.js');
    const chart = Chart.getChart(canvas)!;
    expect(chart).toBeDefined();
    expect(chart.data.datasets).toHaveLength(1);
    expect(chart.data.datasets[0].data).toEqual([210, 1250]);
    // Per-bar semantic color: blue for healthy bucket, red for error bucket
    const bgColors = chart.data.datasets[0].backgroundColor as string[];
    expect(bgColors).toHaveLength(2);
    expect(bgColors[0]).not.toBe(bgColors[1]);

    const externalHandler = chart.options.plugins?.tooltip?.external;
    await act(async () => {
      externalHandler?.call(chart.tooltip, {
        chart: Object.assign(chart, { width: 720, height: 152 }),
        tooltip: {
          opacity: 1,
          caretX: 620,
          caretY: 40,
          dataPoints: [{ dataIndex: 1 }],
        } as never,
      });
    });

    const tooltip = host.querySelector<HTMLElement>('[data-testid="api-latency-tooltip"]')!;
    expect(tooltip).not.toBeNull();
    expect(tooltip.getAttribute('data-side')).toBe('left');
    expect(tooltip.textContent).toContain(formatHourBucketRange('2026-12-23T09:00:00Z'));
    expect(tooltip.textContent).toContain('请求 960');
    expect(tooltip.textContent).toContain('1,250ms');
    expect(tooltip.textContent).toContain('140ms');
    expect(tooltip.textContent).toContain('2,400ms');
    expect(tooltip.textContent).toContain('12');
    expect(tooltip.textContent).toContain('业务错 3');
  });

  it('mounts safely in OverviewView even when canvas 2D context is unavailable', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    const mockOverview: OverviewMetrics = {
      total_events: 1858,
      total_pageviews: 1710,
      total_custom_events: 145,
      total_errors: 15,
      total_api_errors: 3,
      unique_actors: 42,
      total_sessions: 90,
      sessions_with_replay: 12,
      avg_active_duration_ms: 15_400,
      timeseries: SAMPLE_BUCKETS,
      top_custom_events: [],
      top_errors: [],
    };
    vi.spyOn(consoleApi, 'getOverview').mockResolvedValue(mockOverview);

    await act(async () => {
      root.render(
        createElement(OverviewView, {
          projectId: PROJECT.id,
          onStartIntro: vi.fn(),
          onSelectEvent: vi.fn(),
          onSelectErrors: vi.fn(),
          onAuthExpired: vi.fn(),
        })
      );
    });
    await flushRender();

    expect(host.querySelector('[data-testid="event-throughput-card"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="event-throughput-chart"]')).not.toBeNull();
    expect(host.textContent).toContain('事件吞吐分布 (Hourly Buckets)');
  });
});
