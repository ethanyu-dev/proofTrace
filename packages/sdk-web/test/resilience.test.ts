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

  describe('offline IndexedDB drain cross-tab deduplication and pacing', () => {
    let origIndexedDb: typeof globalThis.indexedDB;
    let origNavigatorLocks: unknown;

    interface MockIdbRow {
      id: number;
      payload: unknown;
      createdAt: number;
    }

    function installMockIndexedDb() {
      let nextId = 1;
      const rows = new Map<number, MockIdbRow>();

      const makeTx = () => {
        const tx: {
          oncomplete: (() => void) | null;
          onerror: (() => void) | null;
          onabort: (() => void) | null;
          objectStore: () => unknown;
        } = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: () => ({
            count: () => {
              const req: { result: number; onsuccess: (() => void) | null } = {
                result: rows.size,
                onsuccess: null,
              };
              queueMicrotask(() => {
                req.onsuccess?.();
                queueMicrotask(() => tx.oncomplete?.());
              });
              return req;
            },
            add: (val: { payload: unknown; createdAt: number }) => {
              const id = nextId++;
              rows.set(id, { id, payload: val.payload, createdAt: val.createdAt });
            },
            delete: (id: number) => {
              rows.delete(id);
              queueMicrotask(() => tx.oncomplete?.());
            },
            openCursor: () => {
              const entries = Array.from(rows.entries()).sort((a, b) => a[0] - b[0]);
              let idx = 0;
              const req: {
                result: { key: number; value: MockIdbRow; continue: () => void; delete: () => void } | null;
                onsuccess: (() => void) | null;
                onerror: (() => void) | null;
              } = {
                result: null,
                onsuccess: null,
                onerror: null,
              };
              const step = () => {
                if (idx < entries.length) {
                  const [key, value] = entries[idx++];
                  req.result = {
                    key,
                    value,
                    continue: () => queueMicrotask(step),
                    delete: () => {
                      rows.delete(key);
                    },
                  };
                } else {
                  req.result = null;
                }
                req.onsuccess?.();
              };
              queueMicrotask(step);
              return req;
            },
          }),
        };
        return tx;
      };

      const fakeDb = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => {},
        transaction: () => makeTx(),
      };

      const fakeIdb = {
        open: () => {
          const req: {
            result: typeof fakeDb;
            onupgradeneeded: (() => void) | null;
            onsuccess: (() => void) | null;
            onerror: (() => void) | null;
            onblocked: (() => void) | null;
          } = {
            result: fakeDb,
            onupgradeneeded: null,
            onsuccess: null,
            onerror: null,
            onblocked: null,
          };
          queueMicrotask(() => req.onsuccess?.());
          return req;
        },
      };

      Object.defineProperty(globalThis, 'indexedDB', {
        value: fakeIdb,
        configurable: true,
        writable: true,
      });

      return { rows };
    }

    beforeEach(() => {
      origIndexedDb = globalThis.indexedDB;
      origNavigatorLocks = (navigator as Navigator & { locks?: unknown }).locks;
    });

    afterEach(() => {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: origIndexedDb,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(navigator, 'locks', {
        value: origNavigatorLocks,
        configurable: true,
        writable: true,
      });
    });

    it('uses Web Locks API so 4 concurrent tabs waking on `online` deliver each offline batch exactly once with pacing', async () => {
      const { rows } = installMockIndexedDb();

      // Simulate browser-native Web Locks API shared across tabs on the same origin
      const activeLocks = new Set<string>();
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        writable: true,
        value: {
          async request(
            name: string,
            options: { mode?: string; ifAvailable?: boolean },
            cb: (lock: unknown | null) => Promise<void> | void
          ) {
            if (activeLocks.has(name)) {
              if (options?.ifAvailable) {
                await cb(null);
                return;
              }
            }
            activeLocks.add(name);
            try {
              await cb({ name, mode: options?.mode ?? 'exclusive' });
            } finally {
              activeLocks.delete(name);
            }
          },
        },
      });

      // Pre-seed 3 offline batches for `pk_multitab` + 1 batch for an unrelated `pk_other`
      for (let b = 0; b < 3; b++) {
        rows.set(b + 1, {
          id: b + 1,
          createdAt: Date.now(),
          payload: {
            api_key: 'pk_multitab',
            sent_at: Date.now() - 60_000,
            context: { anonymous_id: 'a1', session_id: 's1', tab_id: 't1' },
            events: Array.from({ length: 15 }, (_, idx) => ({
              event_id: `ev_${b}_${idx}`,
              seq_id: b * 15 + idx + 1,
              event_type: '$error',
              event_name: '$resource_error',
              client_ts: Date.now() - 60_000,
              url: 'https://app.test/',
            })),
          },
        });
      }
      rows.set(99, {
        id: 99,
        createdAt: Date.now(),
        payload: {
          api_key: 'pk_other',
          sent_at: Date.now() - 60_000,
          context: { anonymous_id: 'a2', session_id: 's2', tab_id: 't2' },
          events: [
            {
              event_id: 'ev_other_1',
              seq_id: 1,
              event_type: 'custom',
              event_name: 'other_ev',
              client_ts: Date.now() - 60_000,
              url: 'https://app.test/',
            },
          ],
        },
      });

      const deliveredTimestamps: number[] = [];
      const deliveredFirstEventIds: string[] = [];
      const { gunzipSync, strFromU8 } = await import('fflate');

      window.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        deliveredTimestamps.push(Date.now());
        const hdrs = new Headers(init?.headers);
        let text: string;
        if (hdrs.get('content-encoding') === 'gzip' && init?.body instanceof Uint8Array) {
          text = strFromU8(gunzipSync(init.body));
        } else {
          text = String(init?.body ?? '{}');
        }
        const parsed = JSON.parse(text) as { events: Array<{ event_id: string }> };
        deliveredFirstEventIds.push(parsed.events[0]?.event_id ?? '');
        await new Promise((r) => setTimeout(r, 10));
        return new Response(JSON.stringify({ accepted: parsed.events.length }), { status: 202 });
      }) as unknown as typeof window.fetch;

      const tabs: BehaviorTracker[] = [];
      try {
        // Spawn 4 concurrent tabs on the same origin with short 80ms pacing for fast deterministic test
        for (let i = 0; i < 4; i++) {
          tabs.push(
            createTracker({
              apiKey: 'pk_multitab',
              endpoint: 'http://ingest.multitab.test',
              batchSize: 50,
              flushIntervalMs: 60_000,
              offlineDrainIntervalMs: 80,
              remoteConfig: false,
              replay: { enabled: false },
            })
          );
        }

        // Fire simultaneous `online` event across all 4 tabs
        window.dispatchEvent(new Event('online'));

        // Wait for paced drain of 3 batches (1st immediate + 2 × >=750ms proportional or wait:
        // 15 events / 20 ev/s = 750ms proportional pacing -> wait up to 2.2s)
        await vi.waitFor(
          () => {
            expect(deliveredFirstEventIds).toHaveLength(3);
          },
          { timeout: 3_000 }
        );
        // Give any stray duplicate tab a chance to fire (must remain 3!)
        await new Promise((r) => setTimeout(r, 150));

        // Exactly 3 deliveries (zero duplicates across 4 tabs), and pk_other batch stays untouched in IDB
        expect(deliveredFirstEventIds).toEqual(['ev_0_0', 'ev_1_0', 'ev_2_0']);
        expect(rows.has(99)).toBe(true);
        expect(rows.size).toBe(1);

        // Consecutive batches must be paced (>= 600ms between batches for 15-event batches)
        expect(deliveredTimestamps[1] - deliveredTimestamps[0]).toBeGreaterThanOrEqual(600);
        expect(deliveredTimestamps[2] - deliveredTimestamps[1]).toBeGreaterThanOrEqual(600);
      } finally {
        for (const t of tabs) t.destroy();
      }
    });

    it('falls back to localStorage lease lock when navigator.locks is absent and takes over expired leases', async () => {
      const { rows } = installMockIndexedDb();

      // Remove navigator.locks to force localStorage lease path
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        writable: true,
        value: undefined,
      });

      rows.set(1, {
        id: 1,
        createdAt: Date.now(),
        payload: {
          api_key: 'pk_lease_fallback',
          sent_at: Date.now() - 10_000,
          context: { anonymous_id: 'a1', session_id: 's1', tab_id: 't1' },
          events: [
            {
              event_id: 'ev_lease_1',
              seq_id: 1,
              event_type: 'custom',
              event_name: 'lease_ev',
              client_ts: Date.now() - 10_000,
              url: 'https://app.test/',
            },
          ],
        },
      });

      let fetchCount = 0;
      let releaseFirstFetch!: () => void;
      const firstFetchGate = new Promise<void>((r) => {
        releaseFirstFetch = r;
      });

      window.fetch = vi.fn(async () => {
        fetchCount++;
        if (fetchCount === 1) {
          await firstFetchGate;
        }
        return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
      }) as unknown as typeof window.fetch;

      // Tab 1 acquires localStorage lease and starts draining batch #1 (held in-flight)
      tracker = createTracker({
        apiKey: 'pk_lease_fallback',
        endpoint: 'http://ingest.lease.test',
        batchSize: 50,
        flushIntervalMs: 60_000,
        offlineDrainIntervalMs: 0,
        remoteConfig: false,
        replay: { enabled: false },
      });

      await vi.waitFor(() => {
        expect(fetchCount).toBe(1);
      });

      const activeLockKeys = Object.keys(window.localStorage).filter((k) =>
        k.startsWith('prooftrace_offline_drain_v1_')
      );
      expect(activeLockKeys).toHaveLength(1);
      const leaseKey = activeLockKeys[0]!;

      // Tab 2 starts while Tab 1 holds an active localStorage lease -> must NOT send duplicate
      extraTracker = createTracker({
        apiKey: 'pk_lease_fallback',
        endpoint: 'http://ingest.lease.test',
        batchSize: 50,
        flushIntervalMs: 60_000,
        offlineDrainIntervalMs: 0,
        remoteConfig: false,
        replay: { enabled: false },
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(fetchCount).toBe(1);

      // Release Tab 1's fetch -> deletes row #1 and cleanly removes localStorage lease
      releaseFirstFetch();
      await vi.waitFor(() => {
        expect(rows.size).toBe(0);
      });
      expect(fetchCount).toBe(1);
      expect(window.localStorage.getItem(leaseKey)).toBeNull();

      // Simulate a crashed tab leaving an EXPIRED lease with a newly queued batch #2
      window.localStorage.setItem(
        leaseKey,
        JSON.stringify({ owner: 'crashed_tab', expiresAt: Date.now() - 1_000 })
      );

      rows.set(2, {
        id: 2,
        createdAt: Date.now(),
        payload: {
          api_key: 'pk_lease_fallback',
          sent_at: Date.now() - 10_000,
          context: { anonymous_id: 'a1', session_id: 's1', tab_id: 't1' },
          events: [
            {
              event_id: 'ev_lease_2',
              seq_id: 2,
              event_type: 'custom',
              event_name: 'lease_ev_2',
              client_ts: Date.now() - 10_000,
              url: 'https://app.test/',
            },
          ],
        },
      });
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => {
        expect(fetchCount).toBe(2);
        expect(rows.size).toBe(0);
      });
      expect(window.localStorage.getItem(leaseKey)).toBeNull();
    });
  });

  it('respects Retry-After on /v1/r 429 without clamping to 2.5s, skips delta retries, and isolates /v1/e circuit breaker', async () => {
    vi.useFakeTimers();
    const randSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    const replayCallTimes: number[] = [];
    const eventCalls: string[] = [];
    let replayStatus = 429;

    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/r')) {
        replayCallTimes.push(Date.now());
        if (replayStatus === 429) {
          return new Response(JSON.stringify({ error: 'Replay rate limit exceeded', dimension: 'replay' }), {
            status: 429,
            headers: { 'retry-after': '5' },
          });
        }
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }
      eventCalls.push(url);
      return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
    }) as unknown as typeof window.fetch;

    try {
      tracker = createTracker({
        apiKey: 'pk_replay_429',
        endpoint: 'http://primary.429.test',
        fallbackEndpoints: ['http://backup.429.test'],
        batchSize: 50,
        flushIntervalMs: 60_000,
        remoteConfig: false,
        replay: { enabled: false },
        circuitBreaker: { failureThreshold: 2, baseCooldownMs: 30_000 },
      });

      // 1. Delta chunk gets 429 -> must NOT retry immediately, sets 5s cooldown, must NOT open /v1/e circuit or failover
      const deltaOk = await tracker.sendReplayChunk(
        {
          chunkIndex: 1,
          startClientTs: Date.now(),
          endClientTs: Date.now() + 1000,
          hasFullSnapshot: false,
          eventsCount: 8,
        },
        new Uint8Array([0x1f, 0x8b, 0x08, 0x00])
      );
      expect(deltaOk).toBe(false);
      expect(replayCallTimes).toHaveLength(1);
      expect(tracker.canSendTelemetry()).toBe(true);
      expect(tracker.getActiveEndpoint()).toBe('http://primary.429.test');

      // 2. Normal /v1/e events continue to succeed immediately during /v1/r cooldown
      tracker.track('still_flows_during_replay_429');
      await tracker.flush();
      expect(eventCalls).toEqual(['http://primary.429.test/v1/e']);

      // 3. Another replay chunk during the 5s cooldown is skipped with 0 network calls
      vi.advanceTimersByTime(2_500);
      const skippedOk = await tracker.sendReplayChunk(
        {
          chunkIndex: 2,
          startClientTs: Date.now(),
          endClientTs: Date.now() + 1000,
          hasFullSnapshot: false,
          eventsCount: 8,
        },
        new Uint8Array([0x1f, 0x8b, 0x08, 0x00])
      );
      expect(skippedOk).toBe(false);
      expect(replayCallTimes).toHaveLength(1);

      // 4. After 5s cooldown elapses, FullSnapshot chunk gets 429 then waits FULL 5000ms (not 2500ms!) before 1 retry
      vi.advanceTimersByTime(2_600);
      const keyframePromise = tracker.sendReplayChunk(
        {
          chunkIndex: 3,
          startClientTs: Date.now(),
          endClientTs: Date.now() + 1000,
          hasFullSnapshot: true,
          eventsCount: 2,
        },
        new Uint8Array([0x1f, 0x8b, 0x08, 0x00])
      );
      await vi.advanceTimersByTimeAsync(2_600);
      // At +2.6s (past the old broken 2.5s clamp), retry MUST NOT have fired yet!
      expect(replayCallTimes).toHaveLength(2);

      // Allow the retry to succeed at +5.0s
      replayStatus = 202;
      await vi.advanceTimersByTimeAsync(2_500);
      const keyframeOk = await keyframePromise;
      expect(keyframeOk).toBe(true);
      expect(replayCallTimes).toHaveLength(3);
      expect(replayCallTimes[2] - replayCallTimes[1]).toBeGreaterThanOrEqual(5_000);
    } finally {
      randSpy.mockRestore();
    }
  });
});
