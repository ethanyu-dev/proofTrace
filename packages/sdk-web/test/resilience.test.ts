// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CN_INGEST_ENDPOINT,
  DEFAULT_INGEST_ENDPOINT,
  createTracker,
  resolveIngestEndpoints,
  ReplayPlugin,
  type BehaviorTracker,
  type RrwebEvent,
} from '../src/index.js';

describe('@prooftrace/sdk-web API outage resilience', () => {
  let origFetch: typeof window.fetch;
  let origSendBeacon: typeof navigator.sendBeacon | undefined;
  let tracker: BehaviorTracker | null = null;
  let extraTracker: BehaviorTracker | null = null;

  beforeEach(() => {
    window.localStorage?.clear();
    window.sessionStorage?.clear();
    origFetch = window.fetch;
    origSendBeacon = navigator.sendBeacon;
  });

  afterEach(() => {
    tracker?.destroy();
    tracker = null;
    extraTracker?.destroy();
    extraTracker = null;
    window.fetch = origFetch;
    Object.defineProperty(navigator, 'sendBeacon', {
      value: origSendBeacon,
      configurable: true,
      writable: true,
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('aborts hanging ingest requests and never blocks flush(), reset(), or unmount()', async () => {
    let abortCount = 0;
    let fetchCalls = 0;

    window.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          abortCount++;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }) as unknown as typeof window.fetch;

    // Force fetch fallback on unmount by disabling sendBeacon
    Object.defineProperty(navigator, 'sendBeacon', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    const prePatchFetch = window.fetch;
    tracker = createTracker({
      apiKey: 'pk_resilience_hang',
      endpoint: 'http://ingest.hang.test',
      batchSize: 50,
      flushIntervalMs: 60_000,
      requestTimeoutMs: 120,
      flushTimeoutMs: 40,
      replay: { enabled: false },
    });

    // 1. await flush() resolves within flushTimeoutMs even while API hangs
    tracker.track('checkout_completed', { amount: 99 });
    const flushStart = Date.now();
    await tracker.flush();
    const flushElapsed = Date.now() - flushStart;
    expect(flushElapsed).toBeLessThan(120);
    expect(fetchCalls).toBeGreaterThanOrEqual(1);

    // 2. reset() rotates identity IMMEDIATELY without waiting for the hung flush,
    //    so a subsequent identify() for the next user is never clobbered.
    tracker.identify('user_before_logout');
    const oldAnon = tracker.getAnonymousId();
    const oldSess = tracker.getSessionId();

    const resetPromise = tracker.reset();
    // Immediately after calling reset() (synchronously), old user_id is cleared & IDs rotated
    expect(tracker.getUserId()).toBe('');
    expect(tracker.getAnonymousId()).not.toBe(oldAnon);
    expect(tracker.getSessionId()).not.toBe(oldSess);

    // Next user signs in immediately while old reset flush is still pending
    tracker.identify('user_after_login');
    await resetPromise;
    expect(tracker.getUserId()).toBe('user_after_login');

    // 3. unmount() immediately tears down patches/listeners synchronously and resolves within flushTimeoutMs
    const unmountStart = Date.now();
    const unmountPromise = tracker.unmount('spa_unmount');
    expect(window.fetch).toBe(prePatchFetch);
    await unmountPromise;
    expect(Date.now() - unmountStart).toBeLessThan(120);

    // Wait past requestTimeoutMs to confirm AbortController cancelled the hanging fetches
    await new Promise((r) => setTimeout(r, 160));
    expect(abortCount).toBeGreaterThanOrEqual(1);
  });

  it('opens circuit breaker with exponential backoff during 5xx outages and recovers via half-open probe', async () => {
    vi.useFakeTimers();
    let apiStatus = 503;
    const requestedUrls: string[] = [];

    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (apiStatus >= 500) {
        return new Response('<html>503 Service Unavailable</html>', {
          status: apiStatus,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response(JSON.stringify({ accepted: true }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof window.fetch;

    let emitRrweb!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    const mockReplay = new ReplayPlugin(
      {
        mode: 'always',
        chunkIntervalMs: 60_000,
      },
      ({ emit }) => {
        emitRrweb = emit;
        return () => {};
      }
    );

    tracker = createTracker({
      apiKey: 'pk_resilience_cb',
      endpoint: 'http://ingest.cb.test',
      batchSize: 50,
      flushIntervalMs: 60_000,
      remoteConfig: false,
      requestTimeoutMs: 1_000,
      flushTimeoutMs: 500,
      circuitBreaker: {
        failureThreshold: 2,
        baseCooldownMs: 10_000,
        maxCooldownMs: 40_000,
      },
      replay: { enabled: false },
      plugins: [mockReplay],
    });

    // Failure #1 & #2 -> trips circuit breaker (cooldown = 10s)
    tracker.track('ev_1');
    await tracker.flush();
    expect(tracker.canSendTelemetry()).toBe(true);

    tracker.track('ev_2');
    await tracker.flush();
    expect(tracker.canSendTelemetry()).toBe(false);
    const callsWhenOpened = requestedUrls.length;

    // While circuit is open: events, replay chunks, and remote config must make ZERO network calls
    tracker.track('ev_during_outage');
    emitRrweb({ type: 4, data: { width: 1280, height: 720 }, timestamp: Date.now() }, false);
    emitRrweb({ type: 2, data: { node: {} }, timestamp: Date.now() + 10 }, false);
    await tracker.flush();
    await tracker.syncRemoteConfig();
    expect(requestedUrls.length).toBe(callsWhenOpened);

    // Advance 10s -> half-open probe fires and still gets 503 -> doubles cooldown to 20s
    vi.advanceTimersByTime(10_000);
    expect(tracker.canSendTelemetry()).toBe(true);
    tracker.track('ev_probe_fail');
    await tracker.flush();
    expect(requestedUrls.length).toBe(callsWhenOpened + 1);
    expect(tracker.canSendTelemetry()).toBe(false);

    // After 15s (< 20s doubled cooldown), circuit must STILL be open
    vi.advanceTimersByTime(15_000);
    expect(tracker.canSendTelemetry()).toBe(false);
    tracker.track('ev_still_cooling');
    await tracker.flush();
    expect(requestedUrls.length).toBe(callsWhenOpened + 1);

    // Restore API and advance remaining 5s (total 20s) -> half-open probe succeeds and closes circuit
    apiStatus = 202;
    vi.advanceTimersByTime(5_000);
    expect(tracker.canSendTelemetry()).toBe(true);
    tracker.track('ev_recovered');
    await tracker.flush();
    expect(tracker.canSendTelemetry()).toBe(true);
    expect(requestedUrls.length).toBe(callsWhenOpened + 2);
  });

  it('bounds concurrent in-flight requests and in-memory queue size when API hangs', async () => {
    let activeNow = 0;
    let peakActive = 0;
    const resolvers: Array<() => void> = [];

    window.fetch = vi.fn(() => {
      activeNow++;
      peakActive = Math.max(peakActive, activeNow);
      return new Promise<Response>((resolve) => {
        resolvers.push(() => {
          activeNow--;
          resolve(new Response(JSON.stringify({ accepted: true }), { status: 202 }));
        });
      });
    }) as unknown as typeof window.fetch;

    tracker = createTracker({
      apiKey: 'pk_resilience_cap',
      endpoint: 'http://ingest.cap.test',
      batchSize: 50,
      flushIntervalMs: 60_000,
      remoteConfig: false,
      requestTimeoutMs: 5_000,
      flushTimeoutMs: 20,
      maxInFlightRequests: 2,
      maxQueueSize: 5,
      replay: { enabled: false },
    });

    // Trigger 5 flushes concurrently while API hangs
    for (let i = 0; i < 5; i++) {
      tracker.track(`burst_${i}`);
      void tracker.flush();
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(peakActive).toBeLessThanOrEqual(2);

    // Enqueue 12 more events while all 2 slots are occupied -> in-memory queue stays capped at 5
    for (let i = 0; i < 12; i++) {
      tracker.track(`queued_${i}`);
    }
    expect(tracker.getState().queuedEvents).toBeLessThanOrEqual(5);

    // Cleanly release pending mock requests
    for (const r of resolvers) r();
  });

  it('sets keepalive: true ONLY on beacon/unload flushes under 60KB, never on normal flushes', async () => {
    const capturedInits: Array<{ url: string; keepalive: boolean | undefined }> = [];

    window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      capturedInits.push({ url, keepalive: init?.keepalive });
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as unknown as typeof window.fetch;

    // Disable sendBeacon so useBeacon=true falls back to fetch
    Object.defineProperty(navigator, 'sendBeacon', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    tracker = createTracker({
      apiKey: 'pk_resilience_keepalive',
      endpoint: 'http://ingest.ka.test',
      batchSize: 50,
      flushIntervalMs: 60_000,
      remoteConfig: false,
      replay: { enabled: false },
    });

    // 1. Normal flush -> keepalive must be false
    tracker.track('normal_click');
    await tracker.flush(false);
    expect(capturedInits[0]?.keepalive).toBe(false);

    // 2. Unload/beacon small flush -> keepalive must be true
    tracker.track('small_unload');
    await tracker.flush(true);
    expect(capturedInits[1]?.keepalive).toBe(true);

    // 3. Unload/beacon oversized UTF-8 flush (> 60KB bytes) -> keepalive must be false
    tracker.track('huge_unload', { blob: '中'.repeat(25_000) });
    await tracker.flush(true);
    expect(capturedInits[2]?.keepalive).toBe(false);
  });

  it('handles non-JSON 200 HTML maintenance pages and ignores same-origin /v1/config across multiple trackers', async () => {
    const fetchedUrls: string[] = [];

    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.includes('/__pt/v1/config')) {
        return new Response('<html>Maintenance</html>', {
          status: 503,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response('<html>OK Maintenance</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }) as unknown as typeof window.fetch;

    const sameOriginEndpoint = `${window.location.origin}/__pt`;
    const firstTrackerEvents: Array<{ event_type: string; event_name: string }> = [];

    tracker = createTracker({
      apiKey: 'pk_host_proxy',
      endpoint: sameOriginEndpoint,
      batchSize: 50,
      flushIntervalMs: 60_000,
      remoteConfig: false,
      replay: { enabled: false },
    });
    tracker.onEvent((ev) => firstTrackerEvents.push(ev));

    // Second tracker initializes after first tracker patched window.fetch and calls /__pt/v1/config
    extraTracker = createTracker({
      apiKey: 'pk_sub_proxy',
      endpoint: sameOriginEndpoint,
      batchSize: 50,
      flushIntervalMs: 60_000,
      remoteConfig: true,
      replay: { enabled: false },
    });

    const cfg = await extraTracker.syncRemoteConfig();
    expect(cfg).toBeNull();
    expect(fetchedUrls.some((u) => u.includes('/__pt/v1/config?api_key='))).toBe(true);

    // First tracker's NetworkPlugin must NOT record the failed /__pt/v1/config as a client $api_error!
    expect(firstTrackerEvents.some((e) => e.event_type === '$network')).toBe(false);

    // 200 HTML response on /v1/e must not throw either
    tracker.track('still_safe');
    await expect(tracker.flush()).resolves.toBeUndefined();
  });

  it('synchronously snapshots in-progress replay chunks under old sessionId during reset()', async () => {
    const replaySessionIds: string[] = [];

    window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/r') && init?.headers) {
        const hdrs = new Headers(init.headers);
        const sid = hdrs.get('x-session-id');
        if (sid) replaySessionIds.push(sid);
      }
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as unknown as typeof window.fetch;

    let emitRrweb!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    const mockReplay = new ReplayPlugin(
      { mode: 'always', chunkIntervalMs: 60_000 },
      ({ emit }) => {
        emitRrweb = emit;
        return () => {};
      }
    );

    tracker = createTracker({
      apiKey: 'pk_reset_replay_sid',
      endpoint: 'http://ingest.reset.test',
      batchSize: 50,
      flushIntervalMs: 60_000,
      remoteConfig: false,
      replay: { enabled: false },
      plugins: [mockReplay],
    });

    const oldSessionId = tracker.getSessionId();
    emitRrweb({ type: 4, data: { width: 1280, height: 720 }, timestamp: Date.now() }, false);
    emitRrweb({ type: 2, data: { node: {} }, timestamp: Date.now() + 10 }, false);
    // Simulate a real user click so activation gate promotes the recording before logout reset()
    emitRrweb({ type: 3, data: { source: 2, type: 2, id: 1 }, timestamp: Date.now() + 20 }, false);

    await tracker.reset();
    expect(tracker.getSessionId()).not.toBe(oldSessionId);
    expect(replaySessionIds).toEqual([oldSessionId]);
  });

  it('retries transient 5xx replay chunk uploads (3 attempts for keyframes) and splits >60KB beacon flushes', async () => {
    let replayAttempts = 0;
    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/r')) {
        replayAttempts++;
        if (replayAttempts < 3) {
          return new Response(JSON.stringify({ error: 'temporary upstream error' }), { status: 503 });
        }
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }
      return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
    }) as unknown as typeof window.fetch;

    const beaconSizes: number[] = [];
    const origSendBeacon = navigator.sendBeacon;
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      writable: true,
      value: vi.fn((_url: string, data: BodyInit) => {
        const size = data instanceof Blob ? data.size : String(data).length;
        beaconSizes.push(size);
        return true;
      }),
    });

    try {
      tracker = createTracker({
        apiKey: 'pk_retry_and_beacon',
        endpoint: 'http://ingest.retry.test',
        batchSize: 500,
        flushIntervalMs: 60_000,
        remoteConfig: false,
        replay: { enabled: false },
        circuitBreaker: { failureThreshold: 5 },
      });

      const ok = await tracker.sendReplayChunk(
        {
          chunkIndex: 0,
          startClientTs: Date.now(),
          endClientTs: Date.now() + 1000,
          hasFullSnapshot: true,
          eventsCount: 2,
        },
        new Uint8Array([0x1f, 0x8b, 0x08, 0x00])
      );
      expect(ok).toBe(true);
      expect(replayAttempts).toBe(3);

      // Enqueue ~80KB of events and flush with useBeacon=true -> must split into multiple <=60KB beacons
      const bigVal = 'x'.repeat(1_800);
      for (let i = 0; i < 45; i++) {
        tracker.track('large_unload_event', { idx: i, blob: bigVal });
      }
      await tracker.flush(true);
      expect(beaconSizes.length).toBeGreaterThanOrEqual(2);
      expect(beaconSizes.every((s) => s <= 60 * 1024)).toBe(true);
    } finally {
      Object.defineProperty(navigator, 'sendBeacon', {
        configurable: true,
        writable: true,
        value: origSendBeacon,
      });
    }
  });

  it('resolves region presets (global default, cn, auto) and keeps explicit endpoint precedence', () => {
    expect(resolveIngestEndpoints({})).toEqual({
      endpoint: DEFAULT_INGEST_ENDPOINT,
      region: 'global',
      fallbackEndpoints: [],
    });

    expect(resolveIngestEndpoints({ region: 'cn' })).toEqual({
      endpoint: CN_INGEST_ENDPOINT,
      region: 'cn',
      fallbackEndpoints: [DEFAULT_INGEST_ENDPOINT],
    });

    expect(
      resolveIngestEndpoints({
        endpoint: 'https://ingest-cn.prooftrace.dev/',
        region: 'global',
      })
    ).toEqual({
      endpoint: CN_INGEST_ENDPOINT,
      region: 'global',
      fallbackEndpoints: [],
    });

    expect(
      resolveIngestEndpoints({
        endpoint: 'https://custom-cn.example.com/',
        fallbackEndpoints: ['https://custom-cn.example.com', 'https://backup.example.com/'],
      })
    ).toEqual({
      endpoint: 'https://custom-cn.example.com',
      region: 'global',
      fallbackEndpoints: ['https://backup.example.com'],
    });

    const autoRes = resolveIngestEndpoints({ region: 'auto' });
    expect([DEFAULT_INGEST_ENDPOINT, CN_INGEST_ENDPOINT]).toContain(autoRes.endpoint);
    expect(autoRes.fallbackEndpoints).toEqual([
      autoRes.endpoint === CN_INGEST_ENDPOINT ? DEFAULT_INGEST_ENDPOINT : CN_INGEST_ENDPOINT,
    ]);
  });

  it('fails over to fallbackEndpoints on consecutive transient failures, never on 401, and ignores fallback URLs in NetworkPlugin', async () => {
    const calledUrls: string[] = [];
    let primaryStatus = 503;

    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(url);
      if (url.startsWith('http://primary.ingest.test')) {
        return new Response(JSON.stringify({ error: 'primary unavailable' }), { status: primaryStatus });
      }
      return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
    }) as unknown as typeof window.fetch;

    const capturedEvents: Array<{ event_type: string; event_name: string }> = [];
    tracker = createTracker({
      apiKey: 'pk_failover_test',
      endpoint: 'http://primary.ingest.test',
      fallbackEndpoints: ['http://backup.ingest.test'],
      batchSize: 50,
      flushIntervalMs: 60_000,
      remoteConfig: false,
      replay: { enabled: false },
      circuitBreaker: { failureThreshold: 3, baseCooldownMs: 30_000 },
    });
    tracker.onEvent((ev) => capturedEvents.push(ev));

    // 401 auth rejection on primary must NOT trigger failover
    primaryStatus = 401;
    tracker.track('auth_reject_event');
    await tracker.flush();
    expect(tracker.getActiveEndpoint()).toBe('http://primary.ingest.test');

    // 2 consecutive 503 transient failures on primary trigger failover to backup BEFORE circuit opens
    primaryStatus = 503;
    tracker.track('fail_1');
    await tracker.flush();
    expect(tracker.getActiveEndpoint()).toBe('http://primary.ingest.test');

    tracker.track('fail_2');
    await tracker.flush();
    expect(tracker.getActiveEndpoint()).toBe('http://backup.ingest.test');

    // Next flush immediately succeeds via backup endpoint
    tracker.track('recovered_on_backup');
    await tracker.flush();
    expect(calledUrls.some((u) => u === 'http://backup.ingest.test/v1/e')).toBe(true);
    expect(tracker.getActiveEndpoint()).toBe('http://backup.ingest.test');

    // Direct fetch through patched window.fetch to backup ingest URL must be ignored by NetworkPlugin
    await window.fetch('http://backup.ingest.test/v1/e', { method: 'POST', body: '{}' });
    expect(capturedEvents.some((e) => e.event_type === '$network')).toBe(false);
  });
});
