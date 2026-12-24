// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReplayStreamResponse } from '../src/api';

const playerCtorSpy = vi.fn();

vi.mock('rrweb-player', () => {
  class MockRrwebPlayer {
    constructor(options: unknown) {
      playerCtorSpy(options);
    }
    addEventListener = vi.fn();
    goto = vi.fn();
    toggle = vi.fn();
    triggerResize = vi.fn();
    $destroy = vi.fn();
  }
  return { default: MockRrwebPlayer };
});

vi.mock('rrweb-player/dist/style.css', () => ({}));

import {
  getReplayInsertStyleRules,
  inspectReplayStream,
  isMicroFrontendEnv,
  ReplayViewer,
} from '../src/ReplayViewer';

function makeStream(events: unknown[]): ReplayStreamResponse {
  return {
    project_id: 'proj_demo',
    session_id: 'sess_1',
    tab_id: 'tab_1',
    available_tabs: ['tab_1'],
    start_client_ts: 1000,
    end_client_ts: 5000,
    loaded_chunks: 1,
    total_chunks: 1,
    truncated: false,
    keyframe_chunk_index: 0,
    events,
  };
}

describe('replay color-scheme isolation', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    playerCtorSpy.mockClear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('defaults legacy and light recordings to light color-scheme and respects dark recordings', () => {
    const legacy = inspectReplayStream([
      { type: 4, timestamp: 1000, data: { width: 1280, height: 720 } },
      { type: 2, timestamp: 1010, data: { node: {} } },
    ]);
    expect(legacy.colorScheme).toBe('light');
    expect(isMicroFrontendEnv(legacy.envMeta)).toBe(false);

    const wujieLight = inspectReplayStream([
      { type: 4, timestamp: 1000, data: { width: 1280, height: 720 } },
      { type: 2, timestamp: 1010, data: { node: {} } },
      {
        type: 5,
        timestamp: 1010,
        data: {
          tag: '$prooftrace_replay_env',
          payload: { runtime: 'wujie', strategy: 'cross_realm_host', color_scheme: 'light' },
        },
      },
    ]);
    expect(wujieLight.colorScheme).toBe('light');
    expect(isMicroFrontendEnv(wujieLight.envMeta)).toBe(true);

    const standaloneDark = inspectReplayStream([
      { type: 4, timestamp: 1000, data: { width: 1280, height: 720 } },
      { type: 2, timestamp: 1010, data: { node: {} } },
      {
        type: 5,
        timestamp: 1010,
        data: {
          tag: '$prooftrace_replay_env',
          payload: { runtime: 'standalone', strategy: 'native', color_scheme: 'dark' },
        },
      },
    ]);
    expect(standaloneDark.colorScheme).toBe('dark');
    expect(isMicroFrontendEnv(standaloneDark.envMeta)).toBe(false);
  });

  it('only injects pre-head light color-scheme fallback for light replays', () => {
    expect(getReplayInsertStyleRules('light')).toEqual([':root { color-scheme: light; }']);
    expect(getReplayInsertStyleRules('dark')).toEqual([]);
  });

  it('isolates light replays in dark-mode console and switches mount attribute for dark replays', async () => {
    const lightStream = makeStream([
      { type: 4, timestamp: 1000, data: { width: 1280, height: 720 } },
      { type: 2, timestamp: 1010, data: { node: {} } },
    ]);

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ReplayViewer, {
            stream: lightStream,
            loading: false,
            timelineEvents: [],
            seekTarget: null,
            onSelectTab: () => {},
            onSelectEvent: () => {},
          })
        )
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const mount = host.querySelector('[data-testid="rrweb-player-mount"]');
    expect(mount?.getAttribute('data-replay-color-scheme')).toBe('light');
    expect(playerCtorSpy).toHaveBeenCalledTimes(1);
    expect(playerCtorSpy.mock.calls[0][0]).toMatchObject({
      props: {
        insertStyleRules: [':root { color-scheme: light; }'],
      },
    });

    const darkStream = makeStream([
      { type: 4, timestamp: 1000, data: { width: 1280, height: 720 } },
      { type: 2, timestamp: 1010, data: { node: {} } },
      {
        type: 5,
        timestamp: 1010,
        data: {
          tag: '$prooftrace_replay_env',
          payload: { runtime: 'standalone', strategy: 'native', color_scheme: 'dark' },
        },
      },
    ]);

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ReplayViewer, {
            stream: darkStream,
            loading: false,
            timelineEvents: [],
            seekTarget: null,
            onSelectTab: () => {},
            onSelectEvent: () => {},
          })
        )
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mount?.getAttribute('data-replay-color-scheme')).toBe('dark');
    // Standalone dark metadata must not render a micro-frontend badge
    expect(host.querySelector('.g-badge-blue')).toBeNull();
    expect(playerCtorSpy).toHaveBeenCalledTimes(2);
    expect(playerCtorSpy.mock.calls[1][0]).toMatchObject({
      props: {
        insertStyleRules: [],
      },
    });
  });

  it('defines light color-scheme & foreground isolation in styles.css for the player and iframe', () => {
    const css = readFileSync(resolve(__dirname, '../src/styles.css'), 'utf8');
    expect(css).toMatch(/\.v-player-mount\s*\{[^}]*color-scheme:\s*light;/s);
    expect(css).toMatch(/\.v-player-mount\s+\.rr-player\s*\{[^}]*color-scheme:\s*light;[^}]*color:\s*#11103e;/s);
    expect(css).toMatch(/\.v-player-mount\s+\.rr-player\s+\.replayer-wrapper\s*>\s*iframe\s*\{[^}]*color-scheme:\s*light;/s);
    expect(css).toMatch(/\.v-player-mount\[data-replay-color-scheme="dark"\]\s+\.rr-player\s+\.replayer-wrapper\s*>\s*iframe\s*\{[^}]*color-scheme:\s*dark;/s);
  });
});
