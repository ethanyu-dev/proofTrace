import {
  classifySecurityCategory,
  computeSecurityFingerprint,
  defaultSecuritySeverity,
  fnv1aHex,
  isHostAllowed,
  isRouteSensitive,
  normalizeSecurityHost,
  sanitizeUrl,
  truncateString,
  type RemoteSecuritySdkConfig,
  type SecurityCategory,
  type SecurityEventName,
  type SecuritySeverity,
} from '@prooftrace/protocol';
import { buildSanitizedSelector } from './dom-selector.js';
import type { SecurityPluginConfig, TrackerKernel, TrackerPlugin } from '../types.js';

const DEFAULT_SENSITIVE_ROUTES = ['/checkout', '/billing', '/settings', '/admin', '/account'];
const DEFAULT_MAX_PER_MIN = 5;
const DEFAULT_COPY_BURST_THRESHOLD = 5;
const DEFAULT_COPY_BURST_WINDOW_MS = 10_000;
const SOM_OVERLAY_ATTR_RE =
  /(?:playwright[-_]?highlight|browser[-_]?use[-_]?highlight|webvoyager|stagehand[-_]?highlight|skyvern[-_]?overlay|vimium[-_]?hint|som[-_]?overlay|agent[-_]?highlight)/i;
const SENSITIVE_BOT_API_RE =
  /(?:\/sms\b|\/otp\b|\/send[-_]?code|\/verify[-_]?code|\/register\b|\/signup\b|\/login\b|\/auth\/|\/api[-_]?key|\/checkout\b|\/billing\b)/i;
const POINTER_MOVE_SAMPLE_MS = 50;
const SOM_BURST_WINDOW_MS = 500;
const SOM_BURST_MIN_NODES = 8;

interface ReportingObserverLike {
  observe(): void;
  disconnect(): void;
}

type ReportingObserverCtor = new (
  callback: (reports: Array<{ type?: string; url?: string; body?: Record<string, unknown> }>) => void,
  options?: { types?: string[]; buffered?: boolean }
) => ReportingObserverLike;

function resolveHostFromAttr(raw: string | null | undefined): { host: string; path: string } {
  const trimmed = (raw || '').trim();
  if (!trimmed) return { host: '', path: '' };
  try {
    const base = typeof location !== 'undefined' ? location.href : 'https://localhost';
    const parsed = new URL(trimmed, base);
    const cleaned = sanitizeUrl(parsed.toString());
    return {
      host: normalizeSecurityHost(parsed.hostname),
      path: truncateString(cleaned.path || '/', 256),
    };
  } catch {
    return {
      host: normalizeSecurityHost(trimmed),
      path: truncateString(trimmed.split('?')[0], 256),
    };
  }
}

function getCurrentHostname(): string {
  try {
    return typeof location !== 'undefined' ? normalizeSecurityHost(location.hostname) : '';
  } catch {
    return '';
  }
}

function getCurrentHrefAndPath(): { url: string; path: string } {
  if (typeof location === 'undefined') return { url: '', path: '/' };
  const cleaned = sanitizeUrl(location.href);
  return { url: cleaned.url, path: cleaned.path };
}

function detectAutomationFlags(): string[] {
  const flags: string[] = [];
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return flags;
  try {
    if ((navigator as Navigator & { webdriver?: boolean }).webdriver === true) {
      flags.push('webdriver');
    }
    const win = window as unknown as Record<string, unknown>;
    if (win.__playwright || win.__pw_manual || win.__PW_inspect) {
      flags.push('playwright');
    }
    if (win.__puppeteer_evaluation_script__ || win.domAutomation || win.domAutomationController) {
      flags.push('puppeteer_cdp');
    }
    if (win._phantom || win.callPhantom || win.__nightmare) {
      flags.push('phantom');
    }
    if (typeof document !== 'undefined') {
      const docAny = document as unknown as Record<string, unknown>;
      for (const k of Object.keys(docAny)) {
        if (k.startsWith('$cdc_') || k.startsWith('__webdriver_')) {
          flags.push('selenium_cdc');
          break;
        }
      }
    }
    const ua = navigator.userAgent || '';
    if (/HeadlessChrome|PhantomJS|Playwright|Puppeteer/i.test(ua)) {
      flags.push('headless_ua');
    }
    if (
      typeof window.outerWidth === 'number' &&
      typeof window.innerWidth === 'number' &&
      window.outerWidth === 0 &&
      window.innerWidth > 0
    ) {
      flags.push('headless_viewport');
    }
  } catch {
    // Ignore restricted environments
  }
  return flags;
}

function isKnownSomOverlayElement(el: Element): string | null {
  try {
    const id = el.getAttribute('id') || '';
    if (id && SOM_OVERLAY_ATTR_RE.test(id)) return `id:${truncateString(id, 64)}`;
    const cls = typeof el.className === 'string' ? el.className : '';
    if (cls && SOM_OVERLAY_ATTR_RE.test(cls)) return `class:${truncateString(cls, 64)}`;
    for (const attr of [
      'data-browser-use',
      'data-browser-use-id',
      'data-agent-id',
      'data-som-id',
      'data-playwright-highlight',
      'browser-user-highlight-id',
    ]) {
      if (el.hasAttribute(attr)) return `attr:${attr}`;
    }
  } catch {
    // Ignore restricted element access
  }
  return null;
}

function isHeuristicSomBadgeElement(el: Element): boolean {
  try {
    // Leaf-node O(1) guard: never walk el.textContent on large mounted subtrees
    if (el.childElementCount > 2) return false;
    const style = (el as HTMLElement).style;
    if (!style) return false;
    const pos = style.position;
    if (pos !== 'fixed' && pos !== 'absolute') return false;
    const zIndex = Number(style.zIndex);
    if (!Number.isFinite(zIndex) || zIndex < 9999) return false;
    const pe = style.pointerEvents;
    if (pe === 'none' && Boolean(style.border || style.outline)) return true;
    const txt = (el.textContent || '').trim();
    if (txt.length > 0 && txt.length <= 4 && /^\d+$/.test(txt)) return true;
  } catch {
    // Ignore restricted DOM access
  }
  return false;
}

/**
 * Built-in Cybersecurity Telemetry Plugin (`@prooftrace/sdk-web`).
 *
 * Captures client-side security signals (`event_type: '$security'`) with strict Fail-Safe Isolation,
 * per-fingerprint rate limiting, zero clipboard plaintext access, and zero redundant monkey-patching:
 * - CSP violations (`securitypolicyviolation` + optional `ReportingObserver`)
 * - Unauthorized `<script>` / `<iframe>` / `<object>` / `<embed>` & `<form action>` injection (anti-Magecart)
 * - SRI resource integrity failures (`$sec_sri_failure`)
 * - Reverse-proxy phishing host mismatch & unauthorized clickjacking frames (`$sec_phishing_host`)
 * - Unexpected third-party outbound requests & high-frequency copy bursts on sensitive routes (`$sec_exfil_suspect`)
 * - Non-invasive automation/webdriver indicators (`$sec_bot_signal`)
 */
export class SecurityPlugin implements TrackerPlugin {
  readonly name = 'security';
  private kernel!: TrackerKernel;

  private enabled: boolean;
  private collectCsp: boolean;
  private collectDomTamper: boolean;
  private collectSri: boolean;
  private collectPhishing: boolean;
  private collectExfil: boolean;
  private collectBotSignals: boolean;
  private allowedHosts: string[];
  private allowedScriptDomains: string[];
  private allowedConnectDomains: string[];
  private allowedFrameAncestors: string[];
  private sensitiveRoutes: string[];
  private readonly maxPerFingerprintPerMin: number;
  private readonly copyBurstThreshold: number;
  private readonly copyBurstWindowMs: number;
  private readonly interactionRoot?: SecurityPluginConfig['interactionRoot'];

  private fpCounts = new Map<string, { count: number; windowStart: number }>();
  private copyTimestamps: number[] = [];
  private botSignalEmitted = false;
  private somSignalEmitted = false;
  private kinematicsEmittedScore = 0;
  private hasHumanInput = false;

  // Lightweight passive interaction kinematics state (zero PII)
  private sessionStartTs = Date.now();
  private visitedPaths = new Set<string>();
  private pointerMoveCount = 0;
  private lastPointerMoveSampleTs = 0;
  private lastPointerMoveTs = 0;
  private lastPointerDownTs = 0;
  private lastPointerWasTouch = false;
  private desktopClickCount = 0;
  private zeroMoveClicks = 0;
  private centerClicks = 0;
  private instantClicks = 0;
  private untrustedEvents = 0;
  private keydownCount = 0;
  private lastKeydownTs = 0;
  private zeroKeydownInputs = 0;
  private somBurstTimestamps: number[] = [];

  private cspListener: ((ev: Event) => void) | null = null;
  private sriErrorListener: ((ev: Event) => void) | null = null;
  private copyListener: (() => void) | null = null;
  private humanInputListener: (() => void) | null = null;
  private pointerMoveListener: ((ev: Event) => void) | null = null;
  private pointerDownListener: ((ev: Event) => void) | null = null;
  private clickListener: ((ev: Event) => void) | null = null;
  private keydownListener: ((ev: Event) => void) | null = null;
  private inputListener: ((ev: Event) => void) | null = null;
  private mutationObserver: MutationObserver | null = null;
  private shadowMutationObserver: MutationObserver | null = null;
  private reportingObserver: ReportingObserverLike | null = null;
  private unsubEvents: (() => void) | null = null;

  constructor(config: SecurityPluginConfig = {}) {
    this.enabled = config.enabled !== false;
    this.collectCsp = config.collectCsp !== false;
    this.collectDomTamper = config.collectDomTamper !== false;
    this.collectSri = config.collectSri !== false;
    this.collectPhishing = config.collectPhishing !== false;
    this.collectExfil = config.collectExfil !== false;
    this.collectBotSignals = config.collectBotSignals !== false;
    this.allowedHosts = [...(config.allowedHosts ?? [])];
    this.allowedScriptDomains = [...(config.allowedScriptDomains ?? [])];
    this.allowedConnectDomains = [...(config.allowedConnectDomains ?? [])];
    this.allowedFrameAncestors = [...(config.allowedFrameAncestors ?? [])];
    this.sensitiveRoutes = [...(config.sensitiveRoutes ?? DEFAULT_SENSITIVE_ROUTES)];
    this.maxPerFingerprintPerMin = Math.max(1, config.maxPerFingerprintPerMin ?? DEFAULT_MAX_PER_MIN);
    this.copyBurstThreshold = Math.max(2, config.copyBurstThreshold ?? DEFAULT_COPY_BURST_THRESHOLD);
    this.copyBurstWindowMs = Math.max(1000, config.copyBurstWindowMs ?? DEFAULT_COPY_BURST_WINDOW_MS);
    this.interactionRoot = config.interactionRoot;
  }

  setup(kernel: TrackerKernel): void {
    this.kernel = kernel;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (!this.enabled) return;

    this.visitedPaths.clear();
    const initialPath = getCurrentHrefAndPath().path;
    if (initialPath) this.visitedPaths.add(initialPath);
    this.attachListeners();
    this.runInitialIntegrityChecks();
  }

  setRemoteConfig(remote: RemoteSecuritySdkConfig): void {
    this.enabled = remote.enabled !== false;
    if (typeof remote.collect_csp === 'boolean') this.collectCsp = remote.collect_csp;
    if (typeof remote.collect_dom_tamper === 'boolean') this.collectDomTamper = remote.collect_dom_tamper;
    if (typeof remote.collect_sri === 'boolean') this.collectSri = remote.collect_sri;
    if (typeof remote.collect_phishing === 'boolean') this.collectPhishing = remote.collect_phishing;
    if (typeof remote.collect_exfil === 'boolean') this.collectExfil = remote.collect_exfil;
    if (typeof remote.collect_bot_signals === 'boolean') this.collectBotSignals = remote.collect_bot_signals;
    if (Array.isArray(remote.allowed_hosts) && remote.allowed_hosts.length > 0 && this.allowedHosts.length === 0) {
      this.allowedHosts = [...remote.allowed_hosts];
      this.checkPhishingAndFraming();
    }
    if (
      Array.isArray(remote.allowed_script_domains) &&
      remote.allowed_script_domains.length > 0 &&
      this.allowedScriptDomains.length === 0
    ) {
      this.allowedScriptDomains = [...remote.allowed_script_domains];
    }
    if (
      Array.isArray(remote.allowed_connect_domains) &&
      remote.allowed_connect_domains.length > 0 &&
      this.allowedConnectDomains.length === 0
    ) {
      this.allowedConnectDomains = [...remote.allowed_connect_domains];
    }
    if (
      Array.isArray(remote.allowed_frame_ancestors) &&
      remote.allowed_frame_ancestors.length > 0 &&
      this.allowedFrameAncestors.length === 0
    ) {
      this.allowedFrameAncestors = [...remote.allowed_frame_ancestors];
    }
    if (Array.isArray(remote.sensitive_routes) && remote.sensitive_routes.length > 0) {
      this.sensitiveRoutes = [...remote.sensitive_routes];
    }
  }

  private resetKinematicsState(): void {
    this.sessionStartTs = Date.now();
    this.visitedPaths.clear();
    const currentPath = getCurrentHrefAndPath().path;
    if (currentPath) this.visitedPaths.add(currentPath);
    this.pointerMoveCount = 0;
    this.lastPointerMoveSampleTs = 0;
    this.lastPointerMoveTs = 0;
    this.lastPointerDownTs = 0;
    this.lastPointerWasTouch = false;
    this.desktopClickCount = 0;
    this.zeroMoveClicks = 0;
    this.centerClicks = 0;
    this.instantClicks = 0;
    this.untrustedEvents = 0;
    this.keydownCount = 0;
    this.lastKeydownTs = 0;
    this.zeroKeydownInputs = 0;
    this.somBurstTimestamps.length = 0;
    this.somSignalEmitted = false;
    this.kinematicsEmittedScore = 0;
  }

  onReset(): void {
    this.fpCounts.clear();
    this.copyTimestamps.length = 0;
    this.botSignalEmitted = false;
    this.resetKinematicsState();
  }

  onSessionRotated(): void {
    this.fpCounts.clear();
    this.copyTimestamps.length = 0;
    this.botSignalEmitted = false;
    this.resetKinematicsState();
  }

  onFlush(useBeacon = false): void {
    if (!this.enabled || !this.collectBotSignals) return;
    if (useBeacon) {
      this.evaluateAndEmitBotKinematics({ triggerContext: 'page_unload', minScore: 55 });
    }
  }

  teardown(): void {
    if (typeof document !== 'undefined') {
      if (this.cspListener) document.removeEventListener('securitypolicyviolation', this.cspListener);
      if (this.copyListener) document.removeEventListener('copy', this.copyListener, true);
      if (this.humanInputListener) {
        document.removeEventListener('pointerdown', this.humanInputListener, true);
        document.removeEventListener('keydown', this.humanInputListener, true);
      }
      if (this.pointerMoveListener) {
        document.removeEventListener('pointermove', this.pointerMoveListener, true);
      }
      if (this.pointerDownListener) {
        document.removeEventListener('pointerdown', this.pointerDownListener, true);
      }
      if (this.clickListener) {
        document.removeEventListener('click', this.clickListener, true);
      }
      if (this.keydownListener) {
        document.removeEventListener('keydown', this.keydownListener, true);
      }
      if (this.inputListener) {
        document.removeEventListener('input', this.inputListener, true);
      }
    }
    if (typeof window !== 'undefined' && this.sriErrorListener) {
      window.removeEventListener('error', this.sriErrorListener, true);
    }
    this.mutationObserver?.disconnect();
    this.shadowMutationObserver?.disconnect();
    try {
      this.reportingObserver?.disconnect();
    } catch {
      // Ignore
    }
    this.unsubEvents?.();
    this.cspListener = null;
    this.sriErrorListener = null;
    this.copyListener = null;
    this.humanInputListener = null;
    this.pointerMoveListener = null;
    this.pointerDownListener = null;
    this.clickListener = null;
    this.keydownListener = null;
    this.inputListener = null;
    this.mutationObserver = null;
    this.shadowMutationObserver = null;
    this.reportingObserver = null;
    this.unsubEvents = null;
  }

  private allowEmitFingerprint(fp: string, now = Date.now()): boolean {
    const rec = this.fpCounts.get(fp);
    if (!rec || now - rec.windowStart >= 60_000) {
      this.fpCounts.set(fp, { count: 1, windowStart: now });
      return true;
    }
    if (rec.count >= this.maxPerFingerprintPerMin) return false;
    rec.count += 1;
    return true;
  }

  private isScriptHostAllowed(host: string): boolean {
    if (!host) return true;
    const current = getCurrentHostname();
    if (current && host === current) return true;
    if (this.allowedScriptDomains.length === 0) return false;
    return isHostAllowed(host, this.allowedScriptDomains);
  }

  private isConnectHostAllowed(host: string): boolean {
    if (!host) return true;
    const current = getCurrentHostname();
    if (current && host === current) return true;
    // Always allow ProofTrace's own ingest endpoints
    try {
      const ingestHost = normalizeSecurityHost(this.kernel.config.endpoint);
      if (ingestHost && host === ingestHost) return true;
    } catch {
      // Ignore
    }
    if (this.allowedConnectDomains.length === 0) return false;
    return isHostAllowed(host, this.allowedConnectDomains);
  }

  emitSecuritySignal(params: {
    eventName: SecurityEventName;
    category?: SecurityCategory;
    severity?: SecuritySeverity;
    title?: string;
    targetHost?: string;
    directive?: string;
    apiRoute?: string;
    anomalyKind?: string;
    props?: Record<string, unknown>;
  }): void {
    if (!this.enabled || !this.kernel) return;
    const { url, path } = getCurrentHrefAndPath();
    const category = params.category ?? classifySecurityCategory(params.eventName);
    const severity = params.severity ?? defaultSecuritySeverity(params.eventName);
    const targetHost = normalizeSecurityHost(params.targetHost);
    const fingerprint = computeSecurityFingerprint({
      eventName: params.eventName,
      category,
      targetHost,
      directive: params.directive,
      apiRoute: params.apiRoute,
      anomalyKind: params.anomalyKind,
      urlPath: path,
    });

    if (!this.allowEmitFingerprint(fingerprint)) return;

    const title = truncateString(
      params.title ||
        (targetHost ? `${params.eventName} -> ${targetHost}` : `${params.eventName} (${path})`),
      256
    );

    this.kernel.addBreadcrumb({
      category: 'error',
      message: `[security:${severity}] ${title}`,
      data: {
        event_name: params.eventName,
        category,
        ...(targetHost ? { target_host: targetHost } : {}),
      },
    });

    this.kernel.enqueueEvent({
      event_type: '$security',
      event_name: params.eventName,
      url,
      path,
      props: {
        sec_category: category,
        sec_severity: severity,
        sec_trust_tier: 'client_advisory',
        sec_fingerprint: fingerprint,
        sec_title: title,
        ...(targetHost ? { sec_target_host: targetHost } : {}),
        ...(params.apiRoute ? { api_route: params.apiRoute } : {}),
        ...(params.anomalyKind ? { anomaly_kind: params.anomalyKind } : {}),
        ...(params.props ?? {}),
      },
    });
  }

  private attachListeners(): void {
    // Track human input presence (passive, zero PII)
    this.humanInputListener = () => {
      this.hasHumanInput = true;
    };
    document.addEventListener('pointerdown', this.humanInputListener, { capture: true, passive: true });
    document.addEventListener('keydown', this.humanInputListener, { capture: true, passive: true });

    // 0. Passive interaction kinematics for stealth RPA / browser-use detection (zero PII)
    if (this.collectBotSignals) {
      this.pointerMoveListener = (ev: Event) => {
        try {
          const pe = ev as PointerEvent;
          if (pe.pointerType === 'touch' || pe.pointerType === 'pen') return;
          const now = Date.now();
          if (now - this.lastPointerMoveSampleTs < POINTER_MOVE_SAMPLE_MS) return;
          this.lastPointerMoveSampleTs = now;
          this.lastPointerMoveTs = now;
          this.pointerMoveCount += 1;
        } catch {
          // Isolate errors
        }
      };
      this.pointerDownListener = (ev: Event) => {
        try {
          const pe = ev as PointerEvent;
          this.lastPointerDownTs = Date.now();
          this.lastPointerWasTouch = pe.pointerType === 'touch' || pe.pointerType === 'pen';
          if (ev.isTrusted === false) {
            this.untrustedEvents += 1;
          }
        } catch {
          // Isolate errors
        }
      };
      this.clickListener = (ev: Event) => {
        try {
          const me = ev as MouseEvent;
          const now = Date.now();
          if (ev.isTrusted === false) {
            this.untrustedEvents += 1;
          }
          if (this.lastPointerWasTouch) return;
          this.desktopClickCount += 1;
          if (this.pointerMoveCount === 0 || (this.lastPointerMoveTs > 0 && now - this.lastPointerMoveTs > 3000)) {
            this.zeroMoveClicks += 1;
          }
          if (this.lastPointerDownTs > 0 && now - this.lastPointerDownTs <= 1) {
            this.instantClicks += 1;
          }
          const target = ev.target as Element | null;
          if (target && typeof target.getBoundingClientRect === 'function') {
            const tag = target.tagName?.toLowerCase() || '';
            if (tag === 'button' || tag === 'a' || tag === 'input' || target.getAttribute('role') === 'button') {
              const rect = target.getBoundingClientRect();
              if (rect.width >= 20 && rect.height >= 16) {
                const cx = rect.left + rect.width / 2;
                const cy = rect.top + rect.height / 2;
                if (
                  typeof me.clientX === 'number' &&
                  typeof me.clientY === 'number' &&
                  Math.abs(me.clientX - cx) <= 1.5 &&
                  Math.abs(me.clientY - cy) <= 1.5
                ) {
                  this.centerClicks += 1;
                }
              }
            }
          }
        } catch {
          // Isolate errors
        }
      };
      this.keydownListener = (ev: Event) => {
        try {
          this.keydownCount += 1;
          this.lastKeydownTs = Date.now();
          if (ev.isTrusted === false) {
            this.untrustedEvents += 1;
          }
        } catch {
          // Isolate errors
        }
      };
      this.inputListener = (ev: Event) => {
        try {
          const target = ev.target as HTMLElement | null;
          if (!target || typeof target.tagName !== 'string') return;
          const tag = target.tagName.toLowerCase();
          if (tag !== 'input' && tag !== 'textarea') return;
          if (tag === 'input') {
            const inputTypeAttr = (target.getAttribute('type') || 'text').toLowerCase();
            if (
              inputTypeAttr === 'checkbox' ||
              inputTypeAttr === 'radio' ||
              inputTypeAttr === 'file' ||
              inputTypeAttr === 'range'
            ) {
              return;
            }
          }
          const ie = ev as InputEvent;
          if (ev.isTrusted === false) {
            this.untrustedEvents += 1;
          }
          // Skip browser autofill replacement events
          if (ie.inputType === 'insertReplacementText') return;
          const now = Date.now();
          if (this.lastKeydownTs === 0 || now - this.lastKeydownTs > 2000) {
            this.zeroKeydownInputs += 1;
          }
        } catch {
          // Isolate errors
        }
      };
      document.addEventListener('pointermove', this.pointerMoveListener, { capture: true, passive: true });
      document.addEventListener('pointerdown', this.pointerDownListener, { capture: true, passive: true });
      document.addEventListener('click', this.clickListener, { capture: true, passive: true });
      document.addEventListener('keydown', this.keydownListener, { capture: true, passive: true });
      document.addEventListener('input', this.inputListener, { capture: true, passive: true });
    }

    // 1. CSP violation listener
    if (this.collectCsp) {
      this.cspListener = (ev: Event) => {
        try {
          const cspEv = ev as Event & {
            violatedDirective?: string;
            effectiveDirective?: string;
            blockedURI?: string;
            sourceFile?: string;
            lineNumber?: number;
            disposition?: string;
          };
          const directive = (cspEv.effectiveDirective || cspEv.violatedDirective || '').trim();
          const { host, path } = resolveHostFromAttr(cspEv.blockedURI || '');
          const sourceFile = cspEv.sourceFile ? sanitizeUrl(cspEv.sourceFile).path : '';
          const severity: SecuritySeverity =
            directive.startsWith('script-src') || directive.startsWith('object-src')
              ? 'high'
              : 'medium';
          this.emitSecuritySignal({
            eventName: '$sec_csp_violation',
            category: 'xss_csp',
            severity,
            targetHost: host,
            directive,
            title: `CSP violation (${directive || 'unknown'}) blocked ${host || cspEv.blockedURI || 'inline'}`,
            props: {
              violated_directive: cspEv.violatedDirective || '',
              effective_directive: directive,
              blocked_host: host,
              blocked_path: path,
              disposition: cspEv.disposition || 'enforce',
              source_file: sourceFile,
              line_no: Number(cspEv.lineNumber || 0),
            },
          });
        } catch {
          // Isolate listener errors
        }
      };
      document.addEventListener('securitypolicyviolation', this.cspListener);

      // Optional ReportingObserver fallback for buffered CSP violations
      const ROCtor = (globalThis as { ReportingObserver?: ReportingObserverCtor }).ReportingObserver;
      if (typeof ROCtor === 'function') {
        try {
          this.reportingObserver = new ROCtor(
            (reports) => {
              for (const rep of reports) {
                if (rep.type !== 'csp-violation' || !rep.body) continue;
                const directive = String(rep.body.effectiveDirective || rep.body.violatedDirective || '');
                const blockedUrl = String(rep.body.blockedURL || rep.body.blockedURI || '');
                const { host, path } = resolveHostFromAttr(blockedUrl);
                this.emitSecuritySignal({
                  eventName: '$sec_csp_violation',
                  category: 'xss_csp',
                  severity: directive.startsWith('script-src') ? 'high' : 'medium',
                  targetHost: host,
                  directive,
                  title: `CSP report (${directive || 'unknown'}) blocked ${host || 'inline'}`,
                  props: {
                    effective_directive: directive,
                    blocked_host: host,
                    blocked_path: path,
                    disposition: String(rep.body.disposition || 'enforce'),
                    source_file: rep.body.sourceFile ? sanitizeUrl(String(rep.body.sourceFile)).path : '',
                  },
                });
              }
            },
            { types: ['csp-violation'], buffered: true }
          );
          this.reportingObserver.observe();
        } catch {
          // ReportingObserver unsupported
        }
      }
    }

    // 2. SRI integrity failure detection
    if (this.collectSri) {
      this.sriErrorListener = (ev: Event) => {
        try {
          const target = ev.target as HTMLElement | null;
          if (!target || typeof target.tagName !== 'string') return;
          const tag = target.tagName.toLowerCase();
          if (tag !== 'script' && tag !== 'link') return;
          const integrity = target.getAttribute('integrity');
          if (!integrity) return;
          const rawSrc = tag === 'script' ? target.getAttribute('src') : target.getAttribute('href');
          const { host, path } = resolveHostFromAttr(rawSrc);
          this.emitSecuritySignal({
            eventName: '$sec_sri_failure',
            category: 'supply_chain',
            severity: 'critical',
            targetHost: host,
            anomalyKind: 'sri_mismatch',
            title: `SRI integrity check failed for <${tag}> ${host}${path}`,
            props: {
              resource_tag: tag,
              resource_host: host,
              resource_path: path,
              expected_integrity: truncateString(integrity, 128),
            },
          });
        } catch {
          // Isolate errors
        }
      };
      window.addEventListener('error', this.sriErrorListener, true);
    }

    // 3. Lightweight DOM mutation monitoring for unauthorized script/iframe/form injection
    //    AND AI browser-use Set-of-Mark (SoM) highlight overlay detection
    if ((this.collectDomTamper || this.collectBotSignals) && typeof MutationObserver !== 'undefined') {
      const inspectElement = (el: Element, isAttrMutation = false): void => {
        const tag = el.tagName?.toLowerCase();
        if (!tag) return;

        // AI browser-use / Vision Agent Set-of-Mark (SoM) highlight overlay detection
        if (this.collectBotSignals && !this.somSignalEmitted && !isAttrMutation) {
          const knownSom = isKnownSomOverlayElement(el);
          if (knownSom) {
            this.somSignalEmitted = true;
            this.emitSecuritySignal({
              eventName: '$sec_bot_signal',
              category: 'bot_automation',
              severity: 'medium',
              anomalyKind: 'browser_use_som_overlay',
              title: `AI browser-use highlight overlay detected (${knownSom})`,
              props: {
                signal_flags: 'browser_use_som_overlay',
                som_overlay_detected: true,
                overlay_hint: knownSom,
                bot_kinematics_score: 75,
                has_human_input: this.hasHumanInput,
              },
            });
          } else if (isHeuristicSomBadgeElement(el)) {
            const now = Date.now();
            this.somBurstTimestamps.push(now);
            const cutoff = now - SOM_BURST_WINDOW_MS;
            while (this.somBurstTimestamps.length > 0 && this.somBurstTimestamps[0] < cutoff) {
              this.somBurstTimestamps.shift();
            }
            if (this.somBurstTimestamps.length >= SOM_BURST_MIN_NODES) {
              const burstCount = this.somBurstTimestamps.length;
              this.somBurstTimestamps.length = 0;
              this.somSignalEmitted = true;
              this.emitSecuritySignal({
                eventName: '$sec_bot_signal',
                category: 'bot_automation',
                severity: 'medium',
                anomalyKind: 'browser_use_som_overlay',
                title: `Burst of ${burstCount} fixed high-z-index SoM overlay boxes injected`,
                props: {
                  signal_flags: 'browser_use_som_overlay,som_burst',
                  som_overlay_detected: true,
                  overlay_burst_count: burstCount,
                  bot_kinematics_score: 70,
                  has_human_input: this.hasHumanInput,
                },
              });
            }
          }
        }

        if (!this.collectDomTamper) return;
        if (tag === 'script') {
          const src = el.getAttribute('src');
          if (src) {
            const { host, path } = resolveHostFromAttr(src);
            if (host && !this.isScriptHostAllowed(host)) {
              const hasAllowlist = this.allowedScriptDomains.length > 0;
              this.emitSecuritySignal({
                eventName: '$sec_dom_tamper',
                category: 'supply_chain',
                severity: hasAllowlist ? 'high' : 'low',
                targetHost: host,
                anomalyKind: 'script_inject',
                title: hasAllowlist
                  ? `Unauthorized external <script> injected from ${host}`
                  : `Observed third-party <script> from ${host} (baseline discovery)`,
                props: {
                  tamper_kind: 'script_inject',
                  target_host: host,
                  target_path: path,
                  target_selector: buildSanitizedSelector(el),
                },
              });
            }
          } else {
            const inlineCode = (el.textContent || '').trim();
            if (inlineCode.length > 0 && /(?:document\.cookie|localStorage|sessionStorage|eval\(|Function\()/i.test(inlineCode)) {
              const isHighRiskInline = /(?:document\.cookie|eval\(|Function\()/i.test(inlineCode);
              const scriptHash = fnv1aHex(inlineCode.slice(0, 2048));
              this.emitSecuritySignal({
                eventName: '$sec_dom_tamper',
                category: 'supply_chain',
                severity: isHighRiskInline ? 'high' : 'medium',
                targetHost: '',
                anomalyKind: 'inline_script_inject',
                title: `Suspicious inline <script> accessing sensitive storage/eval (${scriptHash})`,
                props: {
                  tamper_kind: 'inline_script_inject',
                  script_hash: scriptHash,
                  script_bytes: inlineCode.length,
                  target_selector: buildSanitizedSelector(el),
                },
              });
            }
          }
        } else if (tag === 'iframe' || tag === 'object' || tag === 'embed') {
          if (el.hasAttribute('data-wujie-flag')) return;
          const src = el.getAttribute('src') || el.getAttribute('data');
          if (src) {
            const { host, path } = resolveHostFromAttr(src);
            if (host && !this.isScriptHostAllowed(host)) {
              const hasAllowlist = this.allowedScriptDomains.length > 0;
              this.emitSecuritySignal({
                eventName: '$sec_dom_tamper',
                category: 'supply_chain',
                severity: hasAllowlist ? 'high' : 'low',
                targetHost: host,
                anomalyKind: `${tag}_inject`,
                title: hasAllowlist
                  ? `Unauthorized <${tag}> injected targeting ${host}`
                  : `Observed third-party <${tag}> targeting ${host} (baseline discovery)`,
                props: {
                  tamper_kind: `${tag}_inject`,
                  target_host: host,
                  target_path: path,
                  target_selector: buildSanitizedSelector(el),
                },
              });
            }
          }
        } else if (tag === 'form') {
          const action = el.getAttribute('action');
          if (action) {
            const { host, path } = resolveHostFromAttr(action);
            if (host && !this.isConnectHostAllowed(host)) {
              const hasAllowlist = this.allowedConnectDomains.length > 0;
              const isCritical = hasAllowlist || isAttrMutation;
              this.emitSecuritySignal({
                eventName: '$sec_dom_tamper',
                category: 'supply_chain',
                severity: isCritical ? 'critical' : 'low',
                targetHost: host,
                anomalyKind: 'form_action_hijack',
                title: isCritical
                  ? `Form action hijacked to external host ${host}`
                  : `Observed cross-origin <form action> targeting ${host} (baseline discovery)`,
                props: {
                  tamper_kind: 'form_action_hijack',
                  target_host: host,
                  target_path: path,
                  target_selector: buildSanitizedSelector(el),
                },
              });
            }
          }
        }
      };

      const handleMutations = (records: MutationRecord[]): void => {
        try {
          for (const rec of records) {
            if (rec.type === 'attributes' && rec.target && rec.target.nodeType === 1) {
              inspectElement(rec.target as Element, true);
            } else if (rec.type === 'childList') {
              for (const node of Array.from(rec.addedNodes)) {
                if (node.nodeType !== 1) continue;
                const el = node as Element;
                inspectElement(el, false);
                if (el.childElementCount > 0 && typeof el.querySelectorAll === 'function') {
                  if (
                    this.collectBotSignals &&
                    !this.somSignalEmitted &&
                    el.childElementCount >= SOM_BURST_MIN_NODES
                  ) {
                    const kids = el.children;
                    for (let k = 0; k < Math.min(kids.length, SOM_BURST_MIN_NODES + 4); k++) {
                      inspectElement(kids[k], false);
                      if (this.somSignalEmitted) break;
                    }
                  }
                  if (this.collectDomTamper) {
                    const nested = el.querySelectorAll('script,iframe,object,embed,form[action]');
                    for (let i = 0; i < Math.min(nested.length, 16); i++) {
                      inspectElement(nested[i], false);
                    }
                  }
                }
              }
            }
          }
        } catch {
          // Isolate observer errors
        }
      };

      const observerOpts: MutationObserverInit = {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'action', 'data'],
      };
      if (document.documentElement) {
        this.mutationObserver = new MutationObserver(handleMutations);
        this.mutationObserver.observe(document.documentElement, observerOpts);
      }

      const shadowRoot =
        typeof this.interactionRoot === 'function' ? this.interactionRoot() : this.interactionRoot;
      if (shadowRoot && typeof (shadowRoot as Node).nodeType === 'number') {
        try {
          this.shadowMutationObserver = new MutationObserver(handleMutations);
          this.shadowMutationObserver.observe(shadowRoot as Node, observerOpts);
        } catch {
          // Ignore non-Node EventTargets
        }
      }
    }

    // 4. Sensitive-route outbound exfiltration & copy burst monitoring (zero extra monkey-patching)
    if (this.collectExfil) {
      this.copyListener = () => {
        try {
          const { path } = getCurrentHrefAndPath();
          if (!isRouteSensitive(path, this.sensitiveRoutes)) return;
          const now = Date.now();
          this.copyTimestamps.push(now);
          const cutoff = now - this.copyBurstWindowMs;
          while (this.copyTimestamps.length > 0 && this.copyTimestamps[0] < cutoff) {
            this.copyTimestamps.shift();
          }
          if (this.copyTimestamps.length >= this.copyBurstThreshold) {
            const count = this.copyTimestamps.length;
            this.copyTimestamps.length = 0;
            this.emitSecuritySignal({
              eventName: '$sec_exfil_suspect',
              category: 'data_exfil',
              severity: 'medium',
              anomalyKind: 'clipboard_burst',
              title: `High-frequency copy burst (${count} copies) on sensitive route ${path}`,
              props: {
                exfil_channel: 'clipboard_burst',
                copy_count: count,
                sensitive_page: true,
              },
            });
          }
        } catch {
          // Isolate errors
        }
      };
      document.addEventListener('copy', this.copyListener, { capture: true, passive: true });
    }

    // 5. Internal event bus subscription for sensitive-route exfil & stealth bot kinematics
    if (this.collectExfil || this.collectBotSignals) {
      this.unsubEvents = this.kernel.onEvent((ev) => {
        try {
          if (ev.event_type === '$pageview') {
            const p = String(ev.path || getCurrentHrefAndPath().path || '/');
            if (p && this.visitedPaths.size < 16) {
              this.visitedPaths.add(p);
            }
            return;
          }
          if (ev.event_type === '$pageleave' && this.collectBotSignals) {
            this.evaluateAndEmitBotKinematics({ triggerContext: 'pageleave', minScore: 55 });
            return;
          }
          if (ev.event_type === '$network' || (ev.event_type === 'custom' && ev.event_name === '$api_action')) {
            const { path } = getCurrentHrefAndPath();
            const apiRoute = String(ev.props?.api_route || ev.props?.api_path || '');
            const method = String(ev.props?.method || 'GET').toUpperCase();

            // Check stealth bot kinematics right when sensitive auth/SMS/write endpoints fire
            if (
              this.collectBotSignals &&
              (SENSITIVE_BOT_API_RE.test(apiRoute) ||
                SENSITIVE_BOT_API_RE.test(path) ||
                isRouteSensitive(path, this.sensitiveRoutes))
            ) {
              this.evaluateAndEmitBotKinematics({
                triggerContext: `${method} ${apiRoute || path}`,
                apiRoute,
                isSensitiveAction: true,
                minScore: 45,
              });
            }

            if (this.collectExfil) {
              if (!isRouteSensitive(path, this.sensitiveRoutes)) return;
              const rawTarget = String(ev.props?.api_url || '');
              if (!rawTarget) return;
              const { host } = resolveHostFromAttr(rawTarget);
              if (host && !this.isConnectHostAllowed(host)) {
                const hasAllowlist = this.allowedConnectDomains.length > 0;
                this.emitSecuritySignal({
                  eventName: '$sec_exfil_suspect',
                  category: 'data_exfil',
                  severity: hasAllowlist ? 'high' : 'low',
                  targetHost: host,
                  apiRoute,
                  anomalyKind: 'unexpected_outbound_host',
                  title: hasAllowlist
                    ? `Unexpected outbound request to ${host} from sensitive page ${path}`
                    : `Observed third-party outbound request to ${host} from sensitive page ${path}`,
                  props: {
                    exfil_channel: 'fetch_xhr',
                    target_host: host,
                    method,
                    sensitive_page: true,
                  },
                });
              }
            }
          }
        } catch {
          // Isolate event bus errors
        }
      });
    }
  }

  private evaluateAndEmitBotKinematics(opts: {
    triggerContext: string;
    apiRoute?: string;
    isSensitiveAction?: boolean;
    minScore: number;
  }): void {
    if (!this.collectBotSignals) return;
    const flags: string[] = [];
    let score = 0;

    if (this.somSignalEmitted) {
      flags.push('som_overlay');
      score += 55;
    }
    if (this.untrustedEvents > 0) {
      flags.push('untrusted_event');
      score += 25;
    }
    if (this.desktopClickCount >= 2 && this.pointerMoveCount === 0 && this.zeroMoveClicks >= 2) {
      flags.push('zero_move_clicks');
      score += 35;
    } else if (
      opts.isSensitiveAction &&
      this.desktopClickCount >= 1 &&
      this.pointerMoveCount === 0 &&
      this.zeroMoveClicks >= 1
    ) {
      flags.push('zero_move_click');
      score += 25;
    }
    if (this.desktopClickCount >= 2 && this.centerClicks >= 2 && this.centerClicks / this.desktopClickCount >= 0.8) {
      flags.push('center_clicks');
      score += 20;
    }
    if (this.zeroKeydownInputs >= 1 && this.keydownCount === 0) {
      flags.push('zero_keydown_input');
      score += 25;
    }
    if (this.instantClicks >= 2) {
      flags.push('instant_clicks');
      score += 15;
    }

    const pageDepth = Math.max(1, this.visitedPaths.size);
    // Only add direct-landing weight when corroborated by at least one kinematic anomaly
    if (score > 0 && opts.isSensitiveAction && pageDepth <= 1) {
      flags.push('direct_sensitive_landing');
      score += 10;
    }

    const clampedScore = Math.min(100, score);
    if (clampedScore < opts.minScore || clampedScore <= this.kinematicsEmittedScore) {
      return;
    }
    this.kinematicsEmittedScore = clampedScore;

    const severity: SecuritySeverity = clampedScore >= 70 ? 'high' : 'medium';
    this.emitSecuritySignal({
      eventName: '$sec_bot_signal',
      category: 'bot_automation',
      severity,
      apiRoute: opts.apiRoute,
      anomalyKind: 'bot_kinematics',
      title: `Automated interaction kinematics detected (${flags.join(', ')}) [score=${clampedScore}]`,
      props: {
        signal_flags: flags.join(','),
        bot_kinematics_score: clampedScore,
        trigger_context: truncateString(opts.triggerContext, 128),
        pointer_move_count: this.pointerMoveCount,
        desktop_click_count: this.desktopClickCount,
        zero_move_clicks: this.zeroMoveClicks,
        center_clicks: this.centerClicks,
        instant_clicks: this.instantClicks,
        untrusted_events: this.untrustedEvents,
        keydown_count: this.keydownCount,
        zero_keydown_inputs: this.zeroKeydownInputs,
        page_depth: pageDepth,
        time_on_page_ms: Math.max(0, Date.now() - this.sessionStartTs),
        som_overlay_detected: this.somSignalEmitted,
        has_human_input: this.hasHumanInput,
      },
    });
  }

  private runInitialIntegrityChecks(): void {
    this.checkPhishingAndFraming();
    if (this.collectBotSignals && !this.botSignalEmitted) {
      const flags = detectAutomationFlags();
      if (flags.length > 0) {
        this.botSignalEmitted = true;
        this.emitSecuritySignal({
          eventName: '$sec_bot_signal',
          category: 'bot_automation',
          severity: flags.includes('webdriver') || flags.includes('playwright') ? 'medium' : 'low',
          anomalyKind: flags[0],
          title: `Automated browser indicators detected (${flags.join(', ')})`,
          props: {
            signal_flags: flags.join(','),
            has_human_input: this.hasHumanInput,
          },
        });
      }
    }
  }

  private checkPhishingAndFraming(): void {
    if (!this.collectPhishing || typeof window === 'undefined') return;
    try {
      const currentHost = getCurrentHostname();
      if (this.allowedHosts.length > 0 && currentHost && !isHostAllowed(currentHost, this.allowedHosts)) {
        this.emitSecuritySignal({
          eventName: '$sec_phishing_host',
          category: 'phishing_clickjack',
          severity: 'critical',
          targetHost: currentHost,
          anomalyKind: 'unexpected_host',
          title: `Application loaded on unauthorized host ${currentHost} (possible AiTM phishing proxy)`,
          props: {
            anomaly_kind: 'unexpected_host',
            observed_host: currentHost,
          },
        });
      }

      // Clickjacking check: skip known Wujie/qiankun micro-frontend containers
      const winAny = window as unknown as Record<string, unknown>;
      const isKnownMfe = Boolean(winAny.__POWERED_BY_WUJIE__ || winAny.__POWERED_BY_QIANKUN__);
      if (!isKnownMfe && window.top && window.top !== window.self) {
        let ancestorHost = '';
        try {
          if (location.ancestorOrigins && location.ancestorOrigins.length > 0) {
            ancestorHost = normalizeSecurityHost(location.ancestorOrigins[0]);
          } else if (document.referrer) {
            ancestorHost = normalizeSecurityHost(document.referrer);
          }
        } catch {
          ancestorHost = '';
        }
        const allowed =
          this.allowedFrameAncestors.length > 0 &&
          ancestorHost &&
          isHostAllowed(ancestorHost, this.allowedFrameAncestors);
        if (!allowed && (this.allowedFrameAncestors.length > 0 || (ancestorHost && ancestorHost !== currentHost))) {
          const hasAllowlist = this.allowedFrameAncestors.length > 0;
          this.emitSecuritySignal({
            eventName: '$sec_phishing_host',
            category: 'phishing_clickjack',
            severity: hasAllowlist ? 'high' : 'low',
            targetHost: ancestorHost || 'cross_origin_frame',
            anomalyKind: 'unauthorized_frame',
            title: hasAllowlist
              ? `Page embedded in unauthorized iframe (${ancestorHost || 'cross-origin'})`
              : `Observed cross-origin iframe embedding (${ancestorHost || 'cross-origin'})`,
            props: {
              anomaly_kind: 'unauthorized_frame',
              ancestor_origin: ancestorHost || 'unknown',
            },
          });
        }
      }
    } catch {
      // Ignore cross-origin frame access errors
    }
  }
}
