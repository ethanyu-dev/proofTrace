import type {
  ErrorStackFrame,
  EventContext,
  EventType,
  ModuleResolution,
  RawTelemetryEvent,
  RemoteSdkConfig,
  ReplayMode,
  SecurityCategory,
  SecurityDirective,
  SecurityEventName,
  SecuritySeverity,
} from '@prooftrace/protocol';
import type { NetworkIgnorePresetName } from './plugins/network-ignore-presets.js';

export type { NetworkIgnorePresetName };

export interface Breadcrumb {
  ts: number;
  category: 'navigation' | 'custom' | 'network' | 'error' | 'ui' | 'console';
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
  /** Set false when a framework adapter (e.g. Next.js App Router) drives pageviews via `trackPageview()`. Default true. */
  autoTrackPageviews?: boolean;
  idleTimeoutMs?: number; // default 60_000
  minRedirectMs?: number; // default 100
  heartbeatIntervalMs?: number; // default 30_000; set 0 to disable periodic active slices
  routerBasename?: string; // e.g. '/product-ops' in Wujie micro-frontend mode
  routeResolver?: RouteResolverFn;
  /** Optional secondary DOM root (e.g. Wujie shadowRoot) to capture scroll/interaction events */
  interactionRoot?: EventTarget | (() => EventTarget | null | undefined);
}

export interface ConsolePluginConfig {
  enabled?: boolean;
  /** Console methods captured into the local breadcrumb ring buffer (default `['warn', 'error']`). Never emitted as standalone events. */
  levels?: Array<'warn' | 'error' | 'info' | 'log'>;
  maxMessageLength?: number; // default 320
}

export interface ErrorFingerprintContext {
  eventName: string;
  errorName: string;
  message: string;
  stack: string;
  frames: ErrorStackFrame[];
  defaultFingerprint: string;
}

export interface ErrorPluginConfig {
  enabled?: boolean;
  maxPerFingerprintPerMin?: number; // default 5
  /** Drop matching errors by message or `ErrorName: message` pattern (string substring or RegExp). */
  ignoreErrors?: Array<string | RegExp>;
  /** Drop errors originating from matching script URLs (string substring or RegExp). */
  denyUrls?: Array<string | RegExp>;
  /** Optional hook to override the canonical grouping fingerprint. Return null/undefined to keep default. */
  beforeFingerprint?: (ctx: ErrorFingerprintContext) => string | null | undefined;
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
  /**
   * Sampling rate (`0..1`) for healthy fast requests (`$api_request`) used as an unbiased denominator
   * for API Health error-rate and P50/P95/P99 latency metrics. Errors, slow requests, and HTTP-200
   * business errors are always captured at 100% (`sample_weight = 1`).
   * Defaults to `1` when `captureAll: true`, otherwise `0` unless overridden locally or via `/v1/config`.
   */
  healthSampleRate?: number;
  /** Optional normalizer to override `normalizeApiRoute()` (e.g. append GraphQL operationName). */
  normalizeEndpoint?: (meta: {
    method: string;
    url: string;
    path: string;
    defaultRoute: string;
  }) => string;
  /** When true, emits structured `$api_action` events for POST/PUT/PATCH/DELETE calls even on HTTP 2xx */
  captureMutations?: boolean;
  /** Optional inspector for APIs returning HTTP 200 with business error payloads (e.g. { code: 400, error: '...' }) */
  inspectJsonError?: (
    body: unknown,
    meta: { method: string; url: string; path: string; status: number }
  ) => JsonErrorInspectionResult | null | undefined;
  /**
   * Built-in third-party analytics, advertising, attribution, and marketing/CRM platform ignore presets.
   * - `true` (default): ignore all built-in platform presets (`google`, `global_ads`, `cn_platforms`, `product_analytics`, `marketing_crm`).
   * - `false`: disable built-in platform presets (only `ignoreUrls` and remote rules apply).
   * - `NetworkIgnorePresetName[]`: enable only selected preset categories.
   */
  ignoreDefaultAnalytics?: boolean | NetworkIgnorePresetName[];
  /**
   * Custom URL / host ignore allowlist merged on top of enabled presets.
   * Supports path/URL substrings (e.g. `'/health'`, `'metrics.example.com'`),
   * wildcard hostnames (e.g. `'*.vendor.com'`), or `RegExp`.
   */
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

export type MicroFrontendRuntime =
  | 'standalone'
  | 'wujie'
  | 'qiankun'
  | 'iframe_same_origin'
  | 'iframe_cross_origin';

export type ReplayRecordingStrategy =
  | 'native'
  | 'host_bridge'
  | 'cross_realm_host'
  | 'custom';

export interface ReplayMicroFrontendConfig {
  /**
   * Recording strategy selection:
   * - 'auto' (default): In Wujie, uses host bridge when installed, otherwise falls back
   *   automatically to the zero-host-change cross-realm full-host recorder.
   *   In qiankun, uses host bridge when installed, otherwise native with single-recorder guard.
   * - 'host_bridge': Require host bridge (falls back to cross_realm/native if absent).
   * - 'cross_realm': Force cross-realm host document recorder (Wujie / same-origin iframe).
   * - 'native': Always call rrweb.record() in the current JS realm.
   */
  strategy?: 'auto' | 'host_bridge' | 'cross_realm' | 'native';
  /** Override auto-detected sub-app base URL (e.g. window.__WUJIE.url) for ShadowRoot CSS URL rewriting. */
  subAppBaseUrl?: string;
  /** Inline <link rel="stylesheet"> inside ShadowRoot and rewrite relative sub-app URLs (default true). */
  inlineShadowStylesheets?: boolean;
  /** Automatically exclude Wujie's hidden 0x0 JS sandbox iframe (default true). */
  excludeWujieSandboxIframe?: boolean;
  /**
   * In Wujie alive / keep-alive mode, automatically pause host recording when <wujie-app>
   * disconnects or becomes hidden so switching to another sub-app won't leak unrelated screens
   * into this project's replay stream (default true).
   */
  autoPauseOnHidden?: boolean;
}

export interface VitalsPluginConfig {
  enabled?: boolean;
  /** Deterministic session sampling rate (0..1) for Web Vitals, LoAF, and $route_perf. Default 1.0. */
  sampleRate?: number;
  /** Capture Long Animation Frames (LoAF) or fallback Long Tasks. Default true. */
  captureLongTasks?: boolean;
  /** Per-minute rate cap for $long_task events. Default 10. */
  maxLongTasksPerMin?: number;
  /** Capture SPA / Wujie soft-navigation `$route_perf` timings. Default true. */
  captureRoutePerf?: boolean;
  /** Minimum task duration in ms to report as a long task. Default 50. */
  longTaskThresholdMs?: number;
}

export interface FrustrationPluginConfig {
  enabled?: boolean;
  /** Clicks within window & radius to emit `$rage_click`. Default 3. */
  rageClickCount?: number;
  /** Time window in ms for rage click detection. Default 1000. */
  rageClickWindowMs?: number;
  /** Pixel radius for rage click clustering. Default 30. */
  rageClickRadiusPx?: number;
  /** Wait time in ms after clicking an interactive element with no effect before emitting `$dead_click`. Default 1500. */
  deadClickTimeoutMs?: number;
  /** CSS selector for elements excluded from frustration detection. Default `[data-pt-no-frustration]`. */
  ignoreSelector?: string;
  /** Optional secondary DOM root (e.g. Wujie shadowRoot); defaults to `lifecycle.interactionRoot`. */
  interactionRoot?: EventTarget | (() => EventTarget | null | undefined);
}

export interface SecurityPluginConfig {
  enabled?: boolean;
  collectCsp?: boolean;
  collectDomTamper?: boolean;
  collectSri?: boolean;
  collectPhishing?: boolean;
  collectExfil?: boolean;
  collectBotSignals?: boolean;
  /** Authorized hostnames for reverse-proxy phishing (AiTM) detection (e.g. `['app.example.com', '*.example.com']`). */
  allowedHosts?: string[];
  /** Authorized script/iframe domains for DOM injection monitoring. */
  allowedScriptDomains?: string[];
  /** Authorized API/connect domains on sensitive routes. */
  allowedConnectDomains?: string[];
  /** Authorized iframe parent origins for clickjacking detection. */
  allowedFrameAncestors?: string[];
  /** Route prefixes treated as sensitive for outbound exfil & clipboard burst monitoring. */
  sensitiveRoutes?: string[];
  /** Per-fingerprint per-minute cap (default 5). */
  maxPerFingerprintPerMin?: number;
  /** Copy events within window on a sensitive route that trigger `$sec_exfil_suspect` (default 5). */
  copyBurstThreshold?: number;
  /** Copy burst window in ms (default 10000). */
  copyBurstWindowMs?: number;
  /** Optional secondary DOM root (e.g. Wujie shadowRoot). */
  interactionRoot?: EventTarget | (() => EventTarget | null | undefined);
}

export interface SecurityEventInput {
  eventName: SecurityEventName;
  category?: SecurityCategory;
  severity?: SecuritySeverity;
  title?: string;
  targetHost?: string;
  apiRoute?: string;
  anomalyKind?: string;
  props?: Record<string, unknown>;
}

export type SecurityDirectiveListener = (directive: SecurityDirective) => void;

export type ReplayMaskInputOptions = Partial<{
  color: boolean;
  date: boolean;
  'datetime-local': boolean;
  email: boolean;
  month: boolean;
  number: boolean;
  range: boolean;
  search: boolean;
  tel: boolean;
  text: boolean;
  time: boolean;
  url: boolean;
  week: boolean;
  textarea: boolean;
  select: boolean;
  password: boolean;
}>;

export type ReplayMaskInputFn = (text: string, element: HTMLElement) => string;

export type ReplayMaskTextFn = (text: string, element: HTMLElement | null) => string;

export interface ReplayPluginConfig {
  enabled?: boolean;
  mode?: ReplayMode; // 'off' | 'sample' | 'on_error' | 'always'
  sampleRate?: number; // 0..1
  /**
   * When true (default) in `sample` mode with `sampleRate > 0`, sessions not selected by baseline
   * sampling automatically fall back to `on_error` 60s local ring-buffer mode so 100% of error
   * sessions still capture video evidence. Set to `false` (or `sampleRate: 0`) to disable recording
   * completely on unsampled sessions.
   */
  errorFallback?: boolean;
  chunkIntervalMs?: number; // default 8_000
  checkoutEveryNms?: number; // default 60_000 (periodic FullSnapshot)
  bufferWindowMs?: number; // default 60_000 (ring buffer for on_error mode)
  postTriggerMs?: number; // default 30_000 (continue uploading after trigger)
  /** Max active upload duration per session in ms before stopping replay for that session (default 30min; 0 = unlimited). */
  maxSessionDurationMs?: number;
  /** Max uploaded chunks per session before stopping replay for that session (default 200; 0 = unlimited). */
  maxSessionChunks?: number;
  /** Max cumulative gzipped upload bytes per session before stopping replay for that session (default 10MB; 0 = unlimited). */
  maxSessionBytes?: number;
  /** When true (default), pauses recording when `document.visibilityState === 'hidden'` and resumes with a keyframe on return. */
  pauseOnHidden?: boolean;
  triggerEvents?: string[]; // custom event names that also flush on_error buffer
  /** When true (default), `$rage_click` and `$dead_click` also trigger retroactive flush in `on_error` mode. */
  triggerOnFrustration?: boolean;
  /** When true (default), high/critical `$security` signals also trigger retroactive 60s forensic replay flush. */
  triggerOnSecurity?: boolean;
  /** Minimum `$security` severity required to trigger forensic replay flush (default `'high'`). */
  securityTriggerSeverity?: SecuritySeverity;
  maskAllInputs?: boolean; // default true (unless maskInputOptions is explicitly specified)
  /** Granular input masking map (active when `maskAllInputs` is not `true`; defaults `password: true`). */
  maskInputOptions?: ReplayMaskInputOptions;
  /** Custom formatter for masked input values (e.g. partial redaction or `[REDACTED]`). */
  maskInputFn?: ReplayMaskInputFn;
  blockClass?: string; // default 'rr-block'
  blockSelector?: string; // CSS selector for elements to block from recording
  maskTextClass?: string; // default 'rr-mask'
  maskTextSelector?: string; // CSS selector for text nodes to mask
  /** Custom formatter for masked text nodes matching `maskTextClass` / `maskTextSelector`. */
  maskTextFn?: ReplayMaskTextFn;
  ignoreClass?: string; // default 'rr-ignore'
  ignoreSelector?: string; // CSS selector for form inputs to ignore
  inlineStylesheet?: boolean; // default true
  collectFonts?: boolean; // default false
  recordCanvas?: boolean; // default false
  recordCrossOriginIframes?: boolean; // default false (enable on both host & cross-origin iframe)
  slimDOMOptions?: boolean | 'all' | Record<string, boolean>;
  errorHandler?: (error: unknown) => void | boolean;
  /**
   * Automatically pause recording when the user has no real input interaction for this duration
   * (default `60_000` ms). Passive DOM mutations (e.g., auto-playing carousels or polling updates)
   * never reset the idle clock. Set `0` to disable idle auto-pause.
   */
  idlePauseMs?: number;
  /**
   * Minimum incremental rrweb events accumulated since the previous FullSnapshot before taking a
   * periodic checkout FullSnapshot in `always` / `sample` mode (default `15`). Prevents uploading
   * identical full DOM snapshots every minute when nothing meaningful happened.
   */
  minEventsBetweenCheckouts?: number;
  /**
   * Buffer initial chunks in memory until the session demonstrates meaningful engagement (real
   * user interaction, SPA navigation, custom event, error/frustration, or `minActivationDwellMs`).
   * Defaults to `true` in `sample` mode (preventing instant bounces and zero-interaction static
   * screenshots from polluting replay storage) and `false` in explicit `always` mode unless opted in.
   */
  requireActivation?: boolean;
  /**
   * Optional visible active dwell duration (ms) that activates deferred `always` / `sample` uploads
   * even without discrete interactions. Default `0` (disabled — requires interaction, navigation,
   * custom event, or error/frustration).
   */
  minActivationDwellMs?: number;
  /** Skip session replay automatically for crawlers/bots and `navigator.webdriver` (default `true`). */
  ignoreBots?: boolean;
  microFrontend?: ReplayMicroFrontendConfig;
  /**
   * When enabled on a host application running ProofTrace, exposes a multiplexed host replay bridge
   * on window.__PROOFTRACE_REPLAY_BRIDGE__ so embedded Wujie/qiankun sub-apps share the host's
   * single rrweb recorder without conflicts.
   */
  exposeHostBridge?: boolean;
}

export interface CircuitBreakerConfig {
  /** Consecutive transient failures before opening the circuit (default 3). */
  failureThreshold?: number;
  /** Initial cooldown duration in milliseconds after circuit opens (default 15000). */
  baseCooldownMs?: number;
  /** Maximum exponential backoff cooldown in milliseconds (default 120000). */
  maxCooldownMs?: number;
}

export interface FlushOptions {
  /** Maximum milliseconds to wait for flush completion before resolving (defaults to tracker `flushTimeoutMs`). */
  timeoutMs?: number;
}

export type IngestRegion = 'global' | 'cn' | 'auto';

export interface TrackerConfig {
  apiKey: string;
  /**
   * Explicit base ingest URL (e.g. `https://ingest-cn.prooftrace.dev` or `/__pt`).
   * Always takes highest precedence over `region`.
   * Defaults to `DEFAULT_INGEST_ENDPOINT` (`https://ingest.prooftrace.dev`) when both `endpoint` and `region` are omitted.
   */
  endpoint?: string;
  /**
   * Preset ingest routing region used when `endpoint` is omitted.
   * - `'global'` (default): `https://ingest.prooftrace.dev`
   * - `'cn'`: `https://ingest-cn.prooftrace.dev` (with automatic fallback to `https://ingest.prooftrace.dev`)
   * - `'auto'`: picks `https://ingest-cn.prooftrace.dev` for China mainland timezones and `https://ingest.prooftrace.dev` elsewhere, with mutual failover.
   */
  region?: IngestRegion;
  /**
   * Ordered backup ingest base URLs tried automatically if the active endpoint suffers consecutive
   * transient network/timeout/5xx failures. Populated automatically when using `region: 'cn' | 'auto'`
   * without an explicit `endpoint`.
   */
  fallbackEndpoints?: string[];
  release?: string;
  batchSize?: number; // default 15
  flushIntervalMs?: number; // default 3000
  /** Per-request HTTP timeout in milliseconds for `/v1/e`, `/v1/r`, and `/v1/config` (default 5000). */
  requestTimeoutMs?: number;
  /** Maximum milliseconds `flush()` / `reset()` / `unmount()` waits before resolving (default 1500). */
  flushTimeoutMs?: number;
  /** Maximum concurrent in-flight HTTP requests to ingest gateway (default 3). */
  maxInFlightRequests?: number;
  /** Maximum in-memory queued events before evicting oldest (default 500). */
  maxQueueSize?: number;
  /** Minimum delay in ms between consecutive IndexedDB offline batches during replay (default 800; 0 disables pacing). */
  offlineDrainIntervalMs?: number;
  /** Circuit breaker configuration to shed load cleanly during ingest outages. */
  circuitBreaker?: CircuitBreakerConfig;
  sessionTimeoutMs?: number; // default 30 * 60 * 1000
  cookieDomain?: string;
  debug?: boolean;
  /**
   * Sync project-level replay settings (`replay_mode`, `replay_sample_rate`) from ingest gateway
   * (`GET /v1/config` and `/v1/e` responses) so Project Settings changes take effect automatically.
   * Defaults to `true` when replay is enabled (`replay.enabled !== false`).
   */
  remoteConfig?: boolean;
  lifecycle?: LifecyclePluginConfig;
  console?: ConsolePluginConfig;
  error?: ErrorPluginConfig;
  network?: NetworkPluginConfig;
  vitals?: VitalsPluginConfig;
  frustration?: FrustrationPluginConfig;
  security?: SecurityPluginConfig;
  replay?: ReplayPluginConfig;
  plugins?: TrackerPlugin[];
}

export interface ResolvedTrackerConfig extends TrackerConfig {
  endpoint: string;
  region: IngestRegion;
  fallbackEndpoints: string[];
}

export interface ReplayRuntimeStatus {
  mode: ReplayMode;
  sampleRate?: number;
  active: boolean;
  triggered: boolean;
  /** True when in `sample` mode, not baseline-sampled, and standing by in `on_error` ring-buffer fallback. */
  fallbackActive?: boolean;
  /** True once continuous upload has activated (either immediately or after engagement in deferred activation mode). */
  activated?: boolean;
  bufferedChunks: number;
  uploadedChunks: number;
  uploadedBytes?: number;
  capReached?: boolean;
  capReason?: 'duration' | 'chunks' | 'bytes';
  runtime?: MicroFrontendRuntime;
  strategy?: ReplayRecordingStrategy;
  paused?: boolean;
  pauseReason?: 'manual' | 'hidden' | 'idle' | 'wujie_hidden' | 'session_cap' | 'bot';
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
  readonly config: Readonly<ResolvedTrackerConfig>;
  getContext(): EventContext;
  getSessionId(): string;
  ensureFreshSession?(now?: number): boolean;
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
      sessionId?: string;
      tabId?: string;
      chunkIndex: number;
      startClientTs: number;
      endClientTs: number;
      hasFullSnapshot: boolean;
      eventsCount: number;
      useBeacon?: boolean;
    },
    gzipPayload: Uint8Array
  ): Promise<boolean>;
  canSendTelemetry?(): boolean;
  canSendReplay?(): boolean;
  flush(useBeacon?: boolean, options?: FlushOptions): Promise<void>;
  setReplayStatus(status: ReplayRuntimeStatus): void;
  emitDebug(msg: string, detail?: unknown): void;
}

export interface TrackerPlugin {
  readonly name: string;
  setup(kernel: TrackerKernel): void;
  teardown?(): void;
  onReset?(): void;
  onSessionRotated?(): void;
  onFlush?(useBeacon?: boolean): void | Promise<void>;
}

export type {
  ErrorStackFrame,
  EventType,
  ModuleResolution,
  RawTelemetryEvent,
  RemoteSdkConfig,
  ReplayMode,
  SecurityCategory,
  SecurityDirective,
  SecurityEventName,
  SecuritySeverity,
};
