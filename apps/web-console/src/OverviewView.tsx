import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, BookOpen, RefreshCw } from 'lucide-react';
import type { OverviewMetrics } from '@prooftrace/protocol';
import { consoleApi } from './api';

interface OverviewViewProps {
  projectId: string;
  refreshVersion?: number;
  onStartIntro: () => void;
  onSelectEvent: (eventName: string) => void;
  onSelectErrors: () => void;
  onSelectIssue?: (fingerprint: string) => void;
  onSelectApiHealth?: () => void;
  onAuthExpired: (err: unknown) => void;
  onLoadingChange?: (loading: boolean) => void;
}

export const OverviewView: React.FC<OverviewViewProps> = ({
  projectId,
  refreshVersion = 0,
  onStartIntro,
  onSelectEvent,
  onSelectErrors,
  onSelectIssue,
  onSelectApiHealth,
  onAuthExpired,
  onLoadingChange,
}) => {
  const [overview, setOverview] = useState<OverviewMetrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [localRefresh, setLocalRefresh] = useState(0);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    setOverview(null);
    setError(null);
  }, [projectId]);

  useEffect(() => {
    let active = true;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    onLoadingChange?.(true);

    void consoleApi
      .getOverview(projectId, 24)
      .then((ov) => {
        if (!active || seq !== reqSeqRef.current) return;
        setOverview(ov);
      })
      .catch((err) => {
        if (!active || seq !== reqSeqRef.current) return;
        onAuthExpired(err);
        setError(err instanceof Error ? err.message : '加载总览数据失败');
      })
      .finally(() => {
        if (!active || seq !== reqSeqRef.current) return;
        setLoading(false);
        onLoadingChange?.(false);
      });

    return () => {
      active = false;
      onLoadingChange?.(false);
    };
  }, [projectId, refreshVersion, localRefresh, onAuthExpired, onLoadingChange]);

  if (!overview) {
    if (error) {
      return (
        <section className="g-card">
          <div className="v-empty" role="alert">
            <div>加载总览指标失败：{error}</div>
            <button
              type="button"
              className="g-btn g-btn-sm"
              style={{ marginTop: 10 }}
              onClick={() => setLocalRefresh((n) => n + 1)}
            >
              重试
            </button>
          </div>
        </section>
      );
    }
    return loading ? (
      <section className="g-card">
        <div className="v-empty" role="status">正在加载总览指标...</div>
      </section>
    ) : null;
  }

  const maxCustomCount = Math.max(1, ...(overview.top_custom_events.map((e) => e.count) ?? [1]));
  const maxSeriesTotal = Math.max(
    1,
    ...(overview.timeseries.map((b) => b.pageviews + b.custom_events + b.errors) ?? [1])
  );

  return (
    <>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">Observability Overview</h1>
          <p className="v-page-subtitle">
            实时行为遥测、自定义业务事件、异常链路与 rrweb 会话回放健康度
          </p>
        </div>
        <div className="v-overview-actions">
          <span className="g-badge g-badge-green">
            <span className="g-dot g-dot-green" />
            Live · Last 24h
          </span>
          <button type="button" className="g-btn" onClick={onStartIntro}>
            <BookOpen size={14} />分析入门
          </button>
          <button
            type="button"
            className="g-btn g-btn-ghost v-icon-btn"
            onClick={() => setLocalRefresh((v) => v + 1)}
            disabled={loading}
            aria-label="刷新总览指标"
            title="刷新总览指标"
          >
            <RefreshCw size={14} className={loading ? 'v-spin' : undefined} />
          </button>
        </div>
      </div>

      {/* Connected Vercel-style 6-cell Metric Strip */}
      <section className="v-kpi-strip">
        <div className="v-kpi-cell">
          <div className="v-kpi-label">
            <span>独立用户 (归并)</span>
            <span className="g-dot g-dot-purple" />
          </div>
          <div className="v-kpi-value" data-testid="kpi-unique-actors">
            {overview.unique_actors}
          </div>
          <div className="v-kpi-sub">Identity stitched</div>
        </div>

        <div className="v-kpi-cell">
          <div className="v-kpi-label">
            <span>会话 / 含录像</span>
            <span className="g-dot g-dot-green" />
          </div>
          <div className="v-kpi-value" data-testid="kpi-sessions">
            {overview.total_sessions}{' '}
            <span style={{ fontSize: 14, fontWeight: 500, color: 'var(--ds-green-900)' }}>
              / {overview.sessions_with_replay} 录像
            </span>
          </div>
          <div className="v-kpi-sub">Session replay coverage</div>
        </div>

        <div className="v-kpi-cell">
          <div className="v-kpi-label">
            <span>页面浏览 (PV)</span>
            <span className="g-dot g-dot-gray" />
          </div>
          <div className="v-kpi-value" data-testid="kpi-pageviews">
            {overview.total_pageviews}
          </div>
          <div className="v-kpi-sub">SPA + full page loads</div>
        </div>

        <div className="v-kpi-cell">
          <div className="v-kpi-label">
            <span>自定义事件</span>
            <span className="g-dot g-dot-blue" />
          </div>
          <div className="v-kpi-value" data-testid="kpi-custom-events">
            {overview.total_custom_events}
          </div>
          <div className="v-kpi-sub">tracker.track() calls</div>
        </div>

        <div className="v-kpi-cell">
          <div className="v-kpi-label">
            <span>JS / API 异常</span>
            <span className="g-dot g-dot-red" />
          </div>
          <div className="v-kpi-value" data-testid="kpi-errors">
            <span style={{ color: overview.total_errors > 0 ? 'var(--ds-red-900)' : undefined }}>
              {overview.total_errors}
            </span>
            <span style={{ color: 'var(--ds-gray-600)', fontWeight: 400, margin: '0 4px' }}>/</span>
            <span style={{ color: overview.total_api_errors > 0 ? 'var(--ds-amber-900)' : undefined }}>
              {overview.total_api_errors}
            </span>
          </div>
          <div className="v-kpi-sub">Errors &amp; 4xx/5xx API</div>
        </div>

        <div className="v-kpi-cell">
          <div className="v-kpi-label">
            <span>平均活跃停留</span>
            <span className="g-dot g-dot-gray" />
          </div>
          <div className="v-kpi-value">
            {(overview.avg_active_duration_ms / 1000).toFixed(1)}s
          </div>
          <div className="v-kpi-sub">Active visible dwell</div>
        </div>
      </section>

      {/* Timeseries Activity Card */}
      {overview.timeseries.length > 0 && (
        <section className="g-card">
          <div className="v-card-head">
            <span className="v-card-title">事件吞吐分布 (Hourly Buckets)</span>
            <div style={{ display: 'flex', gap: 14, fontSize: 12, color: 'var(--ds-gray-900)' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <span className="g-dot g-dot-gray" /> PV
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <span className="g-dot g-dot-blue" /> Custom
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <span className="g-dot g-dot-red" /> Errors
              </span>
            </div>
          </div>
          <div className="v-card-body">
            <div className="v-chart-bars">
              {overview.timeseries.map((b) => {
                const total = b.pageviews + b.custom_events + b.errors;
                const heightPct = Math.max(8, Math.round((total / maxSeriesTotal) * 100));
                const pvPct = total > 0 ? (b.pageviews / total) * 100 : 0;
                const customPct = total > 0 ? (b.custom_events / total) * 100 : 0;
                const errPct = total > 0 ? (b.errors / total) * 100 : 0;
                return (
                  <div
                    key={b.bucket}
                    className="v-chart-col"
                    title={`${b.bucket}\nPV: ${b.pageviews} · Custom: ${b.custom_events} · Errors: ${b.errors}`}
                  >
                    <div className="v-chart-stack" style={{ height: `${heightPct}%` }}>
                      {pvPct > 0 && (
                        <div style={{ height: `${pvPct}%`, background: 'var(--ds-gray-600)' }} />
                      )}
                      {customPct > 0 && (
                        <div style={{ height: `${customPct}%`, background: 'var(--ds-blue-700)' }} />
                      )}
                      {errPct > 0 && (
                        <div style={{ height: `${errPct}%`, background: 'var(--ds-red-700)' }} />
                      )}
                    </div>
                    <span className="v-chart-label">{b.bucket.slice(11, 16)}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* Two-Column Breakdown */}
      <div className="v-grid-2">
        <section className="g-card">
          <div className="v-card-head">
            <span className="v-card-title">热门自定义事件</span>
            <span style={{ fontSize: 12, color: 'var(--ds-gray-700)' }}>点击查看关联会话</span>
          </div>
          <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {overview.top_custom_events.length === 0 ? (
              <div className="v-empty">暂无自定义事件，前往 Demo 站点点击交互后自动出现。</div>
            ) : (
              overview.top_custom_events.map((ev) => (
                <div
                  key={ev.event_name}
                  className="v-bar-row"
                  onClick={() => onSelectEvent(ev.event_name)}
                >
                  <div
                    className="v-bar-bg"
                    style={{ width: `${Math.max(6, (ev.count / maxCustomCount) * 100)}%` }}
                  />
                  <span className="geist-mono" style={{ fontSize: 13, fontWeight: 500 }}>
                    {ev.event_name}
                  </span>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 14,
                      fontSize: 12.5,
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                    }}
                  >
                    <span style={{ color: 'var(--ds-gray-900)' }}>{ev.unique_actors} 用户</span>
                    <span className="geist-mono" style={{ fontWeight: 600, minWidth: 28, textAlign: 'right' }}>
                      {ev.count}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        <section className="g-card">
          <div className="v-card-head">
            <span className="v-card-title">高频 JS 与 API 异常指纹</span>
            <span style={{ fontSize: 12, color: 'var(--ds-gray-700)' }}>按影响频次排序</span>
          </div>
          <div className="v-card-body" style={{ padding: 0 }}>
            {overview.top_errors.length === 0 ? (
              <div className="v-empty">当前时间窗口无异常报错。</div>
            ) : (
              <table className="v-table">
                <thead>
                  <tr>
                    <th>异常信息</th>
                    <th style={{ textAlign: 'right' }}>次数</th>
                    <th style={{ textAlign: 'right' }}>会话</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.top_errors.map((err) => (
                    <tr
                      key={err.error_fingerprint}
                      className="clickable"
                      onClick={() => {
                        if (err.error_fingerprint.startsWith('net_') && onSelectApiHealth) {
                          onSelectApiHealth();
                        } else if (onSelectIssue && err.error_fingerprint) {
                          onSelectIssue(err.error_fingerprint);
                        } else {
                          onSelectErrors();
                        }
                      }}
                    >
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <AlertCircle size={14} color="var(--ds-red-900)" style={{ flexShrink: 0 }} />
                          <span style={{ fontWeight: 500 }}>{err.error_message.slice(0, 68)}</span>
                        </div>
                        <div
                          className="geist-mono"
                          style={{
                            fontSize: 11,
                            color: 'var(--ds-gray-700)',
                            marginTop: 2,
                            paddingLeft: 22,
                          }}
                        >
                          {err.error_fingerprint}
                        </div>
                      </td>
                      <td className="geist-mono" style={{ textAlign: 'right', fontWeight: 600 }}>
                        {err.count}
                      </td>
                      <td
                        className="geist-mono"
                        style={{ textAlign: 'right', color: 'var(--ds-gray-900)' }}
                      >
                        {err.affected_sessions}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      </div>
    </>
  );
};

export default OverviewView;
