import {
  deriveDefaultModuleFromPath,
  sanitizeUrl,
  stripRouterBasename,
  type ModuleResolution,
} from '@prooftrace/protocol';
import type { LifecyclePluginConfig, TrackerKernel, TrackerPlugin } from '../types.js';

export class LifecyclePlugin implements TrackerPlugin {
  readonly name = 'lifecycle';
  private kernel!: TrackerKernel;
  private readonly autoTrackPageviews: boolean;
  private readonly idleTimeoutMs: number;
  private readonly minRedirectMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly routerBasename?: string;
  private readonly routeResolver?: LifecyclePluginConfig['routeResolver'];
  private readonly interactionRoot?: LifecyclePluginConfig['interactionRoot'];

  private currentUrl = '';
  private currentPath = '/';
  private lastLeaveFlushedAt = 0;
  private currentModule: ModuleResolution = {
    normalized_path: '/',
    module_group: 'root',
    module_key: 'home',
    module_label: 'Home',
  };
  private pageEnterTs = 0;
  private sliceWallStartTs = 0;
  private lastRouteEmitTs = 0;
  private activeAccumMs = 0;
  private activeSegmentStart: number | null = null;
  private lastInteractionTs = 0;
  private maxScrollPct = 0;
  private idleCheckTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private unmounted = false;

  private origPushState: History['pushState'] | null = null;
  private origReplaceState: History['replaceState'] | null = null;
  private cleanups: Array<() => void> = [];

  constructor(config: LifecyclePluginConfig = {}) {
    this.autoTrackPageviews = config.autoTrackPageviews !== false;
    this.idleTimeoutMs = config.idleTimeoutMs ?? 60_000;
    this.minRedirectMs = config.minRedirectMs ?? 100;
    this.heartbeatIntervalMs = config.heartbeatIntervalMs ?? 30_000;
    this.routerBasename = config.routerBasename;
    this.routeResolver = config.routeResolver;
    this.interactionRoot = config.interactionRoot;
  }

  setup(kernel: TrackerKernel): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    this.kernel = kernel;
    this.unmounted = false;

    if (this.autoTrackPageviews) {
      this.enterPage(window.location.href, document.referrer || '');

      // Patch SPA History API
      this.origPushState = history.pushState.bind(history);
      this.origReplaceState = history.replaceState.bind(history);

      history.pushState = (...args: Parameters<History['pushState']>) => {
        this.origPushState!(...args);
        this.handleRouteChange();
      };
      history.replaceState = (...args: Parameters<History['replaceState']>) => {
        this.origReplaceState!(...args);
        this.handleRouteChange();
      };

      const onPopOrHash = () => this.handleRouteChange();
      window.addEventListener('popstate', onPopOrHash);
      window.addEventListener('hashchange', onPopOrHash);
      this.cleanups.push(() => {
        window.removeEventListener('popstate', onPopOrHash);
        window.removeEventListener('hashchange', onPopOrHash);
      });
    }

    // User interaction signals for true active dwell time
    let lastSignalTs = 0;
    const onInteraction = () => {
      const now = Date.now();
      if (now - lastSignalTs < 500) return;
      lastSignalTs = now;
      this.lastInteractionTs = now;
      if (document.visibilityState === 'visible' && this.activeSegmentStart === null) {
        this.activeSegmentStart = now;
      }
    };

    const onScroll = (ev: Event) => {
      onInteraction();
      this.updateMaxScroll(ev.target);
    };

    const interactionEvents = [
      'pointerdown',
      'keydown',
      'mousemove',
      'wheel',
      'touchstart',
      'input',
      'change',
    ] as const;

    const attachInteractionListeners = (target: EventTarget, useCapture: boolean) => {
      for (const ev of interactionEvents) {
        target.addEventListener(ev, onInteraction, { passive: true, capture: useCapture });
        this.cleanups.push(() =>
          target.removeEventListener(ev, onInteraction, { capture: useCapture })
        );
      }
      // Capture-phase scroll catches inner overflow containers (e.g. Ant Design <Content>)
      target.addEventListener('scroll', onScroll, { passive: true, capture: true });
      this.cleanups.push(() => target.removeEventListener('scroll', onScroll, { capture: true }));
    };

    attachInteractionListeners(document, true);

    const extraRoot =
      typeof this.interactionRoot === 'function' ? this.interactionRoot() : this.interactionRoot;
    if (extraRoot && extraRoot !== document && extraRoot !== window) {
      attachInteractionListeners(extraRoot, true);
    }

    // Visibility & pagehide (never use deprecated `unload`)
    const onVisibilityChange = () => {
      const now = Date.now();
      if (document.visibilityState === 'hidden') {
        this.flushPageLeave('visibility_hidden', now);
        void this.kernel.flush(true);
      } else {
        this.lastInteractionTs = now;
        this.sliceWallStartTs = now;
        this.activeSegmentStart = now;
      }
    };

    const onPageHide = () => {
      const now = Date.now();
      // Skip duplicate 0ms $pageleave when visibilitychange(hidden) just fired during tab close
      if (now - this.lastLeaveFlushedAt < 250 && this.activeSegmentStart === null && this.activeAccumMs === 0) {
        void this.kernel.flush(true);
        return;
      }
      this.flushPageLeave('pagehide', now);
      void this.kernel.flush(true);
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    this.cleanups.push(() => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
    });

    // Periodically pause active timer if user went idle while tab stays visible,
    // immediately emitting an idle_pause slice so [active_start_ts, active_end_ts] stays contiguous.
    this.idleCheckTimer = setInterval(() => {
      const now = Date.now();
      if (this.activeSegmentStart !== null && now - this.lastInteractionTs >= this.idleTimeoutMs) {
        const effectiveEnd = Math.min(now, this.lastInteractionTs + this.idleTimeoutMs);
        this.emitActiveSlice('idle_pause', effectiveEnd, false);
      }
    }, 5_000);

    // Periodic active heartbeat slice so long sessions on a single page never lose dwell on crash/kill
    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        const now = Date.now();
        if (document.visibilityState !== 'visible') return;
        const isStillActive = now - this.lastInteractionTs < this.idleTimeoutMs;
        if (this.activeSegmentStart !== null || this.activeAccumMs > 0) {
          const effectiveEnd = Math.min(now, this.lastInteractionTs + this.idleTimeoutMs);
          this.emitActiveSlice(isStillActive ? 'heartbeat' : 'idle_pause', effectiveEnd, isStillActive);
        }
      }, this.heartbeatIntervalMs);
    }
  }

  getCurrentModule(): ModuleResolution {
    return { ...this.currentModule };
  }

  /**
   * Tracks sub-module / in-page Tab switches without a URL change (e.g. Ant Design <Tabs>).
   * Flushes the prior sub-module's active time slice first so per-tab time stays exact.
   */
  setSubModule(subModule: string, meta?: Record<string, unknown>): void {
    const cleanSub = subModule.trim().slice(0, 128);
    if (cleanSub === (this.currentModule.sub_module || '')) return;

    const now = Date.now();
    const prevSub = this.currentModule.sub_module || '';
    const isVisibleAndActive =
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      now - this.lastInteractionTs < this.idleTimeoutMs;

    if (this.activeSegmentStart !== null || this.activeAccumMs > 0) {
      const effectiveEnd = Math.min(now, this.lastInteractionTs + this.idleTimeoutMs);
      this.emitActiveSlice('submodule_switch', effectiveEnd, isVisibleAndActive);
    }

    this.currentModule = {
      ...this.currentModule,
      sub_module: cleanSub || undefined,
    };

    this.kernel.addBreadcrumb({
      category: 'navigation',
      message: `Switched sub-module to ${cleanSub || '(default)'}`,
      data: { module_key: this.currentModule.module_key, prev_sub_module: prevSub, sub_module: cleanSub },
    });

    this.kernel.enqueueEvent({
      event_type: '$subview',
      event_name: '$subview',
      url: this.currentUrl,
      path: this.currentPath,
      props: {
        ...this.buildModuleProps(),
        prev_sub_module: prevSub,
        ...(meta ?? {}),
      },
    });
  }

  /**
   * Explicitly flushes the current page's remaining active dwell time as `$pageleave`.
   * Used for micro-frontend unmount hooks (e.g. Wujie `window.__WUJIE_UNMOUNT`).
   */
  flushPageLeave(reason = 'unmount', now = Date.now()): void {
    if (this.unmounted || !this.currentUrl || this.pageEnterTs === 0) return;

    const { activeMs, sliceStart, sliceEnd } = this.consumeActiveSlice(now, false);
    const totalMs = Math.max(0, now - this.sliceWallStartTs);

    this.kernel.enqueueEvent({
      event_type: '$pageleave',
      event_name: '$pageleave',
      url: this.currentUrl,
      path: this.currentPath,
      active_duration_ms: activeMs,
      max_scroll_pct: this.maxScrollPct,
      props: {
        ...this.buildModuleProps(),
        leave_reason: reason,
        total_duration_ms: totalMs,
        wall_duration_ms: totalMs,
        ...(activeMs > 0 ? { active_start_ts: sliceStart, active_end_ts: sliceEnd } : {}),
      },
    });

    this.lastLeaveFlushedAt = now;
    this.sliceWallStartTs = now;
    this.pageEnterTs = now;
    if (reason === 'unmount' || reason.endsWith('_unmount')) {
      this.unmounted = true;
    }
  }

  private resolveModule(rawHref: string): { url: string; module: ModuleResolution } {
    const { url, path: rawPath } = sanitizeUrl(rawHref);
    const normalizedPath = stripRouterBasename(rawPath, this.routerBasename);
    let search = '';
    let hash = '';
    try {
      const u = new URL(rawHref, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
      search = u.search;
      hash = u.hash;
    } catch {
      // ignore relative fallback
    }

    const fallback = deriveDefaultModuleFromPath(rawPath, this.routerBasename);
    if (!this.routeResolver) {
      return { url, module: fallback };
    }

    try {
      const custom = this.routeResolver({
        href: url,
        pathname: rawPath,
        normalizedPath,
        search,
        hash,
      });
      if (!custom) return { url, module: fallback };
      return {
        url,
        module: {
          normalized_path: custom.normalized_path || normalizedPath,
          module_group: custom.module_group || fallback.module_group,
          module_key: custom.module_key || fallback.module_key,
          module_label: custom.module_label || fallback.module_label,
          sub_module: custom.sub_module,
        },
      };
    } catch {
      return { url, module: fallback };
    }
  }

  private buildModuleProps(): Record<string, string> {
    const props: Record<string, string> = {
      normalized_path: this.currentModule.normalized_path,
      module_group: this.currentModule.module_group,
      module_key: this.currentModule.module_key,
    };
    if (this.currentModule.module_label) {
      props.module_label = this.currentModule.module_label;
    }
    if (this.currentModule.sub_module) {
      props.sub_module = this.currentModule.sub_module;
    }
    return props;
  }

  /**
   * Explicitly records a pageview for the current (or provided) URL.
   * Used by framework adapters (e.g. Next.js App Router) after route params have committed.
   */
  trackPageview(rawHref?: string): void {
    if (typeof window === 'undefined') return;
    const href = rawHref ?? window.location.href;
    if (!this.currentUrl) {
      this.enterPage(href, typeof document !== 'undefined' ? document.referrer || '' : '');
      return;
    }
    this.handleRouteChange(href);
  }

  private handleRouteChange(explicitHref?: string): void {
    const nextHref = explicitHref ?? window.location.href;
    const { url: cleanNext, module: nextModule } = this.resolveModule(nextHref);
    if (cleanNext === this.currentUrl && nextModule.normalized_path === this.currentPath) return;

    const now = Date.now();
    // Filter instantaneous redirect bounce < minRedirectMs
    if (now - this.lastRouteEmitTs < this.minRedirectMs && nextModule.normalized_path === this.currentPath) {
      return;
    }

    const prevPath = this.currentPath;
    this.flushPageLeave('spa_navigation', now);
    this.enterPage(nextHref, prevPath);
  }

  private enterPage(rawHref: string, referrerPage: string): void {
    const now = Date.now();
    const { url, module } = this.resolveModule(rawHref);
    this.currentUrl = url;
    this.currentPath = module.normalized_path;
    this.currentModule = module;
    this.pageEnterTs = now;
    this.sliceWallStartTs = now;
    this.lastRouteEmitTs = now;
    this.activeAccumMs = 0;
    this.lastInteractionTs = now;
    this.activeSegmentStart = document.visibilityState === 'visible' ? now : null;
    this.maxScrollPct = 0;
    this.updateMaxScroll();

    this.kernel.addBreadcrumb({
      category: 'navigation',
      message: `Navigated to ${module.normalized_path}`,
      data: { url, referrerPage, module_key: module.module_key },
    });

    this.kernel.enqueueEvent({
      event_type: '$pageview',
      event_name: '$pageview',
      url,
      path: module.normalized_path,
      referrer_page: referrerPage,
      props: {
        ...this.buildModuleProps(),
        title: typeof document !== 'undefined' ? document.title : '',
        referrer_page: referrerPage,
      },
    });
  }

  private consumeActiveSlice(
    endTs: number,
    resumeAfter: boolean
  ): { activeMs: number; sliceStart: number; sliceEnd: number } {
    let segStart = this.activeSegmentStart;
    let activeMs = this.activeAccumMs;
    let sliceEnd = endTs;

    if (segStart !== null) {
      const cappedEnd = Math.min(endTs, this.lastInteractionTs + this.idleTimeoutMs);
      sliceEnd = Math.max(segStart, cappedEnd);
      activeMs += Math.max(0, sliceEnd - segStart);
    }

    activeMs = Math.round(activeMs);
    const sliceStart = segStart !== null ? segStart : Math.max(this.sliceWallStartTs, sliceEnd - activeMs);
    const normalizedEnd = activeMs > 0 ? sliceStart + activeMs : sliceEnd;

    this.activeAccumMs = 0;
    this.activeSegmentStart = resumeAfter ? endTs : null;

    return {
      activeMs,
      sliceStart,
      sliceEnd: normalizedEnd,
    };
  }

  private emitActiveSlice(reason: string, endTs: number, resumeAfter: boolean): void {
    if (this.unmounted || !this.currentUrl || this.pageEnterTs === 0) return;
    const { activeMs, sliceStart, sliceEnd } = this.consumeActiveSlice(endTs, resumeAfter);
    if (activeMs <= 0) return;

    const wallMs = Math.max(activeMs, Math.round(endTs - this.sliceWallStartTs));
    this.sliceWallStartTs = endTs;

    this.kernel.enqueueEvent({
      event_type: '$heartbeat',
      event_name: '$heartbeat',
      url: this.currentUrl,
      path: this.currentPath,
      active_duration_ms: activeMs,
      max_scroll_pct: this.maxScrollPct,
      props: {
        ...this.buildModuleProps(),
        slice_reason: reason,
        wall_duration_ms: wallMs,
        active_start_ts: sliceStart,
        active_end_ts: sliceEnd,
      },
    });
  }

  getActiveDurationMs(now = Date.now()): number {
    let total = this.activeAccumMs;
    if (this.activeSegmentStart !== null) {
      const cappedEnd = Math.min(now, this.lastInteractionTs + this.idleTimeoutMs);
      total += Math.max(0, cappedEnd - this.activeSegmentStart);
    }
    return Math.round(total);
  }

  private updateMaxScroll(scrollTarget?: EventTarget | null): void {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;

    // 1. Check inner scrollable container if scroll originated inside one (e.g. Antd <Content>)
    if (scrollTarget && scrollTarget instanceof HTMLElement && scrollTarget !== document.documentElement && scrollTarget !== document.body) {
      const sh = scrollTarget.scrollHeight;
      const ch = scrollTarget.clientHeight;
      if (sh > ch && sh > 0) {
        const pct = Math.min(100, Math.max(0, Math.round(((scrollTarget.scrollTop + ch) / sh) * 100)));
        if (pct > this.maxScrollPct) {
          this.maxScrollPct = pct;
        }
        return;
      }
    }

    // 2. Document-level scroll fallback
    const docEl = document.documentElement;
    const scrollHeight = Math.max(docEl.scrollHeight, document.body?.scrollHeight ?? 0);
    if (scrollHeight <= 0) return;
    const viewedBottom = window.scrollY + window.innerHeight;
    const pct = Math.min(100, Math.max(0, Math.round((viewedBottom / scrollHeight) * 100)));
    if (pct > this.maxScrollPct) {
      this.maxScrollPct = pct;
    }
  }

  teardown(): void {
    if (this.origPushState) {
      history.pushState = this.origPushState;
      this.origPushState = null;
    }
    if (this.origReplaceState) {
      history.replaceState = this.origReplaceState;
      this.origReplaceState = null;
    }
    if (this.idleCheckTimer) {
      clearInterval(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const fn of this.cleanups) fn();
    this.cleanups = [];
  }
}
