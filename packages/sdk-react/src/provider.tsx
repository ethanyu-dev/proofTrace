import React, { Component, createContext, useEffect, useMemo, useRef, useState } from 'react';
import type { BehaviorTracker } from '@prooftrace/sdk-web';
import {
  acquireSingletonTracker,
  getActiveProofTraceTracker,
  parseDeclarativeClickTarget,
  setActiveProofTraceTracker,
} from './singleton.js';
import type {
  ProofTraceContextValue,
  ProofTraceErrorBoundaryProps,
  ProofTraceProviderProps,
} from './types.js';

function safeSignature(obj: unknown): string {
  if (!obj) return '';
  try {
    return JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch {
    return String(Date.now());
  }
}

export const ProofTraceContext = createContext<ProofTraceContextValue>({
  tracker: null,
  isReady: false,
});

export const ProofTraceProvider: React.FC<ProofTraceProviderProps> = ({
  apiKey,
  endpoint,
  region,
  fallbackEndpoints,
  release,
  enabled = true,
  config,
  globalProperties,
  user,
  autoTrackDeclarativeEvents = true,
  tracker: externalTracker,
  onTrackerReady,
  children,
}) => {
  const [tracker, setTracker] = useState<BehaviorTracker | null>(() => externalTracker ?? null);
  const configRef = useRef(config);
  configRef.current = config;
  const globalPropsRef = useRef(globalProperties);
  globalPropsRef.current = globalProperties;
  const onReadyRef = useRef(onTrackerReady);
  onReadyRef.current = onTrackerReady;
  const notifiedTrackerRef = useRef<BehaviorTracker | null>(null);
  const lastIdentifiedUserRef = useRef<string | null>(null);
  const lastIdentifiedTraitsRef = useRef<string>('');

  // 1. Acquire StrictMode- & HMR-safe tracker instance on client mount
  useEffect(() => {
    if (typeof window === 'undefined') return;

    if (!enabled) {
      setTracker(null);
      return;
    }

    if (externalTracker) {
      if (globalPropsRef.current) {
        externalTracker.setGlobalProperties(globalPropsRef.current);
      }
      setActiveProofTraceTracker(externalTracker);
      setTracker(externalTracker);
      if (notifiedTrackerRef.current !== externalTracker) {
        notifiedTrackerRef.current = externalTracker;
        onReadyRef.current?.(externalTracker);
      }
      return () => {
        if (getActiveProofTraceTracker() === externalTracker) {
          setActiveProofTraceTracker(null);
        }
      };
    }

    const trimmedKey = apiKey?.trim();
    if (!trimmedKey) {
      setTracker(null);
      return;
    }

    let acquired: { tracker: BehaviorTracker; release: () => void };
    try {
      acquired = acquireSingletonTracker({
        ...(configRef.current ?? {}),
        apiKey: trimmedKey,
        ...(endpoint !== undefined ? { endpoint } : {}),
        ...(region !== undefined ? { region } : {}),
        ...(fallbackEndpoints !== undefined ? { fallbackEndpoints } : {}),
        ...(release !== undefined ? { release } : {}),
      });
    } catch {
      setTracker(null);
      return;
    }

    const { tracker: instance, release: releaseSingleton } = acquired;

    if (globalPropsRef.current) {
      instance.setGlobalProperties(globalPropsRef.current);
    }

    setTracker(instance);
    if (notifiedTrackerRef.current !== instance) {
      notifiedTrackerRef.current = instance;
      onReadyRef.current?.(instance);
    }

    return () => {
      releaseSingleton();
    };
  }, [apiKey, endpoint, region, release, enabled, externalTracker]);

  // 2. Sync global properties whenever they change
  const globalPropsSignature = safeSignature(globalProperties);
  useEffect(() => {
    if (!tracker || !globalProperties) return;
    tracker.setGlobalProperties(globalProperties);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tracker, globalPropsSignature]);

  // 3. Automatic identity stitching & logout reset (StrictMode-safe traits comparison)
  const userId = user?.id?.trim() || '';
  const userTraitsSignature = safeSignature(user?.traits);
  useEffect(() => {
    if (!tracker) return;

    if (userId) {
      if (
        lastIdentifiedUserRef.current !== userId ||
        lastIdentifiedTraitsRef.current !== userTraitsSignature
      ) {
        lastIdentifiedUserRef.current = userId;
        lastIdentifiedTraitsRef.current = userTraitsSignature;
        tracker.identify(userId, user?.traits);
      }
    } else if (user === null && lastIdentifiedUserRef.current) {
      lastIdentifiedUserRef.current = null;
      lastIdentifiedTraitsRef.current = '';
      void tracker.reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tracker, userId, userTraitsSignature, user === null]);

  // 4. Optional document-level declarative click tracking (`data-pt-event`, including ShadowDOM via composedPath)
  useEffect(() => {
    if (!tracker || !autoTrackDeclarativeEvents || typeof document === 'undefined') return;

    const handleClick = (ev: MouseEvent) => {
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : undefined;
      const parsed = parseDeclarativeClickTarget(ev.target, path);
      if (!parsed) return;
      tracker.track(parsed.eventName, parsed.props);
      if (parsed.flush) {
        void tracker.flush(true);
      }
    };

    document.addEventListener('click', handleClick, { capture: true, passive: true });
    return () => {
      document.removeEventListener('click', handleClick, { capture: true });
    };
  }, [tracker, autoTrackDeclarativeEvents]);

  const contextValue = useMemo<ProofTraceContextValue>(
    () => ({
      tracker,
      isReady: Boolean(tracker),
    }),
    [tracker]
  );

  return (
    <ProofTraceContext.Provider value={contextValue}>
      {children}
    </ProofTraceContext.Provider>
  );
};

interface ErrorBoundaryState {
  error: Error | null;
}

export class ProofTraceErrorBoundary extends Component<
  ProofTraceErrorBoundaryProps,
  ErrorBoundaryState
> {
  static contextType = ProofTraceContext;
  declare context: React.ContextType<typeof ProofTraceContext>;

  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    const tracker = this.context?.tracker ?? getActiveProofTraceTracker();
    tracker?.captureException(error, {
      handled: true,
      component_stack: info.componentStack ?? '',
      ...(this.props.extraProps ?? {}),
    });
    this.props.onError?.(error, info);
  }

  private readonly handleReset = () => {
    this.setState({ error: null });
  };

  render(): React.ReactNode {
    if (this.state.error) {
      const { fallback } = this.props;
      if (typeof fallback === 'function') {
        return fallback({ error: this.state.error, reset: this.handleReset });
      }
      if (fallback !== undefined) {
        return fallback;
      }
      return null;
    }
    return this.props.children;
  }
}

export interface ReactRootErrorInfo {
  componentStack?: string | null;
  errorBoundary?: React.Component<unknown> | null;
}

export interface CreateReactErrorHandlersOptions {
  /** Optional explicit tracker instance; falls back to the active singleton tracker. */
  tracker?: BehaviorTracker | null;
  /** Extra properties attached to every captured React root error. */
  extraProps?: Record<string, unknown>;
}

/**
 * Creates React 19 `createRoot` / `hydrateRoot` error callbacks (`onCaughtError`, `onUncaughtError`,
 * `onRecoverableError`) that forward exceptions with component stacks to ProofTrace.
 */
export function createReactErrorHandlers(options: CreateReactErrorHandlersOptions = {}): {
  onCaughtError: (error: unknown, errorInfo: ReactRootErrorInfo) => void;
  onUncaughtError: (error: unknown, errorInfo: ReactRootErrorInfo) => void;
  onRecoverableError: (error: unknown, errorInfo: ReactRootErrorInfo) => void;
} {
  const forward = (
    error: unknown,
    errorInfo: ReactRootErrorInfo,
    mechanism: 'react_caught' | 'react_uncaught' | 'react_recoverable',
    handled: boolean
  ) => {
    const tracker = options.tracker ?? getActiveProofTraceTracker();
    tracker?.captureException(error, {
      handled,
      react_error_mechanism: mechanism,
      component_stack: errorInfo?.componentStack ?? '',
      ...(options.extraProps ?? {}),
    });
  };

  return {
    onCaughtError: (error, errorInfo) => forward(error, errorInfo, 'react_caught', true),
    onUncaughtError: (error, errorInfo) => forward(error, errorInfo, 'react_uncaught', false),
    onRecoverableError: (error, errorInfo) => forward(error, errorInfo, 'react_recoverable', true),
  };
}
