import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  EyeOff,
  RotateCcw,
  Save,
  Video,
} from 'lucide-react';
import type {
  DirectoryUser,
  ErrorIssueDetail,
  ErrorIssueLevel,
  ErrorIssueStatus,
  ProjectConfig,
  StabilityBreakdownItem,
} from '@prooftrace/protocol';
import { ApiError, consoleApi } from './api';
import { formatDateTime, formatTime } from './format';
import {
  formatHourBucketRange,
  HourlyBarChart,
  type HourlyBarSeries,
} from './HourlyBarChart';
import {
  buildProjectSessionDetailPath,
  buildProjectSessionsPath,
  buildProjectStabilityIssuesPath,
} from './routes';

type ErrorTrendPoint = ErrorIssueDetail['timeseries'][number];

const ERROR_TREND_SERIES: readonly HourlyBarSeries<ErrorTrendPoint>[] = [
  {
    key: 'count',
    label: '触发次数',
    getValue: (pt) => pt.count,
    colorVar: '--ds-red-700',
    hoverColorVar: '--ds-red-900',
  },
];

interface ErrorIssueDetailViewProps {
  project: ProjectConfig;
  fingerprint: string;
  canEdit: boolean;
  authRequired: boolean;
  onAuthExpired: (err: unknown) => void;
}

function BreakdownCard({ title, items }: { title: string; items: StabilityBreakdownItem[] }) {
  if (items.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ds-gray-900)' }}>{title}</div>
      <div className="v-breakdown-group">
        {items.slice(0, 6).map((item) => (
          <div key={item.value} className="v-breakdown-row">
            <div className="v-breakdown-row-head">
              <span className="geist-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {item.value}
              </span>
              <span className="geist-mono" style={{ color: 'var(--ds-gray-800)', flexShrink: 0 }}>
                {item.count} ({item.pct}%)
              </span>
            </div>
            <div className="v-breakdown-track">
              <div className="v-breakdown-fill" style={{ width: `${Math.max(4, item.pct)}%` }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export const ErrorIssueDetailView: React.FC<ErrorIssueDetailViewProps> = ({
  project,
  fingerprint,
  canEdit,
  authRequired,
  onAuthExpired,
}) => {
  const navigate = useNavigate();
  const [hours, setHours] = useState(24 * 7);
  const [detail, setDetail] = useState<ErrorIssueDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedSampleIdx, setSelectedSampleIdx] = useState(0);
  const [showRawStack, setShowRawStack] = useState(false);
  const [showMinifiedFrames, setShowMinifiedFrames] = useState(false);
  const [expandedCtxFrames, setExpandedCtxFrames] = useState<Record<number, boolean>>({});
  const [copiedFp, setCopiedFp] = useState(false);

  const [dirUsers, setDirUsers] = useState<DirectoryUser[]>([]);
  const [noteDraft, setNoteDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await consoleApi.getErrorIssueDetail(project.id, fingerprint, hours, 20);
      setDetail(res);
      setNoteDraft(res.issue.note || '');
      setSelectedSampleIdx(0);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthExpired(err);
        return;
      }
      setError(err instanceof Error ? err.message : '加载错误详情失败');
    } finally {
      setLoading(false);
    }
  }, [project.id, fingerprint, hours, onAuthExpired]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  useEffect(() => {
    if (!authRequired || !canEdit) return;
    void consoleApi
      .searchDirectory('')
      .then((res) => setDirUsers(res.users))
      .catch(() => {});
  }, [authRequired, canEdit]);

  const mutateIssue = async (patch: {
    status?: ErrorIssueStatus;
    level?: ErrorIssueLevel;
    assignee_user_id?: string | null;
    note?: string;
    resolved_in_release?: string;
  }) => {
    if (!canEdit || !detail) return;
    setSaving(true);
    setNotice('');
    try {
      const { issue: updated } = await consoleApi.updateErrorIssue(project.id, fingerprint, patch);
      setDetail((prev) => (prev ? { ...prev, issue: { ...prev.issue, ...updated } } : prev));
      setNotice('已保存变更');
      window.setTimeout(() => setNotice(''), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新错误状态失败');
    } finally {
      setSaving(false);
    }
  };

  const visibleTimeseries = useMemo(
    () => (detail?.timeseries ?? []).slice(-36),
    [detail?.timeseries]
  );

  if (loading && !detail) {
    return (
      <section className="g-card" aria-busy="true">
        <div className="v-empty" role="status">
          正在加载错误堆栈与影响分析...
        </div>
      </section>
    );
  }

  if (error && !detail) {
    return (
      <section className="g-card">
        <div className="v-callout v-callout-error" style={{ margin: 16 }}>
          <span>{error}</span>
          <button type="button" className="g-btn g-btn-sm" onClick={() => void loadDetail()}>
            重试
          </button>
        </div>
      </section>
    );
  }

  if (!detail) return null;

  const { issue, timeseries, breakdowns, samples } = detail;
  const activeSample = samples[selectedSampleIdx] ?? samples[0] ?? null;
  const hasSymbolicatedFrames = Boolean(
    activeSample?.frames.some((f) => f.symbolicated && f.orig_file)
  );
  const firstSymbolicatedIdx =
    activeSample?.frames.findIndex((f) => f.symbolicated && f.source_context) ?? -1;

  return (
    <div className="v-stability" data-testid="error-issue-detail-view">
      {/* Header Card */}
      <section className="g-card">
        <div className="v-card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <Link
              to={buildProjectStabilityIssuesPath(project.id)}
              className="g-btn g-btn-sm g-btn-ghost"
            >
              <ArrowLeft size={13} /> 返回列表
            </Link>
            <AlertCircle size={16} color="var(--ds-red-900)" style={{ flexShrink: 0 }} />
            <span
              className="v-card-title"
              style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              title={issue.title}
            >
              {issue.title}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="g-badge g-badge-gray geist-mono"
              style={{ border: 0, cursor: 'pointer' }}
              onClick={() => {
                void navigator.clipboard?.writeText(issue.fingerprint);
                setCopiedFp(true);
                window.setTimeout(() => setCopiedFp(false), 1500);
              }}
            >
              {copiedFp ? <Check size={10} /> : <Copy size={10} />}
              {issue.fingerprint}
            </button>

            <select
              className="g-select"
              aria-label="详情时间窗口"
              value={hours}
              onChange={(e) => setHours(Number(e.target.value))}
            >
              <option value={24}>最近 24 小时</option>
              <option value={24 * 7}>最近 7 天</option>
              <option value={24 * 30}>最近 30 天</option>
            </select>
          </div>
        </div>

        {/* Workflow Actions */}
        <div
          className="v-stability-toolbar"
          style={{ justifyContent: 'space-between', background: 'var(--ds-gray-100)' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span
              className={`g-badge ${
                issue.status === 'regressed'
                  ? 'g-badge-red'
                  : issue.status === 'resolved'
                    ? 'g-badge-green'
                    : issue.status === 'ignored'
                      ? 'g-badge-gray'
                      : 'g-badge-amber'
              }`}
            >
              {issue.status}
            </span>
            {issue.culprit && <span className="geist-mono" style={{ fontSize: 12 }}>{issue.culprit}</span>}
            {issue.first_seen_release && (
              <span className="g-badge g-badge-gray geist-mono">
                首次 v{issue.first_seen_release}
              </span>
            )}
            {issue.last_seen_release && (
              <span className="g-badge g-badge-blue geist-mono">
                最新 v{issue.last_seen_release}
              </span>
            )}
          </div>

          {canEdit && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {notice && (
                <span style={{ fontSize: 12, color: 'var(--ds-green-900)' }}>{notice}</span>
              )}
              {issue.status !== 'resolved' ? (
                <button
                  type="button"
                  className="g-btn g-btn-sm g-btn-primary"
                  disabled={saving}
                  onClick={() =>
                    void mutateIssue({
                      status: 'resolved',
                      resolved_in_release: issue.last_seen_release || '',
                    })
                  }
                >
                  <CheckCircle2 size={12} /> 标记已解决
                </button>
              ) : (
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  disabled={saving}
                  onClick={() => void mutateIssue({ status: 'open' })}
                >
                  <RotateCcw size={12} /> 重新打开
                </button>
              )}

              {issue.status !== 'ignored' && (
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  disabled={saving}
                  onClick={() => void mutateIssue({ status: 'ignored' })}
                >
                  <EyeOff size={12} /> 忽略
                </button>
              )}

              <select
                className="g-select"
                aria-label="严重级别"
                value={issue.level}
                disabled={saving}
                onChange={(e) => void mutateIssue({ level: e.target.value as ErrorIssueLevel })}
              >
                <option value="fatal">fatal</option>
                <option value="error">error</option>
                <option value="warning">warning</option>
              </select>

              {dirUsers.length > 0 && (
                <select
                  className="g-select"
                  aria-label="指派处理人"
                  value={issue.assignee_user_id}
                  disabled={saving}
                  onChange={(e) =>
                    void mutateIssue({ assignee_user_id: e.target.value || null })
                  }
                >
                  <option value="">未指派</option>
                  {dirUsers.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}
        </div>

        {/* KPI Strip */}
        <div className="v-kpi-grid" style={{ border: 0, borderRadius: 0 }}>
          <div className="v-kpi-cell">
            <div className="v-kpi-label">窗口触发次数</div>
            <div className="v-kpi-value">{issue.occurrences}</div>
            <div className="v-kpi-sub">{issue.event_name}</div>
          </div>
          <div className="v-kpi-cell">
            <div className="v-kpi-label">受影响用户</div>
            <div className="v-kpi-value">{issue.affected_actors}</div>
            <div className="v-kpi-sub">去重归并身份</div>
          </div>
          <div className="v-kpi-cell">
            <div className="v-kpi-label">受影响会话</div>
            <div className="v-kpi-value">{issue.affected_sessions}</div>
            <div className="v-kpi-sub">可跳转回放复现</div>
          </div>
          <div className="v-kpi-cell">
            <div className="v-kpi-label">首次 / 最近出现</div>
            <div className="v-kpi-value" style={{ fontSize: 15 }}>
              {formatDateTime(issue.last_seen_at)}
            </div>
            <div className="v-kpi-sub">首次 {formatDateTime(issue.first_seen_at)}</div>
          </div>
        </div>
      </section>

      <div className="v-detail-grid">
        {/* Left: Trend + Stack Frames + Breadcrumbs + Notes */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {visibleTimeseries.length > 0 && (
            <section className="g-card" data-testid="error-trend-card">
              <div className="v-card-head">
                <span className="v-card-title">发生趋势 (Hourly)</span>
                <span className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-700)' }}>
                  {timeseries.length} 个小时桶
                </span>
              </div>
              <div className="v-card-body">
                <HourlyBarChart
                  buckets={visibleTimeseries}
                  series={ERROR_TREND_SERIES}
                  height={148}
                  ariaLabel={`错误发生趋势柱状图，共 ${visibleTimeseries.length} 个小时桶`}
                  testId="error-trend-chart"
                  tooltipTestId="error-trend-tooltip"
                  tooltipWidthEstimate={218}
                  tooltipHeightEstimate={96}
                  renderTooltip={(pt) => (
                    <>
                      <div className="v-chart-tooltip-head">
                        <span className="v-chart-tooltip-time geist-mono">
                          {formatHourBucketRange(pt.bucket)}
                        </span>
                      </div>
                      <div className="v-chart-tooltip-rows">
                        <div className="v-chart-tooltip-row">
                          <span className="v-chart-tooltip-label">
                            <span className="g-dot g-dot-red" aria-hidden="true" />
                            <span>触发次数</span>
                          </span>
                          <span
                            className={`v-chart-tooltip-val geist-mono${
                              pt.count > 0 ? ' is-error' : ''
                            }`}
                          >
                            {pt.count.toLocaleString('en-US')}
                          </span>
                        </div>
                        <div className="v-chart-tooltip-row">
                          <span className="v-chart-tooltip-label">
                            <span className="g-dot g-dot-purple" aria-hidden="true" />
                            <span>影响用户</span>
                          </span>
                          <span className="v-chart-tooltip-val geist-mono">
                            {pt.affected_actors.toLocaleString('en-US')}
                          </span>
                        </div>
                      </div>
                    </>
                  )}
                />
              </div>
            </section>
          )}

          {/* Stack Trace Card */}
          <section className="g-card">
            <div className="v-card-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="v-card-title">异常堆栈 (Stack Trace)</span>
                {activeSample && (
                  <span className={`g-badge ${activeSample.handled ? 'g-badge-blue' : 'g-badge-red'}`}>
                    {activeSample.handled ? 'handled' : 'unhandled'}
                  </span>
                )}
                {hasSymbolicatedFrames && (
                  <span className="g-badge g-badge-green">SourceMap 已还原</span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {samples.length > 1 && (
                  <select
                    className="g-select"
                    aria-label="选择错误样本"
                    value={selectedSampleIdx}
                    onChange={(e) => {
                      setSelectedSampleIdx(Number(e.target.value));
                      setExpandedCtxFrames({});
                    }}
                  >
                    {samples.map((s, idx) => (
                      <option key={s.event_id} value={idx}>
                        样本 #{idx + 1} · {formatDateTime(s.event_time)}
                        {s.release_version ? ` (v${s.release_version})` : ''}
                      </option>
                    ))}
                  </select>
                )}
                {hasSymbolicatedFrames && !showRawStack && (
                  <button
                    type="button"
                    className="g-btn g-btn-sm"
                    onClick={() => setShowMinifiedFrames((v) => !v)}
                  >
                    {showMinifiedFrames ? '显示源码' : '查看压缩帧'}
                  </button>
                )}
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  onClick={() => setShowRawStack((v) => !v)}
                >
                  {showRawStack ? '结构化帧' : '原始堆栈'}
                </button>
              </div>
            </div>

            {!activeSample ? (
              <div className="v-empty">该时间窗口内暂无样本明细。</div>
            ) : (
              <div>
                <div
                  style={{
                    padding: '10px 14px',
                    borderBottom: '1px solid var(--ds-gray-200)',
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 8,
                    alignItems: 'center',
                    fontSize: 12,
                  }}
                >
                  <span className="geist-mono">{activeSample.url_path}</span>
                  {activeSample.brand && (
                    <span className="g-badge g-badge-blue geist-mono">{activeSample.brand}</span>
                  )}
                  {activeSample.runtime_mode && (
                    <span className="g-badge g-badge-purple geist-mono">
                      {activeSample.runtime_mode}
                    </span>
                  )}
                  {activeSample.browser_name && (
                    <span className="g-badge g-badge-gray">
                      {activeSample.browser_name} / {activeSample.os_name || activeSample.device_type}
                    </span>
                  )}
                  <button
                    type="button"
                    className="g-btn g-btn-sm"
                    style={{ marginLeft: 'auto' }}
                    onClick={() =>
                      navigate(
                        buildProjectSessionDetailPath(project.id, activeSample.session_id, {
                          tabId: activeSample.tab_id,
                          eventId: activeSample.event_id,
                          offsetMs:
                            activeSample.seek_replay_offset_ms >= 0
                              ? activeSample.seek_replay_offset_ms
                              : undefined,
                        })
                      )
                    }
                  >
                    <Video size={12} /> {activeSample.has_replay ? '直达回放现场' : '查看会话时间轴'}
                  </button>
                </div>

                {!showRawStack && activeSample.frames.length > 0 ? (
                  <div>
                    {activeSample.frames.map((frame, i) => {
                      const useOrig = Boolean(!showMinifiedFrames && frame.symbolicated && frame.orig_file);
                      const displayFn = useOrig ? frame.orig_fn || frame.fn || '<anonymous>' : frame.fn || '<anonymous>';
                      const displayFile = useOrig ? frame.orig_file! : frame.file;
                      const displayLine = useOrig ? (frame.orig_line ?? 0) : frame.line;
                      const displayCol = useOrig ? (frame.orig_col ?? 0) : frame.col;
                      const hasCtx = Boolean(useOrig && frame.source_context);
                      const isExpanded =
                        expandedCtxFrames[i] !== undefined
                          ? expandedCtxFrames[i]
                          : i === firstSymbolicatedIdx;
                      const startLineNo =
                        displayLine - (frame.source_context?.pre.length ?? 0);

                      return (
                        <div
                          key={`${frame.file}:${frame.line}:${frame.col}:${i}`}
                          className={`v-stack-frame ${frame.in_app ? 'in-app' : ''}`}
                        >
                          <div className="v-stack-frame-head">
                            <span className="geist-mono" style={{ fontWeight: 600 }}>
                              {displayFn}
                            </span>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              {useOrig && (
                                <span className="g-badge g-badge-green">SourceMap</span>
                              )}
                              {hasCtx && (
                                <button
                                  type="button"
                                  className="g-btn g-btn-sm g-btn-ghost"
                                  style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                                  onClick={() =>
                                    setExpandedCtxFrames((prev) => ({
                                      ...prev,
                                      [i]: !isExpanded,
                                    }))
                                  }
                                >
                                  {isExpanded ? '收起源码' : '展开源码'}
                                </button>
                              )}
                              <span
                                className={`g-badge ${frame.in_app ? 'g-badge-red' : 'g-badge-gray'}`}
                              >
                                {frame.in_app ? 'in-app' : 'vendor'}
                              </span>
                            </div>
                          </div>
                          <div className="v-stack-frame-file geist-mono">
                            {displayFile}
                            {displayLine > 0 ? `:${displayLine}:${displayCol}` : ''}
                          </div>
                          {useOrig && (
                            <div
                              className="geist-mono"
                              style={{ fontSize: 10.5, color: 'var(--ds-gray-600)' }}
                            >
                              minified: {frame.file}
                              {frame.line > 0 ? `:${frame.line}:${frame.col}` : ''}
                            </div>
                          )}
                          {hasCtx && isExpanded && frame.source_context && (
                            <div className="v-source-ctx geist-mono">
                              {frame.source_context.pre.map((codeLine, idx) => (
                                <div key={`pre-${idx}`} className="v-source-line">
                                  <span className="v-source-line-num">{startLineNo + idx}</span>
                                  <span>{codeLine}</span>
                                </div>
                              ))}
                              <div className="v-source-line crash">
                                <span className="v-source-line-num">{displayLine}</span>
                                <span>{frame.source_context.line}</span>
                              </div>
                              {frame.source_context.post.map((codeLine, idx) => (
                                <div key={`post-${idx}`} className="v-source-line">
                                  <span className="v-source-line-num">{displayLine + idx + 1}</span>
                                  <span>{codeLine}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <pre
                    className="geist-mono"
                    style={{
                      margin: 0,
                      padding: 14,
                      fontSize: 11.5,
                      lineHeight: 1.55,
                      overflowX: 'auto',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {activeSample.stack || activeSample.error_message || '(无堆栈文本)'}
                  </pre>
                )}

                {activeSample.component_stack && (
                  <div style={{ borderTop: '1px solid var(--ds-gray-200)', padding: 14 }}>
                    <div
                      style={{
                        fontSize: 11.5,
                        fontWeight: 600,
                        color: 'var(--ds-gray-900)',
                        marginBottom: 6,
                      }}
                    >
                      React Component Stack
                    </div>
                    <pre
                      className="geist-mono"
                      style={{
                        margin: 0,
                        fontSize: 11.5,
                        lineHeight: 1.5,
                        color: 'var(--ds-gray-900)',
                        whiteSpace: 'pre-wrap',
                      }}
                    >
                      {activeSample.component_stack}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Breadcrumbs Card */}
          {activeSample && activeSample.breadcrumbs.length > 0 && (
            <section className="g-card">
              <div className="v-card-head">
                <span className="v-card-title">
                  错误前操作轨迹 (Breadcrumbs · {activeSample.breadcrumbs.length})
                </span>
              </div>
              <div>
                {activeSample.breadcrumbs.map((c, idx) => (
                  <div key={`${c.ts}-${idx}`} className="v-crumb-row">
                    <span className="geist-mono" style={{ color: 'var(--ds-gray-700)', fontSize: 11 }}>
                      {c.ts ? formatTime(new Date(c.ts).toISOString()) : '—'}
                    </span>
                    <span
                      className={`g-badge ${
                        c.category === 'error'
                          ? 'g-badge-red'
                          : c.category === 'console'
                            ? 'g-badge-amber'
                            : c.category === 'network'
                              ? 'g-badge-blue'
                              : 'g-badge-gray'
                      } geist-mono`}
                    >
                      {c.category}
                    </span>
                    <span className="geist-mono" style={{ wordBreak: 'break-word' }}>
                      {c.message}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Investigation Notes */}
          <section className="g-card">
            <div className="v-card-head">
              <span className="v-card-title">排查备注 / 缺陷单关联</span>
            </div>
            <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <textarea
                className="g-input v-textarea"
                rows={3}
                disabled={!canEdit}
                placeholder="记录根因分析、关联飞书/Linear 单号或修复 PR 链接..."
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
              />
              {canEdit && (
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="g-btn g-btn-sm"
                    disabled={saving}
                    onClick={() => void mutateIssue({ note: noteDraft })}
                  >
                    <Save size={12} /> 保存备注
                  </button>
                </div>
              )}
            </div>
          </section>
        </div>

        {/* Right: Multi-Dimensional Breakdowns + Affected Sessions */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
          <section className="g-card">
            <div className="v-card-head">
              <span className="v-card-title">影响维度分布</span>
            </div>
            <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <BreakdownCard title="品牌 (brand)" items={breakdowns.brand} />
              <BreakdownCard title="运行模式 (runtime_mode)" items={breakdowns.runtime_mode} />
              <BreakdownCard title="发布版本 (release)" items={breakdowns.release_version} />
              <BreakdownCard title="业务模块 (module_key)" items={breakdowns.module_key} />
              <BreakdownCard title="浏览器 (browser)" items={breakdowns.browser_name} />
            </div>
          </section>

          <section className="g-card" style={{ overflow: 'hidden' }}>
            <div className="v-card-head">
              <span className="v-card-title">关联会话与回放 ({samples.length})</span>
            </div>
            <div className="v-card-body" style={{ padding: 0 }}>
              {samples.length === 0 ? (
                <div className="v-empty">暂无样本会话。</div>
              ) : (
                <div className="v-table-scroll">
                  <table className="v-table">
                    <thead>
                      <tr>
                        <th>用户 / 时间</th>
                        <th>版本</th>
                        <th style={{ textAlign: 'right' }}>现场</th>
                      </tr>
                    </thead>
                    <tbody>
                      {samples.slice(0, 12).map((s) => (
                        <tr key={s.event_id}>
                          <td>
                            <Link
                              to={buildProjectSessionsPath(project.id, { q: s.resolved_actor_id })}
                              className="geist-mono"
                              style={{ fontSize: 12, fontWeight: 500 }}
                            >
                              {s.resolved_actor_id.slice(0, 20)}
                            </Link>
                            <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                              {formatDateTime(s.event_time)}
                            </div>
                          </td>
                          <td className="geist-mono" style={{ fontSize: 11.5 }}>
                            {s.release_version ? `v${s.release_version}` : '—'}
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
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};

export default ErrorIssueDetailView;
