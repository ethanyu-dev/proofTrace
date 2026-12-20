import { sanitizeUrl } from '@prooftrace/protocol';
import { buildSanitizedSelector, getElementTagName } from './dom-selector.js';
import type { FrustrationPluginConfig, TrackerKernel, TrackerPlugin } from '../types.js';

interface ClickRecord {
  ts: number;
  x: number;
  y: number;
  selector: string;
  tag: string;
}

const BENIGN_INPUT_TYPES = new Set([
  'range',
  'checkbox',
  'radio',
  'number',
  'color',
  'date',
  'time',
  'datetime-local',
]);

function isBenignTarget(el: Element, ignoreSelector: string): boolean {
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'select' || tag === 'option' || tag === 'canvas' || tag === 'video' || tag === 'audio') {
    return true;
  }
  if (tag === 'input') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (BENIGN_INPUT_TYPES.has(type)) return true;
  }
  if ((el as HTMLElement).isContentEditable) return true;
  try {
    if (ignoreSelector && el.closest(ignoreSelector)) return true;
  } catch {
    // Invalid selector supplied by user; ignore
  }
  return false;
}

function findInteractiveAncestor(el: Element): Element | null {
  let cur: Element | null = el;
  let depth = 0;
  while (cur && depth < 5) {
    const tag = (cur.tagName || '').toLowerCase();
    if (tag === 'html' || tag === 'body') return null;
    if (
      tag === 'button' ||
      (tag === 'a' && cur.hasAttribute('href')) ||
      (tag === 'input' &&
        ['submit', 'button'].includes((cur.getAttribute('type') || '').toLowerCase()))
    ) {
      return cur;
    }
    const role = (cur.getAttribute('role') || '').toLowerCase();
    if (role === 'button' || role === 'tab' || role === 'menuitem' || role === 'link') {
      return cur;
    }
    if (cur.hasAttribute('data-testid') || cur.hasAttribute('data-pt-id')) {
      return cur;
    }
    cur = cur.parentElement;
    depth++;
  }
  return null;
}

function isDisabledElement(el: Element): boolean {
  if ((el as HTMLButtonElement).disabled === true) return true;
  if (el.getAttribute('aria-disabled') === 'true') return true;
  return false;
}

/**
 * ShadowDOM / Wujie-compatible Rage Click & Dead Click user frustration signal plugin.
 * Pairs with ReplayPlugin (`on_error` + `triggerOnFrustration`) to capture retroactive video evidence.
 */
export class FrustrationPlugin implements TrackerPlugin {
  readonly name = 'frustration';
  private kernel!: TrackerKernel;
  private readonly rageClickCount: number;
  private readonly rageClickWindowMs: number;
  private readonly rageClickRadiusPx: number;
  private readonly deadClickTimeoutMs: number;
  private readonly ignoreSelector: string;
  private readonly interactionRootOption?: EventTarget | (() => EventTarget | null | undefined);

  private recentClicks: ClickRecord[] = [];
  private rageCooldownBySelector = new Map<string, number>();
  private seenEvents = new WeakSet<Event>();
  private pendingDeadTimers = new Set<ReturnType<typeof setTimeout>>();

  private mutationSeq = 0;
  private networkSeq = 0;
  private inputSeq = 0;

  private clickHandler: ((ev: Event) => void) | null = null;
  private inputHandler: (() => void) | null = null;
  private secondaryRoot: EventTarget | null = null;
  private mutationObserver: MutationObserver | null = null;
  private secondaryMutationObserver: MutationObserver | null = null;
  private unsubEvents: (() => void) | null = null;

  constructor(config: FrustrationPluginConfig = {}) {
    this.rageClickCount = Math.max(2, config.rageClickCount ?? 3);
    this.rageClickWindowMs = Math.max(200, config.rageClickWindowMs ?? 1_000);
    this.rageClickRadiusPx = Math.max(5, config.rageClickRadiusPx ?? 30);
    this.deadClickTimeoutMs = Math.max(300, config.deadClickTimeoutMs ?? 1_500);
    this.ignoreSelector = config.ignoreSelector ?? '[data-pt-no-frustration]';
    this.interactionRootOption = config.interactionRoot;
  }

  setup(kernel: TrackerKernel): void {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    this.kernel = kernel;

    this.unsubEvents = kernel.onEvent((ev) => {
      if (ev.event_type === '$network' || ev.event_type === '$pageview') {
        this.networkSeq++;
      }
    });

    this.inputHandler = () => {
      this.inputSeq++;
    };
    document.addEventListener('input', this.inputHandler, true);
    document.addEventListener('change', this.inputHandler, true);

    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      try {
        this.mutationObserver = new MutationObserver(() => {
          this.mutationSeq++;
        });
        this.mutationObserver.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      } catch {
        // Ignore
      }
    }

    this.clickHandler = (ev: Event) => this.handleClick(ev as MouseEvent);
    document.addEventListener('click', this.clickHandler, true);

    const rootOption = this.interactionRootOption ?? kernel.config.lifecycle?.interactionRoot;
    const resolvedRoot =
      typeof rootOption === 'function' ? rootOption() : rootOption;
    if (resolvedRoot && resolvedRoot !== document && resolvedRoot !== window) {
      this.secondaryRoot = resolvedRoot;
      resolvedRoot.addEventListener('click', this.clickHandler, true);
      resolvedRoot.addEventListener('input', this.inputHandler, true);
      if (typeof MutationObserver !== 'undefined' && resolvedRoot instanceof Node) {
        try {
          this.secondaryMutationObserver = new MutationObserver(() => {
            this.mutationSeq++;
          });
          this.secondaryMutationObserver.observe(resolvedRoot, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true,
          });
        } catch {
          // Ignore
        }
      }
    }
  }

  private resolveClickTarget(ev: MouseEvent): Element | null {
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
    const first = path.length > 0 ? path[0] : ev.target;
    if (!first) return null;
    if ((first as Node).nodeType === 1) return first as Element;
    return (first as Node).parentElement ?? null;
  }

  private handleClick(ev: MouseEvent): void {
    if (this.seenEvents.has(ev)) return;
    this.seenEvents.add(ev);

    const target = this.resolveClickTarget(ev);
    if (!target || isBenignTarget(target, this.ignoreSelector)) return;

    const now = Date.now();
    const x = Math.round(ev.clientX || 0);
    const y = Math.round(ev.clientY || 0);
    const interactive = findInteractiveAncestor(target);
    const semanticTarget = interactive ?? target;
    const selector = buildSanitizedSelector(semanticTarget);
    const tag = getElementTagName(semanticTarget);
    if (!selector) return;

    // 1. Rage Click detection
    this.recentClicks = this.recentClicks.filter(
      (c) => now - c.ts <= this.rageClickWindowMs
    );
    this.recentClicks.push({ ts: now, x, y, selector, tag });

    const cluster = this.recentClicks.filter((c) => {
      const dx = c.x - x;
      const dy = c.y - y;
      return Math.hypot(dx, dy) <= this.rageClickRadiusPx;
    });

    if (cluster.length >= this.rageClickCount) {
      const lastEmitted = this.rageCooldownBySelector.get(selector) ?? 0;
      if (now - lastEmitted >= 3_000) {
        this.rageCooldownBySelector.set(selector, now);
        this.recentClicks = [];
        this.emitFrustration('$rage_click', {
          target_selector: selector,
          target_tag: tag,
          click_count: cluster.length,
          window_ms: Math.max(1, now - cluster[0].ts),
          x,
          y,
        });
        return;
      }
    }

    // 2. Dead Click detection (interactive, non-disabled elements only)
    if (interactive && !isDisabledElement(interactive)) {
      // Drain any pre-click queued DOM mutations so only post-click mutations count as a response
      this.mutationObserver?.takeRecords();
      this.secondaryMutationObserver?.takeRecords();
      const snapMutation = this.mutationSeq;
      const snapNetwork = this.networkSeq;
      const snapInput = this.inputSeq;
      const snapHref = typeof location !== 'undefined' ? location.href : '';
      const clickTs = now;

      const timer = setTimeout(() => {
        this.pendingDeadTimers.delete(timer);
        // If rage click fired on this selector during the wait window, do not also emit dead_click
        const rageAt = this.rageCooldownBySelector.get(selector) ?? 0;
        if (rageAt >= clickTs) return;

        const curHref = typeof location !== 'undefined' ? location.href : '';
        const hadEffect =
          this.mutationSeq !== snapMutation ||
          this.networkSeq !== snapNetwork ||
          this.inputSeq !== snapInput ||
          curHref !== snapHref;

        if (!hadEffect) {
          this.emitFrustration('$dead_click', {
            target_selector: selector,
            target_tag: tag,
            wait_ms: this.deadClickTimeoutMs,
          });
        }
      }, this.deadClickTimeoutMs);
      this.pendingDeadTimers.add(timer);
    }
  }

  private emitFrustration(
    eventName: '$rage_click' | '$dead_click',
    props: Record<string, unknown>
  ): void {
    const { url, path } = sanitizeUrl(typeof location !== 'undefined' ? location.href : '');
    this.kernel.addBreadcrumb({
      category: 'ui',
      message: `${eventName}: ${String(props.target_selector || '')}`,
      data: props,
    });
    this.kernel.enqueueEvent({
      event_type: '$frustration',
      event_name: eventName,
      url,
      path,
      props,
    });
  }

  onReset(): void {
    this.recentClicks = [];
    this.rageCooldownBySelector.clear();
    for (const t of this.pendingDeadTimers) clearTimeout(t);
    this.pendingDeadTimers.clear();
  }

  teardown(): void {
    for (const t of this.pendingDeadTimers) clearTimeout(t);
    this.pendingDeadTimers.clear();
    if (this.unsubEvents) {
      this.unsubEvents();
      this.unsubEvents = null;
    }
    if (this.clickHandler && typeof document !== 'undefined') {
      document.removeEventListener('click', this.clickHandler, true);
    }
    if (this.inputHandler && typeof document !== 'undefined') {
      document.removeEventListener('input', this.inputHandler, true);
      document.removeEventListener('change', this.inputHandler, true);
    }
    if (this.secondaryRoot) {
      if (this.clickHandler) {
        this.secondaryRoot.removeEventListener('click', this.clickHandler, true);
      }
      if (this.inputHandler) {
        this.secondaryRoot.removeEventListener('input', this.inputHandler, true);
      }
      this.secondaryRoot = null;
    }
    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
    if (this.secondaryMutationObserver) {
      this.secondaryMutationObserver.disconnect();
      this.secondaryMutationObserver = null;
    }
    this.clickHandler = null;
    this.inputHandler = null;
  }
}
