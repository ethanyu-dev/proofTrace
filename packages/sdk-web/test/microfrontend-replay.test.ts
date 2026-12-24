// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'fflate';
import { Replayer } from 'rrweb';
import {
  PROOFTRACE_REPLAY_BRIDGE_KEY,
  WUJIE_SANDBOX_IFRAME_SELECTOR,
  absolutifyCssUrls,
  createCrossRealmHostRecorder,
  createTracker,
  detectMicroFrontendEnvironment,
  installHostReplayBridge,
  patchShadowStylesInEvent,
  ReplayPlugin,
  type BehaviorTracker,
  type RrwebEvent,
} from '../src/index.js';

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * Helper: builds a realistic Duo host DOM with navbar + sidebar + <wujie-app> open ShadowRoot
 * + hidden Wujie 0x0 JS execution iframe.
 */
function buildMockHostWithWujieDom(doc: Document) {
  doc.body.innerHTML = '';

  const header = doc.createElement('header');
  header.id = 'duo-topbar';
  header.textContent = 'Duo Workspace Topbar';
  doc.body.appendChild(header);

  const sidebar = doc.createElement('aside');
  sidebar.id = 'duo-sidebar';
  sidebar.textContent = 'Duo Sidebar Navigation';
  doc.body.appendChild(sidebar);

  const wujieApp = doc.createElement('wujie-app');
  wujieApp.setAttribute('data-wujie-id', 'admin-cloudplatform');
  doc.body.appendChild(wujieApp);

  const shadowRoot = wujieApp.attachShadow({ mode: 'open' });
  const subHtml = doc.createElement('html');
  const subHead = doc.createElement('head');

  const subStyle = doc.createElement('style');
  subStyle.textContent = '.hero { background-image: url(/assets/banner.png); }';
  subHead.appendChild(subStyle);

  const subLink = doc.createElement('link');
  subLink.setAttribute('rel', 'stylesheet');
  subLink.setAttribute('href', '/styles/admin.css');
  // Simulate loaded CSSStyleSheet on the ShadowRoot <link>
  Object.defineProperty(subLink, 'sheet', {
    configurable: true,
    value: {
      href: 'https://admin.example.com/styles/admin.css',
      cssRules: [
        {
          type: 1,
          cssText: '.admin-btn { background: url(./btn.svg); color: #111; }',
        },
      ],
    },
  });
  subHead.appendChild(subLink);

  const subBody = doc.createElement('body');
  const root = doc.createElement('div');
  root.id = 'admin-root';

  const heading = doc.createElement('h1');
  heading.textContent = 'Admin CloudPlatform';
  root.appendChild(heading);

  const input = doc.createElement('input');
  input.type = 'text';
  input.id = 'api-secret-input';
  input.value = 'top-secret-token';
  root.appendChild(input);

  const scrollBox = doc.createElement('div');
  scrollBox.id = 'admin-scroll-box';
  scrollBox.scrollLeft = 0;
  scrollBox.scrollTop = 120;
  root.appendChild(scrollBox);

  const button = doc.createElement('button');
  button.id = 'submit-btn';
  button.textContent = 'Save Policy';
  root.appendChild(button);

  subBody.appendChild(root);
  subHtml.appendChild(subHead);
  subHtml.appendChild(subBody);
  shadowRoot.appendChild(subHtml);

  // Hidden Wujie 0x0 JS execution iframe in host body
  const hiddenIframe = doc.createElement('iframe');
  hiddenIframe.setAttribute('data-wujie-flag', '');
  hiddenIframe.style.display = 'none';
  doc.body.appendChild(hiddenIframe);

  return {
    header,
    sidebar,
    wujieApp,
    shadowRoot,
    subBody,
    root,
    input,
    scrollBox,
    button,
    subLink,
    subStyle,
    hiddenIframe,
  };
}

function findNodeInTree(
  node: Record<string, unknown>,
  predicate: (n: Record<string, unknown>) => boolean
): Record<string, unknown> | null {
  if (predicate(node)) return node;
  const children = node.childNodes as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(children)) {
    for (const c of children) {
      const hit = findNodeInTree(c, predicate);
      if (hit) return hit;
    }
  }
  return null;
}

describe('Micro-frontend Session Replay (Wujie / qiankun / iframe)', () => {
  let requests: RecordedRequest[] = [];
  let origFetch: typeof window.fetch;
  let tracker: BehaviorTracker | null = null;
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    requests = [];
    document.body.innerHTML = '';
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
        requests.push({ url, headers: hdrs, body: init?.body });
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof window.fetch;
  });

  afterEach(() => {
    tracker?.destroy();
    tracker = null;
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    const w = window as unknown as Record<string, unknown>;
    delete w.__POWERED_BY_WUJIE__;
    delete w.__WUJIE;
    delete w.__WUJIE_RAW_WINDOW__;
    delete w.__POWERED_BY_QIANKUN__;
    delete w[PROOFTRACE_REPLAY_BRIDGE_KEY];
    delete w.__PROOFTRACE_NATIVE_RECORDER_ACTIVE__;
    window.fetch = origFetch;
    document.body.innerHTML = '';
  });

  it('absolutifies relative CSS url() and @import against sub-app base while preserving data/hash/absolute URLs', () => {
    const css = [
      '@import "./tokens.css";',
      '.a { background: url(/assets/bg.png); }',
      '.b { src: url("../fonts/inter.woff2"); }',
      '.c { background: url(data:image/png;base64,AAA); }',
      '.d { clip-path: url(#clip-0); }',
      '.e { background: url(https://cdn.example.com/ok.png); }',
    ].join('\n');

    const out = absolutifyCssUrls(css, 'https://admin.example.com/sub/index.html');
    expect(out).toContain('@import "https://admin.example.com/sub/tokens.css"');
    expect(out).toContain('url("https://admin.example.com/assets/bg.png")');
    expect(out).toContain('url("https://admin.example.com/fonts/inter.woff2")');
    expect(out).toContain('url(data:image/png;base64,AAA)');
    expect(out).toContain('url(#clip-0)');
    expect(out).toContain('url(https://cdn.example.com/ok.png)');
  });

  it('records full host page + Wujie ShadowRoot DOM, CSS, mutations, interactions, and cleans up with zero host edits', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });

    const dom = buildMockHostWithWujieDom(document);
    const events: RrwebEvent[] = [];

    const controller = createCrossRealmHostRecorder({
      hostWindow: window,
      hostDocument: document,
      emit: (ev) => events.push(ev),
      shadowRoot: dom.shadowRoot,
      wujieIframe: dom.hiddenIframe,
      subAppBaseUrl: 'https://admin.example.com/product-ops/',
      maskAllInputs: true,
      inlineStylesheet: true,
      inlineShadowStylesheets: true,
      excludeWujieSandboxIframe: true,
    });
    cleanups.push(() => controller.stop());

    // 1. Meta event captures true host viewport (1440x900)
    const meta = events.find((e) => e.type === 4);
    expect(meta).toBeDefined();
    expect((meta?.data as { width: number; height: number }).width).toBe(1440);
    expect((meta?.data as { width: number; height: number }).height).toBe(900);

    // 2. FullSnapshot contains Duo host chrome + <wujie-app> ShadowRoot + inlined Shadow CSS + masked input + blocked Wujie iframe
    const full = events.find((e) => e.type === 2);
    expect(full).toBeDefined();
    const docTree = (full?.data as { node: Record<string, unknown> }).node;

    const topbarNode = findNodeInTree(
      docTree,
      (n) => n.tagName === 'header' && (n.attributes as Record<string, unknown>)?.id === 'duo-topbar'
    );
    expect(topbarNode).not.toBeNull();

    const wujieNode = findNodeInTree(docTree, (n) => n.tagName === 'wujie-app');
    expect(wujieNode).not.toBeNull();
    expect(wujieNode?.isShadowHost).toBe(true);
    expect(wujieNode?.isCustom).toBe(true);

    // Direct child of ShadowRoot (<html>) carries isShadow: true
    const shadowHtml = (wujieNode?.childNodes as Array<Record<string, unknown>>)?.find(
      (c) => c.tagName === 'html'
    );
    expect(shadowHtml?.isShadow).toBe(true);

    // ShadowRoot <link rel="stylesheet"> was inlined into _cssText with sub-app relative URL resolved!
    const inlinedLink = findNodeInTree(wujieNode!, (n) => n.tagName === 'link');
    expect(inlinedLink).not.toBeNull();
    const linkAttrs = inlinedLink?.attributes as Record<string, unknown>;
    expect(linkAttrs.rel).toBeUndefined();
    expect(linkAttrs.href).toBeUndefined();
    expect(String(linkAttrs._cssText)).toContain('https://admin.example.com/styles/btn.svg');

    // ShadowRoot <style> relative URL resolved against sub-app origin (NOT host localhost!)
    const shadowStyle = findNodeInTree(wujieNode!, (n) => n.tagName === 'style');
    const styleText =
      String((shadowStyle?.attributes as Record<string, unknown>)?._cssText || '') +
      String(
        ((shadowStyle?.childNodes as Array<Record<string, unknown>>)?.[0]?.textContent as string) || ''
      );
    expect(styleText).toContain('https://admin.example.com/assets/banner.png');

    // Masked sensitive input inside ShadowRoot
    const inputNode = findNodeInTree(
      wujieNode!,
      (n) => (n.attributes as Record<string, unknown>)?.id === 'api-secret-input'
    );
    expect((inputNode?.attributes as Record<string, unknown>)?.value).toBe('****************');

    // Hidden Wujie JS sandbox iframe was blocked (has rr_width/rr_height, no src)
    const blockedIframe = findNodeInTree(docTree, (n) => n.tagName === 'iframe');
    expect(blockedIframe).not.toBeNull();
    expect((blockedIframe?.attributes as Record<string, unknown>)?.rr_width).toBeDefined();
    expect((blockedIframe?.attributes as Record<string, unknown>)?.src).toBeUndefined();

    // 3. Real-time incremental mutation inside ShadowRoot (nested modal subtree must be flattened for rrweb Replayer!)
    const modal = document.createElement('div');
    modal.className = 'ant-modal';
    const modalText = document.createElement('span');
    modalText.textContent = 'Policy updated';
    modal.appendChild(modalText);
    dom.root.appendChild(modal);

    // Wait a microtask for MutationObserver delivery
    await new Promise((r) => setTimeout(r, 20));

    const mutationEv = events.find(
      (e) => e.type === 3 && (e.data as { source?: number }).source === 0
    );
    expect(mutationEv).toBeDefined();
    const mutData = mutationEv?.data as {
      adds: Array<{ parentId: number; node: { id: number; tagName?: string; textContent?: string; childNodes?: unknown[] } }>;
    };
    // Flattened adds: modal div -> span -> text node (each childNodes is [] because rrweb applyMutation uses skipChild: true!)
    expect(mutData.adds.length).toBe(3);
    expect(mutData.adds[0].node.tagName).toBe('div');
    expect(mutData.adds[0].node.childNodes).toEqual([]);
    expect(mutData.adds[1].parentId).toBe(mutData.adds[0].node.id);
    expect(mutData.adds[1].node.tagName).toBe('span');
    expect(mutData.adds[2].parentId).toBe(mutData.adds[1].node.id);
    expect(mutData.adds[2].node.textContent).toBe('Policy updated');

    // 4. Interaction events piercing ShadowRoot (click, input, scroll)
    const btnNode = findNodeInTree(
      wujieNode!,
      (n) => (n.attributes as Record<string, unknown>)?.id === 'submit-btn'
    );
    const clickEv = new MouseEvent('click', { bubbles: true, composed: true, clientX: 320, clientY: 240 });
    dom.button.dispatchEvent(clickEv);

    const clickRecorded = events.find(
      (e) =>
        e.type === 3 &&
        (e.data as { source?: number; type?: number; id?: number }).source === 2 &&
        (e.data as { type?: number }).type === 2 &&
        (e.data as { id?: number }).id === btnNode?.id
    );
    expect(clickRecorded).toBeDefined();

    // Input inside ShadowRoot is masked when maskAllInputs: true
    dom.input.value = 'new-key';
    dom.input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    const inputRecorded = events.find(
      (e) => e.type === 3 && (e.data as { source?: number }).source === 5
    );
    expect((inputRecorded?.data as { text?: string; id?: number }).id).toBe(inputNode?.id);
    expect((inputRecorded?.data as { text?: string }).text).toBe('*******');

    // Scroll inside ShadowRoot (non-composed, captured directly on shadowRoot)
    const scrollBoxNode = findNodeInTree(
      wujieNode!,
      (n) => (n.attributes as Record<string, unknown>)?.id === 'admin-scroll-box'
    );
    dom.scrollBox.scrollTop = 360;
    dom.scrollBox.dispatchEvent(new Event('scroll', { bubbles: false }));
    await new Promise((r) => setTimeout(r, 180));
    const scrollRecorded = events.find(
      (e) =>
        e.type === 3 &&
        (e.data as { source?: number; id?: number }).source === 3 &&
        (e.data as { id?: number }).id === scrollBoxNode?.id
    );
    expect((scrollRecorded?.data as { y?: number }).y).toBe(360);

    // 5. stop() disconnects all observers & listeners cleanly
    controller.stop();
    const countAfterStop = events.length;
    const afterDiv = document.createElement('div');
    afterDiv.textContent = 'Should not be recorded';
    dom.root.appendChild(afterDiv);
    dom.button.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    await new Promise((r) => setTimeout(r, 30));
    expect(events.length).toBe(countAfterStop);
  });

  it('multiplexes multiple sub-apps cleanly over installHostReplayBridge and patches ShadowRoot <link> CSS', () => {
    const dom = buildMockHostWithWujieDom(document);
    let underlyingStarts = 0;
    let underlyingStops = 0;
    let lastRecordOpts: Record<string, unknown> | null = null;
    let emitHost!: (ev: RrwebEvent, isCheckout?: boolean) => void;

    const uninstall = installHostReplayBridge({
      targetWindow: window,
      recorderFn: (opts) => {
        underlyingStarts++;
        lastRecordOpts = opts;
        emitHost = opts.emit as (ev: RrwebEvent, isCheckout?: boolean) => void;
        return () => {
          underlyingStops++;
        };
      },
      takeFullSnapshotFn: (isCheckout) => {
        const now = Date.now();
        emitHost({ type: 4, timestamp: now, data: { href: 'http://localhost/', width: 1280, height: 800 } }, isCheckout);
        emitHost(
          {
            type: 2,
            timestamp: now + 1,
            data: {
              node: {
                type: 0,
                id: 1,
                childNodes: [
                  {
                    type: 2,
                    id: 2,
                    tagName: 'wujie-app',
                    isShadowHost: true,
                    attributes: { 'data-wujie-id': 'admin-cloudplatform' },
                    childNodes: [
                      {
                        type: 2,
                        id: 3,
                        tagName: 'link',
                        isShadow: true,
                        attributes: { rel: 'stylesheet', href: '/styles/admin.css' },
                        childNodes: [],
                      },
                    ],
                  },
                ],
              },
            },
          },
          isCheckout
        );
      },
    });
    cleanups.push(uninstall);

    // Bridge starts idle (0 recorders running before first subscriber)
    expect(underlyingStarts).toBe(0);

    const bridge = (window as unknown as Record<string, unknown>)[PROOFTRACE_REPLAY_BRIDGE_KEY] as {
      record: (opts: Record<string, unknown>) => () => void;
      getSubscriberCount: () => number;
    };
    expect(bridge).toBeDefined();

    const sub1Events: RrwebEvent[] = [];
    const stop1 = bridge.record({
      emit: (ev: RrwebEvent) => sub1Events.push(ev),
      shadowRoot: dom.shadowRoot,
      subAppBaseUrl: 'https://admin.example.com/',
    });

    expect(underlyingStarts).toBe(1);
    expect(bridge.getSubscriberCount()).toBe(1);
    expect(String(lastRecordOpts?.blockSelector)).toContain(WUJIE_SANDBOX_IFRAME_SELECTOR);

    // Emit initial host FullSnapshot -> bridge patches ShadowRoot <link> CSS automatically!
    emitHost(
      {
        type: 2,
        timestamp: 1000,
        data: {
          node: {
            type: 0,
            id: 1,
            childNodes: [
              {
                type: 2,
                id: 2,
                tagName: 'wujie-app',
                isShadowHost: true,
                attributes: { 'data-wujie-id': 'admin-cloudplatform' },
                childNodes: [
                  {
                    type: 2,
                    id: 3,
                    tagName: 'link',
                    isShadow: true,
                    attributes: { rel: 'stylesheet', href: '/styles/admin.css' },
                    childNodes: [],
                  },
                ],
              },
            ],
          },
        },
      },
      false
    );

    const sub1Snap = sub1Events[0].data as { node: Record<string, unknown> };
    const patchedLink = findNodeInTree(sub1Snap.node, (n) => n.tagName === 'link');
    expect(String((patchedLink?.attributes as Record<string, unknown>)?._cssText)).toContain(
      'https://admin.example.com/styles/btn.svg'
    );

    // Subscriber #2 joins -> reuses the SAME single host recorder and immediately gets Meta + FullSnapshot!
    const sub2Events: RrwebEvent[] = [];
    const stop2 = bridge.record({
      emit: (ev: RrwebEvent) => sub2Events.push(ev),
    });
    expect(underlyingStarts).toBe(1);
    expect(bridge.getSubscriberCount()).toBe(2);
    expect(sub2Events.some((e) => e.type === 4)).toBe(true);
    expect(sub2Events.some((e) => e.type === 2)).toBe(true);

    // Stopping subscriber #1 does NOT tear down host recorder while subscriber #2 is active
    stop1();
    expect(underlyingStops).toBe(0);
    expect(bridge.getSubscriberCount()).toBe(1);

    // Stopping subscriber #2 tears down the underlying host recorder cleanly
    stop2();
    expect(underlyingStops).toBe(1);
    expect(bridge.getSubscriberCount()).toBe(0);
  });

  it('auto-selects cross_realm_host in Wujie without host bridge, auto-pauses when hidden, and upgrades to host_bridge when installed', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 1600, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 920, configurable: true });
    const dom = buildMockHostWithWujieDom(document);

    // Simulate Wujie sub-app runtime globals
    const w = window as unknown as Record<string, unknown>;
    w.__POWERED_BY_WUJIE__ = true;
    w.__WUJIE = {
      id: 'admin-cloudplatform',
      url: 'https://admin.example.com/product-ops/',
      shadowRoot: dom.shadowRoot,
      iframe: dom.hiddenIframe,
      alive: true,
    };

    const detected = detectMicroFrontendEnvironment(window);
    expect(detected.runtime).toBe('wujie');
    expect(detected.hostWindow).toBe(window);
    expect(detected.hostDocument).toBe(document);
    expect(detected.hostBridge).toBeNull();

    // Case A: Zero-host-change Wujie tracker -> automatically uses cross_realm_host
    tracker = createTracker({
      apiKey: 'pk_test_wujie',
      endpoint: 'http://ingest.test',
      batchSize: 50,
      flushIntervalMs: 60_000,
      replay: {
        enabled: true,
        mode: 'on_error',
        chunkIntervalMs: 60_000,
        triggerEvents: ['wujie_err'],
      },
    });

    const stateA = tracker.getState();
    expect(stateA.replay.runtime).toBe('wujie');
    expect(stateA.replay.strategy).toBe('cross_realm_host');
    expect(stateA.replay.active).toBe(true);
    expect(stateA.replay.paused).toBe(false);

    // Hide <wujie-app> (simulating Wujie alive switch to another Duo app: Billing mounts, user interacts, then switches back to Admin)
    dom.wujieApp.style.display = 'none';
    const unrelatedHostDiv = document.createElement('div');
    unrelatedHostDiv.id = 'billing-app-secret';
    unrelatedHostDiv.textContent = 'Billing Screen';
    document.body.appendChild(unrelatedHostDiv);
    await new Promise((r) => setTimeout(r, 25));

    // Must auto-pause immediately and NOT record the unrelated host screen!
    expect(tracker.getState().replay.paused).toBe(true);

    // User switches away from Billing back to Admin
    unrelatedHostDiv.remove();
    dom.wujieApp.style.display = '';
    tracker.pauseReplay();
    expect(tracker.getState().replay.paused).toBe(true);
    tracker.resumeReplay();
    await new Promise((r) => setTimeout(r, 25));

    tracker.track('wujie_err');
    await new Promise((r) => setTimeout(r, 60));

    const replayReqs = requests.filter((r) => r.url.endsWith('/v1/r'));
    expect(replayReqs.length).toBeGreaterThanOrEqual(1);
    const allFrames = replayReqs.flatMap((req) =>
      JSON.parse(new TextDecoder().decode(gunzipSync(req.body as Uint8Array))) as RrwebEvent[]
    );
    // Contains $prooftrace_replay_env marker with wujie + cross_realm_host
    const envMarker = allFrames.find(
      (e) => e.type === 5 && (e.data as { tag?: string })?.tag === '$prooftrace_replay_env'
    );
    expect((envMarker?.data as { payload?: Record<string, unknown> })?.payload).toMatchObject({
      runtime: 'wujie',
      strategy: 'cross_realm_host',
      wujie_id: 'admin-cloudplatform',
    });
    // Must NEVER contain the unrelated Billing screen mutation that happened while hidden!
    const billingLeaked = allFrames.some((e) => JSON.stringify(e).includes('billing-app-secret'));
    expect(billingLeaked).toBe(false);

    await tracker.unmount('wujie_unmount');
    tracker = null;

    // Case B: With optional host bridge installed -> Wujie sub-app automatically upgrades to host_bridge!
    const uninstallBridge = installHostReplayBridge({
      targetWindow: window,
      recorderFn: ({ emit }) => {
        (emit as (ev: RrwebEvent) => void)({
          type: 4,
          timestamp: Date.now(),
          data: { href: 'http://localhost/', width: 1600, height: 920 },
        });
        (emit as (ev: RrwebEvent) => void)({
          type: 2,
          timestamp: Date.now() + 1,
          data: { node: { type: 0, id: 1, childNodes: [] } },
        });
        return () => {};
      },
    });
    cleanups.push(uninstallBridge);

    tracker = createTracker({
      apiKey: 'pk_test_wujie_bridge',
      endpoint: 'http://ingest.test',
      replay: {
        enabled: true,
        mode: 'on_error',
        chunkIntervalMs: 60_000,
      },
    });
    expect(tracker.getState().replay.runtime).toBe('wujie');
    expect(tracker.getState().replay.strategy).toBe('host_bridge');
    expect(tracker.getState().replay.active).toBe(true);
  });

  it('forwards iframe/qiankun rrweb options cleanly and prevents duplicate native recorders in qiankun', () => {
    // 1. Custom recorderFn receives extended micro-frontend options
    let receivedOpts: Record<string, unknown> | null = null;
    const plugin = new ReplayPlugin(
      {
        mode: 'always',
        blockSelector: '.sensitive-panel',
        maskTextSelector: '.pii-text',
        ignoreSelector: '.no-input-record',
        inlineStylesheet: true,
        collectFonts: true,
        recordCrossOriginIframes: true,
        slimDOMOptions: { script: true, comment: true },
      },
      (opts) => {
        receivedOpts = opts as unknown as Record<string, unknown>;
        return () => {};
      }
    );

    tracker = createTracker({
      apiKey: 'pk_test_iframe',
      endpoint: 'http://ingest.test',
      replay: { enabled: false },
      plugins: [plugin],
    });

    expect(receivedOpts).not.toBeNull();
    expect(receivedOpts?.blockSelector).toBe('.sensitive-panel');
    expect(receivedOpts?.maskTextSelector).toBe('.pii-text');
    expect(receivedOpts?.ignoreSelector).toBe('.no-input-record');
    expect(receivedOpts?.collectFonts).toBe(true);
    expect(receivedOpts?.recordCrossOriginIframes).toBe(true);
    expect(receivedOpts?.slimDOMOptions).toEqual({ script: true, comment: true });
    tracker.destroy();
    tracker = null;

    // 2. Qiankun single-recorder conflict guard
    const w = window as unknown as Record<string, unknown>;
    w.__POWERED_BY_QIANKUN__ = true;
    w.__PROOFTRACE_NATIVE_RECORDER_ACTIVE__ = true;

    tracker = createTracker({
      apiKey: 'pk_test_qiankun',
      endpoint: 'http://ingest.test',
      replay: { enabled: true, mode: 'always' },
    });
    expect(tracker.getState().replay.runtime).toBe('qiankun');
    expect(tracker.getState().replay.active).toBe(false);
  });

  it('patches ShadowRoot <link> stylesheets directly via patchShadowStylesInEvent', () => {
    const dom = buildMockHostWithWujieDom(document);
    const registered = new Map<ShadowRoot, string>([
      [dom.shadowRoot, 'https://admin.example.com/'],
    ]);

    const fakeSnapshot: RrwebEvent = {
      type: 2,
      timestamp: Date.now(),
      data: {
        node: {
          type: 0,
          id: 1,
          childNodes: [
            {
              type: 2,
              id: 2,
              tagName: 'wujie-app',
              isShadowHost: true,
              attributes: { 'data-wujie-id': 'admin-cloudplatform' },
              childNodes: [
                {
                  type: 2,
                  id: 3,
                  tagName: 'link',
                  isShadow: true,
                  attributes: { rel: 'stylesheet', href: '/styles/admin.css' },
                  childNodes: [],
                },
                {
                  type: 2,
                  id: 4,
                  tagName: 'style',
                  isShadow: true,
                  attributes: { _cssText: '.hero { background-image: url("http://localhost:3000/assets/banner.png"); }' },
                  childNodes: [],
                },
              ],
            },
          ],
        },
      },
    };

    patchShadowStylesInEvent(fakeSnapshot, document, registered);

    const wujieNode = ((fakeSnapshot.data as { node: { childNodes: Array<Record<string, unknown>> } }).node
      .childNodes[0]);
    const linkNode = (wujieNode.childNodes as Array<Record<string, unknown>>)[0];
    const styleNode = (wujieNode.childNodes as Array<Record<string, unknown>>)[1];

    expect((linkNode.attributes as Record<string, unknown>).rel).toBeUndefined();
    expect(String((linkNode.attributes as Record<string, unknown>)._cssText)).toContain(
      'https://admin.example.com/styles/btn.svg'
    );
    expect(String((styleNode.attributes as Record<string, unknown>)._cssText)).toContain(
      'https://admin.example.com/assets/banner.png'
    );
  });

  it('replays cross-realm Wujie FullSnapshot + ShadowRoot Mutation cleanly inside real rrweb Replayer', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 720, configurable: true });
    const dom = buildMockHostWithWujieDom(document);
    const events: RrwebEvent[] = [];

    const controller = createCrossRealmHostRecorder({
      hostWindow: window,
      hostDocument: document,
      emit: (ev) => events.push(ev),
      shadowRoot: dom.shadowRoot,
      wujieIframe: dom.hiddenIframe,
      subAppBaseUrl: 'https://admin.example.com/',
      maskAllInputs: true,
    });
    cleanups.push(() => controller.stop());

    // Mutate inside ShadowRoot after initial FullSnapshot
    const toast = document.createElement('div');
    toast.id = 'wujie-toast';
    toast.textContent = 'Saved in ShadowDOM';
    dom.root.appendChild(toast);
    await new Promise((r) => setTimeout(r, 30));
    controller.stop();

    expect(events.length).toBeGreaterThanOrEqual(3);

    // Replay into an isolated container using real rrweb Replayer.
    // Shim jsdom's missing HTMLIFrameElement.prototype.sandbox DOMTokenList so rrweb@2.4.0's
    // browser sandbox check works identically to Chrome/Safari/Firefox during the test.
    const origSandboxDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'sandbox');
    if (!origSandboxDesc) {
      Object.defineProperty(HTMLIFrameElement.prototype, 'sandbox', {
        configurable: true,
        get(this: HTMLIFrameElement) {
          const val = (this.getAttribute('sandbox') || '').trim();
          return val ? val.split(/\s+/) : [];
        },
      });
      cleanups.push(() => {
        delete (HTMLIFrameElement.prototype as unknown as Record<string, unknown>).sandbox;
      });
    }

    const playerHost = document.createElement('div');
    document.body.appendChild(playerHost);
    const replayer = new Replayer(events as unknown as ConstructorParameters<typeof Replayer>[0], {
      root: playerHost,
      loadTimeout: 0,
      showWarning: false,
    });
    cleanups.push(() => {
      try {
        replayer.destroy();
      } catch {
        // ignore
      }
      playerHost.remove();
    });

    // Jump to end of recording so both FullSnapshot and ShadowRoot Mutation are applied!
    const totalMs = Math.max(10, events[events.length - 1].timestamp - events[0].timestamp + 50);
    replayer.pause(totalMs);

    const replayDoc = replayer.iframe.contentDocument;
    expect(replayDoc).not.toBeNull();
    // 1. Host chrome (Duo topbar & sidebar) reconstructed
    expect(replayDoc?.querySelector('#duo-topbar')?.textContent).toBe('Duo Workspace Topbar');
    expect(replayDoc?.querySelector('#duo-sidebar')?.textContent).toBe('Duo Sidebar Navigation');

    // 2. <wujie-app> open ShadowRoot reconstructed with styles, masked input, AND dynamic toast mutation!
    const replayedWujie = replayDoc?.querySelector('wujie-app');
    expect(replayedWujie?.shadowRoot).not.toBeNull();
    const replayedShadowRoot = replayedWujie!.shadowRoot!;

    // ShadowRoot <link> was converted to <style> containing inlined CSS
    const styles = Array.from(replayedShadowRoot.querySelectorAll('style')).map(
      (s) => s.textContent || ''
    );
    expect(styles.some((css) => css.includes('https://admin.example.com/styles/btn.svg'))).toBe(true);
    expect(styles.some((css) => css.includes('https://admin.example.com/assets/banner.png'))).toBe(
      true
    );

    // Masked input preserved
    const replayedInput = replayedShadowRoot.querySelector('#api-secret-input') as HTMLInputElement | null;
    expect(replayedInput?.value).toBe('****************');

    // Dynamic ShadowRoot mutation replayed accurately!
    expect(replayedShadowRoot.querySelector('#wujie-toast')?.textContent).toBe('Saved in ShadowDOM');
  });

  it('supports fine-grained maskTextFn, maskInputOptions, and maskInputFn across ReplayPlugin, HostReplayBridge, and CrossRealmHostRecorder', async () => {
    // 1. ReplayPlugin forwards maskTextFn / maskInputFn / maskInputOptions and auto-disables maskAllInputs when maskInputOptions is explicitly supplied
    let capturedOpts: Record<string, unknown> | null = null;
    const maskTextFn = (text: string) => text.replace(/sk_[A-Za-z0-9_]+/g, '[REDACTED]');
    const maskInputFn = (text: string) => `[LEN:${text.length}]`;
    const plugin = new ReplayPlugin(
      {
        mode: 'always',
        maskInputOptions: { email: true, tel: true },
        maskInputFn,
        maskTextSelector: '[data-pt-mask]',
        maskTextFn,
      },
      (opts) => {
        capturedOpts = opts as unknown as Record<string, unknown>;
        return () => {};
      }
    );
    tracker = createTracker({
      apiKey: 'pk_test_mask',
      endpoint: 'http://ingest.test',
      replay: { enabled: false },
      plugins: [plugin],
    });
    cleanups.push(() => {
      tracker?.destroy();
      tracker = null;
    });

    expect(capturedOpts?.maskAllInputs).toBe(false);
    expect(capturedOpts?.maskInputOptions).toEqual({ password: true, email: true, tel: true });
    expect(capturedOpts?.maskInputFn).toBe(maskInputFn);
    expect(capturedOpts?.maskTextFn).toBe(maskTextFn);

    // 2. HostReplayBridge composes maskTextFn and merges maskInputOptions strictly across subscribers
    const bridgeRecordCalls: Array<Record<string, unknown>> = [];
    const uninstall = installHostReplayBridge({
      targetWindow: window,
      maskAllInputs: false,
      maskInputOptions: { email: true },
      maskTextFn: (t) => t.replace(/sk_\w+/g, '[KEY]'),
      recorderFn: (opts) => {
        bridgeRecordCalls.push(opts);
        return () => {};
      },
    });
    cleanups.push(uninstall);

    const bridge = (window as unknown as { __PROOFTRACE_REPLAY_BRIDGE__: { record: (o: Record<string, unknown>) => (() => void) | undefined } }).__PROOFTRACE_REPLAY_BRIDGE__;
    const stopSub1 = bridge.record({
      emit: () => {},
      maskAllInputs: false,
      maskInputOptions: { tel: true },
      maskTextFn: (t) => t.replace(/alice@example\.com/g, '[EMAIL]'),
    });
    cleanups.push(() => stopSub1?.());

    expect(bridgeRecordCalls).toHaveLength(1);
    expect(bridgeRecordCalls[0].maskAllInputs).toBe(false);
    expect(bridgeRecordCalls[0].maskInputOptions).toEqual({ password: true, email: true, tel: true });
    const composedTextFn = bridgeRecordCalls[0].maskTextFn as (t: string, el: HTMLElement | null) => string;
    expect(composedTextFn('key=sk_12345 user=alice@example.com', null)).toBe('key=[KEY] user=[EMAIL]');

    // 3. CrossRealmHostRecorder applies maskTextFn, maskInputOptions, maskInputFn, and preserves public copy/buttons/images
    const container = document.createElement('div');
    container.innerHTML = `
      <nav id="pub-nav">Pricing Docs</nav>
      <button id="pub-btn">Get Started</button>
      <img id="pub-img" src="https://www.example.com/hero.png" />
      <span data-pt-mask id="secret-span">Token: sk_live_secret999</span>
      <div data-terminal id="web-terminal">export API_KEY=sk_terminal_secret</div>
      <input id="pub-search" type="search" value="gpu cloud" />
      <input id="priv-email" type="email" value="alice@example.com" />
      <input id="priv-pass" type="password" value="hunter2" />
    `;
    document.body.appendChild(container);
    cleanups.push(() => container.remove());

    const recorded: RrwebEvent[] = [];
    const controller = createCrossRealmHostRecorder({
      hostWindow: window,
      hostDocument: document,
      emit: (ev) => recorded.push(ev),
      blockSelector: '[data-terminal]',
      maskTextSelector: '[data-pt-mask]',
      maskTextFn,
      maskInputOptions: { email: true },
      maskInputFn,
    });
    cleanups.push(() => controller.stop());

    const snap = recorded.find((e) => e.type === 2) as { data: { node: SerializedNode } } | undefined;
    expect(snap).toBeDefined();
    const rootNode = snap!.data.node;

    // Public nav, button, image preserved
    const pubNav = findNodeInTree(rootNode, (n) => n.attributes?.id === 'pub-nav');
    expect(pubNav?.childNodes?.[0]?.textContent).toBe('Pricing Docs');
    const pubBtn = findNodeInTree(rootNode, (n) => n.attributes?.id === 'pub-btn');
    expect(pubBtn?.childNodes?.[0]?.textContent).toBe('Get Started');
    const pubImg = findNodeInTree(rootNode, (n) => n.attributes?.id === 'pub-img');
    expect(pubImg?.attributes?.src).toBe('https://www.example.com/hero.png');

    // Secret text masked via maskTextFn
    const secretSpan = findNodeInTree(rootNode, (n) => n.attributes?.id === 'secret-span');
    expect(secretSpan?.childNodes?.[0]?.textContent).toBe('Token: [REDACTED]');

    // Terminal completely blocked (placeholder box, no children!)
    const term = findNodeInTree(rootNode, (n) => (n.attributes?.rr_width !== undefined) && n.tagName === 'div');
    expect(term).not.toBeNull();
    expect(term?.childNodes).toEqual([]);
    expect(JSON.stringify(rootNode)).not.toContain('sk_terminal_secret');

    // Granular input masking: search unmasked, email & password masked via maskInputFn
    const pubSearch = findNodeInTree(rootNode, (n) => n.attributes?.id === 'pub-search');
    const privEmail = findNodeInTree(rootNode, (n) => n.attributes?.id === 'priv-email');
    const privPass = findNodeInTree(rootNode, (n) => n.attributes?.id === 'priv-pass');
    expect(pubSearch?.attributes?.value).toBe('gpu cloud');
    expect(privEmail?.attributes?.value).toBe('[LEN:17]');
    expect(privPass?.attributes?.value).toBe('[LEN:7]');
  });

  it('records prefers-color-scheme metadata in $prooftrace_replay_env for standalone dark and micro-frontend recordings', async () => {
    const origMatchMedia = window.matchMedia;
    cleanups.push(() => {
      if (origMatchMedia) {
        window.matchMedia = origMatchMedia;
      } else {
        delete (window as unknown as Record<string, unknown>).matchMedia;
      }
    });

    const stubMatchMedia = (dark: boolean) => {
      window.matchMedia = vi.fn((query: string) => ({
        matches: query === '(prefers-color-scheme: dark)' ? dark : false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;
    };

    // 1. Standalone dark mode emits $prooftrace_replay_env with color_scheme: 'dark'
    stubMatchMedia(true);
    let emitDark!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    const darkPlugin = new ReplayPlugin(
      { mode: 'on_error', triggerEvents: ['err_dark'] },
      ({ emit }) => {
        emitDark = emit;
        return () => {};
      }
    );
    tracker = createTracker({
      apiKey: 'pk_test_cs_dark',
      endpoint: 'http://ingest.test',
      replay: { enabled: false },
      plugins: [darkPlugin],
    });
    const t0 = Date.now();
    emitDark({ type: 4, data: { href: 'http://localhost/', width: 1280, height: 720 }, timestamp: t0 }, false);
    emitDark({ type: 2, data: { node: {}, initialOffset: { top: 0, left: 0 } }, timestamp: t0 + 10 }, false);
    tracker.track('err_dark');
    await new Promise((r) => setTimeout(r, 40));

    const darkFrames = requests
      .filter((r) => r.url.endsWith('/v1/r'))
      .flatMap((req) => JSON.parse(new TextDecoder().decode(gunzipSync(req.body as Uint8Array))) as RrwebEvent[]);
    const darkEnv = darkFrames.find(
      (e) => e.type === 5 && (e.data as { tag?: string })?.tag === '$prooftrace_replay_env'
    );
    expect((darkEnv?.data as { payload?: Record<string, unknown> })?.payload).toMatchObject({
      runtime: 'standalone',
      color_scheme: 'dark',
    });

    tracker.destroy();
    tracker = null;
    requests = [];

    // 2. Standalone light mode omits extra env marker (ReplayViewer defaults to light)
    stubMatchMedia(false);
    let emitLight!: (ev: RrwebEvent, isCheckout?: boolean) => void;
    const lightPlugin = new ReplayPlugin(
      { mode: 'on_error', triggerEvents: ['err_light'] },
      ({ emit }) => {
        emitLight = emit;
        return () => {};
      }
    );
    tracker = createTracker({
      apiKey: 'pk_test_cs_light',
      endpoint: 'http://ingest.test',
      replay: { enabled: false },
      plugins: [lightPlugin],
    });
    const t1 = Date.now();
    emitLight({ type: 4, data: { href: 'http://localhost/', width: 1280, height: 720 }, timestamp: t1 }, false);
    emitLight({ type: 2, data: { node: {}, initialOffset: { top: 0, left: 0 } }, timestamp: t1 + 10 }, false);
    tracker.track('err_light');
    await new Promise((r) => setTimeout(r, 40));

    const lightFrames = requests
      .filter((r) => r.url.endsWith('/v1/r'))
      .flatMap((req) => JSON.parse(new TextDecoder().decode(gunzipSync(req.body as Uint8Array))) as RrwebEvent[]);
    const lightEnv = lightFrames.find(
      (e) => e.type === 5 && (e.data as { tag?: string })?.tag === '$prooftrace_replay_env'
    );
    expect(lightEnv).toBeUndefined();

    tracker.destroy();
    tracker = null;
    requests = [];

    // 3. Wujie micro-frontend records hostWindow prefers-color-scheme on $prooftrace_replay_env
    const dom = buildMockHostWithWujieDom(document);

    stubMatchMedia(false);
    (window as unknown as { __POWERED_BY_WUJIE__?: boolean }).__POWERED_BY_WUJIE__ = true;
    (window as unknown as { __WUJIE?: Record<string, unknown> }).__WUJIE = {
      id: 'billing-subapp',
      url: 'https://billing.example.com/',
      shadowRoot: dom.shadowRoot,
      iframe: dom.hiddenIframe,
      alive: true,
    };
    cleanups.push(() => {
      delete (window as unknown as { __POWERED_BY_WUJIE__?: boolean }).__POWERED_BY_WUJIE__;
      delete (window as unknown as { __WUJIE?: Record<string, unknown> }).__WUJIE;
    });

    tracker = createTracker({
      apiKey: 'pk_test_cs_wujie',
      endpoint: 'http://ingest.test',
      replay: {
        enabled: true,
        mode: 'on_error',
        triggerEvents: ['err_wujie'],
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    tracker.track('err_wujie');
    await new Promise((r) => setTimeout(r, 60));

    const wujieFrames = requests
      .filter((r) => r.url.endsWith('/v1/r'))
      .flatMap((req) => JSON.parse(new TextDecoder().decode(gunzipSync(req.body as Uint8Array))) as RrwebEvent[]);
    const wujieEnv = wujieFrames.find(
      (e) => e.type === 5 && (e.data as { tag?: string })?.tag === '$prooftrace_replay_env'
    );
    expect((wujieEnv?.data as { payload?: Record<string, unknown> })?.payload).toMatchObject({
      runtime: 'wujie',
      strategy: 'cross_realm_host',
      wujie_id: 'billing-subapp',
      color_scheme: 'light',
    });
  });
});
