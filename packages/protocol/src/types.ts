export type EventType =
  | '$pageview'
  | '$pageleave'
  | '$heartbeat'
  | '$subview'
  | 'custom'
  | '$error'
  | '$network'
  | '$identify';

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
export type UserRole = 'member' | 'admin';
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
  created_at: string;
  effective_role?: EffectiveProjectRole;
}

export interface RemoteSdkConfig {
  replay_mode: ReplayMode;
  replay_sample_rate: number;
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

export interface UserApiTokenRecord {
  id: string;
  user_id: string;
  name: string;
  prefix: string;
  scopes: ApiTokenScope[];
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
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
}

export interface TimelineEvent extends NormalizedEvent {
  resolved_actor_id: string;
  seek_replay_offset_ms: number; // -1 if no replay exists for this session+tab
}

export interface FunnelStepInput {
  label?: string;
  event_type: EventType;
  event_name?: string;
  url_path?: string;
}

export interface FunnelRequest {
  project_id: string;
  window_seconds: number;
  from_ts_ms: number;
  to_ts_ms: number;
  steps: FunnelStepInput[];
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
