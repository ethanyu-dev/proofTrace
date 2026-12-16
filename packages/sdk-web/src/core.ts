import {
  sanitizeUrl,
  type EventContext,
  type RawTelemetryEvent,
  type ReplayMode,
} from '@behavior-infra/protocol';
import { extractUtmParams, generateUuidV7, IdentitySessionManager } from './ids.js';
import { EventTransport } from './transport.js';
import { LifecyclePlugin } from './plugins/lifecycle.js';
import { ErrorPlugin } from './plugins/error.js';
import { NetworkPlugin } from './plugins/network.js';
import { ReplayPlugin } from './plugins/replay.js';
import type {
  Breadcrumb,
  InternalEventListener,
  ReplayRuntimeStatus,
  TrackerConfig,
  TrackerKernel,
  TrackerPlugin,
  TrackerStateSnapshot,
} from './types.js';

const SDK_NAME = '@behavior-infra/sdk-web';
const SDK_VERSION = '1.0.0';
const MAX_BREADCRUMBS = 50;

export class BehaviorTracker implements TrackerKernel {
  readonly config: Readonly<TrackerConfig>;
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
  private errorPlugin: ErrorPlugin | null = null;
  private replayPlugin: ReplayPlugin | null = null;
  private destroyed = false;

  constructor(config: TrackerConfig) {
    this.config = Object.freeze({ ...config });
    this.ids = new IdentitySessionManager(config.sessionTimeoutMs, config.cookieDomain);
    this.transport = new EventTransport({
      endpoint: config.endpoint,
      apiKey: config.apiKey,
      batchSize: config.batchSize ?? 15,
      flushIntervalMs: config.flushIntervalMs ?? 3_000,
      debug: config.debug,
      getEnvelopeBase: () => ({
        api_key: this.config.apiKey,
        sdk: { name: SDK_NAME, version: SDK_VERSION },
        context: this.getContext(),
      }),
    });
    this.transport.start();

    // Register built-in plugins in deliberate order:
    // 1. NetworkPlugin (after EventTransport already captured native fetch)
    // 2. ErrorPlugin
    // 3. LifecyclePlugin (emits initial $pageview)
    // 4. ReplayPlugin (starts rrweb recording)
    if (config.network?.enabled !== false) {
      this.use(new NetworkPlugin(config.network));
    }
    if (config.error?.enabled !== false) {
      this.errorPlugin = new ErrorPlugin(config.error);
      this.use(this.errorPlugin);
    }
    if (config.lifecycle?.enabled !== false) {
      this.use(new LifecyclePlugin(config.lifecycle));
    }
    if (config.replay?.enabled !== false && config.replay?.mode !== 'off') {
      this.replayPlugin = new ReplayPlugin(config.replay);
      this.use(this.replayPlugin);
    }

    if (config.plugins) {
      for (const p of config.plugins) {
        this.use(p);
      }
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
      referrer: typeof document !== 'undefined' ? document.referrer : '',
      screen:
        typeof window !== 'undefined'
          ? {
              w: window.innerWidth || window.screen?.width || 0,
              h: window.innerHeight || window.screen?.height || 0,
              dpr: window.devicePixelRatio || 1,
            }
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

  setGlobalProperties(props: Record<string, unknown>): void {
    this.globalProps = { ...this.globalProps, ...props };
  }

  /**
   * Reports a custom business event correlated with the current session, identity, and replay timeline.
   */
  track(eventName: string, props?: Record<string, unknown>): RawTelemetryEvent {
    const cleanName = eventName.trim().slice(0, 128);
    const { url, path } = sanitizeUrl(typeof location !== 'undefined' ? location.href : '');
    this.addBreadcrumb({
      category: 'custom',
      message: `track:${cleanName}`,
      data: props,
    });

    return this.enqueueEvent({
      event_type: 'custom',
      event_name: cleanName,
      url,
      path,
      props,
    });
  }

  /**
   * Binds the current anonymous_id to an authenticated business user_id (Identity Stitching).
   * Immediately flushes an `$identify` event so historical pre-login events are linked server-side.
   */
  identify(userId: string, traits?: Record<string, unknown>): RawTelemetryEvent {
    const cleanId = userId.trim();
    this.ids.identify(cleanId);
    const { url, path } = sanitizeUrl(typeof location !== 'undefined' ? location.href : '');

    const ev = this.enqueueEvent({
      event_type: '$identify',
      event_name: '$identify',
      url,
      path,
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
   * Forward caught application exceptions (e.g. React ErrorBoundary) onto the behavior timeline.
   */
  captureException(err: unknown, extraProps?: Record<string, unknown>): void {
    this.errorPlugin?.captureException(err, extraProps);
  }

  /**
   * Dynamically switches rrweb recording mode (e.g., 'always' <-> 'on_error').
   */
  setReplayMode(mode: ReplayMode): void {
    this.replayPlugin?.setMode(mode);
  }

  enqueueEvent(
    input: Omit<RawTelemetryEvent, 'event_id' | 'seq_id' | 'client_ts'> & {
      client_ts?: number;
      event_id?: string;
    }
  ): RawTelemetryEvent {
    const now = input.client_ts ?? Date.now();
    const { seqId } = this.ids.touchAndNextSeq(now);

    const mergedProps =
      Object.keys(this.globalProps).length > 0 || input.props
        ? { ...this.globalProps, ...input.props }
        : undefined;

    const event: RawTelemetryEvent = {
      ...input,
      event_id: input.event_id ?? generateUuidV7(now),
      seq_id: seqId,
      client_ts: now,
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
    await Promise.all(this.plugins.map((p) => p.onFlush?.(useBeacon)));
    await this.transport.flush(useBeacon);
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
    this.eventListeners.clear();
  }
}

export function createTracker(config: TrackerConfig): BehaviorTracker {
  return new BehaviorTracker(config);
}
