import { record } from 'rrweb';
import type { ReplayMode } from '@prooftrace/protocol';
import { compressGzipAsync } from '../transport.js';
import type {
  MicroFrontendRuntime,
  ReplayMaskInputFn,
  ReplayMaskInputOptions,
  ReplayMaskTextFn,
  ReplayMicroFrontendConfig,
  ReplayPluginConfig,
  ReplayRecordingStrategy,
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
  chunkIndex: number;
  startClientTs: number;
  endClientTs: number;
  hasFullSnapshot: boolean;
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

function hashSessionToUnit(sessionId: string): number {
  let h = 2166136261;
  for (let i = 0; i < sessionId.length; i++) {
    h ^= sessionId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 0xffffffff;
}

/**
 * Visual Session Replay Plugin powered by rrweb with full micro-frontend support:
 * - Recording modes:
 *   - 'always': continuous compressed chunk streaming
 *   - 'sample': deterministic hash sampling per session_id; when `sampleRate > 0` and
 *     `errorFallback` is enabled (default true), unsampled sessions automatically fall back
 *     to `on_error` 60s rolling ring-buffer standby so error sessions still capture video
 *   - 'on_error' (Buffer-until-Trigger): 60s rolling ring buffer preserving a FullSnapshot anchor,
 *     retroactively uploading prior 60s + next 30s on error / failed API / trigger event
 * - Per-session safety guardrails:
 *   - Bounded active upload duration (`maxSessionDurationMs`, default 30min), chunk count
 *     (`maxSessionChunks`, default 200), and cumulative gzipped bytes (`maxSessionBytes`, default 10MB)
 *   - Automatic pause when `document.visibilityState === 'hidden'` (`pauseOnHidden`, default true)
 *     and keyframe checkout on return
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
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private unsubEventBus: (() => void) | null = null;
  private visibilityHandler: (() => void) | null = null;

  private detectedRuntime: MicroFrontendRuntime = 'standalone';
  private activeStrategy: ReplayRecordingStrategy = 'native';
  private env: MicroFrontendEnvironment | null = null;
  private manualPaused = false;
  private autoPaused = false;
  private hiddenPaused = false;
  private envMarkerEmitted = false;

  private currentEvents: RrwebEvent[] = [];
  private currentHasFullSnapshot = false;
  private ringBuffer: SealedChunk[] = [];
  private chunkIndex = 0;
  private uploadedChunks = 0;
  private uploadedBytes = 0;
  private uploadStartedAt = 0;
  private capReached = false;
  private capReason: 'duration' | 'chunks' | 'bytes' | undefined = undefined;
  private isUploadingActive = false;
  private fallbackActive = false;
  private triggerActiveUntilTs = 0;
  private triggered = false;
  private lastMetaEvent: RrwebEvent | null = null;
  private sessionGeneration = 0;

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
  }): void {
    if (typeof next.triggerOnFrustration === 'boolean') {
      this.triggerOnFrustration = next.triggerOnFrustration;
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
      this.publishStatus();
      return;
    }

    this.teardown();
    this.mode = nextMode;
    this.sampleRate = nextSampleRate;
    this.errorFallback = nextErrorFallback;
    this.ringBuffer = [];
    this.currentEvents = [];
    this.currentHasFullSnapshot = false;
    this.fallbackActive = false;
    this.triggered = false;
    this.triggerActiveUntilTs = 0;
    this.manualPaused = false;
    this.autoPaused = false;
    this.hiddenPaused = false;
    this.envMarkerEmitted = false;
    this.startMode();
  }

  /**
   * Manually pauses replay recording (e.g. inside a Wujie `deactivated` keep-alive hook).
   * Seals any pending chunk cleanly and suppresses incoming host frames until `resume()` is called.
   */
  pause(): void {
    if (this.manualPaused) return;
    this.manualPaused = true;
    void this.sealAndProcessCurrentChunk();
    this.publishStatus();
  }

  /**
   * Resumes replay recording after `pause()` and immediately emits a fresh Meta + FullSnapshot
   * checkout keyframe so playback stays consistent across the paused gap.
   */
  resume(): void {
    if (!this.manualPaused) return;
    this.manualPaused = false;
    this.publishStatus();
    if (!this.isPaused() && this.stopRecording) {
      this.takeFullSnapshot(true);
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
    return this.manualPaused || this.autoPaused || this.hiddenPaused;
  }

  private attachErrorTriggerListener(): void {
    this.unsubEventBus = this.kernel.onEvent((ev) => {
      if (this.capReached) return;
      const shouldTrigger =
        ev.event_type === '$error' ||
        (this.triggerOnFrustration && ev.event_type === '$frustration') ||
        (ev.event_type === '$network' && (ev.http_status === 0 || (ev.http_status ?? 0) >= 400)) ||
        (ev.event_type === 'custom' && this.triggerEvents.has(ev.event_name));
      if (shouldTrigger) {
        void this.triggerRetroactiveFlush();
      }
    });
  }

  private startVisibilityWatcher(): void {
    if (!this.pauseOnHidden || typeof document === 'undefined') return;
    this.hiddenPaused = document.visibilityState === 'hidden';
    this.visibilityHandler = () => {
      if (!this.stopRecording) return;
      if (document.visibilityState === 'hidden') {
        if (!this.hiddenPaused) {
          this.hiddenPaused = true;
          // Seal any pending frames immediately (using beacon when actively uploading)
          void this.sealAndProcessCurrentChunk(this.isUploadingActive);
          this.publishStatus();
        }
      } else if (this.hiddenPaused) {
        this.hiddenPaused = false;
        this.publishStatus();
        if (!this.isPaused()) {
          this.takeFullSnapshot(true);
        }
      }
    };
    document.addEventListener('visibilitychange', this.visibilityHandler);
  }

  private startMode(): void {
    if (this.mode === 'off' || this.capReached) {
      this.isUploadingActive = false;
      this.fallbackActive = false;
      this.publishStatus();
      return;
    }

    if (this.mode === 'sample') {
      if (this.sampleRate <= 0) {
        this.isUploadingActive = false;
        this.fallbackActive = false;
        this.publishStatus();
        return;
      }
      const sampled = this.isSessionSampled(this.sampleRate);
      if (sampled) {
        this.isUploadingActive = true;
        this.fallbackActive = false;
      } else if (this.errorFallback) {
        // Hybrid fallback: unsampled sessions stay in zero-bandwidth 60s ring-buffer standby
        // and retroactively upload only when an error / failed API / frustration occurs.
        this.isUploadingActive = false;
        this.fallbackActive = true;
        this.attachErrorTriggerListener();
      } else {
        this.isUploadingActive = false;
        this.fallbackActive = false;
        this.publishStatus();
        return;
      }
    } else if (this.mode === 'always') {
      this.isUploadingActive = true;
      this.fallbackActive = false;
    } else if (this.mode === 'on_error') {
      this.isUploadingActive = false;
      this.fallbackActive = false;
      this.attachErrorTriggerListener();
    }

    try {
      const checkoutMs = this.isRingBufferMode()
        ? Math.min(this.checkoutEveryNms, Math.max(15_000, Math.floor(this.bufferWindowMs / 2)))
        : this.checkoutEveryNms;

      this.startRecorderWithStrategy(checkoutMs);
    } catch (err) {
      this.kernel.emitDebug('rrweb failed to initialize', err);
      this.publishStatus();
      return;
    }

    this.flushTimer = setInterval(() => {
      void this.sealAndProcessCurrentChunk();
    }, this.chunkIntervalMs);

    this.startWujieLivenessWatcher();
    this.startVisibilityWatcher();
    this.publishStatus();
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
      this.autoPaused = true;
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
    // Note: in Wujie degrade mode (no ShadowRoot; visible iframe owns both JS and DOM), native rrweb.record()
    // works directly in the visible iframe when no host bridge is installed.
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
      checkoutEveryNms: checkoutMs,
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
      if (!this.env?.shadowHost || !this.stopRecording) return;
      const active = isWujieShadowHostActive(this.env.shadowHost, this.env.hostWindow);
      if (!active && !this.autoPaused) {
        this.autoPaused = true;
        void this.sealAndProcessCurrentChunk();
        this.publishStatus();
      } else if (active && this.autoPaused) {
        this.autoPaused = false;
        this.publishStatus();
        if (!this.manualPaused) {
          this.takeFullSnapshot(true);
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
      const active = isWujieShadowHostActive(this.env.shadowHost, this.env.hostWindow);
      if (!active) {
        if (!this.autoPaused) {
          this.autoPaused = true;
          void this.sealAndProcessCurrentChunk();
          this.publishStatus();
        }
        return;
      } else if (this.autoPaused) {
        this.autoPaused = false;
        this.publishStatus();
        if (!this.manualPaused && event.type !== 4 && event.type !== 2) {
          // Request a fresh keyframe before recording deltas after an auto-paused gap
          this.takeFullSnapshot(true);
          return;
        }
      }
    }

    if (this.isPaused()) return;

    // EventType.Meta = 4, EventType.FullSnapshot = 2
    if (event.type === 4) {
      this.lastMetaEvent = event;
    }

    // When rrweb takes a periodic checkout snapshot, seal previous incremental chunk cleanly
    // so the new chunk starts cleanly with Meta + FullSnapshot (keyframe anchor!)
    if (isCheckout && this.currentEvents.length > 0 && event.type === 4) {
      void this.sealAndProcessCurrentChunk();
    }

    if (event.type === 2) {
      // Ensure every keyframe chunk begins with a Meta event so rrweb-player knows viewport size
      if (this.currentEvents.length === 0 && this.lastMetaEvent) {
        this.currentEvents.push({ ...this.lastMetaEvent, timestamp: event.timestamp });
      }
      this.currentHasFullSnapshot = true;
    }

    this.currentEvents.push(event);

    // Emit lightweight custom metadata event once right after the first FullSnapshot when recording
    // inside a micro-frontend runtime (or via host bridge / cross-realm recorder) so ReplayViewer
    // can display the runtime & strategy badge without backend schema changes.
    const isMicroFrontendRecording =
      this.activeStrategy === 'host_bridge' ||
      this.activeStrategy === 'cross_realm_host' ||
      (this.activeStrategy === 'native' && this.detectedRuntime !== 'standalone');
    if (event.type === 2 && !this.envMarkerEmitted && isMicroFrontendRecording) {
      this.envMarkerEmitted = true;
      this.currentEvents.push({
        type: 5, // EventType.Custom
        timestamp: event.timestamp,
        data: {
          tag: '$prooftrace_replay_env',
          payload: {
            runtime: this.detectedRuntime,
            strategy: this.activeStrategy,
            wujie_id: this.env?.wujieId ?? undefined,
          },
        },
      });
    }

    this.publishStatus();
  }

  private retroactiveFlushChain: Promise<void> = Promise.resolve();

  /**
   * Triggered in `on_error` mode: flushes the rolling 60s historical ring buffer
   * and activates continuous uploading for the next `postTriggerMs` (default 30s).
   * Serialized so concurrent error triggers never upload chunks out of order.
   */
  async triggerRetroactiveFlush(): Promise<void> {
    if (this.capReached) return;
    this.triggered = true;
    this.triggerActiveUntilTs = Date.now() + this.postTriggerMs;
    this.isUploadingActive = true;
    this.publishStatus();

    const generation = this.sessionGeneration;
    const run = async () => {
      // Flush historical ring buffer first in chronological order
      const historical = this.ringBuffer.splice(0, this.ringBuffer.length);
      for (const chunk of historical) {
        if (generation !== this.sessionGeneration || this.capReached) break;
        if (this.kernel.canSendTelemetry && !this.kernel.canSendTelemetry()) break;
        await this.uploadChunk(chunk, generation, false);
      }

      if (generation !== this.sessionGeneration || this.capReached) return;
      // Also flush current in-progress buffer immediately so the triggering moment is captured
      await this.sealAndProcessCurrentChunk(false);
    };

    this.retroactiveFlushChain = this.retroactiveFlushChain.then(run, run);
    return this.retroactiveFlushChain;
  }

  private enforceSessionCap(reason: 'duration' | 'chunks' | 'bytes'): void {
    if (this.capReached) return;
    this.capReached = true;
    this.capReason = reason;
    this.isUploadingActive = false;
    this.fallbackActive = false;
    this.triggered = false;
    this.currentEvents = [];
    this.currentHasFullSnapshot = false;
    this.ringBuffer = [];
    this.kernel?.emitDebug(`Replay per-session cap reached (${reason}); stopping recording until next session`, {
      uploadedChunks: this.uploadedChunks,
      uploadedBytes: this.uploadedBytes,
    });
    this.teardown();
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
    if (
      this.maxSessionDurationMs > 0 &&
      this.uploadStartedAt > 0 &&
      Date.now() - this.uploadStartedAt >= this.maxSessionDurationMs
    ) {
      return 'duration';
    }
    return null;
  }

  private async sealAndProcessCurrentChunk(useBeacon = false): Promise<void> {
    if (this.currentEvents.length === 0 || this.capReached) return;

    const events = this.currentEvents;
    const hasFullSnapshot = this.currentHasFullSnapshot;
    const generation = this.sessionGeneration;
    this.currentEvents = [];
    this.currentHasFullSnapshot = false;

    const chunk: SealedChunk = {
      sessionId: this.kernel.getSessionId(),
      tabId: this.kernel.getTabId(),
      chunkIndex: this.chunkIndex++,
      startClientTs: events[0].timestamp,
      endClientTs: events[events.length - 1].timestamp,
      hasFullSnapshot,
      eventsCount: events.length,
      events,
    };

    if (this.isRingBufferMode() && this.isUploadingActive && Date.now() > this.triggerActiveUntilTs) {
      // Post-trigger recording window expired; return to rolling ring buffer mode
      this.isUploadingActive = false;
      this.triggered = false;
    }

    if (this.isUploadingActive) {
      await this.uploadChunk(chunk, generation, useBeacon);
    } else if (this.isRingBufferMode()) {
      this.ringBuffer.push(chunk);
      this.pruneRingBuffer(Date.now());
    }
    if (generation === this.sessionGeneration) {
      this.publishStatus();
    }
  }

  private pruneRingBuffer(now: number): void {
    const cutoff = now - this.bufferWindowMs;
    const MAX_RING_CHUNKS = 20;
    const MAX_RING_EVENTS = 25_000;

    // 1. Prefer dropping expired chunks only when a newer keyframe (hasFullSnapshot) exists
    while (this.ringBuffer.length > 1) {
      const oldest = this.ringBuffer[0];
      if (oldest.endClientTs >= cutoff) break;

      const nextKeyframeIdx = this.ringBuffer.findIndex((c, idx) => idx > 0 && c.hasFullSnapshot);
      if (nextKeyframeIdx > 0) {
        this.ringBuffer.splice(0, nextKeyframeIdx);
      } else {
        break;
      }
    }

    // 2. Hard memory safety cap so stalled checkouts can never OOM the browser tab
    let totalEvents = this.ringBuffer.reduce((sum, c) => sum + c.eventsCount, 0);
    while (
      this.ringBuffer.length > 1 &&
      (this.ringBuffer.length > MAX_RING_CHUNKS || totalEvents > MAX_RING_EVENTS)
    ) {
      const nextKeyframeIdx = this.ringBuffer.findIndex((c, idx) => idx > 0 && c.hasFullSnapshot);
      if (nextKeyframeIdx > 0) {
        const dropped = this.ringBuffer.splice(0, nextKeyframeIdx);
        for (const d of dropped) totalEvents -= d.eventsCount;
      } else {
        const dropped = this.ringBuffer.shift()!;
        totalEvents -= dropped.eventsCount;
      }
    }
  }

  private async uploadChunk(
    chunk: SealedChunk,
    generation: number,
    useBeacon: boolean
  ): Promise<void> {
    if (this.capReached) return;
    // Skip expensive JSON serialization & gzip compression when transport circuit is open/saturated
    if (this.kernel.canSendTelemetry && !this.kernel.canSendTelemetry()) {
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

      if (generation === this.sessionGeneration) {
        const byteCap = this.checkSessionCapBeforeUpload(gzipBytes.byteLength);
        if (byteCap) {
          this.enforceSessionCap(byteCap);
          return;
        }
        if (this.uploadStartedAt === 0) {
          this.uploadStartedAt = Date.now();
        }
      }

      const ok = await this.kernel.sendReplayChunk(
        {
          sessionId: chunk.sessionId,
          tabId: chunk.tabId,
          chunkIndex: chunk.chunkIndex,
          startClientTs: chunk.startClientTs,
          endClientTs: chunk.endClientTs,
          hasFullSnapshot: chunk.hasFullSnapshot,
          eventsCount: chunk.eventsCount,
          useBeacon,
        },
        gzipBytes
      );
      if (ok && generation === this.sessionGeneration) {
        this.uploadedChunks++;
        this.uploadedBytes += gzipBytes.byteLength;
        const postCap = this.checkSessionCapBeforeUpload(0);
        if (postCap) {
          this.enforceSessionCap(postCap);
          return;
        }
        this.publishStatus();
      }
    } catch (err) {
      this.kernel?.emitDebug('Replay chunk upload failed', err);
    }
  }

  async onFlush(useBeacon = false): Promise<void> {
    if (this.isUploadingActive) {
      await this.sealAndProcessCurrentChunk(useBeacon);
    }
  }

  onSessionRotated(): void {
    this.onReset();
  }

  onReset(): void {
    this.chunkIndex = 0;
    this.uploadedChunks = 0;
    this.uploadedBytes = 0;
    this.uploadStartedAt = 0;
    this.capReached = false;
    this.capReason = undefined;
    this.ringBuffer = [];
    this.currentEvents = [];
    this.currentHasFullSnapshot = false;
    this.fallbackActive = false;
    this.triggered = false;
    this.triggerActiveUntilTs = 0;
    this.manualPaused = false;
    this.autoPaused = false;
    this.hiddenPaused = false;
    this.envMarkerEmitted = false;
    // Restart rrweb so the new session immediately re-evaluates sampling & gets a fresh FullSnapshot (chunk 0)
    this.teardown();
    this.startMode();
  }

  private publishStatus(): void {
    this.kernel?.setReplayStatus({
      mode: this.mode,
      sampleRate: this.getEffectiveSampleRate(),
      active: Boolean(this.stopRecording) && !this.isPaused(),
      triggered: this.triggered || this.isUploadingActive,
      fallbackActive: this.fallbackActive,
      bufferedChunks: this.ringBuffer.length + (this.currentEvents.length > 0 ? 1 : 0),
      uploadedChunks: this.uploadedChunks,
      uploadedBytes: this.uploadedBytes,
      capReached: this.capReached,
      ...(this.capReason ? { capReason: this.capReason } : {}),
      runtime: this.detectedRuntime,
      strategy: this.activeStrategy,
      paused: this.isPaused(),
    });
  }

  teardown(): void {
    this.sessionGeneration += 1;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.unsubEventBus) {
      this.unsubEventBus();
      this.unsubEventBus = null;
    }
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
}
