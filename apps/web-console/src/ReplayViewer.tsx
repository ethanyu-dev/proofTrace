import React, { useEffect, useRef, useState } from 'react';
import rrwebPlayer from 'rrweb-player';
import type { TimelineEvent } from '@behavior-infra/protocol';
import type { ReplayStreamResponse } from './api';

interface ReplayViewerProps {
  stream: ReplayStreamResponse | null;
  loading: boolean;
  timelineEvents: TimelineEvent[];
  seekTarget: { offsetMs: number; nonce: number } | null;
  onSelectTab: (tabId: string) => void;
  onSelectEvent: (ev: TimelineEvent) => void;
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
  const [playerError, setPlayerError] = useState<string | null>(null);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;
    container.innerHTML = '';
    playerRef.current = null;
    setPlayerError(null);

    if (!stream || stream.events.length < 2) return;

    try {
      const width = Math.max(480, Math.min(760, container.clientWidth - 4));
      const height = Math.round(width * 0.62);
      const instance = new rrwebPlayer({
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
    } catch (err) {
      setPlayerError(err instanceof Error ? err.message : 'Failed to initialize rrweb-player');
    }

    return () => {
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

  if (loading) {
    return (
      <div className="v-player-card">
        <div className="v-empty">正在从对象存储流式加载 rrweb 录像分片...</div>
      </div>
    );
  }

  if (!stream || stream.events.length < 2) {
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
        {playerError ? (
          <div className="v-empty" style={{ color: 'var(--ds-red-900)' }}>
            播放器错误: {playerError}
          </div>
        ) : (
          <div ref={mountRef} className="v-player-mount" data-testid="rrweb-player-mount" />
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
