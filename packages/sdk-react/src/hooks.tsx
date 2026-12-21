import React, { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import type { ApiActionInput, FlushOptions } from '@prooftrace/sdk-web';
import { ProofTraceContext } from './provider.js';
import type {
  ProofTraceContextValue,
  ProofTraceEventMap,
  ProofTraceUser,
  TrackClickProps,
  TrackExposureOptions,
  UseTrackReturn,
} from './types.js';

function safeSignature(obj: unknown): string {
  if (!obj) return '';
  try {
    return JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch {
    return String(Date.now());
  }
}

/**
 * Returns the active ProofTrace tracker instance and readiness flag from `ProofTraceProvider`.
 */
export function useProofTrace(): ProofTraceContextValue {
  return useContext(ProofTraceContext);
}

/**
 * Returns memoized telemetry helpers (`track`, `trackAndFlush`, `trackApiAction`, `identify`, `reset`, `setSubModule`, `captureException`, `flush`).
 * Pass a custom `TEventMap` generic for compile-time event name & property validation.
 */
export function useTrack<
  TEventMap extends ProofTraceEventMap = ProofTraceEventMap,
>(): UseTrackReturn<TEventMap> {
  const { tracker, isReady } = useProofTrace();

  const track = useCallback(
    <K extends keyof TEventMap & string>(
      eventName: K,
      ...args: [undefined] extends [TEventMap[K]] ? [props?: TEventMap[K]] : [props: TEventMap[K]]
    ) => {
      if (!tracker) return null;
      return tracker.track(eventName, args[0] as Record<string, unknown> | undefined);
    },
    [tracker]
  );

  const trackAndFlush = useCallback(
    async <K extends keyof TEventMap & string>(
      eventName: K,
      ...args: [undefined] extends [TEventMap[K]] ? [props?: TEventMap[K]] : [props: TEventMap[K]]
    ) => {
      if (!tracker) return null;
      const ev = tracker.track(eventName, args[0] as Record<string, unknown> | undefined);
      try {
        await tracker.flush();
      } catch {
        // Telemetry flush failures must never interrupt host app flows
      }
      return ev;
    },
    [tracker]
  );

  const trackApiAction = useCallback(
    (input: ApiActionInput) => {
      if (!tracker) return null;
      return tracker.trackApiAction(input);
    },
    [tracker]
  );

  const identify = useCallback(
    (userId: string, traits?: Record<string, unknown>) => {
      if (!tracker) return null;
      return tracker.identify(userId, traits);
    },
    [tracker]
  );

  const reset = useCallback(async () => {
    if (!tracker) return;
    try {
      await tracker.reset();
    } catch {
      // Telemetry reset failures must never block host logout flows
    }
  }, [tracker]);

  const setSubModule = useCallback(
    (subModule: string, meta?: Record<string, unknown>) => {
      tracker?.setSubModule(subModule, meta);
    },
    [tracker]
  );

  const captureException = useCallback(
    (err: unknown, extraProps?: Record<string, unknown>) => {
      tracker?.captureException(err, extraProps);
    },
    [tracker]
  );

  const flush = useCallback(
    async (useBeacon = false, options?: FlushOptions) => {
      if (!tracker) return;
      try {
        await tracker.flush(useBeacon, options);
      } catch {
        // Telemetry flush failures must never propagate to callers
      }
    },
    [tracker]
  );

  return useMemo(
    () => ({
      tracker,
      isReady,
      track,
      trackAndFlush,
      trackApiAction,
      identify,
      reset,
      setSubModule,
      captureException,
      flush,
    }),
    [
      tracker,
      isReady,
      track,
      trackAndFlush,
      trackApiAction,
      identify,
      reset,
      setSubModule,
      captureException,
      flush,
    ]
  );
}

/**
 * Reports an exposure/impression event once per `(enabled=true, key)` cycle.
 * Built-in `useRef` guard prevents duplicate events under React 18/19 StrictMode and re-renders.
 */
export function useTrackExposure<
  TEventMap extends ProofTraceEventMap = ProofTraceEventMap,
  K extends keyof TEventMap & string = keyof TEventMap & string,
>(eventName: K, props?: TEventMap[K], options?: TrackExposureOptions): void {
  const { tracker } = useProofTrace();
  const enabled = options?.enabled ?? true;
  const dedupeKey = options?.key;
  const reportedKeyRef = useRef<string | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  useEffect(() => {
    if (!enabled) {
      reportedKeyRef.current = null;
      return;
    }
    if (!tracker) return;

    const currentCycleKey = `${eventName}::${dedupeKey ?? 'default'}`;
    if (reportedKeyRef.current === currentCycleKey) return;
    reportedKeyRef.current = currentCycleKey;

    tracker.track(eventName, propsRef.current as Record<string, unknown> | undefined);
  }, [tracker, enabled, eventName, dedupeKey]);
}

/**
 * Syncs an active in-page sub-module / tab identifier with ProofTrace (`$subview` + active dwell slicing).
 */
export function useSubModule(
  subModule: string | null | undefined,
  meta?: Record<string, unknown>
): void {
  const { tracker } = useProofTrace();
  const metaSignature = safeSignature(meta);

  useEffect(() => {
    if (!tracker || !subModule?.trim()) return;
    tracker.setSubModule(subModule, meta);
    return () => {
      tracker.setSubModule('');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tracker, subModule, metaSignature]);
}

/**
 * Syncs authenticated user identity from inside a nested auth provider.
 * Automatically calls `reset()` when `user` transitions from a signed-in user to `null`.
 */
export function useProofTraceIdentity(user: ProofTraceUser | null | undefined): void {
  const { tracker } = useProofTrace();
  const lastIdRef = useRef<string | null>(null);
  const lastTraitsRef = useRef<string>('');
  const userId = user?.id?.trim() || '';
  const traitsSignature = safeSignature(user?.traits);

  useEffect(() => {
    if (!tracker) return;
    if (userId) {
      if (lastIdRef.current !== userId || lastTraitsRef.current !== traitsSignature) {
        lastIdRef.current = userId;
        lastTraitsRef.current = traitsSignature;
        tracker.identify(userId, user?.traits);
      }
    } else if (user === null && lastIdRef.current) {
      lastIdRef.current = null;
      lastTraitsRef.current = '';
      void tracker.reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tracker, userId, traitsSignature, user === null]);
}

/**
 * Declarative wrapper that emits a custom event whenever its children are clicked.
 */
export function TrackClick<
  TEventMap extends ProofTraceEventMap = ProofTraceEventMap,
  K extends keyof TEventMap & string = keyof TEventMap & string,
>({
  event,
  props,
  flush = false,
  as = 'span',
  className,
  style,
  children,
}: TrackClickProps<TEventMap, K>): React.ReactElement {
  const { tracker } = useProofTrace();

  const handleClick = useCallback(() => {
    if (!tracker) return;
    tracker.track(event, props as Record<string, unknown> | undefined);
    if (flush) {
      void tracker.flush(true);
    }
  }, [tracker, event, props, flush]);

  const Wrapper = as;
  return (
    <Wrapper className={className} style={style} onClick={handleClick}>
      {children}
    </Wrapper>
  );
}

/**
 * Factory creating project-scoped strongly-typed hooks & components bound to your `AppEventMap`.
 */
export function createTypedProofTraceHooks<TEventMap extends ProofTraceEventMap>() {
  return {
    useTrack: () => useTrack<TEventMap>(),
    useTrackExposure: <K extends keyof TEventMap & string>(
      eventName: K,
      props?: TEventMap[K],
      options?: TrackExposureOptions
    ) => useTrackExposure<TEventMap, K>(eventName, props, options),
    TrackClick: <K extends keyof TEventMap & string>(
      componentProps: TrackClickProps<TEventMap, K>
    ) => <TrackClick<TEventMap, K> {...componentProps} />,
  };
}
