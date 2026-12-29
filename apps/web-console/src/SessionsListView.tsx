import React, { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { ChevronLeft, ChevronRight, Play, RefreshCw, Search, X } from 'lucide-react';
import { classifyReplayQuality, type SessionSortBy, type SessionSummary } from '@prooftrace/protocol';
import { consoleApi, type SchemaResponse } from './api';
import { formatDateTime } from './format';

const PAGE_SIZE = 50;

function formatCompactDuration(ms?: number): string {
  if (!ms || ms <= 0) return '';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m${sec % 60 > 0 ? `${sec % 60}s` : ''}`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
}

function formatCompactBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const RANGE_OPTIONS: Array<{ hours: number; label: string }> = [
  { hours: 24, label: '近 24 小时' },
  { hours: 24 * 7, label: '近 7 天' },
  { hours: 24 * 30, label: '近 30 天' },
  { hours: 24 * 90, label: '近 90 天' },
];

const SORT_OPTIONS: Array<{ value: SessionSortBy; label: string }> = [
  { value: 'recent', label: '按最近开始' },
  { value: 'active_ms', label: '按活跃停留' },
  { value: 'errors', label: '按异常数最多' },
];

export interface SessionsCountBadge {
  count: number;
  hasMore: boolean;
}

interface SessionsListViewProps {
  projectId: string;
  schema: SchemaResponse | null;
  refreshVersion?: number;
  onOpenSession: (session: SessionSummary) => void;
  onSessionsCountChange?: (badge: SessionsCountBadge) => void;
  onAuthExpired: (err: unknown) => void;
  onLoadingChange?: (loading: boolean) => void;
}

export const SessionsListView: React.FC<SessionsListViewProps> = ({
  projectId,
  schema,
  refreshVersion = 0,
  onOpenSession,
  onSessionsCountChange,
  onAuthExpired,
  onLoadingChange,
}) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const filterEventName = searchParams.get('event') ?? '';
  const filterHasErrors = searchParams.get('errors') === '1';
  const filterHasReplay = searchParams.get('replay') !== '0';
  const filterMeaningfulReplay = filterHasReplay && searchParams.get('meaningful') !== '0';
  const urlQuery = searchParams.get('q') ?? '';
  const urlPathParam = searchParams.get('path') ?? '';
  const urlBrandParam = searchParams.get('brand') ?? '';
  const filterRuntimeMode = searchParams.get('runtime') ?? '';
  const rawHours = Number(searchParams.get('hours') ?? 168);
  const filterHours = RANGE_OPTIONS.some((o) => o.hours === rawHours) ? rawHours : 168;
  const rawSort = searchParams.get('sort');
  const filterSort: SessionSortBy =
    rawSort === 'active_ms' || rawSort === 'errors' ? rawSort : 'recent';
  const rawPage = Number(searchParams.get('page') ?? 1);
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;

  const [filterQuery, setFilterQuery] = useState(urlQuery);
  const [filterPath, setFilterPath] = useState(urlPathParam);
  const [filterBrand, setFilterBrand] = useState(urlBrandParam);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [totalSessions, setTotalSessions] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [localRefresh, setLocalRefresh] = useState(0);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    setFilterQuery(urlQuery);
  }, [urlQuery]);

  useEffect(() => {
    setFilterPath(urlPathParam);
  }, [urlPathParam]);

  useEffect(() => {
    setFilterBrand(urlBrandParam);
  }, [urlBrandParam]);

  useEffect(() => {
    if (filterQuery === urlQuery) return;
    const timer = window.setTimeout(() => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (filterQuery.trim()) next.set('q', filterQuery.trim());
          else next.delete('q');
          next.delete('page');
          return next;
        },
        { replace: true }
      );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [filterQuery, urlQuery, setSearchParams]);

  useEffect(() => {
    if (filterPath === urlPathParam) return;
    const timer = window.setTimeout(() => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (filterPath.trim()) next.set('path', filterPath.trim());
          else next.delete('path');
          next.delete('page');
          return next;
        },
        { replace: true }
      );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [filterPath, urlPathParam, setSearchParams]);

  useEffect(() => {
    if (filterBrand === urlBrandParam) return;
    const timer = window.setTimeout(() => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (filterBrand.trim()) next.set('brand', filterBrand.trim());
          else next.delete('brand');
          next.delete('page');
          return next;
        },
        { replace: true }
      );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [filterBrand, urlBrandParam, setSearchParams]);

  const updateFilter = (updater: (next: URLSearchParams) => void, resetPage = true) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        updater(next);
        if (resetPage) next.delete('page');
        return next;
      },
      { replace: true }
    );
  };

  useEffect(() => {
    setSessions([]);
    setTotalSessions(null);
    setHasMore(false);
  }, [projectId]);

  useEffect(() => {
    let active = true;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    onLoadingChange?.(true);

    void consoleApi
      .listSessions({
        projectId,
        hours: filterHours,
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
        eventName: filterEventName || undefined,
        urlPath: urlPathParam || undefined,
        brand: urlBrandParam || undefined,
        runtimeMode: filterRuntimeMode || undefined,
        sortBy: filterSort,
        hasErrors: filterHasErrors,
        hasReplay: filterHasReplay,
        meaningfulReplay: filterMeaningfulReplay || undefined,
        q: urlQuery || undefined,
      })
      .then((res) => {
        if (!active || seq !== reqSeqRef.current) return;
        setSessions(res.sessions);
        const nextHasMore = Boolean(res.has_more);
        setHasMore(nextHasMore);
        const serverTotal =
          typeof res.total === 'number' && Number.isFinite(res.total) && res.total >= 0
            ? Math.floor(res.total)
            : null;
        setTotalSessions(serverTotal);
        if (serverTotal !== null) {
          onSessionsCountChange?.({ count: serverTotal, hasMore: false });
        } else {
          onSessionsCountChange?.({
            count: (page - 1) * PAGE_SIZE + res.sessions.length,
            hasMore: nextHasMore,
          });
        }
      })
      .catch((err) => {
        if (!active || seq !== reqSeqRef.current) return;
        onAuthExpired(err);
        setError(err instanceof Error ? err.message : '加载会话列表失败');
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
  }, [
    projectId,
    filterHours,
    page,
    filterEventName,
    urlPathParam,
    urlBrandParam,
    filterRuntimeMode,
    filterSort,
    filterHasErrors,
    filterHasReplay,
    filterMeaningfulReplay,
    urlQuery,
    refreshVersion,
    localRefresh,
    onSessionsCountChange,
    onAuthExpired,
    onLoadingChange,
  ]);

  const hasFilters = Boolean(
    filterEventName ||
      filterHasErrors ||
      !filterHasReplay ||
      (filterHasReplay && !filterMeaningfulReplay) ||
      filterQuery ||
      filterPath ||
      filterBrand ||
      filterRuntimeMode ||
      filterHours !== 168 ||
      filterSort !== 'recent'
  );

  return (
    <>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">Sessions &amp; Visual Replay</h1>
          <p className="v-page-subtitle">
            按时间范围、自定义事件、路径、品牌/微前端模式与报错状态多维检索会话，点击行进入双向同步回放
          </p>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <select
            className="g-select"
            value={filterHours}
            aria-label="时间范围"
            onChange={(e) =>
              updateFilter((next) => {
                const h = Number(e.target.value);
                if (h === 168) next.delete('hours');
                else next.set('hours', String(h));
              })
            }
          >
            {RANGE_OPTIONS.map((opt) => (
              <option key={opt.hours} value={opt.hours}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            className="g-select"
            value={filterSort}
            aria-label="排序方式"
            onChange={(e) =>
              updateFilter((next) => {
                const val = e.target.value;
                if (val === 'recent') next.delete('sort');
                else next.set('sort', val);
              })
            }
          >
            {SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="v-filter-bar">
        <div className="v-search-wrap">
          <Search size={14} />
          <input
            className="g-input"
            placeholder="搜索 user_id / anonymous_id / session_id..."
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
          />
        </div>

        <input
          className="g-input geist-mono"
          style={{ width: 165 }}
          placeholder="路径包含 (如 /pricing)"
          aria-label="按路径筛选"
          value={filterPath}
          onChange={(e) => setFilterPath(e.target.value)}
        />

        <input
          className="g-input geist-mono"
          style={{ width: 130 }}
          placeholder="品牌 (brand)"
          aria-label="按品牌筛选"
          value={filterBrand}
          onChange={(e) => setFilterBrand(e.target.value)}
        />

        <select
          className="g-select"
          value={filterRuntimeMode}
          aria-label="按微前端运行模式筛选"
          onChange={(e) =>
            updateFilter((next) => {
              if (e.target.value) next.set('runtime', e.target.value);
              else next.delete('runtime');
            })
          }
        >
          <option value="">全部运行模式</option>
          <option value="standalone">standalone (独立)</option>
          <option value="wujie">wujie (微前端)</option>
          <option value="qiankun">qiankun (微前端)</option>
          <option value="iframe">iframe (嵌入)</option>
        </select>

        <select
          className="g-select"
          value={filterEventName}
          onChange={(e) =>
            updateFilter((next) => {
              if (e.target.value) next.set('event', e.target.value);
              else next.delete('event');
            })
          }
          aria-label="Filter by custom event"
        >
          <option value="">全部自定义事件</option>
          {(schema?.project_id === projectId ? schema.events : []).map((e) => (
            <option key={e.event_name} value={e.event_name}>
              {e.event_name}
            </option>
          ))}
        </select>

        <button
          type="button"
          className={`v-toggle-pill ${filterHasErrors ? 'active' : ''}`}
          aria-pressed={filterHasErrors}
          onClick={() =>
            updateFilter((next) => {
              if (filterHasErrors) next.delete('errors');
              else next.set('errors', '1');
            })
          }
        >
          <span className={`g-dot ${filterHasErrors ? 'g-dot-red' : 'g-dot-gray'}`} />
          仅含 JS/API 报错
        </button>

        <button
          type="button"
          className={`v-toggle-pill ${filterHasReplay ? 'active' : ''}`}
          aria-pressed={filterHasReplay}
          data-testid="filter-has-replay-btn"
          onClick={() =>
            updateFilter((next) => {
              if (filterHasReplay) {
                next.set('replay', '0');
                next.delete('meaningful');
              } else {
                next.delete('replay');
              }
            })
          }
        >
          <span className={`g-dot ${filterHasReplay ? 'g-dot-green' : 'g-dot-gray'}`} />
          仅有 rrweb 录像
        </button>

        {filterHasReplay && (
          <button
            type="button"
            className={`v-toggle-pill ${filterMeaningfulReplay ? 'active' : ''}`}
            aria-pressed={filterMeaningfulReplay}
            data-testid="filter-meaningful-replay-btn"
            title="自动过滤无首帧不可播、爬虫 Bot、瞬时零交互跳出及长时间纯挂机录像"
            onClick={() =>
              updateFilter((next) => {
                if (filterMeaningfulReplay) next.set('meaningful', '0');
                else next.delete('meaningful');
              })
            }
          >
            <span className={`g-dot ${filterMeaningfulReplay ? 'g-dot-blue' : 'g-dot-gray'}`} />
            过滤无效录像
          </button>
        )}

        {hasFilters && (
          <button
            type="button"
            className="g-btn g-btn-ghost"
            onClick={() => {
              setFilterQuery('');
              setFilterPath('');
              setFilterBrand('');
              updateFilter((next) => {
                next.delete('event');
                next.delete('errors');
                next.delete('replay');
                next.delete('meaningful');
                next.delete('q');
                next.delete('path');
                next.delete('brand');
                next.delete('runtime');
                next.delete('hours');
                next.delete('sort');
                next.delete('page');
              });
            }}
          >
            <X size={13} /> 重置筛选
          </button>
        )}

        <button
          type="button"
          className="g-btn g-btn-ghost v-icon-btn"
          style={{ marginLeft: 'auto' }}
          onClick={() => setLocalRefresh((v) => v + 1)}
          disabled={loading}
          aria-label="刷新会话列表"
          title="刷新会话列表"
        >
          <RefreshCw size={14} className={loading ? 'v-spin' : undefined} />
        </button>
      </div>

      <section className="g-card" style={{ overflow: 'hidden' }}>
        {error ? (
          <div className="v-empty" role="alert">
            <div>加载会话失败：{error}</div>
            <button
              type="button"
              className="g-btn g-btn-sm"
              style={{ marginTop: 10 }}
              onClick={() => setLocalRefresh((n) => n + 1)}
            >
              重试
            </button>
          </div>
        ) : loading && sessions.length === 0 ? (
          <div className="v-empty" role="status">正在加载会话列表...</div>
        ) : sessions.length === 0 ? (
          <div className="v-empty">
            <div>
              {page > 1 && totalSessions !== null && totalSessions > 0
                ? `第 ${page} 页超出范围（当前筛选条件下共 ${totalSessions.toLocaleString('en-US')} 条会话）。`
                : filterHasReplay && filterMeaningfulReplay
                  ? '当前筛选条件下暂无有效录像会话（已自动过滤挂机、瞬时跳出与爬虫）。'
                  : filterHasReplay
                    ? '当前筛选条件下暂无含录像的会话记录。'
                    : '暂无匹配条件的会话记录。'}
            </div>
            <div style={{ display: 'inline-flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
              {page > 1 && totalSessions !== null && totalSessions > 0 ? (
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  onClick={() => updateFilter((next) => next.delete('page'), false)}
                >
                  返回第 1 页
                </button>
              ) : (
                <>
                  {filterHasReplay && filterMeaningfulReplay && (
                    <button
                      type="button"
                      className="g-btn g-btn-sm"
                      onClick={() => updateFilter((next) => next.set('meaningful', '0'))}
                    >
                      显示全部含录像会话（含挂机/短跳出）
                    </button>
                  )}
                  {filterHasReplay && (
                    <button
                      type="button"
                      className="g-btn g-btn-sm"
                      onClick={() =>
                        updateFilter((next) => {
                          next.set('replay', '0');
                          next.delete('meaningful');
                        })
                      }
                    >
                      查看全部会话（含无录像）
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="v-table-scroll">
              <table className="v-table v-sessions-table" data-testid="sessions-table">
                <thead>
                  <tr>
                    <th className="v-sessions-actor-col">用户身份 (Stitched Actor)</th>
                    <th className="v-sessions-path-col">路径轨迹</th>
                    <th>事件量</th>
                    <th>健康状态</th>
                    <th style={{ textAlign: 'right' }}>活跃停留</th>
                    <th>触发的自定义事件</th>
                    <th style={{ textAlign: 'right' }}>录像</th>
                  </tr>
                </thead>
                <tbody>
                  {sessions.map((s) => (
                    <tr
                      key={s.session_id}
                      className="clickable"
                      onClick={() => onOpenSession(s)}
                    >
                      <td className="v-sessions-actor-cell">
                        <div className="v-sessions-actor-main">
                          <span
                            className={`g-badge ${
                              s.resolved_actor_id !== s.anonymous_id
                                ? 'g-badge-purple'
                                : 'g-badge-gray'
                            }`}
                          >
                            <span
                              className={`g-dot ${
                                s.resolved_actor_id !== s.anonymous_id
                                  ? 'g-dot-purple'
                                  : 'g-dot-gray'
                              }`}
                            />
                            {s.resolved_actor_id !== s.anonymous_id ? '已实名打通' : '匿名'}
                          </span>
                          <span
                            className="geist-mono v-sessions-actor-id"
                            title={s.resolved_actor_id}
                          >
                            {s.resolved_actor_id}
                          </span>
                        </div>
                        <div className="geist-mono v-sessions-actor-meta">
                          {formatDateTime(s.start_time)} · {s.browser_name} · {s.device_type}
                        </div>
                      </td>
                      <td className="geist-mono v-sessions-path-cell">
                        <div className="v-sessions-path" title={`${s.entry_path} → ${s.exit_path}`}>
                          <span className="v-sessions-path-seg">{s.entry_path}</span>
                          <span className="v-sessions-path-arrow" aria-hidden="true">
                            →
                          </span>
                          <span className="v-sessions-path-seg">{s.exit_path}</span>
                        </div>
                      </td>
                      <td
                        className="tabular-nums"
                        style={{ color: 'var(--ds-gray-900)', whiteSpace: 'nowrap' }}
                      >
                        <span>{s.pv_count} PV</span>
                        <span style={{ margin: '0 6px', color: 'var(--ds-gray-500)' }}>·</span>
                        <span style={{ color: 'var(--ds-gray-1000)', fontWeight: 500 }}>
                          {s.custom_event_count} 自定义
                        </span>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {s.js_error_count > 0 && (
                            <span className="g-badge g-badge-red">
                              <span className="g-dot g-dot-red" />
                              {s.js_error_count} JS Err
                            </span>
                          )}
                          {s.api_error_count > 0 && (
                            <span className="g-badge g-badge-amber">
                              <span className="g-dot g-dot-amber" />
                              {s.api_error_count} API Err
                            </span>
                          )}
                          {s.js_error_count === 0 && s.api_error_count === 0 && (
                            <span className="g-badge g-badge-gray">正常</span>
                          )}
                        </div>
                      </td>
                      <td
                        className="geist-mono"
                        style={{ textAlign: 'right', color: 'var(--ds-gray-900)', whiteSpace: 'nowrap' }}
                      >
                        {(s.total_active_ms / 1000).toFixed(1)}s
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', maxWidth: 220 }}>
                          {s.triggered_events
                            .filter((n) => !n.startsWith('$'))
                            .slice(0, 4)
                            .map((evName) => (
                              <button
                                key={evName}
                                type="button"
                                className="g-badge g-badge-blue geist-mono"
                                style={{ border: 0, cursor: 'pointer' }}
                                title={`按事件 ${evName} 筛选会话`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  updateFilter((next) => next.set('event', evName));
                                }}
                              >
                                {evName}
                              </button>
                            ))}
                        </div>
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        {(() => {
                          const quality = classifyReplayQuality(s);
                          const hasIdleTail =
                            s.has_replay &&
                            (s.replay_duration_ms ?? 0) >= 300_000 &&
                            s.total_active_ms < (s.replay_duration_ms ?? 0) * 0.15;
                          const durLabel = formatCompactDuration(s.replay_duration_ms);
                          const sizeLabel = formatCompactBytes(s.replay_byte_size);
                          const metaParts = [durLabel, sizeLabel].filter(Boolean).join(' · ');

                          if (s.has_replay) {
                            return (
                              <div
                                style={{
                                  display: 'inline-flex',
                                  flexDirection: 'column',
                                  alignItems: 'flex-end',
                                  gap: 3,
                                }}
                              >
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                  {quality === 'idle_heavy' && (
                                    <span
                                      className="g-badge g-badge-amber"
                                      title="长时间停留但几乎无有效交互"
                                    >
                                      纯挂机
                                    </span>
                                  )}
                                  {quality === 'low_activity' && (
                                    <span
                                      className="g-badge g-badge-gray"
                                      title="极短停留或仅有静态首帧"
                                    >
                                      短/静帧
                                    </span>
                                  )}
                                  {quality === 'bot' && (
                                    <span className="g-badge g-badge-gray" title="爬虫或自动化脚本">
                                      Bot
                                    </span>
                                  )}
                                  {quality === 'meaningful' && hasIdleTail && (
                                    <span
                                      className="g-badge g-badge-amber"
                                      title="有真实操作，但后半段存在较长挂机拖尾"
                                    >
                                      含长挂机
                                    </span>
                                  )}
                                  <span className="g-badge g-badge-green geist-mono">
                                    <Play size={10} /> {s.replay_chunk_count} 片
                                  </span>
                                </div>
                                {metaParts && (
                                  <span
                                    className="geist-mono"
                                    style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}
                                  >
                                    {metaParts}
                                  </span>
                                )}
                              </div>
                            );
                          }
                          if (s.replay_chunk_count > 0) {
                            return (
                              <span
                                className="g-badge g-badge-amber"
                                title="该历史会话缺失 FullSnapshot 首帧，无法正常回放"
                              >
                                缺首帧不可播
                              </span>
                            );
                          }
                          return <span className="g-badge g-badge-gray">无录像</span>;
                        })()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {(page > 1 || hasMore || totalSessions !== null) && (
              <div className="v-table-pagination" data-testid="sessions-pagination">
                <span className="geist-mono">
                  {totalSessions !== null
                    ? page > 1 || hasMore
                      ? `第 ${page} / ${Math.max(1, Math.ceil(totalSessions / PAGE_SIZE))} 页 · 显示第 ${((page - 1) * PAGE_SIZE + 1).toLocaleString('en-US')}–${((page - 1) * PAGE_SIZE + sessions.length).toLocaleString('en-US')} 条，共 ${totalSessions.toLocaleString('en-US')} 条`
                      : `共 ${totalSessions.toLocaleString('en-US')} 条会话`
                    : `第 ${page} 页 · 当前展示 ${sessions.length} 条${hasMore ? '（还有更多）' : ''}`}
                </span>
                {(page > 1 || hasMore) && (
                  <div className="v-table-pagination-controls">
                    <button
                      type="button"
                      className="g-btn g-btn-sm"
                      disabled={page <= 1 || loading}
                      onClick={() =>
                        updateFilter(
                          (next) => {
                            if (page - 1 <= 1) next.delete('page');
                            else next.set('page', String(page - 1));
                          },
                          false
                        )
                      }
                    >
                      <ChevronLeft size={13} /> 上一页
                    </button>
                    <button
                      type="button"
                      className="g-btn g-btn-sm"
                      disabled={!hasMore || loading}
                      onClick={() =>
                        updateFilter((next) => next.set('page', String(page + 1)), false)
                      }
                    >
                      下一页 <ChevronRight size={13} />
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </section>
    </>
  );
};

export default SessionsListView;
