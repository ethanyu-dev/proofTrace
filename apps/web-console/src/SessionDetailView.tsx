import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Link2,
  RefreshCw,
  UserCheck,
} from 'lucide-react';
import type { TimelineEvent } from '@prooftrace/protocol';
import { consoleApi, type ReplayStreamResponse } from './api';
import { formatDateTime, formatTime } from './format';
import { mergeReplayStreamSegment, ReplayViewer } from './ReplayViewer';
import {
  buildProjectSessionDetailPath,
  buildProjectSessionsPath,
  buildProjectStabilityIssueDetailPath,
  type SessionRouteState,
} from './routes';
import {
  eventColor,
  findActiveTimelineEventId,
  formatReplayOffset,
  isFailure,
} from './timeline';

type TimelineFilter = 'all' | 'custom' | 'errors' | 'network' | 'nav';

const INITIAL_VISIBLE_EVENTS = 250;
const VISIBLE_EVENTS_STEP = 250;

interface ParsedBreadcrumb {
  ts?: number;
  category?: string;
  message?: string;
  level?: string;
}

function tryParseBreadcrumbs(raw: string): ParsedBreadcrumb[] | null {
  if (!raw || raw.trim()[0] !== '[') return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    if (typeof parsed[0] !== 'object' || parsed[0] === null) return null;
    return parsed as ParsedBreadcrumb[];
  } catch {
    return null;
  }
}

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
  const initialTabParam = searchParams.get('tab') ?? routeState?.targetEvent?.tab_id ?? undefined;
  const initialEventParam = searchParams.get('event') ?? routeState?.targetEvent?.event_id ?? null;
  const initialTimeParamRaw = searchParams.get('t');
  const initialTimeParam =
    initialTimeParamRaw !== null && Number.isFinite(Number(initialTimeParamRaw)) && Number(initialTimeParamRaw) >= 0
      ? Number(initialTimeParamRaw)
      : null;

  const [sessionEvents, setSessionEvents] = useState<TimelineEvent[]>([]);
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>('all');
  const [replayStream, setReplayStream] = useState<ReplayStreamResponse | null>(null);
  const [streamResetKey, setStreamResetKey] = useState(0);
  const [replayLoading, setReplayLoading] = useState(true);
  const [loadingNextSegment, setLoadingNextSegment] = useState(false);
  const [expandedEventProps, setExpandedEventProps] = useState<Record<string, boolean>>({});
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);
  const [localRefresh, setLocalRefresh] = useState(0);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(initialEventParam);
  const [seekTarget, setSeekTarget] = useState<{ offsetMs: number; nonce: number; play?: boolean } | null>(null);
  const [playbackOffsetMs, setPlaybackOffsetMs] = useState(initialTimeParam ?? 0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [followPlayback, setFollowPlayback] = useState(true);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_EVENTS);

  const sessionRequestRef = useRef(0);
  const replayStreamRef = useRef<ReplayStreamResponse | null>(null);
  replayStreamRef.current = replayStream;
  const loadingSegmentRef = useRef(false);
  const initialTabRef = useRef(initialTabParam);
  const initialEventRef = useRef(initialEventParam);
  const initialTimeRef = useRef(initialTimeParam);
  const targetEventRef = useRef(routeState?.targetEvent);
  initialTabRef.current = initialTabParam;
  initialEventRef.current = initialEventParam;
  initialTimeRef.current = initialTimeParam;
  targetEventRef.current = routeState?.targetEvent;

  const flashCopied = useCallback((key: string) => {
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    let active = true;
    const id = ++sessionRequestRef.current;
    const targetEvent = targetEventRef.current;
    const targetEventId = initialEventRef.current;
    const targetTabId = initialTabRef.current;
    const targetTimeMs = initialTimeRef.current;

    setSessionEvents([]);
    setSelectedEventId(targetEventId);
    setTimelineFilter('all');
    setSeekTarget(null);
    setReplayStream(null);
    setStreamResetKey((k) => k + 1);
    loadingSegmentRef.current = false;
    setLoadingNextSegment(false);
    setTimelineError(null);
    setReplayError(null);
    setExpandedEventProps({});
    setPlaybackOffsetMs(targetTimeMs ?? 0);
    setVisibleCount(INITIAL_VISIBLE_EVENTS);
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
        setTimelineError(tlRes.reason instanceof Error ? tlRes.reason.message : '加载事件时间轴失败');
      }

      if (rpRes.status === 'fulfilled') {
        const stream = rpRes.value;
        setReplayStream(stream);
        const matchedEvent =
          targetEvent ??
          (targetEventId ? loadedEvents.find((ev) => ev.event_id === targetEventId) : undefined);
        if (targetTimeMs !== null && stream.events.length >= 2) {
          setSeekTarget({ offsetMs: targetTimeMs, nonce: Date.now(), play: false });
          setPlaybackOffsetMs(targetTimeMs);
        } else if (
          matchedEvent &&
          stream.tab_id === matchedEvent.tab_id &&
          stream.events.length >= 2 &&
          matchedEvent.client_ts >= stream.start_client_ts &&
          matchedEvent.client_ts <= stream.end_client_ts
        ) {
          const offsetMs = Math.max(0, matchedEvent.client_ts - stream.start_client_ts - 2000);
          setSeekTarget({ offsetMs, nonce: Date.now(), play: true });
          setPlaybackOffsetMs(offsetMs);
        }
      } else {
        onAuthExpired(rpRes.reason);
        setReplayStream(null);
        const status = (rpRes.reason as { status?: number } | null)?.status;
        if (status && status !== 404) {
          setReplayError(rpRes.reason instanceof Error ? rpRes.reason.message : '加载回放录像失败');
        }
      }
      setReplayLoading(false);
      onLoadingChange?.(false);
    });

    return () => {
      active = false;
      onLoadingChange?.(false);
    };
  }, [projectId, sessionId, refreshVersion, localRefresh, onAuthExpired, onLoadingChange]);

  const livePlaybackEventId = useMemo(() => {
    if (!replayStream || replayStream.events.length < 2) return null;
    return findActiveTimelineEventId(
      sessionEvents,
      replayStream.tab_id,
      replayStream.start_client_ts,
      playbackOffsetMs
    );
  }, [sessionEvents, replayStream, playbackOffsetMs]);

  const errorEvents = useMemo(
    () => sessionEvents.filter((ev) => isFailure(ev)),
    [sessionEvents]
  );

  const filteredSessionEvents = useMemo(() => {
    return sessionEvents.filter((ev) => {
      if (timelineFilter === 'custom') return ev.event_type === 'custom';
      if (timelineFilter === 'errors') return isFailure(ev);
      if (timelineFilter === 'network') {
        return ev.event_type === '$network' || ev.event_name === '$api_action';
      }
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
  }, [sessionEvents, timelineFilter]);

  const highlightedEventId = isPlaying && followPlayback ? livePlaybackEventId : selectedEventId ?? livePlaybackEventId;

  // Ensure highlighted row is within visible slice for large sessions
  useEffect(() => {
    if (!highlightedEventId) return;
    const idx = filteredSessionEvents.findIndex((ev) => ev.event_id === highlightedEventId);
    if (idx >= visibleCount) {
      setVisibleCount(idx + 50);
    }
  }, [highlightedEventId, filteredSessionEvents, visibleCount]);

  const activeRowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (replayLoading) return;
    if (isPlaying && followPlayback && livePlaybackEventId) {
      activeRowRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    } else if (!isPlaying && selectedEventId) {
      activeRowRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [replayLoading, selectedEventId, livePlaybackEventId, isPlaying, followPlayback]);

  const handleSwitchReplayTab = useCallback(
    async (tabId: string, seekEventClientTs?: number) => {
      if (!sessionId) return;
      const id = ++sessionRequestRef.current;
      loadingSegmentRef.current = false;
      setLoadingNextSegment(false);
      setReplayLoading(true);
      setReplayError(null);
      setSeekTarget(null);
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('tab', tabId);
          next.delete('t');
          return next;
        },
        { replace: true }
      );
      try {
        const stream = await consoleApi.getReplayStream(projectId, sessionId, tabId);
        if (id === sessionRequestRef.current) {
          setReplayStream(stream);
          setStreamResetKey((k) => k + 1);
          if (
            seekEventClientTs !== undefined &&
            stream.events.length >= 2 &&
            seekEventClientTs >= stream.start_client_ts &&
            seekEventClientTs <= stream.end_client_ts
          ) {
            const offsetMs = Math.max(0, seekEventClientTs - stream.start_client_ts - 2000);
            setSeekTarget({ offsetMs, nonce: Date.now(), play: true });
            setPlaybackOffsetMs(offsetMs);
          } else {
            setPlaybackOffsetMs(0);
          }
        }
      } catch (err) {
        if (id === sessionRequestRef.current) {
          onAuthExpired(err);
          setReplayError(err instanceof Error ? err.message : '切换录像标签页失败');
        }
      } finally {
        if (id === sessionRequestRef.current) setReplayLoading(false);
      }
    },
    [projectId, sessionId, setSearchParams, onAuthExpired]
  );

  const handleLoadNextSegment = useCallback(
    async (fromTs: number, chunkOffset?: number) => {
      const current = replayStreamRef.current;
      if (!sessionId || !current || loadingSegmentRef.current) return;
      const activeSessionReq = sessionRequestRef.current;
      const effectiveChunkOffset =
        chunkOffset ?? current.next_chunk_offset ?? current.loaded_chunks;
      loadingSegmentRef.current = true;
      setLoadingNextSegment(true);
      setReplayError(null);
      try {
        const nextStream = await consoleApi.getReplayStream(
          projectId,
          sessionId,
          current.tab_id,
          effectiveChunkOffset === undefined ? fromTs : undefined,
          effectiveChunkOffset
        );
        if (activeSessionReq === sessionRequestRef.current) {
          setReplayStream((prev) => mergeReplayStreamSegment(prev, nextStream));
        }
      } catch (err) {
        if (activeSessionReq === sessionRequestRef.current) {
          onAuthExpired(err);
          setReplayError(err instanceof Error ? err.message : '加载后续录像分片失败');
        }
      } finally {
        if (activeSessionReq === sessionRequestRef.current) {
          loadingSegmentRef.current = false;
          setLoadingNextSegment(false);
        }
      }
    },
    [projectId, sessionId, onAuthExpired]
  );

  const handleSelectTimelineEvent = useCallback(
    (ev: TimelineEvent) => {
      setSelectedEventId(ev.event_id);
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('event', ev.event_id);
          if (ev.tab_id) next.set('tab', ev.tab_id);
          if (replayStream && ev.tab_id === replayStream.tab_id) {
            const offsetMs = Math.max(0, ev.client_ts - replayStream.start_client_ts - 2000);
            next.set('t', String(Math.round(offsetMs)));
          }
          return next;
        },
        { replace: true }
      );
      if (replayStream && ev.tab_id === replayStream.tab_id) {
        const offsetMs = Math.max(0, ev.client_ts - replayStream.start_client_ts - 2000);
        setSeekTarget({ offsetMs, nonce: Date.now(), play: true });
        setPlaybackOffsetMs(offsetMs);
      } else if (
        replayStream &&
        ev.tab_id &&
        ev.tab_id !== replayStream.tab_id &&
        replayStream.available_tabs.includes(ev.tab_id)
      ) {
        void handleSwitchReplayTab(ev.tab_id, ev.client_ts);
      } else if (ev.seek_replay_offset_ms >= 0) {
        setSeekTarget({ offsetMs: ev.seek_replay_offset_ms, nonce: Date.now(), play: true });
        setPlaybackOffsetMs(ev.seek_replay_offset_ms);
      }
    },
    [replayStream, setSearchParams, handleSwitchReplayTab]
  );

  const handleJumpError = useCallback(
    (direction: 'prev' | 'next') => {
      if (errorEvents.length === 0) return;
      const anchorId = selectedEventId ?? livePlaybackEventId;
      const curIdx = anchorId ? errorEvents.findIndex((e) => e.event_id === anchorId) : -1;
      let nextIdx: number;
      if (curIdx === -1) {
        nextIdx = direction === 'next' ? 0 : errorEvents.length - 1;
      } else if (direction === 'next') {
        nextIdx = (curIdx + 1) % errorEvents.length;
      } else {
        nextIdx = (curIdx - 1 + errorEvents.length) % errorEvents.length;
      }
      const target = errorEvents[nextIdx];
      if (target) {
        handleSelectTimelineEvent(target);
      }
    },
    [errorEvents, selectedEventId, livePlaybackEventId, handleSelectTimelineEvent]
  );

  const handleReplayTimeUpdate = useCallback((offsetMs: number, playing: boolean) => {
    setPlaybackOffsetMs(offsetMs);
    setIsPlaying(playing);
  }, []);

  const handleCopyShareLink = useCallback(() => {
    const relPath = buildProjectSessionDetailPath(projectId, sessionId, {
      tabId: replayStream?.tab_id,
      eventId: selectedEventId ?? livePlaybackEventId ?? undefined,
      offsetMs: replayStream ? Math.round(playbackOffsetMs) : undefined,
    });
    const shareUrl = `${window.location.origin}${relPath}`;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(shareUrl).then(() => flashCopied('share'));
    } else {
      flashCopied('share');
    }
  }, [projectId, sessionId, replayStream, selectedEventId, livePlaybackEventId, playbackOffsetMs, flashCopied]);

  const resolvedActorId =
    routeState?.resolvedActorId ||
    sessionEvents.find((ev) => ev.user_id)?.user_id ||
    sessionEvents[0]?.anonymous_id ||
    '';

  const sessionMeta = useMemo(() => {
    if (sessionEvents.length === 0) return null;
    const first = sessionEvents[0];
    const last = sessionEvents[sessionEvents.length - 1];
    let totalActiveMs = 0;
    let pvCount = 0;
    let jsErrors = 0;
    let apiErrors = 0;
    let brand = '';
    let runtimeMode = '';
    let releaseVersion = '';
    for (const ev of sessionEvents) {
      totalActiveMs += ev.active_duration_ms || 0;
      if (ev.event_type === '$pageview') pvCount++;
      if (ev.event_type === '$error') jsErrors++;
      if (
        ev.event_type === '$network' &&
        (ev.http_status >= 400 || (ev.http_status === 0 && ev.event_name === '$api_error'))
      ) {
        apiErrors++;
      }
      if (!brand && ev.props_str?.brand) brand = ev.props_str.brand;
      if (!runtimeMode && ev.props_str?.runtime_mode) runtimeMode = ev.props_str.runtime_mode;
      if (!releaseVersion && ev.release_version) releaseVersion = ev.release_version;
    }
    return {
      startTime: first.event_time,
      entryPath: first.url_path || '/',
      exitPath: last.url_path || '/',
      browser: first.browser_name || 'Unknown',
      os: first.os_name || '',
      device: first.device_type || 'desktop',
      brand,
      runtimeMode,
      releaseVersion,
      totalActiveMs,
      pvCount,
      jsErrors,
      apiErrors,
    };
  }, [sessionEvents]);

  const handleBack = () => {
    navigate(buildProjectSessionsPath(projectId));
  };

  const visibleEvents = filteredSessionEvents.slice(0, visibleCount);
  const remainingCount = filteredSessionEvents.length - visibleEvents.length;

  return (
    <>
      <div className="v-page-head">
        <div className="v-session-identity">
          <button type="button" className="g-btn" onClick={handleBack}>
            <ArrowLeft size={14} /> 返回列表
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

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="g-btn g-btn-sm"
            onClick={handleCopyShareLink}
            title="复制包含当前回放时间戳的直达链接"
          >
            {copiedKey === 'share' ? <Check size={13} /> : <Link2 size={13} />}
            {copiedKey === 'share'
              ? '已复制时间点链接'
              : replayStream
                ? `复制时刻 (${formatReplayOffset(playbackOffsetMs)})`
                : '复制链接'}
          </button>
          {resolvedActorId && (
            <button
              type="button"
              className="g-btn g-btn-primary"
              onClick={() => onOpenActor(resolvedActorId)}
            >
              <UserCheck size={14} /> 查看该用户会话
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

      {sessionMeta && (
        <div className="v-session-meta-strip" data-testid="session-meta-strip">
          <span className="geist-mono" style={{ color: 'var(--ds-gray-900)' }}>
            {formatDateTime(sessionMeta.startTime)}
          </span>
          <span className="v-meta-sep">·</span>
          <span className="geist-mono">
            {sessionMeta.entryPath} → {sessionMeta.exitPath}
          </span>
          <span className="v-meta-sep">·</span>
          <span>
            {sessionMeta.browser}
            {sessionMeta.os ? ` / ${sessionMeta.os}` : ''} · {sessionMeta.device}
          </span>
          <span className="v-meta-sep">·</span>
          <span className="tabular-nums">
            {sessionMeta.pvCount} PV · 活跃 {(sessionMeta.totalActiveMs / 1000).toFixed(1)}s
          </span>
          {sessionMeta.brand && (
            <span className="g-badge g-badge-blue geist-mono">brand: {sessionMeta.brand}</span>
          )}
          {sessionMeta.runtimeMode && (
            <span className="g-badge g-badge-purple geist-mono">{sessionMeta.runtimeMode}</span>
          )}
          {sessionMeta.releaseVersion && (
            <span className="g-badge g-badge-gray geist-mono">v{sessionMeta.releaseVersion}</span>
          )}
          {errorEvents.length > 0 && (
            <button
              type="button"
              className="g-btn g-btn-sm"
              style={{ marginLeft: 'auto', color: 'var(--ds-red-900)' }}
              onClick={() => {
                setTimelineFilter('errors');
                handleSelectTimelineEvent(errorEvents[0]);
              }}
            >
              <AlertTriangle size={12} /> 跳至首个异常 ({sessionMeta.jsErrors} JS / {sessionMeta.apiErrors} API)
            </button>
          )}
        </div>
      )}

      {(timelineError || replayError) && (
        <div className="v-callout v-callout-error" role="alert" style={{ marginBottom: 14 }}>
          <span>{timelineError || replayError}</span>
          <button
            type="button"
            className="g-btn g-btn-sm"
            onClick={() => setLocalRefresh((n) => n + 1)}
          >
            重试
          </button>
        </div>
      )}

      <div className="v-replay-split">
        <ReplayViewer
          projectId={projectId}
          stream={replayStream}
          resetKey={streamResetKey}
          loading={replayLoading}
          loadingMore={loadingNextSegment}
          timelineEvents={sessionEvents}
          seekTarget={seekTarget}
          activeEventId={highlightedEventId}
          errorCount={errorEvents.length}
          onSelectTab={(tid) => void handleSwitchReplayTab(tid)}
          onSelectEvent={handleSelectTimelineEvent}
          onTimeUpdate={handleReplayTimeUpdate}
          onLoadNextSegment={(fromTs, chunkOffset) => void handleLoadNextSegment(fromTs, chunkOffset)}
          onJumpError={handleJumpError}
        />

        <section className="g-card" style={{ overflow: 'hidden' }}>
          <div className="v-card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="v-card-title">
                行为时间轴{' '}
                <span
                  className="geist-mono"
                  style={{ color: 'var(--ds-gray-700)', fontWeight: 400 }}
                >
                  ({filteredSessionEvents.length})
                </span>
              </span>
              {errorEvents.length > 0 && (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <button
                    type="button"
                    className="g-btn g-btn-sm g-btn-ghost"
                    onClick={() => handleJumpError('prev')}
                    title="上一个异常 (P)"
                    aria-label="上一个异常"
                  >
                    <ChevronLeft size={13} />
                  </button>
                  <button
                    type="button"
                    className="g-btn g-btn-sm g-btn-ghost"
                    onClick={() => handleJumpError('next')}
                    title="下一个异常 (N)"
                    aria-label="下一个异常"
                  >
                    异常 <ChevronRight size={13} />
                  </button>
                </div>
              )}
              {replayStream && (
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    fontSize: 11.5,
                    color: 'var(--ds-gray-900)',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={followPlayback}
                    onChange={(e) => setFollowPlayback(e.target.checked)}
                  />
                  跟随播放
                </label>
              )}
            </div>
            <div className="g-segmented">
              {(
                [
                  ['all', '全部'],
                  ['custom', '自定义'],
                  ['errors', '异常'],
                  ['network', '网络'],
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
            {visibleEvents.map((ev) => {
              const isSelected = selectedEventId === ev.event_id;
              const isLivePlaying = livePlaybackEventId === ev.event_id;
              const shouldAttachRef =
                (isPlaying && followPlayback && isLivePlaying) ||
                ((!isPlaying || !followPlayback) && isSelected);
              const propsStr = ev.props_str ?? {};
              const propsNum = ev.props_num ?? {};
              const hasProps =
                Object.keys(propsStr).length > 0 || Object.keys(propsNum).length > 0;
              const rowClass = [
                'v-log-row',
                isSelected ? 'selected' : '',
                isLivePlaying ? 'playing' : '',
              ]
                .filter(Boolean)
                .join(' ');

              return (
                <div
                  key={ev.event_id}
                  ref={shouldAttachRef ? activeRowRef : undefined}
                  className={rowClass}
                  onClick={() => handleSelectTimelineEvent(ev)}
                >
                  <div className="v-log-top">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                      <span className={`g-dot g-dot-${eventColor(ev)}`} />
                      <span className={`g-badge g-badge-${eventColor(ev)} geist-mono`}>
                        {ev.event_name}
                      </span>
                      {isLivePlaying && (
                        <span className="g-badge g-badge-green geist-mono" style={{ fontSize: 10 }}>
                          PLAY
                        </span>
                      )}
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
                        <span
                          className={`g-badge ${
                            ev.http_status >= 400 || ev.http_status === 0
                              ? 'g-badge-amber'
                              : 'g-badge-green'
                          } geist-mono`}
                        >
                          HTTP {ev.http_status}
                        </span>
                        <span
                          className="geist-mono"
                          style={{ fontSize: 11.5, color: 'var(--ds-gray-900)' }}
                        >
                          {ev.net_duration_ms}ms
                        </span>
                        {propsStr.biz_success === 'false' && (
                          <span className="g-badge g-badge-red geist-mono">biz_error</span>
                        )}
                        {ev.trace_id && (
                          <button
                            type="button"
                            className="g-badge g-badge-blue geist-mono"
                            style={{ border: 0, cursor: 'pointer' }}
                            title={`复制完整 trace_id: ${ev.trace_id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (navigator.clipboard?.writeText) {
                                void navigator.clipboard
                                  .writeText(ev.trace_id)
                                  .then(() => flashCopied(`trace:${ev.event_id}`));
                              }
                            }}
                          >
                            {copiedKey === `trace:${ev.event_id}` ? (
                              <Check size={10} />
                            ) : (
                              <Copy size={10} />
                            )}
                            trace: {ev.trace_id.slice(0, 12)}
                          </button>
                        )}
                      </div>
                      {ev.error_message && (
                        <div style={{ fontSize: 12, color: 'var(--ds-amber-900)', marginTop: 4 }}>
                          {ev.error_message}
                        </div>
                      )}
                    </div>
                  )}

                  {ev.event_type === '$error' && (
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--ds-red-900)',
                        marginTop: 5,
                        paddingLeft: 13,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span>{ev.error_message}</span>
                      {ev.error_fingerprint && (
                        <button
                          type="button"
                          className="g-btn g-btn-sm g-btn-ghost"
                          onClick={(e) => {
                            e.stopPropagation();
                            navigate(
                              buildProjectStabilityIssueDetailPath(projectId, ev.error_fingerprint)
                            );
                          }}
                        >
                          查看 Issue 详情
                        </button>
                      )}
                    </div>
                  )}

                  {hasProps && (() => {
                    const stackText = typeof propsStr.stack === 'string' ? propsStr.stack : '';
                    const breadcrumbsRaw =
                      typeof propsStr.breadcrumbs === 'string' ? propsStr.breadcrumbs : '';
                    const hasLongDebug = stackText.length > 120 || breadcrumbsRaw.length > 120;
                    const isExpanded = Boolean(expandedEventProps[ev.event_id]);
                    const parsedCrumbs = isExpanded ? tryParseBreadcrumbs(breadcrumbsRaw) : null;

                    const displayProps: Record<string, unknown> = { ...propsStr, ...propsNum };
                    if (isExpanded && stackText) {
                      delete displayProps.stack;
                    }
                    if (isExpanded && parsedCrumbs) {
                      delete displayProps.breadcrumbs;
                    }
                    if (!isExpanded) {
                      if (stackText.length > 120) {
                        displayProps.stack = `${stackText.slice(0, 120)}... (点击展开完整堆栈)`;
                      }
                      if (breadcrumbsRaw.length > 120) {
                        displayProps.breadcrumbs = `${breadcrumbsRaw.slice(0, 120)}... (点击展开完整面包屑)`;
                      }
                    }

                    const remainingKeys = Object.keys(displayProps).length;

                    return (
                      <div style={{ marginTop: 6 }}>
                        {isExpanded && stackText && (
                          <div style={{ marginBottom: 6 }}>
                            <div
                              style={{
                                fontSize: 11,
                                fontWeight: 600,
                                color: 'var(--ds-red-900)',
                                marginBottom: 3,
                              }}
                            >
                              完整异常堆栈 (Stack Trace)
                            </div>
                            <pre
                              className="v-log-json geist-mono"
                              style={{
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                maxHeight: 280,
                                overflowY: 'auto',
                              }}
                            >
                              {stackText}
                            </pre>
                          </div>
                        )}
                        {isExpanded && parsedCrumbs && (
                          <div style={{ marginBottom: 6 }}>
                            <div
                              style={{
                                fontSize: 11,
                                fontWeight: 600,
                                color: 'var(--ds-gray-900)',
                                marginBottom: 3,
                              }}
                            >
                              操作面包屑 (Breadcrumbs · {parsedCrumbs.length})
                            </div>
                            <div className="v-breadcrumbs-list">
                              {parsedCrumbs.map((crumb, idx) => (
                                <div key={idx} className="v-breadcrumb-item geist-mono">
                                  <span style={{ color: 'var(--ds-gray-700)', flexShrink: 0 }}>
                                    {crumb.ts ? formatTime(new Date(crumb.ts).toISOString()) : `#${idx + 1}`}
                                  </span>
                                  {crumb.category && (
                                    <span className="g-badge g-badge-gray">{crumb.category}</span>
                                  )}
                                  <span style={{ wordBreak: 'break-word' }}>
                                    {crumb.message || JSON.stringify(crumb)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                        {remainingKeys > 0 && (
                          <pre
                            className="v-log-json geist-mono"
                            style={
                              isExpanded
                                ? {
                                    whiteSpace: 'pre-wrap',
                                    wordBreak: 'break-word',
                                    maxHeight: 320,
                                    overflowY: 'auto',
                                  }
                                : undefined
                            }
                          >
                            {JSON.stringify(displayProps, null, 2)}
                          </pre>
                        )}
                        {hasLongDebug && (
                          <button
                            type="button"
                            className="g-btn g-btn-sm"
                            style={{ marginTop: 6 }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setExpandedEventProps((prev) => ({
                                ...prev,
                                [ev.event_id]: !prev[ev.event_id],
                              }));
                            }}
                          >
                            {isExpanded ? '收起堆栈与面包屑' : '展开完整堆栈与面包屑'}
                          </button>
                        )}
                      </div>
                    );
                  })()}
                </div>
              );
            })}
            {remainingCount > 0 && (
              <div style={{ padding: 12, textAlign: 'center' }}>
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  onClick={() => setVisibleCount((c) => c + VISIBLE_EVENTS_STEP)}
                >
                  继续加载后续事件（剩余 {remainingCount} 条）
                </button>
              </div>
            )}
          </div>
        </section>
      </div>
    </>
  );
};

export default SessionDetailView;
