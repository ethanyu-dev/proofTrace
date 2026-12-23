import React, { useCallback, useMemo, useState } from 'react';
import type { OverviewMetrics } from '@prooftrace/protocol';
import {
  computeTooltipAnchor,
  formatCompactCount,
  formatHourAxisLabel,
  formatHourBucketRange,
  HourlyBarChart,
  type HourlyBarSeries,
  type HoverTooltipState,
} from './HourlyBarChart';

export {
  computeTooltipAnchor,
  formatCompactCount,
  formatHourAxisLabel,
  formatHourBucketRange,
  type HoverTooltipState,
};

export type ThroughputBucket = OverviewMetrics['timeseries'][number];
export type ThroughputSeriesKey = 'pageviews' | 'custom_events' | 'errors';

export interface EventThroughputChartProps {
  timeseries: ThroughputBucket[];
}

interface SeriesMeta {
  key: ThroughputSeriesKey;
  label: string;
  dotClass: string;
  colorVar: string;
  hoverColorVar: string;
}

export const THROUGHPUT_SERIES: readonly SeriesMeta[] = [
  {
    key: 'pageviews',
    label: 'PV',
    dotClass: 'g-dot-gray',
    colorVar: '--ds-gray-600',
    hoverColorVar: '--ds-gray-900',
  },
  {
    key: 'custom_events',
    label: 'Custom',
    dotClass: 'g-dot-blue',
    colorVar: '--ds-blue-700',
    hoverColorVar: '--ds-blue-900',
  },
  {
    key: 'errors',
    label: 'Errors',
    dotClass: 'g-dot-red',
    colorVar: '--ds-red-700',
    hoverColorVar: '--ds-red-900',
  },
] as const;

export const EventThroughputChart: React.FC<EventThroughputChartProps> = ({ timeseries }) => {
  const [hiddenSeries, setHiddenSeries] = useState<Record<ThroughputSeriesKey, boolean>>({
    pageviews: false,
    custom_events: false,
    errors: false,
  });

  const toggleSeries = useCallback((key: ThroughputSeriesKey) => {
    setHiddenSeries((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const allHidden =
    hiddenSeries.pageviews && hiddenSeries.custom_events && hiddenSeries.errors;

  const chartSeries = useMemo<HourlyBarSeries<ThroughputBucket>[]>(
    () =>
      THROUGHPUT_SERIES.map((meta) => ({
        key: meta.key,
        label: meta.label,
        getValue: (b) => b[meta.key],
        colorVar: meta.colorVar,
        hoverColorVar: meta.hoverColorVar,
        hidden: hiddenSeries[meta.key],
      })),
    [hiddenSeries]
  );

  return (
    <section className="g-card" data-testid="event-throughput-card">
      <div className="v-card-head">
        <span className="v-card-title">事件吞吐分布 (Hourly Buckets)</span>
        <div
          className="v-chart-legend"
          role="group"
          aria-label="切换事件吞吐图例"
        >
          {THROUGHPUT_SERIES.map((series) => {
            const isHidden = hiddenSeries[series.key];
            return (
              <button
                key={series.key}
                type="button"
                className={`v-chart-legend-btn${isHidden ? ' is-hidden' : ''}`}
                aria-pressed={!isHidden}
                data-testid={`throughput-legend-${series.key}`}
                onClick={() => toggleSeries(series.key)}
              >
                <span className={`g-dot ${series.dotClass}`} aria-hidden="true" />
                <span>{series.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="v-card-body">
        <HourlyBarChart
          buckets={timeseries}
          series={chartSeries}
          stacked
          height={176}
          ariaLabel={`最近 ${timeseries.length} 个小时桶的事件吞吐分布柱状图`}
          testId="event-throughput-chart"
          tooltipTestId="event-throughput-tooltip"
          emptyOverlay={allHidden ? '已隐藏全部系列，点击右上角图例恢复显示' : undefined}
          renderTooltip={(bucket) => {
            const total = bucket.pageviews + bucket.custom_events + bucket.errors;
            return (
              <>
                <div className="v-chart-tooltip-head">
                  <span className="v-chart-tooltip-time geist-mono">
                    {formatHourBucketRange(bucket.bucket)}
                  </span>
                  <span className="v-chart-tooltip-total geist-mono">
                    共 {total.toLocaleString('en-US')}
                  </span>
                </div>
                <div className="v-chart-tooltip-rows">
                  {THROUGHPUT_SERIES.map((series) => {
                    const count = bucket[series.key];
                    const isHidden = hiddenSeries[series.key];
                    const isErrorHighlight = series.key === 'errors' && count > 0;
                    return (
                      <div
                        key={series.key}
                        className={`v-chart-tooltip-row${isHidden ? ' is-muted' : ''}`}
                      >
                        <span className="v-chart-tooltip-label">
                          <span className={`g-dot ${series.dotClass}`} aria-hidden="true" />
                          <span>{series.label}</span>
                        </span>
                        <span
                          className={`v-chart-tooltip-val geist-mono${
                            isErrorHighlight ? ' is-error' : ''
                          }`}
                        >
                          {count.toLocaleString('en-US')}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </>
            );
          }}
        />
      </div>
    </section>
  );
};

export default EventThroughputChart;
