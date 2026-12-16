import type {
  CohortCompareRequest,
  CohortCompareResult,
  FunnelRequest,
  FunnelResult,
  ModuleUsageReport,
  OverviewMetrics,
  ProjectConfig,
  ProjectSemanticCatalog,
  ReadonlyQueryResult,
  ReplayChunkMeta,
  SessionNarrativeResult,
  SessionSummary,
  TimelineEvent,
  UserActivitySummary,
} from '@prooftrace/protocol';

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

export interface AgentCatalogResponse extends ProjectSemanticCatalog {
  sql_tables: Array<{
    table: string;
    description: string;
    key_columns: string[];
  }>;
}

export interface AgentToolsResponse {
  mcp_endpoint: string;
  protocol: string;
  tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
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

  // Phase 1: User Dwell & Module Duration Analytics
  getUsersActivity: (params: {
    projectId: string;
    hours?: number;
    brand?: string;
    runtimeMode?: string;
    q?: string;
    limit?: number;
  }) => {
    const sp = new URLSearchParams({
      projectId: params.projectId,
      hours: String(params.hours ?? 24 * 7),
    });
    if (params.brand) sp.set('brand', params.brand);
    if (params.runtimeMode) sp.set('runtimeMode', params.runtimeMode);
    if (params.q) sp.set('q', params.q);
    if (params.limit) sp.set('limit', String(params.limit));
    return requestJson<{ project_id: string; hours: number; users: UserActivitySummary[] }>(
      `/api/analytics/users?${sp.toString()}`
    );
  },

  getUserActivitySummary: (projectId: string, actorId: string, hours = 24 * 30) =>
    requestJson<{ project_id: string; actor_id: string; hours: number; summary: UserActivitySummary | null }>(
      `/api/analytics/users/${encodeURIComponent(actorId)}/summary?projectId=${encodeURIComponent(projectId)}&hours=${hours}`
    ),

  getModuleUsage: (params: {
    projectId: string;
    hours?: number;
    actorId?: string;
    brand?: string;
    runtimeMode?: string;
    moduleGroup?: string;
    groupBy?: 'module_key' | 'module_group' | 'sub_module' | 'actor';
  }) => {
    const sp = new URLSearchParams({
      projectId: params.projectId,
      hours: String(params.hours ?? 24 * 7),
      groupBy: params.groupBy ?? 'module_key',
    });
    if (params.actorId) sp.set('actorId', params.actorId);
    if (params.brand) sp.set('brand', params.brand);
    if (params.runtimeMode) sp.set('runtimeMode', params.runtimeMode);
    if (params.moduleGroup) sp.set('moduleGroup', params.moduleGroup);
    return requestJson<ModuleUsageReport>(`/api/analytics/modules?${sp.toString()}`);
  },

  compareCohorts: (payload: Omit<CohortCompareRequest, 'from_ts_ms' | 'to_ts_ms'> & { hours?: number }) =>
    requestJson<CohortCompareResult>('/api/analytics/compare', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Phase 3: Agent Catalog, Narrative & Guarded SQL
  getAgentCatalog: (projectId: string) =>
    requestJson<AgentCatalogResponse>(
      `/api/agent/catalog?projectId=${encodeURIComponent(projectId)}`
    ),

  getAgentTools: () => requestJson<AgentToolsResponse>('/api/agent/tools'),

  getAgentNarrative: (params: {
    projectId: string;
    sessionId?: string;
    actorId?: string;
    hours?: number;
    maxSteps?: number;
  }) => {
    const sp = new URLSearchParams({ projectId: params.projectId });
    if (params.sessionId) sp.set('sessionId', params.sessionId);
    if (params.actorId) sp.set('actorId', params.actorId);
    if (params.hours) sp.set('hours', String(params.hours));
    if (params.maxSteps) sp.set('maxSteps', String(params.maxSteps));
    return requestJson<SessionNarrativeResult>(`/api/agent/narrative?${sp.toString()}`);
  },

  runAgentSql: (payload: { project_id: string; sql: string; limit?: number }) =>
    requestJson<ReadonlyQueryResult>('/api/agent/query', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
