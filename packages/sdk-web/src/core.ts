import {
  normalizeApiRoute,
  sanitizeUrl,
  truncateString,
  type EventContext,
  type ModuleResolution,
  type RawTelemetryEvent,
  type RemoteSdkConfig,
  type ReplayMode,
} from '@prooftrace/protocol';
import { extractUtmParams, generateUuidV7, IdentitySessionManager } from './ids.js';
import { EventTransport } from './transport.js';
import { ConsolePlugin } from './plugins/console.js';
import { LifecyclePlugin } from './plugins/lifecycle.js';
import { ErrorPlugin } from './plugins/error.js';
import { NetworkPlugin } from './plugins/network.js';
import { VitalsPlugin } from './plugins/vitals.js';
import { FrustrationPlugin } from './plugins/frustration.js';
import { ReplayPlugin } from './plugins/replay.js';
import { getViewportWindow } from './replay/microfrontend.js';
import type {
  ApiActionInput,
  Breadcrumb,
  InternalEventListener,
  ReplayRuntimeStatus,
  ResolvedTrackerConfig,
  TrackerConfig,
  TrackerKernel,
  TrackerPlugin,
  TrackerStateSnapshot,
} from './types.js';

declare const __PROOFTRACE_SDK_VERSION__: string | undefined;

export const SDK_NAME = '@prooftrace/sdk-web';
export const SDK_VERSION: string =
  typeof __PROOFTRACE_SDK_VERSION__ === 'string' ? __PROOFTRACE_SDK_VERSION__ : '0.3.0';
export const DEFAULT_INGEST_ENDPOINT = 'https://ingest.prooftrace.dev';
const MAX_BREADCRUMBS = 50;

export class BehaviorTracker implements TrackerKernel {
  readonly config: Readonly<ResolvedTrackerConfig>;
  private readonly ids: IdentitySessionManager;
  private readonly transport: EventTransport;
  private readonly plugins: TrackerPlugin[] = [];
  private readonly breadcrumbs: Breadcrumb[] = [];
  private readonly eventListeners = new Set<InternalEventListener>();
  private globalProps: Record<string, unknown> = {};
  private replayStatus: ReplayRuntimeStatus = {
    mode: 'off',
    active: false,
    triggered: false,
    bufferedChunks: 0,
    uploadedChunks: 0,
  };
  private networkPlugin: NetworkPlugin | null = null;
  private errorPlugin: ErrorPlugin | null = null;
  private lifecyclePlugin: LifecyclePlugin | null = null;
  private vitalsPlugin: VitalsPlugin | null = null;
  private frustrationPlugin: FrustrationPlugin | null = null;
  private replayPlugin: ReplayPlugin | null = null;
  private readonly remoteConfigEnabled: boolean;
  private localReplayOverride = false;
  private destroyed = false;

  constructor(config: TrackerConfig) {
    const endpoint = config.endpoint?.trim() || DEFAULT_INGEST_ENDPOINT;
    this.config = Object.freeze({ ...config, endpoint });
    this.remoteConfigEnabled = config.remoteConfig !== false;
    this.ids = new IdentitySessionManager(config.sessionTimeoutMs, config.cookieDomain);
    this.transport = new EventTransport({
      endpoint,
      apiKey: config.apiKey,
      batchSize: config.batchSize ?? 15,
      flushIntervalMs: config.flushIntervalMs ?? 3_000,
      debug: config.debug,
      getEnvelopeBase: () => ({
        api_key: this.config.apiKey,
        sdk: { name: SDK_NAME, version: SDK_VERSION },
        context: this.getContext(),
      }),
      onRemoteConfig: (remoteCfg) => this.applyRemoteConfig(remoteCfg),
    });
    this.transport.start();

    // Register built-in plugins in deliberate order:
    // 1. NetworkPlugin (after EventTransport already captured native fetch)
    // 2. ConsolePlugin (captures console.warn/error into breadcrumb ring buffer only)
    // 3. ErrorPlugin
    // 4. LifecyclePlugin (emits initial $pageview)
    // 5. ReplayPlugin (starts rrweb recording)
    if (config.network?.enabled !== false) {
      this.networkPlugin = new NetworkPlugin(config.network);
      this.use(this.networkPlugin);
    }
    if (config.console?.enabled !== false) {
      this.use(new ConsolePlugin(config.console));
    }
    if (config.error?.enabled !== false) {
      this.errorPlugin = new ErrorPlugin(config.error);
      this.use(this.errorPlugin);
    }
    if (config.lifecycle?.enabled !== false) {
      this.lifecyclePlugin = new LifecyclePlugin(config.lifecycle);
      this.use(this.lifecyclePlugin);
    }
    if (config.vitals?.enabled !== false) {
      this.vitalsPlugin = new VitalsPlugin(config.vitals);
      this.use(this.vitalsPlugin);
    }
    if (config.frustration?.enabled !== false) {
      this.frustrationPlugin = new FrustrationPlugin(config.frustration);
      this.use(this.frustrationPlugin);
    }
    if (config.replay?.enabled !== false) {
      this.replayPlugin = new ReplayPlugin(config.replay);
      this.use(this.replayPlugin);
    }

    if (config.plugins) {
      for (const p of config.plugins) {
        this.use(p);
      }
    }

    if (this.remoteConfigEnabled && this.replayPlugin) {
      void this.syncRemoteConfig();
    }
  }

  use(plugin: TrackerPlugin): this {
    this.plugins.push(plugin);
    plugin.setup(this);
    return this;
  }

  getContext(): EventContext {
    const href = typeof location !== 'undefined' ? location.href : '';
    const utm = extractUtmParams(href);
    return {
      anonymous_id: this.ids.getAnonymousId(),
      user_id: this.ids.getUserId(),
      session_id: this.ids.getSessionId(),
      tab_id: this.ids.getTabId(),
      release: this.config.release ?? '',
      locale: typeof navigator !== 'undefined' ? navigator.language : '',
      timezone:
        typeof Intl !== 'undefined'
          ? Intl.DateTimeFormat().resolvedOptions().timeZone
          : '',
      referrer:
        typeof document !== 'undefined' && document.referrer
          ? truncateString(sanitizeUrl(document.referrer).url, 2048)
          : '',
      screen:
        typeof window !== 'undefined'
          ? (() => {
              const vpWin = getViewportWindow() ?? window;
              return {
                w: vpWin.innerWidth || vpWin.screen?.width || window.screen?.width || 0,
                h: vpWin.innerHeight || vpWin.screen?.height || window.screen?.height || 0,
                dpr: vpWin.devicePixelRatio || window.devicePixelRatio || 1,
              };
            })()
          : undefined,
      utm,
    };
  }

  getSessionId(): string {
    return this.ids.getSessionId();
  }

  getTabId(): string {
    return this.ids.getTabId();
  }

  getAnonymousId(): string {
    return this.ids.getAnonymousId();
  }

  getUserId(): string {
    return this.ids.getUserId();
  }

  getCurrentModuleContext(): ModuleResolution | null {
    return this.lifecyclePlugin ? this.lifecyclePlugin.getCurrentModule() : null;
  }

  setGlobalProperties(props: Record<string, unknown>): void {
    this.globalProps = { ...this.globalProps, ...props };
  }

  /**
   * Switches the active sub-module / in-page tab on the current route, flushing the prior sub-module's
   * active dwell slice cleanly before emitting `$subview`.
   */
  setSubModule(subModule: string, meta?: Record<string, unknown>): void {
    this.lifecyclePlugin?.setSubModule(subModule, meta);
  }

  /**
   * Explicitly records a pageview (flushing the prior route's `$pageleave`).
   * Used by framework adapters such as `@prooftrace/sdk-nextjs` after React commits route params.
   */
  trackPageview(rawHref?: string): void {
    this.lifecyclePlugin?.trackPageview(rawHref);
  }

  /**
   * Marks the current SPA / Wujie soft-navigation route as business-ready, recording
   * exact `route_change_ms` and emitting `$route_perf`.
   */
  markRouteReady(meta?: Record<string, unknown>): void {
    this.vitalsPlugin?.markRouteReady(meta);
  }

  /**
   * Reports a custom business event correlated with the current session, module, identity, and replay timeline.
   */
  track(eventName: string, props?: Record<string, unknown>): RawTelemetryEvent {
    const cleanName = eventName.trim().slice(0, 128) || 'unnamed_event';
    const { url, path } = sanitizeUrl(typeof location !== 'undefined' ? location.href : '');
    const normalizedPath = this.lifecyclePlugin?.getCurrentModule().normalized_path || path;
    this.addBreadcrumb({
      category: 'custom',
      message: `track:${cleanName}`,
      data: props,
    });

    return this.enqueueEvent({
      event_type: 'custom',
      event_name: cleanName,
      url,
      path: normalizedPath,
      props,
    });
  }

  /**
   * Reports a structured API write or AI tool action directly from an app's centralized HTTP wrapper
   * (capturing HTTP-200 business errors and mutation outcomes cleanly).
   */
  trackApiAction(input: ApiActionInput): RawTelemetryEvent {
    const method = input.method.toUpperCase();
    const isMutation =
      input.isMutation ?? ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    const { url, path } = sanitizeUrl(typeof location !== 'undefined' ? location.href : '');
    const normalizedPath = this.lifecyclePlugin?.getCurrentModule().normalized_path || path;
    const cleanApiPath = sanitizeUrl(input.apiPath).path;

    return this.enqueueEvent({
      event_type: 'custom',
      event_name: '$api_action',
      url,
      path: normalizedPath,
      http_status: input.httpStatus,
      net_duration_ms: Math.min(3_600_000, Math.max(0, Math.round(input.durationMs || 0))),
      trace_id: input.traceId,
      error_message: !input.bizSuccess && input.bizErrorMessage
        ? truncateString(input.bizErrorMessage, 512)
        : undefined,
      props: {
        method,
        api_path: cleanApiPath,
        api_route: normalizeApiRoute(cleanApiPath),
        ...(input.apiUrl ? { api_url: sanitizeUrl(input.apiUrl).url } : {}),
        is_mutation: isMutation,
        biz_success: input.bizSuccess,
        category: input.category ?? (isMutation ? 'write' : 'read'),
        duration_ms: Math.max(0, Math.round(input.durationMs)),
        status_code: input.httpStatus,
        ...(input.bizErrorCode !== undefined
          ? { biz_error_code: String(input.bizErrorCode) }
          : {}),
        ...(input.bizErrorMessage
          ? { biz_error_message: truncateString(input.bizErrorMessage, 512) }
          : {}),
        ...(input.entityType ? { entity_type: input.entityType } : {}),
        ...(input.entityId ? { entity_id: input.entityId } : {}),
        ...(input.traceId ? { trace_id: input.traceId } : {}),
        ...(input.extraProps ?? {}),
      },
    });
  }

  /**
   * Binds the current anonymous_id to an authenticated business user_id (Identity Stitching).
   * Immediately flushes an `$identify` event so historical pre-login events are linked server-side.
   */
  identify(userId: string, traits?: Record<string, unknown>): RawTelemetryEvent {
    const cleanId = userId.trim().slice(0, 128);
    this.ids.identify(cleanId);
    const { url, path } = sanitizeUrl(typeof location !== 'undefined' ? location.href : '');
    const normalizedPath = this.lifecyclePlugin?.getCurrentModule().normalized_path || path;

    const ev = this.enqueueEvent({
      event_type: '$identify',
      event_name: '$identify',
      url,
      path: normalizedPath,
      props: {
        identified_user_id: cleanId,
        ...traits,
      },
    });
    void this.flush(false);
    return ev;
  }

  /**
   * Resets user identity on logout: flushes remaining events under old identity,
   * then rotates anonymous_id + session_id to prevent cross-account contamination.
   */
  async reset(): Promise<void> {
    await this.flush(false);
    this.ids.reset();
    this.breadcrumbs.length = 0;
    for (const p of this.plugins) {
      p.onReset?.();
    }
  }

  /**
   * Cleanly records the final `$pageleave`, flushes pending batches via beacon/keepalive,
   * and destroys timers/listeners. Designed for micro-frontend unmount lifecycles (e.g. Wujie).
   */
  async unmount(reason = 'unmount'): Promise<void> {
    if (this.destroyed) return;
    this.lifecyclePlugin?.flushPageLeave(reason);
    await this.flush(true);
    this.destroy();
  }

  /**
   * Forward caught application exceptions (e.g. React ErrorBoundary) onto the behavior timeline.
   */
  captureException(err: unknown, extraProps?: Record<string, unknown>): void {
    this.errorPlugin?.captureException(err, extraProps);
  }

  /**
   * Dynamically switches rrweb recording mode (and optional sample rate in `sample` mode).
   * Calling this imperatively pins the local override for the lifetime of this tracker instance.
   */
  setReplayMode(mode: ReplayMode, sampleRate?: number): void {
    this.setReplayConfig({ mode, sampleRate });
  }

  /**
   * Dynamically updates rrweb replay mode and/or sampling rate (`0..1`).
   */
  setReplayConfig(config: { mode?: ReplayMode; sampleRate?: number }): void {
    this.localReplayOverride = true;
    this.replayPlugin?.setConfig(config);
  }

  /**
   * Pulls the latest project-level replay configuration (`GET /v1/config`) from the ingest gateway.
   */
  async syncRemoteConfig(): Promise<RemoteSdkConfig | null> {
    if (this.destroyed || !this.remoteConfigEnabled) return null;
    return this.transport.fetchRemoteConfig();
  }

  private applyRemoteConfig(remoteCfg: RemoteSdkConfig): void {
    if (this.destroyed || !this.remoteConfigEnabled) {
      return;
    }
    if (this.replayPlugin && !this.localReplayOverride) {
      this.replayPlugin.setConfig({
        mode: remoteCfg.replay_mode,
        sampleRate: remoteCfg.replay_sample_rate,
        triggerOnFrustration: remoteCfg.replay_trigger_on_frustration,
      });
    }
    if (this.networkPlugin && typeof remoteCfg.network_health_sample_rate === 'number') {
      this.networkPlugin.setRemoteHealthSampleRate(remoteCfg.network_health_sample_rate);
    }
    if (this.vitalsPlugin && typeof remoteCfg.vitals_sample_rate === 'number') {
      this.vitalsPlugin.setRemoteSampleRate(remoteCfg.vitals_sample_rate);
    }
    if (this.errorPlugin && Array.isArray(remoteCfg.error_ignore_patterns)) {
      this.errorPlugin.setRemoteIgnorePatterns(remoteCfg.error_ignore_patterns);
    }
  }

  /**
   * Pauses session replay recording (useful for micro-frontend keep-alive / Wujie `deactivated` hooks).
   */
  pauseReplay(): void {
    this.replayPlugin?.pause();
  }

  /**
   * Resumes session replay recording and captures a fresh FullSnapshot keyframe.
   */
  resumeReplay(): void {
    this.replayPlugin?.resume();
  }

  /**
   * Requests an immediate rrweb checkout FullSnapshot.
   */
  takeReplaySnapshot(isCheckout = true): void {
    this.replayPlugin?.takeFullSnapshot(isCheckout);
  }

  enqueueEvent(
    input: Omit<RawTelemetryEvent, 'event_id' | 'seq_id' | 'client_ts'> & {
      client_ts?: number;
      event_id?: string;
    }
  ): RawTelemetryEvent {
    const now = input.client_ts ?? Date.now();
    if (this.destroyed) {
      return {
        ...input,
        event_id: input.event_id ?? generateUuidV7(now),
        seq_id: this.ids.getCurrentSeqId(),
        client_ts: now,
      };
    }

    const { seqId, rotated } = this.ids.touchAndNextSeq(now);
    if (rotated) {
      for (const p of this.plugins) {
        try {
          p.onSessionRotated?.();
        } catch {
          // Isolate plugin errors during session rotation
        }
      }
    }

    const mod = this.lifecyclePlugin?.getCurrentModule();
    const autoModuleProps: Record<string, unknown> = mod
      ? {
          normalized_path: mod.normalized_path,
          module_group: mod.module_group,
          module_key: mod.module_key,
          ...(mod.module_label ? { module_label: mod.module_label } : {}),
          ...(mod.sub_module ? { sub_module: mod.sub_module } : {}),
        }
      : {};

    const mergedProps =
      Object.keys(this.globalProps).length > 0 ||
      Object.keys(autoModuleProps).length > 0 ||
      input.props
        ? { ...this.globalProps, ...autoModuleProps, ...input.props }
        : undefined;

    const cleanEventName = (input.event_name || '').trim().slice(0, 128) || 'unnamed_event';
    const clampedNetDur =
      input.net_duration_ms !== undefined
        ? Math.min(3_600_000, Math.max(0, Math.round(input.net_duration_ms)))
        : undefined;
    const clampedActiveDur =
      input.active_duration_ms !== undefined
        ? Math.min(86_400_000, Math.max(0, Math.round(input.active_duration_ms)))
        : undefined;

    const event: RawTelemetryEvent = {
      ...input,
      event_name: cleanEventName,
      event_id: input.event_id ?? generateUuidV7(now),
      seq_id: seqId,
      client_ts: now,
      ...(clampedNetDur !== undefined ? { net_duration_ms: clampedNetDur } : {}),
      ...(clampedActiveDur !== undefined ? { active_duration_ms: clampedActiveDur } : {}),
      ...(input.error_fingerprint
        ? { error_fingerprint: input.error_fingerprint.slice(0, 128) }
        : {}),
      ...(input.error_message ? { error_message: truncateString(input.error_message, 2048) } : {}),
      props: mergedProps,
    };

    this.transport.enqueue(event);

    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // Isolate plugin listener errors
      }
    }
    return event;
  }

  addBreadcrumb(crumb: Omit<Breadcrumb, 'ts'>): void {
    this.breadcrumbs.push({ ...crumb, ts: Date.now() });
    if (this.breadcrumbs.length > MAX_BREADCRUMBS) {
      this.breadcrumbs.shift();
    }
  }

  getBreadcrumbs(limit = 20): Breadcrumb[] {
    return this.breadcrumbs.slice(-limit);
  }

  onEvent(listener: InternalEventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  async sendReplayChunk(
    headers: {
      chunkIndex: number;
      startClientTs: number;
      endClientTs: number;
      hasFullSnapshot: boolean;
      eventsCount: number;
    },
    gzipPayload: Uint8Array
  ): Promise<boolean> {
    return this.transport.sendReplayChunk(
      {
        sessionId: this.ids.getSessionId(),
        tabId: this.ids.getTabId(),
        ...headers,
      },
      gzipPayload
    );
  }

  async flush(useBeacon = false): Promise<void> {
    if (useBeacon) {
      // On pagehide/unload: fire event sendBeacon FIRST synchronously before awaiting
      // async replay gzip + upload so the browser cannot abort already-queued event telemetry!
      const transportPromise = this.transport.flush(true);
      await Promise.all([
        transportPromise,
        ...this.plugins.map((p) => p.onFlush?.(true)),
      ]);
      // If any plugin enqueued final events during onFlush (e.g. settled body inspections on unmount), flush them too
      if (this.transport.getQueuedCount() > 0) {
        await this.transport.flush(true);
      }
      return;
    }
    await Promise.all(this.plugins.map((p) => p.onFlush?.(false)));
    await this.transport.flush(false);
  }

  setReplayStatus(status: ReplayRuntimeStatus): void {
    this.replayStatus = status;
  }

  getState(): TrackerStateSnapshot {
    return {
      anonymousId: this.ids.getAnonymousId(),
      userId: this.ids.getUserId(),
      sessionId: this.ids.getSessionId(),
      tabId: this.ids.getTabId(),
      seqId: this.ids.getCurrentSeqId(),
      queuedEvents: this.transport.getQueuedCount(),
      replay: { ...this.replayStatus },
    };
  }

  emitDebug(msg: string, detail?: unknown): void {
    if (this.config.debug) {
      // eslint-disable-next-line no-console
      console.debug(`[BehaviorTracker] ${msg}`, detail ?? '');
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.transport.stop();
    for (const p of this.plugins) {
      p.teardown?.();
    }
    this.plugins.length = 0;
    this.lifecyclePlugin = null;
    this.networkPlugin = null;
    this.errorPlugin = null;
    this.vitalsPlugin = null;
    this.frustrationPlugin = null;
    this.replayPlugin = null;
    this.eventListeners.clear();
  }
}

export function createTracker(config: TrackerConfig): BehaviorTracker {
  return new BehaviorTracker(config);
}
