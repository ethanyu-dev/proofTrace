export type EventType =
  | '$pageview'
  | '$pageleave'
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

export interface ProjectConfig {
  id: string;
  name: string;
  public_api_key: string;
  allowed_origins: string[];
  replay_mode: ReplayMode;
  replay_sample_rate: number;
  rate_limit_qps: number;
  retention_days: number;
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
