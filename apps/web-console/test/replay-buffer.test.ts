// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReplayStreamResponse } from '../src/api';

type PlayerListener = (detail: unknown) => void;

interface MockPlayerInstance {
  listeners: Map<string, PlayerListener[]>;
  addEvent: ReturnType<typeof vi.fn>;
  goto: ReturnType<typeof vi.fn>;
  toggle: ReturnType<typeof vi.fn>;
  triggerResize: ReturnType<typeof vi.fn>;
  $destroy: ReturnType<typeof vi.fn>;
  emit: (event: string, detail?: unknown) => void;
}

const playerCtorSpy = vi.fn();
let latestPlayer: MockPlayerInstance | null = null;

vi.mock('rrweb-player', () => {
  class MockRrwebPlayer {
    listeners = new Map<string, PlayerListener[]>();
    addEvent = vi.fn();
    goto = vi.fn();
    toggle = vi.fn();
    triggerResize = vi.fn();
    $destroy = vi.fn();

    constructor(options: unknown) {
      playerCtorSpy(options);
      latestPlayer = this;
    }

    addEventListener(event: string, handler: PlayerListener) {
      const list = this.listeners.get(event) ?? [];
      list.push(handler);
      this.listeners.set(event, list);
    }

    emit(event: string, detail?: unknown) {
      for (const fn of this.listeners.get(event) ?? []) {
        fn(detail);
      }
    }
  }
  return { default: MockRrwebPlayer };
});

vi.mock('rrweb-player/dist/style.css', () => ({}));

import {
  getReplayBufferLeadMs,
  mergeReplayStreamSegment,
  ReplayViewer,
  shouldPrefetchNextReplayBuffer,
} from '../src/ReplayViewer';

function makeStream(overrides: Partial<ReplayStreamResponse> = {}): ReplayStreamResponse {
  return {
    session_id: 'sess_buf_1',
    tab_id: 'tab_1',
    available_tabs: ['tab_1'],
    start_client_ts: 10_000,
    end_client_ts: 70_000,
    loaded_chunks: 40,
    next_chunk_offset: 40,
    total_chunks: 80,
    truncated: true,
    keyframe_chunk_index: 0,
    events: [
      { type: 4, timestamp: 10_000, data: { width: 1280, height: 720 } },
      { type: 2, timestamp: 10_010, data: { node: {} } },
      { type: 3, timestamp: 70_000, data: { source: 2 } },
    ],
    ...overrides,
  };
}

describe('ReplayViewer zero-reload auto-buffering playback', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    playerCtorSpy.mockClear();
    latestPlayer = null;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('computes dynamic buffer lead window and triggers prefetch only when approaching end of a truncated stream', () => {
    expect(getReplayBufferLeadMs(60_000)).toBe(15_000);
    expect(getReplayBufferLeadMs(300_000)).toBe(20_000);
    expect(getReplayBufferLeadMs(10_000)).toBe(3_000);
    expect(getReplayBufferLeadMs(4_000)).toBe(2_000);

    // 60s loaded segment: lead = 15s -> triggers at >= 45s while playing
    expect(
      shouldPrefetchNextReplayBuffer({
        currentOffsetMs: 30_000,
        totalDurationMs: 60_000,
        truncated: true,
        loadingMore: false,
        isPlaying: true,
      })
    ).toBe(false);

    expect(
      shouldPrefetchNextReplayBuffer({
        currentOffsetMs: 46_000,
        totalDurationMs: 60_000,
        truncated: true,
        loadingMore: false,
        isPlaying: true,
      })
    ).toBe(true);

    // Never triggers when paused (unless forceCheck), already loading, or not truncated
    expect(
      shouldPrefetchNextReplayBuffer({
        currentOffsetMs: 55_000,
        totalDurationMs: 60_000,
        truncated: true,
        loadingMore: false,
        isPlaying: false,
      })
    ).toBe(false);
    expect(
      shouldPrefetchNextReplayBuffer({
        currentOffsetMs: 55_000,
        totalDurationMs: 60_000,
        truncated: true,
        loadingMore: true,
        isPlaying: true,
      })
    ).toBe(false);
    expect(
      shouldPrefetchNextReplayBuffer({
        currentOffsetMs: 55_000,
        totalDurationMs: 60_000,
        truncated: false,
        loadingMore: false,
        isPlaying: true,
      })
    ).toBe(false);
  });

  it('merges appended replay segments cleanly while preserving initial keyframe metadata and deduplicating CSS origins', () => {
    const initial = makeStream({
      css_diagnostics: {
        inlined_stylesheets: 2,
        allowed_external_stylesheets: 1,
        blocked_external_stylesheets: 1,
        blocked_imports: 0,
        blocked_origins: ['https://cdn-a.test'],
      },
    });
    const next = makeStream({
      start_client_ts: 71_000,
      end_client_ts: 130_000,
      loaded_chunks: 40,
      next_chunk_offset: 80,
      total_chunks: 80,
      truncated: false,
      keyframe_chunk_index: 40,
      events: [
        { type: 3, timestamp: 71_000, data: { source: 2 } },
        { type: 3, timestamp: 130_000, data: { source: 2 } },
      ],
      css_diagnostics: {
        inlined_stylesheets: 1,
        allowed_external_stylesheets: 2,
        blocked_external_stylesheets: 2,
        blocked_imports: 1,
        blocked_origins: ['https://cdn-a.test', 'https://cdn-b.test'],
      },
    });

    const merged = mergeReplayStreamSegment(initial, next);
    expect(merged.start_client_ts).toBe(10_000);
    expect(merged.end_client_ts).toBe(130_000);
    expect(merged.keyframe_chunk_index).toBe(0);
    expect(merged.loaded_chunks).toBe(80);
    expect(merged.next_chunk_offset).toBe(80);
    expect(merged.truncated).toBe(false);
    expect(merged.events).toHaveLength(5);
    expect(merged.css_diagnostics).toEqual({
      inlined_stylesheets: 3,
      allowed_external_stylesheets: 3,
      blocked_external_stylesheets: 3,
      blocked_imports: 1,
      blocked_origins: ['https://cdn-a.test', 'https://cdn-b.test'],
    });
  });

  it('auto-prefetches next buffer near end of playback and appends via addEvent() without reloading rrweb-player', async () => {
    const onLoadNextSegment = vi.fn();
    const initialStream = makeStream();

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ReplayViewer, {
            stream: initialStream,
            resetKey: 1,
            loading: false,
            loadingMore: false,
            timelineEvents: [],
            seekTarget: null,
            onSelectTab: () => {},
            onSelectEvent: () => {},
            onLoadNextSegment,
          })
        )
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(playerCtorSpy).toHaveBeenCalledTimes(1);
    expect(latestPlayer).not.toBeNull();
    const firstPlayer = latestPlayer!;

    // Buffer bar reflects 40/80 = 50%
    const bufferBar = host.querySelector('[data-testid="replay-buffer-bar"]') as HTMLElement | null;
    expect(bufferBar?.style.width).toBe('50%');

    // Start playing at 10s (far from 60s end) -> must NOT prefetch yet
    act(() => {
      firstPlayer.emit('ui-update-player-state', { payload: 'playing' });
      firstPlayer.emit('ui-update-current-time', { payload: 10_000 });
    });
    expect(onLoadNextSegment).not.toHaveBeenCalled();

    // Advance playhead to 47s (13s remaining <= 15s lead window) -> automatically triggers buffer prefetch!
    act(() => {
      firstPlayer.emit('ui-update-current-time', { payload: 47_000 });
    });
    expect(onLoadNextSegment).toHaveBeenCalledTimes(1);
    expect(onLoadNextSegment).toHaveBeenCalledWith(70_001, 40);

    // Re-render with loadingMore=true -> shows buffering badge, still NO player reload
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ReplayViewer, {
            stream: initialStream,
            resetKey: 1,
            loading: false,
            loadingMore: true,
            timelineEvents: [],
            seekTarget: null,
            onSelectTab: () => {},
            onSelectEvent: () => {},
            onLoadNextSegment,
          })
        )
      );
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="replay-buffering-badge"]')).not.toBeNull();
    expect(playerCtorSpy).toHaveBeenCalledTimes(1);

    // Append new segment into the stream -> feeds ONLY the 2 new frames via addEvent(), zero $destroy, zero reload!
    const appendedEvents = [
      { type: 3, timestamp: 75_000, data: { source: 2 } },
      { type: 3, timestamp: 120_000, data: { source: 2 } },
    ];
    const mergedStream = mergeReplayStreamSegment(
      initialStream,
      makeStream({
        start_client_ts: 75_000,
        end_client_ts: 120_000,
        loaded_chunks: 40,
        next_chunk_offset: 80,
        total_chunks: 80,
        truncated: false,
        keyframe_chunk_index: 40,
        events: appendedEvents,
      })
    );

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ReplayViewer, {
            stream: mergedStream,
            resetKey: 1,
            loading: false,
            loadingMore: false,
            timelineEvents: [],
            seekTarget: null,
            onSelectTab: () => {},
            onSelectEvent: () => {},
            onLoadNextSegment,
          })
        )
      );
      await Promise.resolve();
    });

    expect(playerCtorSpy).toHaveBeenCalledTimes(1);
    expect(firstPlayer.$destroy).not.toHaveBeenCalled();
    expect(firstPlayer.addEvent).toHaveBeenCalledTimes(2);
    expect(firstPlayer.addEvent).toHaveBeenNthCalledWith(1, appendedEvents[0]);
    expect(firstPlayer.addEvent).toHaveBeenNthCalledWith(2, appendedEvents[1]);
    expect(firstPlayer.goto).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="replay-buffer-bar"]')?.getAttribute('style')).toContain('100%');
  });

  it('auto-resumes seamlessly without reload if playback hits finish at the buffer edge before chunks arrive', async () => {
    const onLoadNextSegment = vi.fn();
    const initialStream = makeStream();

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ReplayViewer, {
            stream: initialStream,
            resetKey: 1,
            loading: false,
            loadingMore: false,
            timelineEvents: [],
            seekTarget: null,
            onSelectTab: () => {},
            onSelectEvent: () => {},
            onLoadNextSegment,
          })
        )
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const firstPlayer = latestPlayer!;

    // Playback reaches the edge (60s) and fires finish before the buffer response returns
    act(() => {
      firstPlayer.emit('ui-update-player-state', { payload: 'playing' });
      firstPlayer.emit('ui-update-current-time', { payload: 60_000 });
      firstPlayer.emit('finish');
    });

    expect(onLoadNextSegment).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="replay-buffering-badge"]')?.textContent).toContain('缓冲后续分片中');

    // Buffer arrives -> appends via addEvent() AND calls goto(60_000, true) to resume right from edge without reload
    const nextEvent = { type: 3, timestamp: 90_000, data: { source: 2 } };
    const mergedStream = mergeReplayStreamSegment(
      initialStream,
      makeStream({
        start_client_ts: 90_000,
        end_client_ts: 90_000,
        loaded_chunks: 40,
        next_chunk_offset: 80,
        total_chunks: 80,
        truncated: false,
        events: [nextEvent],
      })
    );

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ReplayViewer, {
            stream: mergedStream,
            resetKey: 1,
            loading: false,
            loadingMore: false,
            timelineEvents: [],
            seekTarget: null,
            onSelectTab: () => {},
            onSelectEvent: () => {},
            onLoadNextSegment,
          })
        )
      );
      await Promise.resolve();
    });

    expect(playerCtorSpy).toHaveBeenCalledTimes(1);
    expect(firstPlayer.$destroy).not.toHaveBeenCalled();
    expect(firstPlayer.addEvent).toHaveBeenCalledWith(nextEvent);
    expect(firstPlayer.goto).toHaveBeenCalledWith(60_000, true);
  });
});
