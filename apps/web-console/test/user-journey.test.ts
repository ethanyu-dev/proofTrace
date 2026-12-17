// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineEvent, UserActivitySummary } from '@prooftrace/protocol';
import { consoleApi, type ActorTimelineResponse } from '../src/api';
import { UserJourneyView } from '../src/UserJourneyView';

const user: UserActivitySummary = {
  project_id: 'proj-demo',
  actor_id: 'acct-101',
  display_name: 'Example',
  linked_anonymous_ids: ['anon-17'],
  session_count: 2,
  active_days: 1,
  deduped_active_ms: 5000,
  raw_active_ms: 5000,
  wall_span_ms: 8000,
  pageview_count: 1,
  custom_event_count: 0,
  write_action_count: 0,
  write_success_count: 0,
  write_error_count: 0,
  ai_tool_call_count: 0,
  js_error_count: 0,
  api_error_count: 1,
  first_seen: '2026-01-01T00:00:00.000Z',
  last_seen: '2026-01-01T00:00:08.000Z',
  brands: [],
  runtime_modes: [],
  top_modules: [],
  daily_breakdown: [],
};

function timeline(actorId: string): ActorTimelineResponse {
  const event = {
    event_time_ms: Date.now(), event_time: new Date().toISOString(), anonymous_id: 'anon-17',
    event_id: 'ev1', event_type: '$identify', event_name: '$identify', session_id: 's1',
    tab_id: 'tab1', user_id: actorId, url_path: '/login', seek_replay_offset_ms: -1,
  } as TimelineEvent;
  return {
    actor_id: actorId, session_ids: ['s1', 's2'], linked_anonymous_ids: ['anon-17'],
    events: [
      event,
      { ...event, event_id: 'ev2', event_type: '$network', event_name: 'checkout',
        session_id: 's2', http_status: 502, seek_replay_offset_ms: 0 },
    ],
  };
}

describe('UserJourneyView', () => {
  let host: HTMLDivElement;
  let root: Root;
  const props = {
    projectId: 'proj-demo', projectName: 'Demo', canDelete: false, request: null,
    onInspectEvent: vi.fn(), onNarrative: vi.fn(), onAuthExpired: vi.fn(),
    onDeleted: vi.fn(), onExploreSessions: vi.fn(),
  };
  const render = (request: { actorId: string } | null = null, canDelete = false) =>
    act(async () => root.render(createElement(UserJourneyView, { ...props, request, canDelete })));
  const click = (text: string) => act(async () => {
    const buttons = Array.from(host.querySelectorAll('button'));
    const button = buttons.find((b) => b.textContent?.trim() === text)
      ?? buttons.find((b) => b.textContent?.includes(text));
    expect(button, text).toBeDefined();
    button!.click();
  });
  const typeQuery = (value: string) => act(async () => {
    const input = host.querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    vi.spyOn(consoleApi, 'getUsersActivity').mockResolvedValue({
      project_id: props.projectId, hours: 720, users: [user],
    });
    vi.spyOn(consoleApi, 'getActorTimeline').mockImplementation(async (_, id) => timeline(id));
    vi.spyOn(consoleApi, 'getUserActivitySummary').mockImplementation(async (project_id, actor_id) => ({
      project_id, actor_id, hours: 720, summary: { ...user, actor_id },
    }));
    vi.spyOn(consoleApi, 'deleteActorData').mockResolvedValue({ deleted: true, purged_replay_chunks: 1 });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('submits a search explicitly and opens the canonical ID from an anonymous match', async () => {
    await render();
    await typeQuery('anon-17');
    expect(consoleApi.getUsersActivity).toHaveBeenCalledTimes(1);
    await click('搜索');
    expect(consoleApi.getUsersActivity).toHaveBeenLastCalledWith({
      projectId: props.projectId, q: 'anon-17', hours: 720, limit: 20,
    });
    await click(user.actor_id);
    expect(consoleApi.getActorTimeline).toHaveBeenCalledWith(props.projectId, user.actor_id);
    expect(host.textContent).not.toContain('清除数据与录像');
    await click('异常');
    expect(host.textContent).not.toContain('$identify');
    await click('checkout');
    expect(host.textContent).toContain('"http_status": 502');
    await click('回放');
    expect(props.onInspectEvent).toHaveBeenCalledWith(expect.objectContaining({ session_id: 's2', tab_id: 'tab1' }));
  });

  it('provides an exact ID lookup when search is unavailable, without enabling deletion for empty results', async () => {
    vi.mocked(consoleApi.getUsersActivity).mockRejectedValueOnce(new Error('unavailable'));
    vi.mocked(consoleApi.getActorTimeline).mockResolvedValueOnce({
      actor_id: 'anon-17', linked_anonymous_ids: [], session_ids: [], events: [],
    });
    await render(null, true);
    await typeQuery('  anon-17  ');
    await click('按 ID 直达');
    expect(consoleApi.getActorTimeline).toHaveBeenCalledWith(props.projectId, 'anon-17');
    expect(host.textContent).toContain('如果匿名 ID 已绑定账号');
    expect(host.textContent).not.toContain('清除数据与录像');
  });

  it('keeps the latest selection when a previous lookup finishes out of order', async () => {
    let resolve!: (value: ActorTimelineResponse) => void;
    const pending = new Promise<ActorTimelineResponse>((done) => { resolve = done; });
    vi.mocked(consoleApi.getActorTimeline).mockReturnValueOnce(pending);
    await render({ actorId: 'old-actor' });
    await render({ actorId: 'new-actor' });
    await act(async () => resolve(timeline('old-actor')));
    expect(host.textContent).toContain('new-actor');
    expect(host.textContent).not.toContain('old-actor');
  });

  it('keeps the timeline usable without a summary and confirms the loaded identity before deletion', async () => {
    vi.mocked(consoleApi.getUserActivitySummary).mockRejectedValueOnce(new Error('unavailable'));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await render({ actorId: 'target' }, true);
    expect(host.textContent).toContain('活跃指标暂不可用');
    await click('会话');
    expect(props.onInspectEvent).toHaveBeenCalledWith(expect.objectContaining({ session_id: 's1' }));
    await click('清除数据与录像');
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/Demo.*proj-demo.*target/));
    expect(consoleApi.deleteActorData).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await click('清除数据与录像');
    expect(consoleApi.deleteActorData).toHaveBeenCalledWith(props.projectId, 'target');
    expect(props.onDeleted).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain('清除数据与录像');
  });
});
