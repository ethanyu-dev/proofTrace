import React, { useEffect, useMemo, useRef, useState } from 'react';
import type rrwebPlayer from 'rrweb-player';
import type { TimelineEvent } from '@prooftrace/protocol';
import type { ReplayStreamResponse } from './api';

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
  stream: ReplayStreamResponse | null;
  loading: boolean;
  timelineEvents: TimelineEvent[];
  seekTarget: { offsetMs: number; nonce: number } | null;
  onSelectTab: (tabId: string) => void;
  onSelectEvent: (ev: TimelineEvent) => void;
}

interface ReplayEnvMeta {
  runtime?: string;
  strategy?: string;
  wujie_id?: string;
}

interface ReplayDiagnostics {
  envMeta: ReplayEnvMeta | null;
  hasFullSnapshot: boolean;
  zeroViewportDetected: boolean;
}

function inspectReplayStream(events: unknown[]): ReplayDiagnostics {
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
    } else if (ev.type === 5 && ev.data?.tag === '$prooftrace_replay_env' && ev.data.payload) {
      envMeta = ev.data.payload as ReplayEnvMeta;
    }
  }

  return {
    envMeta,
    hasFullSnapshot,
    zeroViewportDetected: zeroViewportDetected && !hasValidViewport,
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

export const ReplayViewer: React.FC<ReplayViewerProps> = ({
  stream,
  loading,
  timelineEvents,
  seekTarget,
  onSelectTab,
  onSelectEvent,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<rrwebPlayer | null>(null);
  const seekTargetRef = useRef(seekTarget);
  seekTargetRef.current = seekTarget;
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [playerLoading, setPlayerLoading] = useState(false);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;
    container.innerHTML = '';
    playerRef.current = null;
    setPlayerError(null);

    if (!stream || stream.events.length < 2) {
      setPlayerLoading(false);
      return;
    }

    let cancelled = false;
    setPlayerLoading(true);

    void loadRrwebPlayer()
      .then((RrwebPlayer) => {
        if (cancelled || !mountRef.current) return;
        const width = Math.max(480, Math.min(760, container.clientWidth - 4));
        const height = Math.round(width * 0.62);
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
          },
        });
        playerRef.current = instance;
        if (seekTargetRef.current) {
          try {
            instance.goto(Math.max(0, seekTargetRef.current.offsetMs), true);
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
  }, [stream]);

  useEffect(() => {
    if (!seekTarget || !playerRef.current) return;
    try {
      playerRef.current.goto(Math.max(0, seekTarget.offsetMs), true);
    } catch {
      // Ignore if not mounted
    }
  }, [seekTarget]);

  const diagnostics = useMemo(
    () => (stream ? inspectReplayStream(stream.events) : null),
    [stream]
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

  const totalDurationMs = Math.max(1, stream.end_client_ts - stream.start_client_ts);
  const tabEvents = timelineEvents.filter((e) => e.tab_id === stream.tab_id);

  return (
    <div className="v-player-card">
      <div className="v-card-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span className="g-badge g-badge-green">
            <span className="g-dot g-dot-green" />
            rrweb Visual Replay
          </span>
          {diagnostics.envMeta && (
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
            {stream.loaded_chunks}/{stream.total_chunks} chunks · {stream.events.length} DOM frames ·{' '}
            {(totalDurationMs / 1000).toFixed(1)}s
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

      <div className="v-player-stage">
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
        {playerError ? (
          <div className="v-empty" style={{ color: 'var(--ds-red-900)' }}>
            播放器错误: {playerError}
          </div>
        ) : (
          <div style={{ width: '100%' }}>
            {playerLoading && (
              <div className="v-empty" role="status">正在按需加载 rrweb 回放播放器...</div>
            )}
            <div ref={mountRef} className="v-player-mount" data-testid="rrweb-player-mount" />
          </div>
        )}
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
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 12 }}>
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
          {tabEvents.map((ev) => {
            const rawOffset = ev.client_ts - stream.start_client_ts;
            const pct = Math.max(1, Math.min(99, (rawOffset / totalDurationMs) * 100));
            return (
              <button
                key={ev.event_id}
                type="button"
                className="v-anchor-tick"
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
      </div>
    </div>
  );
};
