import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  Flame,
  Gauge,
  MousePointerClick,
  RefreshCw,
  Route as RouteIcon,
  Timer,
  Video,
} from 'lucide-react';
import type {
  FrustrationSummaryResult,
  ProjectConfig,
  RoutePerfSummaryResult,
  WebVitalMetricName,
  WebVitalRating,
  WebVitalsBreakdownRow,
  WebVitalsSummaryResult,
} from '@prooftrace/protocol';
import { ApiError, consoleApi } from './api';
import { formatDateTime } from './format';
import { HelpTooltip, type HelpTooltipThreshold } from './HelpTooltip';
import { buildProjectSessionDetailPath } from './routes';

interface VitalsFrustrationViewProps {
  project: ProjectConfig;
  onAuthExpired: (err: unknown) => void;
}

const VITAL_DESCRIPTIONS: Record<WebVitalMetricName, { label: string; unit: string; target: string }> = {
  LCP: { label: '最大内容绘制', unit: 'ms', target: '≤ 2500ms' },
  INP: { label: '交互响应延迟', unit: 'ms', target: '≤ 200ms' },
  CLS: { label: '累积布局偏移', unit: '', target: '≤ 0.1' },
  FCP: { label: '首次内容绘制', unit: 'ms', target: '≤ 1800ms' },
  TTFB: { label: '首字节耗时', unit: 'ms', target: '≤ 800ms' },
};

interface BreakdownColumnMeta {
  key: 'lcp_p75' | 'inp_p75' | 'cls_p75' | 'fcp_p75' | 'ttfb_p75' | 'poor_pct';
  label: string;
  tooltip: {
    title: string;
    description: string;
    thresholds: readonly HelpTooltipThreshold[];
  };
}

const BREAKDOWN_METRIC_COLUMNS: readonly BreakdownColumnMeta[] = [
  {
    key: 'lcp_p75',
    label: 'LCP P75',
    tooltip: {
      title: '最大内容绘制（LCP · P75）',
      description:
        '页面视口内最大可见内容（如主图、大段标题）完成渲染的耗时，反映首屏主内容加载速度；P75 表示 75% 用户的体验优于该值。',
      thresholds: [
        { label: '良好 ≤ 2.5s', tone: 'good' },
        { label: '待优化 2.5s–4.0s', tone: 'warn' },
        { label: '较差 > 4.0s', tone: 'poor' },
      ],
    },
  },
  {
    key: 'inp_p75',
    label: 'INP P75',
    tooltip: {
      title: '交互响应延迟（INP · P75）',
      description:
        '用户点击、输入等交互操作到浏览器完成下一帧视觉响应的延迟，反映页面交互流畅度；P75 表示 75% 用户的体验优于该值。',
      thresholds: [
        { label: '良好 ≤ 200ms', tone: 'good' },
        { label: '待优化 200ms–500ms', tone: 'warn' },
        { label: '较差 > 500ms', tone: 'poor' },
      ],
    },
  },
  {
    key: 'cls_p75',
    label: 'CLS P75',
    tooltip: {
      title: '累积布局偏移（CLS · P75）',
      description:
        '页面使用过程中可见元素发生意外位移的累积得分（无单位、越低越好），反映视觉稳定性；P75 表示 75% 用户的体验优于该值。',
      thresholds: [
        { label: '良好 ≤ 0.1', tone: 'good' },
        { label: '待优化 0.1–0.25', tone: 'warn' },
        { label: '较差 > 0.25', tone: 'poor' },
      ],
    },
  },
  {
    key: 'fcp_p75',
    label: 'FCP P75',
    tooltip: {
      title: '首次内容绘制（FCP · P75）',
      description:
        '页面开始加载到首次渲染出任意文本、图片或非空白画布的耗时，反映白屏结束速度；P75 表示 75% 用户的体验优于该值。',
      thresholds: [
        { label: '良好 ≤ 1.8s', tone: 'good' },
        { label: '待优化 1.8s–3.0s', tone: 'warn' },
        { label: '较差 > 3.0s', tone: 'poor' },
      ],
    },
  },
  {
    key: 'ttfb_p75',
    label: 'TTFB P75',
    tooltip: {
      title: '首字节耗时（TTFB · P75）',
      description:
        '浏览器发起请求到收到服务器返回第一个响应字节的耗时，反映网络与服务端响应速度；P75 表示 75% 用户的体验优于该值。',
      thresholds: [
        { label: '良好 ≤ 800ms', tone: 'good' },
        { label: '待优化 800ms–1.8s', tone: 'warn' },
        { label: '较差 > 1.8s', tone: 'poor' },
      ],
    },
  },
  {
    key: 'poor_pct',
    label: '劣化占比',
    tooltip: {
      title: '劣化样本占比（Poor 比例）',
      description:
        '该维度下全部 Web Vitals 采样中，评级为 Poor（较差）的样本所占百分比，数值越低越好。',
      thresholds: [
        { label: '正常 < 10%', tone: 'good' },
        { label: '偏高 10%–20%', tone: 'warn' },
        { label: '告警 ≥ 20%', tone: 'poor' },
      ],
    },
  },
];

function formatVitalValue(metric: WebVitalMetricName, value: number, sampleCount = 1): string {
  if (sampleCount === 0) return '—';
  if (metric === 'CLS') return value.toFixed(3);
  if (value >= 1000) return `${(value / 1000).toFixed(2)}s`;
  return `${Math.round(value)}ms`;
}

function ratingBadgeClass(rating: WebVitalRating): string {
  if (rating === 'good') return 'g-badge-green';
  if (rating === 'needs-improvement') return 'g-badge-amber';
  return 'g-badge-red';
}

function ratingLabel(rating: WebVitalRating): string {
  if (rating === 'good') return 'Good';
  if (rating === 'needs-improvement') return 'Needs Work';
  return 'Poor';
}

type BreakdownTab = 'by_module' | 'by_release' | 'by_brand' | 'by_device';

export const VitalsFrustrationView: React.FC<VitalsFrustrationViewProps> = ({
  project,
  onAuthExpired,
}) => {
  const navigate = useNavigate();
  const [hours, setHours] = useState(24 * 7);
  const [brand, setBrand] = useState('');
  const [runtimeMode, setRuntimeMode] = useState('');
  const [release, setRelease] = useState('');
  const [deviceType, setDeviceType] = useState('');
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('by_module');

  const [vitals, setVitals] = useState<WebVitalsSummaryResult | null>(null);
  const [routePerf, setRoutePerf] = useState<RoutePerfSummaryResult | null>(null);
  const [frustrations, setFrustrations] = useState<FrustrationSummaryResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const common = {
        projectId: project.id,
        hours,
        brand: brand.trim() || undefined,
        runtimeMode: runtimeMode || undefined,
        release: release.trim() || undefined,
      };
      const [vRes, rRes, fRes] = await Promise.all([
        consoleApi.getWebVitalsSummary({
          ...common,
          deviceType: deviceType || undefined,
        }),
        consoleApi.getRoutePerfSummary({
          ...common,
          deviceType: deviceType || undefined,
        }),
        consoleApi.getFrustrationSummary({
          ...common,
          limit: 30,
        }),
      ]);
      setVitals(vRes);
      setRoutePerf(rRes);
      setFrustrations(fRes);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthExpired(err);
        return;
      }
      setError(err instanceof Error ? err.message : '加载性能与体验数据失败');
    } finally {
      setLoading(false);
    }
  }, [project.id, hours, brand, runtimeMode, release, deviceType, onAuthExpired]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const breakdownRows: WebVitalsBreakdownRow[] = vitals ? vitals[breakdownTab] : [];

  return (
    <div className="v-stability" data-testid="vitals-frustration-view">
      {/* Filter Toolbar */}
      <section className="g-card">
        <div className="v-stability-toolbar" style={{ borderBottom: 0 }}>
          <select
            className="g-select"
            aria-label="性能时间窗口"
            value={hours}
            onChange={(e) => setHours(Number(e.target.value))}
          >
            <option value={24}>最近 24 小时</option>
            <option value={24 * 7}>最近 7 天</option>
            <option value={24 * 30}>最近 30 天</option>
          </select>

          <select
            className="g-select"
            aria-label="运行模式筛选"
            value={runtimeMode}
            onChange={(e) => setRuntimeMode(e.target.value)}
          >
            <option value="">全部运行模式</option>
            <option value="standalone">standalone</option>
            <option value="wujie">wujie</option>
            <option value="qiankun">qiankun</option>
          </select>

          <select
            className="g-select"
            aria-label="设备类型筛选"
            value={deviceType}
            onChange={(e) => setDeviceType(e.target.value)}
          >
            <option value="">全部设备</option>
            <option value="desktop">desktop</option>
            <option value="mobile">mobile</option>
            <option value="tablet">tablet</option>
          </select>

          <input
            type="text"
            className="g-input"
            style={{ width: 140 }}
            placeholder="品牌 (brand)"
            value={brand}
            onChange={(e) => setBrand(e.target.value)}
          />

          <input
            type="text"
            className="g-input"
            style={{ width: 140 }}
            placeholder="版本 (release)"
            value={release}
            onChange={(e) => setRelease(e.target.value)}
          />

          <button
            type="button"
            className="g-btn g-btn-sm"
            style={{ marginLeft: 'auto' }}
            disabled={loading}
            onClick={() => void loadAll()}
          >
            <RefreshCw size={12} /> 刷新
          </button>
        </div>
      </section>

      {error && (
        <div className="v-callout v-callout-error">
          <span>{error}</span>
          <button type="button" className="g-btn g-btn-sm" onClick={() => void loadAll()}>
            重试
          </button>
        </div>
      )}

      {/* Core Web Vitals 5-Card Strip */}
      <div className="v-vitals-grid">
        {(vitals?.metrics ?? []).map((m) => {
          const meta = VITAL_DESCRIPTIONS[m.metric];
          return (
            <section key={m.metric} className="g-card v-vital-card">
              <div className="v-vital-head">
                <div>
                  <span className="geist-mono" style={{ fontWeight: 700, fontSize: 13 }}>
                    {m.metric}
                  </span>
                  <span style={{ fontSize: 11.5, color: 'var(--ds-gray-700)', marginLeft: 6 }}>
                    {meta.label}
                  </span>
                </div>
                {m.sample_count > 0 ? (
                  <span className={`g-badge ${ratingBadgeClass(m.rating)}`}>
                    {ratingLabel(m.rating)}
                  </span>
                ) : (
                  <span className="g-badge g-badge-gray">无样本</span>
                )}
              </div>

              <div className="v-vital-value">
                {formatVitalValue(m.metric, m.p75, m.sample_count)}
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 500,
                    color: 'var(--ds-gray-700)',
                    marginLeft: 5,
                  }}
                >
                  P75
                </span>
              </div>

              <div className="v-vital-bar" title={`Good ${m.good_pct}% / NI ${m.ni_pct}% / Poor ${m.poor_pct}%`}>
                {m.good_pct > 0 && (
                  <div className="v-vital-bar-good" style={{ width: `${m.good_pct}%` }} />
                )}
                {m.ni_pct > 0 && (
                  <div className="v-vital-bar-ni" style={{ width: `${m.ni_pct}%` }} />
                )}
                {m.poor_pct > 0 && (
                  <div className="v-vital-bar-poor" style={{ width: `${m.poor_pct}%` }} />
                )}
              </div>

              <div className="v-vital-meta geist-mono">
                <span>
                  P50 {formatVitalValue(m.metric, m.p50, m.sample_count)} · P95{' '}
                  {formatVitalValue(m.metric, m.p95, m.sample_count)}
                </span>
                <span>{m.sample_count} 样本</span>
              </div>
              <div className="v-vital-meta" style={{ fontSize: 11 }}>
                <span>目标 {meta.target}</span>
                <span>良好 {m.good_pct}%</span>
              </div>
            </section>
          );
        })}
      </div>

      {/* Multi-Dimensional Web Vitals Breakdown */}
      <section className="g-card">
        <div className="v-card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Gauge size={15} />
            <span className="v-card-title">多维性能分布 (P75)</span>
          </div>
          <div className="v-stability-status-tabs">
            {(
              [
                ['by_module', '按模块'],
                ['by_release', '按版本'],
                ['by_brand', '按品牌'],
                ['by_device', '按设备'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`v-status-pill ${breakdownTab === key ? 'active' : ''}`}
                onClick={() => setBreakdownTab(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="v-card-body" style={{ padding: 0, overflowX: 'auto' }}>
          {breakdownRows.length === 0 ? (
            <div className="v-empty">
              {loading ? '正在加载 Web Vitals 样本...' : '当前时间窗口暂无 Web Vitals 采样数据。'}
            </div>
          ) : (
            <table className="v-table" data-testid="vitals-breakdown-table">
              <thead>
                <tr>
                  <th>维度</th>
                  <th style={{ textAlign: 'right' }}>样本量</th>
                  {BREAKDOWN_METRIC_COLUMNS.map((col) => (
                    <th key={col.key} style={{ textAlign: 'right' }}>
                      <span className="v-th-help">
                        <span>{col.label}</span>
                        <HelpTooltip
                          label={col.label}
                          title={col.tooltip.title}
                          description={col.tooltip.description}
                          thresholds={col.tooltip.thresholds}
                          testId={`vitals-col-${col.key}`}
                        />
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {breakdownRows.map((row) => (
                  <tr key={row.key}>
                    <td className="geist-mono" style={{ fontWeight: 500 }}>
                      {row.key}
                    </td>
                    <td className="geist-mono" style={{ textAlign: 'right' }}>
                      {row.sample_count}
                    </td>
                    <td className="geist-mono" style={{ textAlign: 'right' }}>
                      {row.lcp_p75 > 0 ? formatVitalValue('LCP', row.lcp_p75) : '—'}
                    </td>
                    <td className="geist-mono" style={{ textAlign: 'right' }}>
                      {row.inp_p75 > 0 ? formatVitalValue('INP', row.inp_p75) : '—'}
                    </td>
                    <td className="geist-mono" style={{ textAlign: 'right' }}>
                      {row.cls_p75 > 0 ? formatVitalValue('CLS', row.cls_p75) : '—'}
                    </td>
                    <td className="geist-mono" style={{ textAlign: 'right' }}>
                      {row.fcp_p75 > 0 ? formatVitalValue('FCP', row.fcp_p75) : '—'}
                    </td>
                    <td className="geist-mono" style={{ textAlign: 'right' }}>
                      {row.ttfb_p75 > 0 ? formatVitalValue('TTFB', row.ttfb_p75) : '—'}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <span
                        className={`g-badge geist-mono ${
                          row.poor_pct >= 20
                            ? 'g-badge-red'
                            : row.poor_pct >= 10
                              ? 'g-badge-amber'
                              : 'g-badge-green'
                        }`}
                      >
                        {row.poor_pct}%
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {/* SPA / Wujie Soft-Nav Route Perf & LoAF Long Tasks */}
      <div className="v-detail-grid">
        <section className="g-card">
          <div className="v-card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <RouteIcon size={15} />
              <span className="v-card-title">SPA / Wujie 软路由切换耗时 ($route_perf)</span>
            </div>
            <span className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-700)' }}>
              {routePerf?.routes.length ?? 0} 条路径
            </span>
          </div>
          <div className="v-card-body" style={{ padding: 0, overflowX: 'auto' }}>
            {!routePerf || routePerf.routes.length === 0 ? (
              <div className="v-empty">暂无软路由切换性能样本（SPA 切换或调用 tracker.markRouteReady() 后自动上报）。</div>
            ) : (
              <table className="v-table">
                <thead>
                  <tr>
                    <th>目标模块 / 来源</th>
                    <th>切换方式</th>
                    <th style={{ textAlign: 'right' }}>样本</th>
                    <th style={{ textAlign: 'right' }}>切换 P75 / P95</th>
                    <th style={{ textAlign: 'right' }}>接口稳定 P75</th>
                    <th style={{ textAlign: 'right' }}>阻塞 P75</th>
                  </tr>
                </thead>
                <tbody>
                  {routePerf.routes.map((r, idx) => (
                    <tr key={`${r.module_key}:${r.from_module_key}:${r.transition_type}:${idx}`}>
                      <td>
                        <div className="geist-mono" style={{ fontWeight: 500, fontSize: 12.5 }}>
                          {r.module_key}
                        </div>
                        {r.from_module_key && (
                          <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                            from {r.from_module_key}
                          </div>
                        )}
                      </td>
                      <td>
                        <span
                          className={`g-badge geist-mono ${
                            r.transition_type === 'wujie_subapp' ? 'g-badge-purple' : 'g-badge-gray'
                          }`}
                        >
                          {r.transition_type}
                        </span>
                      </td>
                      <td className="geist-mono" style={{ textAlign: 'right' }}>
                        {r.sample_count}
                      </td>
                      <td className="geist-mono" style={{ textAlign: 'right' }}>
                        {r.route_change_p75_ms}ms / {r.route_change_p95_ms}ms
                      </td>
                      <td className="geist-mono" style={{ textAlign: 'right' }}>
                        {r.api_settle_p75_ms}ms
                      </td>
                      <td className="geist-mono" style={{ textAlign: 'right' }}>
                        {r.total_blocking_p75_ms}ms ({r.avg_long_tasks} LT)
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>

        <section className="g-card">
          <div className="v-card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Timer size={15} />
              <span className="v-card-title">长任务 / LoAF 阻塞脚本</span>
            </div>
            <span className="g-badge g-badge-gray geist-mono">
              总计 {routePerf?.long_tasks_total ?? 0} 次
            </span>
          </div>
          <div className="v-card-body" style={{ padding: 0, overflowX: 'auto' }}>
            {!routePerf || routePerf.long_task_scripts.length === 0 ? (
              <div className="v-empty">当前窗口暂无主线程长任务 (&gt;50ms) 归因记录。</div>
            ) : (
              <table className="v-table">
                <thead>
                  <tr>
                    <th>脚本来源</th>
                    <th style={{ textAlign: 'right' }}>次数</th>
                    <th style={{ textAlign: 'right' }}>P95</th>
                    <th style={{ textAlign: 'right' }}>累计阻塞</th>
                  </tr>
                </thead>
                <tbody>
                  {routePerf.long_task_scripts.map((s) => (
                    <tr key={s.script_url}>
                      <td
                        className="geist-mono"
                        style={{
                          fontSize: 11.5,
                          maxWidth: 260,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={s.script_url}
                      >
                        {s.script_url}
                      </td>
                      <td className="geist-mono" style={{ textAlign: 'right' }}>
                        {s.count}
                      </td>
                      <td className="geist-mono" style={{ textAlign: 'right' }}>
                        {s.p95_ms}ms
                      </td>
                      <td className="geist-mono" style={{ textAlign: 'right', color: 'var(--ds-red-900)' }}>
                        {s.total_blocking_ms}ms
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      </div>

      {/* User Frustration Hotspots (Rage Click & Dead Click) */}
      <section className="g-card">
        <div className="v-card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Flame size={15} color="var(--ds-amber-900)" />
            <span className="v-card-title">交互挫败信号热点 (Rage Click / Dead Click)</span>
          </div>
          {frustrations && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <span className="g-badge g-badge-red geist-mono">
                <MousePointerClick size={11} /> Rage {frustrations.total_rage_clicks}
              </span>
              <span className="g-badge g-badge-amber geist-mono">
                Dead {frustrations.total_dead_clicks}
              </span>
              <span className="g-badge g-badge-gray geist-mono">
                影响 {frustrations.affected_sessions} 会话
              </span>
            </div>
          )}
        </div>
        <div className="v-card-body" style={{ padding: 0, overflowX: 'auto' }}>
          {!frustrations || frustrations.hotspots.length === 0 ? (
            <div className="v-empty">
              当前窗口未检测到 Rage Click（1 秒内连续狂点）或 Dead Click（点击无响应）热点。
            </div>
          ) : (
            <table className="v-table">
              <thead>
                <tr>
                  <th>类型</th>
                  <th>元素选择器 / 模块</th>
                  <th style={{ textAlign: 'right' }}>触发次数</th>
                  <th style={{ textAlign: 'right' }}>影响用户 / 会话</th>
                  <th>最近触发</th>
                  <th style={{ textAlign: 'right' }}>现场</th>
                </tr>
              </thead>
              <tbody>
                {frustrations.hotspots.map((h, idx) => (
                  <tr key={`${h.event_name}:${h.module_key}:${h.target_selector}:${idx}`}>
                    <td>
                      <span
                        className={`g-badge geist-mono ${
                          h.event_name === '$rage_click' ? 'g-badge-red' : 'g-badge-amber'
                        }`}
                      >
                        {h.event_name === '$rage_click' ? 'Rage Click' : 'Dead Click'}
                      </span>
                    </td>
                    <td>
                      <div className="geist-mono" style={{ fontSize: 12, fontWeight: 500 }}>
                        {h.target_selector}
                      </div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 3, alignItems: 'center' }}>
                        <span className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                          {h.module_key}
                        </span>
                        {h.top_brands.map((b) => (
                          <span key={b} className="g-badge g-badge-blue geist-mono">
                            {b}
                          </span>
                        ))}
                        {h.top_runtime_modes.map((rm) => (
                          <span key={rm} className="g-badge g-badge-purple geist-mono">
                            {rm}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="geist-mono" style={{ textAlign: 'right', fontWeight: 600 }}>
                      {h.count}
                    </td>
                    <td className="geist-mono" style={{ textAlign: 'right' }}>
                      {h.affected_actors} / {h.affected_sessions}
                    </td>
                    <td className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>
                      {formatDateTime(h.last_seen_at)}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="g-btn g-btn-sm"
                        onClick={() =>
                          navigate(
                            buildProjectSessionDetailPath(project.id, h.sample_session_id, {
                              tabId: h.sample_tab_id,
                              eventId: h.sample_event_id,
                              offsetMs:
                                h.sample_seek_replay_offset_ms >= 0
                                  ? h.sample_seek_replay_offset_ms
                                  : undefined,
                            })
                          )
                        }
                      >
                        <Video size={12} /> {h.sample_has_replay ? '回放现场' : '时间轴'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
};

export default VitalsFrustrationView;
