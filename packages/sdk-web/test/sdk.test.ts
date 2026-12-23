// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'fflate';
import {
  createTracker,
  DEFAULT_INGEST_ENDPOINT,
  generateUuidV7,
  normalizeErrorMessageForFingerprint,
  normalizeFrameFileForFingerprint,
  parseStackFrames,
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
      if (url.includes('/v1/config')) {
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
    expect(
      requests.some(
        (r) =>
          r.url === 'http://ingest.test/v1/config?api_key=pk_test_remote_sync' &&
          !r.headers['x-api-key']
      )
    ).toBe(true);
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

  it('parses V8/Firefox/Safari stacks, normalizes cross-release fingerprints, filters ignoreErrors/denyUrls, records console breadcrumbs, and captures API health baseline + biz errors', async () => {
    const v8Frames = parseStackFrames(
      'TypeError: Cannot read properties of undefined\n    at SubmitOrder (https://cdn.novita.ai/assets/Checkout-By7vQlpE.js:12:34)\n    at https://cdn.novita.ai/node_modules/react-dom/index.js:1:200'
    );
    expect(v8Frames).toHaveLength(2);
    expect(v8Frames[0]).toMatchObject({
      fn: 'SubmitOrder',
      line: 12,
      col: 34,
      in_app: true,
    });
    expect(v8Frames[1].in_app).toBe(false);

    const ffFrames = parseStackFrames(
      'handleSave@https://app.novita.ai/assets/Pricing-a1b2c3d4.chunk.js:88:19\n@https://app.novita.ai/assets/main.js:1:10'
    );
    expect(ffFrames[0]).toMatchObject({ fn: 'handleSave', line: 88, col: 19, in_app: true });

    expect(
      normalizeFrameFileForFingerprint('https://cdn.novita.ai/assets/Checkout-By7vQlpE.js')
    ).toBe('/assets/Checkout.js');
    expect(
      normalizeErrorMessageForFingerprint(
        'Order 982341 failed for user 550e8400-e29b-41d4-a716-446655440000'
      )
    ).toBe('Order <id> failed for user <uuid>');

    const captured: Array<Record<string, unknown>> = [];
    const baseFetch = window.fetch;
    window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/v1/orders/')) {
        return new Response(JSON.stringify({ code: 0, data: { ok: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/v1/discounts/')) {
        return new Response(JSON.stringify({ code: 40001, message: 'Quota exceeded' }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-trace-id': 'tr_biz_001' },
        });
      }
      return baseFetch(input, init);
    }) as unknown as typeof window.fetch;

    tracker = createTracker({
      apiKey: 'pk_test_b1_sdk',
      endpoint: 'http://ingest.test',
      release: '2.1.0',
      batchSize: 50,
      flushIntervalMs: 60_000,
      replay: { enabled: false },
      error: {
        ignoreErrors: ['ResizeObserver loop'],
        denyUrls: [/chrome-extension:/],
      },
      network: {
        healthSampleRate: 1.0,
        inspectJsonError: (body) => {
          const b = body as { code?: number; message?: string };
          if (b?.code && b.code !== 0) {
            return { isError: true, code: b.code, message: b.message || 'biz error' };
          }
          return null;
        },
      },
    });
    tracker.onEvent((ev) => captured.push(ev as unknown as Record<string, unknown>));

    // ConsolePlugin records console.warn/error into breadcrumb ring buffer without emitting standalone events
    const warnSpy = vi.spyOn(console, 'warn');
    console.warn('Slow pricing cache', { retries: 2 });
    warnSpy.mockRestore();
    expect(tracker.getBreadcrumbs().some((c) => c.category === 'console' && c.message.includes('Slow pricing cache'))).toBe(true);

    // Ignored error must be dropped
    tracker.captureException(new Error('ResizeObserver loop limit exceeded'));
    expect(captured.filter((e) => e.event_type === '$error')).toHaveLength(0);

    // Two errors with different dynamic order IDs and different chunk hashes must group under the SAME fingerprint
    const e1 = new TypeError('Order 10001 missing subtotal');
    e1.stack = 'TypeError: Order 10001 missing subtotal\n    at calc (https://cdn.novita.ai/assets/Order-a1b2c3d4.js:42:11)';
    const e2 = new TypeError('Order 99988 missing subtotal');
    e2.stack = 'TypeError: Order 99988 missing subtotal\n    at calc (https://cdn.novita.ai/assets/Order-f9e8d7c6.js:42:11)';
    tracker.captureException(e1);
    tracker.captureException(e2);

    const errEvents = captured.filter((e) => e.event_type === '$error');
    expect(errEvents).toHaveLength(2);
    expect(errEvents[0].error_fingerprint).toBe(errEvents[1].error_fingerprint);
    expect(String((errEvents[0].props as Record<string, unknown>)?.breadcrumbs)).toContain('Slow pricing cache');
    expect(String((errEvents[0].props as Record<string, unknown>)?.frames_json)).toContain('"fn":"calc"');

    // Network health baseline + normalized api_route + HTTP 200 $api_biz_error
    await window.fetch('https://api.novita.ai/api/v1/orders/982341');
    await window.fetch('https://api.novita.ai/api/v1/discounts/550e8400-e29b-41d4-a716-446655440000', {
      method: 'POST',
    });
    await tracker.flush();

    const okReq = captured.find((e) => e.event_name === '$api_request');
    expect((okReq?.props as Record<string, unknown>)?.api_route).toBe('/api/v1/orders/:id');
    expect((okReq?.props as Record<string, unknown>)?.sample_weight).toBe(1);

    const bizErr = captured.find((e) => e.event_name === '$api_biz_error');
    expect(bizErr?.event_type).toBe('$network');
    expect(bizErr?.trace_id).toBe('tr_biz_001');
    expect((bizErr?.props as Record<string, unknown>)?.api_route).toBe('/api/v1/discounts/:uuid');
    expect((bizErr?.props as Record<string, unknown>)?.biz_error_code).toBe('40001');
  });

  it('captures Web Vitals, soft-nav $route_perf via markRouteReady, Rage/Dead clicks, Replay frustration flush, and error debug_ids', async () => {
    const captured: Array<Record<string, unknown>> = [];
    const replayUploads: number[] = [];

    // Mock PerformanceObserver to feed synthetic LCP, CLS, INP, and LoAF entries
    const observerCallbacks = new Map<string, (list: { getEntries: () => unknown[] }) => void>();
    const origPerfObserver = globalThis.PerformanceObserver;
    class FakePerformanceObserver {
      static supportedEntryTypes = ['paint', 'largest-contentful-paint', 'layout-shift', 'event', 'long-animation-frame'];
      constructor(private cb: (list: { getEntries: () => unknown[] }) => void) {}
      observe(opts: { type: string }) {
        observerCallbacks.set(opts.type, this.cb);
      }
      disconnect() {}
    }
    (globalThis as unknown as { PerformanceObserver: unknown }).PerformanceObserver =
      FakePerformanceObserver;

    // Register a Vite-style debugId map on globalThis
    (globalThis as unknown as { _debugIds?: Record<string, string> })._debugIds = {
      '/assets/checkout-a1b2.js': '99999999-8888-4777-a666-555555555555',
    };

    const baseFetch = globalThis.fetch;
    window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/v1/r')) {
        replayUploads.push(1);
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      return baseFetch(input, init);
    }) as unknown as typeof window.fetch;

    let emitRrweb: ((ev: { type: number; data: unknown; timestamp: number }) => void) | null = null;
    try {
      tracker = createTracker({
        apiKey: 'pk_test_b2_b3',
        endpoint: 'http://ingest.test',
        release: '3.0.0',
        batchSize: 50,
        flushIntervalMs: 60_000,
        replay: { enabled: false },
        vitals: { enabled: true, sampleRate: 1.0 },
        frustration: { enabled: true, rageClickCount: 3, deadClickTimeoutMs: 320 },
      });
      // Attach ReplayPlugin in on_error mode with fake recorder to verify frustration retroactive flush
      const { ReplayPlugin } = await import('../src/plugins/replay.js');
      tracker.use(
        new ReplayPlugin(
          { mode: 'on_error', chunkIntervalMs: 60_000, triggerOnFrustration: true },
          (opts) => {
            emitRrweb = opts.emit;
            return () => {};
          }
        )
      );
      tracker.onEvent((ev) => captured.push(ev as unknown as Record<string, unknown>));

      // Seed a replay keyframe into ring buffer
      const now = Date.now();
      emitRrweb?.({ type: 4, data: { href: location.href }, timestamp: now - 1000 });
      emitRrweb?.({ type: 2, data: { node: {} }, timestamp: now - 900 });

      // Feed synthetic LCP, CLS, INP, and LoAF entries
      const hero = document.createElement('img');
      hero.setAttribute('data-testid', 'hero-banner');
      document.body.appendChild(hero);
      observerCallbacks.get('largest-contentful-paint')?.({
        getEntries: () => [{ startTime: 1850, element: hero, size: 12000 }],
      });
      observerCallbacks.get('layout-shift')?.({
        getEntries: () => [{ startTime: 200, value: 0.05, hadRecentInput: false, sources: [{ node: hero }] }],
      });
      observerCallbacks.get('event')?.({
        getEntries: () => [{ interactionId: 7, duration: 140, name: 'click', target: hero }],
      });
      observerCallbacks.get('long-animation-frame')?.({
        getEntries: () => [
          {
            duration: 180,
            blockingDuration: 130,
            scripts: [{ sourceURL: 'https://cdn.test/assets/grid.js', sourceFunctionName: 'sortRows', duration: 120 }],
          },
        ],
      });

      // Trigger SPA soft-nav + markRouteReady
      history.pushState({}, '', '/checkout');
      tracker.markRouteReady({ custom_stage: 'hydrated' });

      // ErrorPlugin attaches debug_ids map when stack matches window._debugIds
      const err = new Error('Boom');
      err.stack = 'Error: Boom\n    at pay (https://app.test/assets/checkout-a1b2.js:1:10)';
      tracker.captureException(err);
      const errEv = captured.find((e) => e.event_type === '$error');
      expect(String((errEv?.props as Record<string, unknown>)?.debug_ids)).toContain(
        '99999999-8888-4777-a666-555555555555'
      );

      // Rage click on button triggers $rage_click AND triggers Replay on_error retroactive flush!
      const btn = document.createElement('button');
      btn.setAttribute('data-testid', 'submit-order');
      btn.textContent = 'Sensitive User Secret Text';
      document.body.appendChild(btn);

      for (let i = 0; i < 3; i++) {
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 50 }));
      }

      // Benign opt-out element must NOT emit frustration
      const ignoredBtn = document.createElement('button');
      ignoredBtn.setAttribute('data-pt-no-frustration', 'true');
      document.body.appendChild(ignoredBtn);
      for (let i = 0; i < 4; i++) {
        ignoredBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }));
      }

      // Dead click on another interactive button with no DOM/network/URL effect
      const deadBtn = document.createElement('button');
      deadBtn.setAttribute('data-testid', 'broken-cta');
      document.body.appendChild(deadBtn);
      deadBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 120, clientY: 120 }));
      await new Promise((r) => setTimeout(r, 420));

      // Flush vitals via pagehide / beacon flush
      await tracker.flush(true);

      const vitalEvents = captured.filter((e) => e.event_type === '$vital');
      expect(vitalEvents.some((e) => e.event_name === '$web_vital' && (e.props as Record<string, unknown>).metric === 'LCP')).toBe(true);
      expect(vitalEvents.some((e) => e.event_name === '$web_vital' && (e.props as Record<string, unknown>).metric === 'CLS')).toBe(true);
      expect(vitalEvents.some((e) => e.event_name === '$web_vital' && (e.props as Record<string, unknown>).metric === 'INP')).toBe(true);
      expect(vitalEvents.some((e) => e.event_name === '$long_task')).toBe(true);
      expect(vitalEvents.some((e) => e.event_name === '$route_perf')).toBe(true);

      const rage = captured.filter((e) => e.event_name === '$rage_click');
      expect(rage).toHaveLength(1);
      expect((rage[0].props as Record<string, unknown>).target_selector).toBe('button[data-testid="submit-order"]');
      expect(JSON.stringify(rage[0])).not.toContain('Sensitive User Secret Text');

      const dead = captured.filter((e) => e.event_name === '$dead_click');
      expect(dead).toHaveLength(1);
      expect((dead[0].props as Record<string, unknown>).target_selector).toBe('button[data-testid="broken-cta"]');

      // Replay plugin retroactively flushed buffered chunks on frustration!
      expect(replayUploads.length).toBeGreaterThanOrEqual(1);
    } finally {
      (globalThis as unknown as { PerformanceObserver: unknown }).PerformanceObserver =
        origPerfObserver;
      delete (globalThis as unknown as { _debugIds?: Record<string, string> })._debugIds;
    }
  });

  it('falls back to on_error ring-buffer in sample mode for unsampled sessions when errorFallback is enabled, and disables when errorFallback is false', async () => {
    let emitRrweb: ((ev: { type: number; data: unknown; timestamp: number }, isCheckout?: boolean) => void) | null = null;
    const replayUploads: Array<{ url: string; headers: Record<string, string> }> = [];

    window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
      }
      if (url.endsWith('/v1/r')) {
        replayUploads.push({ url, headers: hdrs });
      }
      return new Response(JSON.stringify({ accepted: true }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof window.fetch;

    // 1. Default errorFallback=true with ultra-low positive sampleRate -> unsampled session enters ring-buffer standby
    const hybridReplay = new ReplayPlugin(
      {
        mode: 'sample',
        sampleRate: 0.000001,
        chunkIntervalMs: 60_000,
        remoteConfig: false,
      } as never,
      (opts) => {
        emitRrweb = opts.emit;
        return () => {};
      }
    );

    tracker = createTracker({
      apiKey: 'pk_hybrid_test',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      batchSize: 50,
      flushIntervalMs: 60_000,
      replay: { enabled: false },
      plugins: [hybridReplay],
    });

    const st0 = tracker.getState().replay;
    expect(st0.mode).toBe('sample');
    expect(st0.active).toBe(true);
    expect(st0.fallbackActive).toBe(true);
    expect(st0.triggered).toBe(false);

    // Emit rrweb frames while healthy -> zero network uploads
    emitRrweb?.({ type: 4, data: { width: 1280, height: 720 }, timestamp: Date.now() - 5000 }, true);
    emitRrweb?.({ type: 2, data: { node: {} }, timestamp: Date.now() - 4900 }, true);
    emitRrweb?.({ type: 3, data: { source: 2 }, timestamp: Date.now() - 1000 }, false);
    await tracker.flush();
    expect(replayUploads).toHaveLength(0);

    // Triggering an error retroactively flushes the buffered replay evidence!
    tracker.captureException(new Error('Unsampled session crashed'));
    await new Promise((r) => setTimeout(r, 80));
    expect(replayUploads.length).toBeGreaterThanOrEqual(1);
    expect(tracker.getState().replay.triggered).toBe(true);

    tracker.destroy();
    replayUploads.length = 0;
    emitRrweb = null;

    // 2. Explicit errorFallback=false -> unsampled session does NOT start rrweb or upload on error
    const strictSampleReplay = new ReplayPlugin(
      {
        mode: 'sample',
        sampleRate: 0.000001,
        errorFallback: false,
        chunkIntervalMs: 60_000,
      },
      (opts) => {
        emitRrweb = opts.emit;
        return () => {};
      }
    );

    tracker = createTracker({
      apiKey: 'pk_strict_sample',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      batchSize: 50,
      flushIntervalMs: 60_000,
      replay: { enabled: false },
      plugins: [strictSampleReplay],
    });

    expect(tracker.getState().replay.active).toBe(false);
    expect(tracker.getState().replay.fallbackActive).toBe(false);
    expect(emitRrweb).toBeNull();
    tracker.captureException(new Error('Should not upload replay'));
    await new Promise((r) => setTimeout(r, 50));
    expect(replayUploads).toHaveLength(0);
  });

  it('enforces per-session chunk/byte caps, resets caps on session reset, and pauses recording when tab is hidden', async () => {
    let emitRrweb: ((ev: { type: number; data: unknown; timestamp: number }, isCheckout?: boolean) => void) | null = null;
    let stopCount = 0;
    let uploadCount = 0;

    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/r')) {
        uploadCount++;
      }
      return new Response(JSON.stringify({ accepted: true }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof window.fetch;

    const cappedReplay = new ReplayPlugin(
      {
        mode: 'always',
        chunkIntervalMs: 60_000,
        maxSessionChunks: 2,
        maxSessionBytes: 10 * 1024 * 1024,
        pauseOnHidden: true,
      },
      (opts) => {
        emitRrweb = opts.emit;
        return () => {
          stopCount++;
        };
      }
    );

    tracker = createTracker({
      apiKey: 'pk_caps_test',
      endpoint: 'http://ingest.test',
      remoteConfig: false,
      batchSize: 50,
      flushIntervalMs: 60_000,
      replay: { enabled: false },
      plugins: [cappedReplay],
    });

    // Tab visibility hidden auto-pauses and seals pending chunk cleanly
    emitRrweb?.({ type: 4, data: { width: 1280, height: 720 }, timestamp: Date.now() - 2000 }, true);
    emitRrweb?.({ type: 2, data: { node: {} }, timestamp: Date.now() - 1900 }, true);

    const origVisDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    try {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 60));

      expect(tracker.getState().replay.paused).toBe(true);
      expect(tracker.getState().replay.active).toBe(false);
      expect(uploadCount).toBe(1);

      // Events emitted while hidden must be suppressed
      emitRrweb?.({ type: 3, data: { source: 2, note: 'hidden_noise' }, timestamp: Date.now() - 1000 }, false);
      expect(tracker.getState().replay.bufferedChunks).toBe(0);

      // Returning to visible resumes recording
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(tracker.getState().replay.paused).toBe(false);
      expect(tracker.getState().replay.active).toBe(true);
    } finally {
      if (origVisDescriptor) {
        Object.defineProperty(document, 'visibilityState', origVisDescriptor);
      } else {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      }
    }

    // 2nd uploaded chunk reaches maxSessionChunks=2 -> tears down recorder & blocks further uploads
    emitRrweb?.({ type: 3, data: { source: 2, note: 'chunk_2' }, timestamp: Date.now() }, false);
    await tracker.flush();
    expect(uploadCount).toBe(2);
    expect(tracker.getState().replay.capReached).toBe(true);
    expect(tracker.getState().replay.capReason).toBe('chunks');
    expect(tracker.getState().replay.active).toBe(false);
    expect(stopCount).toBe(1);

    // Subsequent flush does not upload past cap
    await tracker.flush();
    expect(uploadCount).toBe(2);

    // Session reset clears cap and restarts recorder cleanly
    await tracker.reset();
    expect(tracker.getState().replay.capReached).toBe(false);
    expect(tracker.getState().replay.active).toBe(true);
    expect(tracker.getState().replay.uploadedChunks).toBe(0);
  });
});
