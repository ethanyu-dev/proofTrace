// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RawTelemetryEvent } from '@prooftrace/sdk-web';
import {
  ProofTraceErrorBoundary,
  ProofTraceProvider,
  createReactErrorHandlers,
  createTypedProofTraceHooks,
  getActiveProofTraceTracker,
  useSubModule,
  useTrack,
  useTrackExposure,
  type ProofTraceUser,
} from '../src/index.js';
import { __resetProofTraceReactSingletonsForTests } from '../src/singleton.js';

interface TestEvents {
  select_plan: { plan_id: 'starter' | 'pro'; price_usd: number };
  modal_viewed: { source: string };
  cta_clicked: { position: string };
}

const { useTrack: useTypedTrack, useTrackExposure: useTypedExposure, TrackClick } =
  createTypedProofTraceHooks<TestEvents>();

describe('@prooftrace/sdk-react', () => {
  let host: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 202,
      headers: new Headers(),
      text: async () => '',
    });
    vi.stubGlobal('fetch', fetchMock);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    __resetProofTraceReactSingletonsForTests();
    host.remove();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('prevents duplicate initialization under React StrictMode and tracks typed custom events + exposure once', async () => {
    const emitted: RawTelemetryEvent[] = [];
    const onReady = vi.fn((tracker) => {
      tracker.onEvent((ev) => emitted.push(ev));
    });

    function Child({ open }: { open: boolean }) {
      const { track } = useTypedTrack();
      useTypedExposure('modal_viewed', { source: 'hero' }, { enabled: open, key: 'v1' });
      useSubModule('pricing-tiers');

      return React.createElement(
        'div',
        null,
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'buy-btn',
            onClick: () => track('select_plan', { plan_id: 'pro', price_usd: 99 }),
          },
          'Buy Pro'
        ),
        React.createElement(
          TrackClick,
          { event: 'cta_clicked', props: { position: 'banner' } },
          React.createElement('button', { type: 'button', 'data-testid': 'track-click-btn' }, 'CTA')
        ),
        React.createElement(
          'a',
          {
            href: '#pricing',
            'data-testid': 'declarative-link',
            'data-pt-event': 'rsc_hero_click',
            'data-pt-props': '{"tier":"pro"}',
            'data-pt-prop-locale': 'zh-CN',
            onClick: (e: React.MouseEvent) => e.preventDefault(),
          },
          'Static CTA'
        )
      );
    }

    await act(async () => {
      root.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(
            ProofTraceProvider,
            {
              apiKey: 'pk_test_react_strict_1',
              endpoint: 'https://ingest.prooftrace.dev',
              release: 'react-app@1.0.0',
              globalProperties: { brand: 'novita' },
              config: {
                replay: { enabled: false, mode: 'off' },
                lifecycle: { heartbeatIntervalMs: 0 },
              },
              onTrackerReady: onReady,
            },
            React.createElement(Child, { open: true })
          )
        )
      );
    });

    const tracker = getActiveProofTraceTracker();
    expect(tracker).not.toBeNull();
    // StrictMode mounts/unmounts/remounts, but singleton reuses the same tracker instance!
    const uniqueInstances = new Set(onReady.mock.calls.map((c) => c[0]));
    expect(uniqueInstances.size).toBe(1);

    // Exposure emitted exactly once even under StrictMode
    const exposures = emitted.filter((e) => e.event_name === 'modal_viewed');
    expect(exposures).toHaveLength(1);
    expect(exposures[0].props).toMatchObject({ source: 'hero', brand: 'novita' });

    // Sub-module synced
    expect(emitted.some((e) => e.event_type === '$subview' && e.props?.sub_module === 'pricing-tiers')).toBe(true);

    // Click typed track button
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="buy-btn"]')!.click();
    });
    const planEv = emitted.find((e) => e.event_name === 'select_plan');
    expect(planEv?.props).toMatchObject({ plan_id: 'pro', price_usd: 99, brand: 'novita' });

    // Click TrackClick wrapper
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="track-click-btn"]')!.click();
    });
    expect(emitted.some((e) => e.event_name === 'cta_clicked' && e.props?.position === 'banner')).toBe(true);

    // Click declarative data-pt-event element
    await act(async () => {
      host.querySelector<HTMLAnchorElement>('[data-testid="declarative-link"]')!.click();
    });
    const rscEv = emitted.find((e) => e.event_name === 'rsc_hero_click');
    expect(rscEv?.props).toMatchObject({ tier: 'pro', locale: 'zh-CN' });
  });

  it('auto-identifies user and resets identity on logout, and captures errors in ProofTraceErrorBoundary', async () => {
    const emitted: RawTelemetryEvent[] = [];
    let shouldCrash = false;

    function Crashable() {
      const { isReady } = useTrack();
      if (shouldCrash) {
        throw new Error('Render exploded');
      }
      return React.createElement('div', { 'data-testid': 'status' }, isReady ? 'ready' : 'idle');
    }

    const renderWithUser = async (user: ProofTraceUser | null) => {
      await act(async () => {
        root.render(
          React.createElement(
            ProofTraceProvider,
            {
              apiKey: 'pk_test_react_auth_2',
              user,
              config: {
                replay: { enabled: false, mode: 'off' },
                lifecycle: { heartbeatIntervalMs: 0 },
              },
              onTrackerReady: (t) => {
                t.onEvent((ev) => emitted.push(ev));
              },
            },
            React.createElement(
              ProofTraceErrorBoundary,
              {
                fallback: ({ error, reset }) =>
                  React.createElement(
                    'button',
                    { type: 'button', 'data-testid': 'reset-err', onClick: reset },
                    `Caught: ${error.message}`
                  ),
              },
              React.createElement(Crashable)
            )
          )
        );
      });
    };

    await renderWithUser({ id: 'user_9001', traits: { role: 'founder' } });
    const tracker = getActiveProofTraceTracker()!;
    expect(tracker.getUserId()).toBe('user_9001');
    const prevAnon = tracker.getAnonymousId();
    expect(emitted.some((e) => e.event_type === '$identify')).toBe(true);

    // Logout -> user becomes null -> tracker.reset() flushes asynchronously then rotates anonymous_id & clears user_id
    await renderWithUser(null);
    await vi.waitFor(() => {
      expect(tracker.getUserId()).toBe('');
      expect(tracker.getAnonymousId()).not.toBe(prevAnon);
    });

    // Trigger ErrorBoundary crash
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    shouldCrash = true;
    await renderWithUser(null);
    consoleErrSpy.mockRestore();

    expect(host.querySelector('[data-testid="reset-err"]')?.textContent).toContain('Caught: Render exploded');
    const errEv = emitted.find((e) => e.event_type === '$error' && e.error_message?.includes('Render exploded'));
    expect(errEv).toBeDefined();
    expect(typeof errEv?.props?.component_stack).toBe('string');
  });

  it('safely acts as a no-op when apiKey is omitted', async () => {
    function Probe() {
      const { isReady, track } = useTrack();
      useTrackExposure('noop_exposure');
      return React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'noop-btn',
          onClick: () => {
            expect(track('anything', { a: 1 })).toBeNull();
          },
        },
        isReady ? 'ready' : 'disabled'
      );
    }

    await act(async () => {
      root.render(React.createElement(ProofTraceProvider, null, React.createElement(Probe)));
    });

    expect(host.querySelector('[data-testid="noop-btn"]')?.textContent).toBe('disabled');
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="noop-btn"]')!.click();
    });
  });

  it('does not double-fire $identify under StrictMode when user.traits is provided and allows 1-arg default track()', async () => {
    const emitted: RawTelemetryEvent[] = [];

    function OneArgProbe() {
      const { track } = useTrack();
      return React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'one-arg-btn',
          onClick: () => {
            track('plain_click_without_props');
          },
        },
        'Click'
      );
    }

    await act(async () => {
      root.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(
            ProofTraceProvider,
            {
              apiKey: 'pk_test_strict_identify',
              user: { id: 'user_strict_1', traits: { role: 'ops', brand: 'novita' } },
              config: {
                replay: { enabled: false, mode: 'off' },
                lifecycle: { heartbeatIntervalMs: 0 },
              },
              onTrackerReady: (t) => {
                t.onEvent((ev) => emitted.push(ev));
              },
            },
            React.createElement(OneArgProbe)
          )
        )
      );
    });

    const identifies = emitted.filter((e) => e.event_type === '$identify');
    expect(identifies).toHaveLength(1);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="one-arg-btn"]')!.click();
    });
    expect(emitted.some((e) => e.event_name === 'plain_click_without_props')).toBe(true);
  });

  it('forwards React 19 createRoot error callbacks via createReactErrorHandlers with handled flag and component stack', async () => {
    const emitted: RawTelemetryEvent[] = [];
    await act(async () => {
      root.render(
        React.createElement(
          ProofTraceProvider,
          {
            apiKey: 'pk_test_react19_handlers',
            config: {
              replay: { enabled: false, mode: 'off' },
              lifecycle: { heartbeatIntervalMs: 0 },
            },
            onTrackerReady: (t) => {
              t.onEvent((ev) => emitted.push(ev));
            },
          },
          React.createElement('div', null, 'ok')
        )
      );
    });

    const handlers = createReactErrorHandlers({ extraProps: { brand: 'novita' } });
    handlers.onCaughtError(new Error('Caught render bug'), {
      componentStack: '\n    at PricingTable\n    at App',
    });
    handlers.onUncaughtError(new TypeError('Uncaught root crash'), {
      componentStack: '\n    at Root',
    });

    const caughtEv = emitted.find((e) => e.error_message?.includes('Caught render bug'));
    expect(caughtEv?.props).toMatchObject({
      handled: true,
      react_error_mechanism: 'react_caught',
      brand: 'novita',
    });
    expect(String(caughtEv?.props?.component_stack)).toContain('PricingTable');

    const uncaughtEv = emitted.find((e) => e.error_message?.includes('Uncaught root crash'));
    expect(uncaughtEv?.props).toMatchObject({
      handled: false,
      react_error_mechanism: 'react_uncaught',
      brand: 'novita',
    });
  });

  it('never blocks React UI handlers on trackAndFlush() or reset() when ingest API hangs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError'))
            );
          })
      )
    );

    let checkoutFinished = false;
    let logoutFinished = false;

    function CheckoutDemo() {
      const { trackAndFlush, reset } = useTrack();
      return React.createElement(
        'div',
        null,
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'checkout-btn',
            onClick: async () => {
              await trackAndFlush('payment_succeeded', { amount: 99 });
              checkoutFinished = true;
            },
          },
          'Pay'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'logout-btn',
            onClick: async () => {
              await reset();
              logoutFinished = true;
            },
          },
          'Logout'
        )
      );
    }

    await act(async () => {
      root.render(
        React.createElement(
          ProofTraceProvider,
          {
            apiKey: 'pk_test_react_hang',
            endpoint: 'https://ingest.hang.test',
            config: {
              requestTimeoutMs: 120,
              flushTimeoutMs: 30,
              remoteConfig: false,
              replay: { enabled: false, mode: 'off' },
              lifecycle: { heartbeatIntervalMs: 0 },
            },
          },
          React.createElement(CheckoutDemo)
        )
      );
    });

    const t0 = Date.now();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="checkout-btn"]')!.click();
      await vi.waitFor(() => expect(checkoutFinished).toBe(true), { timeout: 500 });
    });
    expect(Date.now() - t0).toBeLessThan(200);

    const t1 = Date.now();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="logout-btn"]')!.click();
      await vi.waitFor(() => expect(logoutFinished).toBe(true), { timeout: 500 });
    });
    expect(Date.now() - t1).toBeLessThan(200);
  });
});
