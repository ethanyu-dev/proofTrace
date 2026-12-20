import type { TimelineEvent } from '@prooftrace/protocol';

export function isFailure(event: TimelineEvent) {
  return (
    event.event_type === '$error' ||
    event.event_type === '$frustration' ||
    (event.event_type === '$network' && (event.http_status >= 400 || event.http_status === 0))
  );
}

export function eventColor(event: TimelineEvent) {
  switch (event.event_type) {
    case '$error': return 'red';
    case '$frustration': return 'amber';
    case '$vital': return 'purple';
    case '$network': return isFailure(event) ? 'amber' : 'gray';
    case 'custom': return 'blue';
    case '$identify': return 'purple';
    default: return 'green';
  }
}

/**
 * Formats a millisecond replay offset as MM:SS.t (e.g. 01:05.3).
 */
export function formatReplayOffset(offsetMs: number): string {
  const safe = Math.max(0, Number.isFinite(offsetMs) ? offsetMs : 0);
  const totalTenths = Math.floor(safe / 100);
  const tenths = totalTenths % 10;
  const totalSec = Math.floor(totalTenths / 10);
  const secs = totalSec % 60;
  const mins = Math.floor(totalSec / 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

/**
 * Finds the most recent timeline event on the active tab whose timestamp is at or before
 * the current playback time (with a small 250ms forward tolerance for clock jitter).
 */
export function findActiveTimelineEventId(
  events: TimelineEvent[],
  tabId: string,
  replayStartTs: number,
  offsetMs: number
): string | null {
  if (!events.length || replayStartTs <= 0) return null;
  const currentTs = replayStartTs + Math.max(0, offsetMs) + 250;
  let activeId: string | null = null;
  for (const ev of events) {
    if (ev.tab_id !== tabId) continue;
    if (ev.client_ts <= currentTs) {
      activeId = ev.event_id;
    } else {
      break;
    }
  }
  return activeId;
}
