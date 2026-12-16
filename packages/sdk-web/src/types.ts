import type {
  EventContext,
  EventType,
  RawTelemetryEvent,
  ReplayMode,
} from '@behavior-infra/protocol';

export interface Breadcrumb {
  ts: number;
  category: 'navigation' | 'custom' | 'network' | 'error' | 'ui';
  message: string;
  data?: Record<string, unknown>;
}

export interface LifecyclePluginConfig {
  enabled?: boolean;
  idleTimeoutMs?: number; // default 60_000
  minRedirectMs?: number; // default 100
}

export interface ErrorPluginConfig {
  enabled?: boolean;
  maxPerFingerprintPerMin?: number; // default 5
}

export interface NetworkPluginConfig {
  enabled?: boolean;
  slowThresholdMs?: number; // default 2000
  captureAll?: boolean; // default false (capture errors & slow requests only)
  ignoreUrls?: Array<string | RegExp>;
}

export interface ReplayPluginConfig {
  enabled?: boolean;
  mode?: ReplayMode; // 'off' | 'sample' | 'on_error' | 'always'
  sampleRate?: number; // 0..1
  chunkIntervalMs?: number; // default 10_000
  checkoutEveryNms?: number; // default 120_000 (2 min periodic FullSnapshot)
  bufferWindowMs?: number; // default 60_000 (ring buffer for on_error mode)
  postTriggerMs?: number; // default 30_000 (continue uploading after trigger)
  triggerEvents?: string[]; // custom event names that also flush on_error buffer
  maskAllInputs?: boolean; // default true
  blockClass?: string; // default 'rr-block'
  maskTextClass?: string; // default 'rr-mask'
  ignoreClass?: string; // default 'rr-ignore'
}

export interface TrackerConfig {
  apiKey: string;
  endpoint: string; // Base ingest URL e.g. 'http://localhost:4000'
  release?: string;
  batchSize?: number; // default 15
  flushIntervalMs?: number; // default 3000
  sessionTimeoutMs?: number; // default 30 * 60 * 1000
  cookieDomain?: string;
  debug?: boolean;
  lifecycle?: LifecyclePluginConfig;
  error?: ErrorPluginConfig;
  network?: NetworkPluginConfig;
  replay?: ReplayPluginConfig;
  plugins?: TrackerPlugin[];
}

export interface ReplayRuntimeStatus {
  mode: ReplayMode;
  active: boolean;
  triggered: boolean;
  bufferedChunks: number;
  uploadedChunks: number;
}

export interface TrackerStateSnapshot {
  anonymousId: string;
  userId: string;
  sessionId: string;
  tabId: string;
  seqId: number;
  queuedEvents: number;
  replay: ReplayRuntimeStatus;
}

export type InternalEventListener = (event: RawTelemetryEvent) => void;

export interface TrackerKernel {
  readonly config: Readonly<TrackerConfig>;
  getContext(): EventContext;
  getSessionId(): string;
  getTabId(): string;
  getAnonymousId(): string;
  getUserId(): string;
  enqueueEvent(
    event: Omit<RawTelemetryEvent, 'event_id' | 'seq_id' | 'client_ts'> & {
      client_ts?: number;
      event_id?: string;
    }
  ): RawTelemetryEvent;
  addBreadcrumb(crumb: Omit<Breadcrumb, 'ts'>): void;
  getBreadcrumbs(limit?: number): Breadcrumb[];
  onEvent(listener: InternalEventListener): () => void;
  sendReplayChunk(
    headers: {
      chunkIndex: number;
      startClientTs: number;
      endClientTs: number;
      hasFullSnapshot: boolean;
      eventsCount: number;
    },
    gzipPayload: Uint8Array
  ): Promise<boolean>;
  flush(useBeacon?: boolean): Promise<void>;
  setReplayStatus(status: ReplayRuntimeStatus): void;
  emitDebug(msg: string, detail?: unknown): void;
}

export interface TrackerPlugin {
  readonly name: string;
  setup(kernel: TrackerKernel): void;
  teardown?(): void;
  onReset?(): void;
  onFlush?(useBeacon?: boolean): void | Promise<void>;
}

export type { EventType, RawTelemetryEvent, ReplayMode };
