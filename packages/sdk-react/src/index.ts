declare const __PROOFTRACE_REACT_SDK_VERSION__: string | undefined;

export const REACT_SDK_NAME = '@prooftrace/sdk-react';
export const REACT_SDK_VERSION: string =
  typeof __PROOFTRACE_REACT_SDK_VERSION__ === 'string'
    ? __PROOFTRACE_REACT_SDK_VERSION__
    : '0.3.0';

export {
  ProofTraceContext,
  ProofTraceProvider,
  ProofTraceErrorBoundary,
  createReactErrorHandlers,
  type ReactRootErrorInfo,
  type CreateReactErrorHandlersOptions,
} from './provider.js';
export {
  useProofTrace,
  useTrack,
  useTrackExposure,
  useSubModule,
  useProofTraceIdentity,
  TrackClick,
  createTypedProofTraceHooks,
} from './hooks.js';
export {
  getActiveProofTraceTracker,
  setActiveProofTraceTracker,
  acquireSingletonTracker,
  parseDeclarativeClickTarget,
} from './singleton.js';
export type {
  ProofTraceUser,
  ProofTraceEventMap,
  ProofTraceContextValue,
  ProofTraceProviderProps,
  ProofTraceErrorBoundaryProps,
  ProofTraceErrorBoundaryFallbackProps,
  TrackExposureOptions,
  TrackClickProps,
  UseTrackReturn,
} from './types.js';
export type {
  ApiActionInput,
  BehaviorTracker,
  CircuitBreakerConfig,
  FlushOptions,
  ModuleResolution,
  RawTelemetryEvent,
  RemoteSdkConfig,
  ReplayMaskInputFn,
  ReplayMaskInputOptions,
  ReplayMaskTextFn,
  ReplayMode,
  TrackerConfig,
  TrackerStateSnapshot,
} from '@prooftrace/sdk-web';
