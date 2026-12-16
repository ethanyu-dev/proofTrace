import type {
  EventContext,
  EventType,
  ModuleResolution,
  RawTelemetryEvent,
  ReplayMode,
} from '@prooftrace/protocol';

export interface Breadcrumb {
  ts: number;
  category: 'navigation' | 'custom' | 'network' | 'error' | 'ui';
  message: string;
  data?: Record<string, unknown>;
}

export interface RouteResolverContext {
  href: string;
  pathname: string;
  normalizedPath: string;
  search: string;
  hash: string;
}

export type RouteResolverFn = (
  ctx: RouteResolverContext
) => Partial<ModuleResolution> | null | undefined;

export interface LifecyclePluginConfig {
  enabled?: boolean;
  idleTimeoutMs?: number; // default 60_000
  minRedirectMs?: number; // default 100
  heartbeatIntervalMs?: number; // default 30_000; set 0 to disable periodic active slices
  routerBasename?: string; // e.g. '/product-ops' in Wujie micro-frontend mode
  routeResolver?: RouteResolverFn;
  /** Optional secondary DOM root (e.g. Wujie shadowRoot) to capture scroll/interaction events */
  interactionRoot?: EventTarget | (() => EventTarget | null | undefined);
}

export interface ErrorPluginConfig {
  enabled?: boolean;
  maxPerFingerprintPerMin?: number; // default 5
}

export interface JsonErrorInspectionResult {
  isError: boolean;
  code?: string | number;
  message?: string;
}

export interface NetworkPluginConfig {
  enabled?: boolean;
  slowThresholdMs?: number; // default 2000
  captureAll?: boolean; // default false (capture errors & slow requests only)
  /** When true, emits structured `$api_action` events for POST/PUT/PATCH/DELETE calls even on HTTP 2xx */
  captureMutations?: boolean;
  /** Optional inspector for APIs returning HTTP 200 with business error payloads (e.g. { code: 400, error: '...' }) */
  inspectJsonError?: (
    body: unknown,
    meta: { method: string; url: string; path: string; status: number }
  ) => JsonErrorInspectionResult | null | undefined;
  ignoreUrls?: Array<string | RegExp>;
}

export interface ApiActionInput {
  method: string;
  apiPath: string;
  apiUrl?: string;
  durationMs: number;
  httpStatus: number;
  bizSuccess: boolean;
  bizErrorCode?: string | number;
  bizErrorMessage?: string;
  isMutation?: boolean;
  category?: 'write' | 'ai_tool' | 'batch' | 'read';
  entityType?: string;
  entityId?: string;
  traceId?: string;
  extraProps?: Record<string, unknown>;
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
  getCurrentModuleContext(): ModuleResolution | null;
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

export type { EventType, ModuleResolution, RawTelemetryEvent, ReplayMode };
