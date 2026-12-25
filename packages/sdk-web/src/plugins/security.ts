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
  } catch {
    // Ignore restricted environments
  }
  return flags;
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
  private hasHumanInput = false;

  private cspListener: ((ev: Event) => void) | null = null;
  private sriErrorListener: ((ev: Event) => void) | null = null;
  private copyListener: (() => void) | null = null;
  private humanInputListener: (() => void) | null = null;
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

  onReset(): void {
    this.fpCounts.clear();
    this.copyTimestamps.length = 0;
    this.botSignalEmitted = false;
  }

  onSessionRotated(): void {
    this.fpCounts.clear();
    this.copyTimestamps.length = 0;
    this.botSignalEmitted = false;
  }

  teardown(): void {
    if (typeof document !== 'undefined') {
      if (this.cspListener) document.removeEventListener('securitypolicyviolation', this.cspListener);
      if (this.copyListener) document.removeEventListener('copy', this.copyListener, true);
      if (this.humanInputListener) {
        document.removeEventListener('pointerdown', this.humanInputListener, true);
        document.removeEventListener('keydown', this.humanInputListener, true);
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
    if (this.collectDomTamper && typeof MutationObserver !== 'undefined') {
      const inspectElement = (el: Element, isAttrMutation = false): void => {
        const tag = el.tagName?.toLowerCase();
        if (!tag) return;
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
                  const nested = el.querySelectorAll('script,iframe,object,embed,form[action]');
                  for (let i = 0; i < Math.min(nested.length, 16); i++) {
                    inspectElement(nested[i], false);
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

      this.unsubEvents = this.kernel.onEvent((ev) => {
        try {
          if (ev.event_type === '$network' || (ev.event_type === 'custom' && ev.event_name === '$api_action')) {
            const { path } = getCurrentHrefAndPath();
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
                apiRoute: String(ev.props?.api_route || ''),
                anomalyKind: 'unexpected_outbound_host',
                title: hasAllowlist
                  ? `Unexpected outbound request to ${host} from sensitive page ${path}`
                  : `Observed third-party outbound request to ${host} from sensitive page ${path}`,
                props: {
                  exfil_channel: 'fetch_xhr',
                  target_host: host,
                  method: String(ev.props?.method || 'GET'),
                  sensitive_page: true,
                },
              });
            }
          }
        } catch {
          // Isolate event bus errors
        }
      });
    }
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
