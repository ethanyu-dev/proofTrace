import React, { useEffect, useMemo, useRef } from 'react';
import { useParams, usePathname } from 'next/navigation';
import {
  ProofTraceErrorBoundary,
  ProofTraceProvider,
  useProofTrace,
  type ProofTraceErrorBoundaryProps,
  type ProofTraceProviderProps,
} from '@prooftrace/sdk-react';
import {
  CN_INGEST_ENDPOINT,
  DEFAULT_INGEST_ENDPOINT,
  resolveIngestEndpoints,
  type IngestRegion,
  type ReplayMode,
  type RouteResolverContext,
  type TrackerConfig,
} from '@prooftrace/sdk-web';
import {
  normalizeNextRoutePath,
  resolveNextModule,
  type NextRouteParams,
} from './route-normalize.js';

declare const __PROOFTRACE_NEXTJS_SDK_VERSION__: string | undefined;

export const NEXTJS_SDK_NAME = '@prooftrace/sdk-nextjs';
export const NEXTJS_SDK_VERSION: string =
  typeof __PROOFTRACE_NEXTJS_SDK_VERSION__ === 'string'
    ? __PROOFTRACE_NEXTJS_SDK_VERSION__
    : '0.3.0';

const VALID_REPLAY_MODES = new Set<ReplayMode>(['off', 'sample', 'on_error', 'always']);
const VALID_REGIONS = new Set<IngestRegion>(['global', 'cn', 'auto']);

function parseIngestRegion(raw: string | undefined): IngestRegion | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase() as IngestRegion;
  return VALID_REGIONS.has(trimmed) ? trimmed : undefined;
}

function parseReplayMode(raw: string | undefined): ReplayMode | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim() as ReplayMode;
  return VALID_REPLAY_MODES.has(trimmed) ? trimmed : undefined;
}

function parseSampleRate(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return undefined;
  return Math.max(0, Math.min(1, num));
}

function normalizeProxyPath(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export interface ProofTraceNextProviderProps
  extends Omit<ProofTraceProviderProps, 'apiKey' | 'endpoint' | 'release'> {
  /** Defaults to `process.env.NEXT_PUBLIC_PROOFTRACE_API_KEY`. */
  apiKey?: string;
  /**
   * Explicit ingest endpoint. When omitted:
   * 1. If `useProxy !== false` and a proxy path is configured (`proxyPath` or `NEXT_PUBLIC_PROOFTRACE_PROXY_PATH`),
   *    routes via same-origin `${window.location.origin}${proxyPath}` to bypass ad-blockers & CORS.
   * 2. Otherwise falls back to `process.env.NEXT_PUBLIC_PROOFTRACE_ENDPOINT` or `https://ingest.prooftrace.dev`.
   */
  endpoint?: string;
  /** Same-origin proxy prefix configured in `withProofTrace()` (defaults to `NEXT_PUBLIC_PROOFTRACE_PROXY_PATH`). */
  proxyPath?: string;
  /** Whether to prefer the same-origin `withProofTrace` proxy when available (default `true`). */
  useProxy?: boolean;
  /** Defaults to `process.env.NEXT_PUBLIC_PROOFTRACE_RELEASE`. */
  release?: string;
  /** Shorthand for `config.replay.mode` (defaults to `NEXT_PUBLIC_PROOFTRACE_REPLAY_MODE` or `'on_error'`; overridden by Project Settings when `remoteConfig !== false`). */
  replayMode?: ReplayMode;
  /** Shorthand for `config.replay.sampleRate` (`0..1`, defaults to `NEXT_PUBLIC_PROOFTRACE_REPLAY_SAMPLE_RATE`). */
  replaySampleRate?: number;
  /**
   * Automatically normalize Next.js dynamic route segments (e.g. `/blog/launch` -> `/blog/[slug]`)
   * via `usePathname()` + `useParams()` without calling `useSearchParams()` (preserves SSG/ISR).
   * Defaults to `true`.
   */
  normalizeDynamicRoutes?: boolean;
  /**
   * Optional fallback UI to wrap children in a built-in `ProofTraceErrorBoundary`.
   * Omit if you prefer mounting `<ProofTraceErrorBoundary>` explicitly.
   */
  errorBoundaryFallback?: ProofTraceErrorBoundaryProps['fallback'];
}

/**
 * Emits pageviews AFTER React commits Next.js App Router `usePathname()` + `useParams()`,
 * eliminating the race where `history.pushState` fires before dynamic route params update.
 */
const NextAppRouterRouteSync: React.FC<{
  pathname: string | null;
  paramsSignature: string;
}> = ({ pathname, paramsSignature }) => {
  const { tracker } = useProofTrace();

  useEffect(() => {
    if (!tracker || typeof window === 'undefined') return;
    // Construct href aligned with committed Next.js pathname (preserves query/hash)
    const search = window.location.search || '';
    const hash = window.location.hash || '';
    const href = pathname
      ? `${window.location.origin}${pathname.startsWith('/') ? pathname : `/${pathname}`}${search}${hash}`
      : window.location.href;
    tracker.trackPageview(href);
  }, [tracker, pathname, paramsSignature]);

  return null;
};

export const ProofTraceNextProvider: React.FC<ProofTraceNextProviderProps> = ({
  apiKey,
  endpoint,
  region,
  fallbackEndpoints,
  proxyPath,
  useProxy = true,
  release,
  replayMode,
  replaySampleRate,
  normalizeDynamicRoutes = true,
  errorBoundaryFallback,
  config,
  globalProperties,
  autoTrackDeclarativeEvents = true,
  children,
  ...rest
}) => {
  // Static `process.env.NEXT_PUBLIC_*` reads so Webpack / Turbopack inline them into the client bundle
  const envApiKey =
    typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_PROOFTRACE_API_KEY : undefined;
  const envEndpoint =
    typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_PROOFTRACE_ENDPOINT : undefined;
  const envRegion =
    typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_PROOFTRACE_REGION : undefined;
  const envProxyPath =
    typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_PROOFTRACE_PROXY_PATH : undefined;
  const envRelease =
    typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_PROOFTRACE_RELEASE : undefined;
  const envReplayMode =
    typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_PROOFTRACE_REPLAY_MODE : undefined;
  const envReplaySampleRate =
    typeof process !== 'undefined'
      ? process.env.NEXT_PUBLIC_PROOFTRACE_REPLAY_SAMPLE_RATE
      : undefined;

  // Deliberately avoids `useSearchParams()` so root `app/layout.tsx` remains SSG/ISR friendly without <Suspense>
  const pathname = usePathname();
  const params = useParams();

  const routeSnapshotRef = useRef<{ pathname: string | null; params: NextRouteParams }>({
    pathname,
    params,
  });
  routeSnapshotRef.current = { pathname, params };

  const resolvedApiKey = (apiKey ?? envApiKey ?? '').trim();
  const resolvedRelease = (release ?? envRelease ?? '').trim() || undefined;
  const resolvedProxy = normalizeProxyPath(proxyPath ?? envProxyPath);

  const resolvedRegion = region ?? config?.region ?? parseIngestRegion(envRegion);

  const resolvedEndpoint = useMemo(() => {
    if (endpoint?.trim()) return endpoint.trim();
    if (useProxy && resolvedProxy && typeof window !== 'undefined' && window.location?.origin) {
      return `${window.location.origin}${resolvedProxy}`;
    }
    if (envEndpoint?.trim()) return envEndpoint.trim();
    return resolveIngestEndpoints({ region: resolvedRegion }).endpoint;
  }, [endpoint, useProxy, resolvedProxy, envEndpoint, resolvedRegion]);

  const resolvedFallbacks = useMemo(() => {
    if (fallbackEndpoints !== undefined) return fallbackEndpoints;
    if (config?.fallbackEndpoints !== undefined) return config.fallbackEndpoints;
    if (endpoint?.trim() || envEndpoint?.trim() || (useProxy && resolvedProxy)) {
      return undefined;
    }
    const preset = resolveIngestEndpoints({ region: resolvedRegion });
    return preset.fallbackEndpoints.length > 0 ? preset.fallbackEndpoints : undefined;
  }, [fallbackEndpoints, config?.fallbackEndpoints, endpoint, envEndpoint, useProxy, resolvedProxy, resolvedRegion]);

  const userRouteResolverRef = useRef(config?.lifecycle?.routeResolver);
  userRouteResolverRef.current = config?.lifecycle?.routeResolver;

  const mergedConfig = useMemo<Omit<TrackerConfig, 'apiKey' | 'endpoint' | 'release'>>(() => {
    const effectiveReplayMode =
      replayMode ?? config?.replay?.mode ?? parseReplayMode(envReplayMode) ?? 'on_error';
    const effectiveSampleRate =
      replaySampleRate ?? config?.replay?.sampleRate ?? parseSampleRate(envReplaySampleRate);

    const nextRouteResolver = normalizeDynamicRoutes
      ? (ctx: RouteResolverContext) => {
          const custom = userRouteResolverRef.current?.(ctx);
          if (custom) return custom;
          const snap = routeSnapshotRef.current;
          if (!snap.params || Object.keys(snap.params).length === 0) return null;
          // Match exact pathname or Next.js basePath-prefixed pathname
          const targetPath =
            snap.pathname &&
            (snap.pathname === ctx.pathname ||
              snap.pathname === ctx.normalizedPath ||
              ctx.pathname.endsWith(snap.pathname))
              ? snap.pathname
              : null;
          if (snap.pathname && !targetPath) {
            return null;
          }
          return resolveNextModule(targetPath || ctx.normalizedPath, snap.params);
        }
      : config?.lifecycle?.routeResolver;

    const useNextRouterSync =
      normalizeDynamicRoutes && config?.lifecycle?.autoTrackPageviews !== true;

    return {
      ...config,
      lifecycle: {
        heartbeatIntervalMs: 30_000,
        idleTimeoutMs: 60_000,
        ...(config?.lifecycle ?? {}),
        ...(useNextRouterSync ? { autoTrackPageviews: false } : {}),
        routeResolver: nextRouteResolver,
      },
      replay: {
        ...(config?.replay?.maskAllInputs === undefined &&
        config?.replay?.maskInputOptions === undefined
          ? { maskAllInputs: true }
          : {}),
        ...(config?.replay ?? {}),
        ...(config?.replay?.enabled !== undefined ? { enabled: config.replay.enabled } : {}),
        mode: effectiveReplayMode,
        ...(effectiveSampleRate !== undefined ? { sampleRate: effectiveSampleRate } : {}),
      },
    };
  }, [config, replayMode, replaySampleRate, envReplayMode, envReplaySampleRate, normalizeDynamicRoutes]);

  const useNextRouterSync =
    normalizeDynamicRoutes && config?.lifecycle?.autoTrackPageviews !== true;
  const paramsSignature = useMemo(() => {
    try {
      return params ? JSON.stringify(params) : '';
    } catch {
      return '';
    }
  }, [params]);

  const mergedGlobalProps = useMemo(
    () => ({
      framework: 'nextjs',
      ...(globalProperties ?? {}),
    }),
    [globalProperties]
  );

  const content =
    errorBoundaryFallback !== undefined ? (
      <ProofTraceErrorBoundary fallback={errorBoundaryFallback}>{children}</ProofTraceErrorBoundary>
    ) : (
      children
    );

  return (
    <ProofTraceProvider
      {...rest}
      apiKey={resolvedApiKey}
      endpoint={resolvedEndpoint}
      region={resolvedRegion}
      fallbackEndpoints={resolvedFallbacks}
      release={resolvedRelease}
      config={mergedConfig}
      globalProperties={mergedGlobalProps}
      autoTrackDeclarativeEvents={autoTrackDeclarativeEvents}
    >
      {useNextRouterSync ? (
        <NextAppRouterRouteSync pathname={pathname} paramsSignature={paramsSignature} />
      ) : null}
      {content}
    </ProofTraceProvider>
  );
};

export {
  ALL_NETWORK_IGNORE_PRESET_NAMES,
  CN_INGEST_ENDPOINT,
  DEFAULT_INGEST_ENDPOINT,
  DEFAULT_THIRD_PARTY_IGNORE_URLS,
  NETWORK_IGNORE_PRESETS,
  resolveIngestEndpoints,
  resolveNetworkIgnorePatterns,
  ProofTraceContext,
  ProofTraceProvider,
  ProofTraceErrorBoundary,
  TrackClick,
  useProofTrace,
  useTrack,
  useTrackExposure,
  useSubModule,
  useProofTraceIdentity,
  createTypedProofTraceHooks,
  getActiveProofTraceTracker,
  setActiveProofTraceTracker,
} from '@prooftrace/sdk-react';
export { normalizeNextRoutePath, resolveNextModule, type NextRouteParams };
export type {
  ApiActionInput,
  BehaviorTracker,
  CircuitBreakerConfig,
  FlushOptions,
  IngestRegion,
  ModuleResolution,
  NetworkIgnorePresetName,
  ProofTraceContextValue,
  ProofTraceErrorBoundaryFallbackProps,
  ProofTraceErrorBoundaryProps,
  ProofTraceEventMap,
  ProofTraceProviderProps,
  ProofTraceUser,
  RawTelemetryEvent,
  RemoteSdkConfig,
  ReplayMaskInputFn,
  ReplayMaskInputOptions,
  ReplayMaskTextFn,
  ReplayMode,
  TrackClickProps,
  TrackExposureOptions,
  TrackerConfig,
  TrackerStateSnapshot,
  UseTrackReturn,
} from '@prooftrace/sdk-react';
