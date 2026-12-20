import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  AlertCircle,
  CheckCircle2,
  EyeOff,
  RefreshCw,
  RotateCcw,
  Search,
  Video,
} from 'lucide-react';
import type {
  ErrorIssueListResult,
  ErrorIssueSortBy,
  ErrorIssueStatus,
  ErrorIssueSummary,
} from '@prooftrace/protocol';
import { ApiError, consoleApi } from './api';
import { formatDateTime } from './format';
import {
  buildProjectSessionDetailPath,
  buildProjectStabilityIssueDetailPath,
} from './routes';

interface ErrorIssuesViewProps {
  projectId: string;
  canEdit: boolean;
  onAuthExpired: (err: unknown) => void;
}

const STATUS_TABS: Array<{ key: ErrorIssueStatus | 'all'; label: string }> = [
  { key: 'open', label: '待处理' },
  { key: 'regressed', label: '已回归' },
  { key: 'resolved', label: '已解决' },
  { key: 'ignored', label: '已忽略' },
  { key: 'all', label: '全部' },
];

function renderStatusBadge(status: ErrorIssueStatus) {
  if (status === 'regressed') {
    return <span className="g-badge g-badge-red">Regressed</span>;
  }
  if (status === 'resolved') {
    return <span className="g-badge g-badge-green">Resolved</span>;
  }
  if (status === 'ignored') {
    return <span className="g-badge g-badge-gray">Ignored</span>;
  }
  return <span className="g-badge g-badge-amber">Open</span>;
}

export const ErrorIssuesView: React.FC<ErrorIssuesViewProps> = ({
  projectId,
  canEdit,
  onAuthExpired,
}) => {
  const navigate = useNavigate();
  const [hours, setHours] = useState(24 * 7);
  const [status, setStatus] = useState<ErrorIssueStatus | 'all'>('open');
  const [sort, setSort] = useState<ErrorIssueSortBy>('last_seen');
  const [brand, setBrand] = useState('');
  const [runtimeMode, setRuntimeMode] = useState('');
  const [release, setRelease] = useState('');
  const [moduleKey, setModuleKey] = useState('');
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const pageSize = 30;

  const [data, setData] = useState<ErrorIssueListResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [mutating, setMutating] = useState(false);

  const loadIssues = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await consoleApi.listErrorIssues({
        projectId,
        hours,
        status,
        sort,
        brand: brand.trim() || undefined,
        runtimeMode: runtimeMode || undefined,
        release: release.trim() || undefined,
        moduleKey: moduleKey.trim() || undefined,
        q: query.trim() || undefined,
        limit: pageSize,
        offset,
      });
      setData(res);
      setSelected(new Set());
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthExpired(err);
        return;
      }
      setError(err instanceof Error ? err.message : '加载错误列表失败');
    } finally {
      setLoading(false);
    }
  }, [projectId, hours, status, sort, brand, runtimeMode, release, moduleKey, query, offset, onAuthExpired]);

  useEffect(() => {
    void loadIssues();
  }, [loadIssues]);

  const items = data?.items ?? [];
  const counts = data?.counts_by_status ?? { open: 0, regressed: 0, resolved: 0, ignored: 0 };
  const allChecked = items.length > 0 && items.every((i) => selected.has(i.fingerprint));

  const tabCountFor = useMemo(
    () => ({
      open: (counts.open ?? 0) + (counts.regressed ?? 0),
      regressed: counts.regressed ?? 0,
      resolved: counts.resolved ?? 0,
      ignored: counts.ignored ?? 0,
      all:
        (counts.open ?? 0) +
        (counts.regressed ?? 0) +
        (counts.resolved ?? 0) +
        (counts.ignored ?? 0),
    }),
    [counts]
  );

  const toggleSelectAll = () => {
    if (allChecked) {
      setSelected(new Set());
    } else {
      setSelected(new Set(items.map((i) => i.fingerprint)));
    }
  };

  const toggleSelect = (fp: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(fp)) next.delete(fp);
      else next.add(fp);
      return next;
    });
  };

  const handleBulkStatus = async (nextStatus: ErrorIssueStatus) => {
    if (!canEdit || selected.size === 0) return;
    setMutating(true);
    try {
      await consoleApi.bulkUpdateErrorIssues(projectId, {
        fingerprints: Array.from(selected),
        status: nextStatus,
      });
      await loadIssues();
    } catch (err) {
      setError(err instanceof Error ? err.message : '批量更新失败');
    } finally {
      setMutating(false);
    }
  };

  const handleQuickStatus = async (issue: ErrorIssueSummary, nextStatus: ErrorIssueStatus) => {
    if (!canEdit) return;
    setMutating(true);
    try {
      await consoleApi.updateErrorIssue(projectId, issue.fingerprint, {
        status: nextStatus,
        ...(nextStatus === 'resolved' && issue.last_seen_release
          ? { resolved_in_release: issue.last_seen_release }
          : {}),
      });
      await loadIssues();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新状态失败');
    } finally {
      setMutating(false);
    }
  };

  const applySearch = (e: React.FormEvent) => {
    e.preventDefault();
    setOffset(0);
    setQuery(queryInput);
  };

  return (
    <section className="g-card" data-testid="error-issues-view">
      {/* Status Tabs + Refresh */}
      <div className="v-stability-toolbar" style={{ justifyContent: 'space-between' }}>
        <div className="v-stability-status-tabs" role="tablist" aria-label="错误状态筛选">
          {STATUS_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={status === t.key}
              className={`v-status-pill ${status === t.key ? 'active' : ''}`}
              onClick={() => {
                setStatus(t.key);
                setOffset(0);
              }}
            >
              <span>{t.label}</span>
              <span className="v-status-pill-count geist-mono">{tabCountFor[t.key]}</span>
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <select
            className="g-select"
            aria-label="时间范围"
            value={hours}
            onChange={(e) => {
              setHours(Number(e.target.value));
              setOffset(0);
            }}
          >
            <option value={24}>最近 24 小时</option>
            <option value={24 * 7}>最近 7 天</option>
            <option value={24 * 30}>最近 30 天</option>
          </select>

          <select
            className="g-select"
            aria-label="排序方式"
            value={sort}
            onChange={(e) => {
              setSort(e.target.value as ErrorIssueSortBy);
              setOffset(0);
            }}
          >
            <option value="last_seen">最近出现</option>
            <option value="occurrences">触发次数</option>
            <option value="affected_actors">影响人数</option>
            <option value="first_seen">首次出现</option>
          </select>

          <button
            type="button"
            className="g-btn g-btn-sm"
            onClick={() => void loadIssues()}
            disabled={loading}
            aria-label="刷新错误列表"
          >
            <RefreshCw size={13} className={loading ? 'v-spin' : undefined} />
          </button>
        </div>
      </div>

      {/* Dimension & Search Filters */}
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
            className="g-input"
            style={{ paddingLeft: 30, width: '100%' }}
            placeholder="搜索错误信息、指纹、文件或模块..."
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
          />
        </div>

        <input
          className="g-input"
          style={{ width: 120 }}
          placeholder="品牌 brand"
          value={brand}
          onChange={(e) => {
            setBrand(e.target.value);
            setOffset(0);
          }}
        />

        <select
          className="g-select"
          aria-label="运行模式"
          value={runtimeMode}
          onChange={(e) => {
            setRuntimeMode(e.target.value);
            setOffset(0);
          }}
        >
          <option value="">全部运行模式</option>
          <option value="standalone">standalone</option>
          <option value="wujie">wujie</option>
          <option value="qiankun">qiankun</option>
        </select>

        <input
          className="g-input geist-mono"
          style={{ width: 130 }}
          placeholder="版本 release"
          value={release}
          onChange={(e) => {
            setRelease(e.target.value);
            setOffset(0);
          }}
        />

        <input
          className="g-input"
          style={{ width: 140 }}
          placeholder="模块 module_key"
          value={moduleKey}
          onChange={(e) => {
            setModuleKey(e.target.value);
            setOffset(0);
          }}
        />

        <button type="submit" className="g-btn g-btn-sm">
          筛选
        </button>
      </form>

      {/* Bulk Action Bar */}
      {canEdit && selected.size > 0 && (
        <div className="v-bulk-bar">
          <span>
            已选中 <strong className="geist-mono">{selected.size}</strong> 条错误指纹
          </span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="g-btn g-btn-sm"
              disabled={mutating}
              onClick={() => void handleBulkStatus('resolved')}
            >
              <CheckCircle2 size={12} /> 批量解决
            </button>
            <button
              type="button"
              className="g-btn g-btn-sm"
              disabled={mutating}
              onClick={() => void handleBulkStatus('ignored')}
            >
              <EyeOff size={12} /> 批量忽略
            </button>
            <button
              type="button"
              className="g-btn g-btn-sm"
              disabled={mutating}
              onClick={() => void handleBulkStatus('open')}
            >
              <RotateCcw size={12} /> 重新打开
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="v-callout v-callout-error" role="alert" style={{ margin: 14 }}>
          <span>{error}</span>
          <button type="button" className="g-btn g-btn-sm" onClick={() => void loadIssues()}>
            重试
          </button>
        </div>
      )}

      {/* List Header */}
      {items.length > 0 && (
        <div
          className="v-issue-row"
          style={{
            paddingTop: 8,
            paddingBottom: 8,
            background: 'var(--ds-gray-100)',
            fontSize: 11.5,
            fontWeight: 600,
            color: 'var(--ds-gray-800)',
          }}
        >
          <input
            type="checkbox"
            aria-label="全选当前页错误"
            checked={allChecked}
            disabled={!canEdit}
            onChange={toggleSelectAll}
          />
          <span>错误问题 / 归因与影响维度</span>
          <span className="v-sparkline" style={{ height: 'auto', alignItems: 'center' }}>
            近 24h 趋势
          </span>
          <span style={{ textAlign: 'right' }}>次数</span>
          <span style={{ textAlign: 'right' }}>影响用户</span>
          <span className="v-issue-actions" style={{ textAlign: 'right' }}>
            最近出现 / 操作
          </span>
        </div>
      )}

      {/* Rows */}
      {loading && !data ? (
        <div className="v-empty" role="status">
          正在聚合前端异常指纹...
        </div>
      ) : items.length === 0 ? (
        <div className="v-empty">
          当前筛选条件下暂无异常问题。可尝试切换状态标签（如「全部」）或扩大时间范围。
        </div>
      ) : (
        <div>
          {items.map((issue) => {
            const maxSpark = Math.max(1, ...issue.sparkline.map((p) => p.count));
            return (
              <div key={issue.fingerprint} className="v-issue-row" data-testid="issue-row">
                <input
                  type="checkbox"
                  aria-label={`选择 ${issue.fingerprint}`}
                  checked={selected.has(issue.fingerprint)}
                  disabled={!canEdit}
                  onChange={() => toggleSelect(issue.fingerprint)}
                />

                <div className="v-issue-main">
                  <button
                    type="button"
                    className="v-issue-title-link"
                    onClick={() =>
                      navigate(buildProjectStabilityIssueDetailPath(projectId, issue.fingerprint))
                    }
                  >
                    <AlertCircle size={14} color="var(--ds-red-900)" style={{ flexShrink: 0 }} />
                    <span className="v-issue-title-text" title={issue.title}>
                      {issue.title}
                    </span>
                  </button>

                  <div className="v-issue-sub">
                    {renderStatusBadge(issue.status)}
                    <span className="g-badge g-badge-gray geist-mono">{issue.event_name}</span>
                    {issue.culprit && (
                      <span className="geist-mono" style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {issue.culprit}
                      </span>
                    )}
                    {issue.last_seen_release && (
                      <span className="g-badge g-badge-blue geist-mono">
                        v{issue.last_seen_release}
                      </span>
                    )}
                    {issue.top_brands.slice(0, 2).map((b) => (
                      <span key={b} className="g-badge g-badge-gray geist-mono">
                        {b}
                      </span>
                    ))}
                    {issue.top_runtime_modes.slice(0, 1).map((rt) => (
                      <span key={rt} className="g-badge g-badge-purple geist-mono">
                        {rt}
                      </span>
                    ))}
                    {issue.assignee_name && (
                      <span className="g-badge g-badge-gray">指派: {issue.assignee_name}</span>
                    )}
                  </div>
                </div>

                {/* Mini 24h sparkline */}
                <div className="v-sparkline" aria-hidden="true">
                  {issue.sparkline.length === 0 ? (
                    <span style={{ fontSize: 11, color: 'var(--ds-gray-600)' }}>—</span>
                  ) : (
                    issue.sparkline.slice(-16).map((pt) => (
                      <div
                        key={pt.bucket}
                        className="v-spark-bar"
                        style={{ height: `${Math.max(12, Math.round((pt.count / maxSpark) * 100))}%` }}
                        title={`${pt.bucket}: ${pt.count}`}
                      />
                    ))
                  )}
                </div>

                <div className="v-issue-metric">
                  <div className="v-issue-metric-val geist-mono">{issue.occurrences}</div>
                  <div className="v-issue-metric-lbl">{issue.affected_sessions} 会话</div>
                </div>

                <div className="v-issue-metric">
                  <div className="v-issue-metric-val geist-mono">{issue.affected_actors}</div>
                  <div className="v-issue-metric-lbl">用户</div>
                </div>

                <div
                  className="v-issue-actions"
                  style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 5 }}
                >
                  <span className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>
                    {formatDateTime(issue.last_seen_at)}
                  </span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    {issue.sample_session_id && (
                      <button
                        type="button"
                        className="g-btn g-btn-sm g-btn-ghost"
                        title="跳转最新样本回放"
                        onClick={() =>
                          navigate(
                            buildProjectSessionDetailPath(projectId, issue.sample_session_id, {
                              eventId: issue.sample_event_id || undefined,
                            })
                          )
                        }
                      >
                        <Video size={12} />
                      </button>
                    )}
                    {canEdit && issue.status !== 'resolved' ? (
                      <button
                        type="button"
                        className="g-btn g-btn-sm"
                        disabled={mutating}
                        onClick={() => void handleQuickStatus(issue, 'resolved')}
                      >
                        解决
                      </button>
                    ) : canEdit ? (
                      <button
                        type="button"
                        className="g-btn g-btn-sm"
                        disabled={mutating}
                        onClick={() => void handleQuickStatus(issue, 'open')}
                      >
                        重开
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      {data && (offset > 0 || data.has_more) && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '12px 16px',
            borderTop: '1px solid var(--ds-gray-200)',
            fontSize: 12,
            color: 'var(--ds-gray-800)',
          }}
        >
          <span>
            共 <strong className="geist-mono">{data.total}</strong> 条问题
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="g-btn g-btn-sm"
              disabled={offset === 0 || loading}
              onClick={() => setOffset((o) => Math.max(0, o - pageSize))}
            >
              上一页
            </button>
            <button
              type="button"
              className="g-btn g-btn-sm"
              disabled={!data.has_more || loading}
              onClick={() => setOffset((o) => o + pageSize)}
            >
              下一页
            </button>
          </div>
        </div>
      )}
    </section>
  );
};

export default ErrorIssuesView;
