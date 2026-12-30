import { record } from 'rrweb';
import {
  isSecuritySeverity,
  meetsSecuritySeverity,
  type RawTelemetryEvent,
  type ReplayMode,
  type SecuritySeverity,
} from '@prooftrace/protocol';
import { compressGzipAsync } from '../transport.js';
import type {
  MicroFrontendRuntime,
  ReplayMaskInputFn,
  ReplayMaskInputOptions,
  ReplayMaskTextFn,
  ReplayMicroFrontendConfig,
  ReplayPluginConfig,
  ReplayRecordingStrategy,
  ReplayRuntimeStatus,
  TrackerKernel,
  TrackerPlugin,
} from '../types.js';
import {
  WUJIE_SANDBOX_IFRAME_SELECTOR,
  detectMicroFrontendEnvironment,
  isWujieShadowHostActive,
  mergeSelectors,
  type MicroFrontendEnvironment,
} from '../replay/microfrontend.js';
import { installHostReplayBridge } from '../replay/host-bridge.js';
import { createCrossRealmHostRecorder } from '../replay/cross-realm-recorder.js';

export interface RrwebEvent {
  type: number;
  data: unknown;
  timestamp: number;
  delay?: number;
}

interface SealedChunk {
  sessionId: string;
  tabId: string;
  startClientTs: number;
  endClientTs: number;
  hasFullSnapshot: boolean;
  hasUserInput: boolean;
  eventsCount: number;
  events: RrwebEvent[];
}

export type RrwebRecordFn = (options: {
  emit: (event: RrwebEvent, isCheckout?: boolean) => void;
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
}) => (() => void) | undefined;

const NATIVE_RECORDER_LOCK_KEY = '__PROOFTRACE_NATIVE_RECORDER_ACTIVE__';

const BOT_UA_RE =
  /bot|crawl|spider|slurp|headless|phantomjs|puppeteer|playwright|selenium|webdriver|lighthouse|pagespeed|gtmetrix|pingdom|uptimerobot|bytespider|ahrefs|semrush|mj12bot|dotbot|petalbot|bingpreview|facebookexternalhit|twitterbot|linkedinbot|whatsapp|telegrambot|slackbot|discordbot/i;

const STRONG_DOM_INTERACTION_EVENTS = [
  'pointerdown',
  'mousedown',
  'click',
  'keydown',
  'input',
  'change',
  'wheel',
  'scroll',
  'touchstart',
  'touchmove',
] as const;

const ACTIVATION_MOUSEMOVE_THRESHOLD = 3;
const MAX_PENDING_ACTIVATION_CHUNKS = 8;
const MAX_PENDING_ACTIVATION_EVENTS = 15_000;
const MAX_RING_CHUNKS = 20;
const MAX_RING_EVENTS = 25_000;
const PASSIVE_DELTA_COALESCE_MAX_EVENTS = 30;
const ERROR_TRIGGER_COOLDOWN_MS = 60_000;
const MAX_ERROR_TRIGGER_SIGNATURES = 64;
const KEYFRAME_RESYNC_COOLDOWN_MS = 10_000;

/**
 * Returns true when running inside a known crawler/bot or automated webdriver browser.
 */
export function isLikelyBotBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  try {
    if ((navigator as Navigator & { webdriver?: boolean }).webdriver === true) {
      return true;
    }
    const ua = navigator.userAgent || '';
    if (ua && BOT_UA_RE.test(ua)) {
      return true;
    }
  } catch {
    // Ignore restricted navigator environments
  }
  return false;
}

function hashSessionToUnit(sessionId: string): number {
  let h = 2166136261;
  for (let i = 0; i < sessionId.length; i++) {
    h ^= sessionId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 0xffffffff;
}

function classifyRrwebUserInput(event: RrwebEvent): 'strong' | 'mousemove' | 'none' {
  if (event.type !== 3 || !event.data || typeof event.data !== 'object') {
    return 'none';
  }
  const d = event.data as { source?: number; type?: number };
  const src = d.source;
  if (src === 1) return 'mousemove';
  if (src === 3 || src === 5 || src === 6 || src === 12) return 'strong';
  if (src === 2) {
    // Ignore programmatic Focus (5) / Blur (6) so autofocus or tab switches never look like engagement
    if (d.type === 5 || d.type === 6) return 'none';
    return 'strong';
  }
  return 'none';
}

function isDocumentHidden(doc?: Document | null): boolean {
  try {
    return Boolean(doc && doc.visibilityState === 'hidden');
  } catch {
    return false;
  }
}

/**
 * Visual Session Replay Plugin powered by rrweb with full micro-frontend support and
 * production noise-reduction guardrails:
 * - Recording modes:
 *   - 'always': continuous compressed chunk streaming
 *   - 'sample': deterministic hash sampling per session_id; when `sampleRate > 0` and
 *     `errorFallback` is enabled (default true), unsampled sessions automatically fall back
 *     to `on_error` 60s rolling ring-buffer standby so error sessions still capture video
 *   - 'on_error' (Buffer-until-Trigger): 60s rolling ring buffer preserving a FullSnapshot anchor,
 *     retroactively uploading prior 60s + next 30s on error / failed API / frustration / trigger event
 * - Per-session safety & noise-reduction guardrails:
 *   - Automatically skips bots/crawlers & webdriver sessions (`ignoreBots`, default true)
 *   - Automatically pauses when tab is hidden (`pauseOnHidden`, default true) or user is idle
 *     (`idlePauseMs`, default 60s); passive DOM mutations (e.g. carousels/polling) never reset idle
 *   - Suppresses blind periodic FullSnapshot checkouts when no meaningful user activity occurred
 *   - Defers `sample` uploads in memory until real user engagement / navigation / custom event / error
 *     (`requireActivation`, default true in `sample` mode) so instant bounces upload 0 bytes
 *   - Bounded active upload duration (`maxSessionDurationMs`, default 30min), chunk count
 *     (`maxSessionChunks`, default 200), and cumulative gzipped bytes (`maxSessionBytes`, default 10MB)
 *   - Guarantees every uploaded session starts with a valid FullSnapshot keyframe (no unplayable delta-only streams)
 * - Micro-frontend embedding strategies:
 *   - Wujie: prefers optional host bridge (`installHostReplayBridge()`), otherwise automatically
 *     falls back to zero-host-change cross-realm full-host DOM + ShadowRoot recording
 *   - qiankun: shares host bridge if present, otherwise guards against double-patching shared DOM
 *   - iframe (same-origin & cross-origin): supports `recordCrossOriginIframes` and full option passthrough
 *   - Wujie `alive` keep-alive: auto-pauses when `<wujie-app>` detaches/hides and resumes with a fresh keyframe
 */
export class ReplayPlugin implements TrackerPlugin {
  readonly name = 'replay';
  private kernel!: TrackerKernel;
  private mode: ReplayMode;
  private sampleRate: number;
  private errorFallback: boolean;
  private readonly chunkIntervalMs: number;
  private readonly checkoutEveryNms: number;
  private readonly bufferWindowMs: number;
  private readonly postTriggerMs: number;
  private readonly maxSessionDurationMs: number;
  private readonly maxSessionChunks: number;
  private readonly maxSessionBytes: number;
  private readonly pauseOnHidden: boolean;
  private readonly triggerEvents: Set<string>;
  private triggerOnFrustration: boolean;
  private triggerOnSecurity: boolean;
  private securityTriggerSeverity: SecuritySeverity;
  private readonly idlePauseMs: number;
  private readonly minEventsBetweenCheckouts: number;
  private readonly requireActivation?: boolean;
  private readonly minActivationDwellMs: number;
  private readonly ignoreBots: boolean;
  private readonly maskAllInputs: boolean;
  private readonly maskInputOptions?: ReplayMaskInputOptions;
  private readonly maskInputFn?: ReplayMaskInputFn;
  private readonly blockClass: string;
  private readonly blockSelector?: string;
  private readonly maskTextClass: string;
  private readonly maskTextSelector?: string;
  private readonly maskTextFn?: ReplayMaskTextFn;
  private readonly ignoreClass: string;
  private readonly ignoreSelector?: string;
  private readonly inlineStylesheet: boolean;
  private readonly collectFonts: boolean;
  private readonly recordCanvas: boolean;
  private readonly recordCrossOriginIframes: boolean;
  private readonly slimDOMOptions?: boolean | 'all' | Record<string, boolean>;
  private readonly errorHandler?: (error: unknown) => void | boolean;
  private readonly microFrontend: ReplayMicroFrontendConfig;
  private readonly exposeHostBridge: boolean;
  private readonly customRecorderFn?: RrwebRecordFn;

  private stopRecording: (() => void) | null = null;
  private takeSnapshotFn: ((isCheckout?: boolean) => void) | null = null;
  private uninstallExposedBridge: (() => void) | null = null;
  private releaseNativeLock: (() => void) | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private checkoutTimer: ReturnType<typeof setInterval> | null = null;
  private idleCheckTimer: ReturnType<typeof setInterval> | null = null;
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private unsubEventBus: (() => void) | null = null;
  private domCleanups: Array<() => void> = [];

  private detectedRuntime: MicroFrontendRuntime = 'standalone';
  private activeStrategy: ReplayRecordingStrategy = 'native';
  private env: MicroFrontendEnvironment | null = null;

  private manualPaused = false;
  private wujieHiddenPaused = false;
  private tabHiddenPaused = false;
  private idlePaused = false;
  private botSkipped = false;
  private awaitingKeyframeAfterResume = false;
  private currentChunkHasEnvMarker = false;

  private currentEvents: RrwebEvent[] = [];
  private currentHasFullSnapshot = false;
  private currentChunkHasUserInput = false;
  private currentChunkStartedAt = 0;
  private ringBuffer: SealedChunk[] = [];
  private pendingActivationChunks: SealedChunk[] = [];

  private nextUploadChunkIndex = 0;
  private uploadedChunks = 0;
  private uploadedBytes = 0;
  private capReached = false;
  private capReason: 'duration' | 'chunks' | 'bytes' | undefined = undefined;
  private hasCommittedFullSnapshot = false;
  private hasUploadedFullSnapshot = false;
  private isUploadingActive = false;
  private fallbackActive = false;
  private activated = false;
  private sessionHasActivatedSignal = false;
  private triggerActiveUntilTs = 0;
  private triggered = false;
  private lastMetaEvent: RrwebEvent | null = null;
  private sessionGeneration = 0;

  private lastUserActivityTs = 0;
  private lastMousemoveSignalTs = 0;
  private mousemoveSignals = 0;
  private eventsSinceLastSnapshot = 0;
  private userInputSinceLastSnapshot = 0;
  private activeRecordedMs = 0;
  private activeSegmentStartTs: number | null = null;
  private seenPageviewsCount = 0;
  private errorTriggerLastTs = new Map<string, number>();
  private lastKeyframeResyncTs = 0;

  private uploadChain: Promise<void> = Promise.resolve();

  constructor(config: ReplayPluginConfig = {}, recorderFn?: RrwebRecordFn) {
    this.mode = config.mode ?? 'on_error';
    this.sampleRate = this.clampSampleRate(config.sampleRate ?? 0.2);
    this.errorFallback = config.errorFallback !== false;
    this.chunkIntervalMs = config.chunkIntervalMs ?? 8_000;
    this.checkoutEveryNms = config.checkoutEveryNms ?? 60_000;
    this.bufferWindowMs = config.bufferWindowMs ?? 60_000;
    this.postTriggerMs = config.postTriggerMs ?? 30_000;
    this.maxSessionDurationMs = this.parseNonNegativeCap(config.maxSessionDurationMs, 30 * 60_000);
    this.maxSessionChunks = this.parseNonNegativeCap(config.maxSessionChunks, 200);
    this.maxSessionBytes = this.parseNonNegativeCap(config.maxSessionBytes, 10 * 1024 * 1024);
    this.pauseOnHidden = config.pauseOnHidden !== false;
    this.triggerEvents = new Set(config.triggerEvents ?? []);
    this.triggerOnFrustration = config.triggerOnFrustration !== false;
    this.triggerOnSecurity = config.triggerOnSecurity !== false;
    this.securityTriggerSeverity = config.securityTriggerSeverity ?? 'high';
    this.idlePauseMs = this.parseNonNegativeCap(config.idlePauseMs, 60_000);
    this.minEventsBetweenCheckouts = this.parseNonNegativeCap(config.minEventsBetweenCheckouts, 15);
    this.requireActivation = config.requireActivation;
    this.minActivationDwellMs = this.parseNonNegativeCap(config.minActivationDwellMs, 0);
    this.ignoreBots = config.ignoreBots !== false;

    const hasMaskInputOptions = config.maskInputOptions !== undefined;
    this.maskAllInputs = config.maskAllInputs ?? !hasMaskInputOptions;
    this.maskInputOptions = hasMaskInputOptions
      ? { password: true, ...config.maskInputOptions }
      : undefined;
    this.maskInputFn = config.maskInputFn;
    this.blockClass = config.blockClass ?? 'rr-block';
    this.blockSelector = config.blockSelector;
    this.maskTextClass = config.maskTextClass ?? 'rr-mask';
    this.maskTextSelector = config.maskTextSelector;
    this.maskTextFn = config.maskTextFn;
    this.ignoreClass = config.ignoreClass ?? 'rr-ignore';
    this.ignoreSelector = config.ignoreSelector;
    this.inlineStylesheet = config.inlineStylesheet ?? true;
    this.collectFonts = config.collectFonts ?? false;
    this.recordCanvas = config.recordCanvas ?? false;
    this.recordCrossOriginIframes = config.recordCrossOriginIframes ?? false;
    this.slimDOMOptions = config.slimDOMOptions;
    this.errorHandler = config.errorHandler;
    this.microFrontend = config.microFrontend ?? {};
    this.exposeHostBridge = config.exposeHostBridge ?? false;
    this.customRecorderFn = recorderFn;
  }

  setup(kernel: TrackerKernel): void {
    this.kernel = kernel;
    this.startMode();
  }

  private clampSampleRate(rate: number): number {
    if (!Number.isFinite(rate)) return 0.2;
    return Math.max(0, Math.min(1, rate));
  }

  private parseNonNegativeCap(raw: number | undefined, fallback: number): number {
    if (raw === undefined) return fallback;
    if (!Number.isFinite(raw)) return fallback;
    return Math.max(0, Math.floor(raw));
  }

  private isRingBufferMode(): boolean {
    return this.mode === 'on_error' || (this.mode === 'sample' && this.fallbackActive);
  }

  private isActivationRequired(): boolean {
    if (this.requireActivation !== undefined) return this.requireActivation;
    return this.mode === 'sample';
  }

  private isSessionSampled(rate: number): boolean {
    if (rate >= 1) return true;
    if (rate <= 0) return false;
    return hashSessionToUnit(this.kernel.getSessionId()) < rate;
  }

  private getEffectiveSampleRate(): number {
    if (this.mode === 'always') return 1;
    if (this.mode === 'off') return 0;
    return this.sampleRate;
  }

  setMode(newMode: ReplayMode, newSampleRate?: number): void {
    this.setConfig({ mode: newMode, sampleRate: newSampleRate });
  }

  setConfig(next: {
    mode?: ReplayMode;
    sampleRate?: number;
    errorFallback?: boolean;
    triggerOnFrustration?: boolean;
    triggerOnSecurity?: boolean;
    securityTriggerSeverity?: SecuritySeverity;
  }): void {
    if (typeof next.triggerOnFrustration === 'boolean') {
      this.triggerOnFrustration = next.triggerOnFrustration;
    }
    if (typeof next.triggerOnSecurity === 'boolean') {
      this.triggerOnSecurity = next.triggerOnSecurity;
    }
    if (next.securityTriggerSeverity && isSecuritySeverity(next.securityTriggerSeverity)) {
      this.securityTriggerSeverity = next.securityTriggerSeverity;
    }
    const nextErrorFallback =
      typeof next.errorFallback === 'boolean' ? next.errorFallback : this.errorFallback;
    const nextMode = next.mode ?? this.mode;
    const nextSampleRate =
      next.sampleRate !== undefined
        ? this.clampSampleRate(next.sampleRate)
        : nextMode === 'always'
          ? 1
          : this.sampleRate;

    if (!this.kernel) {
      this.mode = nextMode;
      this.sampleRate = nextSampleRate;
      this.errorFallback = nextErrorFallback;
      return;
    }

    // No-op when effective recording state does not change (safe for repeated remote-config syncs)
    if (nextMode === this.mode) {
      if (nextMode !== 'sample') {
        if (nextSampleRate !== this.sampleRate || nextErrorFallback !== this.errorFallback) {
          this.sampleRate = nextSampleRate;
          this.errorFallback = nextErrorFallback;
          this.publishStatus();
        }
        return;
      }
      if (nextSampleRate === this.sampleRate && nextErrorFallback === this.errorFallback) {
        return;
      }
      const wasContinuous =
        this.isUploadingActive && !this.fallbackActive && Boolean(this.stopRecording);
      const willBeContinuous =
        !this.capReached && nextSampleRate > 0 && this.isSessionSampled(nextSampleRate);
      const wasFallback = this.fallbackActive && Boolean(this.stopRecording);
      const willBeFallback =
        !this.capReached && nextSampleRate > 0 && !willBeContinuous && nextErrorFallback;
      this.sampleRate = nextSampleRate;
      this.errorFallback = nextErrorFallback;
      if (wasContinuous === willBeContinuous && wasFallback === willBeFallback) {
        this.publishStatus();
        return;
      }
    } else if (
      !this.capReached &&
      this.isUploadingActive &&
      !this.fallbackActive &&
      Boolean(this.stopRecording) &&
      ((this.mode === 'always' &&
        nextMode === 'sample' &&
        nextSampleRate > 0 &&
        this.isSessionSampled(nextSampleRate)) ||
        (this.mode === 'sample' && nextMode === 'always'))
    ) {
      // Transitioning between continuous streaming states without dropping active capture
      this.mode = nextMode;
      this.sampleRate = nextMode === 'always' ? 1 : nextSampleRate;
      this.errorFallback = nextErrorFallback;
      if (!this.activated && (!this.isActivationRequired() || this.sessionHasActivatedSignal)) {
        this.activateRecording();
      } else {
        this.publishStatus();
      }
      return;
    }

    this.teardown();
    this.mode = nextMode;
    this.sampleRate = nextSampleRate;
    this.errorFallback = nextErrorFallback;
    this.resetInternalBuffers(false);
    this.startMode();
  }

  private resetInternalBuffers(resetSessionCounters: boolean): void {
    this.ringBuffer = [];
    this.pendingActivationChunks = [];
    this.currentEvents = [];
    this.currentHasFullSnapshot = false;
    this.currentChunkHasUserInput = false;
    this.currentChunkHasEnvMarker = false;
    this.currentChunkStartedAt = 0;
    this.fallbackActive = false;
    this.triggered = false;
    this.triggerActiveUntilTs = 0;
    this.manualPaused = false;
    this.wujieHiddenPaused = false;
    this.tabHiddenPaused = false;
    this.idlePaused = false;
    this.botSkipped = false;
    this.awaitingKeyframeAfterResume = false;
    this.currentChunkHasEnvMarker = false;
    this.eventsSinceLastSnapshot = 0;
    this.userInputSinceLastSnapshot = 0;
    this.mousemoveSignals = 0;
    this.lastMousemoveSignalTs = 0;
    this.activeSegmentStartTs = null;
    this.errorTriggerLastTs.clear();
    this.lastKeyframeResyncTs = 0;
    if (resetSessionCounters) {
      this.nextUploadChunkIndex = 0;
      this.uploadedChunks = 0;
      this.uploadedBytes = 0;
      this.capReached = false;
      this.capReason = undefined;
      this.hasCommittedFullSnapshot = false;
      this.hasUploadedFullSnapshot = false;
      this.activeRecordedMs = 0;
      this.sessionHasActivatedSignal = false;
      this.seenPageviewsCount = 0;
    }
  }

  /**
   * Manually pauses replay recording (e.g. inside a Wujie `deactivated` keep-alive hook).
   * Seals any pending chunk cleanly and suppresses incoming host frames until `resume()` is called.
   */
  pause(): void {
    if (this.manualPaused) return;
    this.pauseActiveClock(Date.now());
    this.manualPaused = true;
    this.awaitingKeyframeAfterResume = this.takeSnapshotFn !== null;
    void this.sealAndProcessCurrentChunk(false, true);
    this.publishStatus();
  }

  /**
   * Resumes replay recording after `pause()` and immediately emits a fresh Meta + FullSnapshot
   * checkout keyframe so playback stays consistent across the paused gap.
   */
  resume(): void {
    if (!this.manualPaused) return;
    const now = Date.now();
    this.manualPaused = false;
    this.lastUserActivityTs = now;
    if (!this.isPaused()) {
      if (this.kernel?.ensureFreshSession?.(now)) return;
      this.activeSegmentStartTs = now;
      this.publishStatus();
      if (this.stopRecording) {
        this.takeFullSnapshot(true);
      }
      return;
    }
    this.publishStatus();
  }

  /**
   * Triggers retroactive ring-buffer upload when the ingest gateway returns a Piggyback
   * `security_directive.force_replay` instruction.
   */
  triggerSecurityReplay(): void {
    if (this.capReached || !this.stopRecording) return;
    this.recordUserActivity('telemetry', Date.now());
    if (this.isRingBufferMode()) {
      void this.triggerRetroactiveFlush();
    } else if (!this.activated) {
      this.activateRecording();
    }
  }

  /**
   * Triggers an immediate rrweb checkout FullSnapshot if recording is active.
   */
  takeFullSnapshot(isCheckout = true): void {
    if (!this.stopRecording || this.isPaused()) return;
    try {
      this.takeSnapshotFn?.(isCheckout);
    } catch (err) {
      this.kernel?.emitDebug('takeFullSnapshot failed', err);
    }
  }

  private isPaused(): boolean {
    return (
      this.manualPaused ||
      this.wujieHiddenPaused ||
      this.tabHiddenPaused ||
      this.idlePaused ||
      this.capReached
    );
  }

  private getPauseReason(): ReplayRuntimeStatus['pauseReason'] {
    if (this.botSkipped) return 'bot';
    if (this.capReached) return 'session_cap';
    if (this.manualPaused) return 'manual';
    if (this.wujieHiddenPaused) return 'wujie_hidden';
    if (this.tabHiddenPaused) return 'hidden';
    if (this.idlePaused) return 'idle';
    return undefined;
  }

  private pauseActiveClock(endTs: number): void {
    if (this.activeSegmentStartTs === null) return;
    this.activeRecordedMs += Math.max(0, endTs - this.activeSegmentStartTs);
    this.activeSegmentStartTs = null;
  }

  private getActiveRecordedMs(now = Date.now()): number {
    let total = this.activeRecordedMs;
    if (this.activeSegmentStartTs !== null) {
      total += Math.max(0, now - this.activeSegmentStartTs);
    }
    return total;
  }

  private startMode(): void {
    if (this.mode === 'off' || this.capReached) {
      this.isUploadingActive = false;
      this.fallbackActive = false;
      this.activated = false;
      this.publishStatus();
      return;
    }

    if (this.ignoreBots && isLikelyBotBrowser()) {
      this.botSkipped = true;
      this.isUploadingActive = false;
      this.fallbackActive = false;
      this.activated = false;
      this.kernel.emitDebug('Skipping session replay for bot/automated browser');
      this.publishStatus();
      return;
    }

    if (this.mode === 'sample') {
      if (this.sampleRate <= 0) {
        this.isUploadingActive = false;
        this.fallbackActive = false;
        this.activated = false;
        this.publishStatus();
        return;
      }
      const sampled = this.isSessionSampled(this.sampleRate);
      if (sampled) {
        this.isUploadingActive = true;
        this.fallbackActive = false;
        this.activated = !this.isActivationRequired() || this.sessionHasActivatedSignal;
      } else if (this.errorFallback) {
        // Hybrid fallback: unsampled sessions stay in zero-bandwidth 60s ring-buffer standby
        // and retroactively upload only when an error / failed API / frustration occurs.
        this.isUploadingActive = false;
        this.fallbackActive = true;
        this.activated = false;
      } else {
        this.isUploadingActive = false;
        this.fallbackActive = false;
        this.activated = false;
        this.publishStatus();
        return;
      }
    } else if (this.mode === 'always') {
      this.isUploadingActive = true;
      this.fallbackActive = false;
      this.activated = !this.isActivationRequired() || this.sessionHasActivatedSignal;
    } else if (this.mode === 'on_error') {
      this.isUploadingActive = false;
      this.fallbackActive = false;
      this.activated = false;
    }

    const now = Date.now();
    this.lastUserActivityTs = now;

    // Subscribe to structured telemetry events in ALL active modes:
    // - on_error & sample errorFallback: triggers retroactive ring-buffer flush
    // - always/sample: activates deferred upload on errors, frustration, custom events, subviews, or 2nd+ pageview
    this.unsubEventBus = this.kernel.onEvent((ev) => {
      if (this.capReached) return;
      if (ev.event_type === '$pageview') {
        this.seenPageviewsCount += 1;
      }

      const secSeverityRaw = ev.event_type === '$security' ? ev.props?.sec_severity : undefined;
      const isSecurityTrigger =
        this.triggerOnSecurity &&
        ev.event_type === '$security' &&
        isSecuritySeverity(secSeverityRaw) &&
        meetsSecuritySeverity(secSeverityRaw, this.securityTriggerSeverity);

      const isNetworkErrorTrigger =
        ev.event_type === '$network' &&
        (ev.http_status === 0 ||
          (ev.http_status ?? 0) >= 400 ||
          ev.event_name === '$api_biz_error');

      const isErrorTrigger =
        ev.event_type === '$error' ||
        isSecurityTrigger ||
        (this.triggerOnFrustration && ev.event_type === '$frustration') ||
        isNetworkErrorTrigger ||
        (ev.event_type === 'custom' && this.triggerEvents.has(ev.event_name));

      const now = Date.now();

      if (this.isRingBufferMode() && isErrorTrigger) {
        if (isNetworkErrorTrigger) {
          // Background polling / network timeouts must NEVER wake up an idle/hidden tab
          // or infinitely extend post-trigger recording for the same failing endpoint.
          if (this.isPaused()) return;
          if (this.shouldSuppressErrorTrigger(ev, now)) return;
          void this.triggerRetroactiveFlush();
          return;
        }
        if (ev.event_type === '$error' && this.isPaused()) {
          if (this.ringBuffer.length > 0 && !this.shouldSuppressErrorTrigger(ev, now)) {
            void this.triggerRetroactiveFlush();
          }
          return;
        }
        this.recordUserActivity('telemetry', now);
        void this.triggerRetroactiveFlush();
        return;
      }

      // Passive network or JS errors in always/sample mode must NOT reset idle timer or wake up
      // idlePaused (prevents failing background polling loops from keeping idle tabs recording forever).
      // Only activate deferred sample recording when the tab is currently active (not paused).
      if (isNetworkErrorTrigger || ev.event_type === '$error') {
        if (!this.isPaused() && this.isUploadingActive && !this.activated) {
          this.sessionHasActivatedSignal = true;
          this.activateRecording();
        }
        return;
      }

      const isMeaningfulEngagementEvent =
        isSecurityTrigger ||
        (this.triggerOnFrustration && ev.event_type === '$frustration') ||
        ev.event_type === 'custom' ||
        ev.event_type === '$subview' ||
        (ev.event_type === '$pageview' && this.seenPageviewsCount >= 2);

      if (isMeaningfulEngagementEvent) {
        this.recordUserActivity('telemetry', now);
      }
    });

    const checkoutMs =
      this.checkoutEveryNms > 0
        ? this.isRingBufferMode()
          ? Math.min(this.checkoutEveryNms, Math.max(15_000, Math.floor(this.bufferWindowMs / 2)))
          : this.checkoutEveryNms
        : 0;

    // Check initial page visibility before starting recorder so background-opened tabs never upload
    if (
      this.pauseOnHidden &&
      typeof document !== 'undefined' &&
      isDocumentHidden(document)
    ) {
      this.tabHiddenPaused = true;
    }

    try {
      this.startRecorderWithStrategy(checkoutMs);
    } catch (err) {
      this.kernel.emitDebug('rrweb failed to initialize', err);
      this.publishStatus();
      return;
    }

    if (this.tabHiddenPaused || this.wujieHiddenPaused) {
      this.awaitingKeyframeAfterResume = this.takeSnapshotFn !== null;
    } else if (this.stopRecording) {
      this.activeSegmentStartTs = now;
    }

    this.attachVisibilityAndInteractionListeners();

    this.flushTimer = setInterval(() => {
      this.handleFlushIntervalTick();
    }, this.chunkIntervalMs);

    // Smart checkout timer controlled by ReplayPlugin (never fires while paused or unchanged!)
    if (checkoutMs > 0 && this.takeSnapshotFn !== null) {
      this.checkoutTimer = setInterval(() => {
        this.handleSmartCheckoutTick();
      }, checkoutMs);
    }

    // Periodic idle & session-cap monitor
    if (this.idlePauseMs > 0 || this.maxSessionDurationMs > 0 || this.minActivationDwellMs > 0) {
      const checkInterval =
        this.idlePauseMs > 0
          ? Math.min(5_000, Math.max(250, Math.floor(this.idlePauseMs / 4)))
          : 5_000;
      this.idleCheckTimer = setInterval(() => {
        this.handleIdleAndCapTick();
      }, checkInterval);
    }

    this.startWujieLivenessWatcher();
    this.publishStatus();
  }

  private attachVisibilityAndInteractionListeners(): void {
    const docs = new Set<Document>();
    if (typeof document !== 'undefined') docs.add(document);
    if (this.env?.hostDocument) docs.add(this.env.hostDocument);

    if (this.pauseOnHidden) {
      for (const doc of docs) {
        const onVisChange = () => this.handleVisibilityChange(doc);
        doc.addEventListener('visibilitychange', onVisChange);
        this.domCleanups.push(() => doc.removeEventListener('visibilitychange', onVisChange));
      }
    }

    const targets = new Set<EventTarget>();
    for (const doc of docs) targets.add(doc);
    if (this.env?.shadowRoot) targets.add(this.env.shadowRoot);

    const onStrong = () => this.recordUserActivity('strong', Date.now());
    const onMouseMove = () => {
      const now = Date.now();
      if (now - this.lastMousemoveSignalTs < 500) return;
      this.lastMousemoveSignalTs = now;
      this.recordUserActivity('mousemove', now);
    };

    for (const target of targets) {
      for (const evName of STRONG_DOM_INTERACTION_EVENTS) {
        target.addEventListener(evName, onStrong, { passive: true, capture: true });
        this.domCleanups.push(() =>
          target.removeEventListener(evName, onStrong, { capture: true })
        );
      }
      target.addEventListener('mousemove', onMouseMove, { passive: true, capture: true });
      this.domCleanups.push(() =>
        target.removeEventListener('mousemove', onMouseMove, { capture: true })
      );
    }
  }

  private handleVisibilityChange(doc: Document): void {
    const now = Date.now();
    if (isDocumentHidden(doc)) {
      if (this.tabHiddenPaused) return;
      this.pauseActiveClock(now);
      const shouldBeaconFlush = this.isUploadingActive && this.activated && !this.capReached;
      if (shouldBeaconFlush) {
        void this.sealAndProcessCurrentChunk(true, true);
      } else if (this.isRingBufferMode() || (this.isUploadingActive && !this.activated)) {
        // Preserve pre-hidden buffer in memory without uploading
        void this.sealAndProcessCurrentChunk(false, true);
      }
      this.tabHiddenPaused = true;
      this.awaitingKeyframeAfterResume = this.takeSnapshotFn !== null;
      this.publishStatus();
    } else {
      if (!this.tabHiddenPaused) return;
      if (this.kernel?.ensureFreshSession?.(now)) return;
      this.tabHiddenPaused = false;
      this.lastUserActivityTs = now;
      if (!this.isPaused() && this.stopRecording) {
        if (this.isUploadingActive && !this.activated && this.takeSnapshotFn) {
          // Discard stale pre-activation snapshot from before tab hide so replay begins cleanly at engagement
          this.pendingActivationChunks = [];
          this.currentEvents = [];
          this.currentHasFullSnapshot = false;
          this.currentChunkHasUserInput = false;
          this.currentChunkStartedAt = 0;
        }
        this.activeSegmentStartTs = now;
        this.publishStatus();
        this.takeFullSnapshot(true);
      } else {
        this.publishStatus();
      }
    }
  }

  private recordUserActivity(kind: 'strong' | 'mousemove' | 'telemetry', now: number): void {
    if (this.capReached || this.botSkipped || !this.stopRecording) return;
    this.lastUserActivityTs = now;

    if (kind === 'strong') {
      this.userInputSinceLastSnapshot += 1;
      this.currentChunkHasUserInput = true;
      this.sessionHasActivatedSignal = true;
    } else if (kind === 'mousemove') {
      this.mousemoveSignals += 1;
      this.userInputSinceLastSnapshot += 1;
      this.currentChunkHasUserInput = true;
      if (this.mousemoveSignals >= ACTIVATION_MOUSEMOVE_THRESHOLD) {
        this.sessionHasActivatedSignal = true;
      }
    } else if (kind === 'telemetry') {
      this.sessionHasActivatedSignal = true;
    }

    // Wake up seamlessly if paused only due to idle timeout
    if (
      this.idlePaused &&
      !this.manualPaused &&
      !this.tabHiddenPaused &&
      !this.wujieHiddenPaused &&
      !this.capReached
    ) {
      if (this.kernel?.ensureFreshSession?.(now)) {
        // Session rotated after >30m idle; onSessionRotated() restarted ReplayPlugin cleanly
        return;
      }
      if (this.isUploadingActive && !this.activated && this.takeSnapshotFn) {
        // Discard stale pre-activation snapshot from before idle pause so replay starts cleanly upon real engagement
        this.pendingActivationChunks = [];
        this.currentEvents = [];
        this.currentHasFullSnapshot = false;
        this.currentChunkHasUserInput = false;
        this.currentChunkStartedAt = 0;
      }
      this.idlePaused = false;
      this.activeSegmentStartTs = now;
      this.awaitingKeyframeAfterResume = this.takeSnapshotFn !== null;
      this.publishStatus();
      this.takeFullSnapshot(true);
    }

    // Activate deferred continuous recording once engagement threshold is met
    if (this.isUploadingActive && !this.activated && this.sessionHasActivatedSignal) {
      this.activateRecording();
    }
  }

  private getErrorTriggerSignature(ev: RawTelemetryEvent): string {
    const method = typeof ev.props?.method === 'string' ? ev.props.method : '';
    const route =
      (typeof ev.props?.api_route === 'string' && ev.props.api_route) ||
      (typeof ev.props?.api_path === 'string' && ev.props.api_path) ||
      ev.error_fingerprint ||
      ev.error_message ||
      ev.event_name;
    const status = ev.http_status ?? 0;
    return `${ev.event_type}:${method}:${route}:${status}`;
  }

  private shouldSuppressErrorTrigger(ev: RawTelemetryEvent, now: number): boolean {
    const sig = this.getErrorTriggerSignature(ev);
    const prevTs = this.errorTriggerLastTs.get(sig);
    if (prevTs !== undefined && now - prevTs < ERROR_TRIGGER_COOLDOWN_MS) {
      return true;
    }
    if (this.errorTriggerLastTs.size >= MAX_ERROR_TRIGGER_SIGNATURES) {
      for (const [k, ts] of this.errorTriggerLastTs.entries()) {
        if (now - ts >= ERROR_TRIGGER_COOLDOWN_MS) {
          this.errorTriggerLastTs.delete(k);
        }
      }
      if (this.errorTriggerLastTs.size >= MAX_ERROR_TRIGGER_SIGNATURES) {
        const oldestKey = this.errorTriggerLastTs.keys().next().value;
        if (oldestKey !== undefined) {
          this.errorTriggerLastTs.delete(oldestKey);
        }
      }
    }
    this.errorTriggerLastTs.set(sig, now);
    return false;
  }

  private handleFlushIntervalTick(): void {
    if (
      this.isRingBufferMode() &&
      this.isUploadingActive &&
      Date.now() > this.triggerActiveUntilTs
    ) {
      // Post-trigger recording window expired; return promptly to rolling ring buffer standby
      this.isUploadingActive = false;
      this.triggered = false;
      this.activated = false;
      if (this.currentEvents.length > 0 && !this.isPaused()) {
        void this.sealAndProcessCurrentChunk(false, false);
      } else {
        this.publishStatus();
      }
      return;
    }

    if (this.currentEvents.length === 0 || this.isPaused()) return;

    // Coalesce passive-only delta bursts (e.g. timers/spinners/carousels with 0 user input)
    if (
      this.isUploadingActive &&
      this.activated &&
      !this.currentHasFullSnapshot &&
      !this.currentChunkHasUserInput &&
      this.currentEvents.length <= PASSIVE_DELTA_COALESCE_MAX_EVENTS
    ) {
      const ageMs = Date.now() - this.currentChunkStartedAt;
      const coalesceWindowMs = Math.max(this.chunkIntervalMs, this.chunkIntervalMs * 3 - 500);
      if (ageMs < coalesceWindowMs) {
        return;
      }
    }

    void this.sealAndProcessCurrentChunk(false, false);
  }

  private handleSmartCheckoutTick(): void {
    if (this.isPaused() || !this.stopRecording) return;

    if (this.isRingBufferMode() && !this.isUploadingActive) {
      // Ring-buffer mode: only advance keyframe if at least 1 event occurred since the prior snapshot
      if (this.eventsSinceLastSnapshot > 0) {
        this.takeFullSnapshot(true);
      }
      return;
    }

    // Continuous streaming (always / sample / post-trigger): only emit periodic FullSnapshot
    // when meaningful incremental events + real user interaction occurred since the previous snapshot!
    if (
      this.eventsSinceLastSnapshot >= this.minEventsBetweenCheckouts &&
      this.userInputSinceLastSnapshot > 0
    ) {
      this.takeFullSnapshot(true);
    }
  }

  private handleIdleAndCapTick(): void {
    if (this.capReached || !this.stopRecording) return;
    const now = Date.now();

    if (this.maxSessionDurationMs > 0 && this.getActiveRecordedMs(now) >= this.maxSessionDurationMs) {
      this.enforceSessionCap('duration', now);
      return;
    }

    if (
      this.isUploadingActive &&
      !this.activated &&
      !this.isPaused() &&
      this.minActivationDwellMs > 0 &&
      this.getActiveRecordedMs(now) >= this.minActivationDwellMs
    ) {
      this.sessionHasActivatedSignal = true;
      this.activateRecording();
    }

    if (
      !this.isPaused() &&
      this.idlePauseMs > 0 &&
      now - this.lastUserActivityTs >= this.idlePauseMs
    ) {
      const effectiveEnd = Math.min(now, this.lastUserActivityTs + this.idlePauseMs);
      this.pauseActiveClock(effectiveEnd);

      // If trailing buffer only contains passive DOM mutations with zero user input and we already
      // uploaded a FullSnapshot, drop that trailing idle noise instead of uploading a useless chunk.
      if (
        this.isUploadingActive &&
        this.activated &&
        this.hasCommittedFullSnapshot &&
        !this.currentHasFullSnapshot &&
        !this.currentChunkHasUserInput
      ) {
        this.currentEvents = [];
        this.currentChunkStartedAt = 0;
      } else {
        void this.sealAndProcessCurrentChunk(false, true);
      }

      this.idlePaused = true;
      this.awaitingKeyframeAfterResume = this.takeSnapshotFn !== null;
      this.publishStatus();
    }
  }

  private enforceSessionCap(reason: 'duration' | 'chunks' | 'bytes', now = Date.now()): void {
    if (this.capReached) return;
    this.pauseActiveClock(now);
    this.capReached = true;
    this.capReason = reason;
    this.isUploadingActive = false;
    this.fallbackActive = false;
    this.triggered = false;
    this.currentEvents = [];
    this.currentHasFullSnapshot = false;
    this.currentChunkHasUserInput = false;
    this.currentChunkHasEnvMarker = false;
    this.currentChunkStartedAt = 0;
    this.ringBuffer = [];
    this.pendingActivationChunks = [];
    this.teardown();
    this.kernel?.emitDebug(
      `Replay per-session cap reached (${reason}); stopping recording until next session`,
      {
        uploadedChunks: this.uploadedChunks,
        uploadedBytes: this.uploadedBytes,
      }
    );
    this.publishStatus();
  }

  private checkSessionCapBeforeUpload(nextChunkBytes = 0): 'duration' | 'chunks' | 'bytes' | null {
    if (this.capReached) return this.capReason ?? 'chunks';
    if (this.maxSessionChunks > 0 && this.uploadedChunks >= this.maxSessionChunks) {
      return 'chunks';
    }
    if (
      this.maxSessionBytes > 0 &&
      (this.uploadedBytes >= this.maxSessionBytes ||
        (this.uploadedChunks > 0 && this.uploadedBytes + nextChunkBytes > this.maxSessionBytes))
    ) {
      return 'bytes';
    }
    if (this.maxSessionDurationMs > 0 && this.getActiveRecordedMs() >= this.maxSessionDurationMs) {
      return 'duration';
    }
    return null;
  }

  private activateRecording(): void {
    if (this.activated || !this.isUploadingActive || this.capReached) return;
    this.activated = true;
    this.publishStatus();

    const generation = this.sessionGeneration;
    const queued = this.pendingActivationChunks.splice(0, this.pendingActivationChunks.length);
    for (const chunk of queued) {
      this.commitChunkForUpload(chunk, generation, false, false);
    }
  }

  private startRecorderWithStrategy(checkoutMs: number): void {
    const safeErrorHandler = (err: unknown): boolean | void => {
      if (this.errorHandler) {
        return this.errorHandler(err);
      }
      this.kernel.emitDebug('rrweb internal error', err);
      return true;
    };

    const emit = (event: RrwebEvent, isCheckout?: boolean) =>
      this.handleRrwebEvent(event, Boolean(isCheckout));

    // 1. Explicit custom recorderFn (unit tests / custom wrapper)
    if (this.customRecorderFn) {
      this.detectedRuntime = detectMicroFrontendEnvironment().runtime;
      this.activeStrategy = 'custom';
      const stop = this.customRecorderFn({
        emit,
        checkoutEveryNms: checkoutMs,
        maskAllInputs: this.maskAllInputs,
        maskInputOptions: this.maskInputOptions,
        maskInputFn: this.maskInputFn,
        blockClass: this.blockClass,
        blockSelector: this.blockSelector,
        maskTextClass: this.maskTextClass,
        maskTextSelector: this.maskTextSelector,
        maskTextFn: this.maskTextFn,
        ignoreClass: this.ignoreClass,
        ignoreSelector: this.ignoreSelector,
        inlineStylesheet: this.inlineStylesheet,
        collectFonts: this.collectFonts,
        recordCanvas: this.recordCanvas,
        recordCrossOriginIframes: this.recordCrossOriginIframes,
        slimDOMOptions: this.slimDOMOptions,
        errorHandler: safeErrorHandler,
      });
      this.stopRecording = stop ?? null;
      this.takeSnapshotFn = null;
      return;
    }

    // 2. Detect micro-frontend runtime
    let env = detectMicroFrontendEnvironment();
    this.env = env;
    this.detectedRuntime = env.runtime;

    // Also honor hostDocument hidden state in Wujie/same-origin iframe
    if (this.pauseOnHidden && env.hostDocument && isDocumentHidden(env.hostDocument)) {
      this.tabHiddenPaused = true;
    }

    const excludeWujieIframe =
      !env.wujieDegrade && this.microFrontend.excludeWujieSandboxIframe !== false;
    const inlineShadowStylesheets = this.microFrontend.inlineShadowStylesheets !== false;
    const subAppBaseUrl = this.microFrontend.subAppBaseUrl ?? env.subAppBaseUrl;

    // If this is a host app opting into `exposeHostBridge: true` and no bridge is installed yet,
    // install the multiplexed bridge on the host window so host + sub-apps share one rrweb instance.
    if (this.exposeHostBridge && !env.hostBridge && env.hostWindow) {
      this.uninstallExposedBridge = installHostReplayBridge({
        targetWindow: env.hostWindow,
        blockSelector: this.blockSelector,
        maskAllInputs: this.maskAllInputs,
        maskInputOptions: this.maskInputOptions,
        maskInputFn: this.maskInputFn,
        blockClass: this.blockClass,
        maskTextClass: this.maskTextClass,
        maskTextSelector: this.maskTextSelector,
        maskTextFn: this.maskTextFn,
        ignoreClass: this.ignoreClass,
        ignoreSelector: this.ignoreSelector,
        inlineStylesheet: this.inlineStylesheet,
        collectFonts: this.collectFonts,
        recordCanvas: this.recordCanvas,
        recordCrossOriginIframes: this.recordCrossOriginIframes,
        slimDOMOptions: this.slimDOMOptions,
        excludeWujieSandboxIframe: excludeWujieIframe,
        inlineShadowStylesheets,
        errorHandler: safeErrorHandler,
      });
      env = detectMicroFrontendEnvironment();
      this.env = env;
    }

    const desiredStrategy = this.microFrontend.strategy ?? 'auto';

    // Check initial Wujie host visibility before starting emission
    if (
      env.runtime === 'wujie' &&
      this.microFrontend.autoPauseOnHidden !== false &&
      env.shadowHost &&
      !isWujieShadowHostActive(env.shadowHost, env.hostWindow)
    ) {
      this.wujieHiddenPaused = true;
    }

    // Strategy A: Optional Host Bridge (best fidelity, multiplexed single host rrweb instance)
    const shouldUseBridge =
      Boolean(env.hostBridge) &&
      (desiredStrategy === 'host_bridge' ||
        (desiredStrategy === 'auto' &&
          (env.runtime === 'wujie' ||
            env.runtime === 'qiankun' ||
            this.exposeHostBridge)));

    if (shouldUseBridge && env.hostBridge) {
      this.activeStrategy = 'host_bridge';
      const bridge = env.hostBridge;
      const stop = bridge.record({
        emit,
        // Disable blind internal timer; ReplayPlugin's smart checkoutTimer calls bridge.takeFullSnapshot()
        checkoutEveryNms: 0,
        maskAllInputs: this.maskAllInputs,
        maskInputOptions: this.maskInputOptions,
        maskInputFn: this.maskInputFn,
        blockClass: this.blockClass,
        blockSelector: this.blockSelector,
        maskTextClass: this.maskTextClass,
        maskTextSelector: this.maskTextSelector,
        maskTextFn: this.maskTextFn,
        ignoreClass: this.ignoreClass,
        ignoreSelector: this.ignoreSelector,
        inlineStylesheet: this.inlineStylesheet,
        collectFonts: this.collectFonts,
        recordCanvas: this.recordCanvas,
        recordCrossOriginIframes: this.recordCrossOriginIframes,
        slimDOMOptions: this.slimDOMOptions,
        errorHandler: safeErrorHandler,
        subAppId: env.wujieId,
        subAppBaseUrl,
        shadowRoot: env.shadowRoot,
        inlineShadowStylesheets,
        excludeWujieSandboxIframe: excludeWujieIframe,
      });
      this.stopRecording = stop ?? null;
      this.takeSnapshotFn = (checkout) => bridge.takeFullSnapshot?.(checkout);
      return;
    }

    // Strategy B: Zero-host-change Cross-Realm Full-Host Recorder (Wujie ShadowDOM fallback or forced cross_realm).
    const canUseCrossRealm = Boolean(env.hostWindow && env.hostDocument);
    const shouldUseCrossRealm =
      canUseCrossRealm &&
      (desiredStrategy === 'cross_realm' ||
        ((desiredStrategy === 'auto' || desiredStrategy === 'host_bridge') &&
          env.runtime === 'wujie' &&
          !env.wujieDegrade));

    if (shouldUseCrossRealm && env.hostWindow && env.hostDocument) {
      this.activeStrategy = 'cross_realm_host';
      const controller = createCrossRealmHostRecorder({
        hostWindow: env.hostWindow,
        hostDocument: env.hostDocument,
        emit,
        // Disable blind internal timer; ReplayPlugin's smart checkoutTimer controls snapshots
        checkoutEveryNms: 0,
        maskAllInputs: this.maskAllInputs,
        maskInputOptions: this.maskInputOptions,
        maskInputFn: this.maskInputFn,
        blockClass: this.blockClass,
        blockSelector: this.blockSelector,
        maskTextClass: this.maskTextClass,
        maskTextSelector: this.maskTextSelector,
        maskTextFn: this.maskTextFn,
        ignoreClass: this.ignoreClass,
        ignoreSelector: this.ignoreSelector,
        inlineStylesheet: this.inlineStylesheet,
        slimDOMOptions: this.slimDOMOptions,
        errorHandler: safeErrorHandler,
        shadowRoot: env.shadowRoot,
        wujieIframe: env.wujieDegrade ? null : env.wujieIframe,
        subAppBaseUrl,
        inlineShadowStylesheets,
        excludeWujieSandboxIframe: excludeWujieIframe,
      });
      this.stopRecording = controller.stop;
      this.takeSnapshotFn = controller.takeFullSnapshot;
      return;
    }

    // Strategy C: Native rrweb.record() (standalone, qiankun, standard iframe, or explicit 'native')
    this.activeStrategy = 'native';

    // Qiankun shared-document conflict guard: prevent two native rrweb instances from corrupting global patches
    if (env.runtime === 'qiankun' && env.hostWindow) {
      const hostMap = env.hostWindow as unknown as Record<string, unknown>;
      if (hostMap[NATIVE_RECORDER_LOCK_KEY]) {
        this.kernel.emitDebug(
          'Another ProofTrace native rrweb recorder is already active in this qiankun host document. ' +
            'Install installHostReplayBridge() or set exposeHostBridge: true on the host to share recording safely.'
        );
        return;
      }
      hostMap[NATIVE_RECORDER_LOCK_KEY] = true;
      this.releaseNativeLock = () => {
        delete hostMap[NATIVE_RECORDER_LOCK_KEY];
      };
    }

    const effectiveBlockSelector = mergeSelectors(
      this.blockSelector,
      excludeWujieIframe ? WUJIE_SANDBOX_IFRAME_SELECTOR : undefined
    );

    const recordOpts: Record<string, unknown> = {
      emit,
      // Omit blind checkoutEveryNms timer; ReplayPlugin drives smart checkouts via takeFullSnapshot()
      maskAllInputs: this.maskAllInputs,
      blockClass: this.blockClass,
      maskTextClass: this.maskTextClass,
      ignoreClass: this.ignoreClass,
      inlineStylesheet: this.inlineStylesheet,
      collectFonts: this.collectFonts,
      recordCanvas: this.recordCanvas,
      recordCrossOriginIframes: this.recordCrossOriginIframes,
      errorHandler: safeErrorHandler,
      sampling: {
        mousemove: 50,
        mouseInteraction: true,
        scroll: 150,
        input: 'last',
      },
    };
    if (this.maskInputOptions) recordOpts.maskInputOptions = this.maskInputOptions;
    if (this.maskInputFn) {
      const fn = this.maskInputFn;
      recordOpts.maskInputFn = (text: string, el: HTMLElement) => {
        try {
          return fn(text, el);
        } catch {
          return '*'.repeat(text.length);
        }
      };
    }
    if (effectiveBlockSelector) recordOpts.blockSelector = effectiveBlockSelector;
    if (this.maskTextSelector) recordOpts.maskTextSelector = this.maskTextSelector;
    if (this.maskTextFn) {
      const fn = this.maskTextFn;
      recordOpts.maskTextFn = (text: string, el: HTMLElement | null) => {
        try {
          return fn(text, el);
        } catch {
          return text.replace(/[\S]/g, '*');
        }
      };
    }
    if (this.ignoreSelector) recordOpts.ignoreSelector = this.ignoreSelector;
    if (this.slimDOMOptions !== undefined) recordOpts.slimDOMOptions = this.slimDOMOptions;

    const stop = record(recordOpts as unknown as Parameters<typeof record>[0]);
    this.stopRecording = stop ?? null;
    this.takeSnapshotFn = (checkout) => {
      const fn = (record as unknown as { takeFullSnapshot?: (c?: boolean) => void })
        .takeFullSnapshot;
      fn?.(checkout);
    };
  }

  private startWujieLivenessWatcher(): void {
    if (
      this.microFrontend.autoPauseOnHidden === false ||
      this.detectedRuntime !== 'wujie' ||
      !this.env?.shadowHost
    ) {
      return;
    }

    const checkLiveness = () => {
      if (!this.env?.shadowHost || !this.stopRecording || this.capReached) return;
      const now = Date.now();
      const active = isWujieShadowHostActive(this.env.shadowHost, this.env.hostWindow);
      if (!active && !this.wujieHiddenPaused) {
        this.pauseActiveClock(now);
        this.wujieHiddenPaused = true;
        this.awaitingKeyframeAfterResume = this.takeSnapshotFn !== null;
        void this.sealAndProcessCurrentChunk(false, true);
        this.publishStatus();
      } else if (active && this.wujieHiddenPaused) {
        this.wujieHiddenPaused = false;
        this.lastUserActivityTs = now;
        if (!this.isPaused()) {
          if (this.kernel?.ensureFreshSession?.(now)) return;
          this.activeSegmentStartTs = now;
          this.publishStatus();
          this.takeFullSnapshot(true);
        } else {
          this.publishStatus();
        }
      }
    };

    this.livenessTimer = setInterval(checkLiveness, 1_000);
  }

  private handleRrwebEvent(event: RrwebEvent, isCheckout: boolean): void {
    // Immediate zero-latency Wujie hide/disconnect check before accepting host events
    if (
      this.microFrontend.autoPauseOnHidden !== false &&
      this.detectedRuntime === 'wujie' &&
      this.env?.shadowHost
    ) {
      const now = Date.now();
      const active = isWujieShadowHostActive(this.env.shadowHost, this.env.hostWindow);
      if (!active) {
        if (!this.wujieHiddenPaused) {
          this.pauseActiveClock(now);
          this.wujieHiddenPaused = true;
          this.awaitingKeyframeAfterResume = this.takeSnapshotFn !== null;
          void this.sealAndProcessCurrentChunk(false, true);
          this.publishStatus();
        }
        return;
      } else if (this.wujieHiddenPaused) {
        this.wujieHiddenPaused = false;
        this.lastUserActivityTs = now;
        if (!this.isPaused()) {
          if (this.kernel?.ensureFreshSession?.(now)) return;
          this.activeSegmentStartTs = now;
          this.publishStatus();
          if (event.type !== 4 && event.type !== 2) {
            this.awaitingKeyframeAfterResume = this.takeSnapshotFn !== null;
            this.takeFullSnapshot(true);
            return;
          }
        }
      }
    }

    const inputKind = classifyRrwebUserInput(event);

    // Allow real user input rrweb events (never passive Mutations!) to wake up idlePaused state
    // (critical for customRecorderFn tests & cross-realm shadow events that don't dispatch on document)
    if (
      this.idlePaused &&
      inputKind !== 'none' &&
      !this.manualPaused &&
      !this.tabHiddenPaused &&
      !this.wujieHiddenPaused &&
      !this.capReached
    ) {
      this.recordUserActivity(inputKind, Date.now());
      if (this.awaitingKeyframeAfterResume && event.type !== 4 && event.type !== 2) {
        return;
      }
    }

    if (this.isPaused()) return;

    // After resuming from pause, drop any stale incremental deltas until the new Meta + FullSnapshot arrive
    if (this.awaitingKeyframeAfterResume) {
      if (event.type === 4) {
        this.lastMetaEvent = event;
      } else if (event.type === 2) {
        this.awaitingKeyframeAfterResume = false;
      } else {
        return;
      }
    }

    if (inputKind !== 'none') {
      this.recordUserActivity(inputKind, Date.now());
    }

    // EventType.Meta = 4, EventType.FullSnapshot = 2
    if (event.type === 4) {
      this.lastMetaEvent = event;
    }

    // When rrweb takes a periodic checkout snapshot, seal previous incremental chunk cleanly
    // so the new chunk starts cleanly with Meta + FullSnapshot (keyframe anchor!)
    if (isCheckout && this.currentEvents.length > 0 && event.type === 4) {
      void this.sealAndProcessCurrentChunk(false, true);
    }

    if (event.type === 2) {
      // Ensure every keyframe chunk begins with a Meta event so rrweb-player knows viewport size
      if (this.currentEvents.length === 0 && this.lastMetaEvent) {
        this.currentEvents.push({ ...this.lastMetaEvent, timestamp: event.timestamp });
        this.currentChunkStartedAt = Date.now();
      }
      this.currentHasFullSnapshot = true;
      this.eventsSinceLastSnapshot = 0;
      this.userInputSinceLastSnapshot = 0;
    } else if (event.type !== 4) {
      this.eventsSinceLastSnapshot += 1;
    }

    if (this.currentEvents.length === 0) {
      this.currentChunkStartedAt = Date.now();
    }
    this.currentEvents.push(event);

    // Emit lightweight custom metadata event once per keyframe chunk (right after FullSnapshot)
    // when recording inside a micro-frontend runtime (or via host bridge / cross-realm recorder),
    // or when the recorded viewport prefers dark color-scheme, so ReplayViewer can faithfully
    // isolate and restore the recorded environment even after ring-buffer eviction or segmenting.
    if (event.type === 2 && !this.currentChunkHasEnvMarker) {
      const recordedColorScheme = this.detectRecordedColorScheme();
      const isMicroFrontendRecording =
        this.activeStrategy === 'host_bridge' ||
        this.activeStrategy === 'cross_realm_host' ||
        (this.activeStrategy === 'native' && this.detectedRuntime !== 'standalone');
      if (isMicroFrontendRecording || recordedColorScheme === 'dark') {
        this.currentChunkHasEnvMarker = true;
        this.currentEvents.push({
          type: 5, // EventType.Custom
          timestamp: event.timestamp,
          data: {
            tag: '$prooftrace_replay_env',
            payload: {
              runtime: this.detectedRuntime,
              strategy: this.activeStrategy,
              wujie_id: this.env?.wujieId ?? undefined,
              ...(recordedColorScheme ? { color_scheme: recordedColorScheme } : {}),
            },
          },
        });
      }
    }

    this.publishStatus();
  }

  private detectRecordedColorScheme(): 'light' | 'dark' | undefined {
    const usesHostWindow =
      this.activeStrategy === 'cross_realm_host' || this.activeStrategy === 'host_bridge';
    const targetWin = usesHostWindow
      ? (this.env?.hostWindow ?? (typeof window !== 'undefined' ? window : null))
      : (typeof window !== 'undefined' ? window : null);
    try {
      if (targetWin && typeof targetWin.matchMedia === 'function') {
        return targetWin.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      }
    } catch {
      // Ignore matchMedia failures in restricted/headless realms
    }
    return undefined;
  }

  /**
   * Triggered in `on_error` mode: flushes the rolling 60s historical ring buffer
   * and activates continuous uploading for the next `postTriggerMs` (default 30s).
   * Serialized onto `uploadChain` so concurrent triggers never upload chunks out of order.
   */
  async triggerRetroactiveFlush(): Promise<void> {
    if (this.capReached || this.botSkipped) return;
    this.triggered = true;
    this.activated = true;
    this.triggerActiveUntilTs = Date.now() + this.postTriggerMs;
    this.isUploadingActive = true;
    this.publishStatus();

    const generation = this.sessionGeneration;
    const historical = this.ringBuffer.splice(0, this.ringBuffer.length);
    for (const chunk of historical) {
      this.commitChunkForUpload(chunk, generation, false, false);
    }

    const current = this.takeCurrentChunk();
    if (current) {
      this.commitChunkForUpload(current, generation, false, false);
    }

    await this.uploadChain;
    if (generation === this.sessionGeneration) {
      this.publishStatus();
    }
  }

  private takeCurrentChunk(): SealedChunk | null {
    if (this.currentEvents.length === 0) return null;
    const events = this.currentEvents;
    const hasFullSnapshot = this.currentHasFullSnapshot;
    const hasUserInput = this.currentChunkHasUserInput;
    this.currentEvents = [];
    this.currentHasFullSnapshot = false;
    this.currentChunkHasUserInput = false;
    this.currentChunkHasEnvMarker = false;
    this.currentChunkStartedAt = 0;

    return {
      sessionId: this.kernel.getSessionId(),
      tabId: this.kernel.getTabId(),
      startClientTs: events[0].timestamp,
      endClientTs: events[events.length - 1].timestamp,
      hasFullSnapshot,
      hasUserInput,
      eventsCount: events.length,
      events,
    };
  }

  private async sealAndProcessCurrentChunk(
    useBeacon = false,
    _force = false,
    allowAcrossGeneration = false
  ): Promise<void> {
    const chunk = this.takeCurrentChunk();
    if (!chunk) return;
    const generation = this.sessionGeneration;

    if (
      this.isRingBufferMode() &&
      this.isUploadingActive &&
      Date.now() > this.triggerActiveUntilTs
    ) {
      // Post-trigger recording window expired; return to rolling ring buffer mode
      this.isUploadingActive = false;
      this.triggered = false;
      this.activated = false;
    }

    if (this.isUploadingActive && this.activated) {
      this.commitChunkForUpload(chunk, generation, useBeacon, allowAcrossGeneration);
      await this.uploadChain;
    } else if (this.isUploadingActive && !this.activated) {
      // Deferred pre-activation buffer for always/sample mode
      this.pendingActivationChunks.push(chunk);
      this.pruneChunkBuffer(
        this.pendingActivationChunks,
        Date.now(),
        this.bufferWindowMs,
        MAX_PENDING_ACTIVATION_CHUNKS,
        MAX_PENDING_ACTIVATION_EVENTS
      );
    } else if (this.isRingBufferMode()) {
      this.ringBuffer.push(chunk);
      this.pruneChunkBuffer(
        this.ringBuffer,
        Date.now(),
        this.bufferWindowMs,
        MAX_RING_CHUNKS,
        MAX_RING_EVENTS
      );
    }

    if (generation === this.sessionGeneration) {
      this.publishStatus();
    }
  }

  /**
   * Prunes an in-memory chunk buffer (ring buffer or pre-activation buffer) while strictly
   * preserving the invariant that `buffer[0].hasFullSnapshot === true` so no uploaded replay
   * can ever lack an initial FullSnapshot keyframe.
   */
  private pruneChunkBuffer(
    buffer: SealedChunk[],
    now: number,
    windowMs: number,
    maxChunks: number,
    maxEvents: number
  ): void {
    const cutoff = now - windowMs;

    // 1. Drop time-expired prefix ONLY when a newer keyframe exists inside the buffer
    while (buffer.length > 1) {
      const oldest = buffer[0];
      if (oldest.endClientTs >= cutoff) break;

      const nextKeyframeIdx = buffer.findIndex((c, idx) => idx > 0 && c.hasFullSnapshot);
      if (nextKeyframeIdx > 0) {
        buffer.splice(0, nextKeyframeIdx);
      } else {
        break;
      }
    }

    // 2. Hard memory safety cap without ever leaving an orphan delta-only head
    let totalEvents = buffer.reduce((sum, c) => sum + c.eventsCount, 0);
    while (buffer.length > 1 && (buffer.length > maxChunks || totalEvents > maxEvents)) {
      const nextKeyframeIdx = buffer.findIndex((c, idx) => idx > 0 && c.hasFullSnapshot);
      if (nextKeyframeIdx > 0) {
        const dropped = buffer.splice(0, nextKeyframeIdx);
        for (const d of dropped) totalEvents -= d.eventsCount;
      } else {
        // No newer keyframe exists in the buffer: never shift() index 0 (which would orphan deltas).
        // Instead discard the stale overflowing buffer and request a fresh checkout keyframe.
        buffer.length = 0;
        totalEvents = 0;
        if (!this.isPaused() && this.takeSnapshotFn) {
          this.takeFullSnapshot(true);
        }
        break;
      }
    }
  }

  private commitChunkForUpload(
    chunk: SealedChunk,
    generation: number,
    useBeacon: boolean,
    allowAcrossGeneration: boolean
  ): void {
    if (this.capReached) return;

    // Never upload orphaned incremental deltas before a FullSnapshot keyframe has been committed
    if (!this.hasCommittedFullSnapshot && !chunk.hasFullSnapshot) {
      const canRetryNow = !this.kernel.canSendReplay || this.kernel.canSendReplay();
      const now = Date.now();
      if (
        !this.isPaused() &&
        this.takeSnapshotFn &&
        canRetryNow &&
        now - this.lastKeyframeResyncTs >=
          Math.max(this.chunkIntervalMs, KEYFRAME_RESYNC_COOLDOWN_MS)
      ) {
        this.lastKeyframeResyncTs = now;
        this.takeFullSnapshot(true);
      }
      return;
    }

    // Enforce per-session chunk cap synchronously before assigning chunkIndex
    if (this.maxSessionChunks > 0 && this.nextUploadChunkIndex >= this.maxSessionChunks) {
      this.enforceSessionCap('chunks', Date.now());
      return;
    }

    if (chunk.hasFullSnapshot) {
      this.hasCommittedFullSnapshot = true;
    }
    const chunkIndex = this.nextUploadChunkIndex++;

    const run = async () => {
      await this.sendAssignedChunk(chunk, chunkIndex, generation, useBeacon, allowAcrossGeneration);
    };
    this.uploadChain = this.uploadChain.then(run, run);
  }

  private async sendAssignedChunk(
    chunk: SealedChunk,
    chunkIndex: number,
    generation: number,
    useBeacon: boolean,
    allowAcrossGeneration: boolean
  ): Promise<void> {
    if (this.capReached || (!allowAcrossGeneration && generation !== this.sessionGeneration)) {
      return;
    }

    // Skip expensive JSON serialization & gzip compression when transport circuit is open or /v1/r is rate-limited
    if (
      (this.kernel.canSendReplay && !this.kernel.canSendReplay()) ||
      (this.kernel.canSendTelemetry && !this.kernel.canSendTelemetry())
    ) {
      if (
        generation === this.sessionGeneration &&
        !this.hasUploadedFullSnapshot &&
        chunk.hasFullSnapshot
      ) {
        // Release committed flag so the next post-cooldown cycle captures a valid FullSnapshot anchor
        // instead of uploading orphaned deltas after skipping chunk 0 during cooldown.
        this.hasCommittedFullSnapshot = false;
      }
      return;
    }

    const preCap = this.checkSessionCapBeforeUpload(0);
    if (preCap) {
      this.enforceSessionCap(preCap);
      return;
    }

    try {
      const json = JSON.stringify(chunk.events);
      const gzipBytes = await compressGzipAsync(json);
      if (this.capReached || (!allowAcrossGeneration && generation !== this.sessionGeneration)) {
        return;
      }
      if (generation === this.sessionGeneration) {
        const byteCap = this.checkSessionCapBeforeUpload(gzipBytes.byteLength);
        if (byteCap) {
          this.enforceSessionCap(byteCap);
          return;
        }
      }
      const ok = await this.kernel.sendReplayChunk(
        {
          sessionId: chunk.sessionId,
          tabId: chunk.tabId,
          chunkIndex,
          startClientTs: chunk.startClientTs,
          endClientTs: chunk.endClientTs,
          hasFullSnapshot: chunk.hasFullSnapshot,
          eventsCount: chunk.eventsCount,
          useBeacon,
        },
        gzipBytes
      );
      if (ok && generation === this.sessionGeneration) {
        this.uploadedChunks += 1;
        this.uploadedBytes += gzipBytes.byteLength;
        if (chunk.hasFullSnapshot) {
          this.hasUploadedFullSnapshot = true;
        }
        const postCap = this.checkSessionCapBeforeUpload(0);
        if (postCap) {
          this.enforceSessionCap(postCap);
          return;
        }
        this.publishStatus();
      } else if (
        !ok &&
        generation === this.sessionGeneration &&
        !this.hasUploadedFullSnapshot &&
        chunk.hasFullSnapshot &&
        !this.isPaused()
      ) {
        // Initial keyframe upload failed transiently: allow re-sync with a fresh keyframe,
        // but throttle retries and skip while /v1/r is actively rate-limited to avoid 429 storms.
        this.hasCommittedFullSnapshot = false;
        const canRetryNow = !this.kernel.canSendReplay || this.kernel.canSendReplay();
        const resyncNow = Date.now();
        if (
          canRetryNow &&
          resyncNow - this.lastKeyframeResyncTs >=
            Math.max(this.chunkIntervalMs, KEYFRAME_RESYNC_COOLDOWN_MS)
        ) {
          this.lastKeyframeResyncTs = resyncNow;
          this.takeFullSnapshot(true);
        }
      }
    } catch (err) {
      this.kernel?.emitDebug('Replay chunk upload failed', err);
    }
  }

  async onFlush(useBeacon = false): Promise<void> {
    if (this.capReached || this.botSkipped) return;

    if (this.isUploadingActive && !this.activated) {
      // Unengaged bounce unloading: discard deferred pre-activation buffer cleanly (0 bytes uploaded)
      if (useBeacon) {
        this.pendingActivationChunks = [];
        this.currentEvents = [];
        this.currentHasFullSnapshot = false;
        this.currentChunkHasUserInput = false;
        this.publishStatus();
      }
      return;
    }

    if (this.isUploadingActive && this.activated) {
      await this.sealAndProcessCurrentChunk(useBeacon, true, true);
    }
  }

  onSessionRotated(): void {
    this.onReset();
  }

  onReset(): void {
    this.teardown();
    this.resetInternalBuffers(true);
    // Restart rrweb so the new session immediately re-evaluates sampling & gets a fresh FullSnapshot (chunk 0)
    this.startMode();
  }

  private publishStatus(): void {
    this.kernel?.setReplayStatus({
      mode: this.mode,
      sampleRate: this.getEffectiveSampleRate(),
      active: Boolean(this.stopRecording) && !this.isPaused(),
      triggered: this.triggered || this.isUploadingActive,
      fallbackActive: this.fallbackActive,
      activated: this.activated,
      bufferedChunks:
        this.ringBuffer.length +
        this.pendingActivationChunks.length +
        (this.currentEvents.length > 0 ? 1 : 0),
      uploadedChunks: this.uploadedChunks,
      uploadedBytes: this.uploadedBytes,
      capReached: this.capReached,
      ...(this.capReason ? { capReason: this.capReason } : {}),
      runtime: this.detectedRuntime,
      strategy: this.activeStrategy,
      paused: this.isPaused(),
      pauseReason: this.getPauseReason(),
    });
  }

  private stopRecorderAndTimersOnly(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.checkoutTimer) {
      clearInterval(this.checkoutTimer);
      this.checkoutTimer = null;
    }
    if (this.idleCheckTimer) {
      clearInterval(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    for (const cleanup of this.domCleanups) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.domCleanups = [];
    if (this.stopRecording) {
      try {
        this.stopRecording();
      } catch {
        // Ignore teardown errors
      }
      this.stopRecording = null;
    }
    this.takeSnapshotFn = null;
    if (this.releaseNativeLock) {
      try {
        this.releaseNativeLock();
      } catch {
        // Ignore
      }
      this.releaseNativeLock = null;
    }
    if (this.uninstallExposedBridge) {
      try {
        this.uninstallExposedBridge();
      } catch {
        // Ignore
      }
      this.uninstallExposedBridge = null;
    }
  }

  teardown(): void {
    this.sessionGeneration += 1;
    if (this.unsubEventBus) {
      this.unsubEventBus();
      this.unsubEventBus = null;
    }
    this.stopRecorderAndTimersOnly();
  }
}
