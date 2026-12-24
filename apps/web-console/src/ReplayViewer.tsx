import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import type rrwebPlayer from 'rrweb-player';
import type { TimelineEvent } from '@prooftrace/protocol';
import type { ReplayStreamResponse } from './api';
import { buildProjectSettingsPath } from './routes';
import { findActiveTimelineEventId, formatReplayOffset } from './timeline';

export { findActiveTimelineEventId, formatReplayOffset };

type RrwebPlayerCtor = typeof rrwebPlayer;
let rrwebPlayerLoader: Promise<RrwebPlayerCtor> | null = null;

function loadRrwebPlayer(): Promise<RrwebPlayerCtor> {
  if (!rrwebPlayerLoader) {
    rrwebPlayerLoader = Promise.all([
      import('rrweb-player'),
      import('rrweb-player/dist/style.css'),
    ])
      .then(([mod]) => mod.default)
      .catch((err) => {
        // Clear cached loader on transient chunk-load failure so user can retry
        rrwebPlayerLoader = null;
        throw err;
      });
  }
  return rrwebPlayerLoader;
}

interface ReplayViewerProps {
  projectId?: string;
  stream: ReplayStreamResponse | null;
  loading: boolean;
  loadingMore?: boolean;
  timelineEvents: TimelineEvent[];
  seekTarget: { offsetMs: number; nonce: number; play?: boolean } | null;
  activeEventId?: string | null;
  errorCount?: number;
  onSelectTab: (tabId: string) => void;
  onSelectEvent: (ev: TimelineEvent) => void;
  onTimeUpdate?: (offsetMs: number, isPlaying: boolean) => void;
  onLoadNextSegment?: (fromTs: number) => void;
  onJumpError?: (direction: 'prev' | 'next') => void;
}

export type ReplayColorScheme = 'light' | 'dark';

export interface ReplayEnvMeta {
  runtime?: string;
  strategy?: string;
  wujie_id?: string;
  color_scheme?: ReplayColorScheme;
}

export interface ReplayDiagnostics {
  envMeta: ReplayEnvMeta | null;
  hasFullSnapshot: boolean;
  zeroViewportDetected: boolean;
  colorScheme: ReplayColorScheme;
}

export function isMicroFrontendEnv(meta: ReplayEnvMeta | null): meta is ReplayEnvMeta {
  if (!meta) return false;
  if (meta.runtime && meta.runtime !== 'standalone') return true;
  return meta.strategy === 'host_bridge' || meta.strategy === 'cross_realm_host';
}

export function getReplayInsertStyleRules(colorScheme: ReplayColorScheme): string[] {
  // Only supply a pre-<head> light fallback when replaying in light mode:
  // - Prevents WebKit/Safari UA controls/Canvas from inheriting dark defaults while letting
  //   a recorded dark-only page's own <head> color-scheme rule still win via cascade order.
  // - Never inject `:root { color-scheme: dark; }` for dark-OS recordings, because a
  //   light-only site visited on a dark OS still has `color-scheme: normal` (light controls).
  return colorScheme === 'light' ? [':root { color-scheme: light; }'] : [];
}

export function inspectReplayStream(events: unknown[]): ReplayDiagnostics {
  let envMeta: ReplayEnvMeta | null = null;
  let hasFullSnapshot = false;
  let zeroViewportDetected = false;
  let hasValidViewport = false;

  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue;
    const ev = raw as { type?: number; data?: Record<string, unknown> };
    if (ev.type === 2) {
      hasFullSnapshot = true;
    } else if (ev.type === 4 && ev.data) {
      const w = Number(ev.data.width ?? 0);
      const h = Number(ev.data.height ?? 0);
      if (w > 0 && h > 0) {
        hasValidViewport = true;
      } else {
        zeroViewportDetected = true;
      }
    } else if (
      ev.type === 5 &&
      ev.data?.tag === '$prooftrace_replay_env' &&
      ev.data.payload &&
      typeof ev.data.payload === 'object'
    ) {
      envMeta = ev.data.payload as ReplayEnvMeta;
    }
  }

  return {
    envMeta,
    hasFullSnapshot,
    zeroViewportDetected: zeroViewportDetected && !hasValidViewport,
    colorScheme: envMeta?.color_scheme === 'dark' ? 'dark' : 'light',
  };
}

function formatReplayEnvBadge(meta: ReplayEnvMeta): string {
  const runtimeLabel =
    meta.runtime === 'wujie'
      ? 'Wujie'
      : meta.runtime === 'qiankun'
        ? 'qiankun'
        : meta.runtime === 'iframe_cross_origin'
          ? 'Cross-Origin iframe'
          : meta.runtime === 'iframe_same_origin'
            ? 'iframe'
            : meta.runtime || 'MFE';
  const strategyLabel =
    meta.strategy === 'host_bridge'
      ? 'Host Bridge'
      : meta.strategy === 'cross_realm_host'
        ? 'Cross-Realm'
        : meta.strategy === 'native'
          ? 'Native'
          : meta.strategy || '';
  return strategyLabel ? `${runtimeLabel} · ${strategyLabel}` : runtimeLabel;
}

function getMarkerColor(ev: TimelineEvent): string {
  if (ev.event_type === '$error') return 'var(--ds-red-700)';
  if (ev.event_type === '$network' && (ev.http_status >= 400 || ev.http_status === 0)) {
    return 'var(--ds-amber-700)';
  }
  if (ev.event_type === 'custom') return 'var(--ds-blue-700)';
  if (ev.event_type === '$identify') return 'var(--ds-purple-700)';
  return 'var(--ds-green-700)';
}

function measurePlayerSize(containerWidth: number): { width: number; height: number } {
  const width = Math.max(360, Math.min(880, Math.floor(containerWidth - 4)));
  const height = Math.round(width * 0.6);
  return { width, height };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export const ReplayViewer: React.FC<ReplayViewerProps> = ({
  projectId,
  stream,
  loading,
  loadingMore = false,
  timelineEvents,
  seekTarget,
  activeEventId,
  errorCount = 0,
  onSelectTab,
  onSelectEvent,
  onTimeUpdate,
  onLoadNextSegment,
  onJumpError,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<rrwebPlayer | null>(null);
  const seekTargetRef = useRef(seekTarget);
  seekTargetRef.current = seekTarget;
  const onTimeUpdateRef = useRef(onTimeUpdate);
  onTimeUpdateRef.current = onTimeUpdate;
  const onJumpErrorRef = useRef(onJumpError);
  onJumpErrorRef.current = onJumpError;

  const [playerError, setPlayerError] = useState<string | null>(null);
  const [playerLoading, setPlayerLoading] = useState(false);
  const [currentOffsetMs, setCurrentOffsetMs] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);

  const currentOffsetRef = useRef(0);
  const isPlayingRef = useRef(false);
  const lastWidthRef = useRef(0);

  const totalDurationMs = stream
    ? Math.max(1, stream.end_client_ts - stream.start_client_ts)
    : 1;
  const totalDurationRef = useRef(totalDurationMs);
  totalDurationRef.current = totalDurationMs;

  const diagnostics = useMemo(
    () => (stream ? inspectReplayStream(stream.events) : null),
    [stream]
  );
  const replayColorScheme: ReplayColorScheme = diagnostics?.colorScheme ?? 'light';

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;
    container.innerHTML = '';
    playerRef.current = null;
    setPlayerError(null);
    setCurrentOffsetMs(0);
    setIsPlaying(false);
    currentOffsetRef.current = 0;
    isPlayingRef.current = false;

    if (!stream || stream.events.length < 2) {
      setPlayerLoading(false);
      return;
    }

    let cancelled = false;
    let lastEmitTs = 0;
    let lastEmitOffset = -1;
    setPlayerLoading(true);

    void loadRrwebPlayer()
      .then((RrwebPlayer) => {
        if (cancelled || !mountRef.current) return;
        const { width, height } = measurePlayerSize(container.clientWidth || 720);
        lastWidthRef.current = width;
        const instance = new RrwebPlayer({
          target: container,
          props: {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            events: stream.events as any,
            width,
            height,
            autoPlay: false,
            showController: true,
            skipInactive: true,
            UNSAFE_replayCanvas: false,
            insertStyleRules: getReplayInsertStyleRules(replayColorScheme),
          },
        });
        playerRef.current = instance;

        try {
          instance.addEventListener('ui-update-current-time', (detail: unknown) => {
            if (cancelled) return;
            const rawPayload =
              typeof detail === 'object' && detail !== null
                ? (detail as { payload?: unknown }).payload
                : detail;
            const nextMs = Number(rawPayload);
            if (!Number.isFinite(nextMs) || nextMs < 0) return;

            currentOffsetRef.current = nextMs;
            const now = performance.now();
            const jumped = Math.abs(nextMs - lastEmitOffset) >= 400;
            if (jumped || now - lastEmitTs >= 140) {
              lastEmitTs = now;
              lastEmitOffset = nextMs;
              setCurrentOffsetMs(nextMs);
              onTimeUpdateRef.current?.(nextMs, isPlayingRef.current);
            }
          });

          instance.addEventListener('ui-update-player-state', (detail: unknown) => {
            if (cancelled) return;
            const rawState =
              typeof detail === 'object' && detail !== null
                ? (detail as { payload?: unknown }).payload
                : detail;
            const nextPlaying = rawState === 'playing';
            isPlayingRef.current = nextPlaying;
            setIsPlaying(nextPlaying);
            onTimeUpdateRef.current?.(currentOffsetRef.current, nextPlaying);
          });
        } catch {
          // Ignore listener attachment failures on mocked/legacy player builds
        }

        if (seekTargetRef.current) {
          try {
            const targetMs = Math.max(0, seekTargetRef.current.offsetMs);
            instance.goto(targetMs, seekTargetRef.current.play ?? true);
            currentOffsetRef.current = targetMs;
            setCurrentOffsetMs(targetMs);
            onTimeUpdateRef.current?.(targetMs, seekTargetRef.current.play ?? true);
          } catch {
            // Ignore seek failure during init
          }
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setPlayerError(err instanceof Error ? err.message : 'Failed to initialize rrweb-player');
      })
      .finally(() => {
        if (!cancelled) setPlayerLoading(false);
      });

    return () => {
      cancelled = true;
      if (playerRef.current) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (playerRef.current as any).$destroy?.();
        } catch {
          // Ignore teardown
        }
        playerRef.current = null;
      }
      container.innerHTML = '';
    };
  }, [stream, replayColorScheme]);

  // Responsive player sizing via ResizeObserver
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    let frameId = 0;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const contentWidth = entry.contentRect.width;
      if (!contentWidth || !playerRef.current) return;
      const { width, height } = measurePlayerSize(contentWidth);
      if (Math.abs(width - lastWidthRef.current) < 20) return;
      lastWidthRef.current = width;
      cancelAnimationFrame(frameId);
      frameId = requestAnimationFrame(() => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (playerRef.current as any)?.$set?.({ width, height });
          playerRef.current?.triggerResize?.();
        } catch {
          // Ignore resize errors when player is mid-teardown
        }
      });
    });
    ro.observe(stage);
    return () => {
      cancelAnimationFrame(frameId);
      ro.disconnect();
    };
  }, [stream]);

  useEffect(() => {
    if (!seekTarget || !playerRef.current) return;
    try {
      const targetMs = Math.max(0, seekTarget.offsetMs);
      playerRef.current.goto(targetMs, seekTarget.play ?? true);
      currentOffsetRef.current = targetMs;
      setCurrentOffsetMs(targetMs);
      onTimeUpdateRef.current?.(targetMs, seekTarget.play ?? true);
    } catch {
      // Ignore if not mounted
    }
  }, [seekTarget]);

  // Keyboard shortcuts for rapid playback investigation
  useEffect(() => {
    if (!stream || stream.events.length < 2) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
      const player = playerRef.current;
      if (!player) return;

      if (e.code === 'Space') {
        e.preventDefault();
        try {
          player.toggle();
        } catch {
          // ignore
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const nextMs = Math.max(0, currentOffsetRef.current - 5_000);
        try {
          player.goto(nextMs, isPlayingRef.current);
          currentOffsetRef.current = nextMs;
          setCurrentOffsetMs(nextMs);
          onTimeUpdateRef.current?.(nextMs, isPlayingRef.current);
        } catch {
          // ignore
        }
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        const nextMs = Math.min(totalDurationRef.current, currentOffsetRef.current + 5_000);
        try {
          player.goto(nextMs, isPlayingRef.current);
          currentOffsetRef.current = nextMs;
          setCurrentOffsetMs(nextMs);
          onTimeUpdateRef.current?.(nextMs, isPlayingRef.current);
        } catch {
          // ignore
        }
      } else if (e.key === 'n' || e.key === 'N' || e.key === 'e' || e.key === 'E') {
        if (onJumpErrorRef.current) {
          e.preventDefault();
          onJumpErrorRef.current('next');
        }
      } else if (e.key === 'p' || e.key === 'P') {
        if (onJumpErrorRef.current) {
          e.preventDefault();
          onJumpErrorRef.current('prev');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [stream]);

  const tabEvents = useMemo(
    () => (stream ? timelineEvents.filter((e) => e.tab_id === stream.tab_id) : []),
    [stream, timelineEvents]
  );

  if (loading) {
    return (
      <div className="v-player-card">
        <div className="v-empty">正在从对象存储流式加载 rrweb 录像分片...</div>
      </div>
    );
  }

  if (!stream || stream.events.length < 2 || !diagnostics) {
    return (
      <div className="v-player-card">
        <div className="v-empty">
          当前会话暂无足够可回放的 DOM 录制帧（可能处于 <code className="geist-mono">on_error</code>{' '}
          未触发缓冲模式）。
        </div>
      </div>
    );
  }

  const playheadPct = Math.max(0, Math.min(100, (currentOffsetMs / totalDurationMs) * 100));

  return (
    <div className="v-player-card">
      <div className="v-card-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span className="g-badge g-badge-green">
            <span className="g-dot g-dot-green" />
            rrweb Visual Replay
          </span>
          {isMicroFrontendEnv(diagnostics.envMeta) && (
            <span
              className="g-badge g-badge-blue"
              title={
                diagnostics.envMeta.wujie_id
                  ? `Micro-frontend sub-app: ${diagnostics.envMeta.wujie_id}`
                  : 'Micro-frontend replay strategy'
              }
            >
              {formatReplayEnvBadge(diagnostics.envMeta)}
            </span>
          )}
          <span className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-900)' }}>
            {stream.loaded_chunks}/{stream.total_chunks} chunks · {stream.events.length} frames ·{' '}
            {formatReplayOffset(currentOffsetMs)} / {formatReplayOffset(totalDurationMs)}
          </span>
        </div>

        {stream.available_tabs.length > 1 && (
          <div className="g-segmented">
            {stream.available_tabs.map((tid, idx) => (
              <button
                key={tid}
                type="button"
                className={tid === stream.tab_id ? 'active' : ''}
                onClick={() => onSelectTab(tid)}
              >
                Tab {idx + 1}
              </button>
            ))}
          </div>
        )}
      </div>

      <div ref={stageRef} className="v-player-stage">
        <div style={{ width: '100%' }}>
          {(!diagnostics.hasFullSnapshot || diagnostics.zeroViewportDetected) && (
            <div
              style={{
                padding: '8px 12px',
                marginBottom: 8,
                borderRadius: 6,
                fontSize: 12,
                background: 'var(--ds-amber-100, rgba(245, 166, 35, 0.12))',
                color: 'var(--ds-amber-900, #b45309)',
                border: '1px solid var(--ds-amber-400, rgba(245, 166, 35, 0.35))',
              }}
            >
              {!diagnostics.hasFullSnapshot
                ? '诊断提示：当前录像分片缺少 FullSnapshot 关键帧，画面可能无法渲染（建议检查是否处于微前端保活切换或首片尚未上报）。'
                : '诊断提示：检测到录制视口为 0×0，常见于旧版 SDK 在 Wujie 隐藏 JS iframe 内直接录制；请升级 @prooftrace/sdk-web 启用微前端跨 Realm / 宿主桥接录制。'}
            </div>
          )}
          {stream.css_diagnostics &&
            (stream.css_diagnostics.blocked_external_stylesheets > 0 ||
              stream.css_diagnostics.blocked_imports > 0) && (
              <div
                data-testid="replay-css-blocked-banner"
                style={{
                  padding: '8px 12px',
                  marginBottom: 8,
                  borderRadius: 6,
                  fontSize: 12,
                  background: 'var(--ds-amber-100, rgba(245, 166, 35, 0.12))',
                  color: 'var(--ds-amber-900, #b45309)',
                  border: '1px solid var(--ds-amber-400, rgba(245, 166, 35, 0.35))',
                }}
              >
                样式安全提示：已拦截{' '}
                <strong>
                  {stream.css_diagnostics.blocked_external_stylesheets +
                    stream.css_diagnostics.blocked_imports}
                </strong>{' '}
                处未授权外部样式
                {stream.css_diagnostics.blocked_origins.length > 0 && (
                  <>
                    （
                    <code className="geist-mono">
                      {stream.css_diagnostics.blocked_origins.slice(0, 3).join(', ')}
                      {stream.css_diagnostics.blocked_origins.length > 3 ? ' ...' : ''}
                    </code>
                    ）
                  </>
                )}
                ；若属于受信任站点的静态 CSS，请将其来源加入当前项目的{' '}
                {projectId ? (
                  <Link
                    to={buildProjectSettingsPath(projectId, 'general')}
                    className="v-inline-link"
                  >
                    项目设置 → allowed_origins
                  </Link>
                ) : (
                  '「项目设置 → allowed_origins」'
                )}{' '}
                后刷新即可恢复页面布局。
              </div>
            )}
          {stream.truncated && onLoadNextSegment && (
            <div
              className="v-callout"
              style={{
                marginBottom: 8,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                padding: '8px 12px',
                borderRadius: 6,
                fontSize: 12,
                background: 'var(--ds-blue-100)',
                color: 'var(--ds-blue-900)',
              }}
            >
              <span>
                长会话分段加载保护：当前已载入 {stream.loaded_chunks}/{stream.total_chunks} 个录像分片（起始分片 #{stream.keyframe_chunk_index}）。
              </span>
              <button
                type="button"
                className="g-btn g-btn-sm"
                disabled={loadingMore}
                onClick={() => onLoadNextSegment(stream.end_client_ts + 1)}
              >
                {loadingMore ? '加载中…' : '加载后续分片'}
              </button>
            </div>
          )}
          {playerError ? (
            <div className="v-empty" style={{ color: 'var(--ds-red-900)' }}>
              播放器错误: {playerError}
            </div>
          ) : (
            <div style={{ width: '100%' }}>
              {playerLoading && (
                <div className="v-empty" role="status">正在按需加载 rrweb 回放播放器...</div>
              )}
              <div
                ref={mountRef}
                className="v-player-mount"
                data-testid="rrweb-player-mount"
                data-replay-color-scheme={replayColorScheme}
              />
            </div>
          )}
        </div>
      </div>

      <div className="v-ruler-footer">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            fontSize: 11.5,
            color: 'var(--ds-gray-900)',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <span>行为事件锚点标尺（点击跳至发生前 2 秒回放）</span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span className="g-dot g-dot-blue" /> 自定义
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span className="g-dot g-dot-amber" /> API 异常
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span className="g-dot g-dot-red" /> JS 报错
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span className="g-dot g-dot-purple" /> 身份打通
            </span>
          </div>
        </div>

        <div className="v-anchor-track" data-testid="replay-anchor-strip">
          <div
            className="v-anchor-playhead"
            style={{ left: `${playheadPct}%` }}
            aria-hidden="true"
            title={`当前播放进度 ${formatReplayOffset(currentOffsetMs)}`}
          />
          {tabEvents.map((ev) => {
            const rawOffset = ev.client_ts - stream.start_client_ts;
            const pct = Math.max(1, Math.min(99, (rawOffset / totalDurationMs) * 100));
            const isActive = activeEventId === ev.event_id;
            return (
              <button
                key={ev.event_id}
                type="button"
                className={`v-anchor-tick ${isActive ? 'active' : ''}`}
                style={{
                  left: `${pct}%`,
                  background: getMarkerColor(ev),
                }}
                title={`${ev.event_name} (${ev.event_type}) @ +${(Math.max(0, rawOffset) / 1000).toFixed(1)}s`}
                onClick={() => onSelectEvent(ev)}
              />
            );
          })}
        </div>

        <div className="v-replay-shortcuts">
          <span className="geist-mono">
            {isPlaying ? '播放中' : '已暂停'} · <kbd>Space</kbd> 播放/暂停 · <kbd>←</kbd>/<kbd>→</kbd> ±5s
            {errorCount > 0 && (
              <>
                {' · '}
                <kbd>P</kbd>/<kbd>N</kbd> 切换异常 ({errorCount})
              </>
            )}
          </span>
        </div>
      </div>
    </div>
  );
};
