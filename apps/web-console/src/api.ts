import type {
  AccessAuditChannel,
  AccessAuditOutcome,
  AdminAuditOverviewResponse,
  AdminUserApiTokenRecord,
  AdminUserSummary,
  AgentMessageBlock,
  AgentMessageRecord,
  AgentThreadDetail,
  AgentThreadRecord,
  ApiHealthDetailResult,
  ApiHealthSortBy,
  ApiHealthSummary,
  ApiTokenScope,
  AuthConfig,
  BuiltinSecurityRuleTemplate,
  CohortCompareRequest,
  CohortCompareResult,
  ControlPlaneAuditLogRecord,
  CspSuggestionResult,
  CurrentUser,
  DirectoryUser,
  ErrorIssueDetail,
  ErrorIssueListResult,
  ErrorIssueRecord,
  ErrorIssueSortBy,
  ErrorIssueStatus,
  ErrorIssueUpdateInput,
  FrustrationSummaryResult,
  FunnelRequest,
  FunnelResult,
  FunnelStepSessionsRequest,
  FunnelStepSessionsResult,
  ModuleUsageReport,
  OpsAgentRuntimeStatus,
  OpsAgentSuggestion,
  OverviewMetrics,
  ProjectAlertEvaluationOutcome,
  ProjectAlertEventRecord,
  ProjectAlertRuleInput,
  ProjectAlertRuleRecord,
  ProjectConfig,
  ProjectEnvironment,
  ProjectInviteRecord,
  ProjectMemberRecord,
  ProjectMemberRole,
  ProjectSecurityConfig,
  ProjectSecurityConfigInput,
  ProjectSemanticCatalog,
  ProjectVisibility,
  ReadonlyQueryResult,
  ReleaseSourceMapSummary,
  ReplayChunkMeta,
  ReplayCssDiagnostics,
  ReplayMode,
  RoutePerfSummaryResult,
  SavedAnalysisInput,
  SavedAnalysisKind,
  SavedAnalysisRecord,
  SecurityActorRiskProfile,
  SecurityAgentInvestigationRecord,
  SecurityAgentRuntimeStatus,
  SecurityAgentToolTraceStep,
  SecurityAutomationClustersReport,
  SecurityCategory,
  SecurityEnforcementLogRecord,
  SecurityIncidentDetail,
  SecurityIncidentListResult,
  SecurityIncidentRecord,
  SecurityIncidentSortBy,
  SecurityIncidentStatus,
  SecurityIncidentUpdateInput,
  SecurityPolicyListEntry,
  SecurityPolicyListInput,
  SecurityPostureReport,
  SecurityRiskRuleInput,
  SecurityRiskRuleRecord,
  SecuritySeverity,
  SecurityTrustTier,
  SessionNarrativeResult,
  SessionSortBy,
  SessionSummary,
  TimelineEvent,
  UserActivitySummary,
  UserApiTokenRecord,
  UserRole,
  WebVitalsSummaryResult,
  WorkspaceInviteRecord,
} from '@prooftrace/protocol';

const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) || '';

let currentCsrfToken = '';

export function setApiCsrfToken(token: string): void {
  currentCsrfToken = token;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let csrfRefreshInFlight: Promise<string> | null = null;

async function refreshCsrfTokenFromServer(): Promise<string> {
  if (!csrfRefreshInFlight) {
    csrfRefreshInFlight = fetch(`${API_BASE}/api/auth/me`, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
      .then(async (res) => {
        if (!res.ok) return '';
        const data = (await res.json().catch(() => null)) as { user?: { csrf?: string } | null } | null;
        const nextCsrf = data?.user?.csrf ?? '';
        if (nextCsrf) currentCsrfToken = nextCsrf;
        return nextCsrf;
      })
      .catch(() => '')
      .finally(() => {
        csrfRefreshInFlight = null;
      });
  }
  return csrfRefreshInFlight;
}

async function requestJson<T>(path: string, init?: RequestInit, retriedCsrf = false): Promise<T> {
  const method = (init?.method || 'GET').toUpperCase();
  const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  if (currentCsrfToken && isMutating) {
    headers['X-CSRF-Token'] = currentCsrfToken;
  }

  const res = await fetch(`${API_BASE}${path}`, {
    credentials: 'include',
    ...init,
    headers,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg = text.slice(0, 200);
    let code: string | undefined;
    try {
      const parsed = JSON.parse(text) as { error?: string; code?: string };
      if (parsed?.error) msg = parsed.error;
      if (parsed?.code) code = parsed.code;
    } catch {
      // keep raw text
    }

    // Multi-tab session recovery: if another tab rotated the session cookie and invalidated our
    // in-memory CSRF token, refresh /api/auth/me once and replay the request seamlessly.
    if (res.status === 403 && code === 'CSRF_INVALID' && isMutating && !retriedCsrf) {
      const refreshed = await refreshCsrfTokenFromServer();
      if (refreshed) {
        return requestJson<T>(path, init, true);
      }
    }

    throw new ApiError(res.status, msg || `API ${res.status}`, code);
  }
  return res.json() as Promise<T>;
}

export interface ReplayStreamResponse {
  session_id: string;
  tab_id: string;
  available_tabs: string[];
  total_chunks: number;
  loaded_chunks: number;
  truncated?: boolean;
  keyframe_chunk_index: number;
  start_client_ts: number;
  end_client_ts: number;
  events: Array<Record<string, unknown>>;
  css_diagnostics?: ReplayCssDiagnostics;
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
  sql_engine?: 'clickhouse' | 'sqlite';
  sql_tables: Array<{
    table: string;
    description: string;
    key_columns: string[];
  }>;
}

export interface AgentToolsResponse {
  mcp_endpoint: string;
  protocol: string;
  auth_required?: boolean;
  tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
}

export const consoleApi = {
  // Auth & Sessions
  getAuthConfig: () => requestJson<AuthConfig>('/api/auth/config'),
  getMe: () => requestJson<{ auth_required: boolean; user: CurrentUser | null }>('/api/auth/me'),
  loginLocal: (token: string) =>
    requestJson<{ ok: boolean; user: CurrentUser }>('/api/auth/local', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  logout: () =>
    requestJson<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  // Personal API / MCP Tokens
  listTokens: () =>
    requestJson<{ tokens: UserApiTokenRecord[]; auth_required: boolean; client_ip?: string }>(
      '/api/auth/tokens'
    ),
  createToken: (payload: {
    name: string;
    scopes: ApiTokenScope[];
    expires_in_days?: number | null;
    allowed_ips?: string[];
    allowed_project_ids?: string[];
  }) =>
    requestJson<{ token: UserApiTokenRecord; plaintext_token: string }>('/api/auth/tokens', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateToken: (
    tokenId: string,
    payload: {
      name?: string;
      allowed_ips?: string[];
      allowed_project_ids?: string[];
    }
  ) =>
    requestJson<{ token: UserApiTokenRecord }>(
      `/api/auth/tokens/${encodeURIComponent(tokenId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) }
    ),
  revokeToken: (tokenId: string) =>
    requestJson<{ revoked: boolean; id: string }>(
      `/api/auth/tokens/${encodeURIComponent(tokenId)}/revoke`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  // Admin: Members, Workspace Invites, Token Governance, Audit Center & Ops Health
  listAdminUsers: () => requestJson<{ users: AdminUserSummary[] }>('/api/admin/users'),
  updateAdminUserRole: (userId: string, role: UserRole) =>
    requestJson<{ user: AdminUserSummary }>(
      `/api/admin/users/${encodeURIComponent(userId)}/role`,
      { method: 'POST', body: JSON.stringify({ role }) }
    ),
  updateAdminUserStatus: (userId: string, enabled: boolean) =>
    requestJson<{ user: AdminUserSummary }>(
      `/api/admin/users/${encodeURIComponent(userId)}/status`,
      { method: 'POST', body: JSON.stringify({ enabled }) }
    ),
  listAdminInvites: () => requestJson<{ invites: WorkspaceInviteRecord[] }>('/api/admin/invites'),
  createAdminInvite: (payload: {
    role: UserRole;
    note?: string;
    expires_in_hours?: number;
    max_uses?: number;
  }) =>
    requestJson<{ invite: WorkspaceInviteRecord; invite_token: string; invite_url: string }>(
      '/api/admin/invites',
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  revokeAdminInvite: (inviteId: string) =>
    requestJson<{ revoked: boolean; id: string }>(
      `/api/admin/invites/${encodeURIComponent(inviteId)}`,
      { method: 'DELETE' }
    ),
  redeemWorkspaceInvite: (token: string) =>
    requestJson<{
      joined: boolean;
      role: UserRole;
      previous_role: UserRole;
      upgraded: boolean;
    }>('/api/workspace-invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  listAdminTokens: (limit = 300) =>
    requestJson<{ tokens: AdminUserApiTokenRecord[] }>(`/api/admin/tokens?limit=${limit}`),
  getAdminAuditOverview: (params: {
    projectId?: string;
    hours?: number;
    channel?: AccessAuditChannel;
    outcome?: AccessAuditOutcome;
    ip?: string;
    userId?: string;
    tokenId?: string;
    limit?: number;
  } = {}) => {
    const sp = new URLSearchParams();
    if (params.projectId) sp.set('projectId', params.projectId);
    if (params.hours) sp.set('hours', String(params.hours));
    if (params.channel) sp.set('channel', params.channel);
    if (params.outcome) sp.set('outcome', params.outcome);
    if (params.ip?.trim()) sp.set('ip', params.ip.trim());
    if (params.userId) sp.set('userId', params.userId);
    if (params.tokenId) sp.set('tokenId', params.tokenId);
    if (params.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return requestJson<AdminAuditOverviewResponse>(
      `/api/admin/audit/overview${qs ? `?${qs}` : ''}`
    );
  },
  listAdminControlPlaneAuditLogs: (projectId?: string, limit = 150) => {
    const sp = new URLSearchParams({ limit: String(limit) });
    if (projectId) sp.set('projectId', projectId);
    return requestJson<{ logs: ControlPlaneAuditLogRecord[] }>(
      `/api/admin/audit/control-plane?${sp.toString()}`
    );
  },
  getAdminOpsHealth: () =>
    requestJson<{
      status: 'ok' | 'warning' | 'critical';
      alerts: Array<{
        code: string;
        fingerprint: string;
        severity: 'warning' | 'critical';
        service: string;
        title: string;
        message: string;
        hint?: string;
        detected_at: string;
      }>;
      alert_count: number;
      webhook_configured: boolean;
      runtime: {
        uptimeSeconds: number;
        rssBytes: number;
        heapUsedBytes: number;
        heapTotalBytes: number;
        heapSizeLimitBytes?: number;
        eventLoopLagP99Ms: number;
        eventLoopLagMaxMs: number;
      };
      dependencies: Record<string, { ok: boolean; latency_ms: number; error?: string }>;
      timestamp: string;
    }>('/api/admin/ops/health'),
  triggerAdminOpsAlertsCheck: () =>
    requestJson<{
      status: string;
      alert_count: number;
      dispatched: { sent: number; resolved: number };
      webhook_configured: boolean;
      timestamp: string;
    }>('/api/admin/ops/alerts/check', { method: 'POST', body: JSON.stringify({}) }),

  // Enterprise Teammate Directory
  searchDirectory: (q = '') =>
    requestJson<{ users: DirectoryUser[] }>(
      `/api/users/directory?q=${encodeURIComponent(q)}`
    ),

  // Projects, Ingest Keys, Members & Invite Links
  listProjects: () => requestJson<{ projects: ProjectConfig[] }>('/api/projects'),
  createProject: (payload: {
    name: string;
    environment: ProjectEnvironment;
    visibility: ProjectVisibility;
    allowed_origins?: string[];
    replay_mode?: ReplayMode;
    replay_sample_rate?: number;
    rate_limit_qps?: number;
    retention_days?: number;
    trace_url_template?: string;
  }) =>
    requestJson<{ project: ProjectConfig }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateProject: (
    projectId: string,
    payload: {
      name?: string;
      environment?: ProjectEnvironment;
      visibility?: ProjectVisibility;
      allowed_origins?: string[];
      replay_mode?: ReplayMode;
      replay_sample_rate?: number;
      rate_limit_qps?: number;
      retention_days?: number;
      trace_url_template?: string;
    }
  ) =>
    requestJson<{ project: ProjectConfig }>(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  rotateProjectKey: (projectId: string) =>
    requestJson<{ project: ProjectConfig; rotated: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/rotate-key`,
      { method: 'POST', body: JSON.stringify({}) }
    ),
  deleteProject: (projectId: string) =>
    requestJson<{ deleted: boolean; project_id: string }>(
      `/api/projects/${encodeURIComponent(projectId)}`,
      { method: 'DELETE' }
    ),
  listProjectMembers: (projectId: string) =>
    requestJson<{
      project_id: string;
      owner_user_id: string;
      owner_name: string;
      members: ProjectMemberRecord[];
    }>(`/api/projects/${encodeURIComponent(projectId)}/members`),
  addProjectMember: (projectId: string, payload: { user_id: string; role: ProjectMemberRole }) =>
    requestJson<{ member: ProjectMemberRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/members`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  removeProjectMember: (projectId: string, userId: string) =>
    requestJson<{ removed: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE' }
    ),
  listProjectInvites: (projectId: string) =>
    requestJson<{ project_id: string; invites: ProjectInviteRecord[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/invites`
    ),
  createProjectInvite: (
    projectId: string,
    payload: { role: ProjectMemberRole; expires_in_hours?: number; max_uses?: number }
  ) =>
    requestJson<{ invite: ProjectInviteRecord; invite_token: string; invite_url: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/invites`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  revokeProjectInvite: (projectId: string, inviteId: string) =>
    requestJson<{ revoked: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/invites/${encodeURIComponent(inviteId)}`,
      { method: 'DELETE' }
    ),
  redeemInvite: (token: string) =>
    requestJson<{
      joined: boolean;
      project_id: string;
      project_name: string;
      role: ProjectMemberRole;
    }>('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),

  // Core Observability APIs
  getOverview: (projectId: string, hours = 24) =>
    requestJson<OverviewMetrics>(
      `/api/overview?projectId=${encodeURIComponent(projectId)}&hours=${hours}`
    ),
  getSchema: (projectId: string) =>
    requestJson<SchemaResponse>(`/api/schema?projectId=${encodeURIComponent(projectId)}`),
  listSessions: (params: {
    projectId: string;
    hours?: number;
    limit?: number;
    offset?: number;
    eventName?: string;
    urlPath?: string;
    brand?: string;
    runtimeMode?: string;
    sortBy?: SessionSortBy;
    hasErrors?: boolean;
    hasReplay?: boolean;
    meaningfulReplay?: boolean;
    q?: string;
  }) => {
    const sp = new URLSearchParams({ projectId: params.projectId });
    if (params.hours) sp.set('hours', String(params.hours));
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.offset) sp.set('offset', String(params.offset));
    if (params.eventName) sp.set('eventName', params.eventName);
    if (params.urlPath) sp.set('urlPath', params.urlPath);
    if (params.brand) sp.set('brand', params.brand);
    if (params.runtimeMode) sp.set('runtimeMode', params.runtimeMode);
    if (params.sortBy && params.sortBy !== 'recent') sp.set('sortBy', params.sortBy);
    if (params.hasErrors) sp.set('hasErrors', '1');
    if (params.hasReplay) sp.set('hasReplay', '1');
    if (params.meaningfulReplay) sp.set('meaningfulReplay', '1');
    if (params.q) sp.set('q', params.q);
    return requestJson<{
      sessions: SessionSummary[];
      has_more?: boolean;
      limit?: number;
      offset?: number;
    }>(`/api/sessions?${sp.toString()}`);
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
  runFunnel: (payload: FunnelRequest) =>
    requestJson<FunnelResult>('/api/funnel', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getFunnelStepSessions: (payload: FunnelStepSessionsRequest) =>
    requestJson<FunnelStepSessionsResult>('/api/funnel/sessions', {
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
    return requestJson<{
      project_id: string;
      hours: number;
      users: UserActivitySummary[];
      total_active_users?: number;
      total_deduped_active_ms?: number;
    }>(`/api/analytics/users?${sp.toString()}`);
  },

  getUserActivitySummary: (
    projectId: string,
    actorId: string,
    hours = 24 * 30,
    opts?: { brand?: string; runtimeMode?: string }
  ) => {
    const sp = new URLSearchParams({
      projectId,
      hours: String(hours),
    });
    if (opts?.brand) sp.set('brand', opts.brand);
    if (opts?.runtimeMode) sp.set('runtimeMode', opts.runtimeMode);
    return requestJson<{
      project_id: string;
      actor_id: string;
      hours: number;
      summary: UserActivitySummary | null;
    }>(`/api/analytics/users/${encodeURIComponent(actorId)}/summary?${sp.toString()}`);
  },

  getModuleUsage: (params: {
    projectId: string;
    hours?: number;
    actorId?: string;
    q?: string;
    brand?: string;
    runtimeMode?: string;
    moduleGroup?: string;
    moduleKey?: string;
    groupBy?: 'module_key' | 'module_group' | 'sub_module' | 'actor';
  }) => {
    const sp = new URLSearchParams({
      projectId: params.projectId,
      hours: String(params.hours ?? 24 * 7),
      groupBy: params.groupBy ?? 'module_key',
    });
    if (params.actorId) sp.set('actorId', params.actorId);
    if (params.q) sp.set('q', params.q);
    if (params.brand) sp.set('brand', params.brand);
    if (params.runtimeMode) sp.set('runtimeMode', params.runtimeMode);
    if (params.moduleGroup) sp.set('moduleGroup', params.moduleGroup);
    if (params.moduleKey) sp.set('moduleKey', params.moduleKey);
    return requestJson<ModuleUsageReport>(`/api/analytics/modules?${sp.toString()}`);
  },

  compareCohorts: (
    payload: Omit<CohortCompareRequest, 'from_ts_ms' | 'to_ts_ms'> & {
      hours?: number;
      from_ts_ms?: number;
      to_ts_ms?: number;
    }
  ) =>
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

  // Route B1: Error Issues Triage & API Health
  listErrorIssues: (params: {
    projectId: string;
    hours?: number;
    status?: ErrorIssueStatus | 'all';
    brand?: string;
    runtimeMode?: string;
    release?: string;
    moduleKey?: string;
    q?: string;
    sort?: ErrorIssueSortBy;
    limit?: number;
    offset?: number;
  }) => {
    const sp = new URLSearchParams();
    if (params.hours) sp.set('hours', String(params.hours));
    if (params.status) sp.set('status', params.status);
    if (params.brand) sp.set('brand', params.brand);
    if (params.runtimeMode) sp.set('runtimeMode', params.runtimeMode);
    if (params.release) sp.set('release', params.release);
    if (params.moduleKey) sp.set('moduleKey', params.moduleKey);
    if (params.q) sp.set('q', params.q);
    if (params.sort) sp.set('sort', params.sort);
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.offset) sp.set('offset', String(params.offset));
    const qs = sp.toString();
    return requestJson<ErrorIssueListResult>(
      `/api/projects/${encodeURIComponent(params.projectId)}/issues${qs ? `?${qs}` : ''}`
    );
  },

  getErrorIssueDetail: (
    projectId: string,
    fingerprint: string,
    hours = 24 * 7,
    sampleLimit = 20
  ) =>
    requestJson<ErrorIssueDetail>(
      `/api/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(fingerprint)}?hours=${hours}&sampleLimit=${sampleLimit}`
    ),

  updateErrorIssue: (
    projectId: string,
    fingerprint: string,
    payload: ErrorIssueUpdateInput
  ) =>
    requestJson<{ issue: ErrorIssueRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(fingerprint)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  bulkUpdateErrorIssues: (
    projectId: string,
    payload: ErrorIssueUpdateInput & { fingerprints: string[] }
  ) =>
    requestJson<{ updated_count: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/issues/bulk`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  getApiHealth: (params: {
    projectId: string;
    hours?: number;
    brand?: string;
    runtimeMode?: string;
    release?: string;
    moduleKey?: string;
    method?: string;
    q?: string;
    sort?: ApiHealthSortBy;
    limit?: number;
    offset?: number;
  }) => {
    const sp = new URLSearchParams();
    if (params.hours) sp.set('hours', String(params.hours));
    if (params.brand) sp.set('brand', params.brand);
    if (params.runtimeMode) sp.set('runtimeMode', params.runtimeMode);
    if (params.release) sp.set('release', params.release);
    if (params.moduleKey) sp.set('moduleKey', params.moduleKey);
    if (params.method) sp.set('method', params.method);
    if (params.q) sp.set('q', params.q);
    if (params.sort) sp.set('sort', params.sort);
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.offset) sp.set('offset', String(params.offset));
    const qs = sp.toString();
    return requestJson<ApiHealthSummary>(
      `/api/projects/${encodeURIComponent(params.projectId)}/api-health${qs ? `?${qs}` : ''}`
    );
  },

  getApiHealthDetail: (params: {
    projectId: string;
    method: string;
    route: string;
    hours?: number;
    brand?: string;
    runtimeMode?: string;
    release?: string;
    moduleKey?: string;
    sampleLimit?: number;
  }) => {
    const sp = new URLSearchParams({
      method: params.method,
      route: params.route,
    });
    if (params.hours) sp.set('hours', String(params.hours));
    if (params.brand) sp.set('brand', params.brand);
    if (params.runtimeMode) sp.set('runtimeMode', params.runtimeMode);
    if (params.release) sp.set('release', params.release);
    if (params.moduleKey) sp.set('moduleKey', params.moduleKey);
    if (params.sampleLimit) sp.set('sampleLimit', String(params.sampleLimit));
    return requestJson<ApiHealthDetailResult>(
      `/api/projects/${encodeURIComponent(params.projectId)}/api-health/detail?${sp.toString()}`
    );
  },

  // Route B2: Release SourceMaps & Project Alert Rules
  listReleaseSourceMaps: (projectId: string, release?: string) => {
    const qs = release ? `?release=${encodeURIComponent(release)}` : '';
    return requestJson<{
      project_id: string;
      total_files: number;
      releases: ReleaseSourceMapSummary[];
    }>(`/api/projects/${encodeURIComponent(projectId)}/releases/sourcemaps${qs}`);
  },

  deleteReleaseSourceMaps: (projectId: string, releaseVersion: string) =>
    requestJson<{ deleted: boolean; release_version: string; deleted_count: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/releases/${encodeURIComponent(releaseVersion)}/sourcemaps`,
      { method: 'DELETE' }
    ),

  listProjectAlertRules: (projectId: string) =>
    requestJson<{
      project_id: string;
      rules: ProjectAlertRuleRecord[];
      recent_events: ProjectAlertEventRecord[];
    }>(`/api/projects/${encodeURIComponent(projectId)}/alert-rules`),

  createProjectAlertRule: (projectId: string, payload: ProjectAlertRuleInput) =>
    requestJson<{ rule: ProjectAlertRuleRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/alert-rules`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  updateProjectAlertRule: (
    projectId: string,
    ruleId: string,
    payload: Partial<ProjectAlertRuleInput>
  ) =>
    requestJson<{ rule: ProjectAlertRuleRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/alert-rules/${encodeURIComponent(ruleId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  deleteProjectAlertRule: (projectId: string, ruleId: string) =>
    requestJson<{ deleted: boolean; id: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/alert-rules/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' }
    ),

  testProjectAlertRule: (projectId: string, ruleId: string) =>
    requestJson<{ event: ProjectAlertEventRecord; delivered: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/alert-rules/${encodeURIComponent(ruleId)}/test`,
      { method: 'POST' }
    ),

  evaluateProjectAlertRules: (projectId: string, ignoreCooldown = false) =>
    requestJson<ProjectAlertEvaluationOutcome>(
      `/api/projects/${encodeURIComponent(projectId)}/alert-rules/evaluate`,
      {
        method: 'POST',
        body: JSON.stringify({ ignore_cooldown: ignoreCooldown }),
      }
    ),

  // Route B3: RUM Web Vitals, Soft-Nav & Frustration
  getWebVitalsSummary: (params: {
    projectId: string;
    hours?: number;
    brand?: string;
    runtimeMode?: string;
    release?: string;
    moduleKey?: string;
    deviceType?: string;
  }) => {
    const sp = new URLSearchParams();
    if (params.hours) sp.set('hours', String(params.hours));
    if (params.brand) sp.set('brand', params.brand);
    if (params.runtimeMode) sp.set('runtimeMode', params.runtimeMode);
    if (params.release) sp.set('release', params.release);
    if (params.moduleKey) sp.set('moduleKey', params.moduleKey);
    if (params.deviceType) sp.set('deviceType', params.deviceType);
    const qs = sp.toString();
    return requestJson<WebVitalsSummaryResult>(
      `/api/projects/${encodeURIComponent(params.projectId)}/vitals/summary${qs ? `?${qs}` : ''}`
    );
  },

  getRoutePerfSummary: (params: {
    projectId: string;
    hours?: number;
    brand?: string;
    runtimeMode?: string;
    release?: string;
    moduleKey?: string;
    deviceType?: string;
  }) => {
    const sp = new URLSearchParams();
    if (params.hours) sp.set('hours', String(params.hours));
    if (params.brand) sp.set('brand', params.brand);
    if (params.runtimeMode) sp.set('runtimeMode', params.runtimeMode);
    if (params.release) sp.set('release', params.release);
    if (params.moduleKey) sp.set('moduleKey', params.moduleKey);
    if (params.deviceType) sp.set('deviceType', params.deviceType);
    const qs = sp.toString();
    return requestJson<RoutePerfSummaryResult>(
      `/api/projects/${encodeURIComponent(params.projectId)}/vitals/routes${qs ? `?${qs}` : ''}`
    );
  },

  getFrustrationSummary: (params: {
    projectId: string;
    hours?: number;
    brand?: string;
    runtimeMode?: string;
    release?: string;
    moduleKey?: string;
    limit?: number;
  }) => {
    const sp = new URLSearchParams();
    if (params.hours) sp.set('hours', String(params.hours));
    if (params.brand) sp.set('brand', params.brand);
    if (params.runtimeMode) sp.set('runtimeMode', params.runtimeMode);
    if (params.release) sp.set('release', params.release);
    if (params.moduleKey) sp.set('moduleKey', params.moduleKey);
    if (params.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return requestJson<FrustrationSummaryResult>(
      `/api/projects/${encodeURIComponent(params.projectId)}/frustrations${qs ? `?${qs}` : ''}`
    );
  },

  // Cybersecurity Telemetry & Risk Control
  getSecurityConfig: (projectId: string) =>
    requestJson<{ config: ProjectSecurityConfig }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/config`
    ),

  updateSecurityConfig: (projectId: string, payload: ProjectSecurityConfigInput) =>
    requestJson<{ config: ProjectSecurityConfig }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/config`,
      { method: 'PUT', body: JSON.stringify(payload) }
    ),

  rotateSecuritySecretKey: (projectId: string) =>
    requestJson<{ secret_key: string; prefix: string; config: ProjectSecurityConfig }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/secret-key/rotate`,
      { method: 'POST' }
    ),

  getSecurityPosture: (projectId: string, hours = 24 * 7) =>
    requestJson<SecurityPostureReport>(
      `/api/projects/${encodeURIComponent(projectId)}/security/posture?hours=${hours}`
    ),

  getSecurityAutomationClusters: (projectId: string, hours = 24 * 7, limit = 20) =>
    requestJson<SecurityAutomationClustersReport>(
      `/api/projects/${encodeURIComponent(projectId)}/security/automation-clusters?hours=${hours}&limit=${limit}`
    ),

  investigateSecurityAutomationCluster: (
    projectId: string,
    clusterId: string,
    options?: { force?: boolean; hours?: number }
  ) =>
    requestJson<{
      investigation: SecurityAgentInvestigationRecord;
      cached: boolean;
      agent_status: SecurityAgentRuntimeStatus;
    }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/automation-clusters/${encodeURIComponent(clusterId)}/investigate`,
      {
        method: 'POST',
        body: JSON.stringify({
          force: Boolean(options?.force),
          hours: options?.hours ?? 24 * 7,
        }),
      }
    ),

  getSecurityCspSuggestion: (projectId: string) =>
    requestJson<CspSuggestionResult>(
      `/api/projects/${encodeURIComponent(projectId)}/security/csp-suggestion`
    ),

  listSecurityIncidents: (params: {
    projectId: string;
    hours?: number;
    status?: SecurityIncidentStatus | 'all';
    severity?: SecuritySeverity;
    category?: SecurityCategory;
    trustTier?: SecurityTrustTier;
    q?: string;
    sort?: SecurityIncidentSortBy;
    limit?: number;
    offset?: number;
  }) => {
    const sp = new URLSearchParams();
    if (params.hours) sp.set('hours', String(params.hours));
    if (params.status) sp.set('status', params.status);
    if (params.severity) sp.set('severity', params.severity);
    if (params.category) sp.set('category', params.category);
    if (params.trustTier) sp.set('trustTier', params.trustTier);
    if (params.q) sp.set('q', params.q);
    if (params.sort) sp.set('sort', params.sort);
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.offset) sp.set('offset', String(params.offset));
    const qs = sp.toString();
    return requestJson<SecurityIncidentListResult>(
      `/api/projects/${encodeURIComponent(params.projectId)}/security/incidents${qs ? `?${qs}` : ''}`
    );
  },

  getSecurityIncidentDetail: (projectId: string, fingerprint: string, hours = 24 * 7) =>
    requestJson<SecurityIncidentDetail>(
      `/api/projects/${encodeURIComponent(projectId)}/security/incidents/${encodeURIComponent(fingerprint)}?hours=${hours}`
    ),

  updateSecurityIncident: (
    projectId: string,
    fingerprint: string,
    payload: SecurityIncidentUpdateInput
  ) =>
    requestJson<{ incident: SecurityIncidentRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/incidents/${encodeURIComponent(fingerprint)}`,
      { method: 'PATCH', body: JSON.stringify(payload) }
    ),

  listSecurityRiskRules: (projectId: string) =>
    requestJson<{
      rules: SecurityRiskRuleRecord[];
      builtin_templates: BuiltinSecurityRuleTemplate[];
    }>(`/api/projects/${encodeURIComponent(projectId)}/security/rules`),

  createSecurityRiskRule: (projectId: string, payload: SecurityRiskRuleInput) =>
    requestJson<{ rule: SecurityRiskRuleRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/rules`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),

  updateSecurityRiskRule: (
    projectId: string,
    ruleId: string,
    payload: Partial<SecurityRiskRuleInput>
  ) =>
    requestJson<{ rule: SecurityRiskRuleRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/rules/${encodeURIComponent(ruleId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) }
    ),

  deleteSecurityRiskRule: (projectId: string, ruleId: string) =>
    requestJson<{ deleted: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/rules/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' }
    ),

  listSecurityPolicyList: (projectId: string) =>
    requestJson<{ entries: SecurityPolicyListEntry[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/lists`
    ),

  addSecurityPolicyEntry: (projectId: string, payload: SecurityPolicyListInput) =>
    requestJson<{ entry: SecurityPolicyListEntry }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/lists`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),

  deleteSecurityPolicyEntry: (projectId: string, entryId: string) =>
    requestJson<{ deleted: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/lists/${encodeURIComponent(entryId)}`,
      { method: 'DELETE' }
    ),

  listSecurityEnforcementLogs: (projectId: string, limit = 100) =>
    requestJson<{ logs: SecurityEnforcementLogRecord[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/enforcements?limit=${limit}`
    ),

  listControlPlaneAuditLogs: (projectId: string, limit = 100) =>
    requestJson<{ logs: ControlPlaneAuditLogRecord[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/audit?limit=${limit}`
    ),

  getActorRiskProfile: (projectId: string, actorId: string, hours = 24 * 7) =>
    requestJson<SecurityActorRiskProfile>(
      `/api/projects/${encodeURIComponent(projectId)}/security/actors/${encodeURIComponent(actorId)}?hours=${hours}`
    ),

  // Ops Analyst Agent & Project-Shared Saved Analyses
  getOpsAgentStatus: (projectId: string) =>
    requestJson<{
      ops_agent: OpsAgentRuntimeStatus;
      security_agent: SecurityAgentRuntimeStatus;
    }>(`/api/projects/${encodeURIComponent(projectId)}/agent/status`),

  getOpsAgentSuggestions: (projectId: string) =>
    requestJson<{ suggestions: OpsAgentSuggestion[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/agent/suggestions`
    ),

  listAgentThreads: (projectId: string, limit = 40) =>
    requestJson<{
      threads: AgentThreadRecord[];
      ops_agent_status: OpsAgentRuntimeStatus;
    }>(`/api/projects/${encodeURIComponent(projectId)}/agent/threads?limit=${limit}`),

  createAgentThread: (projectId: string, title?: string) =>
    requestJson<{ thread: AgentThreadRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/agent/threads`,
      {
        method: 'POST',
        body: JSON.stringify(title ? { title } : {}),
      }
    ),

  getAgentThread: (projectId: string, threadId: string) =>
    requestJson<AgentThreadDetail>(
      `/api/projects/${encodeURIComponent(projectId)}/agent/threads/${encodeURIComponent(threadId)}`
    ),

  deleteAgentThread: (projectId: string, threadId: string) =>
    requestJson<{ deleted: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/agent/threads/${encodeURIComponent(threadId)}`,
      { method: 'DELETE' }
    ),

  streamAgentMessage: async (
    projectId: string,
    threadId: string,
    content: string,
    handlers: {
      onStatus?: (message: string) => void;
      onToolStart?: (tool: string, label: string, args: Record<string, unknown>) => void;
      onToolEnd?: (step: SecurityAgentToolTraceStep) => void;
      onBlock?: (block: AgentMessageBlock) => void;
      onDone?: (payload: {
        thread: AgentThreadRecord;
        user_message: AgentMessageRecord;
        assistant_message: AgentMessageRecord;
      }) => void;
      onError?: (error: string) => void;
    },
    signal?: AbortSignal
  ): Promise<void> => {
    const url = `${API_BASE}/api/projects/${encodeURIComponent(projectId)}/agent/threads/${encodeURIComponent(threadId)}/messages`;
    const sendFetch = async () => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      };
      if (currentCsrfToken) headers['X-CSRF-Token'] = currentCsrfToken;
      return fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({ content, stream: true }),
        signal,
      });
    };

    let res = await sendFetch();
    if (res.status === 403) {
      const nextCsrf = await refreshCsrfTokenFromServer();
      if (nextCsrf) res = await sendFetch();
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = text.slice(0, 240);
      let code: string | undefined;
      try {
        const parsed = JSON.parse(text) as { error?: string; code?: string };
        if (parsed?.error) msg = parsed.error;
        if (parsed?.code) code = parsed.code;
      } catch {
        // raw text fallback
      }
      throw new ApiError(res.status, msg || `HTTP ${res.status}`, code);
    }

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/event-stream') || !res.body) {
      const data = (await res.json()) as {
        thread: AgentThreadRecord;
        user_message: AgentMessageRecord;
        assistant_message: AgentMessageRecord;
      };
      handlers.onDone?.(data);
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let eventName = 'message';
    let dataLines: string[] = [];

    const dispatch = () => {
      if (dataLines.length === 0) return;
      const rawData = dataLines.join('\n');
      const currentEvent = eventName;
      eventName = 'message';
      dataLines = [];
      try {
        const parsed = JSON.parse(rawData) as Record<string, unknown>;
        if (currentEvent === 'status' && typeof parsed.message === 'string') {
          handlers.onStatus?.(parsed.message);
        } else if (currentEvent === 'tool_start') {
          handlers.onToolStart?.(
            String(parsed.tool ?? ''),
            String(parsed.label ?? ''),
            (parsed.args as Record<string, unknown>) ?? {}
          );
        } else if (currentEvent === 'tool_end' && parsed.step) {
          handlers.onToolEnd?.(parsed.step as SecurityAgentToolTraceStep);
        } else if (currentEvent === 'block' && parsed.block) {
          handlers.onBlock?.(parsed.block as AgentMessageBlock);
        } else if (currentEvent === 'done') {
          handlers.onDone?.(
            parsed as unknown as {
              thread: AgentThreadRecord;
              user_message: AgentMessageRecord;
              assistant_message: AgentMessageRecord;
            }
          );
        } else if (currentEvent === 'error') {
          handlers.onError?.(String(parsed.error ?? 'Agent 分析出错'));
        }
      } catch {
        // ignore malformed SSE JSON frame
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') {
          dispatch();
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    dispatch();
  },

  listSavedAnalyses: (projectId: string, kind?: SavedAnalysisKind) => {
    const qs = kind ? `?kind=${encodeURIComponent(kind)}` : '';
    return requestJson<{ items: SavedAnalysisRecord[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/saved-analyses${qs}`
    );
  },

  createSavedAnalysis: (projectId: string, payload: SavedAnalysisInput) =>
    requestJson<{ item: SavedAnalysisRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/saved-analyses`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  updateSavedAnalysis: (
    projectId: string,
    analysisId: string,
    patch: {
      name?: string;
      description?: string;
      spec?: Record<string, unknown>;
      pinned?: boolean;
    }
  ) =>
    requestJson<{ item: SavedAnalysisRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/saved-analyses/${encodeURIComponent(analysisId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }
    ),

  deleteSavedAnalysis: (projectId: string, analysisId: string) =>
    requestJson<{ deleted: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/saved-analyses/${encodeURIComponent(analysisId)}`,
      { method: 'DELETE' }
    ),
};
