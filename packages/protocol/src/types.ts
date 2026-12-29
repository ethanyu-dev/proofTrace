export type EventType =
  | '$pageview'
  | '$pageleave'
  | '$heartbeat'
  | '$subview'
  | 'custom'
  | '$error'
  | '$network'
  | '$identify'
  | '$vital'
  | '$frustration'
  | '$security';

export type ReplayMode = 'off' | 'sample' | 'on_error' | 'always';

export interface SdkInfo {
  name: string;
  version: string;
}

export interface ScreenInfo {
  w: number;
  h: number;
  dpr?: number;
}

export interface UtmParams {
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
  content?: string;
}

export interface EventContext {
  anonymous_id: string;
  user_id?: string;
  session_id: string;
  tab_id: string;
  release?: string;
  locale?: string;
  timezone?: string;
  screen?: ScreenInfo;
  utm?: UtmParams;
  referrer?: string;
}

export interface RawTelemetryEvent {
  event_id: string;
  seq_id: number;
  event_type: EventType;
  event_name: string;
  client_ts: number;
  url: string;
  path?: string;
  referrer_page?: string;
  active_duration_ms?: number;
  max_scroll_pct?: number;
  http_status?: number;
  net_duration_ms?: number;
  trace_id?: string;
  error_fingerprint?: string;
  error_message?: string;
  props?: Record<string, unknown>;
}

export interface BatchEnvelope {
  api_key: string;
  sdk?: SdkInfo;
  sent_at: number;
  context: EventContext;
  events: RawTelemetryEvent[];
}

export interface NormalizedEvent {
  project_id: string;
  event_time: string; // ISO-8601 UTC millisecond string
  event_time_ms: number;
  client_ts: number;
  ingested_at: string;

  event_id: string;
  seq_id: number;
  event_type: EventType;
  event_name: string;

  session_id: string;
  tab_id: string;
  anonymous_id: string;
  user_id: string;

  url: string;
  url_path: string;
  referrer_domain: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;

  country: string;
  region: string;
  device_type: string;
  os_name: string;
  browser_name: string;
  release_version: string;

  active_duration_ms: number;
  max_scroll_pct: number;
  http_status: number;
  net_duration_ms: number;
  trace_id: string;
  error_fingerprint: string;
  error_message: string;

  props_str: Record<string, string>;
  props_num: Record<string, number>;
}

export interface IdentityMapping {
  project_id: string;
  anonymous_id: string;
  canonical_user_id: string;
  updated_at: string;
}

export interface ReplayChunkMeta {
  project_id: string;
  session_id: string;
  tab_id: string;
  chunk_index: number;
  start_client_ts: number;
  end_client_ts: number;
  has_full_snapshot: boolean;
  events_count: number;
  byte_size: number;
  object_key: string;
  created_at: string;
}

export type ProjectEnvironment = 'dev' | 'test' | 'staging' | 'prod';
export type ProjectVisibility = 'private' | 'team';
export type UserRole = 'viewer' | 'member' | 'admin';
export type DefaultUserRole = 'viewer' | 'member';
export type ProjectMemberRole = 'viewer' | 'editor';
export type EffectiveProjectRole = 'owner' | 'admin' | 'editor' | 'viewer';
export type ApiTokenScope = 'read' | 'write' | 'admin';

export interface ProjectConfig {
  id: string;
  name: string;
  environment: ProjectEnvironment;
  visibility: ProjectVisibility;
  owner_user_id: string;
  owner_name: string;
  public_api_key: string;
  allowed_origins: string[];
  replay_mode: ReplayMode;
  replay_sample_rate: number;
  rate_limit_qps: number;
  retention_days: number;
  trace_url_template?: string;
  created_at: string;
  effective_role?: EffectiveProjectRole;
}

export interface RemoteSecuritySdkConfig {
  enabled: boolean;
  collect_csp?: boolean;
  collect_dom_tamper?: boolean;
  collect_sri?: boolean;
  collect_phishing?: boolean;
  collect_exfil?: boolean;
  collect_bot_signals?: boolean;
  replay_on_security?: boolean;
  replay_min_severity?: SecuritySeverity;
  allowed_hosts?: string[];
  allowed_script_domains?: string[];
  allowed_connect_domains?: string[];
  allowed_frame_ancestors?: string[];
  sensitive_routes?: string[];
}

export interface SecurityDirective {
  risk_score: number;
  risk_level: SecuritySeverity;
  action: SecurityRiskAction;
  force_replay?: boolean;
  challenge_required?: boolean;
  step_up_required?: boolean;
  reasons?: string[];
  ttl_sec?: number;
}

export type NetworkIgnorePresetName =
  | 'google'
  | 'global_ads'
  | 'cn_platforms'
  | 'product_analytics'
  | 'marketing_crm';

export interface RemoteSdkConfig {
  replay_mode: ReplayMode;
  replay_sample_rate: number;
  network_health_sample_rate?: number;
  network_ignore_urls?: string[];
  replay_trigger_on_frustration?: boolean;
  replay_trigger_on_security?: boolean;
  vitals_sample_rate?: number;
  error_ignore_patterns?: string[];
  security?: RemoteSecuritySdkConfig;
}

export interface RemoteConfigResponse {
  project_id: string;
  config: RemoteSdkConfig;
}

export interface AuthConfig {
  auth_required: boolean;
  feishu: boolean;
  local: boolean;
}

export interface ConsoleUser {
  id: string;
  provider: string;
  subject: string;
  tenant_key: string;
  name: string;
  avatar_url: string;
  role: UserRole;
  enabled: boolean;
  last_login_at: string | null;
  created_at: string;
}

export interface CurrentUser {
  id: string;
  name: string;
  avatar_url: string;
  role: UserRole;
  provider: string;
  csrf: string;
}

export interface DirectoryUser {
  id: string;
  name: string;
  avatar_url: string;
  role: UserRole;
}

export interface AdminUserSummary extends ConsoleUser {
  owned_project_count: number;
  member_project_count: number;
  active_token_count: number;
}

export interface UserApiTokenRecord {
  id: string;
  user_id: string;
  name: string;
  prefix: string;
  scopes: ApiTokenScope[];
  allowed_ips?: string[];
  allowed_project_ids?: string[];
  last_used_ip?: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}

export interface AdminUserApiTokenRecord extends UserApiTokenRecord {
  user_name: string;
  user_avatar_url: string;
  user_role: UserRole;
  user_enabled: boolean;
}

export interface WorkspaceInviteRecord {
  id: string;
  role: UserRole;
  note: string;
  created_by: string;
  created_by_name: string;
  max_uses: number;
  use_count: number;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
}

export type AccessAuditChannel = 'mcp' | 'api' | 'auth' | 'admin';
export type AccessAuditOutcome = 'allowed' | 'denied' | 'error';

export interface AccessAuditLogRecord {
  id: string;
  project_id: string;
  actor_user_id: string;
  actor_name: string;
  actor_role: string;
  auth_method: string;
  token_id: string;
  token_name: string;
  token_prefix: string;
  client_ip: string;
  user_agent: string;
  channel: AccessAuditChannel;
  action: string;
  method: string;
  route: string;
  status_code: number;
  outcome: AccessAuditOutcome;
  deny_reason: string;
  duration_ms: number;
  detail_json: Record<string, unknown>;
  created_at: string;
}

export interface AccessAuditIpSummary {
  client_ip: string;
  request_count: number;
  mcp_count: number;
  api_count: number;
  auth_count: number;
  denied_count: number;
  projects: string[];
  actors: string[];
  token_names: string[];
  first_seen_at: string;
  last_seen_at: string;
}

export interface AccessAuditProjectSummary {
  project_id: string;
  project_name: string;
  request_count: number;
  mcp_count: number;
  unique_ips: number;
  denied_count: number;
  last_seen_at: string;
}

export interface AccessAuditTokenSummary {
  token_id: string;
  token_name: string;
  token_prefix: string;
  actor_user_id: string;
  actor_name: string;
  request_count: number;
  unique_ips: number;
  denied_count: number;
  last_seen_ip: string;
  last_seen_at: string;
}

export interface AdminAuditOverviewResponse {
  from_ts: string;
  to_ts: string;
  hours: number;
  project_id: string | null;
  summary: {
    total_requests: number;
    mcp_requests: number;
    api_requests: number;
    auth_requests: number;
    admin_requests: number;
    denied_requests: number;
    error_requests: number;
    unique_ips: number;
    unique_actors: number;
    unique_tokens: number;
    unique_projects: number;
  };
  by_ip: AccessAuditIpSummary[];
  by_project: AccessAuditProjectSummary[];
  by_token: AccessAuditTokenSummary[];
  logs: AccessAuditLogRecord[];
}

export interface ProjectMemberRecord {
  project_id: string;
  user_id: string;
  user_name: string;
  user_avatar_url: string;
  role: ProjectMemberRole;
  added_by: string;
  created_at: string;
}

export interface ProjectInviteRecord {
  id: string;
  project_id: string;
  role: ProjectMemberRole;
  created_by: string;
  created_by_name: string;
  max_uses: number;
  use_count: number;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
}

export interface EventSchemaEntry {
  project_id: string;
  event_name: string;
  prop_key: string;
  value_type: 'string' | 'number' | 'boolean';
  last_seen_at: string;
}

export interface SessionSummary {
  project_id: string;
  session_id: string;
  anonymous_id: string;
  user_id: string;
  resolved_actor_id: string;
  start_time: string;
  end_time: string;
  entry_path: string;
  exit_path: string;
  country: string;
  device_type: string;
  browser_name: string;
  pv_count: number;
  custom_event_count: number;
  js_error_count: number;
  api_error_count: number;
  total_active_ms: number;
  triggered_events: string[];
  has_replay: boolean;
  replay_chunk_count: number;
  replay_playable?: boolean;
  replay_events_count?: number;
  replay_byte_size?: number;
  replay_duration_ms?: number;
}

export interface TimelineEvent extends NormalizedEvent {
  resolved_actor_id: string;
  seek_replay_offset_ms: number; // -1 if no replay exists for this session+tab
}

export type FunnelPropFilterOp = 'eq' | 'neq' | 'contains';

export interface FunnelPropFilter {
  key: string;
  op: FunnelPropFilterOp;
  value: string;
}

export interface FunnelStepInput {
  label?: string;
  event_type: EventType;
  event_name?: string;
  url_path?: string;
  /** Matches any url_path starting with this prefix (e.g. '/pricing' matches '/pricing/pro'). */
  url_path_prefix?: string;
  /** Optional props_str match predicates (all predicates must match). */
  prop_filters?: FunnelPropFilter[];
}

export interface FunnelRequest {
  project_id: string;
  window_seconds: number;
  from_ts_ms: number;
  to_ts_ms: number;
  steps: FunnelStepInput[];
  /** Optional global brand filter (`props_str['brand']`). */
  brand?: string;
  /** Optional global runtime_mode filter (`props_str['runtime_mode']`). */
  runtime_mode?: string;
}

export interface FunnelDropoffError {
  event_type: string;
  event_name: string;
  message: string;
  affected_actors: number;
}

export interface FunnelStepResult {
  step: number;
  label: string;
  actors_reached: number;
  conversion_from_start_pct: number;
  conversion_from_prev_pct: number;
  dropoff_errors: FunnelDropoffError[];
}

export interface FunnelResult {
  steps: FunnelStepResult[];
  window_seconds: number;
}

export type FunnelStepOutcome = 'dropped' | 'converted';

export interface FunnelStepSessionsRequest extends FunnelRequest {
  /** 1-based step index. For `dropped`, must be >= 2 (reached step_index - 1, failed to reach step_index). */
  step_index: number;
  outcome: FunnelStepOutcome;
  limit?: number;
}

export interface FunnelStepSessionsResult {
  step_index: number;
  outcome: FunnelStepOutcome;
  total_actors: number;
  sessions: SessionSummary[];
}

export type SessionSortBy = 'recent' | 'active_ms' | 'errors';

export interface OverviewMetrics {
  total_events: number;
  total_pageviews: number;
  total_custom_events: number;
  total_errors: number;
  total_api_errors: number;
  unique_actors: number;
  total_sessions: number;
  sessions_with_replay: number;
  avg_active_duration_ms: number;
  timeseries: Array<{
    bucket: string;
    pageviews: number;
    custom_events: number;
    errors: number;
  }>;
  top_custom_events: Array<{
    event_name: string;
    count: number;
    unique_actors: number;
  }>;
  top_errors: Array<{
    error_fingerprint: string;
    error_message: string;
    count: number;
    affected_sessions: number;
  }>;
}

// ==================== Phase 1 & Phase 3 Analytics & Agent Types ====================

export interface TimeInterval {
  start: number;
  end: number;
}

export interface ModuleResolution {
  normalized_path: string;
  module_group: string;
  module_key: string;
  module_label?: string;
  sub_module?: string;
}

export interface ModuleCatalogItem {
  module_group: string;
  module_key: string;
  label: string;
  path: string;
  sub_modules?: string[];
  spec_summary?: string;
  hidden_brands?: string[];
}

export interface SemanticEventPropertyDoc {
  key: string;
  type: string;
  description: string;
  enum_values?: string[];
}

export interface SemanticEventDoc {
  event_name: string;
  event_type?: EventType;
  description: string;
  properties?: SemanticEventPropertyDoc[];
}

export interface MetricGlossaryItem {
  name: string;
  unit: string;
  description: string;
  formula: string;
  caveats?: string;
}

export interface ProjectSemanticCatalog {
  project_id: string;
  app_name?: string;
  updated_at: string;
  modules: ModuleCatalogItem[];
  events: SemanticEventDoc[];
  metrics_glossary: MetricGlossaryItem[];
  notes?: string;
}

export interface UserModuleBreakdownItem {
  module_group: string;
  module_key: string;
  module_label: string;
  active_ms: number;
  wall_ms: number;
  visit_count: number;
  write_action_count: number;
  write_error_count: number;
}

export interface UserDailyBreakdownItem {
  date: string; // YYYY-MM-DD (UTC)
  deduped_active_ms: number;
  raw_active_ms: number;
  wall_span_ms: number;
  sessions: number;
  pageviews: number;
  write_actions: number;
  errors: number;
}

export interface UserActivitySummary {
  project_id: string;
  actor_id: string;
  display_name: string;
  linked_anonymous_ids: string[];
  session_count: number;
  active_days: number;
  deduped_active_ms: number;
  raw_active_ms: number;
  wall_span_ms: number;
  pageview_count: number;
  custom_event_count: number;
  write_action_count: number;
  write_success_count: number;
  write_error_count: number;
  ai_tool_call_count: number;
  js_error_count: number;
  api_error_count: number;
  first_seen: string;
  last_seen: string;
  brands: string[];
  runtime_modes: string[];
  top_modules: UserModuleBreakdownItem[];
  daily_breakdown: UserDailyBreakdownItem[];
}

export interface UserActivityReport {
  users: UserActivitySummary[];
  total_active_users: number;
  total_deduped_active_ms: number;
}

export interface ModuleUsageRow {
  module_group: string;
  module_key: string;
  module_label: string;
  sub_module: string;
  normalized_path: string;
  actor_id?: string;
  unique_actors: number;
  session_count: number;
  visit_count: number;
  total_active_ms: number;
  avg_active_ms_per_visit: number;
  p50_visit_active_ms: number;
  p90_visit_active_ms: number;
  total_wall_ms: number;
  write_action_count: number;
  write_success_count: number;
  write_error_count: number;
  avg_first_write_ms: number | null;
  p50_first_write_ms: number | null;
  ai_tool_call_count: number;
  ai_tool_total_ms: number;
  js_error_count: number;
  api_error_count: number;
}

export interface ModuleUsageReport {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  group_by: 'module_key' | 'module_group' | 'sub_module' | 'actor';
  total_active_ms: number;
  total_visits: number;
  total_write_actions: number;
  rows: ModuleUsageRow[];
}

export type CohortDimension =
  | 'brand'
  | 'runtime_mode'
  | 'actor_id'
  | 'release_version'
  | 'time_window';

export interface CohortSelector {
  label?: string;
  value?: string; // used for brand / runtime_mode / actor_id / release_version
  from_ts_ms?: number; // optional override (required for time_window)
  to_ts_ms?: number;
}

export interface CohortCompareRequest {
  project_id: string;
  dimension: CohortDimension;
  from_ts_ms: number;
  to_ts_ms: number;
  module_key?: string;
  module_group?: string;
  left: CohortSelector;
  right: CohortSelector;
}

export interface CohortMetricSnapshot {
  label: string;
  unique_actors: number;
  session_count: number;
  total_deduped_active_ms: number;
  avg_active_ms_per_actor: number;
  avg_active_ms_per_session: number;
  visit_count: number;
  p50_visit_active_ms: number;
  p90_visit_active_ms: number;
  write_action_count: number;
  write_error_rate_pct: number;
  avg_first_write_ms: number | null;
  ai_tool_call_count: number;
  error_count: number;
}

export interface CohortCompareResult {
  project_id: string;
  dimension: CohortDimension;
  module_filter?: string;
  left: CohortMetricSnapshot;
  right: CohortMetricSnapshot;
  deltas: {
    avg_active_ms_per_actor_pct: number | null;
    p50_visit_active_ms_pct: number | null;
    write_error_rate_pp: number;
    avg_first_write_ms_pct: number | null;
  };
}

export interface NarrativeModuleSegment {
  module_group: string;
  module_key: string;
  module_label: string;
  sub_module: string;
  url_path: string;
  tab_id: string;
  entered_at: string;
  left_at: string;
  active_ms: number;
  wall_ms: number;
  write_success_count: number;
  write_error_count: number;
  ai_tool_call_count: number;
  error_count: number;
}

export interface NarrativeStep {
  offset_sec: number;
  timestamp: string;
  session_id: string;
  tab_id: string;
  category: 'navigation' | 'submodule' | 'write' | 'ai_tool' | 'custom' | 'error' | 'identify';
  module_key: string;
  summary: string;
  detail?: Record<string, unknown>;
  seek_replay_offset_ms: number;
}

export interface SessionNarrativeResult {
  project_id: string;
  scope: 'session' | 'actor';
  target_id: string;
  actor_id: string;
  session_ids: string[];
  start_time: string;
  end_time: string;
  deduped_active_ms: number;
  wall_span_ms: number;
  total_raw_events: number;
  collapsed_heartbeats: number;
  summary_text: string;
  module_segments: NarrativeModuleSegment[];
  steps: NarrativeStep[];
  replay_hints: Array<{
    session_id: string;
    tab_id: string;
    has_replay: boolean;
    error_seek_offsets_ms: number[];
  }>;
}

export interface ReadonlyQueryResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  row_count: number;
  truncated: boolean;
  engine: 'sqlite' | 'clickhouse';
  elapsed_ms: number;
}

// ==================== Route B: Frontend Stability, Error Issues & API Health ====================

export type ErrorIssueStatus = 'open' | 'resolved' | 'ignored' | 'regressed';
export type ErrorIssueLevel = 'fatal' | 'error' | 'warning';
export type ErrorIssueSortBy = 'last_seen' | 'occurrences' | 'affected_actors' | 'first_seen';

export interface ErrorStackFrameSourceContext {
  pre: string[];
  line: string;
  post: string[];
}

export interface ErrorStackFrame {
  file: string;
  fn: string;
  line: number;
  col: number;
  in_app: boolean;
  /** True when mapped to original source via an uploaded SourceMap */
  symbolicated?: boolean;
  orig_file?: string;
  orig_fn?: string;
  orig_line?: number;
  orig_col?: number;
  debug_id?: string;
  source_context?: ErrorStackFrameSourceContext;
}

export interface ErrorIssueRecord {
  project_id: string;
  fingerprint: string;
  title: string;
  culprit: string;
  event_name: string;
  status: ErrorIssueStatus;
  level: ErrorIssueLevel;
  assignee_user_id: string;
  assignee_name?: string;
  first_seen_at: string;
  last_seen_at: string;
  first_seen_release: string;
  last_seen_release: string;
  resolved_in_release: string;
  resolved_at: string | null;
  ignored_until: string | null;
  sample_session_id: string;
  sample_event_id: string;
  note: string;
  updated_at: string;
}

export interface ErrorIssueSparklinePoint {
  bucket: string;
  count: number;
}

export interface ErrorIssueSummary extends ErrorIssueRecord {
  occurrences: number;
  affected_actors: number;
  affected_sessions: number;
  top_brands: string[];
  top_runtime_modes: string[];
  top_modules: string[];
  sparkline: ErrorIssueSparklinePoint[];
}

export interface ErrorIssueListResult {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  items: ErrorIssueSummary[];
  total: number;
  counts_by_status: Record<ErrorIssueStatus, number>;
  has_more: boolean;
}

export interface StabilityBreakdownItem {
  value: string;
  count: number;
  pct: number;
}

export interface ErrorIssueSampleEvent {
  event_id: string;
  event_time: string;
  event_name: string;
  session_id: string;
  tab_id: string;
  resolved_actor_id: string;
  url: string;
  url_path: string;
  release_version: string;
  brand: string;
  runtime_mode: string;
  module_key: string;
  browser_name: string;
  os_name: string;
  device_type: string;
  error_message: string;
  stack: string;
  component_stack: string;
  handled: boolean;
  frames: ErrorStackFrame[];
  debug_ids?: Record<string, string>;
  breadcrumbs: Array<{
    ts: number;
    category: string;
    message: string;
    data?: Record<string, unknown>;
  }>;
  seek_replay_offset_ms: number;
  has_replay: boolean;
}

export interface ErrorIssueDetail {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  issue: ErrorIssueSummary;
  timeseries: Array<{
    bucket: string;
    count: number;
    affected_actors: number;
  }>;
  breakdowns: {
    brand: StabilityBreakdownItem[];
    runtime_mode: StabilityBreakdownItem[];
    release_version: StabilityBreakdownItem[];
    browser_name: StabilityBreakdownItem[];
    module_key: StabilityBreakdownItem[];
  };
  samples: ErrorIssueSampleEvent[];
}

export interface ErrorIssueUpdateInput {
  status?: ErrorIssueStatus;
  level?: ErrorIssueLevel;
  assignee_user_id?: string | null;
  resolved_in_release?: string;
  ignored_until?: string | null;
  note?: string;
}

export type ApiHealthSortBy = 'error_rate' | 'p95' | 'errors' | 'biz_errors' | 'requests';

export interface ApiHealthEndpointRow {
  method: string;
  api_route: string;
  weighted_requests: number;
  raw_samples: number;
  error_count: number;
  http_4xx_count: number;
  http_5xx_count: number;
  net_err_count: number;
  biz_err_count: number;
  slow_count: number;
  error_rate_pct: number;
  http_5xx_rate_pct: number;
  biz_error_rate_pct: number;
  p50_ms: number;
  p90_ms: number;
  p95_ms: number;
  p99_ms: number;
  top_modules: string[];
  top_brands: string[];
}

export interface ApiHealthSummary {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  total_weighted_requests: number;
  total_raw_samples: number;
  total_errors: number;
  overall_error_rate_pct: number;
  http_5xx_rate_pct: number;
  biz_error_rate_pct: number;
  global_p95_ms: number;
  endpoints: ApiHealthEndpointRow[];
  has_more: boolean;
}

export interface ApiHealthSample {
  event_id: string;
  event_time: string;
  event_name: string;
  session_id: string;
  tab_id: string;
  resolved_actor_id: string;
  method: string;
  api_path: string;
  api_route: string;
  http_status: number;
  net_duration_ms: number;
  biz_error_code: string;
  biz_error_message: string;
  error_message: string;
  trace_id: string;
  brand: string;
  runtime_mode: string;
  module_key: string;
  release_version: string;
  seek_replay_offset_ms: number;
  has_replay: boolean;
}

export interface ApiHealthDetailResult {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  method: string;
  api_route: string;
  summary: ApiHealthEndpointRow;
  timeseries: Array<{
    bucket: string;
    weighted_requests: number;
    errors: number;
    biz_errors: number;
    p50_ms: number;
    p95_ms: number;
    p99_ms: number;
  }>;
  status_breakdown: Array<{
    code: string;
    kind: 'http_2xx' | 'http_4xx' | 'http_5xx' | 'network' | 'biz_error';
    count: number;
  }>;
  breakdowns: {
    brand: StabilityBreakdownItem[];
    runtime_mode: StabilityBreakdownItem[];
    module_key: StabilityBreakdownItem[];
    release_version: StabilityBreakdownItem[];
  };
  samples: ApiHealthSample[];
}

// ==================== Route B2: SourceMaps & Project Alert Rules ====================

export interface ReleaseSourceMapRecord {
  id: string;
  project_id: string;
  release_version: string;
  file_name: string;
  url_path: string;
  debug_id: string;
  object_key: string;
  byte_size: number;
  sha256: string;
  uploaded_by: string;
  created_at: string;
}

export interface ReleaseSourceMapSummary {
  release_version: string;
  file_count: number;
  total_bytes: number;
  latest_uploaded_at: string;
  files: ReleaseSourceMapRecord[];
}

export type ProjectAlertRuleType =
  | 'error_regression'
  | 'error_spike'
  | 'api_degradation'
  | 'vitals_regression'
  | 'security_incident_critical'
  | 'supply_chain_anomaly'
  | 'auth_attack_spike'
  | 'api_abuse_spike';

export type ProjectAlertChannel = 'feishu' | 'webhook';

export interface ProjectAlertRuleRecord {
  id: string;
  project_id: string;
  name: string;
  rule_type: ProjectAlertRuleType;
  enabled: boolean;
  channel: ProjectAlertChannel;
  webhook_url: string;
  window_minutes: number;
  cooldown_minutes: number;
  threshold_count: number;
  threshold_rate_pct: number;
  threshold_latency_ms: number;
  brand_filter: string;
  module_filter: string;
  api_route_filter: string;
  last_triggered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectAlertRuleInput {
  name: string;
  rule_type: ProjectAlertRuleType;
  enabled?: boolean;
  channel?: ProjectAlertChannel;
  webhook_url: string;
  window_minutes?: number;
  cooldown_minutes?: number;
  threshold_count?: number;
  threshold_rate_pct?: number;
  threshold_latency_ms?: number;
  brand_filter?: string;
  module_filter?: string;
  api_route_filter?: string;
}

export interface ProjectAlertEventRecord {
  id: string;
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
  delivery_error: string;
  triggered_at: string;
}

export interface ProjectAlertEvaluationOutcome {
  evaluated_rules: number;
  triggered_events: ProjectAlertEventRecord[];
}

// ==================== Route B3: RUM Web Vitals, Soft-Nav & Frustration ====================

export type WebVitalMetricName = 'LCP' | 'INP' | 'CLS' | 'FCP' | 'TTFB';
export type WebVitalRating = 'good' | 'needs-improvement' | 'poor';

export interface WebVitalMetricSummary {
  metric: WebVitalMetricName;
  sample_count: number;
  p50: number;
  p75: number;
  p90: number;
  p95: number;
  good_pct: number;
  ni_pct: number;
  poor_pct: number;
  rating: WebVitalRating;
}

export interface WebVitalsBreakdownRow {
  key: string;
  sample_count: number;
  lcp_p75: number;
  inp_p75: number;
  cls_p75: number;
  ttfb_p75: number;
  fcp_p75: number;
  poor_pct: number;
}

export interface WebVitalsSummaryResult {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  metrics: WebVitalMetricSummary[];
  by_module: WebVitalsBreakdownRow[];
  by_release: WebVitalsBreakdownRow[];
  by_brand: WebVitalsBreakdownRow[];
  by_device: WebVitalsBreakdownRow[];
}

export interface RoutePerfRow {
  module_key: string;
  from_module_key: string;
  transition_type: string;
  sample_count: number;
  route_change_p50_ms: number;
  route_change_p75_ms: number;
  route_change_p95_ms: number;
  api_settle_p75_ms: number;
  avg_long_tasks: number;
  total_blocking_p75_ms: number;
  top_brands: string[];
}

export interface LongTaskScriptRow {
  script_url: string;
  count: number;
  p95_ms: number;
  total_blocking_ms: number;
}

export interface RoutePerfSummaryResult {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  routes: RoutePerfRow[];
  long_tasks_total: number;
  long_task_scripts: LongTaskScriptRow[];
}

export interface FrustrationHotspotRow {
  event_name: '$rage_click' | '$dead_click';
  target_selector: string;
  target_tag: string;
  module_key: string;
  count: number;
  affected_actors: number;
  affected_sessions: number;
  top_brands: string[];
  top_runtime_modes: string[];
  sample_session_id: string;
  sample_tab_id: string;
  sample_event_id: string;
  sample_seek_replay_offset_ms: number;
  sample_has_replay: boolean;
  last_seen_at: string;
}

export interface FrustrationSummaryResult {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  total_rage_clicks: number;
  total_dead_clicks: number;
  affected_sessions: number;
  hotspots: FrustrationHotspotRow[];
}

// ==================== Cybersecurity Telemetry & Risk Control ====================

export type SecurityEventName =
  | '$sec_csp_violation'
  | '$sec_sri_failure'
  | '$sec_dom_tamper'
  | '$sec_runtime_hook'
  | '$sec_phishing_host'
  | '$sec_exfil_suspect'
  | '$sec_bot_signal'
  | '$sec_auth_event'
  | '$sec_access_anomaly'
  | '$sec_risk_decision'
  | '$sec_ingest_abuse';

export type SecurityCategory =
  | 'supply_chain'
  | 'xss_csp'
  | 'phishing_clickjack'
  | 'data_exfil'
  | 'bot_automation'
  | 'auth_account'
  | 'api_abuse'
  | 'ingest_abuse';

export type SecuritySeverity = 'low' | 'medium' | 'high' | 'critical';
export type SecurityTrustTier = 'client_advisory' | 'edge_observed' | 'server_verified';
export type SecurityRiskAction = 'allow' | 'observe' | 'challenge' | 'step_up' | 'rate_limit' | 'block';
export type SecurityIncidentStatus =
  | 'open'
  | 'investigating'
  | 'confirmed'
  | 'false_positive'
  | 'mitigated';
export type SecurityIncidentSortBy =
  | 'last_seen'
  | 'occurrences'
  | 'max_risk_score'
  | 'affected_actors';
export type SecurityRuleType =
  | 'credential_stuffing'
  | 'account_brute_force'
  | 'impossible_travel'
  | 'idor_api_enumeration'
  | 'headless_bypass_ui'
  | 'data_exfil_burst'
  | 'supply_chain_tamper'
  | 'phishing_clone_detect'
  | 'sensitive_endpoint_abuse'
  | 'browser_use_automation';
export type SecurityRuleMode = 'dry_run' | 'enforce';
export type SecurityPolicyListType = 'allow' | 'watch' | 'challenge' | 'block';
export type SecurityPolicyEntityType = 'ip_hash' | 'ip_prefix' | 'asn' | 'actor_id' | 'domain';

export interface RiskThresholds {
  observe: number;
  challenge: number;
  block: number;
}

export interface ProjectSecurityConfig {
  project_id: string;
  enabled: boolean;
  collect_csp: boolean;
  collect_dom_tamper: boolean;
  collect_sri: boolean;
  collect_phishing: boolean;
  collect_exfil: boolean;
  collect_bot_signals: boolean;
  replay_on_security: boolean;
  replay_min_severity: SecuritySeverity;
  allowed_hosts: string[];
  allowed_script_domains: string[];
  allowed_connect_domains: string[];
  allowed_frame_ancestors: string[];
  sensitive_routes: string[];
  risk_thresholds: RiskThresholds;
  soar_webhook_url: string;
  ip_hash_salt_version: number;
  has_server_secret_key: boolean;
  server_secret_key_prefix: string;
  updated_at: string;
}

export interface ProjectSecurityConfigInput {
  enabled?: boolean;
  collect_csp?: boolean;
  collect_dom_tamper?: boolean;
  collect_sri?: boolean;
  collect_phishing?: boolean;
  collect_exfil?: boolean;
  collect_bot_signals?: boolean;
  replay_on_security?: boolean;
  replay_min_severity?: SecuritySeverity;
  allowed_hosts?: string[];
  allowed_script_domains?: string[];
  allowed_connect_domains?: string[];
  allowed_frame_ancestors?: string[];
  sensitive_routes?: string[];
  risk_thresholds?: Partial<RiskThresholds>;
  soar_webhook_url?: string;
}

export interface SecurityRiskRuleRecord {
  id: string;
  project_id: string;
  name: string;
  rule_type: SecurityRuleType;
  enabled: boolean;
  mode: SecurityRuleMode;
  window_seconds: number;
  threshold_count: number;
  distinct_threshold: number;
  score_weight: number;
  action: SecurityRiskAction;
  cooldown_minutes: number;
  filter_json: Record<string, string>;
  last_triggered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SecurityRiskRuleInput {
  name: string;
  rule_type: SecurityRuleType;
  enabled?: boolean;
  mode?: SecurityRuleMode;
  window_seconds?: number;
  threshold_count?: number;
  distinct_threshold?: number;
  score_weight?: number;
  action?: SecurityRiskAction;
  cooldown_minutes?: number;
  filter_json?: Record<string, string>;
}

export interface SecurityIncidentRecord {
  project_id: string;
  fingerprint: string;
  title: string;
  category: SecurityCategory;
  event_name: string;
  severity: SecuritySeverity;
  trust_tier: SecurityTrustTier;
  status: SecurityIncidentStatus;
  max_risk_score: number;
  target_host: string;
  api_route: string;
  assignee_user_id: string;
  assignee_name?: string;
  first_seen_at: string;
  last_seen_at: string;
  sample_session_id: string;
  sample_event_id: string;
  note: string;
  updated_at: string;
}

export interface SecurityIncidentSummary extends SecurityIncidentRecord {
  occurrences: number;
  affected_actors: number;
  affected_sessions: number;
  unique_ip_hashes: number;
  blocked_count: number;
  challenged_count: number;
  top_countries: string[];
  top_routes: string[];
  sparkline: ErrorIssueSparklinePoint[];
}

export interface SecurityIncidentListResult {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  items: SecurityIncidentSummary[];
  total: number;
  counts_by_status: Record<SecurityIncidentStatus, number>;
  counts_by_severity: Record<SecuritySeverity, number>;
  has_more: boolean;
}

export interface SecurityIncidentSampleEvent {
  event_id: string;
  event_time: string;
  event_name: string;
  category: SecurityCategory;
  severity: SecuritySeverity;
  trust_tier: SecurityTrustTier;
  risk_score: number;
  action: SecurityRiskAction;
  session_id: string;
  tab_id: string;
  resolved_actor_id: string;
  url: string;
  url_path: string;
  target_host: string;
  api_route: string;
  country: string;
  ip_hash: string;
  ip_prefix: string;
  asn: string;
  device_type: string;
  browser_name: string;
  release_version: string;
  detail_props: Record<string, string>;
  seek_replay_offset_ms: number;
  has_replay: boolean;
}

export interface SecurityIncidentDetail {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  incident: SecurityIncidentSummary;
  timeseries: Array<{
    bucket: string;
    count: number;
    affected_actors: number;
    max_risk_score: number;
  }>;
  breakdowns: {
    country: StabilityBreakdownItem[];
    trust_tier: StabilityBreakdownItem[];
    target_host: StabilityBreakdownItem[];
    api_route: StabilityBreakdownItem[];
    action: StabilityBreakdownItem[];
  };
  samples: SecurityIncidentSampleEvent[];
}

export interface SecurityIncidentUpdateInput {
  status?: SecurityIncidentStatus;
  severity?: SecuritySeverity;
  assignee_user_id?: string | null;
  note?: string;
}

export type SecurityAutomationClusterKind =
  | 'low_entropy_clone'
  | 'browser_use_som'
  | 'bot_kinematics'
  | 'automation_env_signal';

export type SecurityAgentVerdict =
  | 'malicious_automation'
  | 'grey_scraping'
  | 'benign_bot'
  | 'product_bug'
  | 'inconclusive';

export type SecurityAgentInvestigationStatus = 'running' | 'completed' | 'failed';

export type SecurityAgentTriggerSource = 'manual' | 'auto_scheduler' | 'external_mcp';

export interface SecurityClusterBaselineComparison {
  peer_sessions: number;
  peer_single_page_ratio: number;
  peer_identify_rate: number;
  peer_p50_exit_s: number | null;
  peer_error_rate: number;
}

export interface SecurityAgentToolTraceStep {
  tool: string;
  args_summary: string;
  duration_ms: number;
  ok: boolean;
  result_summary: string;
}

export interface SecurityAgentInvestigationRecord {
  id: string;
  project_id: string;
  cluster_id: string;
  cluster_fingerprint: string;
  trigger_source: SecurityAgentTriggerSource;
  status: SecurityAgentInvestigationStatus;
  verdict: SecurityAgentVerdict;
  threat_label: string;
  confidence: number;
  what_script_is_doing: string;
  evidence_chain: string[];
  ruled_out_hypotheses: string[];
  recommended_actions: string[];
  tool_trace: SecurityAgentToolTraceStep[];
  model_name: string;
  prompt_tokens: number;
  completion_tokens: number;
  error_message: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface SecurityAgentInvestigationInput {
  cluster_fingerprint?: string;
  trigger_source?: SecurityAgentTriggerSource;
  status?: SecurityAgentInvestigationStatus;
  verdict: SecurityAgentVerdict;
  threat_label: string;
  confidence: number;
  what_script_is_doing: string;
  evidence_chain?: string[];
  ruled_out_hypotheses?: string[];
  recommended_actions?: string[];
  tool_trace?: SecurityAgentToolTraceStep[];
  model_name?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  error_message?: string;
  created_by?: string;
}

export interface SecurityAgentRuntimeStatus {
  configured: boolean;
  provider: 'gemini' | 'openai_compatible' | 'none';
  model: string;
  auto_investigate_enabled: boolean;
}

export interface SecurityAutomationCluster {
  cluster_id: string;
  cluster_kind: SecurityAutomationClusterKind;
  cluster_label: string;
  severity: SecuritySeverity;
  anomaly_score: number;
  objective_summary: string;
  entry_path: string;
  target_api_route: string;
  browser_os: string;
  session_count: number;
  unique_anons: number;
  single_page_ratio: number;
  identify_rate: number | null;
  p50_post_action_exit_s: number | null;
  p50_time_to_action_s: number | null;
  avg_kinematics_score: number | null;
  som_overlay_sessions: number;
  co_occurring_error: string;
  signal_flags: string[];
  baseline_comparison: SecurityClusterBaselineComparison | null;
  first_seen_at: string;
  last_seen_at: string;
  sample_session_ids: string[];
  latest_investigation?: SecurityAgentInvestigationRecord | null;
}

export interface SecurityAutomationClustersReport {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  total_suspect_sessions: number;
  clusters: SecurityAutomationCluster[];
  agent_status?: SecurityAgentRuntimeStatus;
}

export interface SecurityPolicyListEntry {
  id: string;
  project_id: string;
  list_type: SecurityPolicyListType;
  entity_type: SecurityPolicyEntityType;
  entity_value: string;
  reason: string;
  source: string;
  expires_at: string | null;
  created_by: string;
  created_at: string;
}

export interface SecurityPolicyListInput {
  list_type: SecurityPolicyListType;
  entity_type: SecurityPolicyEntityType;
  entity_value: string;
  reason?: string;
  source?: string;
  expires_at?: string | null;
}

export interface SecurityEnforcementLogRecord {
  id: string;
  project_id: string;
  event_id: string;
  session_id: string;
  actor_id: string;
  ip_hash: string;
  rule_id: string;
  rule_type: string;
  action: SecurityRiskAction;
  dry_run: boolean;
  risk_score: number;
  reasons: string[];
  webhook_delivered: boolean;
  webhook_error: string;
  created_at: string;
}

export interface ControlPlaneAuditLogRecord {
  id: string;
  project_id: string;
  actor_user_id: string;
  actor_name: string;
  action: string;
  resource_type: string;
  resource_id: string;
  detail_json: Record<string, unknown>;
  created_at: string;
}

export interface SecurityObservedHostRow {
  host: string;
  channels: string[];
  occurrences: number;
  affected_sessions: number;
  affected_actors: number;
  is_allowed: boolean;
  last_seen_at: string;
}

export interface SecurityRiskyEntityRow {
  entity_id: string;
  entity_type: 'actor' | 'ip_hash';
  occurrences: number;
  high_severity_count: number;
  max_risk_score: number;
  categories: string[];
  countries: string[];
  last_seen_at: string;
  sample_session_id: string;
}

export interface SecurityPostureReport {
  project_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  total_events: number;
  critical_count: number;
  high_count: number;
  medium_count: number;
  low_count: number;
  blocked_count: number;
  challenged_count: number;
  unique_actors: number;
  unique_ip_hashes: number;
  timeseries: Array<{
    bucket: string;
    total: number;
    high_or_critical: number;
    blocked_or_challenged: number;
  }>;
  by_category: Array<{
    category: SecurityCategory;
    count: number;
    high_or_critical: number;
    affected_actors: number;
  }>;
  by_trust_tier: StabilityBreakdownItem[];
  observed_hosts: SecurityObservedHostRow[];
  top_risky_actors: SecurityRiskyEntityRow[];
  top_risky_ips: SecurityRiskyEntityRow[];
}

export interface SecurityActorRiskProfile {
  project_id: string;
  actor_id: string;
  from_ts_ms: number;
  to_ts_ms: number;
  current_risk_score: number;
  risk_level: SecuritySeverity;
  total_security_events: number;
  auth_failures: number;
  api_4xx_401_403_count: number;
  distinct_ip_hashes: number;
  countries: string[];
  categories: string[];
  policy_matches: SecurityPolicyListEntry[];
  recent_events: SecurityIncidentSampleEvent[];
  replay_sessions: string[];
}

export interface SecurityRiskEvaluateRequest {
  action_type: 'login' | 'mfa' | 'password_reset' | 'sms_send' | 'payment' | 'export' | 'permission_change' | 'api_write' | 'custom';
  actor_id?: string;
  anonymous_id?: string;
  session_id?: string;
  target_account?: string;
  api_route?: string;
  url_path?: string;
  ip?: string;
  country?: string;
  asn?: string;
  user_agent?: string;
  outcome?: 'attempt' | 'success' | 'fail';
  trace_id?: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface SecurityRiskEvaluateResponse {
  project_id: string;
  risk_score: number;
  risk_level: SecuritySeverity;
  action: SecurityRiskAction;
  dry_run_actions: SecurityRiskAction[];
  matched_rules: Array<{
    rule_id: string;
    rule_type: string;
    name: string;
    mode: SecurityRuleMode;
    action: SecurityRiskAction;
    score_contribution: number;
    reason: string;
  }>;
  policy_match?: {
    list_type: SecurityPolicyListType;
    entity_type: SecurityPolicyEntityType;
    reason: string;
  };
  directive: SecurityDirective;
  evaluated_at: string;
  degraded?: boolean;
}

export interface CspSuggestionResult {
  report_only_header: string;
  enforced_header: string;
  script_sources: string[];
  connect_sources: string[];
  frame_ancestors: string[];
}

// ==================== Ops Analyst Agent, Saved Analyses & Feishu DM ====================

export type AgentThreadSource = 'web' | 'feishu_dm';

export interface OpsAgentRuntimeStatus {
  configured: boolean;
  provider: 'gemini' | 'openai_compatible' | 'none';
  model: string;
  feishu_bot_configured: boolean;
}

export interface ModuleUsageSavedQuery {
  hours?: number;
  group_by?: 'module_key' | 'module_group' | 'sub_module' | 'actor';
  actor_id?: string;
  brand?: string;
  runtime_mode?: string;
  module_group?: string;
  module_key?: string;
}

export interface CohortSavedQuery {
  dimension: CohortCompareRequest['dimension'];
  hours?: number;
  from_ts_ms?: number;
  to_ts_ms?: number;
  module_group?: string;
  module_key?: string;
  left: CohortCompareRequest['left'];
  right: CohortCompareRequest['right'];
}

export type AgentMessageBlock =
  | {
      type: 'funnel';
      title: string;
      request: FunnelRequest;
      result: FunnelResult;
    }
  | {
      type: 'table';
      title: string;
      columns: string[];
      rows: Array<Record<string, unknown>>;
      sql?: string;
      truncated?: boolean;
    }
  | {
      type: 'sessions';
      title: string;
      sessions: SessionSummary[];
      total_actors?: number;
      context?: string;
    }
  | {
      type: 'module_usage';
      title: string;
      request?: ModuleUsageSavedQuery;
      report: ModuleUsageReport;
    }
  | {
      type: 'cohort';
      title: string;
      request?: CohortSavedQuery;
      result: CohortCompareResult;
    }
  | {
      type: 'narrative';
      title: string;
      narrative: SessionNarrativeResult;
    }
  | {
      type: 'metrics';
      title: string;
      items: Array<{ label: string; value: string; sub?: string }>;
    };

export interface AgentThreadRecord {
  id: string;
  project_id: string;
  user_id: string;
  user_name: string;
  source: AgentThreadSource;
  feishu_chat_id: string;
  title: string;
  message_count: number;
  created_at: string;
  updated_at: string;
}

export interface AgentMessageRecord {
  id: string;
  thread_id: string;
  project_id: string;
  role: 'user' | 'assistant';
  content: string;
  blocks: AgentMessageBlock[];
  tool_trace: SecurityAgentToolTraceStep[];
  model_name: string;
  prompt_tokens: number;
  completion_tokens: number;
  created_at: string;
}

export interface AgentThreadDetail {
  thread: AgentThreadRecord;
  messages: AgentMessageRecord[];
}

export type SavedAnalysisKind = 'funnel' | 'module_usage' | 'cohort' | 'sql';

export interface SavedAnalysisRecord {
  id: string;
  project_id: string;
  name: string;
  description: string;
  kind: SavedAnalysisKind;
  spec: Record<string, unknown>;
  source_thread_id: string;
  pinned: boolean;
  created_by: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
}

export interface SavedAnalysisInput {
  name: string;
  description?: string;
  kind: SavedAnalysisKind;
  spec: Record<string, unknown>;
  source_thread_id?: string;
  pinned?: boolean;
}

export interface OpsAgentSuggestion {
  label: string;
  prompt: string;
  category: 'funnel' | 'module' | 'stability' | 'users';
}

export interface FeishuUserContextRecord {
  open_id: string;
  tenant_key: string;
  active_project_id: string;
  active_thread_id: string;
  pending_question: string;
  updated_at: string;
}
