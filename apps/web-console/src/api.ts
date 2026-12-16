import type {
  FunnelRequest,
  FunnelResult,
  OverviewMetrics,
  ProjectConfig,
  ReplayChunkMeta,
  SessionSummary,
  TimelineEvent,
} from '@behavior-infra/protocol';

const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) || '';

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`API ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json() as Promise<T>;
}

export interface ReplayStreamResponse {
  session_id: string;
  tab_id: string;
  available_tabs: string[];
  total_chunks: number;
  loaded_chunks: number;
  keyframe_chunk_index: number;
  start_client_ts: number;
  end_client_ts: number;
  events: Array<Record<string, unknown>>;
}

export interface ActorTimelineResponse {
  actor_id: string;
  session_ids: string[];
  linked_anonymous_ids: string[];
  events: TimelineEvent[];
}

export interface SchemaResponse {
  project_id: string;
  events: Array<{
    event_name: string;
    properties: Array<{ prop_key: string; value_type: string }>;
  }>;
}

export const consoleApi = {
  listProjects: () => requestJson<{ projects: ProjectConfig[] }>('/api/projects'),
  getOverview: (projectId: string, hours = 24) =>
    requestJson<OverviewMetrics>(
      `/api/overview?projectId=${encodeURIComponent(projectId)}&hours=${hours}`
    ),
  getSchema: (projectId: string) =>
    requestJson<SchemaResponse>(`/api/schema?projectId=${encodeURIComponent(projectId)}`),
  listSessions: (params: {
    projectId: string;
    eventName?: string;
    hasErrors?: boolean;
    hasReplay?: boolean;
    q?: string;
  }) => {
    const sp = new URLSearchParams({ projectId: params.projectId });
    if (params.eventName) sp.set('eventName', params.eventName);
    if (params.hasErrors) sp.set('hasErrors', '1');
    if (params.hasReplay) sp.set('hasReplay', '1');
    if (params.q) sp.set('q', params.q);
    return requestJson<{ sessions: SessionSummary[] }>(`/api/sessions?${sp.toString()}`);
  },
  getSessionTimeline: (projectId: string, sessionId: string) =>
    requestJson<{
      session_id: string;
      events: TimelineEvent[];
      replay_chunks: ReplayChunkMeta[];
    }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/timeline?projectId=${encodeURIComponent(projectId)}`
    ),
  getActorTimeline: (projectId: string, actorId: string) =>
    requestJson<ActorTimelineResponse>(
      `/api/users/${encodeURIComponent(actorId)}/timeline?projectId=${encodeURIComponent(projectId)}`
    ),
  getReplayStream: (projectId: string, sessionId: string, tabId?: string, fromTs?: number) => {
    const sp = new URLSearchParams({ projectId });
    if (tabId) sp.set('tabId', tabId);
    if (fromTs) sp.set('fromTs', String(fromTs));
    return requestJson<ReplayStreamResponse>(
      `/api/replays/${encodeURIComponent(sessionId)}/stream?${sp.toString()}`
    );
  },
  runFunnel: (payload: Omit<FunnelRequest, 'from_ts_ms' | 'to_ts_ms'>) =>
    requestJson<FunnelResult>('/api/funnel', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteActorData: (projectId: string, actorId: string) =>
    requestJson<{ deleted: boolean; purged_replay_chunks: number }>(
      `/api/privacy/actor/${encodeURIComponent(actorId)}?projectId=${encodeURIComponent(projectId)}`,
      { method: 'DELETE' }
    ),
};
