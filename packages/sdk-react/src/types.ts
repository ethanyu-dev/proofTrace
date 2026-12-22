import type React from 'react';
import type {
  ApiActionInput,
  BehaviorTracker,
  FlushOptions,
  IngestRegion,
  RawTelemetryEvent,
  TrackerConfig,
} from '@prooftrace/sdk-web';

export interface ProofTraceUser {
  id: string;
  traits?: Record<string, unknown>;
}

export type ProofTraceEventMap = Record<string, Record<string, unknown> | undefined>;

export interface ProofTraceContextValue {
  tracker: BehaviorTracker | null;
  isReady: boolean;
}

export interface ProofTraceProviderProps {
  /** Public project ingest API key (pk_test_* or pk_live_*). When omitted/empty, tracking is a safe no-op. */
  apiKey?: string;
  /** Ingest gateway base URL (defaults to https://ingest.prooftrace.dev or proxy path). Always takes precedence over `region`. */
  endpoint?: string;
  /** Preset ingest routing region when `endpoint` is omitted (`'global'` | `'cn'` | `'auto'`, default `'global'`). */
  region?: IngestRegion;
  /** Ordered backup ingest base URLs used for automatic failover on consecutive transient errors. */
  fallbackEndpoints?: string[];
  /** Release version string (e.g. 'marketing-web@1.2.0'). */
  release?: string;
  /** Toggle tracking on/off without unmounting children (default true). */
  enabled?: boolean;
  /** Additional @prooftrace/sdk-web TrackerConfig options (lifecycle, network, replay, etc.). */
  config?: Omit<TrackerConfig, 'apiKey' | 'endpoint' | 'release'>;
  /** Global properties attached to every event (e.g. { brand, app_env }). */
  globalProperties?: Record<string, unknown>;
  /**
   * Optional authenticated user object.
   * Passing a user with `id` calls `tracker.identify()`; transitioning from an identified user
   * back to `null` automatically calls `tracker.reset()` to prevent cross-account mixing.
   */
  user?: ProofTraceUser | null;
  /**
   * Automatically capture clicks on any DOM element with `data-pt-event="<event_name>"`
   * (with optional JSON `data-pt-props` or `data-pt-prop-*` attributes). Defaults to `true`.
   */
  autoTrackDeclarativeEvents?: boolean;
  /** Optional externally managed tracker instance (overrides auto-creation). */
  tracker?: BehaviorTracker | null;
  /** Invoked once the tracker instance is initialized on the client. */
  onTrackerReady?: (tracker: BehaviorTracker) => void;
  children: React.ReactNode;
}

export interface ProofTraceErrorBoundaryFallbackProps {
  error: Error;
  reset: () => void;
}

export interface ProofTraceErrorBoundaryProps {
  children: React.ReactNode;
  fallback?: React.ReactNode | ((props: ProofTraceErrorBoundaryFallbackProps) => React.ReactNode);
  extraProps?: Record<string, unknown>;
  onError?: (error: Error, info: React.ErrorInfo) => void;
}

export interface TrackExposureOptions {
  /** Only emit when true (e.g. modal `open` state). Defaults to `true`. */
  enabled?: boolean;
  /** Optional deduplication key; changing it allows re-reporting exposure. */
  key?: string | number;
}

export interface TrackClickProps<
  TEventMap extends ProofTraceEventMap = ProofTraceEventMap,
  K extends keyof TEventMap & string = keyof TEventMap & string,
> {
  event: K;
  props?: TEventMap[K];
  /** Flush event queue immediately after tracking (recommended before external link navigations). */
  flush?: boolean;
  /** Wrapper element type (default `'span'`). */
  as?: 'span' | 'div';
  className?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
}

export interface UseTrackReturn<TEventMap extends ProofTraceEventMap = ProofTraceEventMap> {
  tracker: BehaviorTracker | null;
  isReady: boolean;
  track: <K extends keyof TEventMap & string>(
    eventName: K,
    ...args: [undefined] extends [TEventMap[K]] ? [props?: TEventMap[K]] : [props: TEventMap[K]]
  ) => RawTelemetryEvent | null;
  trackAndFlush: <K extends keyof TEventMap & string>(
    eventName: K,
    ...args: [undefined] extends [TEventMap[K]] ? [props?: TEventMap[K]] : [props: TEventMap[K]]
  ) => Promise<RawTelemetryEvent | null>;
  trackApiAction: (input: ApiActionInput) => RawTelemetryEvent | null;
  identify: (userId: string, traits?: Record<string, unknown>) => RawTelemetryEvent | null;
  reset: () => Promise<void>;
  setSubModule: (subModule: string, meta?: Record<string, unknown>) => void;
  captureException: (err: unknown, extraProps?: Record<string, unknown>) => void;
  flush: (useBeacon?: boolean, options?: FlushOptions) => Promise<void>;
}
