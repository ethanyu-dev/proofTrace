import React, { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { Play, RefreshCw, Search, X } from 'lucide-react';
import type { SessionSummary } from '@prooftrace/protocol';
import { consoleApi, type SchemaResponse } from './api';
import { formatDateTime } from './format';

interface SessionsListViewProps {
  projectId: string;
  schema: SchemaResponse | null;
  refreshVersion?: number;
  onOpenSession: (session: SessionSummary) => void;
  onSessionsCountChange?: (count: number) => void;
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
  const filterHasReplay = searchParams.get('replay') === '1';
  const urlQuery = searchParams.get('q') ?? '';

  const [filterQuery, setFilterQuery] = useState(urlQuery);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [localRefresh, setLocalRefresh] = useState(0);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    setFilterQuery(urlQuery);
  }, [urlQuery]);

  useEffect(() => {
    if (filterQuery === urlQuery) return;
    const timer = window.setTimeout(() => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (filterQuery.trim()) next.set('q', filterQuery.trim());
          else next.delete('q');
          return next;
        },
        { replace: true }
      );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [filterQuery, urlQuery, setSearchParams]);

  const updateFilter = (updater: (next: URLSearchParams) => void) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        updater(next);
        return next;
      },
      { replace: true }
    );
  };

  useEffect(() => {
    setSessions([]);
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
        eventName: filterEventName || undefined,
        hasErrors: filterHasErrors,
        hasReplay: filterHasReplay,
        q: urlQuery || undefined,
      })
      .then((res) => {
        if (!active || seq !== reqSeqRef.current) return;
        setSessions(res.sessions);
        onSessionsCountChange?.(res.sessions.length);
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
    filterEventName,
    filterHasErrors,
    filterHasReplay,
    urlQuery,
    refreshVersion,
    localRefresh,
    onSessionsCountChange,
    onAuthExpired,
    onLoadingChange,
  ]);

  const hasFilters = Boolean(filterEventName || filterHasErrors || filterHasReplay || filterQuery);

  return (
    <>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">Sessions &amp; Visual Replay</h1>
          <p className="v-page-subtitle">
            按自定义事件、报错状态与录像状态多维检索会话，点击行进入时间轴与画面级回放
          </p>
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
          onClick={() =>
            updateFilter((next) => {
              if (filterHasReplay) next.delete('replay');
              else next.set('replay', '1');
            })
          }
        >
          <span className={`g-dot ${filterHasReplay ? 'g-dot-green' : 'g-dot-gray'}`} />
          仅有 rrweb 录像
        </button>

        {hasFilters && (
          <button
            type="button"
            className="g-btn g-btn-ghost"
            onClick={() => {
              setFilterQuery('');
              updateFilter((next) => {
                next.delete('event');
                next.delete('errors');
                next.delete('replay');
                next.delete('q');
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
          <div className="v-empty">暂无匹配条件的会话记录。</div>
        ) : (
          <table className="v-table" data-testid="sessions-table">
            <thead>
              <tr>
                <th>用户身份 (Stitched Actor)</th>
                <th>路径轨迹</th>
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
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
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
                      <span className="geist-mono" style={{ fontSize: 12.5, fontWeight: 500 }}>
                        {s.resolved_actor_id.slice(0, 24)}
                      </span>
                    </div>
                    <div
                      className="geist-mono"
                      style={{ fontSize: 11, color: 'var(--ds-gray-700)', marginTop: 3 }}
                    >
                      {formatDateTime(s.start_time)} · {s.browser_name} · {s.device_type}
                    </div>
                  </td>
                  <td className="geist-mono" style={{ fontSize: 12.5 }}>
                    {s.entry_path}{' '}
                    <span style={{ color: 'var(--ds-gray-600)' }}>→</span>{' '}
                    {s.exit_path}
                  </td>
                  <td className="tabular-nums" style={{ color: 'var(--ds-gray-900)' }}>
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
                    style={{ textAlign: 'right', color: 'var(--ds-gray-900)' }}
                  >
                    {(s.total_active_ms / 1000).toFixed(1)}s
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', maxWidth: 260 }}>
                      {s.triggered_events
                        .filter((n) => !n.startsWith('$'))
                        .slice(0, 4)
                        .map((evName) => (
                          <span key={evName} className="g-badge g-badge-blue geist-mono">
                            {evName}
                          </span>
                        ))}
                    </div>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    {s.has_replay ? (
                      <span className="g-badge g-badge-green geist-mono">
                        <Play size={10} /> {s.replay_chunk_count} 片
                      </span>
                    ) : (
                      <span className="g-badge g-badge-gray">无录像</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
};

export default SessionsListView;
