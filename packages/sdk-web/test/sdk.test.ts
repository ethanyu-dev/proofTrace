// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'fflate';
import {
  createTracker,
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

describe('@behavior-infra/sdk-web', () => {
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

      if (url.startsWith('http://ingest.test')) {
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
});
