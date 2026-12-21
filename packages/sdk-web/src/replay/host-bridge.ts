import { record } from 'rrweb';
import type {
  ReplayMaskInputFn,
  ReplayMaskInputOptions,
  ReplayMaskTextFn,
} from '../types.js';
import {
  PROOFTRACE_REPLAY_BRIDGE_KEY,
  WUJIE_SANDBOX_IFRAME_SELECTOR,
  mergeSelectors,
  type HostBridgeRecordOptions,
  type HostReplayBridge,
  type RrwebEventLike,
  type WujieAwareWindow,
} from './microfrontend.js';
import { patchShadowStylesInEvent } from './shadow-css.js';

export type HostBridgeRecorderFn = (
  options: Record<string, unknown>
) => (() => void) | undefined;

export interface HostReplayBridgeOptions {
  /** Target window where the bridge is installed (defaults to global window). */
  targetWindow?: Window;
  /** Additional CSS selector for blocked elements (always merged with Wujie sandbox iframe selector). */
  blockSelector?: string;
  /** Mask all input values on host recorder (default true). */
  maskAllInputs?: boolean;
  /** Granular input masking options when maskAllInputs is not true. */
  maskInputOptions?: ReplayMaskInputOptions;
  /** Custom masked input formatter on host recorder. */
  maskInputFn?: ReplayMaskInputFn;
  /** Default blockClass (default 'rr-block'). */
  blockClass?: string;
  /** Default maskTextClass (default 'rr-mask'). */
  maskTextClass?: string;
  /** Additional CSS selector for text nodes to mask on host recorder. */
  maskTextSelector?: string;
  /** Custom masked text formatter on host recorder. */
  maskTextFn?: ReplayMaskTextFn;
  /** Default ignoreClass (default 'rr-ignore'). */
  ignoreClass?: string;
  /** Additional CSS selector for form inputs to ignore on host recorder. */
  ignoreSelector?: string;
  /** Default inlineStylesheet (default true). */
  inlineStylesheet?: boolean;
  /** Default collectFonts (default false). */
  collectFonts?: boolean;
  /** Default recordCanvas (default false). */
  recordCanvas?: boolean;
  /** Enable cross-origin iframe stitching on host rrweb (default false). */
  recordCrossOriginIframes?: boolean;
  /** Optional slimDOMOptions forwarded to rrweb.record. */
  slimDOMOptions?: boolean | 'all' | Record<string, boolean>;
  /** Exclude Wujie's hidden JS sandbox iframe automatically (default true). */
  excludeWujieSandboxIframe?: boolean;
  /** Inline ShadowRoot <link rel="stylesheet"> & rewrite sub-app relative URLs (default true). */
  inlineShadowStylesheets?: boolean;
  /** Optional custom errorHandler for rrweb internal errors. */
  errorHandler?: (error: unknown) => void | boolean;
  /** Custom rrweb record implementation (for testing or custom builds). */
  recorderFn?: HostBridgeRecorderFn;
  /** Custom takeFullSnapshot hook paired with custom recorderFn (for testing). */
  takeFullSnapshotFn?: (isCheckout?: boolean) => void;
}

interface BridgeSubscriber {
  id: symbol;
  options: HostBridgeRecordOptions;
  needsKeyframe: boolean;
  receivedMeta: boolean;
}

/**
 * Installs a multiplexed, zero-overhead host replay bridge on `window.__PROOFTRACE_REPLAY_BRIDGE__`.
 *
 * Designed for micro-frontend hosts (such as Duo hosting Wujie / qiankun admin sub-apps):
 * - Stays completely idle (0 observers, 0 CPU) until a sub-app subscribes.
 * - Shares ONE host-realm `rrweb.record()` instance safely across host + multiple sub-apps.
 * - Automatically blocks Wujie's hidden 0x0 JS execution iframe and patches ShadowRoot stylesheets.
 * - Tears down host recording automatically when the last subscriber unmounts.
 *
 * Returns an `uninstall()` cleanup function.
 */
export function installHostReplayBridge(options: HostReplayBridgeOptions = {}): () => void {
  const targetWin = (options.targetWindow ??
    (typeof window !== 'undefined' ? window : null)) as WujieAwareWindow | null;
  if (!targetWin) return () => {};

  const subscribers = new Map<symbol, BridgeSubscriber>();
  const registeredShadows = new Map<ShadowRoot, string>();
  let activeStop: (() => void) | null = null;
  let lastMetaEvent: RrwebEventLike | null = null;
  let lastFullSnapshotEvent: RrwebEventLike | null = null;

  const recorderFn: HostBridgeRecorderFn =
    options.recorderFn ??
    ((opts) =>
      record(opts as unknown as Parameters<typeof record>[0]) as (() => void) | undefined);

  const invokeTakeFullSnapshot = (isCheckout = true): boolean => {
    if (options.takeFullSnapshotFn) {
      try {
        options.takeFullSnapshotFn(isCheckout);
        return true;
      } catch {
        return false;
      }
    }
    try {
      const fn = (record as unknown as { takeFullSnapshot?: (checkout?: boolean) => void })
        .takeFullSnapshot;
      if (typeof fn === 'function') {
        fn(isCheckout);
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  };

  const broadcast = (rawEvent: RrwebEventLike, isCheckout?: boolean) => {
    // Patch ShadowRoot stylesheets in host-realm snapshots/mutations once per event
    const shouldPatchShadow =
      options.inlineShadowStylesheets !== false &&
      Array.from(subscribers.values()).some((s) => s.options.inlineShadowStylesheets !== false);
    if (shouldPatchShadow) {
      try {
        patchShadowStylesInEvent(rawEvent, targetWin.document, registeredShadows);
      } catch {
        // Never allow post-processing to drop replay events
      }
    }

    if (rawEvent.type === 4) {
      lastMetaEvent = rawEvent;
    } else if (rawEvent.type === 2) {
      lastFullSnapshotEvent = rawEvent;
    }

    for (const sub of subscribers.values()) {
      if (sub.needsKeyframe) {
        if (rawEvent.type === 4) {
          sub.receivedMeta = true;
        } else if (rawEvent.type === 2) {
          if (!sub.receivedMeta && lastMetaEvent) {
            try {
              sub.options.emit({ ...lastMetaEvent, timestamp: rawEvent.timestamp }, isCheckout);
            } catch {
              // ignore
            }
          }
          sub.receivedMeta = true;
          sub.needsKeyframe = false;
        } else {
          // Skip incremental deltas emitted before this subscriber received its initial keyframe
          continue;
        }
      }
      try {
        sub.options.emit(rawEvent, isCheckout);
      } catch {
        // Isolate misbehaving subscriber
      }
    }
  };

  let activePrivacySignature = '';
  const fnIdMap = new WeakMap<(...args: never[]) => unknown, number>();
  let nextFnId = 1;
  const getFnId = (fn?: ((...args: never[]) => unknown) | undefined): number => {
    if (!fn) return 0;
    const existing = fnIdMap.get(fn);
    if (existing !== undefined) return existing;
    const id = nextFnId++;
    fnIdMap.set(fn, id);
    return id;
  };

  const computeMergedPrivacy = (fallbackSeed: HostBridgeRecordOptions) => {
    const allOpts: HostBridgeRecordOptions[] =
      subscribers.size > 0
        ? Array.from(subscribers.values()).map((s) => s.options)
        : [fallbackSeed];

    const excludeWujie =
      options.excludeWujieSandboxIframe !== false &&
      allOpts.every((o) => o.excludeWujieSandboxIframe !== false);

    // Privacy-strict merge: if ANY subscriber or host requests maskAllInputs (or omits both maskAllInputs
    // and maskInputOptions -> default true), enforce maskAllInputs: true across the shared recorder so no
    // earlier sub-app can downgrade later sub-apps!
    const maskAllInputs =
      options.maskAllInputs === true ||
      allOpts.some((o) =>
        o.maskAllInputs !== undefined ? o.maskAllInputs : o.maskInputOptions === undefined
      );

    let mergedMaskInputOptions: ReplayMaskInputOptions | undefined;
    if (!maskAllInputs) {
      const acc: ReplayMaskInputOptions = { password: true };
      const allInputMaps = [options.maskInputOptions, ...allOpts.map((o) => o.maskInputOptions)];
      let sawMap = false;
      for (const m of allInputMaps) {
        if (!m) continue;
        sawMap = true;
        for (const [k, v] of Object.entries(m)) {
          if (v === true) {
            (acc as Record<string, boolean>)[k] = true;
          }
        }
      }
      if (sawMap) mergedMaskInputOptions = acc;
    }

    let blockSelector = options.blockSelector;
    let maskTextSelector = options.maskTextSelector;
    let ignoreSelector = options.ignoreSelector;
    const textFns: ReplayMaskTextFn[] = [];
    const inputFns: ReplayMaskInputFn[] = [];
    if (options.maskTextFn) textFns.push(options.maskTextFn);
    if (options.maskInputFn) inputFns.push(options.maskInputFn);

    for (const o of allOpts) {
      blockSelector = mergeSelectors(blockSelector, o.blockSelector);
      maskTextSelector = mergeSelectors(maskTextSelector, o.maskTextSelector);
      ignoreSelector = mergeSelectors(ignoreSelector, o.ignoreSelector);
      if (o.maskTextFn && !textFns.includes(o.maskTextFn)) textFns.push(o.maskTextFn);
      if (o.maskInputFn && !inputFns.includes(o.maskInputFn)) inputFns.push(o.maskInputFn);
    }
    if (excludeWujie) {
      blockSelector = mergeSelectors(blockSelector, WUJIE_SANDBOX_IFRAME_SELECTOR);
    }

    const maskTextFn: ReplayMaskTextFn | undefined =
      textFns.length === 0
        ? undefined
        : textFns.length === 1
          ? textFns[0]
          : (text, el) => {
              let out = text;
              for (const fn of textFns) {
                try {
                  out = fn(out, el);
                } catch {
                  return out.replace(/[\S]/g, '*');
                }
              }
              return out;
            };

    const maskInputFn: ReplayMaskInputFn | undefined =
      inputFns.length === 0
        ? undefined
        : inputFns.length === 1
          ? inputFns[0]
          : (text, el) => {
              let out = text;
              for (const fn of inputFns) {
                try {
                  out = fn(out, el);
                } catch {
                  return '*'.repeat(out.length);
                }
              }
              return out;
            };

    const signature = JSON.stringify({
      maskAllInputs,
      maskInputOptions: mergedMaskInputOptions ?? null,
      blockSelector: blockSelector ?? '',
      maskTextSelector: maskTextSelector ?? '',
      ignoreSelector: ignoreSelector ?? '',
      textFnIds: textFns.map((f) => getFnId(f as (...args: never[]) => unknown)),
      inputFnIds: inputFns.map((f) => getFnId(f as (...args: never[]) => unknown)),
    });

    return {
      maskAllInputs,
      maskInputOptions: mergedMaskInputOptions,
      maskTextFn,
      maskInputFn,
      blockSelector,
      maskTextSelector,
      ignoreSelector,
      signature,
    };
  };

  const startUnderlyingRecorder = (seedOpts: HostBridgeRecordOptions) => {
    if (activeStop) return;

    const merged = computeMergedPrivacy(seedOpts);
    activePrivacySignature = merged.signature;

    const recordOpts: Record<string, unknown> = {
      emit: (ev: RrwebEventLike, isCheckout?: boolean) => broadcast(ev, isCheckout),
      checkoutEveryNms: seedOpts.checkoutEveryNms ?? 60_000,
      maskAllInputs: merged.maskAllInputs,
      blockClass: options.blockClass ?? seedOpts.blockClass ?? 'rr-block',
      maskTextClass: options.maskTextClass ?? seedOpts.maskTextClass ?? 'rr-mask',
      ignoreClass: options.ignoreClass ?? seedOpts.ignoreClass ?? 'rr-ignore',
      inlineStylesheet: options.inlineStylesheet ?? seedOpts.inlineStylesheet ?? true,
      collectFonts: options.collectFonts ?? seedOpts.collectFonts ?? false,
      recordCanvas: options.recordCanvas ?? seedOpts.recordCanvas ?? false,
      recordCrossOriginIframes:
        options.recordCrossOriginIframes ?? seedOpts.recordCrossOriginIframes ?? false,
      sampling: {
        mousemove: 50,
        mouseInteraction: true,
        scroll: 150,
        input: 'last',
      },
      errorHandler:
        options.errorHandler ??
        seedOpts.errorHandler ??
        (() => {
          return true;
        }),
    };

    if (merged.maskInputOptions) recordOpts.maskInputOptions = merged.maskInputOptions;
    if (merged.maskInputFn) recordOpts.maskInputFn = merged.maskInputFn;
    if (merged.maskTextFn) recordOpts.maskTextFn = merged.maskTextFn;
    if (merged.blockSelector) recordOpts.blockSelector = merged.blockSelector;
    if (merged.maskTextSelector) recordOpts.maskTextSelector = merged.maskTextSelector;
    if (merged.ignoreSelector) recordOpts.ignoreSelector = merged.ignoreSelector;
    if (options.slimDOMOptions !== undefined || seedOpts.slimDOMOptions !== undefined) {
      recordOpts.slimDOMOptions = options.slimDOMOptions ?? seedOpts.slimDOMOptions;
    }

    const stop = recorderFn(recordOpts);
    activeStop = stop ?? (() => {});
  };

  const stopUnderlyingRecorderIfEmpty = () => {
    if (subscribers.size > 0) return;
    if (activeStop) {
      try {
        activeStop();
      } catch {
        // ignore teardown errors
      }
      activeStop = null;
    }
    lastMetaEvent = null;
    lastFullSnapshotEvent = null;
  };

  const bridge: HostReplayBridge = {
    version: 1,
    hostOrigin: (() => {
      try {
        return targetWin.location?.origin || '';
      } catch {
        return '';
      }
    })(),

    record(subOpts: HostBridgeRecordOptions): (() => void) | undefined {
      const id = Symbol('prooftrace-bridge-sub');
      const alreadyRunning = activeStop !== null;

      if (subOpts.shadowRoot && subOpts.subAppBaseUrl) {
        registeredShadows.set(subOpts.shadowRoot, subOpts.subAppBaseUrl);
      }

      const subscriber: BridgeSubscriber = {
        id,
        options: subOpts,
        needsKeyframe: alreadyRunning,
        receivedMeta: false,
      };
      subscribers.set(id, subscriber);

      if (!alreadyRunning) {
        try {
          startUnderlyingRecorder(subOpts);
        } catch (err) {
          subscribers.delete(id);
          if (subOpts.shadowRoot) registeredShadows.delete(subOpts.shadowRoot);
          throw err;
        }
      } else {
        const merged = computeMergedPrivacy(subOpts);
        if (merged.signature !== activePrivacySignature && activeStop) {
          // A newly joined sub-app introduced stricter privacy selectors/masking -> restart underlying recorder
          try {
            activeStop();
          } catch {
            // ignore stop errors
          }
          activeStop = null;
          for (const s of subscribers.values()) {
            s.needsKeyframe = true;
          }
          startUnderlyingRecorder(subOpts);
        } else {
          // Trigger a fresh checkout keyframe so the newly joined sub-app immediately has Meta + FullSnapshot
          const triggered = invokeTakeFullSnapshot(true);
          if (!triggered && lastMetaEvent && lastFullSnapshotEvent) {
            // Fallback if underlying custom recorder does not expose takeFullSnapshot
            subscriber.needsKeyframe = false;
            try {
              subOpts.emit({ ...lastMetaEvent, timestamp: Date.now() }, true);
              subOpts.emit({ ...lastFullSnapshotEvent, timestamp: Date.now() }, true);
            } catch {
              // ignore
            }
          }
        }
      }

      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        subscribers.delete(id);
        if (subOpts.shadowRoot) {
          const stillUsed = Array.from(subscribers.values()).some(
            (s) => s.options.shadowRoot === subOpts.shadowRoot
          );
          if (!stillUsed) {
            registeredShadows.delete(subOpts.shadowRoot);
          }
        }
        stopUnderlyingRecorderIfEmpty();
      };
    },

    takeFullSnapshot(isCheckout = true) {
      if (!activeStop) return;
      invokeTakeFullSnapshot(isCheckout);
    },

    getSubscriberCount() {
      return subscribers.size;
    },
  };

  targetWin[PROOFTRACE_REPLAY_BRIDGE_KEY] = bridge;

  return () => {
    subscribers.clear();
    registeredShadows.clear();
    stopUnderlyingRecorderIfEmpty();
    if (targetWin[PROOFTRACE_REPLAY_BRIDGE_KEY] === bridge) {
      delete targetWin[PROOFTRACE_REPLAY_BRIDGE_KEY];
    }
  };
}
