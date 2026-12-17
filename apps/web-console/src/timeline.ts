import type { TimelineEvent } from '@prooftrace/protocol';

export function isFailure(event: TimelineEvent) {
  return event.event_type === '$error' ||
    (event.event_type === '$network' && (event.http_status >= 400 || event.http_status === 0));
}

export function eventColor(event: TimelineEvent) {
  switch (event.event_type) {
    case '$error': return 'red';
    case '$network': return isFailure(event) ? 'amber' : 'gray';
    case 'custom': return 'blue';
    case '$identify': return 'purple';
    default: return 'green';
  }
}
