// @vitest-environment jsdom
import { gunzipSync, strFromU8 } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BatchEnvelope, RawTelemetryEvent } from '@prooftrace/protocol';
import {
  ALL_NETWORK_IGNORE_PRESET_NAMES,
  createTracker,
  DEFAULT_THIRD_PARTY_IGNORE_URLS,
  NETWORK_IGNORE_PRESETS,
  resolveNetworkIgnorePatterns,
} from '../src/index.js';

function createNetworkHarness() {
  const capturedEvents: RawTelemetryEvent[] = [];
  const origFetch = globalThis.fetch;

  const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (url.includes('/v1/e')) {
      const body = init?.body;
      let rawJson = '';
      if (typeof body === 'string') {
        rawJson = body;
      } else if (body instanceof Uint8Array) {
        rawJson = strFromU8(gunzipSync(body));
      } else if (body instanceof ArrayBuffer) {
        rawJson = strFromU8(gunzipSync(new Uint8Array(body)));
      }
      if (rawJson) {
        const parsed = JSON.parse(rawJson) as BatchEnvelope;
        capturedEvents.push(...parsed.events);
      }
      return new Response(JSON.stringify({ accepted: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/v1/config')) {
      return new Response(
        JSON.stringify({
          project_id: 'proj_test',
          config: {
            replay_mode: 'off',
            replay_sample_rate: 0,
            network_ignore_urls: ['*.remote-telemetry.test', '/internal-ping'],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    // Simulate ad-blocker / network failure (status 0) for third-party beacons
    if (url.includes('fail-status0=1')) {
      throw new TypeError('Failed to fetch');
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: mockFetch,
  });
  Object.defineProperty(window, 'fetch', {
    configurable: true,
    writable: true,
    value: mockFetch,
  });

  return {
    capturedEvents,
    restore: () => {
      Object.defineProperty(globalThis, 'fetch', {
        configurable: true,
        writable: true,
        value: origFetch,
      });
      Object.defineProperty(window, 'fetch', {
        configurable: true,
        writable: true,
        value: origFetch,
      });
    },
  };
}

describe('NetworkPlugin third-party analytics presets & custom ignoreUrls allowlist', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it('exports all 5 platform preset categories and resolves subsets cleanly', () => {
    expect(ALL_NETWORK_IGNORE_PRESET_NAMES).toEqual([
      'google',
      'global_ads',
      'cn_platforms',
      'product_analytics',
      'marketing_crm',
    ]);
    expect(DEFAULT_THIRD_PARTY_IGNORE_URLS.length).toBeGreaterThan(30);
    expect(resolveNetworkIgnorePatterns(false)).toEqual([]);
    expect(resolveNetworkIgnorePatterns(true).length).toBe(DEFAULT_THIRD_PARTY_IGNORE_URLS.length);
    expect(resolveNetworkIgnorePatterns(['google', 'google'])).toEqual([
      ...NETWORK_IGNORE_PRESETS.google,
    ]);
  });

  it('ignores GA4 and global/CN marketing & ops platforms by default while still monitoring first-party APIs, Stripe, and Turnstile', async () => {
    const harness = createNetworkHarness();
    cleanup = harness.restore;

    const tracker = createTracker({
      apiKey: 'pk_test_presets',
      endpoint: 'https://ingest.prooftrace.test',
      remoteConfig: false,
      batchSize: 100,
      flushIntervalMs: 60_000,
      lifecycle: { enabled: false },
      vitals: { enabled: false },
      frustration: { enabled: false },
      replay: { enabled: false },
      security: { enabled: false },
      network: {
        enabled: true,
        captureAll: true,
        ignoreUrls: ['/healthz', '*.my-custom-vendor.io', /^https?:\/\/custom\.track\//gi],
      },
    });

    const ignoredUrls = [
      'https://analytics.google.com/g/collect?v=2&fail-status0=1',
      '//analytics.google.com/g/collect?v=2&fail-status0=1',
      'https://region1.google-analytics.com/g/collect?fail-status0=1',
      'https://www.googletagmanager.com/gtag/js?id=AW-1&fail-status0=1',
      'https://www.googleadservices.com/pagead/conversion/1/?fail-status0=1',
      'https://www.google.com/ccm/collect?fail-status0=1',
      'https://www.google.com.hk/pagead/1p-conversion/1/?fail-status0=1',
      'https://stats.g.doubleclick.net/g/collect?fail-status0=1',
      'https://connect.facebook.net/en_US/fbevents.js?fail-status0=1',
      'https://www.facebook.com/tr/?id=1&fail-status0=1',
      'https://analytics.tiktok.com/api/v2/pixel?fail-status0=1',
      'https://www.clarity.ms/collect?fail-status0=1',
      'https://bat.bing.com/action/0?fail-status0=1',
      'https://px.ads.linkedin.com/collect?fail-status0=1',
      'https://hm.baidu.com/hm.gif?fail-status0=1',
      'https://analytics.oceanengine.com/api/v2/s?fail-status0=1',
      'https://mcs.snssdk.com/v1/list?fail-status0=1',
      'https://t.gdt.qq.com/conv/web?fail-status0=1',
      'https://api2.amplitude.com/2/httpapi?fail-status0=1',
      'https://in-automate.brevo.com/p?fail-status0=1',
      'https://us.i.posthog.com/e/?fail-status0=1',
      'https://api-iam.intercom.io/messenger/web/ping?fail-status0=1',
      '/_vercel/insights/view?fail-status0=1',
      '/healthz?fail-status0=1',
      'https://sub.my-custom-vendor.io/collect?fail-status0=1',
      'https://my-custom-vendor.io/collect?fail-status0=1',
      'https://custom.track/event1?fail-status0=1',
      'https://custom.track/event2?fail-status0=1',
    ];

    for (const url of ignoredUrls) {
      await expect(window.fetch(url)).rejects.toThrow('Failed to fetch');
    }

    // Must NOT be ignored: first-party APIs, Stripe, Turnstile, and same-origin path mentioning vendor name
    const monitoredUrls = [
      '/api/upload-file',
      '/api/integrations/google-analytics',
      'https://api.stripe.com/v1/payment_intents',
      'https://challenges.cloudflare.com/turnstile/v0/api.js',
    ];
    for (const url of monitoredUrls) {
      await window.fetch(url);
    }

    await tracker.flush(false);
    tracker.destroy();

    const networkEvents = harness.capturedEvents.filter((e) => e.event_type === '$network');
    expect(networkEvents).toHaveLength(monitoredUrls.length);
    expect(networkEvents.map((e) => e.props?.api_path)).toEqual([
      '/api/upload-file',
      '/api/integrations/google-analytics',
      '/v1/payment_intents',
      '/turnstile/v0/api.js',
    ]);
  });

  it('supports opting out via ignoreDefaultAnalytics: false, selecting subset presets, dynamic addNetworkIgnoreUrls, and remote network_ignore_urls', async () => {
    const harness = createNetworkHarness();
    cleanup = harness.restore;

    const tracker = createTracker({
      apiKey: 'pk_test_custom',
      endpoint: 'https://ingest.prooftrace.test',
      remoteConfig: true,
      batchSize: 100,
      flushIntervalMs: 60_000,
      lifecycle: { enabled: false },
      vitals: { enabled: false },
      frustration: { enabled: false },
      replay: { enabled: false },
      security: { enabled: false },
      network: {
        enabled: true,
        captureAll: true,
        ignoreDefaultAnalytics: ['google'],
      },
    });

    // Sync remote config -> applies network_ignore_urls: ['*.remote-telemetry.test', '/internal-ping']
    await tracker.syncRemoteConfig();

    // Google preset is enabled -> ignored
    await window.fetch('https://analytics.google.com/g/collect');
    // CN platform preset was NOT selected -> still captured
    await window.fetch('https://hm.baidu.com/hm.gif');
    // Remote ignore rules -> ignored
    await window.fetch('https://edge.remote-telemetry.test/beacon');
    await window.fetch('/internal-ping');

    // Dynamically append a user allowlist entry at runtime
    tracker.addNetworkIgnoreUrls(['*.partner-metrics.example']);
    await window.fetch('https://eu.partner-metrics.example/v1/hit');

    await tracker.flush(false);
    tracker.destroy();

    const networkEvents = harness.capturedEvents.filter((e) => e.event_type === '$network');
    expect(networkEvents).toHaveLength(1);
    expect(networkEvents[0]?.props?.api_url).toBe('https://hm.baidu.com/hm.gif');
  });

  it('captures third-party analytics when ignoreDefaultAnalytics is explicitly false', async () => {
    const harness = createNetworkHarness();
    cleanup = harness.restore;

    const tracker = createTracker({
      apiKey: 'pk_test_disable_presets',
      endpoint: 'https://ingest.prooftrace.test',
      remoteConfig: false,
      batchSize: 100,
      flushIntervalMs: 60_000,
      lifecycle: { enabled: false },
      vitals: { enabled: false },
      frustration: { enabled: false },
      replay: { enabled: false },
      security: { enabled: false },
      network: {
        enabled: true,
        captureAll: true,
        ignoreDefaultAnalytics: false,
      },
    });

    await window.fetch('https://analytics.google.com/g/collect');
    await tracker.flush(false);
    tracker.destroy();

    const networkEvents = harness.capturedEvents.filter((e) => e.event_type === '$network');
    expect(networkEvents).toHaveLength(1);
    expect(networkEvents[0]?.props?.api_url).toBe('https://analytics.google.com/g/collect');
  });
});
