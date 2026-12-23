import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  LinearScale,
  Tooltip,
  type ChartConfiguration,
  type Plugin,
  type ScriptableContext,
} from 'chart.js';

Chart.register(BarController, BarElement, CategoryScale, LinearScale, Tooltip);

export interface HourlyBarSeries<T> {
  key: string;
  label: string;
  getValue: (bucket: T) => number;
  /** CSS custom property name (e.g. "--ds-blue-700"), or per-bucket resolver */
  colorVar: string | ((bucket: T) => string);
  /** CSS custom property name for hover fill, or per-bucket resolver */
  hoverColorVar: string | ((bucket: T) => string);
  hidden?: boolean;
}

export interface HoverTooltipState {
  dataIndex: number;
  caretX: number;
  caretY: number;
  chartWidth: number;
  chartHeight: number;
}

export interface HourlyBarChartProps<T extends { bucket: string }> {
  buckets: T[];
  series: ReadonlyArray<HourlyBarSeries<T>>;
  stacked?: boolean;
  height?: number;
  ariaLabel: string;
  testId?: string;
  tooltipTestId?: string;
  tooltipWidthEstimate?: number;
  tooltipHeightEstimate?: number;
  formatYAxisTick?: (value: number) => string;
  emptyOverlay?: React.ReactNode;
  renderTooltip: (bucket: T, index: number) => React.ReactNode;
}

const CSS_VAR_FALLBACKS: Record<string, string> = {
  '--ds-gray-600': '#878787',
  '--ds-gray-700': '#8f8f8f',
  '--ds-gray-900': '#a1a1a1',
  '--ds-gray-alpha-100': 'rgba(255, 255, 255, 0.06)',
  '--ds-gray-alpha-200': 'rgba(255, 255, 255, 0.09)',
  '--ds-blue-700': '#0072f5',
  '--ds-blue-900': '#52a8ff',
  '--ds-red-700': '#e5484d',
  '--ds-red-900': '#ff6166',
  '--ds-purple-700': '#8e4ec6',
  '--ds-purple-900': '#bf7af0',
  '--ds-amber-700': '#ffb224',
  '--ds-amber-900': '#ff990a',
  '--ds-green-700': '#45a557',
  '--ds-green-900': '#62c073',
};

interface ChromePalette {
  grid: string;
  tickText: string;
  hoverBand: string;
}

function getRootStyle(): CSSStyleDeclaration | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  return window.getComputedStyle(document.documentElement);
}

function resolveColorVar(style: CSSStyleDeclaration | null, cssVar: string): string {
  const val = style?.getPropertyValue(cssVar)?.trim();
  if (val) return val;
  return CSS_VAR_FALLBACKS[cssVar] ?? '#878787';
}

function readChromePalette(style: CSSStyleDeclaration | null): ChromePalette {
  return {
    grid: resolveColorVar(style, '--ds-gray-alpha-200'),
    tickText: resolveColorVar(style, '--ds-gray-700'),
    hoverBand: resolveColorVar(style, '--ds-gray-alpha-100'),
  };
}

function resolveSeriesFill<T>(
  style: CSSStyleDeclaration | null,
  buckets: T[],
  resolver: string | ((bucket: T) => string)
): string | string[] {
  if (typeof resolver === 'string') {
    return resolveColorVar(style, resolver);
  }
  return buckets.map((b) => resolveColorVar(style, resolver(b)));
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Format an ISO hourly bucket string into a compact local HH:00 axis label.
 * Falls back to the raw slice if the string is not a valid timestamp.
 */
export function formatHourAxisLabel(bucket: string): string {
  const d = new Date(bucket);
  if (Number.isNaN(d.getTime())) {
    return bucket.length >= 16 ? bucket.slice(11, 16) : bucket;
  }
  return `${pad2(d.getHours())}:00`;
}

/**
 * Format an ISO hourly bucket string into a readable local date + 1-hour interval.
 * Example: "12-23 19:00 – 20:00"
 */
export function formatHourBucketRange(bucket: string): string {
  const start = new Date(bucket);
  if (Number.isNaN(start.getTime())) {
    return bucket;
  }
  const end = new Date(start.getTime() + 3_600_000);
  const mm = pad2(start.getMonth() + 1);
  const dd = pad2(start.getDate());
  const startHm = `${pad2(start.getHours())}:00`;
  const endHm = `${pad2(end.getHours())}:00`;
  return `${mm}-${dd} ${startHm} – ${endHm}`;
}

export function formatCompactCount(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    return `${m >= 10 ? Math.round(m) : Number(m.toFixed(1))}M`;
  }
  if (value >= 1_000) {
    const k = value / 1_000;
    return `${k >= 10 ? Math.round(k) : Number(k.toFixed(1))}k`;
  }
  return String(Math.round(value));
}

export function formatLatencyTick(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0';
  if (ms >= 1000) {
    const sec = ms / 1000;
    return `${sec >= 10 ? Math.round(sec) : Number(sec.toFixed(1))}s`;
  }
  return `${Math.round(ms)}ms`;
}

const DEFAULT_TOOLTIP_WIDTH = 224;
const DEFAULT_TOOLTIP_HEIGHT = 114;
const TOOLTIP_OFFSET_X = 14;
const TOOLTIP_EDGE_PADDING = 8;

export function computeTooltipAnchor(
  state: HoverTooltipState,
  tooltipWidth = DEFAULT_TOOLTIP_WIDTH,
  tooltipHeight = DEFAULT_TOOLTIP_HEIGHT
): { left: number; top: number; side: 'left' | 'right' } {
  const { caretX, caretY, chartWidth, chartHeight } = state;
  const placeLeft =
    caretX + TOOLTIP_OFFSET_X + tooltipWidth > chartWidth - TOOLTIP_EDGE_PADDING;
  const rawLeft = placeLeft
    ? caretX - TOOLTIP_OFFSET_X - tooltipWidth
    : caretX + TOOLTIP_OFFSET_X;
  const maxLeft = Math.max(
    TOOLTIP_EDGE_PADDING,
    chartWidth - tooltipWidth - TOOLTIP_EDGE_PADDING
  );
  const left = Math.min(Math.max(rawLeft, TOOLTIP_EDGE_PADDING), maxLeft);

  const clampedTop = Math.min(
    Math.max(caretY - 36, TOOLTIP_EDGE_PADDING),
    Math.max(TOOLTIP_EDGE_PADDING, chartHeight - tooltipHeight - TOOLTIP_EDGE_PADDING)
  );

  return { left, top: clampedTop, side: placeLeft ? 'left' : 'right' };
}

export function HourlyBarChart<T extends { bucket: string }>({
  buckets,
  series,
  stacked = false,
  height = 160,
  ariaLabel,
  testId,
  tooltipTestId,
  tooltipWidthEstimate = DEFAULT_TOOLTIP_WIDTH,
  tooltipHeightEstimate = DEFAULT_TOOLTIP_HEIGHT,
  formatYAxisTick = formatCompactCount,
  emptyOverlay,
  renderTooltip,
}: HourlyBarChartProps<T>): React.ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<Chart<'bar'> | null>(null);
  const skipFirstUpdateRef = useRef(true);
  const chromeRef = useRef<ChromePalette>(readChromePalette(getRootStyle()));

  const bucketsRef = useRef(buckets);
  bucketsRef.current = buckets;
  const seriesRef = useRef(series);
  seriesRef.current = series;
  const formatYTickRef = useRef(formatYAxisTick);
  formatYTickRef.current = formatYAxisTick;
  const stackedRef = useRef(stacked);
  stackedRef.current = stacked;

  const [tooltip, setTooltip] = useState<HoverTooltipState | null>(null);
  const [measuredTooltipSize, setMeasuredTooltipSize] = useState<{ width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = tooltipRef.current;
    if (!tooltip || !el) return;
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    if (width > 0 && height > 0) {
      setMeasuredTooltipSize((prev) =>
        prev && prev.width === width && prev.height === height ? prev : { width, height }
      );
    }
  }, [tooltip, buckets]);

  const handleMouseLeave = useCallback(() => {
    setTooltip(null);
    const chart = chartRef.current;
    if (!chart) return;
    const hasActive =
      (chart.tooltip?.getActiveElements()?.length ?? 0) > 0 ||
      chart.getActiveElements().length > 0;
    if (hasActive) {
      chart.setActiveElements([]);
      chart.tooltip?.setActiveElements([], { x: 0, y: 0 });
      chart.update('none');
    }
  }, []);

  const labels = useMemo(() => buckets.map((b) => formatHourAxisLabel(b.bucket)), [buckets]);

  const buildDatasets = useCallback(
    (
      curBuckets: T[],
      curSeries: ReadonlyArray<HourlyBarSeries<T>>,
      isStacked: boolean,
      style: CSSStyleDeclaration | null
    ) => {
      const visibleIndices = curSeries
        .map((s, idx) => (s.hidden ? -1 : idx))
        .filter((idx) => idx >= 0);

      return curSeries.map((s, seriesIdx) => ({
        label: s.label,
        data: curBuckets.map((b) => s.getValue(b)),
        hidden: Boolean(s.hidden),
        backgroundColor: resolveSeriesFill(style, curBuckets, s.colorVar),
        hoverBackgroundColor: resolveSeriesFill(style, curBuckets, s.hoverColorVar),
        borderWidth: 0,
        borderSkipped: false as const,
        borderRadius: (ctx: ScriptableContext<'bar'>) => {
          const bucket = curBuckets[ctx.dataIndex];
          if (!bucket || s.getValue(bucket) <= 0) return 0;
          if (!isStacked) {
            return { topLeft: 3, topRight: 3, bottomLeft: 0, bottomRight: 0 };
          }
          // Round only the top-most visible non-zero segment in the stack.
          let topVisibleIdx = -1;
          for (let i = visibleIndices.length - 1; i >= 0; i--) {
            const idx = visibleIndices[i];
            if (curSeries[idx].getValue(bucket) > 0) {
              topVisibleIdx = idx;
              break;
            }
          }
          if (topVisibleIdx === seriesIdx) {
            return { topLeft: 3, topRight: 3, bottomLeft: 0, bottomRight: 0 };
          }
          return 0;
        },
        maxBarThickness: 32,
        barPercentage: 0.72,
        categoryPercentage: 0.84,
      }));
    },
    []
  );

  const applyThemeColors = useCallback((chart: Chart<'bar'>) => {
    const style = getRootStyle();
    const nextChrome = readChromePalette(style);
    chromeRef.current = nextChrome;

    const curBuckets = bucketsRef.current;
    const curSeries = seriesRef.current;
    chart.data.datasets.forEach((ds, idx) => {
      const s = curSeries[idx];
      if (!s) return;
      ds.backgroundColor = resolveSeriesFill(style, curBuckets, s.colorVar);
      ds.hoverBackgroundColor = resolveSeriesFill(style, curBuckets, s.hoverColorVar);
    });

    const xScale = chart.options.scales?.x;
    if (xScale?.ticks) {
      xScale.ticks.color = nextChrome.tickText;
    }
    const yScale = chart.options.scales?.y;
    if (yScale?.ticks) {
      yScale.ticks.color = nextChrome.tickText;
    }
    if (yScale?.grid) {
      yScale.grid.color = nextChrome.grid;
    }

    chart.update('none');
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const style = getRootStyle();
    const chrome = readChromePalette(style);
    chromeRef.current = chrome;

    const columnHighlightPlugin: Plugin<'bar'> = {
      id: 'columnHighlight',
      beforeDatasetsDraw(chart) {
        const tooltipActive = chart.tooltip?.getActiveElements();
        const active =
          tooltipActive && tooltipActive.length > 0 ? tooltipActive : chart.getActiveElements();
        if (!active || active.length === 0) return;
        const dataIndex = active[0].index;
        const xScale = chart.scales.x;
        if (!xScale || !chart.chartArea) return;
        const { top, bottom, width } = chart.chartArea;
        const x = xScale.getPixelForValue(dataIndex);
        if (!Number.isFinite(x)) return;

        const tickCount = chart.data.labels?.length ?? 0;
        const step =
          tickCount > 1
            ? Math.abs(xScale.getPixelForValue(1) - xScale.getPixelForValue(0))
            : width;
        const bandWidth = Math.min(Math.max(step * 0.86, 18), 46);
        const rx = x - bandWidth / 2;
        const ry = top;
        const rh = bottom - top;

        const drawCtx = chart.ctx;
        drawCtx.save();
        drawCtx.fillStyle = chromeRef.current.hoverBand;
        if (typeof drawCtx.roundRect === 'function') {
          drawCtx.beginPath();
          drawCtx.roundRect(rx, ry, bandWidth, rh, 5);
          drawCtx.fill();
        } else {
          drawCtx.fillRect(rx, ry, bandWidth, rh);
        }
        drawCtx.restore();
      },
    };

    const config: ChartConfiguration<'bar'> = {
      type: 'bar',
      data: {
        labels,
        datasets: buildDatasets(bucketsRef.current, seriesRef.current, stackedRef.current, style),
      },
      options: {
        responsive: typeof ResizeObserver !== 'undefined',
        maintainAspectRatio: false,
        animation: {
          duration: 240,
        },
        interaction: {
          mode: 'index',
          intersect: false,
        },
        layout: {
          padding: {
            top: 6,
            right: 4,
            bottom: 0,
            left: 0,
          },
        },
        scales: {
          x: {
            stacked: stackedRef.current,
            border: { display: false },
            grid: { display: false },
            ticks: {
              color: chrome.tickText,
              font: {
                family:
                  '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                size: 10.5,
              },
              maxRotation: 0,
              autoSkip: true,
              autoSkipPadding: 10,
              padding: 4,
            },
          },
          y: {
            stacked: stackedRef.current,
            beginAtZero: true,
            border: { display: false },
            grid: {
              color: chrome.grid,
            },
            ticks: {
              color: chrome.tickText,
              precision: 0,
              maxTicksLimit: 4,
              padding: 8,
              font: {
                family:
                  '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                size: 10.5,
              },
              callback: (val) => {
                const num = typeof val === 'number' ? val : Number(val);
                return Number.isFinite(num) ? formatYTickRef.current(num) : '';
              },
            },
          },
        },
        plugins: {
          tooltip: {
            enabled: false,
            mode: 'index',
            intersect: false,
            external: ({ chart, tooltip: model }) => {
              if (model.opacity === 0 || !model.dataPoints || model.dataPoints.length === 0) {
                setTooltip((prev) => (prev === null ? prev : null));
                return;
              }
              const dataIndex = model.dataPoints[0].dataIndex;
              if (!bucketsRef.current[dataIndex]) {
                setTooltip((prev) => (prev === null ? prev : null));
                return;
              }
              const next: HoverTooltipState = {
                dataIndex,
                caretX: model.caretX,
                caretY: model.caretY,
                chartWidth: chart.width,
                chartHeight: chart.height,
              };
              setTooltip((prev) => {
                if (
                  prev &&
                  prev.dataIndex === next.dataIndex &&
                  Math.abs(prev.caretX - next.caretX) < 1 &&
                  Math.abs(prev.caretY - next.caretY) < 4
                ) {
                  return prev;
                }
                return next;
              });
            },
          },
        },
      },
      plugins: [columnHighlightPlugin],
    };

    const instance = new Chart(ctx, config);
    chartRef.current = instance;
    skipFirstUpdateRef.current = true;

    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      observer = new MutationObserver(() => {
        if (chartRef.current) {
          applyThemeColors(chartRef.current);
        }
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
    }

    return () => {
      observer?.disconnect();
      instance.destroy();
      chartRef.current = null;
    };
    // Chart instance is created once on mount and updated incrementally below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    if (skipFirstUpdateRef.current) {
      skipFirstUpdateRef.current = false;
      return;
    }
    const style = getRootStyle();
    const nextDatasets = buildDatasets(buckets, series, stacked, style);
    chart.data.labels = labels;
    const xScale = chart.options.scales?.x as { stacked?: boolean } | undefined;
    const yScale = chart.options.scales?.y as { stacked?: boolean } | undefined;
    if (xScale) xScale.stacked = stacked;
    if (yScale) yScale.stacked = stacked;
    if (chart.data.datasets.length === nextDatasets.length) {
      nextDatasets.forEach((nextDs, idx) => {
        const cur = chart.data.datasets[idx];
        cur.label = nextDs.label;
        cur.data = nextDs.data;
        cur.backgroundColor = nextDs.backgroundColor;
        cur.hoverBackgroundColor = nextDs.hoverBackgroundColor;
        cur.borderRadius = nextDs.borderRadius;
        chart.setDatasetVisibility(idx, !nextDs.hidden);
      });
    } else {
      chart.data.datasets = nextDatasets;
    }
    chart.update();
    setTooltip((prev) => (prev && buckets[prev.dataIndex] ? prev : null));
  }, [buckets, labels, series, stacked, buildDatasets]);

  const activeBucket = tooltip ? buckets[tooltip.dataIndex] ?? null : null;
  const effectiveTooltipWidth = measuredTooltipSize?.width ?? tooltipWidthEstimate;
  const effectiveTooltipHeight = measuredTooltipSize?.height ?? tooltipHeightEstimate;
  const tooltipPos = tooltip
    ? computeTooltipAnchor(tooltip, effectiveTooltipWidth, effectiveTooltipHeight)
    : null;

  return (
    <div
      className="v-chart-wrap"
      style={{ height }}
      data-testid={testId}
      onMouseLeave={handleMouseLeave}
    >
      <canvas
        ref={canvasRef}
        className="v-chart-canvas"
        role="img"
        aria-label={ariaLabel}
      />

      {emptyOverlay && (
        <div className="v-chart-empty-overlay" role="status">
          {emptyOverlay}
        </div>
      )}

      {activeBucket && tooltip && tooltipPos && (
        <div
          ref={tooltipRef}
          className="v-chart-tooltip"
          role="tooltip"
          data-testid={tooltipTestId}
          data-side={tooltipPos.side}
          style={{
            left: tooltipPos.left,
            top: tooltipPos.top,
          }}
        >
          {renderTooltip(activeBucket, tooltip.dataIndex)}
        </div>
      )}
    </div>
  );
}
