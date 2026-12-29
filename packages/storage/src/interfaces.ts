import type {
  AccessAuditChannel,
  AccessAuditLogRecord,
  AccessAuditOutcome,
  AdminUserApiTokenRecord,
  AdminUserSummary,
  AgentMessageBlock,
  AgentMessageRecord,
  AgentThreadRecord,
  AgentThreadSource,
  ApiHealthDetailResult,
  ApiHealthSortBy,
  ApiHealthSummary,
  ApiTokenScope,
  CohortCompareRequest,
  CohortCompareResult,
  ConsoleUser,
  ControlPlaneAuditLogRecord,
  ErrorIssueDetail,
  ErrorIssueLevel,
  ErrorIssueRecord,
  ErrorIssueSortBy,
  ErrorIssueSparklinePoint,
  ErrorIssueStatus,
  ErrorIssueUpdateInput,
  ErrorStackFrameSourceContext,
  EventSchemaEntry,
  FeishuUserContextRecord,
  FrustrationSummaryResult,
  FunnelRequest,
  FunnelResult,
  FunnelStepSessionsRequest,
  FunnelStepSessionsResult,
  IdentityMapping,
  ModuleUsageReport,
  NormalizedEvent,
  OverviewMetrics,
  ProjectAlertEventRecord,
  ProjectAlertRuleInput,
  ProjectAlertRuleRecord,
  ProjectAlertRuleType,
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
  ReleaseSourceMapRecord,
  ReplayChunkMeta,
  ReplayMode,
  RoutePerfSummaryResult,
  SavedAnalysisInput,
  SavedAnalysisKind,
  SavedAnalysisRecord,
  SecurityActorRiskProfile,
  SecurityAgentInvestigationInput,
  SecurityAgentInvestigationRecord,
  SecurityAgentToolTraceStep,
  SecurityAutomationClustersReport,
  SecurityCategory,
  SecurityEnforcementLogRecord,
  SecurityIncidentDetail,
  SecurityIncidentRecord,
  SecurityIncidentSortBy,
  SecurityIncidentStatus,
  SecurityIncidentUpdateInput,
  SecurityPolicyEntityType,
  SecurityPolicyListEntry,
  SecurityPolicyListInput,
  SecurityPostureReport,
  SecurityRiskAction,
  SecurityRiskRuleInput,
  SecurityRiskRuleRecord,
  SecuritySeverity,
  SecurityTrustTier,
  SessionNarrativeResult,
  SessionSortBy,
  SessionSummary,
  TimelineEvent,
  UserActivityReport,
  UserActivitySummary,
  UserApiTokenRecord,
  UserRole,
  WebVitalsSummaryResult,
  WorkspaceInviteRecord,
} from '@prooftrace/protocol';
import type { ModuleUsageQueryFilter, UserActivityQueryFilter } from './analytics-compute.js';
import type {
  DependencyHealth,
  EngineDiagnostics,
  PgPoolStats,
  QueueHealthStats,
} from './observability/alerts.js';

export interface SessionFilter {
  projectId: string;
  fromTsMs?: number;
  toTsMs?: number;
  eventName?: string;
  urlPath?: string;
  brand?: string;
  runtimeMode?: string;
  hasErrors?: boolean;
  hasReplay?: boolean;
  /** When true, filters to playable, non-bot replays excluding instant zero-interaction bounces & pure long-idle hangs. */
  meaningfulReplay?: boolean;
  actorQuery?: string;
  sortBy?: SessionSortBy;
  limit?: number;
  offset?: number;
}

export interface SessionListPage {
  sessions: SessionSummary[];
  total: number;
  has_more: boolean;
}

export interface CreateProjectInput {
  id?: string;
  name: string;
  environment?: ProjectEnvironment;
  visibility?: ProjectVisibility;
  owner_user_id?: string;
  owner_name?: string;
  public_api_key?: string;
  allowed_origins?: string[];
  replay_mode?: ReplayMode;
  replay_sample_rate?: number;
  rate_limit_qps?: number;
  retention_days?: number;
  trace_url_template?: string;
}

export interface UpdateProjectInput {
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

export interface ErrorIssueUpsertInput {
  project_id: string;
  fingerprint: string;
  title: string;
  culprit: string;
  event_name: string;
  level?: ErrorIssueLevel;
  event_time: string;
  release_version: string;
  session_id: string;
  event_id: string;
}

export interface ErrorIssueUpsertResult {
  regressed: Array<{
    project_id: string;
    fingerprint: string;
    title: string;
    release_version: string;
  }>;
}

export interface ErrorIssueQueryFilter {
  projectId: string;
  fromTsMs: number;
  toTsMs: number;
  status?: ErrorIssueStatus | 'all';
  brand?: string;
  runtimeMode?: string;
  releaseVersion?: string;
  moduleKey?: string;
  query?: string;
  sortBy?: ErrorIssueSortBy;
  limit?: number;
  offset?: number;
}

export interface ErrorIssueAggregateRow {
  fingerprint: string;
  occurrences: number;
  affected_actors: number;
  affected_sessions: number;
  first_seen_at: string;
  last_seen_at: string;
  first_seen_release: string;
  last_seen_release: string;
  sample_title: string;
  sample_culprit: string;
  sample_event_name: string;
  sample_session_id: string;
  sample_event_id: string;
  top_brands: string[];
  top_runtime_modes: string[];
  top_modules: string[];
  sparkline: ErrorIssueSparklinePoint[];
}

export interface ErrorIssueDetailAnalytics {
  aggregate: ErrorIssueAggregateRow | null;
  timeseries: ErrorIssueDetail['timeseries'];
  breakdowns: ErrorIssueDetail['breakdowns'];
  samples: ErrorIssueDetail['samples'];
}

export interface ApiHealthQueryFilter {
  projectId: string;
  fromTsMs: number;
  toTsMs: number;
  brand?: string;
  runtimeMode?: string;
  releaseVersion?: string;
  moduleKey?: string;
  method?: string;
  query?: string;
  sortBy?: ApiHealthSortBy;
  limit?: number;
  offset?: number;
}

export interface ApiHealthDetailFilter {
  projectId: string;
  method: string;
  apiRoute: string;
  fromTsMs: number;
  toTsMs: number;
  brand?: string;
  runtimeMode?: string;
  releaseVersion?: string;
  moduleKey?: string;
  sampleLimit?: number;
}

export interface UpsertSourceMapInput {
  id?: string;
  project_id: string;
  release_version: string;
  file_name: string;
  url_path: string;
  debug_id?: string;
  object_key: string;
  byte_size: number;
  sha256: string;
  uploaded_by: string;
}

export interface SymbolicatedFrameCacheEntry {
  project_id: string;
  release_version: string;
  frame_hash: string;
  orig_file: string;
  orig_fn: string;
  orig_line: number;
  orig_col: number;
  source_context?: ErrorStackFrameSourceContext;
  sourcemap_id: string;
}

export interface CreateProjectAlertEventInput {
  id?: string;
  rule_id: string;
  project_id: string;
  rule_type: ProjectAlertRuleType;
  severity: 'warning' | 'critical';
  title: string;
  message: string;
  fingerprint: string;
  metric_value: string;
  threshold_value: string;
  delivered: boolean;
  delivery_error?: string;
  triggered_at?: string;
}

export interface VitalsQueryFilter {
  projectId: string;
  fromTsMs: number;
  toTsMs: number;
  brand?: string;
  runtimeMode?: string;
  releaseVersion?: string;
  moduleKey?: string;
  deviceType?: string;
}

export interface FrustrationQueryFilter {
  projectId: string;
  fromTsMs: number;
  toTsMs: number;
  brand?: string;
  runtimeMode?: string;
  releaseVersion?: string;
  moduleKey?: string;
  limit?: number;
}

export interface SecurityIncidentUpsertInput {
  project_id: string;
  fingerprint: string;
  title: string;
  category: SecurityCategory;
  event_name: string;
  severity: SecuritySeverity;
  trust_tier: SecurityTrustTier;
  max_risk_score: number;
  target_host: string;
  api_route: string;
  event_time: string;
  session_id: string;
  event_id: string;
}

export interface SecurityIncidentQueryFilter {
  projectId: string;
  fromTsMs: number;
  toTsMs: number;
  status?: SecurityIncidentStatus | 'all';
  severity?: SecuritySeverity;
  category?: SecurityCategory;
  trustTier?: SecurityTrustTier;
  query?: string;
  sortBy?: SecurityIncidentSortBy;
  limit?: number;
  offset?: number;
}

export interface SecurityIncidentAggregateRow {
  fingerprint: string;
  category: SecurityCategory;
  event_name: string;
  severity: SecuritySeverity;
  trust_tier: SecurityTrustTier;
  max_risk_score: number;
  target_host: string;
  api_route: string;
  occurrences: number;
  affected_actors: number;
  affected_sessions: number;
  unique_ip_hashes: number;
  blocked_count: number;
  challenged_count: number;
  first_seen_at: string;
  last_seen_at: string;
  sample_title: string;
  sample_session_id: string;
  sample_event_id: string;
  top_countries: string[];
  top_routes: string[];
  sparkline: ErrorIssueSparklinePoint[];
}

export interface SecurityIncidentDetailAnalytics {
  aggregate: SecurityIncidentAggregateRow | null;
  timeseries: SecurityIncidentDetail['timeseries'];
  breakdowns: SecurityIncidentDetail['breakdowns'];
  samples: SecurityIncidentDetail['samples'];
}

export interface CreateSecurityEnforcementLogInput {
  id?: string;
  project_id: string;
  event_id?: string;
  session_id?: string;
  actor_id?: string;
  ip_hash?: string;
  rule_id?: string;
  rule_type?: string;
  action: SecurityRiskAction;
  dry_run: boolean;
  risk_score: number;
  reasons: string[];
  webhook_delivered?: boolean;
  webhook_error?: string;
  created_at?: string;
}

export interface CreateControlPlaneAuditLogInput {
  id?: string;
  project_id?: string;
  actor_user_id: string;
  actor_name: string;
  action: string;
  resource_type: string;
  resource_id: string;
  detail_json?: Record<string, unknown>;
  created_at?: string;
}

export interface UpsertUserInput {
  provider: string;
  subject: string;
  tenant_key: string;
  name: string;
  avatar_url?: string;
  initial_role: UserRole;
  promote_to_admin?: boolean;
}

export interface SessionWithUser {
  digest: string;
  csrf_token: string;
  expires_at: string;
  user: ConsoleUser;
}

export interface CreateSessionInput {
  digest: string;
  user_id: string;
  csrf_token: string;
  expires_at: string;
}

export interface CreateLoginStateInput {
  digest: string;
  browser_digest: string;
  return_to: string | null;
  expires_at: string;
}

export interface CreateUserApiTokenInput {
  id: string;
  user_id: string;
  name: string;
  prefix: string;
  token_digest: string;
  scopes: ApiTokenScope[];
  allowed_ips?: string[];
  allowed_project_ids?: string[];
  expires_at: string | null;
}

export interface UpdateUserApiTokenInput {
  name?: string;
  allowed_ips?: string[];
  allowed_project_ids?: string[];
}

export interface UserApiTokenWithUser {
  token: UserApiTokenRecord;
  user: ConsoleUser;
}

export interface CreateWorkspaceInviteInput {
  id: string;
  token_digest: string;
  role: UserRole;
  note?: string;
  created_by: string;
  created_by_name: string;
  max_uses: number;
  expires_at: string;
}

export interface RedeemWorkspaceInviteResult {
  invite_id: string;
  role: UserRole;
  previous_role: UserRole;
  upgraded: boolean;
}

export interface CreateAccessAuditLogInput {
  id?: string;
  project_id?: string;
  actor_user_id?: string;
  actor_name?: string;
  actor_role?: string;
  auth_method?: string;
  token_id?: string;
  token_name?: string;
  token_prefix?: string;
  client_ip?: string;
  user_agent?: string;
  channel: AccessAuditChannel;
  action: string;
  method?: string;
  route?: string;
  status_code?: number;
  outcome?: AccessAuditOutcome;
  deny_reason?: string;
  duration_ms?: number;
  detail_json?: Record<string, unknown>;
  created_at?: string;
}

export interface AccessAuditQueryFilter {
  fromIso: string;
  toIso: string;
  projectId?: string;
  channel?: AccessAuditChannel;
  outcome?: AccessAuditOutcome;
  clientIp?: string;
  actorUserId?: string;
  tokenId?: string;
  limit?: number;
}

export interface CreateProjectInviteInput {
  id: string;
  project_id: string;
  token_digest: string;
  role: ProjectMemberRole;
  created_by: string;
  created_by_name: string;
  max_uses: number;
  expires_at: string;
}

export interface RedeemInviteResult {
  project_id: string;
  role: ProjectMemberRole;
  invite_id: string;
}

export interface CreateAgentThreadInput {
  id?: string;
  project_id: string;
  user_id: string;
  user_name: string;
  source?: AgentThreadSource;
  feishu_chat_id?: string;
  title?: string;
}

export interface AppendAgentMessageInput {
  id?: string;
  thread_id: string;
  project_id: string;
  role: 'user' | 'assistant';
  content: string;
  blocks?: AgentMessageBlock[];
  tool_trace?: SecurityAgentToolTraceStep[];
  model_name?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
}

export interface AnalyticsStore {
  init(): Promise<void>;
  insertEvents(events: NormalizedEvent[], options?: { asyncInsert?: boolean }): Promise<void>;
  upsertIdentityMappings(mappings: IdentityMapping[]): Promise<void>;
  insertReplayChunkMeta(meta: ReplayChunkMeta): Promise<void>;

  getOverviewMetrics(projectId: string, fromTsMs: number, toTsMs: number): Promise<OverviewMetrics>;
  listSessions(filter: SessionFilter): Promise<SessionSummary[]>;
  listSessionsPage(filter: SessionFilter): Promise<SessionListPage>;
  getSessionTimeline(projectId: string, sessionId: string): Promise<TimelineEvent[]>;
  getActorTimeline(projectId: string, actorId: string, fromTsMs?: number): Promise<TimelineEvent[]>;
  runFunnel(req: FunnelRequest): Promise<FunnelResult>;
  getFunnelStepSessions(req: FunnelStepSessionsRequest): Promise<FunnelStepSessionsResult>;
  listReplayChunks(projectId: string, sessionId: string, tabId?: string): Promise<ReplayChunkMeta[]>;

  // Phase 1 & Phase 3 Analytics & Agent Query Capabilities
  getUserActivityReport(filter: UserActivityQueryFilter): Promise<UserActivityReport>;
  getUserActivitySummaries(filter: UserActivityQueryFilter): Promise<UserActivitySummary[]>;
  getModuleUsageReport(filter: ModuleUsageQueryFilter): Promise<ModuleUsageReport>;
  compareCohorts(req: CohortCompareRequest): Promise<CohortCompareResult>;
  getSessionNarrative(
    projectId: string,
    opts: {
      sessionId?: string;
      actorId?: string;
      fromTsMs?: number;
      toTsMs?: number;
      maxSteps?: number;
    }
  ): Promise<SessionNarrativeResult>;
  runReadonlySql(
    projectId: string,
    sql: string,
    options?: { limit?: number }
  ): Promise<ReadonlyQueryResult>;

  // Route B1: Frontend Stability (Error Issues & API Health)
  getErrorIssuesAggregates(filter: ErrorIssueQueryFilter): Promise<ErrorIssueAggregateRow[]>;
  getErrorIssueDetailAnalytics(
    projectId: string,
    fingerprint: string,
    fromTsMs: number,
    toTsMs: number,
    sampleLimit?: number
  ): Promise<ErrorIssueDetailAnalytics>;
  getApiHealthReport(filter: ApiHealthQueryFilter): Promise<ApiHealthSummary>;
  getApiHealthEndpointDetail(filter: ApiHealthDetailFilter): Promise<ApiHealthDetailResult>;

  // Route B3: RUM Web Vitals, Soft-Nav & Frustration
  getWebVitalsSummary(filter: VitalsQueryFilter): Promise<WebVitalsSummaryResult>;
  getRoutePerfSummary(filter: VitalsQueryFilter): Promise<RoutePerfSummaryResult>;
  getFrustrationSummary(filter: FrustrationQueryFilter): Promise<FrustrationSummaryResult>;

  // Cybersecurity Telemetry & Risk Control Analytics
  getSecurityPostureReport(
    projectId: string,
    fromTsMs: number,
    toTsMs: number,
    allowedDomains?: string[]
  ): Promise<SecurityPostureReport>;
  getSecurityIncidentsAggregates(
    filter: SecurityIncidentQueryFilter
  ): Promise<SecurityIncidentAggregateRow[]>;
  getSecurityIncidentDetailAnalytics(
    projectId: string,
    fingerprint: string,
    fromTsMs: number,
    toTsMs: number,
    sampleLimit?: number
  ): Promise<SecurityIncidentDetailAnalytics>;
  getActorRiskProfile(
    projectId: string,
    actorId: string,
    fromTsMs: number,
    toTsMs: number,
    policyMatches?: SecurityPolicyListEntry[]
  ): Promise<SecurityActorRiskProfile>;
  getSecurityAutomationClusters(
    projectId: string,
    fromTsMs: number,
    toTsMs: number,
    limit?: number
  ): Promise<SecurityAutomationClustersReport>;

  /** GDPR / PIPL Right-to-be-Forgotten deletion; returns object keys to purge from blob storage. */
  deleteActorData(projectId: string, actorId: string): Promise<{ deletedObjectKeys: string[] }>;
  /** Purges all telemetry, identity mappings, and replay metadata for a deleted project. */
  deleteProjectData(projectId: string): Promise<{ deletedObjectKeys: string[] }>;
  /** Health probe for readiness checks. */
  ping?(): Promise<DependencyHealth>;
  /** Engine-level performance and multi-project diagnostics for ops/alerting. */
  getEngineDiagnostics?(): Promise<EngineDiagnostics>;
  close(): Promise<void>;
}

export interface ControlPlaneStore {
  init(): Promise<void>;

  // Projects
  getProjectByApiKey(apiKey: string): Promise<ProjectConfig | null>;
  getProjectById(projectId: string): Promise<ProjectConfig | null>;
  listProjects(): Promise<ProjectConfig[]>;
  createProject(input: CreateProjectInput): Promise<ProjectConfig>;
  updateProject(projectId: string, patch: UpdateProjectInput): Promise<ProjectConfig | null>;
  rotateProjectApiKey(
    projectId: string
  ): Promise<{ project: ProjectConfig; previous_api_key: string } | null>;
  deleteProject(projectId: string): Promise<boolean>;

  // Schemas & Semantic Catalog
  upsertEventSchemas(entries: EventSchemaEntry[]): Promise<void>;
  listEventSchemas(projectId: string): Promise<EventSchemaEntry[]>;
  countDistinctEventNames(projectId: string): Promise<number>;
  getProjectSemanticCatalog(projectId: string): Promise<ProjectSemanticCatalog | null>;
  upsertProjectSemanticCatalog(
    projectId: string,
    catalog: ProjectSemanticCatalog
  ): Promise<ProjectSemanticCatalog>;

  // Users, Sessions & OAuth Login States
  upsertUser(input: UpsertUserInput): Promise<ConsoleUser>;
  getUserById(userId: string): Promise<ConsoleUser | null>;
  getUserByProviderSubject(
    provider: string,
    subject: string,
    tenantKey: string
  ): Promise<ConsoleUser | null>;
  listUsers(): Promise<ConsoleUser[]>;
  listAdminUserSummaries(): Promise<AdminUserSummary[]>;
  updateUserRole(userId: string, role: UserRole): Promise<ConsoleUser | null>;
  updateUserEnabled(userId: string, enabled: boolean): Promise<ConsoleUser | null>;
  createSession(input: CreateSessionInput): Promise<void>;
  getSessionByDigest(digest: string): Promise<SessionWithUser | null>;
  deleteSessionByDigest(digest: string): Promise<void>;
  deleteSessionsByUserId(userId: string): Promise<void>;
  createLoginState(input: CreateLoginStateInput): Promise<void>;
  consumeLoginState(digest: string, browserDigest: string): Promise<{ return_to: string | null } | null>;
  purgeExpiredAuthRecords(): Promise<void>;

  // Workspace Invites (Admin-managed role onboarding)
  createWorkspaceInvite(input: CreateWorkspaceInviteInput): Promise<WorkspaceInviteRecord>;
  listWorkspaceInvites(): Promise<WorkspaceInviteRecord[]>;
  revokeWorkspaceInvite(inviteId: string): Promise<boolean>;
  redeemWorkspaceInvite(
    tokenDigest: string,
    userId: string
  ): Promise<RedeemWorkspaceInviteResult | null>;

  // Personal API / MCP Bearer Tokens
  createUserApiToken(input: CreateUserApiTokenInput): Promise<UserApiTokenRecord>;
  listUserApiTokens(userId: string): Promise<UserApiTokenRecord[]>;
  listAllUserApiTokens(limit?: number): Promise<AdminUserApiTokenRecord[]>;
  getUserApiTokenByDigest(digest: string): Promise<UserApiTokenWithUser | null>;
  touchUserApiToken(tokenId: string, clientIp?: string): Promise<void>;
  updateUserApiToken(
    tokenId: string,
    patch: UpdateUserApiTokenInput,
    userId?: string
  ): Promise<UserApiTokenRecord | null>;
  revokeUserApiToken(tokenId: string, userId?: string): Promise<boolean>;

  // Project Members & Shareable Invite Links
  listProjectMembers(projectId: string): Promise<ProjectMemberRecord[]>;
  listMembershipsForUser(userId: string): Promise<Array<{ project_id: string; role: ProjectMemberRole }>>;
  upsertProjectMember(input: {
    project_id: string;
    user_id: string;
    role: ProjectMemberRole;
    added_by: string;
  }): Promise<ProjectMemberRecord>;
  removeProjectMember(projectId: string, userId: string): Promise<boolean>;
  createProjectInvite(input: CreateProjectInviteInput): Promise<ProjectInviteRecord>;
  listProjectInvites(projectId: string): Promise<ProjectInviteRecord[]>;
  revokeProjectInvite(projectId: string, inviteId: string): Promise<boolean>;
  redeemProjectInvite(tokenDigest: string, userId: string): Promise<RedeemInviteResult | null>;

  // Route B1: Error Issue Triage State
  upsertErrorIssues(items: ErrorIssueUpsertInput[]): Promise<ErrorIssueUpsertResult>;
  listErrorIssuesMeta(projectId: string, fingerprints?: string[]): Promise<ErrorIssueRecord[]>;
  getErrorIssueMeta(projectId: string, fingerprint: string): Promise<ErrorIssueRecord | null>;
  updateErrorIssue(
    projectId: string,
    fingerprint: string,
    patch: ErrorIssueUpdateInput & {
      fallbackTitle?: string;
      fallbackCulprit?: string;
      fallbackEventName?: string;
      fallbackFirstSeenAt?: string;
      fallbackLastSeenAt?: string;
      fallbackFirstSeenRelease?: string;
      fallbackLastSeenRelease?: string;
      fallbackSampleSessionId?: string;
      fallbackSampleEventId?: string;
    }
  ): Promise<ErrorIssueRecord | null>;
  bulkUpdateErrorIssues(
    projectId: string,
    fingerprints: string[],
    patch: ErrorIssueUpdateInput
  ): Promise<number>;

  // Route B2: Release SourceMaps & Symbolication Cache
  upsertReleaseSourceMap(input: UpsertSourceMapInput): Promise<ReleaseSourceMapRecord>;
  listReleaseSourceMaps(projectId: string, releaseVersion?: string): Promise<ReleaseSourceMapRecord[]>;
  findSourceMapForFrame(
    projectId: string,
    releaseVersion: string,
    urlPathOrFile: string,
    debugId?: string
  ): Promise<ReleaseSourceMapRecord | null>;
  deleteReleaseSourceMaps(
    projectId: string,
    releaseVersion: string
  ): Promise<{ deletedCount: number; deletedObjectKeys: string[] }>;
  getSymbolicatedFramesCache(
    projectId: string,
    releaseVersion: string,
    frameHashes: string[]
  ): Promise<Map<string, SymbolicatedFrameCacheEntry>>;
  upsertSymbolicatedFramesCache(entries: SymbolicatedFrameCacheEntry[]): Promise<void>;

  // Route B2: Project Alert Rules & Delivery Audit Log
  listProjectIdsWithEnabledAlertRules(): Promise<string[]>;
  listProjectAlertRules(projectId: string): Promise<ProjectAlertRuleRecord[]>;
  getProjectAlertRule(projectId: string, ruleId: string): Promise<ProjectAlertRuleRecord | null>;
  createProjectAlertRule(
    projectId: string,
    input: ProjectAlertRuleInput
  ): Promise<ProjectAlertRuleRecord>;
  updateProjectAlertRule(
    projectId: string,
    ruleId: string,
    patch: Partial<ProjectAlertRuleInput>
  ): Promise<ProjectAlertRuleRecord | null>;
  deleteProjectAlertRule(projectId: string, ruleId: string): Promise<boolean>;
  markProjectAlertRuleTriggered(
    projectId: string,
    ruleId: string,
    triggeredAtIso: string
  ): Promise<void>;
  /**
   * Atomically claims an alert trigger slot if the rule is enabled and outside its cooldown window.
   * Returns `true` for the single winning replica and `false` if another replica already claimed it.
   */
  claimProjectAlertRuleTrigger(
    projectId: string,
    ruleId: string,
    triggeredAtIso: string,
    cooldownMinutes: number
  ): Promise<boolean>;
  recordProjectAlertEvent(input: CreateProjectAlertEventInput): Promise<ProjectAlertEventRecord>;
  listProjectAlertEvents(projectId: string, limit?: number): Promise<ProjectAlertEventRecord[]>;

  // Cybersecurity Control Plane (Configs, Secret Keys, Risk Rules, Incidents, Policy Lists, Audit)
  getProjectSecurityConfig(projectId: string): Promise<ProjectSecurityConfig | null>;
  upsertProjectSecurityConfig(
    projectId: string,
    patch: ProjectSecurityConfigInput
  ): Promise<ProjectSecurityConfig>;
  rotateProjectSecretKey(
    projectId: string
  ): Promise<{ secret_key: string; prefix: string; config: ProjectSecurityConfig } | null>;
  verifyProjectSecretKey(secretKey: string): Promise<ProjectConfig | null>;

  listSecurityRiskRules(projectId: string): Promise<SecurityRiskRuleRecord[]>;
  createSecurityRiskRule(
    projectId: string,
    input: SecurityRiskRuleInput
  ): Promise<SecurityRiskRuleRecord>;
  updateSecurityRiskRule(
    projectId: string,
    ruleId: string,
    patch: Partial<SecurityRiskRuleInput>
  ): Promise<SecurityRiskRuleRecord | null>;
  deleteSecurityRiskRule(projectId: string, ruleId: string): Promise<boolean>;

  upsertSecurityIncidents(items: SecurityIncidentUpsertInput[]): Promise<void>;
  listSecurityIncidentsMeta(
    projectId: string,
    fingerprints?: string[]
  ): Promise<SecurityIncidentRecord[]>;
  getSecurityIncidentMeta(
    projectId: string,
    fingerprint: string
  ): Promise<SecurityIncidentRecord | null>;
  updateSecurityIncident(
    projectId: string,
    fingerprint: string,
    patch: SecurityIncidentUpdateInput
  ): Promise<SecurityIncidentRecord | null>;

  listSecurityPolicyList(projectId: string): Promise<SecurityPolicyListEntry[]>;
  addSecurityPolicyEntry(
    projectId: string,
    input: SecurityPolicyListInput,
    createdBy: string
  ): Promise<SecurityPolicyListEntry>;
  deleteSecurityPolicyEntry(projectId: string, entryId: string): Promise<boolean>;
  matchSecurityPolicyEntries(
    projectId: string,
    entityType: SecurityPolicyEntityType,
    entityValue: string
  ): Promise<SecurityPolicyListEntry[]>;

  recordSecurityEnforcementLog(
    input: CreateSecurityEnforcementLogInput
  ): Promise<SecurityEnforcementLogRecord>;
  listSecurityEnforcementLogs(
    projectId: string,
    limit?: number
  ): Promise<SecurityEnforcementLogRecord[]>;

  upsertSecurityAgentInvestigation(
    projectId: string,
    clusterId: string,
    input: SecurityAgentInvestigationInput & { id?: string }
  ): Promise<SecurityAgentInvestigationRecord>;
  getLatestSecurityAgentInvestigation(
    projectId: string,
    clusterId: string
  ): Promise<SecurityAgentInvestigationRecord | null>;
  listSecurityAgentInvestigations(
    projectId: string,
    options?: { clusterIds?: string[]; limit?: number }
  ): Promise<SecurityAgentInvestigationRecord[]>;
  countRecentAutoInvestigations(projectId: string, sinceIso: string): Promise<number>;

  recordControlPlaneAuditLog(
    input: CreateControlPlaneAuditLogInput
  ): Promise<ControlPlaneAuditLogRecord>;
  listControlPlaneAuditLogs(
    projectId?: string,
    limit?: number
  ): Promise<ControlPlaneAuditLogRecord[]>;

  // Access & MCP Request IP Audit Logs
  recordAccessAuditLog(input: CreateAccessAuditLogInput): Promise<AccessAuditLogRecord>;
  listAccessAuditLogs(filter: AccessAuditQueryFilter): Promise<AccessAuditLogRecord[]>;

  // Ops Analyst Agent Threads, Messages, Saved Analyses & Feishu DM Bot State
  createAgentThread(input: CreateAgentThreadInput): Promise<AgentThreadRecord>;
  getAgentThread(projectId: string, threadId: string): Promise<AgentThreadRecord | null>;
  listAgentThreads(
    projectId: string,
    options?: { userId?: string; source?: AgentThreadSource; limit?: number }
  ): Promise<AgentThreadRecord[]>;
  updateAgentThreadTitle(
    projectId: string,
    threadId: string,
    title: string
  ): Promise<AgentThreadRecord | null>;
  deleteAgentThread(projectId: string, threadId: string): Promise<boolean>;
  appendAgentMessage(input: AppendAgentMessageInput): Promise<AgentMessageRecord>;
  listAgentMessages(threadId: string, limit?: number): Promise<AgentMessageRecord[]>;

  listSavedAnalyses(
    projectId: string,
    options?: { kind?: SavedAnalysisKind }
  ): Promise<SavedAnalysisRecord[]>;
  getSavedAnalysis(projectId: string, analysisId: string): Promise<SavedAnalysisRecord | null>;
  createSavedAnalysis(
    projectId: string,
    input: SavedAnalysisInput,
    createdBy: { userId: string; userName: string }
  ): Promise<SavedAnalysisRecord>;
  updateSavedAnalysis(
    projectId: string,
    analysisId: string,
    patch: {
      name?: string;
      description?: string;
      spec?: Record<string, unknown>;
      pinned?: boolean;
    }
  ): Promise<SavedAnalysisRecord | null>;
  deleteSavedAnalysis(projectId: string, analysisId: string): Promise<boolean>;

  getFeishuUserContext(openId: string, tenantKey: string): Promise<FeishuUserContextRecord | null>;
  upsertFeishuUserContext(input: {
    open_id: string;
    tenant_key: string;
    active_project_id?: string;
    active_thread_id?: string;
    pending_question?: string;
  }): Promise<FeishuUserContextRecord>;
  claimFeishuEventId(eventId: string, ttlSeconds?: number): Promise<boolean>;

  ping?(): Promise<DependencyHealth>;
  getPoolStats?(): PgPoolStats;

  close(): Promise<void>;
}

export interface ReplayBlobStore {
  init(): Promise<void>;
  putChunk(objectKey: string, gzipData: Uint8Array): Promise<void>;
  getChunk(objectKey: string): Promise<Uint8Array | null>;
  deleteChunks(objectKeys: string[]): Promise<void>;
  ping?(): Promise<DependencyHealth>;
}

export interface IngestQueueBatch {
  events: NormalizedEvent[];
  identities: IdentityMapping[];
  schemas: EventSchemaEntry[];
}

export interface IngestQueueAdapter {
  readonly mode: 'direct' | 'redis_stream';
  enqueue(batch: IngestQueueBatch): Promise<void>;
  ping?(): Promise<DependencyHealth>;
  getQueueHealth?(): Promise<QueueHealthStats>;
  close(): Promise<void>;
}
