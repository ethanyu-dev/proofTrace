// @vitest-environment jsdom
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTracker, type BehaviorTracker, type RawTelemetryEvent } from '../src/index.js';

describe('@prooftrace/sdk-web SecurityPlugin & forensic replay integration', () => {
  let tracker: BehaviorTracker | null = null;
  const origFetch = window.fetch;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
    document.head.innerHTML = '';
  });

  afterEach(() => {
    tracker?.destroy();
    tracker = null;
    window.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('captures CSP violations, unauthorized script/form injection, SRI failure, phishing host, and copy bursts', async () => {
    const captured: RawTelemetryEvent[] = [];
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ accepted: 1 }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    window.fetch = mockFetch;

    history.replaceState({}, '', '/checkout');

    tracker = createTracker({
      apiKey: 'pk_test_sec_123',
      endpoint: 'https://ingest.prooftrace.test',
      remoteConfig: false,
      replay: { enabled: false },
      security: {
        enabled: true,
        allowedHosts: ['app.trusted.example'],
        allowedScriptDomains: ['cdn.trusted.example'],
        allowedConnectDomains: ['api.trusted.example'],
        sensitiveRoutes: ['/checkout'],
        copyBurstThreshold: 3,
      },
    });
    tracker.onEvent((ev) => captured.push(ev));

    // Re-check initial phishing host event (jsdom runs on localhost, not app.trusted.example)
    // Since phishing check fires during setup(), trigger again via flush inspection or verify initial queue
    await tracker.flush();
    const fetchCalls = mockFetch.mock.calls;
    const initialSentEvents = fetchCalls.flatMap((call) => {
      const body = call[1]?.body;
      let text = '';
      if (typeof body === 'string') {
        text = body;
      } else if (body instanceof Uint8Array) {
        text = gunzipSync(body).toString('utf8');
      }
      if (!text) return [];
      const parsed = JSON.parse(text) as { events?: RawTelemetryEvent[] };
      return parsed.events ?? [];
    });
    expect(initialSentEvents.some((e) => e.event_name === '$sec_phishing_host')).toBe(true);

    // 1. Dispatch a CSP violation event
    const cspEv = new Event('securitypolicyviolation') as Event & Record<string, unknown>;
    cspEv.violatedDirective = 'script-src';
    cspEv.effectiveDirective = 'script-src';
    cspEv.blockedURI = 'https://evil-skimmer.tld/card.js?key=1';
    cspEv.sourceFile = 'https://localhost/checkout.js';
    cspEv.lineNumber = 42;
    cspEv.disposition = 'enforce';
    document.dispatchEvent(cspEv);

    expect(
      captured.some(
        (e) =>
          e.event_type === '$security' &&
          e.event_name === '$sec_csp_violation' &&
          e.props?.sec_target_host === 'evil-skimmer.tld'
      )
    ).toBe(true);

    // 2. Inject an unauthorized external <script> and a hijacked <form action>
    const badScript = document.createElement('script');
    badScript.setAttribute('src', 'https://untrusted-cdn.tld/inject.js');
    document.body.appendChild(badScript);

    const allowedScript = document.createElement('script');
    allowedScript.setAttribute('src', 'https://cdn.trusted.example/ok.js');
    document.body.appendChild(allowedScript);

    const badForm = document.createElement('form');
    badForm.setAttribute('action', 'https://phish-collect.tld/steal');
    document.body.appendChild(badForm);

    await new Promise((r) => setTimeout(r, 20));

    expect(
      captured.some(
        (e) =>
          e.event_name === '$sec_dom_tamper' &&
          e.props?.tamper_kind === 'script_inject' &&
          e.props?.sec_target_host === 'untrusted-cdn.tld'
      )
    ).toBe(true);
    expect(
      captured.some(
        (e) => e.event_name === '$sec_dom_tamper' && e.props?.sec_target_host === 'cdn.trusted.example'
      )
    ).toBe(false);
    expect(
      captured.some(
        (e) =>
          e.event_name === '$sec_dom_tamper' &&
          e.props?.tamper_kind === 'form_action_hijack' &&
          e.props?.sec_severity === 'critical'
      )
    ).toBe(true);

    // 3. SRI integrity failure
    const sriScript = document.createElement('script');
    sriScript.setAttribute('src', 'https://cdn.trusted.example/vendor.js');
    sriScript.setAttribute('integrity', 'sha384-abc123');
    document.head.appendChild(sriScript);
    sriScript.dispatchEvent(new Event('error', { bubbles: false }));

    expect(
      captured.some(
        (e) => e.event_name === '$sec_sri_failure' && e.props?.sec_severity === 'critical'
      )
    ).toBe(true);

    // 4. Sensitive route copy burst (without reading clipboard)
    document.dispatchEvent(new Event('copy', { bubbles: true }));
    document.dispatchEvent(new Event('copy', { bubbles: true }));
    document.dispatchEvent(new Event('copy', { bubbles: true }));

    expect(
      captured.some(
        (e) =>
          e.event_name === '$sec_exfil_suspect' &&
          e.props?.exfil_channel === 'clipboard_burst' &&
          e.props?.copy_count === 3
      )
    ).toBe(true);
  });

  it('delivers Piggyback security_directive to listeners and triggers forensic replay on high-severity security events', async () => {
    const directives: Array<{ risk_score: number; action: string; force_replay?: boolean }> = [];
    window.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          accepted: 1,
          security_directive: {
            risk_score: 75,
            risk_level: 'high',
            action: 'challenge',
            force_replay: true,
            challenge_required: true,
            reasons: ['Suspicious burst'],
          },
        }),
        { status: 202, headers: { 'Content-Type': 'application/json' } }
      )
    );

    tracker = createTracker({
      apiKey: 'pk_test_sec_dir',
      endpoint: 'https://ingest.prooftrace.test',
      remoteConfig: false,
      replay: { enabled: false },
      security: { enabled: true },
    });
    tracker.onSecurityDirective((d) => directives.push(d));

    tracker.trackSecurityEvent({
      eventName: '$sec_dom_tamper',
      severity: 'high',
      targetHost: 'evil.tld',
      title: 'Injected malicious tag',
    });
    await tracker.flush();

    expect(directives).toHaveLength(1);
    expect(directives[0]).toMatchObject({
      risk_score: 75,
      action: 'challenge',
      force_replay: true,
    });
  });

  it('detects AI browser-use Set-of-Mark (SoM) highlight overlays via MutationObserver', async () => {
    const emitted: RawTelemetryEvent[] = [];
    tracker = createTracker({
      apiKey: 'pk_test_som',
      endpoint: 'https://ingest.prooftrace.test',
      remoteConfig: false,
      replay: { enabled: false },
      security: { enabled: true },
    });
    tracker.onEvent((ev) => emitted.push(ev));

    const overlay = document.createElement('div');
    overlay.id = 'playwright-highlight-container';
    document.body.appendChild(overlay);
    await new Promise((r) => setTimeout(r, 20));
    overlay.remove();

    const somEv = emitted.find(
      (e) => e.event_name === '$sec_bot_signal' && e.props?.anomaly_kind === 'browser_use_som_overlay'
    );
    expect(somEv).toBeDefined();
    expect(somEv?.props?.som_overlay_detected).toBe(true);
    expect(Number(somEv?.props?.bot_kinematics_score)).toBeGreaterThanOrEqual(70);
  });

  it('detects stealth automation kinematics on sensitive SMS endpoints while staying silent for normal users', async () => {
    const emitted: RawTelemetryEvent[] = [];
    tracker = createTracker({
      apiKey: 'pk_test_kin',
      endpoint: 'https://ingest.prooftrace.test',
      remoteConfig: false,
      replay: { enabled: false },
      security: { enabled: true },
    });
    tracker.onEvent((ev) => emitted.push(ev));

    // Simulate stealth script: zero pointermove, programmatic input without keydown, click, then POST /v1/user/sms/send
    const input = document.createElement('input');
    input.type = 'tel';
    const btn = document.createElement('button');
    document.body.append(input, btn);

    input.dispatchEvent(new Event('input', { bubbles: true }));
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 20 }));

    tracker.enqueueEvent({
      event_type: '$network',
      event_name: '$api_request',
      url: 'https://ppio.com/user/register',
      path: '/user/register',
      http_status: 200,
      props: { method: 'POST', api_route: '/v1/user/sms/*', api_path: '/v1/user/sms/*' },
    });

    const kinEv = emitted.find(
      (e) => e.event_name === '$sec_bot_signal' && e.props?.anomaly_kind === 'bot_kinematics'
    );
    expect(kinEv).toBeDefined();
    expect(Number(kinEv?.props?.bot_kinematics_score)).toBeGreaterThanOrEqual(45);
    expect(String(kinEv?.props?.signal_flags)).toContain('zero_keydown_input');
    input.remove();
    btn.remove();

    // Verify normal touch/mobile interaction stays completely silent (no false positives)
    tracker.destroy();
    const touchEmitted: RawTelemetryEvent[] = [];
    tracker = createTracker({
      apiKey: 'pk_test_touch',
      endpoint: 'https://ingest.prooftrace.test',
      remoteConfig: false,
      replay: { enabled: false },
      security: { enabled: true },
    });
    tracker.onEvent((ev) => touchEmitted.push(ev));

    const mobileBtn = document.createElement('button');
    document.body.appendChild(mobileBtn);
    const pd = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(pd, 'pointerType', { value: 'touch' });
    mobileBtn.dispatchEvent(pd);
    mobileBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    tracker.enqueueEvent({
      event_type: '$network',
      event_name: '$api_request',
      url: 'https://ppio.com/user/register',
      path: '/user/register',
      http_status: 200,
      props: { method: 'POST', api_route: '/v1/user/sms/*', api_path: '/v1/user/sms/*' },
    });

    expect(
      touchEmitted.find((e) => e.event_name === '$sec_bot_signal' && e.props?.anomaly_kind === 'bot_kinematics')
    ).toBeUndefined();
    mobileBtn.remove();
  });
});
