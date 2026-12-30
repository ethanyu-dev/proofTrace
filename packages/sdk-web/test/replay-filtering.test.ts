// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTracker,
  installHostReplayBridge,
  isLikelyBotBrowser,
  PROOFTRACE_REPLAY_BRIDGE_KEY,
  ReplayPlugin,
  type BehaviorTracker,
  type RrwebEvent,
} from '../src/index.js';

interface ReplayUpload {
  sessionId: string;
  chunkIndex: number;
  hasFullSnapshot: boolean;
  eventsCount: number;
}

describe('@prooftrace/sdk-web replay quality & noise filtering', () => {
  let uploads: ReplayUpload[] = [];
  let origFetch: typeof window.fetch;
  let origUserAgentDesc: PropertyDescriptor | undefined;
  let origWebdriverDesc: PropertyDescriptor | undefined;
  let origVisDesc: PropertyDescriptor | undefined;
  let origCompressionStream: unknown;
  let tracker: BehaviorTracker | null = null;
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    uploads = [];
    window.localStorage?.clear();
    window.sessionStorage?.clear();
    origFetch = window.fetch;
    origUserAgentDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent');
    origWebdriverDesc = Object.getOwnPropertyDescriptor(navigator, 'webdriver');
    origVisDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
    // Force deterministic synchronous fflate fallback when using vi.useFakeTimers()
    origCompressionStream = (globalThis as Record<string, unknown>).CompressionStream;
    (globalThis as Record<string, unknown>).CompressionStream = undefined;

    window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/r') && init?.headers) {
        const h = new Headers(init.headers);
        uploads.push({
          sessionId: h.get('x-session-id') || '',
          chunkIndex: Number(h.get('x-chunk-index') || -1),
          hasFullSnapshot: h.get('x-has-full-snapshot') === '1',
          eventsCount: Number(h.get('x-events-count') || 0),
        });
      }
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as unknown as typeof window.fetch;
  });

  afterEach(() => {
    tracker?.destroy();
    tracker = null;
    while (cleanups.length > 0) cleanups.pop()?.();
    delete (window as unknown as Record<string, unknown>)[PROOFTRACE_REPLAY_BRIDGE_KEY];
    window.fetch = origFetch;
    if (origUserAgentDesc) {
      Object.defineProperty(Navigator.prototype, 'userAgent', origUserAgentDesc);
    }
    if (origWebdriverDesc) {
      Object.defineProperty(navigator, 'webdriver', origWebdriverDesc);
    } else {
      delete (navigator as unknown as Record<string, unknown>).webdriver;
    }
    if (origVisDesc) {
      Object.defineProperty(Document.prototype, 'visibilityState', origVisDesc);
    } else {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    (globalThis as Record<string, unknown>).CompressionStream = origCompressionStream;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('skips replay recording completely for bot UAs and navigator.webdriver', () => {
    expect(isLikelyBotBrowser()).toBe(false);

    Object.defineProperty(navigator, 'webdriver', { value: true, configurable: true });
    expect(isLikelyBotBrowser()).toBe(true);

    let recorderStarted = false;
    const plugin = new ReplayPlugin({ mode: 'always' }, () => {
      recorderStarted = true;
      return () => {};
    });

    tracker = createTracker({
      apiKey: 'pk_test_bot',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      replay: { enabled: false },
      plugins: [plugin],
    });

    expect(recorderStarted).toBe(false);
    expect(tracker.getState().replay.active).toBe(false);
    expect(tracker.getState().replay.pauseReason).toBe('bot');
    tracker.destroy();
    tracker = null;

    // Reset webdriver and test crawler UA
    Object.defineProperty(navigator, 'webdriver', { value: false, configurable: true });
    Object.defineProperty(Navigator.prototype, 'userAgent', {
      value: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      configurable: true,
    });
    expect(isLikelyBotBrowser()).toBe(true);
  });

  it('defers uploads until meaningful engagement and drops zero-interaction static bounces on unload', async () => {
    vi.useFakeTimers();
    let emit!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    const plugin = new ReplayPlugin(
      {
        mode: 'sample',
        sampleRate: 1,
        chunkIntervalMs: 5_000,
        idlePauseMs: 60_000,
        requireActivation: true,
      },
      ({ emit: e }) => {
        emit = e;
        return () => {};
      }
    );

    tracker = createTracker({
      apiKey: 'pk_test_bounce',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      replay: { enabled: false },
      plugins: [plugin],
    });

    const t0 = Date.now();
    // Initial snapshot + passive carousel DOM mutations (source: 0) -> MUST NOT activate or upload
    emit({ type: 4, data: { width: 1280, height: 720 }, timestamp: t0 }, false);
    emit({ type: 2, data: { node: {} }, timestamp: t0 + 10 }, false);
    emit({ type: 3, data: { source: 0, texts: [{ id: 1, value: '1' }] }, timestamp: t0 + 1000 }, false);
    vi.advanceTimersByTime(6_000);
    await vi.runOnlyPendingTimersAsync();
    expect(uploads.length).toBe(0);
    expect(tracker.getState().replay.activated).toBe(false);

    // Unengaged visitor leaves page (useBeacon=true) -> discards buffer, 0 bytes uploaded!
    await tracker.flush(true);
    expect(uploads.length).toBe(0);
    tracker.destroy();
    tracker = null;

    // Now test an engaged visitor: buffered snapshot is uploaded cleanly starting at chunk_index=0 upon first click!
    const plugin2 = new ReplayPlugin(
      {
        mode: 'sample',
        sampleRate: 1,
        chunkIntervalMs: 5_000,
        idlePauseMs: 60_000,
        requireActivation: true,
      },
      ({ emit: e }) => {
        emit = e;
        return () => {};
      }
    );
    tracker = createTracker({
      apiKey: 'pk_test_engaged',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      replay: { enabled: false },
      plugins: [plugin2],
    });

    const t1 = Date.now();
    emit({ type: 4, data: { width: 1280, height: 720 }, timestamp: t1 }, false);
    emit({ type: 2, data: { node: {} }, timestamp: t1 + 10 }, false);
    vi.advanceTimersByTime(5_000); // Sealed into pendingActivationChunks, NOT uploaded yet
    expect(uploads.length).toBe(0);

    // User clicks!
    emit({ type: 3, data: { source: 2, type: 2, id: 10 }, timestamp: Date.now() }, false);
    await vi.advanceTimersByTimeAsync(100);

    expect(tracker.getState().replay.activated).toBe(true);
    expect(uploads.length).toBe(1);
    expect(uploads[0].chunkIndex).toBe(0);
    expect(uploads[0].hasFullSnapshot).toBe(true);
  });

  it('auto-pauses on idle (ignoring passive carousel DOM mutations), suppresses idle snapshots, and rotates expired session on return', async () => {
    vi.useFakeTimers();
    let emit!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    let snapshotCalls = 0;

    // Use HostReplayBridge so ReplayPlugin has a working takeFullSnapshot handle and drives smart checkouts
    const uninstall = installHostReplayBridge({
      targetWindow: window,
      recorderFn: (opts) => {
        emit = opts.emit as (ev: RrwebEvent, isCheckout?: boolean) => void;
        return () => {};
      },
      takeFullSnapshotFn: (isCheckout) => {
        snapshotCalls++;
        const now = Date.now();
        emit({ type: 4, data: { width: 1280, height: 720 }, timestamp: now }, isCheckout);
        emit({ type: 2, data: { node: {} }, timestamp: now + 5 }, isCheckout);
      },
    });
    cleanups.push(uninstall);

    tracker = createTracker({
      apiKey: 'pk_test_idle',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      sessionTimeoutMs: 30 * 60_000,
      replay: {
        enabled: true,
        mode: 'always',
        chunkIntervalMs: 8_000,
        checkoutEveryNms: 60_000,
        idlePauseMs: 60_000,
        minEventsBetweenCheckouts: 15,
        microFrontend: { strategy: 'host_bridge' },
      },
    });

    const initialSessionId = tracker.getSessionId();
    const t0 = Date.now();
    emit({ type: 4, data: { width: 1280, height: 720 }, timestamp: t0 }, false);
    emit({ type: 2, data: { node: {} }, timestamp: t0 + 10 }, false);
    emit({ type: 3, data: { source: 2, type: 2, id: 5 }, timestamp: t0 + 500 }, false);

    await vi.advanceTimersByTimeAsync(9_000);
    expect(uploads.length).toBe(1);
    expect(uploads[0].hasFullSnapshot).toBe(true);

    // Advance past idlePauseMs (60s) while passive homepage carousel mutations (source: 0) keep ticking
    for (let i = 0; i < 7; i++) {
      vi.advanceTimersByTime(10_000);
      emit(
        { type: 3, data: { source: 0, texts: [{ id: 1, value: String((i % 4) + 1) }] }, timestamp: Date.now() },
        false
      );
      await Promise.resolve();
    }

    // Must now be paused due to idle with ZERO redundant FullSnapshots taken
    expect(tracker.getState().replay.paused).toBe(true);
    expect(tracker.getState().replay.pauseReason).toBe('idle');
    expect(snapshotCalls).toBe(0);
    const uploadsWhenPaused = uploads.length;

    // Simulate another 10 minutes of passive carousel DOM mutations while idle -> strictly ZERO new uploads or snapshots!
    for (let i = 0; i < 60; i++) {
      vi.advanceTimersByTime(10_000);
      emit(
        { type: 3, data: { source: 0, texts: [{ id: 1, value: String((i % 4) + 1) }] }, timestamp: Date.now() },
        false
      );
      await Promise.resolve();
    }

    expect(tracker.getState().replay.paused).toBe(true);
    expect(tracker.getState().replay.pauseReason).toBe('idle');
    expect(snapshotCalls).toBe(0);
    expect(uploads.length).toBe(uploadsWhenPaused);

    // Advance another 30 minutes (total 40m > 30m session timeout), then user returns and clicks
    vi.advanceTimersByTime(30 * 60_000);
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();

    // Session MUST have rotated to a fresh session_id instead of appending to the 40m-old idle session!
    expect(tracker.getSessionId()).not.toBe(initialSessionId);
  });

  it('auto-pauses when tab becomes hidden and resumes cleanly when visible again', async () => {
    vi.useFakeTimers();
    let emit!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    let visState: DocumentVisibilityState = 'visible';
    Object.defineProperty(Document.prototype, 'visibilityState', {
      get: () => visState,
      configurable: true,
    });

    const plugin = new ReplayPlugin(
      {
        mode: 'always',
        chunkIntervalMs: 8_000,
        pauseOnHidden: true,
      },
      ({ emit: e }) => {
        emit = e;
        return () => {};
      }
    );

    tracker = createTracker({
      apiKey: 'pk_test_hidden',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      replay: { enabled: false },
      plugins: [plugin],
    });

    const t0 = Date.now();
    emit({ type: 4, data: { width: 1280, height: 720 }, timestamp: t0 }, false);
    emit({ type: 2, data: { node: {} }, timestamp: t0 + 10 }, false);
    emit({ type: 3, data: { source: 2, type: 2, id: 1 }, timestamp: t0 + 20 }, false);

    // Switch tab to hidden -> immediately flushes active chunk and pauses
    visState = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(100);

    expect(tracker.getState().replay.paused).toBe(true);
    expect(tracker.getState().replay.pauseReason).toBe('hidden');
    expect(uploads.length).toBe(1);

    // Mutations while hidden must be dropped completely
    for (let i = 0; i < 10; i++) {
      emit({ type: 3, data: { source: 0 }, timestamp: Date.now() }, false);
      vi.advanceTimersByTime(10_000);
    }
    await Promise.resolve();
    expect(uploads.length).toBe(1);

    // Switch back to visible -> resumes cleanly
    visState = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(tracker.getState().replay.paused).toBe(false);
    expect(tracker.getState().replay.active).toBe(true);
  });

  it('enforces maxSessionChunks cap and never uploads orphan delta chunks without a FullSnapshot', async () => {
    vi.useFakeTimers();
    let emit!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    const plugin = new ReplayPlugin(
      {
        mode: 'always',
        chunkIntervalMs: 5_000,
        maxSessionChunks: 2,
        requireActivation: false,
      },
      ({ emit: e }) => {
        emit = e;
        return () => {};
      }
    );

    tracker = createTracker({
      apiKey: 'pk_test_cap',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      replay: { enabled: false },
      plugins: [plugin],
    });

    // 1. Delta arriving BEFORE any FullSnapshot must NOT be uploaded (prevents unplayable sessions!)
    emit({ type: 3, data: { source: 2, type: 2, id: 1 }, timestamp: Date.now() }, false);
    await vi.advanceTimersByTimeAsync(5_500);
    expect(uploads.length).toBe(0);

    // 2. FullSnapshot chunk -> chunkIndex = 0 uploaded
    emit({ type: 4, data: { width: 1280, height: 720 }, timestamp: Date.now() }, false);
    emit({ type: 2, data: { node: {} }, timestamp: Date.now() + 10 }, false);
    await vi.advanceTimersByTimeAsync(5_500);
    expect(uploads.length).toBe(1);
    expect(uploads[0].chunkIndex).toBe(0);
    expect(uploads[0].hasFullSnapshot).toBe(true);

    // 3. Second chunk -> chunkIndex = 1 uploaded -> hits maxSessionChunks (2) and stops!
    emit({ type: 3, data: { source: 2, type: 2, id: 2 }, timestamp: Date.now() }, false);
    await vi.advanceTimersByTimeAsync(5_500);
    expect(uploads.length).toBe(2);
    expect(uploads[1].chunkIndex).toBe(1);
    expect(tracker.getState().replay.capReached).toBe(true);
    expect(tracker.getState().replay.capReason).toBe('chunks');
    expect(tracker.getState().replay.pauseReason).toBe('session_cap');
    expect(tracker.getState().replay.active).toBe(false);

    // 4. Subsequent events must NOT upload any more chunks for this session
    emit({ type: 3, data: { source: 2, type: 2, id: 3 }, timestamp: Date.now() }, false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(uploads.length).toBe(2);
  });

  it('does not let background $network $api_error polling defeat idlePauseMs or trigger idle FullSnapshots', async () => {
    vi.useFakeTimers();
    let emit!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    let snapshotCalls = 0;

    const uninstall = installHostReplayBridge({
      targetWindow: window,
      recorderFn: (opts) => {
        emit = opts.emit as (ev: RrwebEvent, isCheckout?: boolean) => void;
        return () => {};
      },
      takeFullSnapshotFn: (isCheckout) => {
        snapshotCalls++;
        const now = Date.now();
        emit({ type: 4, data: { width: 1280, height: 720 }, timestamp: now }, isCheckout);
        emit({ type: 2, data: { node: {} }, timestamp: now + 5 }, isCheckout);
      },
    });
    cleanups.push(uninstall);

    tracker = createTracker({
      apiKey: 'pk_test_idle_net_err',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      replay: {
        enabled: true,
        mode: 'always',
        chunkIntervalMs: 8_000,
        checkoutEveryNms: 60_000,
        idlePauseMs: 60_000,
        microFrontend: { strategy: 'host_bridge' },
      },
    });

    const t0 = Date.now();
    emit({ type: 4, data: { width: 1280, height: 720 }, timestamp: t0 }, false);
    emit({ type: 2, data: { node: {} }, timestamp: t0 + 10 }, false);
    emit({ type: 3, data: { source: 2, type: 2, id: 1 }, timestamp: t0 + 100 }, false);
    await vi.advanceTimersByTimeAsync(8_500);
    expect(uploads.length).toBe(1);

    // Emit failing background polling $api_error every 10s while user performs zero input
    for (let i = 0; i < 7; i++) {
      vi.advanceTimersByTime(10_000);
      tracker.enqueueEvent({
        event_type: '$network',
        event_name: '$api_error',
        http_status: 0,
        error_message: 'GET /v1/metrics/* (0)',
        url: window.location.href,
        props: { method: 'GET', api_route: '/v1/metrics/*' },
      });
      emit({ type: 3, data: { source: 0, texts: [{ id: 2, value: `tick_${i}` }] }, timestamp: Date.now() }, false);
      await Promise.resolve();
    }

    // Must transition to idlePaused cleanly despite continuous background $api_error polling
    expect(tracker.getState().replay.paused).toBe(true);
    expect(tracker.getState().replay.pauseReason).toBe('idle');
    expect(snapshotCalls).toBe(0);
    const uploadsAtIdle = uploads.length;

    // Additional failing $api_error events while idle must NEVER wake up the recorder or take FullSnapshots
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(5_000);
      tracker.enqueueEvent({
        event_type: '$network',
        event_name: '$api_error',
        http_status: 0,
        error_message: 'GET /v1/metrics/* (0)',
        url: window.location.href,
        props: { method: 'GET', api_route: '/v1/metrics/*' },
      });
      emit({ type: 3, data: { source: 0, texts: [{ id: 2, value: `idle_${i}` }] }, timestamp: Date.now() }, false);
      await Promise.resolve();
    }

    expect(tracker.getState().replay.paused).toBe(true);
    expect(tracker.getState().replay.pauseReason).toBe('idle');
    expect(snapshotCalls).toBe(0);
    expect(uploads.length).toBe(uploadsAtIdle);
  });

  it('throttles repeated identical $network error triggers in on_error mode and skips them while idle', async () => {
    vi.useFakeTimers();
    let emit!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    const plugin = new ReplayPlugin(
      {
        mode: 'on_error',
        chunkIntervalMs: 8_000,
        postTriggerMs: 15_000,
        idlePauseMs: 60_000,
      },
      ({ emit: e }) => {
        emit = e;
        return () => {};
      }
    );

    tracker = createTracker({
      apiKey: 'pk_test_on_error_cooldown',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      replay: { enabled: false },
      plugins: [plugin],
    });

    const t0 = Date.now();
    emit({ type: 4, data: { width: 1280, height: 720 }, timestamp: t0 }, false);
    emit({ type: 2, data: { node: {} }, timestamp: t0 + 10 }, false);
    emit({ type: 3, data: { source: 2, type: 2, id: 1 }, timestamp: t0 + 50 }, false);

    // First failing network call while active triggers retroactive flush
    tracker.enqueueEvent({
      event_type: '$network',
      event_name: '$api_error',
      http_status: 0,
      error_message: 'GET /v1/metrics/* (0)',
      url: window.location.href,
      props: { method: 'GET', api_route: '/v1/metrics/*' },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(uploads.length).toBe(1);
    expect(tracker.getState().replay.triggered).toBe(true);

    // Repeated identical errors every 5s within 60s cooldown must NOT extend postTriggerMs indefinitely
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(5_000);
      tracker.enqueueEvent({
        event_type: '$network',
        event_name: '$api_error',
        http_status: 0,
        error_message: 'GET /v1/metrics/* (0)',
        url: window.location.href,
        props: { method: 'GET', api_route: '/v1/metrics/*' },
      });
      emit({ type: 3, data: { source: 0, texts: [{ id: 1, value: `t_${i}` }] }, timestamp: Date.now() }, false);
      await Promise.resolve();
    }

    // Past postTriggerMs (15s), flush interval returns to standby ring buffer mode
    await vi.advanceTimersByTimeAsync(8_500);
    expect(tracker.getState().replay.triggered).toBe(false);
  });

  it('coalesces passive-only DOM mutation ticks (e.g. 1/sec timer) across 3x chunkIntervalMs while flushing user input promptly', async () => {
    vi.useFakeTimers();
    let emit!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    const plugin = new ReplayPlugin(
      {
        mode: 'always',
        chunkIntervalMs: 8_000,
        idlePauseMs: 120_000,
        requireActivation: false,
      },
      ({ emit: e }) => {
        emit = e;
        return () => {};
      }
    );

    tracker = createTracker({
      apiKey: 'pk_test_passive_coalesce',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      replay: { enabled: false },
      plugins: [plugin],
    });

    // Initial FullSnapshot uploads at first 8s tick
    const t0 = Date.now();
    emit({ type: 4, data: { width: 1280, height: 720 }, timestamp: t0 }, false);
    emit({ type: 2, data: { node: {} }, timestamp: t0 + 10 }, false);
    await vi.advanceTimersByTimeAsync(8_100);
    expect(uploads.length).toBe(1);

    // Emit 8 passive DOM mutations (1/sec timer) during the next 8s window -> MUST coalesce (not upload yet)
    for (let s = 1; s <= 8; s++) {
      emit({ type: 3, data: { source: 0, texts: [{ id: 9, value: String(s) }] }, timestamp: Date.now() }, false);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(uploads.length).toBe(1);

    // Another 8 passive mutations (16s elapsed < 24s) -> still coalesced
    for (let s = 9; s <= 16; s++) {
      emit({ type: 3, data: { source: 0, texts: [{ id: 9, value: String(s) }] }, timestamp: Date.now() }, false);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(uploads.length).toBe(1);

    // Reach 24s (3x chunkIntervalMs) -> coalesced passive chunk finally flushes in ONE upload
    for (let s = 17; s <= 24; s++) {
      emit({ type: 3, data: { source: 0, texts: [{ id: 9, value: String(s) }] }, timestamp: Date.now() }, false);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await vi.advanceTimersByTimeAsync(500);
    expect(uploads.length).toBe(2);
    expect(uploads[1].eventsCount).toBe(24);
  });
});
