import React, { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { ArrowLeft, RefreshCw, UserCheck } from 'lucide-react';
import type { TimelineEvent } from '@prooftrace/protocol';
import { consoleApi, type ReplayStreamResponse } from './api';
import { formatTime } from './format';
import { ReplayViewer } from './ReplayViewer';
import {
  buildProjectFunnelPath,
  buildProjectJourneyPath,
  buildProjectSessionsPath,
  type SessionRouteState,
} from './routes';
import { eventColor, isFailure } from './timeline';

type TimelineFilter = 'all' | 'custom' | 'errors' | 'nav';

interface SessionDetailViewProps {
  projectId: string;
  refreshVersion?: number;
  onOpenActor: (actorId: string) => void;
  onAuthExpired: (err: unknown) => void;
  onLoadingChange?: (loading: boolean) => void;
}

export const SessionDetailView: React.FC<SessionDetailViewProps> = ({
  projectId,
  refreshVersion = 0,
  onOpenActor,
  onAuthExpired,
  onLoadingChange,
}) => {
  const { sessionId: rawSessionId = '' } = useParams<{ sessionId: string }>();
  const sessionId = rawSessionId.trim();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();

  const routeState = (location.state as SessionRouteState | null) ?? null;
  const fromAnalysis = routeState?.fromAnalysis ?? null;
  const initialTabParam = searchParams.get('tab') ?? routeState?.targetEvent?.tab_id ?? undefined;
  const initialEventParam = searchParams.get('event') ?? routeState?.targetEvent?.event_id ?? null;

  const [sessionEvents, setSessionEvents] = useState<TimelineEvent[]>([]);
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>('all');
  const [replayStream, setReplayStream] = useState<ReplayStreamResponse | null>(null);
  const [replayLoading, setReplayLoading] = useState(true);
  const [localRefresh, setLocalRefresh] = useState(0);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(initialEventParam);
  const [seekTarget, setSeekTarget] = useState<{ offsetMs: number; nonce: number } | null>(null);

  const sessionRequestRef = useRef(0);
  const initialTabRef = useRef(initialTabParam);
  const initialEventRef = useRef(initialEventParam);
  const targetEventRef = useRef(routeState?.targetEvent);
  initialTabRef.current = initialTabParam;
  initialEventRef.current = initialEventParam;
  targetEventRef.current = routeState?.targetEvent;

  useEffect(() => {
    if (!sessionId) return;
    let active = true;
    const id = ++sessionRequestRef.current;
    const targetEvent = targetEventRef.current;
    const targetEventId = initialEventRef.current;
    const targetTabId = initialTabRef.current;

    setSessionEvents([]);
    setSelectedEventId(targetEventId);
    setTimelineFilter('all');
    setSeekTarget(null);
    setReplayStream(null);
    setReplayLoading(true);
    onLoadingChange?.(true);

    void Promise.allSettled([
      consoleApi.getSessionTimeline(projectId, sessionId),
      consoleApi.getReplayStream(projectId, sessionId, targetTabId),
    ]).then(([tlRes, rpRes]) => {
      if (!active || id !== sessionRequestRef.current) return;

      let loadedEvents: TimelineEvent[] = [];
      if (tlRes.status === 'fulfilled') {
        loadedEvents = tlRes.value.events;
        setSessionEvents(loadedEvents);
      } else {
        onAuthExpired(tlRes.reason);
      }

      if (rpRes.status === 'fulfilled') {
        const stream = rpRes.value;
        setReplayStream(stream);
        const matchedEvent =
          targetEvent ??
          (targetEventId ? loadedEvents.find((ev) => ev.event_id === targetEventId) : undefined);
        if (
          matchedEvent &&
          stream.tab_id === matchedEvent.tab_id &&
          stream.events.length >= 2 &&
          matchedEvent.client_ts >= stream.start_client_ts &&
          matchedEvent.client_ts <= stream.end_client_ts
        ) {
          setSeekTarget({
            offsetMs: Math.max(0, matchedEvent.client_ts - stream.start_client_ts - 2000),
            nonce: Date.now(),
          });
        }
      } else {
        onAuthExpired(rpRes.reason);
        setReplayStream(null);
      }
      setReplayLoading(false);
      onLoadingChange?.(false);
    });

    return () => {
      active = false;
      onLoadingChange?.(false);
    };
  }, [projectId, sessionId, refreshVersion, localRefresh, onAuthExpired, onLoadingChange]);

  const eventRowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!replayLoading && selectedEventId) {
      eventRowRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [replayLoading, selectedEventId]);

  const handleSwitchReplayTab = async (tabId: string) => {
    if (!sessionId) return;
    const id = ++sessionRequestRef.current;
    setReplayLoading(true);
    setSeekTarget(null);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('tab', tabId);
        return next;
      },
      { replace: true }
    );
    try {
      const stream = await consoleApi.getReplayStream(projectId, sessionId, tabId);
      if (id === sessionRequestRef.current) setReplayStream(stream);
    } catch (err) {
      if (id === sessionRequestRef.current) onAuthExpired(err);
    } finally {
      if (id === sessionRequestRef.current) setReplayLoading(false);
    }
  };

  const handleSelectTimelineEvent = (ev: TimelineEvent) => {
    setSelectedEventId(ev.event_id);
    if (replayStream && ev.tab_id === replayStream.tab_id) {
      const offsetMs = Math.max(0, ev.client_ts - replayStream.start_client_ts - 2000);
      setSeekTarget({ offsetMs, nonce: Date.now() });
    } else if (ev.seek_replay_offset_ms >= 0) {
      setSeekTarget({ offsetMs: ev.seek_replay_offset_ms, nonce: Date.now() });
    }
  };

  const resolvedActorId =
    routeState?.resolvedActorId ||
    sessionEvents.find((ev) => ev.user_id)?.user_id ||
    sessionEvents[0]?.anonymous_id ||
    '';

  const handleBack = () => {
    if (fromAnalysis === 'user') {
      navigate(buildProjectJourneyPath(projectId, routeState?.fromActorId ?? resolvedActorId));
      return;
    }
    if (fromAnalysis === 'funnel') {
      navigate(buildProjectFunnelPath(projectId));
      return;
    }
    navigate(buildProjectSessionsPath(projectId));
  };

  const filteredSessionEvents = sessionEvents.filter((ev) => {
    if (timelineFilter === 'custom') return ev.event_type === 'custom';
    if (timelineFilter === 'errors') return isFailure(ev);
    if (timelineFilter === 'nav') {
      return (
        ev.event_type === '$pageview' ||
        ev.event_type === '$pageleave' ||
        ev.event_type === '$subview' ||
        ev.event_type === '$heartbeat' ||
        ev.event_type === '$identify'
      );
    }
    return true;
  });

  return (
    <>
      <div className="v-page-head">
        <div className="v-session-identity">
          <button type="button" className="g-btn" onClick={handleBack}>
            <ArrowLeft size={14} />{' '}
            {fromAnalysis === 'user'
              ? '返回用户旅程'
              : fromAnalysis === 'funnel'
                ? '返回漏斗'
                : '返回列表'}
          </button>
          <span className="v-slash">/</span>
          <span className="geist-mono" style={{ fontSize: 13, color: 'var(--ds-gray-900)' }}>
            {sessionId}
          </span>
          {resolvedActorId && (
            <span className="g-badge g-badge-purple geist-mono">
              <span className="g-dot g-dot-purple" />
              Actor: {resolvedActorId}
            </span>
          )}
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          {fromAnalysis !== 'user' && resolvedActorId && (
            <button
              type="button"
              className="g-btn g-btn-primary"
              onClick={() => onOpenActor(resolvedActorId)}
            >
              <UserCheck size={14} /> 查看用户旅程
            </button>
          )}
          <button
            type="button"
            className="g-btn g-btn-ghost v-icon-btn"
            onClick={() => setLocalRefresh((v) => v + 1)}
            disabled={replayLoading}
            aria-label="刷新会话回放"
            title="刷新会话回放"
          >
            <RefreshCw size={14} className={replayLoading ? 'v-spin' : undefined} />
          </button>
        </div>
      </div>

      <div className="v-replay-split">
        <ReplayViewer
          stream={replayStream}
          loading={replayLoading}
          timelineEvents={sessionEvents}
          seekTarget={seekTarget}
          onSelectTab={(tid) => void handleSwitchReplayTab(tid)}
          onSelectEvent={handleSelectTimelineEvent}
        />

        <section className="g-card" style={{ overflow: 'hidden' }}>
          <div className="v-card-head">
            <span className="v-card-title">
              行为时间轴{' '}
              <span
                className="geist-mono"
                style={{ color: 'var(--ds-gray-700)', fontWeight: 400 }}
              >
                ({filteredSessionEvents.length})
              </span>
            </span>
            <div className="g-segmented">
              {(
                [
                  ['all', '全部'],
                  ['custom', '自定义'],
                  ['errors', '异常'],
                  ['nav', '导航'],
                ] as Array<[TimelineFilter, string]>
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={timelineFilter === k ? 'active' : ''}
                  onClick={() => setTimelineFilter(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="v-log-list" data-testid="session-timeline">
            {!replayLoading && !sessionEvents.length && (
              <div className="v-empty">未加载到会话事件，请返回后重试。</div>
            )}
            {filteredSessionEvents.map((ev) => {
              const isSelected = selectedEventId === ev.event_id;
              const hasProps =
                Object.keys(ev.props_str).length > 0 || Object.keys(ev.props_num).length > 0;
              return (
                <div
                  key={ev.event_id}
                  ref={isSelected ? eventRowRef : undefined}
                  className={`v-log-row ${isSelected ? 'selected' : ''}`}
                  onClick={() => handleSelectTimelineEvent(ev)}
                >
                  <div className="v-log-top">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                      <span className={`g-dot g-dot-${eventColor(ev)}`} />
                      <span className={`g-badge g-badge-${eventColor(ev)} geist-mono`}>
                        {ev.event_name}
                      </span>
                      <span
                        className="geist-mono"
                        style={{
                          fontSize: 11.5,
                          color: 'var(--ds-gray-900)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        #{ev.seq_id} {ev.url_path}
                      </span>
                    </div>
                    <span
                      className="geist-mono"
                      style={{ fontSize: 11, color: 'var(--ds-gray-700)', flexShrink: 0 }}
                    >
                      {formatTime(ev.event_time)}
                    </span>
                  </div>

                  {(ev.event_type === '$pageleave' || ev.event_type === '$heartbeat') && (
                    <div
                      className="tabular-nums"
                      style={{
                        fontSize: 12,
                        color: 'var(--ds-gray-900)',
                        marginTop: 5,
                        paddingLeft: 13,
                      }}
                    >
                      {ev.event_type === '$heartbeat' ? '活跃切片' : '活跃停留'}{' '}
                      <strong style={{ color: 'var(--ds-gray-1000)' }}>
                        {(ev.active_duration_ms / 1000).toFixed(1)}s
                      </strong>
                      {' · '}最大滚动{' '}
                      <strong style={{ color: 'var(--ds-gray-1000)' }}>{ev.max_scroll_pct}%</strong>
                    </div>
                  )}

                  {ev.event_type === '$network' && (
                    <div style={{ marginTop: 6, paddingLeft: 13 }}>
                      <div
                        style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
                      >
                        <span className="g-badge g-badge-amber geist-mono">
                          HTTP {ev.http_status}
                        </span>
                        <span
                          className="geist-mono"
                          style={{ fontSize: 11.5, color: 'var(--ds-gray-900)' }}
                        >
                          {ev.net_duration_ms}ms
                        </span>
                        {ev.trace_id && (
                          <span className="g-badge g-badge-blue geist-mono">
                            trace: {ev.trace_id.slice(0, 12)}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--ds-amber-900)', marginTop: 4 }}>
                        {ev.error_message}
                      </div>
                    </div>
                  )}

                  {ev.event_type === '$error' && (
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--ds-red-900)',
                        marginTop: 5,
                        paddingLeft: 13,
                      }}
                    >
                      {ev.error_message}
                    </div>
                  )}

                  {hasProps && (
                    <pre className="v-log-json geist-mono">
                      {JSON.stringify(
                        { ...ev.props_str, ...ev.props_num },
                        (k, v) =>
                          k === 'breadcrumbs' || k === 'stack'
                            ? `${String(v).slice(0, 120)}...`
                            : v,
                        2
                      )}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </>
  );
};

export default SessionDetailView;
