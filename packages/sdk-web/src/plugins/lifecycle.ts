import { sanitizeUrl } from '@behavior-infra/protocol';
import type { LifecyclePluginConfig, TrackerKernel, TrackerPlugin } from '../types.js';

export class LifecyclePlugin implements TrackerPlugin {
  readonly name = 'lifecycle';
  private kernel!: TrackerKernel;
  private readonly idleTimeoutMs: number;
  private readonly minRedirectMs: number;

  private currentUrl = '';
  private currentPath = '/';
  private pageEnterTs = 0;
  private lastRouteEmitTs = 0;
  private activeAccumMs = 0;
  private activeSegmentStart: number | null = null;
  private lastInteractionTs = 0;
  private maxScrollPct = 0;
  private idleCheckTimer: ReturnType<typeof setInterval> | null = null;

  private origPushState: History['pushState'] | null = null;
  private origReplaceState: History['replaceState'] | null = null;
  private cleanups: Array<() => void> = [];

  constructor(config: LifecyclePluginConfig = {}) {
    this.idleTimeoutMs = config.idleTimeoutMs ?? 60_000;
    this.minRedirectMs = config.minRedirectMs ?? 100;
  }

  setup(kernel: TrackerKernel): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    this.kernel = kernel;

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

    const onScroll = () => {
      onInteraction();
      this.updateMaxScroll();
    };

    const interactionEvents: Array<keyof WindowEventMap> = ['pointerdown', 'keydown', 'mousemove'];
    for (const ev of interactionEvents) {
      window.addEventListener(ev, onInteraction, { passive: true });
      this.cleanups.push(() => window.removeEventListener(ev, onInteraction));
    }
    window.addEventListener('scroll', onScroll, { passive: true });
    this.cleanups.push(() => window.removeEventListener('scroll', onScroll));

    // Visibility & pagehide (never use deprecated `unload`)
    const onVisibilityChange = () => {
      const now = Date.now();
      if (document.visibilityState === 'hidden') {
        this.pauseActiveTimer(now);
        this.emitPageLeave('visibility_hidden');
        void this.kernel.flush(true);
      } else {
        this.lastInteractionTs = now;
        this.activeSegmentStart = now;
      }
    };

    const onPageHide = () => {
      this.pauseActiveTimer(Date.now());
      this.emitPageLeave('pagehide');
      void this.kernel.flush(true);
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    this.cleanups.push(() => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
    });

    // Periodically pause active timer if user went idle while tab stays visible
    this.idleCheckTimer = setInterval(() => {
      const now = Date.now();
      if (this.activeSegmentStart !== null && now - this.lastInteractionTs >= this.idleTimeoutMs) {
        // Count up to lastInteractionTs + idleTimeoutMs, not beyond
        const effectiveEnd = Math.min(now, this.lastInteractionTs + this.idleTimeoutMs);
        this.activeAccumMs += Math.max(0, effectiveEnd - this.activeSegmentStart);
        this.activeSegmentStart = null;
      }
    }, 5_000);
  }

  private handleRouteChange(): void {
    const nextHref = window.location.href;
    const { url: cleanNext, path: nextPath } = sanitizeUrl(nextHref);
    if (cleanNext === this.currentUrl) return;

    const now = Date.now();
    // Filter instantaneous redirect bounce < minRedirectMs
    if (now - this.lastRouteEmitTs < this.minRedirectMs && nextPath === this.currentPath) {
      return;
    }

    const prevPath = this.currentPath;
    this.pauseActiveTimer(now);
    this.emitPageLeave('spa_navigation');
    this.enterPage(nextHref, prevPath);
  }

  private enterPage(rawHref: string, referrerPage: string): void {
    const now = Date.now();
    const { url, path } = sanitizeUrl(rawHref);
    this.currentUrl = url;
    this.currentPath = path;
    this.pageEnterTs = now;
    this.lastRouteEmitTs = now;
    this.activeAccumMs = 0;
    this.lastInteractionTs = now;
    this.activeSegmentStart = document.visibilityState === 'visible' ? now : null;
    this.maxScrollPct = 0;
    this.updateMaxScroll();

    this.kernel.addBreadcrumb({
      category: 'navigation',
      message: `Navigated to ${path}`,
      data: { url, referrerPage },
    });

    this.kernel.enqueueEvent({
      event_type: '$pageview',
      event_name: '$pageview',
      url,
      path,
      referrer_page: referrerPage,
      props: {
        title: typeof document !== 'undefined' ? document.title : '',
        referrer_page: referrerPage,
      },
    });
  }

  private emitPageLeave(reason: string): void {
    if (!this.currentUrl || this.pageEnterTs === 0) return;
    const now = Date.now();
    const activeMs = this.getActiveDurationMs(now);
    const totalMs = Math.max(0, now - this.pageEnterTs);

    this.kernel.enqueueEvent({
      event_type: '$pageleave',
      event_name: '$pageleave',
      url: this.currentUrl,
      path: this.currentPath,
      active_duration_ms: activeMs,
      max_scroll_pct: this.maxScrollPct,
      props: {
        leave_reason: reason,
        total_duration_ms: totalMs,
      },
    });

    // Reset active accumulator after reporting so returning to tab doesn't double-count
    this.activeAccumMs = 0;
    this.pageEnterTs = now;
  }

  private pauseActiveTimer(now: number): void {
    if (this.activeSegmentStart !== null) {
      const cappedEnd = Math.min(now, this.lastInteractionTs + this.idleTimeoutMs);
      this.activeAccumMs += Math.max(0, cappedEnd - this.activeSegmentStart);
      this.activeSegmentStart = null;
    }
  }

  getActiveDurationMs(now = Date.now()): number {
    let total = this.activeAccumMs;
    if (this.activeSegmentStart !== null) {
      const cappedEnd = Math.min(now, this.lastInteractionTs + this.idleTimeoutMs);
      total += Math.max(0, cappedEnd - this.activeSegmentStart);
    }
    return Math.round(total);
  }

  private updateMaxScroll(): void {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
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
    for (const fn of this.cleanups) fn();
    this.cleanups = [];
  }
}
