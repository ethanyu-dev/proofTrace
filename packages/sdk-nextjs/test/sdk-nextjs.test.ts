// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BatchEnvelopeSchema } from '@prooftrace/protocol';
import type { RawTelemetryEvent } from '@prooftrace/sdk-web';
import { __resetProofTraceReactSingletonsForTests } from '../../sdk-react/src/singleton.js';

let mockPathname = '/blog/ai-launch-2026';
let mockParams: Record<string, string | string[] | undefined> = { slug: 'ai-launch-2026' };

vi.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
  useParams: () => mockParams,
}));

import {
  ProofTraceNextProvider,
  getActiveProofTraceTracker,
  normalizeNextRoutePath,
  useTrack,
} from '../src/client.js';
import { withProofTrace } from '../src/config.js';
import {
  createNextRequestErrorHandler,
  createServerTracker,
  extractTraceIdFromHeaders,
} from '../src/server.js';

describe('@prooftrace/sdk-nextjs route normalization', () => {
  it('normalizes single, multi, URL-encoded, and catch-all Next.js dynamic routes', () => {
    expect(normalizeNextRoutePath('/blog/ai-launch-2026', { slug: 'ai-launch-2026' })).toBe(
      '/blog/[slug]'
    );
    expect(
      normalizeNextRoutePath('/en-US/orders/ord_42', { locale: 'en-US', id: 'ord_42' })
    ).toBe('/[locale]/orders/[id]');
    expect(
      normalizeNextRoutePath('/docs/sdk/nextjs/setup', { slug: ['sdk', 'nextjs', 'setup'] })
    ).toBe('/docs/[...slug]');
    expect(normalizeNextRoutePath('/pricing', {})).toBe('/pricing');
    expect(normalizeNextRoutePath('/', {})).toBe('/');
    // Right-to-left matching avoids corrupting static parent segments matching param value
    expect(normalizeNextRoutePath('/blog/blog', { slug: 'blog' })).toBe('/blog/[slug]');
    expect(normalizeNextRoutePath('/docs/docs', { slug: ['docs'] })).toBe('/docs/[...slug]');
  });
});

describe('@prooftrace/sdk-nextjs/config (withProofTrace)', () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it('adds first-party proxy rewrite and injects NEXT_PUBLIC_PROOFTRACE_PROXY_PATH + git SHA release', async () => {
    process.env.VERCEL_GIT_COMMIT_SHA = 'abcdef1234567890';
    process.env.npm_package_name = 'official-site';

    const wrapped = withProofTrace(
      {
        reactStrictMode: true,
        async rewrites() {
          return [{ source: '/old', destination: '/new' }];
        },
      },
      {
        proxyPath: '/__pt',
        ingestEndpoint: 'https://ingest.prooftrace.dev/',
      }
    );

    expect(wrapped.reactStrictMode).toBe(true);
    expect(wrapped.env?.NEXT_PUBLIC_PROOFTRACE_PROXY_PATH).toBe('/__pt');
    expect(wrapped.env?.NEXT_PUBLIC_PROOFTRACE_RELEASE).toBe('official-site@abcdef1');

    const rules = await wrapped.rewrites!();
    expect(Array.isArray(rules)).toBe(true);
    expect(rules).toEqual([
      { source: '/__pt/v1/:path*', destination: 'https://ingest.prooftrace.dev/v1/:path*' },
      { source: '/old', destination: '/new' },
    ]);
  });

  it('supports object-shaped rewrites, function-style nextConfig, and proxyPath: false', async () => {
    const fnConfig = withProofTrace(
      async () => ({
        async rewrites() {
          return {
            beforeFiles: [{ source: '/a', destination: '/b' }],
            afterFiles: [],
            fallback: [],
          };
        },
      }),
      { proxyPath: 'ingest', ingestEndpoint: 'https://ingest.example.com', release: 'web@2.0.0' }
    );

    const resolved = await fnConfig('phase-production-build', {});
    expect(resolved.env?.NEXT_PUBLIC_PROOFTRACE_PROXY_PATH).toBe('/ingest');
    expect(resolved.env?.NEXT_PUBLIC_PROOFTRACE_RELEASE).toBe('web@2.0.0');
    const rewritesObj = await resolved.rewrites!();
    expect(rewritesObj).toEqual({
      beforeFiles: [
        { source: '/ingest/v1/:path*', destination: 'https://ingest.example.com/v1/:path*' },
        { source: '/a', destination: '/b' },
      ],
      afterFiles: [],
      fallback: [],
    });

    const noProxy = withProofTrace({ poweredByHeader: false }, { proxyPath: false });
    expect(noProxy.rewrites).toBeUndefined();
    expect(noProxy.env?.NEXT_PUBLIC_PROOFTRACE_PROXY_PATH).toBeUndefined();
  });
});

describe('@prooftrace/sdk-nextjs/server', () => {
  it('sends BatchEnvelopeSchema-valid custom events, identify, and instrumentation onRequestError payloads', async () => {
    const sentPayloads: unknown[] = [];
    const fetchSpy = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
    });

    const tracker = createServerTracker({
      apiKey: 'pk_live_next_server_123',
      endpoint: 'https://ingest.prooftrace.dev',
      release: 'official-site@1.4.0',
      fetchFn: fetchSpy as unknown as typeof fetch,
    });

    const trackRes = await tracker.track('lead_form_submitted', {
      userId: 'lead_42',
      url: 'https://site.example.com/contact?token=secret999&utm=home',
      headers: {
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        referer: 'https://google.com/',
      },
      props: { company_size: '50-200', enterprise: true },
    });

    expect(trackRes).toEqual({ ok: true, status: 202 });
    const parsedTrack = BatchEnvelopeSchema.safeParse(sentPayloads[0]);
    expect(parsedTrack.success).toBe(true);
    if (parsedTrack.success) {
      expect(parsedTrack.data.api_key).toBe('pk_live_next_server_123');
      expect(parsedTrack.data.context.user_id).toBe('lead_42');
      expect(parsedTrack.data.events[0].event_name).toBe('lead_form_submitted');
      expect(parsedTrack.data.events[0].trace_id).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
      expect(parsedTrack.data.events[0].url).toContain('token=%5BREDACTED%5D');
      expect(parsedTrack.data.events[0].props).toMatchObject({
        runtime: 'nextjs_server',
        company_size: '50-200',
        enterprise: true,
      });
    }

    const idRes = await tracker.identify('user_77', 'anon_abc12345', { plan: 'pro' });
    expect(idRes.ok).toBe(true);
    const parsedId = BatchEnvelopeSchema.safeParse(sentPayloads[1]);
    expect(parsedId.success).toBe(true);
    if (parsedId.success) {
      expect(parsedId.data.events[0].event_type).toBe('$identify');
      expect(parsedId.data.events[0].props?.identified_user_id).toBe('user_77');
    }

    const onRequestError = createNextRequestErrorHandler({
      apiKey: 'pk_live_next_server_123',
      fetchFn: fetchSpy as unknown as typeof fetch,
    });
    const boom = Object.assign(new Error('DB connection refused'), { digest: 'DIGEST_991' });
    await onRequestError(
      boom,
      {
        path: '/pricing',
        method: 'GET',
        headers: { 'x-request-id': 'req_xyz_789' },
      },
      {
        routerKind: 'App Router',
        routePath: '/pricing',
        routeType: 'render',
      }
    );

    const parsedErr = BatchEnvelopeSchema.safeParse(sentPayloads[2]);
    expect(parsedErr.success).toBe(true);
    if (parsedErr.success) {
      const ev = parsedErr.data.events[0];
      expect(ev.event_type).toBe('$error');
      expect(ev.event_name).toBe('$server_error');
      expect(ev.trace_id).toBe('req_xyz_789');
      expect(ev.error_message).toContain('DB connection refused');
      expect(ev.props).toMatchObject({
        router_kind: 'App Router',
        route_path: '/pricing',
        route_type: 'render',
        digest: 'DIGEST_991',
        http_method: 'GET',
      });
    }

    expect(extractTraceIdFromHeaders(new Headers({ 'x-trace-id': 'tr_123' }))).toBe('tr_123');
  });

  it('skips cleanly when no apiKey is configured', async () => {
    const fetchSpy = vi.fn();
    const tracker = createServerTracker({
      apiKey: '',
      fetchFn: fetchSpy as unknown as typeof fetch,
    });
    const res = await tracker.track('noop_event');
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('aborts hung server fetches, trips circuit breaker on outage, and recovers after cooldown', async () => {
    let aborted = false;
    const hungFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      // Deliberately ignores signal to verify Promise.race fallback too
      return new Promise<Response>(() => {});
    });

    const hungTracker = createServerTracker({
      apiKey: 'pk_live_server_hang',
      endpoint: 'https://ingest.hang.test',
      timeoutMs: 30,
      fetchFn: hungFetch as unknown as typeof fetch,
    });

    const start = Date.now();
    const timedOut = await hungTracker.track('slow_action');
    expect(timedOut.ok).toBe(false);
    expect(timedOut.error).toContain('timed out');
    expect(aborted).toBe(true);
    expect(Date.now() - start).toBeLessThan(200);

    // Circuit breaker test with fake timers
    vi.useFakeTimers();
    try {
      let status = 503;
      const outageFetch = vi.fn(async () => {
        if (status >= 500) {
          return new Response('<html>503</html>', { status });
        }
        return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
      });

      const cbTracker = createServerTracker({
        apiKey: 'pk_live_server_cb',
        endpoint: 'https://ingest.cb.test',
        timeoutMs: 500,
        circuitBreaker: {
          failureThreshold: 2,
          baseCooldownMs: 10_000,
          maxCooldownMs: 40_000,
        },
        fetchFn: outageFetch as unknown as typeof fetch,
      });

      expect((await cbTracker.track('err_1')).ok).toBe(false);
      expect(cbTracker.isCircuitOpen()).toBe(false);

      expect((await cbTracker.track('err_2')).ok).toBe(false);
      expect(cbTracker.isCircuitOpen()).toBe(true);
      expect(outageFetch).toHaveBeenCalledTimes(2);

      // While circuit is open: skipped in 0ms without invoking fetch
      const skippedRes = await cbTracker.track('err_3_skipped');
      expect(skippedRes).toMatchObject({ ok: false, skipped: true });
      expect(outageFetch).toHaveBeenCalledTimes(2);

      // Cooldown expires + API recovers -> half-open probe succeeds and closes circuit
      status = 202;
      vi.advanceTimersByTime(10_000);
      const recovered = await cbTracker.track('recovered_event');
      expect(recovered).toEqual({ ok: true, status: 202 });
      expect(cbTracker.isCircuitOpen()).toBe(false);
      expect(outageFetch).toHaveBeenCalledTimes(3);

      // onRequestError must never throw even on network failure
      const failingHandler = createNextRequestErrorHandler({
        apiKey: 'pk_live_server_cb',
        fetchFn: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch,
      });
      await expect(
        failingHandler(
          new Error('boom'),
          { path: '/checkout', method: 'POST', headers: {} },
          { routerKind: 'App Router', routePath: '/checkout', routeType: 'action' }
        )
      ).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('@prooftrace/sdk-nextjs client (ProofTraceNextProvider)', () => {
  const origEnv = { ...process.env };
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 202,
        headers: new Headers(),
        text: async () => '',
      })
    );
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    mockPathname = '/blog/ai-launch-2026';
    mockParams = { slug: 'ai-launch-2026' };
    window.history.replaceState({}, '', '/blog/ai-launch-2026');
  });

  afterEach(() => {
    act(() => root.unmount());
    __resetProofTraceReactSingletonsForTests();
    host.remove();
    localStorage.clear();
    sessionStorage.clear();
    process.env = { ...origEnv };
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('auto-reads NEXT_PUBLIC env vars, resolves first-party proxy endpoint, normalizes dynamic routes, and captures RSC clicks', async () => {
    process.env.NEXT_PUBLIC_PROOFTRACE_API_KEY = 'pk_live_next_site_001';
    process.env.NEXT_PUBLIC_PROOFTRACE_PROXY_PATH = '/__pt';
    process.env.NEXT_PUBLIC_PROOFTRACE_RELEASE = 'marketing-site@3.1.0';
    process.env.NEXT_PUBLIC_PROOFTRACE_REPLAY_MODE = 'off';

    const emitted: RawTelemetryEvent[] = [];

    function MarketingHero() {
      const { track } = useTrack();
      return React.createElement(
        'div',
        null,
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'rsc-cta',
            'data-pt-event': 'hero_cta_click',
            'data-pt-props': '{"position":"hero"}',
          },
          'Start Free'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'hook-cta',
            onClick: () => track('book_demo_clicked', { source: 'blog' }),
          },
          'Book Demo'
        )
      );
    }

    await act(async () => {
      root.render(
        React.createElement(
          ProofTraceNextProvider,
          {
            config: { lifecycle: { heartbeatIntervalMs: 0 } },
            onTrackerReady: (t) => {
              t.onEvent((ev) => emitted.push(ev));
            },
          },
          React.createElement(MarketingHero)
        )
      );
    });

    const tracker = getActiveProofTraceTracker()!;
    expect(tracker).not.toBeNull();
    expect(tracker.config.apiKey).toBe('pk_live_next_site_001');
    expect(tracker.config.endpoint).toBe(`${window.location.origin}/__pt`);
    expect(tracker.config.release).toBe('marketing-site@3.1.0');

    // Dynamic Next.js route /blog/ai-launch-2026 is normalized to /blog/[slug]
    expect(tracker.getCurrentModuleContext()).toMatchObject({
      normalized_path: '/blog/[slug]',
      module_group: 'blog',
      module_key: 'blog-[slug]',
    });

    // Click RSC declarative CTA & client hook CTA
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="rsc-cta"]')!.click();
      host.querySelector<HTMLButtonElement>('[data-testid="hook-cta"]')!.click();
    });

    const rscEv = emitted.find((e) => e.event_name === 'hero_cta_click');
    expect(rscEv?.path).toBe('/blog/[slug]');
    expect(rscEv?.props).toMatchObject({ framework: 'nextjs', position: 'hero' });

    const hookEv = emitted.find((e) => e.event_name === 'book_demo_clicked');
    expect(hookEv?.path).toBe('/blog/[slug]');
    expect(hookEv?.props).toMatchObject({ framework: 'nextjs', source: 'blog' });

    // Simulate App Router client SPA navigation to another dynamic route (/orders/ord_99)
    mockPathname = '/orders/ord_99';
    mockParams = { id: 'ord_99' };
    window.history.pushState({}, '', '/orders/ord_99');

    await act(async () => {
      root.render(
        React.createElement(
          ProofTraceNextProvider,
          {
            config: { lifecycle: { heartbeatIntervalMs: 0 } },
          },
          React.createElement(MarketingHero)
        )
      );
    });

    expect(tracker.getCurrentModuleContext()).toMatchObject({
      normalized_path: '/orders/[id]',
      module_group: 'orders',
      module_key: 'orders-[id]',
    });
    const orderPv = emitted.find((e) => e.event_type === '$pageview' && e.path === '/orders/[id]');
    expect(orderPv).toBeDefined();
  });

  it('stitches _pt_anon_id/_pt_session_id cookies and ignores NEXT_REDIRECT/NEXT_NOT_FOUND in ServerTracker', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const serverTracker = createServerTracker({
      apiKey: 'pk_live_srv_cookie_test',
      endpoint: 'https://ingest.prooftrace.dev',
      fetchFn: async (_url, init) => {
        sent.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
      },
    });

    await serverTracker.track('server_checkout', {
      headers: {
        cookie: '_pt_anon_id=anon_from_browser_1; _pt_session_id=sess_from_browser_1',
      },
      path: '/checkout?token=secret_query',
    });

    expect(sent).toHaveLength(1);
    const env = sent[0] as {
      context: { anonymous_id: string; session_id: string };
      events: Array<{ event_id: string; path: string; url: string }>;
    };
    expect(env.context.anonymous_id).toBe('anon_from_browser_1');
    expect(env.context.session_id).toBe('sess_from_browser_1');
    expect(env.events[0].event_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    expect(env.events[0].path).toBe('/checkout');
    expect(env.events[0].url).not.toContain('secret_query');

    // Next.js control flow redirects/notFound must NOT be reported as $server_error
    const redirectErr = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' });
    const redirectRes = await serverTracker.captureError(redirectErr);
    expect(redirectRes.skipped).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('forwards NEXT_PUBLIC_PROOFTRACE_REPLAY_SAMPLE_RATE and syncs remote project sampling config via proxy', async () => {
    process.env.NEXT_PUBLIC_PROOFTRACE_API_KEY = 'pk_live_next_sample_002';
    process.env.NEXT_PUBLIC_PROOFTRACE_PROXY_PATH = '/__pt';
    process.env.NEXT_PUBLIC_PROOFTRACE_REPLAY_MODE = 'off';
    process.env.NEXT_PUBLIC_PROOFTRACE_REPLAY_SAMPLE_RATE = '0.45';

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        if (url.includes('/__pt/v1/config')) {
          return new Response(
            JSON.stringify({
              project_id: 'proj_next',
              config: { replay_mode: 'always', replay_sample_rate: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ accepted: 1 }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      })
    );

    await act(async () => {
      root.render(
        React.createElement(
          ProofTraceNextProvider,
          { config: { lifecycle: { heartbeatIntervalMs: 0 } } },
          React.createElement('div', null, 'next-app')
        )
      );
    });

    const tracker = getActiveProofTraceTracker()!;
    expect(tracker.config.replay?.sampleRate).toBe(0.45);
    await tracker.syncRemoteConfig();

    expect(requestedUrls.some((u) => u.includes('/__pt/v1/config?api_key='))).toBe(true);
    expect(tracker.getState().replay.mode).toBe('always');
    expect(tracker.getState().replay.sampleRate).toBe(1);
    expect(tracker.getState().replay.triggered).toBe(true);
  });

  it('preserves explicit maskInputOptions and maskTextFn without clobbering them with maskAllInputs: true', async () => {
    process.env.NEXT_PUBLIC_PROOFTRACE_API_KEY = 'pk_live_next_mask_003';
    process.env.NEXT_PUBLIC_PROOFTRACE_REPLAY_MODE = 'off';

    const maskTextFn = (text: string) => text.replace(/sk_\w+/g, '[REDACTED]');

    await act(async () => {
      root.render(
        React.createElement(
          ProofTraceNextProvider,
          {
            config: {
              remoteConfig: false,
              lifecycle: { heartbeatIntervalMs: 0 },
              replay: {
                maskInputOptions: { email: true, tel: true },
                maskTextSelector: '[data-pt-mask]',
                maskTextFn,
                blockSelector: '[data-terminal], .xterm',
              },
            },
          },
          React.createElement('div', null, 'next-privacy')
        )
      );
    });

    const tracker = getActiveProofTraceTracker()!;
    expect(tracker.config.replay?.maskAllInputs).toBeUndefined();
    expect(tracker.config.replay?.maskInputOptions).toEqual({ email: true, tel: true });
    expect(tracker.config.replay?.maskTextFn).toBe(maskTextFn);
    expect(tracker.config.replay?.blockSelector).toBe('[data-terminal], .xterm');
  });

  it('supports region="cn" in withProofTrace rewrites and ProofTraceNextProvider with global fallback', async () => {
    const wrapped = withProofTrace({}, { region: 'cn' });
    const rewrites = await wrapped.rewrites!();
    const rules = Array.isArray(rewrites) ? rewrites : rewrites.beforeFiles ?? [];
    expect(rules).toContainEqual({
      source: '/__pt/v1/:path*',
      destination: 'https://ingest-cn.prooftrace.dev/v1/:path*',
    });

    process.env.NEXT_PUBLIC_PROOFTRACE_API_KEY = 'pk_live_next_cn_004';
    delete process.env.NEXT_PUBLIC_PROOFTRACE_ENDPOINT;
    delete process.env.NEXT_PUBLIC_PROOFTRACE_PROXY_PATH;

    await act(async () => {
      root.render(
        React.createElement(
          ProofTraceNextProvider,
          {
            region: 'cn',
            useProxy: false,
            config: {
              remoteConfig: false,
              lifecycle: { heartbeatIntervalMs: 0 },
              replay: { enabled: false },
            },
          },
          React.createElement('div', null, 'next-cn')
        )
      );
    });

    const tracker = getActiveProofTraceTracker()!;
    expect(tracker.config.endpoint).toBe('https://ingest-cn.prooftrace.dev');
    expect(tracker.config.fallbackEndpoints).toEqual(['https://ingest.prooftrace.dev']);
  });

  it('sends server-verified security events with X-Secret-Key and supports Fail-Open evaluateRisk()', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const srv = createServerTracker({
      apiKey: 'pk_live_sec_next',
      secretKey: 'sk_live_secret_xyz',
      endpoint: 'https://ingest.prooftrace.test',
      fetchFn: async (input, init) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ url, headers, body });
        if (url.endsWith('/v1/risk/evaluate')) {
          return new Response(
            JSON.stringify({
              project_id: 'proj_demo',
              risk_score: 78,
              risk_level: 'high',
              action: 'step_up',
              dry_run_actions: [],
              matched_rules: [],
              directive: { risk_score: 78, risk_level: 'high', action: 'step_up', step_up_required: true },
              evaluated_at: new Date().toISOString(),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
      },
    });

    const sendRes = await srv.trackSecurityEvent({
      eventName: '$sec_auth_event',
      outcome: 'fail',
      userId: 'user_42',
      path: '/api/login',
      headers: { cookie: '_pt_anon_id=anon_cookie_1; _pt_session_id=sess_cookie_1' },
    });
    expect(sendRes.ok).toBe(true);
    expect(calls[0].headers['X-Secret-Key']).toBe('sk_live_secret_xyz');

    const verdict = await srv.evaluateRisk(
      { action_type: 'export', actor_id: 'user_42', api_route: '/api/users/export' },
      { headers: { cookie: '_pt_session_id=sess_cookie_1' } }
    );
    expect(verdict.action).toBe('step_up');
    expect(verdict.risk_score).toBe(78);
    expect(calls[1].headers['X-Secret-Key']).toBe('sk_live_secret_xyz');

    // Fail-open when ingest is unreachable
    const failing = createServerTracker({
      apiKey: 'pk_live_sec_next',
      secretKey: 'sk_live_secret_xyz',
      endpoint: 'https://ingest.prooftrace.test',
      fetchFn: async () => {
        throw new Error('Network down');
      },
    });
    const degraded = await failing.evaluateRisk({ action_type: 'login', outcome: 'attempt' });
    expect(degraded.action).toBe('allow');
    expect(degraded.degraded).toBe(true);
  });
});
