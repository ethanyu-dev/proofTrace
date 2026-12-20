import {
  rateWebVital,
  sanitizeUrl,
  truncateString,
  type WebVitalMetricName,
} from '@prooftrace/protocol';
import { buildSanitizedSelector } from './dom-selector.js';
import type { TrackerKernel, TrackerPlugin, VitalsPluginConfig } from '../types.js';

function hashSessionToUnit(sessionId: string): number {
  let h = 2166136261;
  for (let i = 0; i < sessionId.length; i++) {
    h ^= sessionId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 0xffffffff;
}

function getActivationStart(): number {
  try {
    const nav = performance.getEntriesByType?.('navigation')?.[0] as
      | (PerformanceNavigationTiming & { activationStart?: number })
      | undefined;
    return typeof nav?.activationStart === 'number' && nav.activationStart > 0
      ? nav.activationStart
      : 0;
  } catch {
    return 0;
  }
}

function getNavigationType(): string {
  try {
    const nav = performance.getEntriesByType?.('navigation')?.[0] as
      | PerformanceNavigationTiming
      | undefined;
    return nav?.type || 'navigate';
  } catch {
    return 'navigate';
  }
}

interface PendingRoutePerf {
  fromModuleKey: string;
  toModuleKey: string;
  transitionType: string;
  startPerfMs: number;
  routeChangeMs: number | null;
  lastApiEndPerfMs: number | null;
  longTaskCount: number;
  totalBlockingMs: number;
  rafId1: number | null;
  rafId2: number | null;
  settleTimer: ReturnType<typeof setTimeout> | null;
  maxTimer: ReturnType<typeof setTimeout> | null;
  emitted: boolean;
}

/**
 * Native zero-dependency RUM Web Vitals (LCP, INP, CLS, FCP, TTFB),
 * Long Animation Frame / Long Task attribution, and SPA/Wujie soft-navigation (`$route_perf`) plugin.
 */
export class VitalsPlugin implements TrackerPlugin {
  readonly name = 'vitals';
  private kernel!: TrackerKernel;
  private sampleRate: number;
  private readonly captureLongTasks: boolean;
  private readonly maxLongTasksPerMin: number;
  private readonly captureRoutePerf: boolean;
  private readonly longTaskThresholdMs: number;

  private observers: PerformanceObserver[] = [];
  private emittedMetrics = new Set<WebVitalMetricName>();
  private hiddenBeforeFirstPaint = false;
  private firstHiddenTime = Infinity;

  // LCP candidate
  private lcpValue: number | null = null;
  private lcpSelector = '';
  private lcpUrl = '';
  private lcpSize = 0;

  // CLS session window accumulator
  private clsValue = 0;
  private clsHasEntry = false;
  private clsSessionValue = 0;
  private clsSessionStart = 0;
  private clsSessionLast = 0;
  private clsLargestSource = '';

  // INP interaction map (interactionId -> max duration)
  private inpByInteraction = new Map<number, { duration: number; selector: string; name: string }>();

  // Long task rate limiter
  private longTaskWindowStart = 0;
  private longTaskCountInWindow = 0;

  // Soft-nav route perf tracking
  private lastSeenModuleKey = '';
  private hasSeenInitialPageview = false;
  private pendingRoute: PendingRoutePerf | null = null;

  private visibilityHandler: (() => void) | null = null;
  private pagehideHandler: (() => void) | null = null;
  private inputFinalizeHandler: (() => void) | null = null;
  private unsubEvents: (() => void) | null = null;

  constructor(config: VitalsPluginConfig = {}) {
    this.sampleRate = this.clampRate(config.sampleRate ?? 1.0);
    this.captureLongTasks = config.captureLongTasks !== false;
    this.maxLongTasksPerMin = Math.max(1, config.maxLongTasksPerMin ?? 10);
    this.captureRoutePerf = config.captureRoutePerf !== false;
    this.longTaskThresholdMs = Math.max(50, config.longTaskThresholdMs ?? 50);
  }

  private clampRate(rate: number): number {
    if (!Number.isFinite(rate)) return 1.0;
    return Math.max(0, Math.min(1, rate));
  }

  private isSampled(): boolean {
    if (!this.kernel) return false;
    if (this.sampleRate >= 1) return true;
    if (this.sampleRate <= 0) return false;
    return hashSessionToUnit(this.kernel.getSessionId()) < this.sampleRate;
  }

  setRemoteSampleRate(rate: number): void {
    this.sampleRate = this.clampRate(rate);
  }

  setup(kernel: TrackerKernel): void {
    if (typeof window === 'undefined' || typeof performance === 'undefined') return;
    this.kernel = kernel;

    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      this.hiddenBeforeFirstPaint = true;
      this.firstHiddenTime = 0;
    }

    // 1. TTFB from Navigation Timing
    this.collectTtfb();

    // 2. Native PerformanceObservers (each wrapped in try/catch for Safari/jsdom safety)
    if (typeof PerformanceObserver !== 'undefined') {
      this.observePaint();
      this.observeLcp();
      this.observeCls();
      this.observeInp();
      if (this.captureLongTasks) {
        this.observeLongTasks();
      }
    }

    // 3. Finalize LCP on first user input; finalize LCP/CLS/INP on hidden/pagehide
    this.inputFinalizeHandler = () => {
      this.flushLcp();
    };
    window.addEventListener('keydown', this.inputFinalizeHandler, { capture: true, once: true });
    window.addEventListener('pointerdown', this.inputFinalizeHandler, { capture: true, once: true });

    this.visibilityHandler = () => {
      if (document.visibilityState === 'hidden') {
        if (this.firstHiddenTime === Infinity) {
          this.firstHiddenTime = performance.now();
        }
        this.flushPendingVitals();
      }
    };
    document.addEventListener('visibilitychange', this.visibilityHandler, true);

    this.pagehideHandler = () => {
      this.flushPendingVitals();
    };
    window.addEventListener('pagehide', this.pagehideHandler, true);

    // 4. Soft-navigation / Wujie route performance watcher
    if (this.captureRoutePerf) {
      const currentMod = kernel.getCurrentModuleContext();
      if (currentMod?.module_key) {
        this.lastSeenModuleKey = currentMod.module_key;
        this.hasSeenInitialPageview = true;
      }

      this.unsubEvents = kernel.onEvent((ev) => {
        if (ev.event_type === '$pageview') {
          const nextKey =
            String(ev.props?.module_key || ev.path || '/').slice(0, 200);
          if (!this.hasSeenInitialPageview) {
            this.hasSeenInitialPageview = true;
            this.lastSeenModuleKey = nextKey;
            return;
          }
          if (nextKey && nextKey !== this.lastSeenModuleKey) {
            const fromKey = this.lastSeenModuleKey;
            this.lastSeenModuleKey = nextKey;
            const runtimeMode = String(ev.props?.runtime_mode || '');
            const transitionType =
              runtimeMode === 'wujie'
                ? 'wujie_subapp'
                : runtimeMode === 'qiankun'
                  ? 'qiankun_subapp'
                  : 'spa_push';
            this.startRouteTransition(fromKey, nextKey, transitionType);
          }
        } else if (ev.event_type === '$network' && this.pendingRoute && !this.pendingRoute.emitted) {
          const nowPerf = performance.now();
          if (nowPerf - this.pendingRoute.startPerfMs <= 10_000) {
            this.pendingRoute.lastApiEndPerfMs = nowPerf;
            this.bumpRouteSettleTimer();
          }
        }
      });
    }
  }

  /**
   * Explicitly marks the current SPA / Wujie route transition as business-ready,
   * recording exact route_change_ms and flushing `$route_perf` immediately.
   */
  markRouteReady(meta?: Record<string, unknown>): void {
    const pending = this.pendingRoute;
    if (!pending || pending.emitted) return;
    const elapsed = Math.max(0, Math.round(performance.now() - pending.startPerfMs));
    pending.routeChangeMs = elapsed;
    this.finalizeRouteTransition(pending, meta);
  }

  private emitVital(
    metric: WebVitalMetricName,
    rawValue: number,
    extraProps?: Record<string, unknown>
  ): void {
    if (this.emittedMetrics.has(metric)) return;
    if (!this.isSampled()) return;
    if (!Number.isFinite(rawValue) || rawValue < 0) return;

    const value = metric === 'CLS' ? Number(rawValue.toFixed(4)) : Math.round(rawValue);
    const rating = rateWebVital(metric, value);
    this.emittedMetrics.add(metric);

    const { url, path } = sanitizeUrl(typeof location !== 'undefined' ? location.href : '');
    this.kernel.enqueueEvent({
      event_type: '$vital',
      event_name: '$web_vital',
      url,
      path,
      props: {
        metric,
        value,
        rating,
        navigation_type: getNavigationType(),
        ...extraProps,
      },
    });
  }

  private collectTtfb(): void {
    try {
      const nav = performance.getEntriesByType?.('navigation')?.[0] as
        | PerformanceNavigationTiming
        | undefined;
      if (!nav || typeof nav.responseStart !== 'number' || nav.responseStart <= 0) return;
      const ttfb = Math.max(0, nav.responseStart - getActivationStart());
      this.emitVital('TTFB', ttfb);
    } catch {
      // Ignore environments without navigation timing
    }
  }

  private observePaint(): void {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name === 'first-contentful-paint') {
            if (this.hiddenBeforeFirstPaint || entry.startTime >= this.firstHiddenTime) {
              obs.disconnect();
              return;
            }
            const fcp = Math.max(0, entry.startTime - getActivationStart());
            this.emitVital('FCP', fcp);
            obs.disconnect();
          }
        }
      });
      obs.observe({ type: 'paint', buffered: true });
      this.observers.push(obs);
    } catch {
      // Unsupported entry type
    }
  }

  private observeLcp(): void {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as PerformanceEntry & {
            element?: Element | null;
            url?: string;
            size?: number;
          };
          if (this.hiddenBeforeFirstPaint || entry.startTime >= this.firstHiddenTime) return;
          this.lcpValue = Math.max(0, entry.startTime - getActivationStart());
          this.lcpSelector = entry.element ? buildSanitizedSelector(entry.element) : '';
          this.lcpUrl = entry.url ? truncateString(sanitizeUrl(entry.url).url, 200) : '';
          this.lcpSize = typeof entry.size === 'number' ? Math.round(entry.size) : 0;
        }
      });
      obs.observe({ type: 'largest-contentful-paint', buffered: true });
      this.observers.push(obs);
    } catch {
      // Unsupported entry type
    }
  }

  private observeCls(): void {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as PerformanceEntry & {
            value?: number;
            hadRecentInput?: boolean;
            sources?: Array<{ node?: Element | null }>;
          };
          if (entry.hadRecentInput) continue;
          const val = typeof entry.value === 'number' ? entry.value : 0;
          if (val <= 0) continue;
          this.clsHasEntry = true;

          if (
            this.clsSessionValue > 0 &&
            entry.startTime - this.clsSessionLast < 1000 &&
            entry.startTime - this.clsSessionStart < 5000
          ) {
            this.clsSessionValue += val;
          } else {
            this.clsSessionValue = val;
            this.clsSessionStart = entry.startTime;
          }
          this.clsSessionLast = entry.startTime;

          if (this.clsSessionValue > this.clsValue) {
            this.clsValue = this.clsSessionValue;
            const node = entry.sources?.[0]?.node;
            if (node && node.nodeType === 1) {
              this.clsLargestSource = buildSanitizedSelector(node);
            }
          }
        }
      });
      obs.observe({ type: 'layout-shift', buffered: true });
      this.observers.push(obs);
    } catch {
      // Unsupported entry type
    }
  }

  private observeInp(): void {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as PerformanceEntry & {
            interactionId?: number;
            target?: Element | null;
          };
          const id = entry.interactionId;
          if (!id || id <= 0) continue;
          const dur = entry.duration;
          if (!Number.isFinite(dur) || dur <= 0) continue;
          const prev = this.inpByInteraction.get(id);
          if (!prev || dur > prev.duration) {
            this.inpByInteraction.set(id, {
              duration: dur,
              selector: entry.target ? buildSanitizedSelector(entry.target) : '',
              name: entry.name || 'interaction',
            });
            // Cap stored interactions to prevent unbounded memory on ultra-long sessions
            if (this.inpByInteraction.size > 200) {
              const oldestKey = this.inpByInteraction.keys().next().value;
              if (oldestKey !== undefined) this.inpByInteraction.delete(oldestKey);
            }
          }
        }
      });
      // durationThreshold is part of Event Timing spec
      obs.observe({
        type: 'event',
        buffered: true,
        durationThreshold: 40,
      } as PerformanceObserverInit);
      this.observers.push(obs);
    } catch {
      // Unsupported entry type
    }
  }

  private observeLongTasks(): void {
    const supported = (PerformanceObserver as unknown as { supportedEntryTypes?: string[] })
      .supportedEntryTypes;
    const useLoaf = Array.isArray(supported) && supported.includes('long-animation-frame');

    try {
      const obs = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as PerformanceEntry & {
            blockingDuration?: number;
            scripts?: Array<{
              sourceURL?: string;
              sourceFunctionName?: string;
              invokerType?: string;
              duration?: number;
            }>;
          };
          const dur = Math.round(entry.duration || 0);
          if (dur < this.longTaskThresholdMs) continue;
          const blocking =
            typeof entry.blockingDuration === 'number'
              ? Math.max(0, Math.round(entry.blockingDuration))
              : Math.max(0, dur - 50);

          if (this.pendingRoute && !this.pendingRoute.emitted) {
            this.pendingRoute.longTaskCount++;
            this.pendingRoute.totalBlockingMs += blocking;
          }

          if (!this.isSampled()) continue;
          const now = Date.now();
          if (now - this.longTaskWindowStart >= 60_000) {
            this.longTaskWindowStart = now;
            this.longTaskCountInWindow = 0;
          }
          if (this.longTaskCountInWindow >= this.maxLongTasksPerMin) continue;
          this.longTaskCountInWindow++;

          let scriptUrl = '';
          let sourceFn = '';
          let invokerType = '';
          if (Array.isArray(entry.scripts) && entry.scripts.length > 0) {
            const topScript = [...entry.scripts].sort(
              (a, b) => (b.duration ?? 0) - (a.duration ?? 0)
            )[0];
            if (topScript?.sourceURL) {
              scriptUrl = truncateString(sanitizeUrl(topScript.sourceURL).url, 200);
            }
            if (topScript?.sourceFunctionName) {
              sourceFn = truncateString(topScript.sourceFunctionName, 120);
            }
            if (topScript?.invokerType) {
              invokerType = truncateString(topScript.invokerType, 48);
            }
          }

          const { url, path } = sanitizeUrl(typeof location !== 'undefined' ? location.href : '');
          this.kernel.enqueueEvent({
            event_type: '$vital',
            event_name: '$long_task',
            url,
            path,
            props: {
              duration_ms: dur,
              blocking_ms: blocking,
              source_kind: useLoaf ? 'loaf' : 'longtask',
              ...(scriptUrl ? { script_url: scriptUrl } : {}),
              ...(sourceFn ? { source_fn: sourceFn } : {}),
              ...(invokerType ? { invoker_type: invokerType } : {}),
            },
          });
        }
      });
      obs.observe({ type: useLoaf ? 'long-animation-frame' : 'longtask', buffered: true });
      this.observers.push(obs);
    } catch {
      // Unsupported entry type
    }
  }

  private startRouteTransition(
    fromModuleKey: string,
    toModuleKey: string,
    transitionType: string
  ): void {
    if (this.pendingRoute && !this.pendingRoute.emitted) {
      this.finalizeRouteTransition(this.pendingRoute);
    }
    const pending: PendingRoutePerf = {
      fromModuleKey,
      toModuleKey,
      transitionType,
      startPerfMs: performance.now(),
      routeChangeMs: null,
      lastApiEndPerfMs: null,
      longTaskCount: 0,
      totalBlockingMs: 0,
      rafId1: null,
      rafId2: null,
      settleTimer: null,
      maxTimer: null,
      emitted: false,
    };
    this.pendingRoute = pending;

    if (typeof requestAnimationFrame === 'function') {
      pending.rafId1 = requestAnimationFrame(() => {
        pending.rafId2 = requestAnimationFrame(() => {
          if (pending.routeChangeMs === null) {
            pending.routeChangeMs = Math.max(0, Math.round(performance.now() - pending.startPerfMs));
          }
        });
      });
    } else {
      pending.routeChangeMs = 0;
    }

    this.bumpRouteSettleTimer();
    pending.maxTimer = setTimeout(() => {
      this.finalizeRouteTransition(pending);
    }, 6_000);
  }

  private bumpRouteSettleTimer(): void {
    const pending = this.pendingRoute;
    if (!pending || pending.emitted) return;
    if (pending.settleTimer) clearTimeout(pending.settleTimer);
    pending.settleTimer = setTimeout(() => {
      this.finalizeRouteTransition(pending);
    }, 1_200);
  }

  private finalizeRouteTransition(
    pending: PendingRoutePerf,
    extraMeta?: Record<string, unknown>
  ): void {
    if (pending.emitted) return;
    pending.emitted = true;
    if (pending.rafId1 !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pending.rafId1);
    }
    if (pending.rafId2 !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pending.rafId2);
    }
    if (pending.settleTimer) clearTimeout(pending.settleTimer);
    if (pending.maxTimer) clearTimeout(pending.maxTimer);
    if (this.pendingRoute === pending) {
      this.pendingRoute = null;
    }

    if (!this.isSampled()) return;

    const routeChangeMs =
      pending.routeChangeMs ?? Math.max(0, Math.round(performance.now() - pending.startPerfMs));
    const apiSettleMs =
      pending.lastApiEndPerfMs !== null
        ? Math.max(routeChangeMs, Math.round(pending.lastApiEndPerfMs - pending.startPerfMs))
        : routeChangeMs;

    const { url, path } = sanitizeUrl(typeof location !== 'undefined' ? location.href : '');
    this.kernel.enqueueEvent({
      event_type: '$vital',
      event_name: '$route_perf',
      url,
      path,
      props: {
        from_module_key: pending.fromModuleKey,
        module_key: pending.toModuleKey,
        transition_type: pending.transitionType,
        route_change_ms: routeChangeMs,
        api_settle_ms: apiSettleMs,
        long_task_count: pending.longTaskCount,
        total_blocking_ms: pending.totalBlockingMs,
        ...extraMeta,
      },
    });
  }

  private flushLcp(): void {
    if (this.lcpValue !== null && !this.emittedMetrics.has('LCP')) {
      this.emitVital('LCP', this.lcpValue, {
        ...(this.lcpSelector ? { element_selector: this.lcpSelector } : {}),
        ...(this.lcpUrl ? { resource_url: this.lcpUrl } : {}),
        ...(this.lcpSize > 0 ? { element_size: this.lcpSize } : {}),
      });
    }
  }

  private flushCls(): void {
    if (this.clsHasEntry && !this.emittedMetrics.has('CLS')) {
      this.emitVital('CLS', this.clsValue, {
        ...(this.clsLargestSource ? { element_selector: this.clsLargestSource } : {}),
      });
    }
  }

  private flushInp(): void {
    if (this.inpByInteraction.size === 0 || this.emittedMetrics.has('INP')) return;
    const sorted = Array.from(this.inpByInteraction.values()).sort(
      (a, b) => b.duration - a.duration
    );
    // Web Vitals INP spec: 98th percentile (skip 1 outlier per 50 interactions)
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length / 50));
    const chosen = sorted[idx];
    if (chosen) {
      this.emitVital('INP', chosen.duration, {
        ...(chosen.selector ? { element_selector: chosen.selector } : {}),
        interaction_name: chosen.name,
        interaction_count: sorted.length,
      });
    }
  }

  private flushPendingVitals(): void {
    this.flushLcp();
    this.flushCls();
    this.flushInp();
    if (this.pendingRoute && !this.pendingRoute.emitted) {
      this.finalizeRouteTransition(this.pendingRoute);
    }
  }

  onFlush(useBeacon: boolean): void {
    if (useBeacon) {
      this.flushPendingVitals();
    }
  }

  onReset(): void {
    this.longTaskCountInWindow = 0;
    this.longTaskWindowStart = 0;
  }

  teardown(): void {
    for (const obs of this.observers) {
      try {
        obs.disconnect();
      } catch {
        // ignore
      }
    }
    this.observers = [];
    if (this.pendingRoute && !this.pendingRoute.emitted) {
      if (this.pendingRoute.settleTimer) clearTimeout(this.pendingRoute.settleTimer);
      if (this.pendingRoute.maxTimer) clearTimeout(this.pendingRoute.maxTimer);
      if (this.pendingRoute.rafId1 !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.pendingRoute.rafId1);
      }
      if (this.pendingRoute.rafId2 !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.pendingRoute.rafId2);
      }
      this.pendingRoute = null;
    }
    if (this.unsubEvents) {
      this.unsubEvents();
      this.unsubEvents = null;
    }
    if (this.inputFinalizeHandler && typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.inputFinalizeHandler, true);
      window.removeEventListener('pointerdown', this.inputFinalizeHandler, true);
      this.inputFinalizeHandler = null;
    }
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler, true);
      this.visibilityHandler = null;
    }
    if (this.pagehideHandler && typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.pagehideHandler, true);
      this.pagehideHandler = null;
    }
  }
}
