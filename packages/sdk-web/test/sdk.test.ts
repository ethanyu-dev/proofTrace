// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'fflate';
import {
  createTracker,
  DEFAULT_INGEST_ENDPOINT,
  generateUuidV7,
  ReplayPlugin,
  type BehaviorTracker,
  type RrwebEvent,
} from '../src/index.js';

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

describe('@prooftrace/sdk-web', () => {
  let requests: RecordedRequest[] = [];
  let origFetch: typeof window.fetch;
  let tracker: BehaviorTracker | null = null;

  beforeEach(() => {
    requests = [];
    window.localStorage?.clear();
    window.sessionStorage?.clear();
    origFetch = window.fetch;

    window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
      }

      if (url.startsWith('http://ingest.test') || url.startsWith(DEFAULT_INGEST_ENDPOINT)) {
        let parsedBody: unknown = init?.body;
        if (typeof init?.body === 'string') {
          parsedBody = JSON.parse(init.body);
        } else if (init?.body instanceof Uint8Array && url.endsWith('/v1/e')) {
          parsedBody = JSON.parse(new TextDecoder().decode(gunzipSync(init.body)));
        }
        requests.push({ url, headers: hdrs, body: parsedBody });
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }

      if (url.includes('/api/fail-502')) {
        return new Response(JSON.stringify({ code: 'GATEWAY_TIMEOUT' }), {
          status: 502,
          headers: {
            traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          },
        });
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof window.fetch;
  });

  afterEach(() => {
    tracker?.destroy();
    tracker = null;
    window.fetch = origFetch;
  });

  it('generates strictly time-ordered RFC 9562 UUIDv7 identifiers', () => {
    const a = generateUuidV7(1_765_856_000_000);
    const b = generateUuidV7(1_765_856_001_000);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
  });

  it('defaults endpoint to https://ingest.prooftrace.dev when omitted', async () => {
    expect(DEFAULT_INGEST_ENDPOINT).toBe('https://ingest.prooftrace.dev');
    tracker = createTracker({
      apiKey: 'pk_live_default_endpoint',
      batchSize: 50,
      flushIntervalMs: 60_000,
      replay: { enabled: false },
    });

    expect(tracker.config.endpoint).toBe('https://ingest.prooftrace.dev');
    tracker.track('default_endpoint_check', { ok: true });
    await tracker.flush();

    expect(requests.some((r) => r.url === 'https://ingest.prooftrace.dev/v1/e')).toBe(true);
  });

  it('tracks SPA navigation, custom events, identify/reset, error rate-limit, and network trace_id without self-recursion', async () => {
    tracker = createTracker({
      apiKey: 'pk_test_123456',
      endpoint: 'http://ingest.test',
      batchSize: 50,
      flushIntervalMs: 60_000,
      replay: { enabled: false },
    });

    // 1. SPA navigation emits $pageleave + $pageview
    window.history.pushState({}, '', '/pricing?token=supersecret');

    // 2. Custom event with global properties
    tracker.setGlobalProperties({ env: 'staging' });
    tracker.track('select_plan', { plan: 'pro', price: 99 });

    // 3. Network failure captures HTTP 502 + W3C traceparent
    await window.fetch('https://shop.test/api/fail-502', { method: 'POST' });

    // 4. ErrorPlugin caps runaway identical errors at 5 per minute
    for (let i = 0; i < 8; i++) {
      tracker.captureException(new TypeError('Duplicate crash loop'));
    }

    // 5. Identify links anonymous_id -> user_id
    const oldAnon = tracker.getAnonymousId();
    const oldSess = tracker.getSessionId();
    tracker.identify('user_99');

    await tracker.flush();

    const eventPayloads = requests
      .filter((r) => r.url.endsWith('/v1/e'))
      .flatMap((r) => (r.body as { events: Array<Record<string, unknown>> }).events);

    // Must contain initial $pageview, $pageleave, /pricing $pageview (redacted token!), select_plan, $api_error, capped 5 errors, $identify
    expect(eventPayloads.some((e) => e.event_type === '$pageview' && e.path === '/pricing')).toBe(true);
    const pricingPv = eventPayloads.find((e) => e.event_type === '$pageview' && e.path === '/pricing');
    expect(String(pricingPv?.url)).toContain('REDACTED');

    const netErr = eventPayloads.find((e) => e.event_name === '$api_error');
    expect(netErr?.http_status).toBe(502);
    expect(netErr?.trace_id).toBe('4bf92f3577b34da6a3ce929d0e0e4736');

    const jsErrs = eventPayloads.filter((e) => e.event_type === '$error');
    expect(jsErrs.length).toBe(5); // Capped at 5/min per fingerprint!

    // Ensure no telemetry self-ingestion calls were intercepted as $network events
    expect(eventPayloads.filter((e) => e.event_type === '$network').length).toBe(1);

    // 6. Reset rotates anonymous_id and session_id and clears user_id
    await tracker.reset();
    expect(tracker.getUserId()).toBe('');
    expect(tracker.getAnonymousId()).not.toBe(oldAnon);
    expect(tracker.getSessionId()).not.toBe(oldSess);
  });

  it('buffers rrweb chunks in on_error mode and retroactively flushes on error/trigger event', async () => {
    let emitRrweb!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    const mockReplayPlugin = new ReplayPlugin(
      {
        mode: 'on_error',
        chunkIntervalMs: 60_000,
        bufferWindowMs: 60_000,
        triggerEvents: ['payment_failed'],
      },
      ({ emit }) => {
        emitRrweb = emit;
        return () => {};
      }
    );

    tracker = createTracker({
      apiKey: 'pk_test_123456',
      endpoint: 'http://ingest.test',
      batchSize: 50,
      flushIntervalMs: 60_000,
      replay: { enabled: false },
      plugins: [mockReplayPlugin],
    });

    const t0 = Date.now();
    // Simulate Meta (4) + FullSnapshot (2) + Incremental (3) BEFORE any error
    emitRrweb({ type: 4, data: { href: 'http://localhost/', width: 1280, height: 720 }, timestamp: t0 }, false);
    emitRrweb({ type: 2, data: { node: {}, initialOffset: { top: 0, left: 0 } }, timestamp: t0 + 10 }, false);
    emitRrweb({ type: 3, data: { source: 1 }, timestamp: t0 + 500 }, false);

    // Normal custom event should NOT upload replay chunks yet
    tracker.track('browse_catalog');
    await new Promise((r) => setTimeout(r, 30));
    expect(requests.filter((r) => r.url.endsWith('/v1/r')).length).toBe(0);

    // Triggering a configured custom event immediately flushes the buffered historical snapshot!
    tracker.track('payment_failed', { reason: 'card_declined' });
    await new Promise((r) => setTimeout(r, 60));

    const replayReqs = requests.filter((r) => r.url.endsWith('/v1/r'));
    expect(replayReqs.length).toBe(1);
    expect(replayReqs[0].headers['x-has-full-snapshot']).toBe('1');
    expect(replayReqs[0].headers['x-events-count']).toBe('3');
    const decompressed = JSON.parse(
      new TextDecoder().decode(gunzipSync(replayReqs[0].body as Uint8Array))
    ) as RrwebEvent[];
    expect(decompressed.length).toBe(3);
  });

  it('normalizes micro-frontend basename, tracks sub-module tabs, inner container scroll, heartbeat slices, HTTP-200 business errors, and clean unmount', async () => {
    vi.useFakeTimers();
    try {
      window.history.replaceState({}, '', '/product-ops/whitelist-config');

      // Override fetch for HTTP-200 business error test
      const baseMock = window.fetch;
      window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v1/admin/whitelist/create')) {
          return new Response(JSON.stringify({ code: 400, error: 'Duplicate user whitelist' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return baseMock(input, init);
      }) as unknown as typeof window.fetch;

      tracker = createTracker({
        apiKey: 'pk_test_123456',
        endpoint: 'http://ingest.test',
        batchSize: 100,
        flushIntervalMs: 120_000,
        replay: { enabled: false },
        lifecycle: {
          routerBasename: '/product-ops',
          heartbeatIntervalMs: 10_000,
          idleTimeoutMs: 60_000,
          routeResolver: ({ normalizedPath }) =>
            normalizedPath === '/whitelist-config'
              ? {
                  module_group: 'whitelist-config',
                  module_key: 'whitelist-config',
                  module_label: '白名单配置',
                  sub_module: 'whitelist',
                }
              : null,
        },
        network: {
          captureMutations: true,
          inspectJsonError: (body) => {
            const b = body as { code?: number; error?: string };
            if (b?.error || (b?.code && b.code >= 400)) {
              return { isError: true, code: b.code ?? 400, message: b.error || 'Biz error' };
            }
            return null;
          },
        },
      });

      // Simulate scrolling inside an Ant Design <Content style={{ overflow: 'auto' }}> container
      const innerScrollBox = document.createElement('div');
      Object.defineProperty(innerScrollBox, 'scrollHeight', { value: 1000, configurable: true });
      Object.defineProperty(innerScrollBox, 'clientHeight', { value: 400, configurable: true });
      Object.defineProperty(innerScrollBox, 'scrollTop', { value: 400, configurable: true });
      document.body.appendChild(innerScrollBox);
      innerScrollBox.dispatchEvent(new Event('scroll', { bubbles: false }));

      // Advance 10s -> triggers periodic $heartbeat slice (10,000ms active)
      vi.advanceTimersByTime(10_000);

      // Advance 4s -> switch tab to 'retention' -> flushes 4s slice under 'whitelist', emits $subview
      vi.advanceTimersByTime(4_000);
      tracker.setSubModule('retention');

      // Advance 3s -> trigger HTTP-200 business error on mutation API
      vi.advanceTimersByTime(3_000);
      await window.fetch('https://admin.test/v1/admin/whitelist/create', { method: 'POST' });

      // Explicit trackApiAction for AI tool call
      tracker.trackApiAction({
        method: 'POST',
        apiPath: '/server/ai-tools/schema-create',
        durationMs: 4200,
        httpStatus: 200,
        bizSuccess: true,
        category: 'ai_tool',
      });

      // Advance 2s -> simulate Wujie micro-frontend unmount -> emits final $pageleave (5s under 'retention') and flushes
      vi.advanceTimersByTime(2_000);
      await tracker.unmount('wujie_unmount');

      innerScrollBox.remove();

      const eventPayloads = requests
        .filter((r) => r.url.endsWith('/v1/e'))
        .flatMap((r) => (r.body as { events: Array<Record<string, unknown>> }).events);

      const pv = eventPayloads.find((e) => e.event_type === '$pageview');
      expect(pv?.path).toBe('/whitelist-config');
      expect((pv?.props as Record<string, unknown>)?.module_key).toBe('whitelist-config');

      const heartbeats = eventPayloads.filter((e) => e.event_type === '$heartbeat');
      expect(heartbeats.length).toBe(2); // 10s periodic + 4s submodule_switch
      expect(heartbeats[0].active_duration_ms).toBe(10_000);
      expect(heartbeats[0].max_scroll_pct).toBe(80); // (400 + 400) / 1000 = 80% from inner container!
      expect((heartbeats[0].props as Record<string, unknown>)?.sub_module).toBe('whitelist');
      expect(heartbeats[1].active_duration_ms).toBe(4_000);
      expect((heartbeats[1].props as Record<string, unknown>)?.slice_reason).toBe('submodule_switch');

      const subview = eventPayloads.find((e) => e.event_type === '$subview');
      expect((subview?.props as Record<string, unknown>)?.sub_module).toBe('retention');
      expect((subview?.props as Record<string, unknown>)?.prev_sub_module).toBe('whitelist');

      const apiActions = eventPayloads.filter((e) => e.event_name === '$api_action');
      expect(apiActions.length).toBe(2);
      const bizErrAction = apiActions.find(
        (e) => (e.props as Record<string, unknown>)?.api_path === '/v1/admin/whitelist/create'
      );
      expect((bizErrAction?.props as Record<string, unknown>)?.biz_success).toBe(false);
      expect((bizErrAction?.props as Record<string, unknown>)?.biz_error_code).toBe('400');

      const pageLeave = eventPayloads.find((e) => e.event_type === '$pageleave');
      expect(pageLeave?.active_duration_ms).toBe(5_000); // 3s + 2s under 'retention', zero double-counting!
      expect((pageLeave?.props as Record<string, unknown>)?.leave_reason).toBe('wujie_unmount');
      expect((pageLeave?.props as Record<string, unknown>)?.sub_module).toBe('retention');

      // Total active across heartbeats + pageleave = 10s + 4s + 5s = exact 19s
      const totalActive = [...heartbeats, pageLeave].reduce(
        (acc, e) => acc + Number(e?.active_duration_ms ?? 0),
        0
      );
      expect(totalActive).toBe(19_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores AbortError, labels fast captureAll requests as $api_request, and fires sendBeacon synchronously on unload flush', async () => {
    const eventsSent: Array<Record<string, unknown>> = [];
    const callOrder: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/aborted')) {
        const err = new Error('The user aborted a request.');
        err.name = 'AbortError';
        throw err;
      }
      if (url.endsWith('/api/fast-ok')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
    });
    window.fetch = fetchMock as unknown as typeof fetch;

    const beaconMock = vi.fn((url: string, data?: BodyInit | null) => {
      callOrder.push(`beacon:${url}`);
      return true;
    });
    Object.defineProperty(navigator, 'sendBeacon', {
      value: beaconMock,
      configurable: true,
      writable: true,
    });

    const slowPlugin = {
      name: 'slow-unload-plugin',
      setup() {},
      async onFlush() {
        await new Promise((r) => setTimeout(r, 20));
        callOrder.push('plugin:done');
      },
    };

    const localTracker = createTracker({
      apiKey: 'pk_test_phase0_sdk',
      endpoint: 'https://ingest.test.local',
      batchSize: 50,
      flushIntervalMs: 60_000,
      network: { enabled: true, captureAll: true, slowThresholdMs: 2_000 },
      replay: { enabled: false, mode: 'off' },
      plugins: [slowPlugin],
    });
    localTracker.onEvent((ev) => eventsSent.push(ev as unknown as Record<string, unknown>));

    await expect(window.fetch('https://app.test.local/api/aborted')).rejects.toThrow('aborted');
    await window.fetch('https://app.test.local/api/fast-ok');

    expect(eventsSent.some((e) => e.event_name === '$api_error')).toBe(false);
    const fastOk = eventsSent.find((e) => e.event_name === '$api_request');
    expect(fastOk?.http_status).toBe(200);

    // Unload flush(true) must fire sendBeacon BEFORE slowPlugin resolves
    localTracker.track('before_unload_evt');
    await localTracker.flush(true);
    expect(callOrder[0]).toBe('beacon:https://ingest.test.local/v1/e');
    expect(callOrder[1]).toBe('plugin:done');

    localTracker.destroy();
  });

  it('syncs project replay sampling rate and full-capture mode from /v1/config and /v1/e responses', async () => {
    let remoteConfig: { replay_mode: 'off' | 'sample' | 'on_error' | 'always'; replay_sample_rate: number } = {
      replay_mode: 'always',
      replay_sample_rate: 1,
    };

    window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
      }
      if (url.endsWith('/v1/config')) {
        requests.push({ url, headers: hdrs, body: null });
        return new Response(JSON.stringify({ project_id: 'proj_cfg', config: remoteConfig }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/v1/e') || url.endsWith('/v1/r')) {
        requests.push({ url, headers: hdrs, body: init?.body });
        return new Response(JSON.stringify({ accepted: true, config: remoteConfig }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof window.fetch;

    // Even when local fallback starts in on_error mode, Project Settings 'always' takes effect automatically
    tracker = createTracker({
      apiKey: 'pk_test_remote_sync',
      endpoint: 'http://ingest.test',
      batchSize: 50,
      flushIntervalMs: 60_000,
      replay: {
        mode: 'on_error',
        chunkIntervalMs: 60_000,
      },
    });

    await tracker.syncRemoteConfig();
    expect(requests.some((r) => r.url === 'http://ingest.test/v1/config' && r.headers['x-api-key'] === 'pk_test_remote_sync')).toBe(true);
    expect(tracker.getState().replay.mode).toBe('always');
    expect(tracker.getState().replay.sampleRate).toBe(1);
    expect(tracker.getState().replay.triggered).toBe(true);

    // Hot update via /v1/e response: 0% sample rate strictly disables recording
    remoteConfig = { replay_mode: 'sample', replay_sample_rate: 0 };
    tracker.track('config_hot_update');
    await tracker.flush();
    expect(tracker.getState().replay.mode).toBe('sample');
    expect(tracker.getState().replay.sampleRate).toBe(0);
    expect(tracker.getState().replay.active).toBe(false);
    expect(tracker.getState().replay.triggered).toBe(false);

    // Hot update via /v1/e response: 100% sample rate records continuously without error
    remoteConfig = { replay_mode: 'sample', replay_sample_rate: 1 };
    tracker.track('config_hot_update_full');
    await tracker.flush();
    expect(tracker.getState().replay.mode).toBe('sample');
    expect(tracker.getState().replay.sampleRate).toBe(1);
    expect(tracker.getState().replay.triggered).toBe(true);

    // Explicit local imperative override is not clobbered by subsequent /v1/e remote configs
    tracker.setReplayConfig({ mode: 'off' });
    expect(tracker.getState().replay.mode).toBe('off');
    remoteConfig = { replay_mode: 'always', replay_sample_rate: 1 };
    tracker.track('keep_local_override');
    await tracker.flush();
    expect(tracker.getState().replay.mode).toBe('off');
  });
});
