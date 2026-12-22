import {
  createTracker,
  resolveIngestEndpoints,
  type BehaviorTracker,
  type TrackerConfig,
} from '@prooftrace/sdk-web';

interface SingletonEntry {
  key: string;
  tracker: BehaviorTracker;
  refs: number;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
}

const REGISTRY = new Map<string, SingletonEntry>();
let activeTracker: BehaviorTracker | null = null;

function buildRegistryKey(config: TrackerConfig): string {
  const { endpoint } = resolveIngestEndpoints({
    endpoint: config.endpoint,
    region: config.region,
    fallbackEndpoints: config.fallbackEndpoints,
  });
  return `${config.apiKey.trim()}::${endpoint}`;
}

/**
 * Returns the most recently active client tracker managed by `ProofTraceProvider`
 * (or registered via `setActiveProofTraceTracker`). Safe to call on SSR (returns `null`).
 */
export function getActiveProofTraceTracker(): BehaviorTracker | null {
  return activeTracker;
}

export function setActiveProofTraceTracker(tracker: BehaviorTracker | null): void {
  activeTracker = tracker;
}

/**
 * Acquires (or creates) a StrictMode- & HMR-safe singleton tracker for the given `(apiKey, endpoint)`.
 * Releasing schedules teardown on a macrotask (`setTimeout(..., 0)`) so React 18/19 StrictMode's
 * immediate unmount-and-remount cancels the pending destroy and avoids duplicate `$pageview` or rrweb instances.
 */
export function acquireSingletonTracker(config: TrackerConfig): {
  tracker: BehaviorTracker;
  release: () => void;
} {
  const key = buildRegistryKey(config);
  let entry = REGISTRY.get(key);

  if (entry) {
    if (entry.cleanupTimer !== null) {
      clearTimeout(entry.cleanupTimer);
      entry.cleanupTimer = null;
    }
    entry.refs += 1;
  } else {
    const tracker = createTracker(config);
    entry = {
      key,
      tracker,
      refs: 1,
      cleanupTimer: null,
    };
    REGISTRY.set(key, entry);
  }

  activeTracker = entry.tracker;
  let released = false;

  return {
    tracker: entry.tracker,
    release: () => {
      if (released) return;
      released = true;
      const current = REGISTRY.get(key);
      if (!current) return;
      current.refs = Math.max(0, current.refs - 1);
      if (current.refs === 0 && current.cleanupTimer === null) {
        current.cleanupTimer = setTimeout(() => {
          const latest = REGISTRY.get(key);
          if (!latest || latest.refs > 0) return;
          REGISTRY.delete(key);
          if (activeTracker === latest.tracker) {
            const remaining = REGISTRY.values().next().value as SingletonEntry | undefined;
            activeTracker = remaining?.tracker ?? null;
          }
          void latest.tracker.unmount('react_unmount');
        }, 0);
      }
    },
  };
}

/**
 * Parses `data-pt-event`, `data-pt-props`, and `data-pt-prop-*` attributes from a clicked DOM element
 * (including elements inside ShadowDOM trees when `composedPath` is supplied).
 */
export function parseDeclarativeClickTarget(
  target: EventTarget | null,
  composedPath?: EventTarget[]
): {
  eventName: string;
  props?: Record<string, unknown>;
  flush: boolean;
} | null {
  let el: Element | null = null;
  if (Array.isArray(composedPath) && composedPath.length > 0) {
    for (const node of composedPath) {
      if (
        node &&
        typeof node === 'object' &&
        'nodeType' in node &&
        (node as { nodeType?: number }).nodeType === 1 &&
        typeof (node as Element).getAttribute === 'function' &&
        (node as Element).hasAttribute?.('data-pt-event')
      ) {
        el = node as Element;
        break;
      }
    }
  }
  if (!el && target && typeof Element !== 'undefined' && target instanceof Element) {
    el = target.closest('[data-pt-event]');
  }
  if (!el) return null;

  const eventName = el.getAttribute('data-pt-event')?.trim() ?? '';
  if (!eventName) return null;

  let props: Record<string, unknown> | undefined;
  const rawJson = el.getAttribute('data-pt-props');
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        props = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // Ignore malformed JSON in data-pt-props
    }
  }

  for (const attr of Array.from(el.attributes)) {
    if (attr.name.startsWith('data-pt-prop-') && attr.name.length > 'data-pt-prop-'.length) {
      const propKey = attr.name.slice('data-pt-prop-'.length).replace(/-/g, '_');
      if (!props) props = {};
      props[propKey] = attr.value;
    }
  }

  const flushAttr = el.getAttribute('data-pt-flush');
  const flush = flushAttr === '' || flushAttr === 'true' || flushAttr === '1';

  return { eventName, props, flush };
}

/**
 * Internal helper for unit tests to reset all singleton trackers synchronously.
 */
export function __resetProofTraceReactSingletonsForTests(): void {
  for (const entry of REGISTRY.values()) {
    if (entry.cleanupTimer !== null) {
      clearTimeout(entry.cleanupTimer);
    }
    entry.tracker.destroy();
  }
  REGISTRY.clear();
  activeTracker = null;
}
