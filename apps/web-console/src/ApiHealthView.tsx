import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import {
  ArrowUpRight,
  Check,
  Copy,
  RefreshCw,
  Search,
  Video,
  X,
} from 'lucide-react';
import type {
  ApiHealthDetailResult,
  ApiHealthEndpointRow,
  ApiHealthSortBy,
  ApiHealthSummary,
  ProjectConfig,
} from '@prooftrace/protocol';
import { ApiError, consoleApi } from './api';
import { formatDateTime, formatDuration } from './format';
import {
  formatHourBucketRange,
  formatLatencyTick,
  HourlyBarChart,
  type HourlyBarSeries,
} from './HourlyBarChart';
import { buildProjectSessionDetailPath } from './routes';

type ApiLatencyPoint = ApiHealthDetailResult['timeseries'][number];

const API_LATENCY_SERIES: readonly HourlyBarSeries<ApiLatencyPoint>[] = [
  {
    key: 'p95_ms',
    label: 'P95 延迟',
    getValue: (pt) => pt.p95_ms,
    colorVar: (pt) => (pt.errors > 0 ? '--ds-red-700' : '--ds-blue-700'),
    hoverColorVar: (pt) => (pt.errors > 0 ? '--ds-red-900' : '--ds-blue-900'),
  },
];

interface ApiHealthViewProps {
  project: ProjectConfig;
  onAuthExpired: (err: unknown) => void;
}

function buildTraceDeepLink(template: string | undefined, traceId: string): string | null {
  const cleanTpl = (template || '').trim();
  const cleanId = (traceId || '').trim();
  if (!cleanTpl || !cleanId || !/^https?:\/\//i.test(cleanTpl)) return null;
  if (cleanTpl.includes('{{trace_id}}')) {
    return cleanTpl.replaceAll('{{trace_id}}', encodeURIComponent(cleanId));
  }
  return `${cleanTpl}${cleanTpl.includes('?') ? '&' : '?'}trace_id=${encodeURIComponent(cleanId)}`;
}

export const ApiHealthView: React.FC<ApiHealthViewProps> = ({ project, onAuthExpired }) => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [hours, setHours] = useState(24 * 7);
  const [methodFilter, setMethodFilter] = useState('');
  const [brand, setBrand] = useState('');
  const [runtimeMode, setRuntimeMode] = useState('');
  const [release, setRelease] = useState('');
  const [moduleKey, setModuleKey] = useState('');
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<ApiHealthSortBy>('error_rate');

  const [summary, setSummary] = useState<ApiHealthSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const selectedMethod = searchParams.get('method')?.toUpperCase() || '';
  const selectedRoute = searchParams.get('route') || '';
  const [detail, setDetail] = useState<ApiHealthDetailResult | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [copiedTrace, setCopiedTrace] = useState('');

  const loadHealth = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await consoleApi.getApiHealth({
        projectId: project.id,
        hours,
        method: methodFilter || undefined,
        brand: brand.trim() || undefined,
        runtimeMode: runtimeMode || undefined,
        release: release.trim() || undefined,
        moduleKey: moduleKey.trim() || undefined,
        q: query.trim() || undefined,
        sort,
        limit: 50,
      });
      setSummary(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthExpired(err);
        return;
      }
      setError(err instanceof Error ? err.message : '加载 API 健康度失败');
    } finally {
      setLoading(false);
    }
  }, [project.id, hours, methodFilter, brand, runtimeMode, release, moduleKey, query, sort, onAuthExpired]);

  useEffect(() => {
    void loadHealth();
  }, [loadHealth]);

  useEffect(() => {
    if (!selectedMethod || !selectedRoute) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    void consoleApi
      .getApiHealthDetail({
        projectId: project.id,
        method: selectedMethod,
        route: selectedRoute,
        hours,
        brand: brand.trim() || undefined,
        runtimeMode: runtimeMode || undefined,
        release: release.trim() || undefined,
        moduleKey: moduleKey.trim() || undefined,
        sampleLimit: 25,
      })
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) {
          onAuthExpired(err);
        }
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [project.id, selectedMethod, selectedRoute, hours, brand, runtimeMode, release, moduleKey, onAuthExpired]);

  const selectEndpoint = (ep: ApiHealthEndpointRow) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('method', ep.method);
        next.set('route', ep.api_route);
        return next;
      },
      { replace: true }
    );
  };

  const closeDetail = () => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('method');
        next.delete('route');
        return next;
      },
      { replace: true }
    );
  };

  const applySearch = (e: React.FormEvent) => {
    e.preventDefault();
    setQuery(queryInput);
  };

  const copyTraceId = (id: string) => {
    void navigator.clipboard?.writeText(id);
    setCopiedTrace(id);
    window.setTimeout(() => setCopiedTrace((prev) => (prev === id ? '' : prev)), 1500);
  };

  const visibleDetailSeries = useMemo(
    () => (detail?.timeseries ?? []).slice(-36),
    [detail?.timeseries]
  );

  return (
    <div className="v-stability" data-testid="api-health-view">
      {/* Top KPI Strip */}
      <section className="v-kpi-grid">
        <div className="v-kpi-cell">
          <div className="v-kpi-label">估算请求量</div>
          <div className="v-kpi-value">
            {summary ? summary.total_weighted_requests.toLocaleString() : '—'}
          </div>
          <div className="v-kpi-sub">
            采样样本 {summary ? summary.total_raw_samples.toLocaleString() : 0} 条
          </div>
        </div>
        <div className="v-kpi-cell">
          <div className="v-kpi-label">综合异常率</div>
          <div
            className="v-kpi-value"
            style={{
              color:
                (summary?.overall_error_rate_pct ?? 0) >= 5 ? 'var(--ds-red-900)' : undefined,
            }}
          >
            {summary ? `${summary.overall_error_rate_pct}%` : '—'}
          </div>
          <div className="v-kpi-sub">HTTP 4xx/5xx/0 + 业务异常</div>
        </div>
        <div className="v-kpi-cell">
          <div className="v-kpi-label">HTTP 5xx 率</div>
          <div
            className="v-kpi-value"
            style={{
              color: (summary?.http_5xx_rate_pct ?? 0) >= 1 ? 'var(--ds-red-900)' : undefined,
            }}
          >
            {summary ? `${summary.http_5xx_rate_pct}%` : '—'}
          </div>
          <div className="v-kpi-sub">服务端故障占比</div>
        </div>
        <div className="v-kpi-cell">
          <div className="v-kpi-label">HTTP 200 业务异常率</div>
          <div
            className="v-kpi-value"
            style={{
              color: (summary?.biz_error_rate_pct ?? 0) >= 2 ? 'var(--ds-amber-900)' : undefined,
            }}
          >
            {summary ? `${summary.biz_error_rate_pct}%` : '—'}
          </div>
          <div className="v-kpi-sub">JSON 业务错误码拦截</div>
        </div>
        <div className="v-kpi-cell">
          <div className="v-kpi-label">全局 P95 延迟</div>
          <div className="v-kpi-value">
            {summary ? formatDuration(summary.global_p95_ms) : '—'}
          </div>
          <div className="v-kpi-sub">前端实测端到端耗时</div>
        </div>
      </section>

      {/* Endpoints Table Card */}
      <section className="g-card">
        <form className="v-stability-toolbar" onSubmit={applySearch}>
          <div style={{ position: 'relative', flex: '1 1 220px', maxWidth: 320 }}>
            <Search
              size={13}
              style={{
                position: 'absolute',
                left: 10,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--ds-gray-700)',
              }}
            />
            <input
              className="g-input geist-mono"
              style={{ paddingLeft: 30, width: '100%' }}
              placeholder="搜索归一化接口路由，如 /api/v1/orders/:id"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
            />
          </div>

          <select
            className="g-select"
            aria-label="时间范围"
            value={hours}
            onChange={(e) => setHours(Number(e.target.value))}
          >
            <option value={24}>最近 24 小时</option>
            <option value={24 * 7}>最近 7 天</option>
            <option value={24 * 30}>最近 30 天</option>
          </select>

          <select
            className="g-select"
            aria-label="HTTP 方法"
            value={methodFilter}
            onChange={(e) => setMethodFilter(e.target.value)}
          >
            <option value="">全部 Method</option>
            <option value="GET">GET</option>
            <option value="POST">POST</option>
            <option value="PUT">PUT</option>
            <option value="PATCH">PATCH</option>
            <option value="DELETE">DELETE</option>
          </select>

          <input
            className="g-input"
            style={{ width: 110 }}
            placeholder="品牌 brand"
            value={brand}
            onChange={(e) => setBrand(e.target.value)}
          />

          <select
            className="g-select"
            aria-label="运行模式"
            value={runtimeMode}
            onChange={(e) => setRuntimeMode(e.target.value)}
          >
            <option value="">全部模式</option>
            <option value="standalone">standalone</option>
            <option value="wujie">wujie</option>
          </select>

          <input
            className="g-input"
            style={{ width: 120 }}
            placeholder="模块"
            value={moduleKey}
            onChange={(e) => setModuleKey(e.target.value)}
          />

          <input
            className="g-input geist-mono"
            style={{ width: 110 }}
            placeholder="版本"
            value={release}
            onChange={(e) => setRelease(e.target.value)}
          />

          <select
            className="g-select"
            aria-label="排序维度"
            value={sort}
            onChange={(e) => setSort(e.target.value as ApiHealthSortBy)}
          >
            <option value="error_rate">按错误率</option>
            <option value="p95">按 P95 延迟</option>
            <option value="errors">按总错误数</option>
            <option value="biz_errors">按业务异常数</option>
            <option value="requests">按请求量</option>
          </select>

          <button type="submit" className="g-btn g-btn-sm">
            筛选
          </button>
          <button
            type="button"
            className="g-btn g-btn-sm"
            onClick={() => void loadHealth()}
            disabled={loading}
            aria-label="刷新 API 健康度"
          >
            <RefreshCw size={13} className={loading ? 'v-spin' : undefined} />
          </button>
        </form>

        {error && (
          <div className="v-callout v-callout-error" style={{ margin: 14 }}>
            <span>{error}</span>
            <button type="button" className="g-btn g-btn-sm" onClick={() => void loadHealth()}>
              重试
            </button>
          </div>
        )}

        {loading && !summary ? (
          <div className="v-empty" role="status">
            正在汇总接口健康与分位延迟...
          </div>
        ) : !summary || summary.endpoints.length === 0 ? (
          <div className="v-empty">
            当前时间窗内暂无接口监控记录。在 SDK 中开启 <code>network.healthSampleRate</code> 或{' '}
            <code>network.captureAll</code> 可同时收集健康请求基线以计算无偏错误率与 P95 延迟。
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="v-table">
              <thead>
                <tr>
                  <th>归一化接口路由</th>
                  <th style={{ textAlign: 'right' }}>请求量</th>
                  <th style={{ textAlign: 'right' }}>综合异常率</th>
                  <th>错误构成</th>
                  <th style={{ textAlign: 'right' }}>P50</th>
                  <th style={{ textAlign: 'right' }}>P95</th>
                  <th style={{ textAlign: 'right' }}>P99</th>
                </tr>
              </thead>
              <tbody>
                {summary.endpoints.map((ep) => {
                  const isActive =
                    selectedMethod === ep.method && selectedRoute === ep.api_route;
                  return (
                    <tr
                      key={`${ep.method}:${ep.api_route}`}
                      className="clickable"
                      style={isActive ? { background: 'var(--ds-blue-100)' } : undefined}
                      onClick={() => selectEndpoint(ep)}
                    >
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span className={`v-method-badge v-method-${ep.method} geist-mono`}>
                            {ep.method}
                          </span>
                          <span className="geist-mono" style={{ fontWeight: 500, fontSize: 12.5 }}>
                            {ep.api_route}
                          </span>
                        </div>
                        {(ep.top_modules.length > 0 || ep.top_brands.length > 0) && (
                          <div style={{ display: 'flex', gap: 5, marginTop: 4, paddingLeft: 56 }}>
                            {ep.top_modules.slice(0, 2).map((m) => (
                              <span key={m} className="g-badge g-badge-gray geist-mono">
                                {m}
                              </span>
                            ))}
                            {ep.top_brands.slice(0, 2).map((b) => (
                              <span key={b} className="g-badge g-badge-blue geist-mono">
                                {b}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="geist-mono" style={{ textAlign: 'right' }}>
                        {ep.weighted_requests.toLocaleString()}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <span
                          className={`g-badge geist-mono ${
                            ep.error_rate_pct >= 10
                              ? 'g-badge-red'
                              : ep.error_rate_pct > 0
                                ? 'g-badge-amber'
                                : 'g-badge-green'
                          }`}
                        >
                          {ep.error_rate_pct}%
                        </span>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {ep.http_5xx_count > 0 && (
                            <span className="g-badge g-badge-red geist-mono">
                              5xx: {ep.http_5xx_count}
                            </span>
                          )}
                          {ep.http_4xx_count > 0 && (
                            <span className="g-badge g-badge-amber geist-mono">
                              4xx: {ep.http_4xx_count}
                            </span>
                          )}
                          {ep.net_err_count > 0 && (
                            <span className="g-badge g-badge-red geist-mono">
                              Net: {ep.net_err_count}
                            </span>
                          )}
                          {ep.biz_err_count > 0 && (
                            <span className="g-badge g-badge-purple geist-mono">
                              Biz: {ep.biz_err_count}
                            </span>
                          )}
                          {ep.slow_count > 0 && (
                            <span className="g-badge g-badge-gray geist-mono">
                              Slow: {ep.slow_count}
                            </span>
                          )}
                          {ep.error_count === 0 && ep.slow_count === 0 && (
                            <span style={{ fontSize: 11.5, color: 'var(--ds-gray-700)' }}>健康</span>
                          )}
                        </div>
                      </td>
                      <td className="geist-mono" style={{ textAlign: 'right' }}>
                        {formatDuration(ep.p50_ms)}
                      </td>
                      <td
                        className="geist-mono"
                        style={{
                          textAlign: 'right',
                          fontWeight: 600,
                          color: ep.p95_ms >= 2000 ? 'var(--ds-amber-900)' : undefined,
                        }}
                      >
                        {formatDuration(ep.p95_ms)}
                      </td>
                      <td className="geist-mono" style={{ textAlign: 'right', color: 'var(--ds-gray-800)' }}>
                        {formatDuration(ep.p99_ms)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Endpoint Drill-down Detail Panel */}
      {selectedMethod && selectedRoute && (
        <section className="g-card v-api-drawer" data-testid="api-health-detail">
          <div className="v-card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className={`v-method-badge v-method-${selectedMethod} geist-mono`}>
                {selectedMethod}
              </span>
              <span className="v-card-title geist-mono">{selectedRoute}</span>
            </div>
            <button
              type="button"
              className="g-btn g-btn-sm g-btn-ghost"
              onClick={closeDetail}
              aria-label="关闭接口详情"
            >
              <X size={14} /> 关闭
            </button>
          </div>

          {detailLoading && !detail ? (
            <div className="v-empty" role="status">
              正在加载接口趋势与异常样本...
            </div>
          ) : !detail ? (
            <div className="v-empty">暂无接口明细。</div>
          ) : (
            <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {/* Status & Biz Error Breakdown Chips */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--ds-gray-900)' }}>
                  状态与业务错码分布：
                </span>
                {detail.status_breakdown.map((st) => (
                  <span
                    key={st.code}
                    className={`g-badge geist-mono ${
                      st.kind === 'http_5xx' || st.kind === 'network'
                        ? 'g-badge-red'
                        : st.kind === 'biz_error'
                          ? 'g-badge-purple'
                          : st.kind === 'http_4xx'
                            ? 'g-badge-amber'
                            : 'g-badge-green'
                    }`}
                  >
                    {st.code}: {st.count}
                  </span>
                ))}
              </div>

              {/* Hourly Latency & Error Bars */}
              {visibleDetailSeries.length > 0 && (
                <div>
                  <div className="v-chart-subhead">
                    <span style={{ fontSize: 12, fontWeight: 600 }}>
                      小时级 P95 延迟与异常趋势
                    </span>
                    <div className="v-chart-legend-static">
                      <span className="v-chart-legend-item">
                        <span className="g-dot g-dot-blue" aria-hidden="true" />
                        正常 P95
                      </span>
                      <span className="v-chart-legend-item">
                        <span className="g-dot g-dot-red" aria-hidden="true" />
                        含异常时段
                      </span>
                    </div>
                  </div>
                  <HourlyBarChart
                    buckets={visibleDetailSeries}
                    series={API_LATENCY_SERIES}
                    height={152}
                    ariaLabel={`接口小时级 P95 延迟与异常趋势柱状图，共 ${visibleDetailSeries.length} 个小时桶`}
                    testId="api-latency-chart"
                    tooltipTestId="api-latency-tooltip"
                    tooltipWidthEstimate={252}
                    tooltipHeightEstimate={132}
                    formatYAxisTick={formatLatencyTick}
                    renderTooltip={(pt) => (
                      <>
                        <div className="v-chart-tooltip-head">
                          <span className="v-chart-tooltip-time geist-mono">
                            {formatHourBucketRange(pt.bucket)}
                          </span>
                          <span className="v-chart-tooltip-total geist-mono">
                            请求 {Math.round(pt.weighted_requests).toLocaleString('en-US')}
                          </span>
                        </div>
                        <div className="v-chart-tooltip-rows">
                          <div className="v-chart-tooltip-row">
                            <span className="v-chart-tooltip-label">
                              <span
                                className={`g-dot ${pt.errors > 0 ? 'g-dot-red' : 'g-dot-blue'}`}
                                aria-hidden="true"
                              />
                              <span>P95 延迟</span>
                            </span>
                            <span className="v-chart-tooltip-val geist-mono">
                              {Math.round(pt.p95_ms).toLocaleString('en-US')}ms
                            </span>
                          </div>
                          <div className="v-chart-tooltip-row v-chart-tooltip-sub">
                            <span className="v-chart-tooltip-label">P50 / P99</span>
                            <span className="v-chart-tooltip-val geist-mono">
                              {Math.round(pt.p50_ms).toLocaleString('en-US')}ms /{' '}
                              {Math.round(pt.p99_ms).toLocaleString('en-US')}ms
                            </span>
                          </div>
                          <div className="v-chart-tooltip-row">
                            <span className="v-chart-tooltip-label">
                              <span className="g-dot g-dot-red" aria-hidden="true" />
                              <span>异常请求</span>
                            </span>
                            <span
                              className={`v-chart-tooltip-val geist-mono${
                                pt.errors > 0 ? ' is-error' : ''
                              }`}
                            >
                              {pt.errors.toLocaleString('en-US')}
                              {pt.biz_errors > 0 && (
                                <span className="v-chart-tooltip-note">
                                  {' '}
                                  (业务错 {pt.biz_errors.toLocaleString('en-US')})
                                </span>
                              )}
                            </span>
                          </div>
                        </div>
                      </>
                    )}
                  />
                </div>
              )}

              {/* Worst / Recent Error & Slow Samples with Trace Deep-Link + Replay */}
              <div>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: 8,
                  }}
                >
                  <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                    异常 / 慢请求代表样本 ({detail.samples.length})
                  </span>
                  {!project.trace_url_template && (
                    <span style={{ fontSize: 11.5, color: 'var(--ds-gray-700)' }}>
                      可在「项目设置」配置 Trace 链路外链模板，实现一键跳转后端 Jaeger / Tempo
                    </span>
                  )}
                </div>

                {detail.samples.length === 0 ? (
                  <div className="v-empty">暂无样本。</div>
                ) : (
                  <div style={{ overflowX: 'auto' }}>
                    <table className="v-table">
                      <thead>
                        <tr>
                          <th>时间 / 用户</th>
                          <th>实际路径</th>
                          <th>状态 / 错码</th>
                          <th style={{ textAlign: 'right' }}>耗时</th>
                          <th>Trace ID</th>
                          <th style={{ textAlign: 'right' }}>现场</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.samples.map((s) => {
                          const traceHref = buildTraceDeepLink(
                            project.trace_url_template,
                            s.trace_id
                          );
                          return (
                            <tr key={s.event_id}>
                              <td>
                                <div className="geist-mono" style={{ fontSize: 11.5 }}>
                                  {formatDateTime(s.event_time)}
                                </div>
                                <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                                  {s.resolved_actor_id.slice(0, 18)}
                                  {s.brand ? ` · ${s.brand}` : ''}
                                </div>
                              </td>
                              <td className="geist-mono" style={{ fontSize: 11.5, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {s.api_path}
                                {(s.biz_error_message || s.error_message) && (
                                  <div style={{ fontSize: 11, color: 'var(--ds-red-900)', marginTop: 2 }}>
                                    {(s.biz_error_message || s.error_message).slice(0, 90)}
                                  </div>
                                )}
                              </td>
                              <td>
                                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                                  <span
                                    className={`g-badge geist-mono ${
                                      s.http_status >= 500 || s.http_status === 0
                                        ? 'g-badge-red'
                                        : s.http_status >= 400
                                          ? 'g-badge-amber'
                                          : 'g-badge-green'
                                    }`}
                                  >
                                    HTTP {s.http_status}
                                  </span>
                                  {s.biz_error_code && (
                                    <span className="g-badge g-badge-purple geist-mono">
                                      biz:{s.biz_error_code}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="geist-mono" style={{ textAlign: 'right', fontWeight: 600 }}>
                                {formatDuration(s.net_duration_ms)}
                              </td>
                              <td>
                                {s.trace_id ? (
                                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                    <button
                                      type="button"
                                      className="g-badge g-badge-blue geist-mono"
                                      style={{ border: 0, cursor: 'pointer' }}
                                      title={`复制 Trace ID: ${s.trace_id}`}
                                      onClick={() => copyTraceId(s.trace_id)}
                                    >
                                      {copiedTrace === s.trace_id ? (
                                        <Check size={10} />
                                      ) : (
                                        <Copy size={10} />
                                      )}
                                      {s.trace_id.slice(0, 12)}
                                    </button>
                                    {traceHref && (
                                      <a
                                        href={traceHref}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="g-btn g-btn-sm g-btn-ghost"
                                        title="在外部链路追踪系统中打开"
                                      >
                                        <ArrowUpRight size={12} />
                                      </a>
                                    )}
                                  </div>
                                ) : (
                                  <span style={{ color: 'var(--ds-gray-600)', fontSize: 11.5 }}>—</span>
                                )}
                              </td>
                              <td style={{ textAlign: 'right' }}>
                                <button
                                  type="button"
                                  className="g-btn g-btn-sm"
                                  onClick={() =>
                                    navigate(
                                      buildProjectSessionDetailPath(project.id, s.session_id, {
                                        tabId: s.tab_id,
                                        eventId: s.event_id,
                                        offsetMs:
                                          s.seek_replay_offset_ms >= 0
                                            ? s.seek_replay_offset_ms
                                            : undefined,
                                      })
                                    )
                                  }
                                >
                                  <Video size={12} /> {s.has_replay ? '回放' : '时间轴'}
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
};

export default ApiHealthView;
