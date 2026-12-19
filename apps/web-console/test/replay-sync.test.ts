import { describe, expect, it } from 'vitest';
import type { TimelineEvent } from '@prooftrace/protocol';
import { findActiveTimelineEventId, formatReplayOffset } from '../src/timeline';
import { buildProjectSessionDetailPath, buildProjectSessionsPath } from '../src/routes';

function makeTimelineEvent(overrides: Partial<TimelineEvent>): TimelineEvent {
  const ts = overrides.client_ts ?? 1000;
  return {
    project_id: 'proj_demo',
    event_time: new Date(ts).toISOString(),
    event_time_ms: ts,
    client_ts: ts,
    ingested_at: new Date().toISOString(),
    event_id: overrides.event_id ?? 'ev_1',
    seq_id: overrides.seq_id ?? 1,
    event_type: overrides.event_type ?? '$pageview',
    event_name: overrides.event_name ?? '$pageview',
    session_id: 'sess_1',
    tab_id: overrides.tab_id ?? 'tab_1',
    anonymous_id: 'anon_1',
    user_id: '',
    resolved_actor_id: 'anon_1',
    seek_replay_offset_ms: 0,
    url: 'https://demo.test/',
    url_path: '/',
    referrer_domain: '',
    utm_source: '',
    utm_medium: '',
    utm_campaign: '',
    country: '',
    region: '',
    device_type: 'desktop',
    os_name: 'macOS',
    browser_name: 'Chrome',
    release_version: '1.0.0',
    active_duration_ms: 0,
    max_scroll_pct: 0,
    http_status: 0,
    net_duration_ms: 0,
    trace_id: '',
    error_fingerprint: '',
    error_message: '',
    props_str: {},
    props_num: {},
  };
}

describe('replay sync and deep-link route helpers', () => {
  it('formats replay offsets cleanly as MM:SS.t', () => {
    expect(formatReplayOffset(0)).toBe('00:00.0');
    expect(formatReplayOffset(4_550)).toBe('00:04.5');
    expect(formatReplayOffset(65_200)).toBe('01:05.2');
    expect(formatReplayOffset(-500)).toBe('00:00.0');
  });

  it('resolves the active timeline event for playback position while isolating tabs', () => {
    const start = 10_000;
    const events: TimelineEvent[] = [
      makeTimelineEvent({ event_id: 'e1', tab_id: 'tab_1', client_ts: start + 500 }),
      makeTimelineEvent({ event_id: 'e_other_tab', tab_id: 'tab_2', client_ts: start + 2_000 }),
      makeTimelineEvent({ event_id: 'e2', tab_id: 'tab_1', client_ts: start + 4_000 }),
      makeTimelineEvent({ event_id: 'e3', tab_id: 'tab_1', client_ts: start + 9_000 }),
    ];

    expect(findActiveTimelineEventId(events, 'tab_1', start, 0)).toBeNull();
    expect(findActiveTimelineEventId(events, 'tab_1', start, 600)).toBe('e1');
    // At +3000ms, e_other_tab on tab_2 must not override tab_1's e1
    expect(findActiveTimelineEventId(events, 'tab_1', start, 3_000)).toBe('e1');
    expect(findActiveTimelineEventId(events, 'tab_1', start, 4_100)).toBe('e2');
    expect(findActiveTimelineEventId(events, 'tab_1', start, 12_000)).toBe('e3');
  });

  it('builds session detail timestamp links and extended session filter URLs', () => {
    expect(
      buildProjectSessionDetailPath('proj_demo', 'sess_1', {
        tabId: 'tab_1',
        eventId: 'ev_9',
        offsetMs: 12345.6,
      })
    ).toBe('/projects/proj_demo/sessions/sess_1?tab=tab_1&event=ev_9&t=12346');

    expect(
      buildProjectSessionsPath('proj_demo', {
        urlPath: '/pricing',
        brand: 'novita',
        runtimeMode: 'wujie',
        hours: 720,
        sortBy: 'errors',
        hasReplay: true,
      })
    ).toBe(
      '/projects/proj_demo/sessions?path=%2Fpricing&brand=novita&runtime=wujie&hours=720&sort=errors&replay=1'
    );
  });
});
