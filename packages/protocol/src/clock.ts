/**
 * Clock skew calibration & replay timeline synchronization algorithms.
 *
 * When a client's system clock drifts by more than `skewThresholdMs` (default 5000ms)
 * relative to the server receive timestamp, we reconstruct the true UTC event time
 * using the relative delta (sent_at - client_ts) while preserving raw `client_ts`
 * so rrweb frame timestamps remain 100% aligned on the client's monotonic clock.
 */

export const DEFAULT_SKEW_THRESHOLD_MS = 5_000;
export const MAX_BACKDATE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days max offline queue age
export const DEFAULT_REPLAY_PREROLL_MS = 2_000;

export function calibrateEventTimestamp(params: {
  clientTs: number;
  sentAt: number;
  serverRecvTs: number;
  skewThresholdMs?: number;
}): number {
  const {
    clientTs,
    sentAt,
    serverRecvTs,
    skewThresholdMs = DEFAULT_SKEW_THRESHOLD_MS,
  } = params;

  const skew = Math.abs(serverRecvTs - sentAt);
  let calibrated: number;

  if (skew > skewThresholdMs) {
    // Client clock is skewed: compute relative elapsed time before send
    const relativeAge = Math.max(0, sentAt - clientTs);
    calibrated = serverRecvTs - relativeAge;
  } else {
    // Client clock is accurate within tolerance
    calibrated = clientTs;
  }

  // Guard against future timestamps or wildly corrupted dates
  if (calibrated > serverRecvTs + 1000) {
    calibrated = serverRecvTs;
  }
  if (calibrated < serverRecvTs - MAX_BACKDATE_MS) {
    calibrated = serverRecvTs - MAX_BACKDATE_MS;
  }

  return Math.floor(calibrated);
}

/**
 * Computes exact seek offset (in ms) for rrweb-player so clicking an event
 * starts playback `prerollMs` (default 2s) BEFORE the event occurred.
 */
export function computeReplaySeekOffsetMs(params: {
  targetEventClientTs: number;
  replayStartClientTs: number;
  prerollMs?: number;
}): number {
  const {
    targetEventClientTs,
    replayStartClientTs,
    prerollMs = DEFAULT_REPLAY_PREROLL_MS,
  } = params;

  if (!Number.isFinite(replayStartClientTs) || replayStartClientTs <= 0) {
    return -1;
  }
  return Math.max(0, Math.floor(targetEventClientTs - replayStartClientTs - prerollMs));
}
