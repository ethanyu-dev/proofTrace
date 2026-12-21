import type {
  MicroFrontendRuntime,
  ReplayMaskInputFn,
  ReplayMaskInputOptions,
  ReplayMaskTextFn,
} from '../types.js';

export const PROOFTRACE_REPLAY_BRIDGE_KEY = '__PROOFTRACE_REPLAY_BRIDGE__' as const;
export const WUJIE_SANDBOX_IFRAME_SELECTOR = 'iframe[data-wujie-flag]';

export interface WujieInstanceLike {
  id?: string;
  url?: string;
  iframe?: HTMLIFrameElement | null;
  shadowRoot?: ShadowRoot | null;
  alive?: boolean;
  degrade?: boolean;
  bus?: {
    $on?: (event: string, fn: (...args: unknown[]) => void) => void;
    $off?: (event: string, fn: (...args: unknown[]) => void) => void;
  };
}

export interface WujieAwareWindow extends Window {
  __POWERED_BY_WUJIE__?: boolean;
  __WUJIE?: WujieInstanceLike;
  __WUJIE_RAW_WINDOW__?: Window;
  __WUJIE_RAW_DOCUMENT_HEAD__?: HTMLHeadElement;
  __POWERED_BY_QIANKUN__?: boolean;
  rawWindow?: Window;
  [PROOFTRACE_REPLAY_BRIDGE_KEY]?: HostReplayBridge;
}

export interface RrwebEventLike {
  type: number;
  data: unknown;
  timestamp: number;
}

export interface HostBridgeRecordOptions {
  emit: (event: RrwebEventLike, isCheckout?: boolean) => void;
  checkoutEveryNms?: number;
  maskAllInputs?: boolean;
  maskInputOptions?: ReplayMaskInputOptions;
  maskInputFn?: ReplayMaskInputFn;
  blockClass?: string;
  blockSelector?: string;
  maskTextClass?: string;
  maskTextSelector?: string;
  maskTextFn?: ReplayMaskTextFn;
  ignoreClass?: string;
  ignoreSelector?: string;
  inlineStylesheet?: boolean;
  collectFonts?: boolean;
  recordCanvas?: boolean;
  recordCrossOriginIframes?: boolean;
  slimDOMOptions?: boolean | 'all' | Record<string, boolean>;
  errorHandler?: (error: unknown) => void | boolean;
  subAppId?: string | null;
  subAppBaseUrl?: string | null;
  shadowRoot?: ShadowRoot | null;
  inlineShadowStylesheets?: boolean;
  excludeWujieSandboxIframe?: boolean;
}

export interface HostReplayBridge {
  readonly version: 1;
  readonly hostOrigin: string;
  record: (options: HostBridgeRecordOptions) => (() => void) | undefined;
  takeFullSnapshot?: (isCheckout?: boolean) => void;
  getSubscriberCount?: () => number;
}

export interface MicroFrontendEnvironment {
  runtime: MicroFrontendRuntime;
  /** The current (possibly proxied) sub-app window. */
  currentWindow: Window | null;
  /** Real unproxied window for the current execution realm when available. */
  rawWindow: Window | null;
  /** Same-origin host window (e.g. Duo host in Wujie) when accessible, else null. */
  hostWindow: Window | null;
  /** Same-origin host document when accessible, else null. */
  hostDocument: Document | null;
  /** Wujie <wujie-app> open ShadowRoot when running in Wujie ShadowDOM mode. */
  shadowRoot: ShadowRoot | null;
  /** Wujie <wujie-app> host element inside hostDocument. */
  shadowHost: Element | null;
  /** Wujie's hidden 0x0 JS execution iframe in hostDocument. */
  wujieIframe: HTMLIFrameElement | null;
  /** Wujie sub-app id (e.g. 'admin-cloudplatform'). */
  wujieId: string | null;
  /** Wujie alive / keep-alive flag when available. */
  wujieAlive: boolean;
  /** Wujie degrade (iframe fallback) flag when available. */
  wujieDegrade: boolean;
  /** Sub-app base URL (for resolving relative URLs inside ShadowRoot styles). */
  subAppBaseUrl: string | null;
  /** Installed host replay bridge if host called installHostReplayBridge(). */
  hostBridge: HostReplayBridge | null;
}

function tryAccessSameOriginDocument(win: Window | null | undefined): Document | null {
  if (!win) return null;
  try {
    const doc = win.document;
    if (doc && doc.nodeType === 9) {
      // Touch a property to verify same-origin access does not throw SecurityError.
      void doc.documentElement;
      return doc;
    }
  } catch {
    return null;
  }
  return null;
}

function readHostBridge(win: Window | null | undefined): HostReplayBridge | null {
  if (!win) return null;
  try {
    const candidate = (win as WujieAwareWindow)[PROOFTRACE_REPLAY_BRIDGE_KEY];
    if (
      candidate &&
      typeof candidate === 'object' &&
      candidate.version === 1 &&
      typeof candidate.record === 'function'
    ) {
      return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

export function detectMicroFrontendEnvironment(win?: Window | null): MicroFrontendEnvironment {
  const currentWin = (win ?? (typeof window !== 'undefined' ? window : null)) as WujieAwareWindow | null;
  if (!currentWin) {
    return {
      runtime: 'standalone',
      currentWindow: null,
      rawWindow: null,
      hostWindow: null,
      hostDocument: null,
      shadowRoot: null,
      shadowHost: null,
      wujieIframe: null,
      wujieId: null,
      wujieAlive: false,
      wujieDegrade: false,
      subAppBaseUrl: null,
      hostBridge: null,
    };
  }

  let rawWin: Window = currentWin;
  try {
    rawWin = currentWin.__WUJIE_RAW_WINDOW__ || currentWin.rawWindow || currentWin;
  } catch {
    rawWin = currentWin;
  }

  const wujie = (() => {
    try {
      return currentWin.__WUJIE ?? null;
    } catch {
      return null;
    }
  })();

  const isWujie = (() => {
    try {
      return Boolean(currentWin.__POWERED_BY_WUJIE__ || wujie);
    } catch {
      return false;
    }
  })();

  if (isWujie) {
    const shadowRoot = wujie?.shadowRoot ?? null;
    const shadowHost = shadowRoot?.host ?? null;
    const wujieIframe = wujie?.iframe ?? null;

    // Resolve host window in priority order:
    // 1. shadowRoot.host.ownerDocument.defaultView (exact host owning <wujie-app>)
    // 2. wujieIframe.ownerDocument.defaultView (host owning hidden JS sandbox iframe)
    // 3. rawWin.parent / currentWin.parent (same-origin parent)
    let hostWindow: Window | null = null;
    let hostDocument: Document | null = null;

    const candidates: Array<Window | null | undefined> = [];
    try {
      if (shadowHost?.ownerDocument?.defaultView) {
        candidates.push(shadowHost.ownerDocument.defaultView);
      }
    } catch {
      // ignore
    }
    try {
      if (wujieIframe?.ownerDocument?.defaultView) {
        candidates.push(wujieIframe.ownerDocument.defaultView);
      }
    } catch {
      // ignore
    }
    try {
      if (rawWin.parent && rawWin.parent !== rawWin) {
        candidates.push(rawWin.parent);
      }
    } catch {
      // ignore
    }
    try {
      if (currentWin.parent && currentWin.parent !== currentWin) {
        candidates.push(currentWin.parent);
      }
    } catch {
      // ignore
    }

    for (const candidate of candidates) {
      const doc = tryAccessSameOriginDocument(candidate);
      if (candidate && doc) {
        hostWindow = candidate;
        hostDocument = doc;
        break;
      }
    }

    // Fallback when running under test harnesses where ownerDocument exists without defaultView
    if (!hostDocument && shadowHost?.ownerDocument && shadowHost.ownerDocument.nodeType === 9) {
      hostDocument = shadowHost.ownerDocument;
    }

    const subAppBaseUrl = (() => {
      try {
        const raw = wujie?.url || currentWin.location?.href || rawWin.location?.href || null;
        if (!raw) return null;
        if (/^https?:\/\//i.test(raw)) return raw;
        const hostHref = hostWindow?.location?.href || hostDocument?.location?.href;
        return hostHref ? new URL(raw, hostHref).href : raw;
      } catch {
        return wujie?.url || null;
      }
    })();

    const wujieId = (() => {
      try {
        return wujie?.id || shadowHost?.getAttribute?.('data-wujie-id') || null;
      } catch {
        return wujie?.id || null;
      }
    })();

    return {
      runtime: 'wujie',
      currentWindow: currentWin,
      rawWindow: rawWin,
      hostWindow,
      hostDocument,
      shadowRoot,
      shadowHost,
      wujieIframe,
      wujieId,
      wujieAlive: Boolean(wujie?.alive),
      wujieDegrade: Boolean(wujie?.degrade),
      subAppBaseUrl,
      hostBridge: readHostBridge(hostWindow),
    };
  }

  const isQiankun = (() => {
    try {
      return Boolean(currentWin.__POWERED_BY_QIANKUN__);
    } catch {
      return false;
    }
  })();

  if (isQiankun) {
    const doc = tryAccessSameOriginDocument(rawWin) || tryAccessSameOriginDocument(currentWin);
    const hostWin = doc?.defaultView || rawWin;
    return {
      runtime: 'qiankun',
      currentWindow: currentWin,
      rawWindow: rawWin,
      hostWindow: hostWin,
      hostDocument: doc,
      shadowRoot: null,
      shadowHost: null,
      wujieIframe: null,
      wujieId: null,
      wujieAlive: false,
      wujieDegrade: false,
      subAppBaseUrl: safeHref(currentWin),
      hostBridge: readHostBridge(hostWin) || readHostBridge(currentWin),
    };
  }

  // Detect standard iframe embedding
  let inIframe = false;
  try {
    inIframe = currentWin !== currentWin.parent;
  } catch {
    inIframe = true;
  }

  if (inIframe) {
    let parentWin: Window | null = null;
    try {
      parentWin = currentWin.parent;
    } catch {
      parentWin = null;
    }
    const parentDoc = tryAccessSameOriginDocument(parentWin);
    if (parentWin && parentDoc) {
      return {
        runtime: 'iframe_same_origin',
        currentWindow: currentWin,
        rawWindow: rawWin,
        hostWindow: parentWin,
        hostDocument: parentDoc,
        shadowRoot: null,
        shadowHost: null,
        wujieIframe: null,
        wujieId: null,
        wujieAlive: false,
        wujieDegrade: false,
        subAppBaseUrl: safeHref(currentWin),
        hostBridge: readHostBridge(parentWin),
      };
    }

    return {
      runtime: 'iframe_cross_origin',
      currentWindow: currentWin,
      rawWindow: rawWin,
      hostWindow: null,
      hostDocument: null,
      shadowRoot: null,
      shadowHost: null,
      wujieIframe: null,
      wujieId: null,
      wujieAlive: false,
      wujieDegrade: false,
      subAppBaseUrl: safeHref(currentWin),
      hostBridge: null,
    };
  }

  const standaloneDoc = tryAccessSameOriginDocument(currentWin);
  return {
    runtime: 'standalone',
    currentWindow: currentWin,
    rawWindow: rawWin,
    hostWindow: currentWin,
    hostDocument: standaloneDoc,
    shadowRoot: null,
    shadowHost: null,
    wujieIframe: null,
    wujieId: null,
    wujieAlive: false,
    wujieDegrade: false,
    subAppBaseUrl: safeHref(currentWin),
    hostBridge: readHostBridge(currentWin),
  };
}

/**
 * Checks whether a Wujie <wujie-app> host element is currently attached and visible in host DOM.
 * Returns true if there is no shadowHost (e.g. non-Wujie or degrade mode).
 */
export function isWujieShadowHostActive(
  shadowHost: Element | null,
  hostWindow: Window | null
): boolean {
  if (!shadowHost) return true;
  try {
    if (!shadowHost.isConnected) return false;
    const inlineDisplay = (shadowHost as HTMLElement).style?.display;
    if (inlineDisplay === 'none') return false;
    if (hostWindow && typeof hostWindow.getComputedStyle === 'function') {
      const style = hostWindow.getComputedStyle(shadowHost);
      if (style && style.display === 'none') return false;
    }
    return true;
  } catch {
    return true;
  }
}

export function mergeSelectors(base?: string | null, extra?: string | null): string | undefined {
  const parts = [base, extra]
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter((s) => s.length > 0);
  if (parts.length === 0) return undefined;
  return Array.from(new Set(parts)).join(', ');
}

export function getViewportWindow(env?: MicroFrontendEnvironment): Window | null {
  const detected = env ?? detectMicroFrontendEnvironment();
  if (detected.runtime === 'wujie' && detected.hostWindow) {
    return detected.hostWindow;
  }
  return detected.rawWindow || detected.currentWindow;
}

function safeHref(win: Window): string | null {
  try {
    return win.location?.href || null;
  } catch {
    return null;
  }
}
