import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';

const requireFromHere = createRequire(import.meta.url);
function openNodeSqlite(dbPath: string): NodeDatabaseSync {
  const mod = requireFromHere('node:sqlite') as { DatabaseSync: typeof NodeDatabaseSync };
  return new mod.DatabaseSync(dbPath);
}
import {
  computePercentile,
  computeReplaySeekOffsetMs,
  isMeaningfulReplaySession,
  normalizeApiRoute,
  type AccessAuditChannel,
  type AccessAuditLogRecord,
  type AccessAuditOutcome,
  type AdminUserApiTokenRecord,
  type AdminUserSummary,
  type AgentMessageBlock,
  type AgentMessageRecord,
  type AgentThreadRecord,
  type AgentThreadSource,
  type ApiHealthDetailResult,
  type ApiHealthEndpointRow,
  type ApiHealthSample,
  type ApiHealthSummary,
  type ApiTokenScope,
  type CohortCompareRequest,
  type CohortCompareResult,
  type ConsoleUser,
  type ControlPlaneAuditLogRecord,
  type ErrorIssueLevel,
  type ErrorIssueRecord,
  type ErrorIssueSampleEvent,
  type ErrorIssueStatus,
  type ErrorIssueUpdateInput,
  type ErrorStackFrameSourceContext,
  type EventSchemaEntry,
  type FeishuUserContextRecord,
  type FrustrationHotspotRow,
  type FrustrationSummaryResult,
  type FunnelDropoffError,
  type FunnelRequest,
  type FunnelResult,
  type FunnelStepResult,
  type FunnelStepSessionsRequest,
  type FunnelStepSessionsResult,
  type IdentityMapping,
  type LongTaskScriptRow,
  type ModuleUsageReport,
  type NormalizedEvent,
  type OverviewMetrics,
  type ProjectAlertChannel,
  type ProjectAlertEventRecord,
  type ProjectAlertRuleInput,
  type ProjectAlertRuleRecord,
  type ProjectAlertRuleType,
  type ProjectConfig,
  type ProjectEnvironment,
  type ProjectInviteRecord,
  type ProjectMemberRecord,
  type ProjectMemberRole,
  type ProjectSecurityConfig,
  type ProjectSecurityConfigInput,
  type ProjectSemanticCatalog,
  type ProjectVisibility,
  type ReadonlyQueryResult,
  type ReleaseSourceMapRecord,
  type ReplayChunkMeta,
  type ReplayMode,
  type RoutePerfRow,
  type RoutePerfSummaryResult,
  type SavedAnalysisInput,
  type SavedAnalysisKind,
  type SavedAnalysisRecord,
  type SecurityActorRiskProfile,
  type SecurityAgentInvestigationInput,
  type SecurityAgentInvestigationRecord,
  type SecurityAgentInvestigationStatus,
  type SecurityAgentToolTraceStep,
  type SecurityAgentTriggerSource,
  type SecurityAgentVerdict,
  type SecurityAutomationClustersReport,
  type SecurityCategory,
  type SecurityEnforcementLogRecord,
  type SecurityIncidentRecord,
  type SecurityIncidentStatus,
  type SecurityIncidentUpdateInput,
  type SecurityPolicyEntityType,
  type SecurityPolicyListEntry,
  type SecurityPolicyListInput,
  type SecurityPolicyListType,
  type SecurityPostureReport,
  type SecurityRiskAction,
  type SecurityRiskRuleInput,
  type SecurityRiskRuleRecord,
  type SecurityRuleMode,
  type SecurityRuleType,
  type SecuritySeverity,
  type SecurityTrustTier,
  type SessionNarrativeResult,
  type SessionSummary,
  type TimelineEvent,
  type UserActivityReport,
  type UserActivitySummary,
  type UserApiTokenRecord,
  type UserRole,
  type WebVitalMetricName,
  type WebVitalMetricSummary,
  type WebVitalsBreakdownRow,
  type WebVitalsSummaryResult,
  type WorkspaceInviteRecord,
  SECURITY_SEVERITY_RANK,
} from '@prooftrace/protocol';
import {
  buildSessionNarrative,
  computeCohortComparison,
  computeModuleUsageReport,
  computeUserActivityReport,
  type AnalyticsEventRow,
  type ModuleUsageQueryFilter,
  type UserActivityQueryFilter,
} from '../analytics-compute.js';
import { prepareSafeReadonlySql } from '../safe-sql.js';
import {
  ALL_WEB_VITAL_METRICS,
  buildBreakdownItems,
  computeFloatPercentile,
  parseBreadcrumbsJson,
  parseDebugIdsJson,
  parseFramesJson,
  pickBestSourceMapMatch,
  rateWebVital,
  roundVitalMetricValue,
  shouldFlipResolvedToRegressed,
} from '../stability-compute.js';
import {
  buildDefaultProjectSecurityConfig,
  computeActorRiskProfileFromRows,
  computeAutomationClustersFromData,
  computeSecurityIncidentAggregatesFromRows,
  computeSecurityIncidentDetailFromRows,
  computeSecurityPostureFromRows,
  extractSecurityFieldsFromRow,
  type BotSignalSessionRow,
  type SecurityEventRow,
  type WriteActionSessionRow,
} from '../security-compute.js';
import type {
  AccessAuditQueryFilter,
  AnalyticsStore,
  ApiHealthDetailFilter,
  ApiHealthQueryFilter,
  AppendAgentMessageInput,
  ControlPlaneStore,
  CreateAccessAuditLogInput,
  CreateAgentThreadInput,
  CreateControlPlaneAuditLogInput,
  CreateLoginStateInput,
  CreateProjectAlertEventInput,
  CreateProjectInput,
  CreateProjectInviteInput,
  CreateSecurityEnforcementLogInput,
  CreateSessionInput,
  CreateUserApiTokenInput,
  CreateWorkspaceInviteInput,
  ErrorIssueAggregateRow,
  ErrorIssueDetailAnalytics,
  ErrorIssueQueryFilter,
  ErrorIssueUpsertInput,
  ErrorIssueUpsertResult,
  FrustrationQueryFilter,
  RedeemInviteResult,
  RedeemWorkspaceInviteResult,
  SecurityIncidentAggregateRow,
  SecurityIncidentDetailAnalytics,
  SecurityIncidentQueryFilter,
  SecurityIncidentUpsertInput,
  SessionFilter,
  SessionListPage,
  SessionWithUser,
  SymbolicatedFrameCacheEntry,
  UpdateProjectInput,
  UpdateUserApiTokenInput,
  UpsertSourceMapInput,
  UpsertUserInput,
  UserApiTokenWithUser,
  VitalsQueryFilter,
} from '../interfaces.js';
import type { DependencyHealth, EngineDiagnostics } from '../observability/alerts.js';

export const DEFAULT_DEMO_PROJECT_ID = 'proj_demo';
export const DEFAULT_DEMO_API_KEY = 'pk_demo_prooftrace_2026';

export interface SqliteStoreConfig {
  dbPath: string; // e.g. '.data/prooftrace.sqlite' or ':memory:'
  seedDemoProject?: boolean;
}

/**
 * Zero-dependency SQLite store implementing BOTH AnalyticsStore and ControlPlaneStore
 * with full semantic parity to ClickHouse + PostgreSQL for local dev, CI, and instant demos.
 */
export class SqliteUnifiedStore implements AnalyticsStore, ControlPlaneStore {
  private readonly db: NodeDatabaseSync;
  private readonly seedDemoProject: boolean;

  constructor(config: SqliteStoreConfig) {
    this.seedDemoProject = config.seedDemoProject ?? true;
    if (config.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
    }
    this.db = openNodeSqlite(config.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        environment TEXT NOT NULL DEFAULT 'prod',
        visibility TEXT NOT NULL DEFAULT 'private',
        owner_user_id TEXT NOT NULL DEFAULT '',
        owner_name TEXT NOT NULL DEFAULT '',
        public_api_key TEXT UNIQUE NOT NULL,
        allowed_origins TEXT NOT NULL DEFAULT '["*"]',
        replay_mode TEXT NOT NULL DEFAULT 'always',
        replay_sample_rate REAL NOT NULL DEFAULT 1.0,
        rate_limit_qps INTEGER NOT NULL DEFAULT 1000,
        retention_days INTEGER NOT NULL DEFAULT 180,
        trace_url_template TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS event_schema_registry (
        project_id TEXT NOT NULL,
        event_name TEXT NOT NULL,
        prop_key TEXT NOT NULL,
        value_type TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        PRIMARY KEY (project_id, event_name, prop_key)
      );

      CREATE TABLE IF NOT EXISTS project_semantic_catalogs (
        project_id TEXT PRIMARY KEY,
        catalog_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        subject TEXT NOT NULL,
        tenant_key TEXT NOT NULL,
        name TEXT NOT NULL,
        avatar_url TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'viewer',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_login_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(provider, subject, tenant_key)
      );

      CREATE TABLE IF NOT EXISTS user_sessions (
        digest TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        csrf_token TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id);

      CREATE TABLE IF NOT EXISTS login_states (
        digest TEXT PRIMARY KEY,
        browser_digest TEXT NOT NULL,
        return_to TEXT,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_api_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        token_digest TEXT UNIQUE NOT NULL,
        scopes TEXT NOT NULL DEFAULT '["read","write"]',
        allowed_ips TEXT NOT NULL DEFAULT '[]',
        allowed_project_ids TEXT NOT NULL DEFAULT '[]',
        last_used_ip TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        expires_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_user_api_tokens_user ON user_api_tokens (user_id);

      CREATE TABLE IF NOT EXISTS workspace_invites (
        id TEXT PRIMARY KEY,
        token_digest TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_by_name TEXT NOT NULL DEFAULT '',
        max_uses INTEGER NOT NULL DEFAULT 1,
        use_count INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_invites_created ON workspace_invites (created_at DESC);

      CREATE TABLE IF NOT EXISTS project_members (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'viewer',
        added_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_project_members_user ON project_members (user_id);

      CREATE TABLE IF NOT EXISTS project_invites (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        token_digest TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL DEFAULT 'viewer',
        created_by TEXT NOT NULL DEFAULT '',
        created_by_name TEXT NOT NULL DEFAULT '',
        max_uses INTEGER NOT NULL DEFAULT 10,
        use_count INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_project_invites_project ON project_invites (project_id);

      CREATE TABLE IF NOT EXISTS error_issues (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        fingerprint TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        culprit TEXT NOT NULL DEFAULT '',
        event_name TEXT NOT NULL DEFAULT '$js_error',
        status TEXT NOT NULL DEFAULT 'open',
        level TEXT NOT NULL DEFAULT 'error',
        assignee_user_id TEXT NOT NULL DEFAULT '',
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        first_seen_release TEXT NOT NULL DEFAULT '',
        last_seen_release TEXT NOT NULL DEFAULT '',
        resolved_in_release TEXT NOT NULL DEFAULT '',
        resolved_at TEXT,
        ignored_until TEXT,
        sample_session_id TEXT NOT NULL DEFAULT '',
        sample_event_id TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, fingerprint)
      );
      CREATE INDEX IF NOT EXISTS idx_error_issues_project_status_last_seen
        ON error_issues (project_id, status, last_seen_at);

      CREATE TABLE IF NOT EXISTS events (
        project_id TEXT NOT NULL,
        event_time TEXT NOT NULL,
        event_time_ms INTEGER NOT NULL,
        client_ts INTEGER NOT NULL,
        ingested_at TEXT NOT NULL,
        event_id TEXT PRIMARY KEY,
        seq_id INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        event_name TEXT NOT NULL,
        session_id TEXT NOT NULL,
        tab_id TEXT NOT NULL,
        anonymous_id TEXT NOT NULL,
        user_id TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        url_path TEXT NOT NULL DEFAULT '/',
        referrer_domain TEXT NOT NULL DEFAULT '',
        utm_source TEXT NOT NULL DEFAULT '',
        utm_medium TEXT NOT NULL DEFAULT '',
        utm_campaign TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        device_type TEXT NOT NULL DEFAULT 'desktop',
        os_name TEXT NOT NULL DEFAULT '',
        browser_name TEXT NOT NULL DEFAULT '',
        release_version TEXT NOT NULL DEFAULT '',
        active_duration_ms INTEGER NOT NULL DEFAULT 0,
        max_scroll_pct INTEGER NOT NULL DEFAULT 0,
        http_status INTEGER NOT NULL DEFAULT 0,
        net_duration_ms INTEGER NOT NULL DEFAULT 0,
        trace_id TEXT NOT NULL DEFAULT '',
        error_fingerprint TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        props_str TEXT NOT NULL DEFAULT '{}',
        props_num TEXT NOT NULL DEFAULT '{}'
      );

      CREATE INDEX IF NOT EXISTS idx_events_proj_time ON events (project_id, event_time_ms);
      CREATE INDEX IF NOT EXISTS idx_events_session ON events (project_id, session_id, client_ts, seq_id);
      CREATE INDEX IF NOT EXISTS idx_events_anon ON events (project_id, anonymous_id);
      CREATE INDEX IF NOT EXISTS idx_events_user ON events (project_id, user_id);

      CREATE TABLE IF NOT EXISTS identity_mappings (
        project_id TEXT NOT NULL,
        anonymous_id TEXT NOT NULL,
        canonical_user_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, anonymous_id)
      );

      CREATE TABLE IF NOT EXISTS replay_chunks_meta (
        project_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        tab_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        start_client_ts INTEGER NOT NULL,
        end_client_ts INTEGER NOT NULL,
        has_full_snapshot INTEGER NOT NULL,
        events_count INTEGER NOT NULL,
        byte_size INTEGER NOT NULL,
        object_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, session_id, tab_id, chunk_index)
      );

      CREATE TABLE IF NOT EXISTS release_sourcemaps (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        release_version TEXT NOT NULL,
        file_name TEXT NOT NULL,
        url_path TEXT NOT NULL,
        debug_id TEXT NOT NULL DEFAULT '',
        object_key TEXT NOT NULL,
        byte_size INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT NOT NULL,
        uploaded_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        UNIQUE(project_id, release_version, url_path)
      );
      CREATE INDEX IF NOT EXISTS idx_sourcemaps_release ON release_sourcemaps (project_id, release_version, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sourcemaps_debug_id ON release_sourcemaps (project_id, debug_id);

      CREATE TABLE IF NOT EXISTS symbolicated_frames_cache (
        project_id TEXT NOT NULL,
        release_version TEXT NOT NULL,
        frame_hash TEXT NOT NULL,
        orig_file TEXT NOT NULL,
        orig_fn TEXT NOT NULL DEFAULT '',
        orig_line INTEGER NOT NULL DEFAULT 0,
        orig_col INTEGER NOT NULL DEFAULT 0,
        source_context TEXT NOT NULL DEFAULT '',
        sourcemap_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, release_version, frame_hash)
      );

      CREATE TABLE IF NOT EXISTS project_alert_rules (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        rule_type TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        channel TEXT NOT NULL DEFAULT 'feishu',
        webhook_url TEXT NOT NULL,
        window_minutes INTEGER NOT NULL DEFAULT 15,
        cooldown_minutes INTEGER NOT NULL DEFAULT 30,
        threshold_count INTEGER NOT NULL DEFAULT 20,
        threshold_rate_pct REAL NOT NULL DEFAULT 5.0,
        threshold_latency_ms INTEGER NOT NULL DEFAULT 2000,
        brand_filter TEXT NOT NULL DEFAULT '',
        module_filter TEXT NOT NULL DEFAULT '',
        api_route_filter TEXT NOT NULL DEFAULT '',
        last_triggered_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_alert_rules_project ON project_alert_rules (project_id, enabled, created_at DESC);

      CREATE TABLE IF NOT EXISTS project_alert_events (
        id TEXT PRIMARY KEY,
        rule_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        rule_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'warning',
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        fingerprint TEXT NOT NULL DEFAULT '',
        metric_value TEXT NOT NULL DEFAULT '',
        threshold_value TEXT NOT NULL DEFAULT '',
        delivered INTEGER NOT NULL DEFAULT 0,
        delivery_error TEXT NOT NULL DEFAULT '',
        triggered_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_alert_events_project ON project_alert_events (project_id, triggered_at DESC);

      CREATE TABLE IF NOT EXISTS project_security_configs (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 1,
        collect_csp INTEGER NOT NULL DEFAULT 1,
        collect_dom_tamper INTEGER NOT NULL DEFAULT 1,
        collect_sri INTEGER NOT NULL DEFAULT 1,
        collect_phishing INTEGER NOT NULL DEFAULT 1,
        collect_exfil INTEGER NOT NULL DEFAULT 1,
        collect_bot_signals INTEGER NOT NULL DEFAULT 1,
        replay_on_security INTEGER NOT NULL DEFAULT 1,
        replay_min_severity TEXT NOT NULL DEFAULT 'high',
        allowed_hosts TEXT NOT NULL DEFAULT '[]',
        allowed_script_domains TEXT NOT NULL DEFAULT '[]',
        allowed_connect_domains TEXT NOT NULL DEFAULT '[]',
        allowed_frame_ancestors TEXT NOT NULL DEFAULT '[]',
        sensitive_routes TEXT NOT NULL DEFAULT '["/checkout","/billing","/settings","/admin","/account"]',
        risk_thresholds_json TEXT NOT NULL DEFAULT '{"observe":30,"challenge":60,"block":80}',
        soar_webhook_url TEXT NOT NULL DEFAULT '',
        ip_hash_salt_version INTEGER NOT NULL DEFAULT 1,
        server_secret_key_hash TEXT NOT NULL DEFAULT '',
        server_secret_key_prefix TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sec_cfg_secret_hash ON project_security_configs (server_secret_key_hash);

      CREATE TABLE IF NOT EXISTS security_risk_rules (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        rule_type TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        mode TEXT NOT NULL DEFAULT 'dry_run',
        window_seconds INTEGER NOT NULL DEFAULT 300,
        threshold_count INTEGER NOT NULL DEFAULT 10,
        distinct_threshold INTEGER NOT NULL DEFAULT 1,
        score_weight INTEGER NOT NULL DEFAULT 60,
        action TEXT NOT NULL DEFAULT 'observe',
        cooldown_minutes INTEGER NOT NULL DEFAULT 15,
        filter_json TEXT NOT NULL DEFAULT '{}',
        last_triggered_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sec_rules_project ON security_risk_rules (project_id, enabled);

      CREATE TABLE IF NOT EXISTS security_incidents (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        fingerprint TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'api_abuse',
        event_name TEXT NOT NULL DEFAULT '$sec_access_anomaly',
        severity TEXT NOT NULL DEFAULT 'medium',
        trust_tier TEXT NOT NULL DEFAULT 'client_advisory',
        status TEXT NOT NULL DEFAULT 'open',
        max_risk_score REAL NOT NULL DEFAULT 0,
        target_host TEXT NOT NULL DEFAULT '',
        api_route TEXT NOT NULL DEFAULT '',
        assignee_user_id TEXT NOT NULL DEFAULT '',
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        sample_session_id TEXT NOT NULL DEFAULT '',
        sample_event_id TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, fingerprint)
      );
      CREATE INDEX IF NOT EXISTS idx_sec_incidents_project ON security_incidents (project_id, status, last_seen_at DESC);

      CREATE TABLE IF NOT EXISTS security_policy_lists (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        list_type TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_value TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'manual',
        expires_at TEXT,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        UNIQUE(project_id, list_type, entity_type, entity_value)
      );
      CREATE INDEX IF NOT EXISTS idx_sec_policy_lists_project ON security_policy_lists (project_id, entity_type, entity_value);

      CREATE TABLE IF NOT EXISTS security_enforcement_logs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '',
        actor_id TEXT NOT NULL DEFAULT '',
        ip_hash TEXT NOT NULL DEFAULT '',
        rule_id TEXT NOT NULL DEFAULT '',
        rule_type TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL DEFAULT 'observe',
        dry_run INTEGER NOT NULL DEFAULT 0,
        risk_score REAL NOT NULL DEFAULT 0,
        reasons_json TEXT NOT NULL DEFAULT '[]',
        webhook_delivered INTEGER NOT NULL DEFAULT 0,
        webhook_error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sec_enforce_project_time ON security_enforcement_logs (project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS control_plane_audit_logs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL DEFAULT '',
        actor_user_id TEXT NOT NULL DEFAULT '',
        actor_name TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL DEFAULT '',
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cp_audit_project_time ON control_plane_audit_logs (project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS access_audit_logs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL DEFAULT '',
        actor_user_id TEXT NOT NULL DEFAULT '',
        actor_name TEXT NOT NULL DEFAULT '',
        actor_role TEXT NOT NULL DEFAULT '',
        auth_method TEXT NOT NULL DEFAULT '',
        token_id TEXT NOT NULL DEFAULT '',
        token_name TEXT NOT NULL DEFAULT '',
        token_prefix TEXT NOT NULL DEFAULT '',
        client_ip TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL DEFAULT 'api',
        action TEXT NOT NULL DEFAULT '',
        method TEXT NOT NULL DEFAULT '',
        route TEXT NOT NULL DEFAULT '',
        status_code INTEGER NOT NULL DEFAULT 200,
        outcome TEXT NOT NULL DEFAULT 'allowed',
        deny_reason TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_access_audit_time ON access_audit_logs (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_access_audit_project_time ON access_audit_logs (project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_access_audit_ip_time ON access_audit_logs (client_ip, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_access_audit_token_time ON access_audit_logs (token_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS security_agent_investigations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        cluster_id TEXT NOT NULL,
        cluster_fingerprint TEXT NOT NULL DEFAULT '',
        trigger_source TEXT NOT NULL DEFAULT 'manual',
        status TEXT NOT NULL DEFAULT 'completed',
        verdict TEXT NOT NULL DEFAULT 'inconclusive',
        threat_label TEXT NOT NULL DEFAULT '',
        confidence REAL NOT NULL DEFAULT 0,
        what_script_is_doing TEXT NOT NULL DEFAULT '',
        evidence_chain_json TEXT NOT NULL DEFAULT '[]',
        ruled_out_json TEXT NOT NULL DEFAULT '[]',
        actions_json TEXT NOT NULL DEFAULT '[]',
        tool_trace_json TEXT NOT NULL DEFAULT '[]',
        model_name TEXT NOT NULL DEFAULT '',
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        error_message TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sec_agent_inv_project_cluster
        ON security_agent_investigations (project_id, cluster_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sec_agent_inv_project_trigger_time
        ON security_agent_investigations (project_id, trigger_source, created_at DESC);

      CREATE TABLE IF NOT EXISTS agent_threads (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL DEFAULT '',
        user_name TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'web',
        feishu_chat_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '新分析对话',
        message_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_threads_project_user_updated
        ON agent_threads (project_id, user_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS agent_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        blocks_json TEXT NOT NULL DEFAULT '[]',
        tool_trace_json TEXT NOT NULL DEFAULT '[]',
        model_name TEXT NOT NULL DEFAULT '',
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_messages_thread_time
        ON agent_messages (thread_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS saved_analyses (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        spec_json TEXT NOT NULL DEFAULT '{}',
        source_thread_id TEXT NOT NULL DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL DEFAULT '',
        created_by_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_saved_analyses_project_pinned
        ON saved_analyses (project_id, pinned DESC, updated_at DESC);

      CREATE TABLE IF NOT EXISTS feishu_user_contexts (
        open_id TEXT NOT NULL,
        tenant_key TEXT NOT NULL,
        active_project_id TEXT NOT NULL DEFAULT '',
        active_thread_id TEXT NOT NULL DEFAULT '',
        pending_question TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (open_id, tenant_key)
      );

      CREATE TABLE IF NOT EXISTS feishu_processed_events (
        event_id TEXT PRIMARY KEY,
        processed_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_feishu_processed_events_time
        ON feishu_processed_events (processed_at_ms);
    `);

    // Backward-compatible schema upgrade for pre-existing local SQLite databases
    const projectCols = new Set(
      (this.db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    if (!projectCols.has('environment')) {
      this.db.exec(`ALTER TABLE projects ADD COLUMN environment TEXT NOT NULL DEFAULT 'prod'`);
    }
    if (!projectCols.has('visibility')) {
      this.db.exec(`ALTER TABLE projects ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'`);
    }
    if (!projectCols.has('owner_user_id')) {
      this.db.exec(`ALTER TABLE projects ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT ''`);
    }
    if (!projectCols.has('owner_name')) {
      this.db.exec(`ALTER TABLE projects ADD COLUMN owner_name TEXT NOT NULL DEFAULT ''`);
    }
    if (!projectCols.has('trace_url_template')) {
      this.db.exec(`ALTER TABLE projects ADD COLUMN trace_url_template TEXT NOT NULL DEFAULT ''`);
    }

    const tokenCols = new Set(
      (this.db.prepare('PRAGMA table_info(user_api_tokens)').all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    if (!tokenCols.has('allowed_ips')) {
      this.db.exec(`ALTER TABLE user_api_tokens ADD COLUMN allowed_ips TEXT NOT NULL DEFAULT '[]'`);
    }
    if (!tokenCols.has('allowed_project_ids')) {
      this.db.exec(
        `ALTER TABLE user_api_tokens ADD COLUMN allowed_project_ids TEXT NOT NULL DEFAULT '[]'`
      );
    }
    if (!tokenCols.has('last_used_ip')) {
      this.db.exec(`ALTER TABLE user_api_tokens ADD COLUMN last_used_ip TEXT NOT NULL DEFAULT ''`);
    }

    if (this.seedDemoProject) {
      const existing = await this.getProjectByApiKey(DEFAULT_DEMO_API_KEY);
      if (!existing) {
        await this.createProject({
          id: DEFAULT_DEMO_PROJECT_ID,
          name: 'Demo SaaS Storefront',
          environment: 'dev',
          visibility: 'private',
          owner_user_id: '',
          owner_name: 'System',
          public_api_key: DEFAULT_DEMO_API_KEY,
          allowed_origins: ['*'],
          replay_mode: 'always',
          replay_sample_rate: 1.0,
          rate_limit_qps: 2000,
          retention_days: 180,
        });
      }
    }
  }

  // ==================== ControlPlaneStore ====================

  async getProjectByApiKey(apiKey: string): Promise<ProjectConfig | null> {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE public_api_key = ? LIMIT 1')
      .get(apiKey) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  async getProjectById(projectId: string): Promise<ProjectConfig | null> {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE id = ? LIMIT 1')
      .get(projectId) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  async listProjects(): Promise<ProjectConfig[]> {
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY created_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProject(r));
  }

  async createProject(input: CreateProjectInput): Promise<ProjectConfig> {
    const id = input.id ?? `proj_${crypto.randomBytes(6).toString('hex')}`;
    const environment: ProjectEnvironment = input.environment ?? 'prod';
    const visibility: ProjectVisibility = input.visibility ?? 'private';
    const keyPrefix = environment === 'prod' ? 'pk_live_' : 'pk_test_';
    const public_api_key =
      input.public_api_key ?? `${keyPrefix}${crypto.randomBytes(12).toString('hex')}`;
    const created_at = new Date().toISOString();
    const replayMode = input.replay_mode ?? 'sample';
    const replaySampleRate =
      input.replay_sample_rate ?? (replayMode === 'always' ? 1 : replayMode === 'off' ? 0 : 0.2);
    const project: ProjectConfig = {
      id,
      name: input.name,
      environment,
      visibility,
      owner_user_id: input.owner_user_id ?? '',
      owner_name: input.owner_name ?? '',
      public_api_key,
      allowed_origins: input.allowed_origins ?? ['*'],
      replay_mode: replayMode,
      replay_sample_rate: replaySampleRate,
      rate_limit_qps: input.rate_limit_qps ?? 1000,
      retention_days: input.retention_days ?? 180,
      trace_url_template: input.trace_url_template ?? '',
      created_at,
    };

    this.db
      .prepare(
        `INSERT INTO projects (
          id, name, environment, visibility, owner_user_id, owner_name,
          public_api_key, allowed_origins, replay_mode,
          replay_sample_rate, rate_limit_qps, retention_days, trace_url_template, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        project.id,
        project.name,
        project.environment,
        project.visibility,
        project.owner_user_id,
        project.owner_name,
        project.public_api_key,
        JSON.stringify(project.allowed_origins),
        project.replay_mode,
        project.replay_sample_rate,
        project.rate_limit_qps,
        project.retention_days,
        project.trace_url_template ?? '',
        project.created_at
      );

    return project;
  }

  async updateProject(
    projectId: string,
    patch: UpdateProjectInput
  ): Promise<ProjectConfig | null> {
    const existing = await this.getProjectById(projectId);
    if (!existing) return null;
    const updated: ProjectConfig = {
      ...existing,
      name: patch.name ?? existing.name,
      environment: patch.environment ?? existing.environment,
      visibility: patch.visibility ?? existing.visibility,
      allowed_origins: patch.allowed_origins ?? existing.allowed_origins,
      replay_mode: patch.replay_mode ?? existing.replay_mode,
      replay_sample_rate:
        patch.replay_sample_rate ??
        (patch.replay_mode === 'always' ? 1 : existing.replay_sample_rate),
      rate_limit_qps: patch.rate_limit_qps ?? existing.rate_limit_qps,
      retention_days: patch.retention_days ?? existing.retention_days,
      trace_url_template:
        patch.trace_url_template !== undefined
          ? patch.trace_url_template
          : (existing.trace_url_template ?? ''),
    };
    this.db
      .prepare(
        `UPDATE projects
         SET name = ?, environment = ?, visibility = ?, allowed_origins = ?,
             replay_mode = ?, replay_sample_rate = ?, rate_limit_qps = ?, retention_days = ?,
             trace_url_template = ?
         WHERE id = ?`
      )
      .run(
        updated.name,
        updated.environment,
        updated.visibility,
        JSON.stringify(updated.allowed_origins),
        updated.replay_mode,
        updated.replay_sample_rate,
        updated.rate_limit_qps,
        updated.retention_days,
        updated.trace_url_template ?? '',
        projectId
      );
    return updated;
  }

  async rotateProjectApiKey(
    projectId: string
  ): Promise<{ project: ProjectConfig; previous_api_key: string } | null> {
    const existing = await this.getProjectById(projectId);
    if (!existing) return null;
    const prefix = existing.environment === 'prod' ? 'pk_live_' : 'pk_test_';
    const nextKey = `${prefix}${crypto.randomBytes(12).toString('hex')}`;
    this.db
      .prepare('UPDATE projects SET public_api_key = ? WHERE id = ?')
      .run(nextKey, projectId);
    return {
      project: { ...existing, public_api_key: nextKey },
      previous_api_key: existing.public_api_key,
    };
  }

  async deleteProject(projectId: string): Promise<boolean> {
    this.db.prepare('DELETE FROM event_schema_registry WHERE project_id = ?').run(projectId);
    this.db.prepare('DELETE FROM project_semantic_catalogs WHERE project_id = ?').run(projectId);
    this.db.prepare('DELETE FROM error_issues WHERE project_id = ?').run(projectId);
    this.db.prepare('DELETE FROM symbolicated_frames_cache WHERE project_id = ?').run(projectId);
    this.db.prepare('DELETE FROM release_sourcemaps WHERE project_id = ?').run(projectId);
    this.db.prepare('DELETE FROM project_alert_events WHERE project_id = ?').run(projectId);
    this.db.prepare('DELETE FROM project_alert_rules WHERE project_id = ?').run(projectId);
    const res = this.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    return Number(res.changes ?? 0) > 0;
  }

  async upsertEventSchemas(entries: EventSchemaEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO event_schema_registry (project_id, event_name, prop_key, value_type, last_seen_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id, event_name, prop_key)
      DO UPDATE SET value_type = excluded.value_type, last_seen_at = excluded.last_seen_at
    `);
    this.db.exec('BEGIN');
    try {
      for (const e of entries) {
        stmt.run(e.project_id, e.event_name, e.prop_key, e.value_type, e.last_seen_at);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async listEventSchemas(projectId: string): Promise<EventSchemaEntry[]> {
    const rows = this.db
      .prepare(
        `SELECT project_id, event_name, prop_key, value_type, last_seen_at
         FROM event_schema_registry
         WHERE project_id = ?
         ORDER BY event_name ASC, prop_key ASC`
      )
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      project_id: String(r.project_id),
      event_name: String(r.event_name),
      prop_key: String(r.prop_key),
      value_type: String(r.value_type) as EventSchemaEntry['value_type'],
      last_seen_at: String(r.last_seen_at),
    }));
  }

  async countDistinctEventNames(projectId: string): Promise<number> {
    const row = this.db
      .prepare('SELECT COUNT(DISTINCT event_name) AS cnt FROM event_schema_registry WHERE project_id = ?')
      .get(projectId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  async getProjectSemanticCatalog(projectId: string): Promise<ProjectSemanticCatalog | null> {
    const row = this.db
      .prepare('SELECT catalog_json FROM project_semantic_catalogs WHERE project_id = ? LIMIT 1')
      .get(projectId) as { catalog_json?: string } | undefined;
    if (!row?.catalog_json) return null;
    try {
      return JSON.parse(row.catalog_json) as ProjectSemanticCatalog;
    } catch {
      return null;
    }
  }

  async upsertProjectSemanticCatalog(
    projectId: string,
    catalog: ProjectSemanticCatalog
  ): Promise<ProjectSemanticCatalog> {
    const normalized: ProjectSemanticCatalog = {
      ...catalog,
      project_id: projectId,
      updated_at: catalog.updated_at || new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO project_semantic_catalogs (project_id, catalog_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(project_id)
         DO UPDATE SET catalog_json = excluded.catalog_json, updated_at = excluded.updated_at`
      )
      .run(projectId, JSON.stringify(normalized), normalized.updated_at);
    return normalized;
  }

  // ==================== Users, Sessions, Tokens, Members & Invites ====================

  async upsertUser(input: UpsertUserInput): Promise<ConsoleUser> {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare(
        'SELECT * FROM users WHERE provider = ? AND subject = ? AND tenant_key = ? LIMIT 1'
      )
      .get(input.provider, input.subject, input.tenant_key) as Record<string, unknown> | undefined;

    if (existing) {
      const nextRole: UserRole = input.promote_to_admin
        ? 'admin'
        : (String(existing.role) as UserRole);
      this.db
        .prepare(
          `UPDATE users
           SET name = ?, avatar_url = ?, role = ?, last_login_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.name,
          input.avatar_url ?? String(existing.avatar_url ?? ''),
          nextRole,
          now,
          now,
          String(existing.id)
        );
      return (await this.getUserById(String(existing.id)))!;
    }

    const id = `usr_${crypto.randomBytes(8).toString('hex')}`;
    const role: UserRole = input.promote_to_admin ? 'admin' : input.initial_role;
    this.db
      .prepare(
        `INSERT INTO users (
          id, provider, subject, tenant_key, name, avatar_url, role, enabled,
          last_login_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      )
      .run(
        id,
        input.provider,
        input.subject,
        input.tenant_key,
        input.name,
        input.avatar_url ?? '',
        role,
        now,
        now,
        now
      );
    return (await this.getUserById(id))!;
  }

  async getUserById(userId: string): Promise<ConsoleUser | null> {
    const row = this.db
      .prepare('SELECT * FROM users WHERE id = ? LIMIT 1')
      .get(userId) as Record<string, unknown> | undefined;
    return row ? this.mapUser(row) : null;
  }

  async getUserByProviderSubject(
    provider: string,
    subject: string,
    tenantKey: string
  ): Promise<ConsoleUser | null> {
    const row = this.db
      .prepare('SELECT * FROM users WHERE provider = ? AND subject = ? AND tenant_key = ? LIMIT 1')
      .get(provider, subject, tenantKey) as Record<string, unknown> | undefined;
    return row ? this.mapUser(row) : null;
  }

  async listUsers(): Promise<ConsoleUser[]> {
    const rows = this.db
      .prepare('SELECT * FROM users ORDER BY created_at ASC, id ASC LIMIT 500')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapUser(r));
  }

  async listAdminUserSummaries(): Promise<AdminUserSummary[]> {
    const now = new Date().toISOString();
    const rows = this.db
      .prepare(
        `SELECT u.*,
                (SELECT COUNT(*) FROM projects p WHERE p.owner_user_id = u.id) AS owned_project_count,
                (SELECT COUNT(*) FROM project_members pm WHERE pm.user_id = u.id) AS member_project_count,
                (SELECT COUNT(*) FROM user_api_tokens t
                 WHERE t.user_id = u.id
                   AND t.revoked_at IS NULL
                   AND (t.expires_at IS NULL OR t.expires_at > ?)) AS active_token_count
         FROM users u
         ORDER BY u.created_at ASC, u.id ASC
         LIMIT 500`
      )
      .all(now) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ...this.mapUser(r),
      owned_project_count: Number(r.owned_project_count ?? 0),
      member_project_count: Number(r.member_project_count ?? 0),
      active_token_count: Number(r.active_token_count ?? 0),
    }));
  }

  async updateUserRole(userId: string, role: UserRole): Promise<ConsoleUser | null> {
    const now = new Date().toISOString();
    const res = this.db
      .prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?')
      .run(role, now, userId);
    if (Number(res.changes ?? 0) === 0) return null;
    return this.getUserById(userId);
  }

  async updateUserEnabled(userId: string, enabled: boolean): Promise<ConsoleUser | null> {
    const now = new Date().toISOString();
    const res = this.db
      .prepare('UPDATE users SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(enabled ? 1 : 0, now, userId);
    if (Number(res.changes ?? 0) === 0) return null;
    if (!enabled) {
      await this.deleteSessionsByUserId(userId);
    }
    return this.getUserById(userId);
  }

  async createSession(input: CreateSessionInput): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO user_sessions (digest, user_id, csrf_token, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        input.digest,
        input.user_id,
        input.csrf_token,
        input.expires_at,
        new Date().toISOString()
      );
  }

  async getSessionByDigest(digest: string): Promise<SessionWithUser | null> {
    const now = new Date().toISOString();
    const row = this.db
      .prepare(
        `SELECT s.digest, s.csrf_token, s.expires_at,
                u.id AS u_id, u.provider AS u_provider, u.subject AS u_subject,
                u.tenant_key AS u_tenant_key, u.name AS u_name, u.avatar_url AS u_avatar_url,
                u.role AS u_role, u.enabled AS u_enabled, u.last_login_at AS u_last_login_at,
                u.created_at AS u_created_at
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.digest = ? AND s.expires_at > ? AND u.enabled = 1
         LIMIT 1`
      )
      .get(digest, now) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      digest: String(row.digest),
      csrf_token: String(row.csrf_token),
      expires_at: String(row.expires_at),
      user: {
        id: String(row.u_id),
        provider: String(row.u_provider),
        subject: String(row.u_subject),
        tenant_key: String(row.u_tenant_key),
        name: String(row.u_name),
        avatar_url: String(row.u_avatar_url ?? ''),
        role: String(row.u_role) as UserRole,
        enabled: Number(row.u_enabled) === 1,
        last_login_at: row.u_last_login_at ? String(row.u_last_login_at) : null,
        created_at: String(row.u_created_at),
      },
    };
  }

  async deleteSessionByDigest(digest: string): Promise<void> {
    this.db.prepare('DELETE FROM user_sessions WHERE digest = ?').run(digest);
  }

  async deleteSessionsByUserId(userId: string): Promise<void> {
    this.db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(userId);
  }

  async createLoginState(input: CreateLoginStateInput): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO login_states (digest, browser_digest, return_to, expires_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(input.digest, input.browser_digest, input.return_to, input.expires_at);
  }

  async consumeLoginState(
    digest: string,
    browserDigest: string
  ): Promise<{ return_to: string | null } | null> {
    const now = new Date().toISOString();
    const row = this.db
      .prepare(
        `SELECT return_to FROM login_states
         WHERE digest = ? AND browser_digest = ? AND expires_at > ? LIMIT 1`
      )
      .get(digest, browserDigest, now) as { return_to?: string | null } | undefined;
    if (!row) return null;
    const del = this.db
      .prepare('DELETE FROM login_states WHERE digest = ? AND browser_digest = ?')
      .run(digest, browserDigest);
    if (Number(del.changes ?? 0) === 0) return null;
    return { return_to: row.return_to ?? null };
  }

  async purgeExpiredAuthRecords(): Promise<void> {
    const now = new Date().toISOString();
    this.db.prepare('DELETE FROM user_sessions WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM login_states WHERE expires_at <= ?').run(now);
    const retentionDays = Math.max(
      7,
      Math.min(365, Number(process.env.ACCESS_AUDIT_RETENTION_DAYS ?? 90) || 90)
    );
    const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    this.db.prepare('DELETE FROM access_audit_logs WHERE created_at < ?').run(cutoffIso);
  }

  async createWorkspaceInvite(input: CreateWorkspaceInviteInput): Promise<WorkspaceInviteRecord> {
    const now = new Date().toISOString();
    const note = (input.note ?? '').slice(0, 256);
    this.db
      .prepare(
        `INSERT INTO workspace_invites (
          id, token_digest, role, note, created_by, created_by_name,
          max_uses, use_count, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        input.id,
        input.token_digest,
        input.role,
        note,
        input.created_by,
        input.created_by_name,
        input.max_uses,
        input.expires_at,
        now
      );
    return {
      id: input.id,
      role: input.role,
      note,
      created_by: input.created_by,
      created_by_name: input.created_by_name,
      max_uses: input.max_uses,
      use_count: 0,
      expires_at: input.expires_at,
      revoked_at: null,
      created_at: now,
    };
  }

  async listWorkspaceInvites(): Promise<WorkspaceInviteRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM workspace_invites ORDER BY created_at DESC LIMIT 100')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      role: String(r.role) as UserRole,
      note: String(r.note ?? ''),
      created_by: String(r.created_by ?? ''),
      created_by_name: String(r.created_by_name ?? ''),
      max_uses: Number(r.max_uses),
      use_count: Number(r.use_count),
      expires_at: String(r.expires_at),
      revoked_at: r.revoked_at ? String(r.revoked_at) : null,
      created_at: String(r.created_at),
    }));
  }

  async revokeWorkspaceInvite(inviteId: string): Promise<boolean> {
    const now = new Date().toISOString();
    const res = this.db
      .prepare('UPDATE workspace_invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(now, inviteId);
    return Number(res.changes ?? 0) > 0;
  }

  async redeemWorkspaceInvite(
    tokenDigest: string,
    userId: string
  ): Promise<RedeemWorkspaceInviteResult | null> {
    const roleRank: Record<UserRole, number> = { viewer: 1, member: 2, admin: 3 };
    const now = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      const invite = this.db
        .prepare(
          `SELECT * FROM workspace_invites
           WHERE token_digest = ?
             AND revoked_at IS NULL
             AND expires_at > ?
             AND use_count < max_uses
           LIMIT 1`
        )
        .get(tokenDigest, now) as Record<string, unknown> | undefined;
      if (!invite) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const userRow = this.db
        .prepare('SELECT role FROM users WHERE id = ? LIMIT 1')
        .get(userId) as { role?: string } | undefined;
      if (!userRow?.role) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const inviteId = String(invite.id);
      const targetRole = String(invite.role) as UserRole;
      const previousRole = String(userRow.role) as UserRole;

      if (roleRank[previousRole] >= roleRank[targetRole]) {
        this.db.exec('COMMIT');
        return {
          invite_id: inviteId,
          role: previousRole,
          previous_role: previousRole,
          upgraded: false,
        };
      }

      this.db
        .prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?')
        .run(targetRole, now, userId);
      this.db
        .prepare('UPDATE workspace_invites SET use_count = use_count + 1 WHERE id = ?')
        .run(inviteId);

      this.db.exec('COMMIT');
      return {
        invite_id: inviteId,
        role: targetRole,
        previous_role: previousRole,
        upgraded: true,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async createUserApiToken(input: CreateUserApiTokenInput): Promise<UserApiTokenRecord> {
    const now = new Date().toISOString();
    const allowedIps = input.allowed_ips ?? [];
    const allowedProjectIds = input.allowed_project_ids ?? [];
    this.db
      .prepare(
        `INSERT INTO user_api_tokens (
          id, user_id, name, prefix, token_digest, scopes, allowed_ips, allowed_project_ids, last_used_ip, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`
      )
      .run(
        input.id,
        input.user_id,
        input.name,
        input.prefix,
        input.token_digest,
        JSON.stringify(input.scopes),
        JSON.stringify(allowedIps),
        JSON.stringify(allowedProjectIds),
        now,
        input.expires_at
      );
    return {
      id: input.id,
      user_id: input.user_id,
      name: input.name,
      prefix: input.prefix,
      scopes: input.scopes,
      allowed_ips: allowedIps,
      allowed_project_ids: allowedProjectIds,
      last_used_ip: '',
      created_at: now,
      last_used_at: null,
      expires_at: input.expires_at,
      revoked_at: null,
    };
  }

  async listUserApiTokens(userId: string): Promise<UserApiTokenRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM user_api_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`
      )
      .all(userId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapApiToken(r));
  }

  async listAllUserApiTokens(limit = 300): Promise<AdminUserApiTokenRecord[]> {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = this.db
      .prepare(
        `SELECT t.*,
                u.name AS u_name, u.avatar_url AS u_avatar_url,
                u.role AS u_role, u.enabled AS u_enabled
         FROM user_api_tokens t
         JOIN users u ON u.id = t.user_id
         ORDER BY t.created_at DESC
         LIMIT ?`
      )
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ...this.mapApiToken(r),
      user_name: String(r.u_name ?? ''),
      user_avatar_url: String(r.u_avatar_url ?? ''),
      user_role: String(r.u_role) as UserRole,
      user_enabled: Number(r.u_enabled) === 1,
    }));
  }

  async getUserApiTokenByDigest(digest: string): Promise<UserApiTokenWithUser | null> {
    const now = new Date().toISOString();
    const row = this.db
      .prepare(
        `SELECT t.*,
                u.id AS u_id, u.provider AS u_provider, u.subject AS u_subject,
                u.tenant_key AS u_tenant_key, u.name AS u_name, u.avatar_url AS u_avatar_url,
                u.role AS u_role, u.enabled AS u_enabled, u.last_login_at AS u_last_login_at,
                u.created_at AS u_created_at
         FROM user_api_tokens t
         JOIN users u ON u.id = t.user_id
         WHERE t.token_digest = ?
           AND t.revoked_at IS NULL
           AND (t.expires_at IS NULL OR t.expires_at > ?)
           AND u.enabled = 1
         LIMIT 1`
      )
      .get(digest, now) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      token: this.mapApiToken(row),
      user: {
        id: String(row.u_id),
        provider: String(row.u_provider),
        subject: String(row.u_subject),
        tenant_key: String(row.u_tenant_key),
        name: String(row.u_name),
        avatar_url: String(row.u_avatar_url ?? ''),
        role: String(row.u_role) as UserRole,
        enabled: Number(row.u_enabled) === 1,
        last_login_at: row.u_last_login_at ? String(row.u_last_login_at) : null,
        created_at: String(row.u_created_at),
      },
    };
  }

  async touchUserApiToken(tokenId: string, clientIp?: string): Promise<void> {
    if (clientIp) {
      this.db
        .prepare('UPDATE user_api_tokens SET last_used_at = ?, last_used_ip = ? WHERE id = ?')
        .run(new Date().toISOString(), clientIp.slice(0, 64), tokenId);
      return;
    }
    this.db
      .prepare('UPDATE user_api_tokens SET last_used_at = ? WHERE id = ?')
      .run(new Date().toISOString(), tokenId);
  }

  async updateUserApiToken(
    tokenId: string,
    patch: UpdateUserApiTokenInput,
    userId?: string
  ): Promise<UserApiTokenRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.name !== undefined) {
      sets.push('name = ?');
      params.push(patch.name.slice(0, 128));
    }
    if (patch.allowed_ips !== undefined) {
      sets.push('allowed_ips = ?');
      params.push(JSON.stringify(patch.allowed_ips));
    }
    if (patch.allowed_project_ids !== undefined) {
      sets.push('allowed_project_ids = ?');
      params.push(JSON.stringify(patch.allowed_project_ids));
    }
    if (sets.length > 0) {
      let sql = `UPDATE user_api_tokens SET ${sets.join(', ')} WHERE id = ? AND revoked_at IS NULL`;
      params.push(tokenId);
      if (userId) {
        sql += ' AND user_id = ?';
        params.push(userId);
      }
      const res = this.db.prepare(sql).run(...(params as string[]));
      if (Number(res.changes ?? 0) === 0) return null;
    }
    const row = (
      userId
        ? this.db
            .prepare('SELECT * FROM user_api_tokens WHERE id = ? AND user_id = ? AND revoked_at IS NULL LIMIT 1')
            .get(tokenId, userId)
        : this.db
            .prepare('SELECT * FROM user_api_tokens WHERE id = ? AND revoked_at IS NULL LIMIT 1')
            .get(tokenId)
    ) as Record<string, unknown> | undefined;
    return row ? this.mapApiToken(row) : null;
  }

  async revokeUserApiToken(tokenId: string, userId?: string): Promise<boolean> {
    const now = new Date().toISOString();
    const res = userId
      ? this.db
          .prepare(
            'UPDATE user_api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
          )
          .run(now, tokenId, userId)
      : this.db
          .prepare(
            'UPDATE user_api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'
          )
          .run(now, tokenId);
    return Number(res.changes ?? 0) > 0;
  }

  async listProjectMembers(projectId: string): Promise<ProjectMemberRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT pm.*, u.name AS user_name, u.avatar_url AS user_avatar_url
         FROM project_members pm
         JOIN users u ON u.id = pm.user_id
         WHERE pm.project_id = ?
         ORDER BY pm.created_at ASC`
      )
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      project_id: String(r.project_id),
      user_id: String(r.user_id),
      user_name: String(r.user_name ?? ''),
      user_avatar_url: String(r.user_avatar_url ?? ''),
      role: String(r.role) as ProjectMemberRole,
      added_by: String(r.added_by ?? ''),
      created_at: String(r.created_at),
    }));
  }

  async listMembershipsForUser(
    userId: string
  ): Promise<Array<{ project_id: string; role: ProjectMemberRole }>> {
    const rows = this.db
      .prepare('SELECT project_id, role FROM project_members WHERE user_id = ?')
      .all(userId) as Array<{ project_id: string; role: string }>;
    return rows.map((r) => ({
      project_id: String(r.project_id),
      role: String(r.role) as ProjectMemberRole,
    }));
  }

  async upsertProjectMember(input: {
    project_id: string;
    user_id: string;
    role: ProjectMemberRole;
    added_by: string;
  }): Promise<ProjectMemberRecord> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO project_members (project_id, user_id, role, added_by, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, user_id)
         DO UPDATE SET role = excluded.role, added_by = excluded.added_by`
      )
      .run(input.project_id, input.user_id, input.role, input.added_by, now);

    const user = await this.getUserById(input.user_id);
    return {
      project_id: input.project_id,
      user_id: input.user_id,
      user_name: user?.name ?? input.user_id,
      user_avatar_url: user?.avatar_url ?? '',
      role: input.role,
      added_by: input.added_by,
      created_at: now,
    };
  }

  async removeProjectMember(projectId: string, userId: string): Promise<boolean> {
    const res = this.db
      .prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?')
      .run(projectId, userId);
    return Number(res.changes ?? 0) > 0;
  }

  async createProjectInvite(input: CreateProjectInviteInput): Promise<ProjectInviteRecord> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO project_invites (
          id, project_id, token_digest, role, created_by, created_by_name,
          max_uses, use_count, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        input.id,
        input.project_id,
        input.token_digest,
        input.role,
        input.created_by,
        input.created_by_name,
        input.max_uses,
        input.expires_at,
        now
      );
    return {
      id: input.id,
      project_id: input.project_id,
      role: input.role,
      created_by: input.created_by,
      created_by_name: input.created_by_name,
      max_uses: input.max_uses,
      use_count: 0,
      expires_at: input.expires_at,
      revoked_at: null,
      created_at: now,
    };
  }

  async listProjectInvites(projectId: string): Promise<ProjectInviteRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM project_invites WHERE project_id = ? ORDER BY created_at DESC LIMIT 50`
      )
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      project_id: String(r.project_id),
      role: String(r.role) as ProjectMemberRole,
      created_by: String(r.created_by ?? ''),
      created_by_name: String(r.created_by_name ?? ''),
      max_uses: Number(r.max_uses),
      use_count: Number(r.use_count),
      expires_at: String(r.expires_at),
      revoked_at: r.revoked_at ? String(r.revoked_at) : null,
      created_at: String(r.created_at),
    }));
  }

  async revokeProjectInvite(projectId: string, inviteId: string): Promise<boolean> {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        'UPDATE project_invites SET revoked_at = ? WHERE id = ? AND project_id = ? AND revoked_at IS NULL'
      )
      .run(now, inviteId, projectId);
    return Number(res.changes ?? 0) > 0;
  }

  async redeemProjectInvite(
    tokenDigest: string,
    userId: string
  ): Promise<RedeemInviteResult | null> {
    const now = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      const invite = this.db
        .prepare(
          `SELECT * FROM project_invites
           WHERE token_digest = ?
             AND revoked_at IS NULL
             AND expires_at > ?
             AND use_count < max_uses
           LIMIT 1`
        )
        .get(tokenDigest, now) as Record<string, unknown> | undefined;

      if (!invite) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const projectId = String(invite.project_id);
      const inviteRole = String(invite.role) as ProjectMemberRole;
      const inviteId = String(invite.id);

      // Project owner already has full access: do not pollute project_members or burn a use
      const projectRow = this.db
        .prepare('SELECT owner_user_id FROM projects WHERE id = ? LIMIT 1')
        .get(projectId) as { owner_user_id?: string } | undefined;
      if (projectRow?.owner_user_id && projectRow.owner_user_id === userId) {
        this.db.exec('COMMIT');
        return { project_id: projectId, role: 'editor', invite_id: inviteId };
      }

      // Preserve higher existing role ('editor' > 'viewer') and avoid burning uses on repeat clicks
      const existingMember = this.db
        .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ? LIMIT 1')
        .get(projectId, userId) as { role?: string } | undefined;
      const effectiveRole: ProjectMemberRole =
        existingMember?.role === 'editor' || inviteRole === 'editor' ? 'editor' : 'viewer';

      if (existingMember?.role === effectiveRole) {
        this.db.exec('COMMIT');
        return { project_id: projectId, role: effectiveRole, invite_id: inviteId };
      }

      this.db
        .prepare(
          `INSERT INTO project_members (project_id, user_id, role, added_by, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(project_id, user_id)
           DO UPDATE SET role = excluded.role`
        )
        .run(projectId, userId, effectiveRole, String(invite.created_by ?? ''), now);

      this.db
        .prepare('UPDATE project_invites SET use_count = use_count + 1 WHERE id = ?')
        .run(inviteId);

      this.db.exec('COMMIT');
      return { project_id: projectId, role: effectiveRole, invite_id: inviteId };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ==================== AnalyticsStore ====================

  async insertEvents(events: NormalizedEvent[]): Promise<void> {
    if (events.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO events (
        project_id, event_time, event_time_ms, client_ts, ingested_at,
        event_id, seq_id, event_type, event_name,
        session_id, tab_id, anonymous_id, user_id,
        url, url_path, referrer_domain, utm_source, utm_medium, utm_campaign,
        country, region, device_type, os_name, browser_name, release_version,
        active_duration_ms, max_scroll_pct, http_status, net_duration_ms,
        trace_id, error_fingerprint, error_message, props_str, props_num
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
    `);

    this.db.exec('BEGIN');
    try {
      for (const e of events) {
        stmt.run(
          e.project_id,
          e.event_time,
          e.event_time_ms,
          e.client_ts,
          e.ingested_at,
          e.event_id,
          e.seq_id,
          e.event_type,
          e.event_name,
          e.session_id,
          e.tab_id,
          e.anonymous_id,
          e.user_id,
          e.url,
          e.url_path,
          e.referrer_domain,
          e.utm_source,
          e.utm_medium,
          e.utm_campaign,
          e.country,
          e.region,
          e.device_type,
          e.os_name,
          e.browser_name,
          e.release_version,
          e.active_duration_ms,
          e.max_scroll_pct,
          e.http_status,
          e.net_duration_ms,
          e.trace_id,
          e.error_fingerprint,
          e.error_message,
          JSON.stringify(e.props_str),
          JSON.stringify(e.props_num)
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async upsertIdentityMappings(mappings: IdentityMapping[]): Promise<void> {
    if (mappings.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO identity_mappings (project_id, anonymous_id, canonical_user_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(project_id, anonymous_id)
      DO UPDATE SET canonical_user_id = excluded.canonical_user_id, updated_at = excluded.updated_at
    `);
    this.db.exec('BEGIN');
    try {
      for (const m of mappings) {
        stmt.run(m.project_id, m.anonymous_id, m.canonical_user_id, m.updated_at);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async insertReplayChunkMeta(meta: ReplayChunkMeta): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO replay_chunks_meta (
          project_id, session_id, tab_id, chunk_index,
          start_client_ts, end_client_ts, has_full_snapshot,
          events_count, byte_size, object_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, session_id, tab_id, chunk_index)
        DO UPDATE SET
          start_client_ts = excluded.start_client_ts,
          end_client_ts = excluded.end_client_ts,
          has_full_snapshot = excluded.has_full_snapshot,
          events_count = excluded.events_count,
          byte_size = excluded.byte_size,
          object_key = excluded.object_key,
          created_at = excluded.created_at`
      )
      .run(
        meta.project_id,
        meta.session_id,
        meta.tab_id,
        meta.chunk_index,
        meta.start_client_ts,
        meta.end_client_ts,
        meta.has_full_snapshot ? 1 : 0,
        meta.events_count,
        meta.byte_size,
        meta.object_key,
        meta.created_at
      );
  }

  async getOverviewMetrics(
    projectId: string,
    fromTsMs: number,
    toTsMs: number
  ): Promise<OverviewMetrics> {
    const rows = this.db
      .prepare(
        `SELECT e.*, COALESCE(NULLIF(e.user_id, ''), m.canonical_user_id, e.anonymous_id) AS resolved_actor_id
         FROM events e
         LEFT JOIN identity_mappings m
           ON e.project_id = m.project_id AND e.anonymous_id = m.anonymous_id
         WHERE e.project_id = ? AND e.event_time_ms >= ? AND e.event_time_ms <= ?
         ORDER BY e.event_time_ms ASC`
      )
      .all(projectId, fromTsMs, toTsMs) as Array<Record<string, unknown>>;

    const actors = new Set<string>();
    const sessions = new Set<string>();
    let total_pageviews = 0;
    let total_custom_events = 0;
    let total_errors = 0;
    let total_api_errors = 0;
    let activeSum = 0;
    let activeCount = 0;

    const bucketMap = new Map<string, { pageviews: number; custom_events: number; errors: number }>();
    const customMap = new Map<string, { count: number; actors: Set<string> }>();
    const errMap = new Map<string, { message: string; count: number; sessions: Set<string> }>();

    for (const r of rows) {
      const actor = String(r.resolved_actor_id);
      const session = String(r.session_id);
      const type = String(r.event_type);
      const name = String(r.event_name);
      const status = Number(r.http_status ?? 0);
      const activeMs = Number(r.active_duration_ms ?? 0);

      actors.add(actor);
      sessions.add(session);
      if (activeMs > 0) {
        activeSum += activeMs;
        activeCount++;
      }

      const bucketKey = new Date(Math.floor(Number(r.event_time_ms) / 3_600_000) * 3_600_000).toISOString();
      const b = bucketMap.get(bucketKey) ?? { pageviews: 0, custom_events: 0, errors: 0 };

      if (type === '$pageview') {
        total_pageviews++;
        b.pageviews++;
      } else if (type === 'custom') {
        total_custom_events++;
        b.custom_events++;
        const cm = customMap.get(name) ?? { count: 0, actors: new Set<string>() };
        cm.count++;
        cm.actors.add(actor);
        customMap.set(name, cm);
      } else if (type === '$error') {
        total_errors++;
        b.errors++;
        const fp = String(r.error_fingerprint || name);
        const em = errMap.get(fp) ?? {
          message: String(r.error_message || name),
          count: 0,
          sessions: new Set<string>(),
        };
        em.count++;
        em.sessions.add(session);
        errMap.set(fp, em);
      } else if (type === '$network' && status >= 400) {
        total_api_errors++;
        b.errors++;
        const fp = String(r.error_fingerprint || `HTTP_${status}_${r.url_path}`);
        const em = errMap.get(fp) ?? {
          message: String(r.error_message || `API ${status} on ${r.url_path}`),
          count: 0,
          sessions: new Set<string>(),
        };
        em.count++;
        em.sessions.add(session);
        errMap.set(fp, em);
      }
      bucketMap.set(bucketKey, b);
    }

    const replayRow = this.db
      .prepare(
        `SELECT COUNT(DISTINCT session_id) AS cnt
         FROM replay_chunks_meta
         WHERE project_id = ? AND has_full_snapshot = 1`
      )
      .get(projectId) as { cnt?: number } | undefined;

    return {
      total_events: rows.length,
      total_pageviews,
      total_custom_events,
      total_errors,
      total_api_errors,
      unique_actors: actors.size,
      total_sessions: sessions.size,
      sessions_with_replay: Number(replayRow?.cnt ?? 0),
      avg_active_duration_ms: activeCount > 0 ? Math.round(activeSum / activeCount) : 0,
      timeseries: Array.from(bucketMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([bucket, stats]) => ({ bucket, ...stats })),
      top_custom_events: Array.from(customMap.entries())
        .map(([event_name, v]) => ({
          event_name,
          count: v.count,
          unique_actors: v.actors.size,
        }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10),
      top_errors: Array.from(errMap.entries())
        .map(([error_fingerprint, v]) => ({
          error_fingerprint,
          error_message: v.message,
          count: v.count,
          affected_sessions: v.sessions.size,
        }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10),
    };
  }

  async listSessions(filter: SessionFilter): Promise<SessionSummary[]> {
    const page = await this.listSessionsPage(filter);
    return page.sessions;
  }

  async listSessionsPage(filter: SessionFilter): Promise<SessionListPage> {
    const fromMs = filter.fromTsMs ?? Date.now() - 30 * 86_400_000;
    const toMs = filter.toTsMs ?? Date.now() + 86_400_000;
    const limit = Math.min(Math.max(1, filter.limit ?? 50), 201);
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));

    const rows = this.db
      .prepare(
        `SELECT e.*, COALESCE(NULLIF(e.user_id, ''), m.canonical_user_id, e.anonymous_id) AS resolved_actor_id
         FROM events e
         LEFT JOIN identity_mappings m
           ON e.project_id = m.project_id AND e.anonymous_id = m.anonymous_id
         WHERE e.project_id = ? AND e.event_time_ms >= ? AND e.event_time_ms <= ?
         ORDER BY e.event_time_ms ASC, e.seq_id ASC`
      )
      .all(filter.projectId, fromMs, toMs) as Array<Record<string, unknown>>;

    const replayStatsRaw = this.db
      .prepare(
        `SELECT
           session_id,
           COUNT(*) AS cnt,
           MAX(has_full_snapshot) AS has_full_snapshot,
           SUM(events_count) AS replay_events_count,
           SUM(byte_size) AS replay_byte_size,
           MAX(0, MAX(end_client_ts) - MIN(start_client_ts)) AS replay_duration_ms
         FROM replay_chunks_meta
         WHERE project_id = ?
         GROUP BY session_id`
      )
      .all(filter.projectId) as Array<{
      session_id: string;
      cnt: number;
      has_full_snapshot: number;
      replay_events_count: number;
      replay_byte_size: number;
      replay_duration_ms: number;
    }>;
    const replayStatsMap = new Map(
      replayStatsRaw.map((r) => [
        r.session_id,
        {
          cnt: Number(r.cnt ?? 0),
          playable: Number(r.cnt ?? 0) > 0 && Number(r.has_full_snapshot ?? 0) > 0,
          eventsCount: Number(r.replay_events_count ?? 0),
          byteSize: Number(r.replay_byte_size ?? 0),
          durationMs: Number(r.replay_duration_ms ?? 0),
        },
      ])
    );

    const bySession = new Map<
      string,
      SessionSummary & {
        _eventSet: Set<string>;
        _paths: Set<string>;
        _brands: Set<string>;
        _runtimeModes: Set<string>;
        _startMs: number;
        _endMs: number;
      }
    >();

    const needsPropsFilter = Boolean(filter.brand || filter.runtimeMode);

    for (const r of rows) {
      const sid = String(r.session_id);
      const tMs = Number(r.event_time_ms);
      const existing = bySession.get(sid);
      const userId = String(r.user_id ?? '');
      const resolvedActor = String(r.resolved_actor_id);
      const urlPath = String(r.url_path || '/');
      const isApiErr =
        r.event_type === '$network' &&
        (Number(r.http_status) >= 400 ||
          (Number(r.http_status) === 0 && r.event_name === '$api_error'));

      let rowBrand = '';
      let rowRuntime = '';
      if (needsPropsFilter && typeof r.props_str === 'string' && r.props_str.length > 2) {
        try {
          const parsedProps = JSON.parse(r.props_str) as Record<string, string>;
          if (parsedProps.brand) rowBrand = String(parsedProps.brand);
          if (parsedProps.runtime_mode) rowRuntime = String(parsedProps.runtime_mode);
        } catch {
          // ignore malformed props json
        }
      }

      if (!existing) {
        const eventSet = new Set<string>([String(r.event_name)]);
        const paths = new Set<string>([urlPath]);
        const brands = new Set<string>();
        const runtimeModes = new Set<string>();
        if (rowBrand) brands.add(rowBrand);
        if (rowRuntime) runtimeModes.add(rowRuntime);
        const replayStat = replayStatsMap.get(sid);
        const chunkCount = replayStat?.cnt ?? 0;
        const playable = replayStat?.playable ?? false;
        bySession.set(sid, {
          project_id: filter.projectId,
          session_id: sid,
          anonymous_id: String(r.anonymous_id),
          user_id: userId,
          resolved_actor_id: resolvedActor,
          start_time: String(r.event_time),
          end_time: String(r.event_time),
          entry_path: urlPath,
          exit_path: urlPath,
          country: String(r.country || ''),
          device_type: String(r.device_type || 'desktop'),
          browser_name: String(r.browser_name || 'Unknown'),
          pv_count: r.event_type === '$pageview' ? 1 : 0,
          custom_event_count: r.event_type === 'custom' ? 1 : 0,
          js_error_count: r.event_type === '$error' ? 1 : 0,
          api_error_count: isApiErr ? 1 : 0,
          total_active_ms: Number(r.active_duration_ms ?? 0),
          triggered_events: [],
          has_replay: playable,
          replay_chunk_count: chunkCount,
          replay_playable: playable,
          replay_events_count: replayStat?.eventsCount ?? 0,
          replay_byte_size: replayStat?.byteSize ?? 0,
          replay_duration_ms: replayStat?.durationMs ?? 0,
          _eventSet: eventSet,
          _paths: paths,
          _brands: brands,
          _runtimeModes: runtimeModes,
          _startMs: tMs,
          _endMs: tMs,
        });
      } else {
        if (userId) existing.user_id = userId;
        if (resolvedActor && resolvedActor !== existing.anonymous_id) {
          existing.resolved_actor_id = resolvedActor;
        }
        if (tMs >= existing._endMs) {
          existing._endMs = tMs;
          existing.end_time = String(r.event_time);
          existing.exit_path = urlPath || existing.exit_path;
        }
        if (r.event_type === '$pageview') existing.pv_count++;
        if (r.event_type === 'custom') existing.custom_event_count++;
        if (r.event_type === '$error') existing.js_error_count++;
        if (isApiErr) existing.api_error_count++;
        existing.total_active_ms += Number(r.active_duration_ms ?? 0);
        existing._eventSet.add(String(r.event_name));
        existing._paths.add(urlPath);
        if (rowBrand) existing._brands.add(rowBrand);
        if (rowRuntime) existing._runtimeModes.add(rowRuntime);
      }
    }

    const urlPathNeedle = filter.urlPath?.trim().toLowerCase() || '';
    const brandFilter = filter.brand?.trim() || '';
    const runtimeFilter = filter.runtimeMode?.trim() || '';

    const results: SessionSummary[] = [];
    for (const s of bySession.values()) {
      const triggered = Array.from(s._eventSet);
      if (filter.eventName && !s._eventSet.has(filter.eventName)) continue;
      if (filter.hasErrors && s.js_error_count === 0 && s.api_error_count === 0) continue;
      if (filter.hasReplay && !s.has_replay) continue;
      if (filter.meaningfulReplay && !isMeaningfulReplaySession(s)) continue;
      if (urlPathNeedle) {
        let matchedPath = false;
        for (const p of s._paths) {
          if (p.toLowerCase().includes(urlPathNeedle)) {
            matchedPath = true;
            break;
          }
        }
        if (!matchedPath) continue;
      }
      if (brandFilter && !s._brands.has(brandFilter)) continue;
      if (runtimeFilter && !s._runtimeModes.has(runtimeFilter)) continue;
      if (filter.actorQuery) {
        const q = filter.actorQuery.toLowerCase();
        const match =
          s.resolved_actor_id.toLowerCase().includes(q) ||
          s.anonymous_id.toLowerCase().includes(q) ||
          s.user_id.toLowerCase().includes(q) ||
          s.session_id.toLowerCase().includes(q);
        if (!match) continue;
      }

      const {
        _eventSet: _es,
        _paths: _ps,
        _brands: _bs,
        _runtimeModes: _rs,
        _startMs: _sm,
        _endMs: _em,
        ...clean
      } = s;
      clean.triggered_events = triggered;
      results.push(clean);
    }

    if (filter.sortBy === 'active_ms') {
      results.sort(
        (a, b) => b.total_active_ms - a.total_active_ms || b.start_time.localeCompare(a.start_time)
      );
    } else if (filter.sortBy === 'errors') {
      results.sort(
        (a, b) =>
          b.js_error_count + b.api_error_count - (a.js_error_count + a.api_error_count) ||
          b.start_time.localeCompare(a.start_time)
      );
    } else {
      results.sort((a, b) => b.start_time.localeCompare(a.start_time));
    }
    const total = results.length;
    const sessions = results.slice(offset, offset + limit);
    return {
      sessions,
      total,
      has_more: offset + sessions.length < total,
    };
  }

  async getSessionTimeline(projectId: string, sessionId: string): Promise<TimelineEvent[]> {
    const rows = this.db
      .prepare(
        `SELECT e.*,
                COALESCE(NULLIF(e.user_id, ''), m.canonical_user_id, e.anonymous_id) AS resolved_actor_id,
                (SELECT MIN(start_client_ts) FROM replay_chunks_meta r
                 WHERE r.project_id = e.project_id AND r.session_id = e.session_id AND r.tab_id = e.tab_id) AS replay_start_ts
         FROM events e
         LEFT JOIN identity_mappings m
           ON e.project_id = m.project_id AND e.anonymous_id = m.anonymous_id
         WHERE e.project_id = ? AND e.session_id = ?
         ORDER BY e.client_ts ASC, e.seq_id ASC`
      )
      .all(projectId, sessionId) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapTimelineRow(r));
  }

  async getActorTimeline(
    projectId: string,
    actorId: string,
    fromTsMs = Date.now() - 30 * 86_400_000
  ): Promise<TimelineEvent[]> {
    const rows = this.db
      .prepare(
        `SELECT e.*,
                COALESCE(NULLIF(e.user_id, ''), m.canonical_user_id, e.anonymous_id) AS resolved_actor_id,
                (SELECT MIN(start_client_ts) FROM replay_chunks_meta r
                 WHERE r.project_id = e.project_id AND r.session_id = e.session_id AND r.tab_id = e.tab_id) AS replay_start_ts
         FROM events e
         LEFT JOIN identity_mappings m
           ON e.project_id = m.project_id AND e.anonymous_id = m.anonymous_id
         WHERE e.project_id = ?
           AND e.event_time_ms >= ?
           AND COALESCE(NULLIF(e.user_id, ''), m.canonical_user_id, e.anonymous_id) = ?
         ORDER BY e.client_ts ASC, e.seq_id ASC
         LIMIT 2000`
      )
      .all(projectId, fromTsMs, actorId) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapTimelineRow(r));
  }

  private evaluateFunnelActors(req: FunnelRequest): {
    rows: Array<Record<string, unknown>>;
    eventsByActor: Map<string, Array<Record<string, unknown>>>;
    actorResults: Map<string, { bestStep: number; bestLastTs: number; bestSessionId: string }>;
  } {
    const rows = this.db
      .prepare(
        `SELECT e.*,
                COALESCE(NULLIF(e.user_id, ''), m.canonical_user_id, e.anonymous_id) AS resolved_actor_id
         FROM events e
         LEFT JOIN identity_mappings m
           ON e.project_id = m.project_id AND e.anonymous_id = m.anonymous_id
         WHERE e.project_id = ? AND e.event_time_ms >= ? AND e.event_time_ms <= ?
         ORDER BY e.event_time_ms ASC, e.seq_id ASC`
      )
      .all(req.project_id, req.from_ts_ms, req.to_ts_ms) as Array<Record<string, unknown>>;

    const brandFilter = req.brand?.trim() || '';
    const runtimeFilter = req.runtime_mode?.trim() || '';

    const parseRowProps = (row: Record<string, unknown>): Record<string, string> => {
      if (row._parsed_props_str) {
        return row._parsed_props_str as Record<string, string>;
      }
      let parsed: Record<string, string> = {};
      if (typeof row.props_str === 'string' && row.props_str) {
        try {
          const obj = JSON.parse(row.props_str);
          if (obj && typeof obj === 'object') parsed = obj as Record<string, string>;
        } catch {
          // ignore malformed JSON
        }
      }
      row._parsed_props_str = parsed;
      return parsed;
    };

    const eventsByActor = new Map<string, Array<Record<string, unknown>>>();
    for (const r of rows) {
      if (brandFilter || runtimeFilter) {
        const props = parseRowProps(r);
        if (brandFilter && (props.brand || '') !== brandFilter) continue;
        if (runtimeFilter && (props.runtime_mode || '') !== runtimeFilter) continue;
      }
      const actor = String(r.resolved_actor_id);
      const list = eventsByActor.get(actor) ?? [];
      list.push(r);
      eventsByActor.set(actor, list);
    }

    const windowMs = Math.max(1, req.window_seconds) * 1000;
    const stepMatches = (row: Record<string, unknown>, stepIdx: number): boolean => {
      const s = req.steps[stepIdx];
      if (String(row.event_type) !== s.event_type) return false;
      if (s.event_name && String(row.event_name) !== s.event_name) return false;
      if (s.url_path && String(row.url_path) !== s.url_path) return false;
      if (s.url_path_prefix && !String(row.url_path || '').startsWith(s.url_path_prefix)) {
        return false;
      }
      if (s.prop_filters && s.prop_filters.length > 0) {
        const props = parseRowProps(row);
        for (const pf of s.prop_filters) {
          const actual = String(props[pf.key] ?? '');
          if (pf.op === 'neq') {
            if (actual === pf.value) return false;
          } else if (pf.op === 'contains') {
            if (!actual.toLowerCase().includes(pf.value.toLowerCase())) return false;
          } else {
            if (actual !== pf.value) return false;
          }
        }
      }
      return true;
    };

    const actorResults = new Map<
      string,
      { bestStep: number; bestLastTs: number; bestSessionId: string }
    >();

    for (const [actor, evs] of eventsByActor.entries()) {
      let bestStep = 0;
      let bestLastTs = 0;
      let bestSessionId = '';

      for (let i = 0; i < evs.length; i++) {
        if (!stepMatches(evs[i], 0)) continue;
        const startTs = Number(evs[i].event_time_ms);
        let curStep = 1;
        let lastTs = startTs;
        let lastSessionId = String(evs[i].session_id);

        for (let j = i + 1; j < evs.length && curStep < req.steps.length; j++) {
          const ts = Number(evs[j].event_time_ms);
          if (ts - startTs > windowMs) break;
          if (stepMatches(evs[j], curStep)) {
            curStep++;
            lastTs = ts;
            lastSessionId = String(evs[j].session_id);
          }
        }

        if (curStep > bestStep || (curStep === bestStep && curStep > 0 && lastTs > bestLastTs)) {
          bestStep = curStep;
          bestLastTs = lastTs;
          bestSessionId = lastSessionId;
        }
        if (bestStep === req.steps.length) break;
      }

      if (bestStep > 0) {
        actorResults.set(actor, { bestStep, bestLastTs, bestSessionId });
      }
    }

    return { rows, eventsByActor, actorResults };
  }

  async runFunnel(req: FunnelRequest): Promise<FunnelResult> {
    if (req.steps.length === 0) {
      return { steps: [], window_seconds: req.window_seconds };
    }

    const { eventsByActor, actorResults } = this.evaluateFunnelActors(req);
    const windowMs = Math.max(1, req.window_seconds) * 1000;
    const reachedCounts = new Array<number>(req.steps.length).fill(0);
    // Track errors seen by actors who dropped off AFTER step i (failed to reach step i+1)
    const dropoffErrorsByStep = req.steps.map(
      () => new Map<string, { event_type: string; event_name: string; message: string; actors: Set<string> }>()
    );

    for (const [actor, { bestStep, bestLastTs }] of actorResults.entries()) {
      for (let s = 0; s < bestStep; s++) {
        reachedCounts[s]++;
      }

      // Drop-off attribution: if actor reached step `bestStep` (< total steps), inspect errors occurring
      // within windowMs after `bestLastTs`
      if (bestStep > 0 && bestStep < req.steps.length) {
        const evs = eventsByActor.get(actor) ?? [];
        const dropMap = dropoffErrorsByStep[bestStep - 1];
        for (const ev of evs) {
          const ts = Number(ev.event_time_ms);
          if (ts < bestLastTs || ts > bestLastTs + windowMs) continue;
          const isErr =
            ev.event_type === '$error' ||
            (ev.event_type === '$network' &&
              (Number(ev.http_status) >= 400 ||
                (Number(ev.http_status) === 0 && ev.event_name === '$api_error')));
          if (!isErr) continue;
          const key = `${ev.event_type}:${ev.error_fingerprint || ev.event_name}`;
          const entry = dropMap.get(key) ?? {
            event_type: String(ev.event_type),
            event_name: String(ev.event_name),
            message: String(ev.error_message || ev.event_name),
            actors: new Set<string>(),
          };
          entry.actors.add(actor);
          dropMap.set(key, entry);
        }
      }
    }

    const firstCount = reachedCounts[0] ?? 0;
    const steps: FunnelStepResult[] = req.steps.map((s, idx) => {
      const reached = reachedCounts[idx];
      const prev = idx === 0 ? reached : reachedCounts[idx - 1];
      const dropoff_errors: FunnelDropoffError[] = Array.from(dropoffErrorsByStep[idx].values())
        .map((d) => ({
          event_type: d.event_type,
          event_name: d.event_name,
          message: d.message,
          affected_actors: d.actors.size,
        }))
        .sort((a, b) => b.affected_actors - a.affected_actors)
        .slice(0, 5);

      return {
        step: idx + 1,
        label: s.label || s.event_name || s.url_path || s.url_path_prefix || s.event_type,
        actors_reached: reached,
        conversion_from_start_pct:
          firstCount > 0 ? Number(((reached / firstCount) * 100).toFixed(2)) : 0,
        conversion_from_prev_pct:
          prev > 0 ? Number(((reached / prev) * 100).toFixed(2)) : idx === 0 ? 100 : 0,
        dropoff_errors,
      };
    });

    return { steps, window_seconds: req.window_seconds };
  }

  async getFunnelStepSessions(req: FunnelStepSessionsRequest): Promise<FunnelStepSessionsResult> {
    const limit = Math.max(1, Math.min(50, req.limit ?? 15));
    if (
      req.steps.length === 0 ||
      req.step_index < 1 ||
      req.step_index > req.steps.length ||
      (req.outcome === 'dropped' && req.step_index < 2)
    ) {
      return {
        step_index: req.step_index,
        outcome: req.outcome,
        total_actors: 0,
        sessions: [],
      };
    }

    const { rows, actorResults } = this.evaluateFunnelActors(req);
    const matchedEntries: Array<{ actor: string; sessionId: string; lastTs: number }> = [];
    for (const [actor, res] of actorResults.entries()) {
      const matches =
        req.outcome === 'dropped'
          ? res.bestStep === req.step_index - 1
          : res.bestStep >= req.step_index;
      if (matches && res.bestSessionId) {
        matchedEntries.push({ actor, sessionId: res.bestSessionId, lastTs: res.bestLastTs });
      }
    }

    matchedEntries.sort((a, b) => b.lastTs - a.lastTs);
    const targetSessionIds = new Set<string>();
    const orderedSessionIds: string[] = [];
    for (const entry of matchedEntries) {
      if (!targetSessionIds.has(entry.sessionId)) {
        targetSessionIds.add(entry.sessionId);
        orderedSessionIds.push(entry.sessionId);
        if (orderedSessionIds.length >= limit) break;
      }
    }

    if (orderedSessionIds.length === 0) {
      return {
        step_index: req.step_index,
        outcome: req.outcome,
        total_actors: matchedEntries.length,
        sessions: [],
      };
    }

    const replayStatsRaw = this.db
      .prepare(
        `SELECT
           session_id,
           COUNT(*) AS cnt,
           MAX(has_full_snapshot) AS has_full_snapshot,
           SUM(events_count) AS replay_events_count,
           SUM(byte_size) AS replay_byte_size,
           MAX(0, MAX(end_client_ts) - MIN(start_client_ts)) AS replay_duration_ms
         FROM replay_chunks_meta
         WHERE project_id = ?
         GROUP BY session_id`
      )
      .all(req.project_id) as Array<{
      session_id: string;
      cnt: number;
      has_full_snapshot: number;
      replay_events_count: number;
      replay_byte_size: number;
      replay_duration_ms: number;
    }>;
    const replayStatsMap = new Map(
      replayStatsRaw.map((r) => [
        r.session_id,
        {
          cnt: Number(r.cnt ?? 0),
          playable: Number(r.cnt ?? 0) > 0 && Number(r.has_full_snapshot ?? 0) > 0,
          eventsCount: Number(r.replay_events_count ?? 0),
          byteSize: Number(r.replay_byte_size ?? 0),
          durationMs: Number(r.replay_duration_ms ?? 0),
        },
      ])
    );

    const bySession = new Map<
      string,
      SessionSummary & { _eventSet: Set<string>; _endMs: number }
    >();

    for (const r of rows) {
      const sid = String(r.session_id);
      if (!targetSessionIds.has(sid)) continue;
      const tMs = Number(r.event_time_ms);
      const userId = String(r.user_id ?? '');
      const resolvedActor = String(r.resolved_actor_id);
      const isApiErr =
        r.event_type === '$network' &&
        (Number(r.http_status) >= 400 ||
          (Number(r.http_status) === 0 && r.event_name === '$api_error'));
      const existing = bySession.get(sid);

      if (!existing) {
        const replayStat = replayStatsMap.get(sid);
        const chunkCount = replayStat?.cnt ?? 0;
        const playable = replayStat?.playable ?? false;
        bySession.set(sid, {
          project_id: req.project_id,
          session_id: sid,
          anonymous_id: String(r.anonymous_id),
          user_id: userId,
          resolved_actor_id: resolvedActor,
          start_time: String(r.event_time),
          end_time: String(r.event_time),
          entry_path: String(r.url_path || '/'),
          exit_path: String(r.url_path || '/'),
          country: String(r.country || ''),
          device_type: String(r.device_type || 'desktop'),
          browser_name: String(r.browser_name || 'Unknown'),
          pv_count: r.event_type === '$pageview' ? 1 : 0,
          custom_event_count: r.event_type === 'custom' ? 1 : 0,
          js_error_count: r.event_type === '$error' ? 1 : 0,
          api_error_count: isApiErr ? 1 : 0,
          total_active_ms: Number(r.active_duration_ms ?? 0),
          triggered_events: [],
          has_replay: playable,
          replay_chunk_count: chunkCount,
          replay_playable: playable,
          replay_events_count: replayStat?.eventsCount ?? 0,
          replay_byte_size: replayStat?.byteSize ?? 0,
          replay_duration_ms: replayStat?.durationMs ?? 0,
          _eventSet: new Set<string>([String(r.event_name)]),
          _endMs: tMs,
        });
      } else {
        if (userId) existing.user_id = userId;
        if (resolvedActor && resolvedActor !== existing.anonymous_id) {
          existing.resolved_actor_id = resolvedActor;
        }
        if (tMs >= existing._endMs) {
          existing._endMs = tMs;
          existing.end_time = String(r.event_time);
          existing.exit_path = String(r.url_path || existing.exit_path);
        }
        if (r.event_type === '$pageview') existing.pv_count++;
        if (r.event_type === 'custom') existing.custom_event_count++;
        if (r.event_type === '$error') existing.js_error_count++;
        if (isApiErr) existing.api_error_count++;
        existing.total_active_ms += Number(r.active_duration_ms ?? 0);
        existing._eventSet.add(String(r.event_name));
      }
    }

    const sessions: SessionSummary[] = [];
    for (const sid of orderedSessionIds) {
      const s = bySession.get(sid);
      if (!s) continue;
      const { _eventSet, _endMs: _em, ...clean } = s;
      clean.triggered_events = Array.from(_eventSet);
      sessions.push(clean);
    }

    return {
      step_index: req.step_index,
      outcome: req.outcome,
      total_actors: matchedEntries.length,
      sessions,
    };
  }

  async listReplayChunks(
    projectId: string,
    sessionId: string,
    tabId?: string
  ): Promise<ReplayChunkMeta[]> {
    const sql = tabId
      ? `SELECT * FROM replay_chunks_meta WHERE project_id = ? AND session_id = ? AND tab_id = ? ORDER BY tab_id ASC, chunk_index ASC`
      : `SELECT * FROM replay_chunks_meta WHERE project_id = ? AND session_id = ? ORDER BY tab_id ASC, chunk_index ASC`;
    const rows = (
      tabId
        ? this.db.prepare(sql).all(projectId, sessionId, tabId)
        : this.db.prepare(sql).all(projectId, sessionId)
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      project_id: String(r.project_id),
      session_id: String(r.session_id),
      tab_id: String(r.tab_id),
      chunk_index: Number(r.chunk_index),
      start_client_ts: Number(r.start_client_ts),
      end_client_ts: Number(r.end_client_ts),
      has_full_snapshot: Number(r.has_full_snapshot) === 1,
      events_count: Number(r.events_count),
      byte_size: Number(r.byte_size),
      object_key: String(r.object_key),
      created_at: String(r.created_at),
    }));
  }

  private queryAnalyticsRows(
    projectId: string,
    fromTsMs: number,
    toTsMs: number,
    actorId?: string
  ): AnalyticsEventRow[] {
    const sql = actorId
      ? `SELECT e.*, COALESCE(NULLIF(e.user_id, ''), m.canonical_user_id, e.anonymous_id) AS resolved_actor_id
         FROM events e
         LEFT JOIN identity_mappings m
           ON e.project_id = m.project_id AND e.anonymous_id = m.anonymous_id
         WHERE e.project_id = ? AND e.event_time_ms >= ? AND e.event_time_ms <= ?
           AND COALESCE(NULLIF(e.user_id, ''), m.canonical_user_id, e.anonymous_id) = ?
         ORDER BY e.client_ts ASC, e.seq_id ASC`
      : `SELECT e.*, COALESCE(NULLIF(e.user_id, ''), m.canonical_user_id, e.anonymous_id) AS resolved_actor_id
         FROM events e
         LEFT JOIN identity_mappings m
           ON e.project_id = m.project_id AND e.anonymous_id = m.anonymous_id
         WHERE e.project_id = ? AND e.event_time_ms >= ? AND e.event_time_ms <= ?
         ORDER BY e.client_ts ASC, e.seq_id ASC`;

    const rows = (
      actorId
        ? this.db.prepare(sql).all(projectId, fromTsMs, toTsMs, actorId)
        : this.db.prepare(sql).all(projectId, fromTsMs, toTsMs)
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      event_id: String(r.event_id),
      seq_id: Number(r.seq_id),
      event_time: String(r.event_time),
      event_time_ms: Number(r.event_time_ms),
      client_ts: Number(r.client_ts),
      event_type: String(r.event_type),
      event_name: String(r.event_name),
      session_id: String(r.session_id),
      tab_id: String(r.tab_id),
      anonymous_id: String(r.anonymous_id),
      user_id: String(r.user_id ?? ''),
      resolved_actor_id: String(r.resolved_actor_id),
      url: String(r.url ?? ''),
      url_path: String(r.url_path ?? '/'),
      release_version: String(r.release_version ?? ''),
      active_duration_ms: Number(r.active_duration_ms ?? 0),
      max_scroll_pct: Number(r.max_scroll_pct ?? 0),
      http_status: Number(r.http_status ?? 0),
      net_duration_ms: Number(r.net_duration_ms ?? 0),
      trace_id: String(r.trace_id ?? ''),
      error_fingerprint: String(r.error_fingerprint ?? ''),
      error_message: String(r.error_message ?? ''),
      props_str: JSON.parse(String(r.props_str || '{}')) as Record<string, string>,
      props_num: JSON.parse(String(r.props_num || '{}')) as Record<string, number>,
    }));
  }

  async getUserActivityReport(filter: UserActivityQueryFilter): Promise<UserActivityReport> {
    const rows = this.queryAnalyticsRows(
      filter.projectId,
      filter.fromTsMs,
      filter.toTsMs,
      filter.actorId
    );
    return computeUserActivityReport(filter.projectId, rows, filter);
  }

  async getUserActivitySummaries(filter: UserActivityQueryFilter): Promise<UserActivitySummary[]> {
    const report = await this.getUserActivityReport(filter);
    return report.users;
  }

  async getModuleUsageReport(filter: ModuleUsageQueryFilter): Promise<ModuleUsageReport> {
    const rows = this.queryAnalyticsRows(
      filter.projectId,
      filter.fromTsMs,
      filter.toTsMs,
      filter.actorId
    );
    return computeModuleUsageReport(filter.projectId, rows, filter);
  }

  async compareCohorts(req: CohortCompareRequest): Promise<CohortCompareResult> {
    const minFrom = Math.min(
      req.from_ts_ms,
      req.left.from_ts_ms ?? req.from_ts_ms,
      req.right.from_ts_ms ?? req.from_ts_ms
    );
    const maxTo = Math.max(
      req.to_ts_ms,
      req.left.to_ts_ms ?? req.to_ts_ms,
      req.right.to_ts_ms ?? req.to_ts_ms
    );
    const rows = this.queryAnalyticsRows(req.project_id, minFrom, maxTo);
    return computeCohortComparison(rows, req);
  }

  async getSessionNarrative(
    projectId: string,
    opts: {
      sessionId?: string;
      actorId?: string;
      fromTsMs?: number;
      toTsMs?: number;
      maxSteps?: number;
    }
  ): Promise<SessionNarrativeResult> {
    if (opts.sessionId) {
      const [events, chunks] = await Promise.all([
        this.getSessionTimeline(projectId, opts.sessionId),
        this.listReplayChunks(projectId, opts.sessionId),
      ]);
      return buildSessionNarrative({
        projectId,
        scope: 'session',
        targetId: opts.sessionId,
        events,
        replayChunks: chunks,
        maxSteps: opts.maxSteps,
      });
    }

    const actorId = opts.actorId || '';
    const fromMs = opts.fromTsMs ?? Date.now() - 30 * 86_400_000;
    const toMs = opts.toTsMs ?? Date.now() + 60_000;
    const allEvents = (await this.getActorTimeline(projectId, actorId, fromMs)).filter(
      (e) => e.event_time_ms <= toMs
    );
    const sessionIds = Array.from(new Set(allEvents.map((e) => e.session_id)));
    const chunks = (
      await Promise.all(sessionIds.map((sid) => this.listReplayChunks(projectId, sid)))
    ).flat();

    return buildSessionNarrative({
      projectId,
      scope: 'actor',
      targetId: actorId,
      events: allEvents,
      replayChunks: chunks,
      maxSteps: opts.maxSteps,
    });
  }

  async runReadonlySql(
    projectId: string,
    sql: string,
    options?: { limit?: number }
  ): Promise<ReadonlyQueryResult> {
    const start = performance.now();
    const { wrappedSql, limit } = prepareSafeReadonlySql({
      sql,
      projectId,
      maxRows: options?.limit,
      dialect: 'sqlite',
    });

    this.db.exec('PRAGMA query_only = ON;');
    try {
      const rawRows = this.db.prepare(wrappedSql).all() as Array<Record<string, unknown>>;
      const truncated = rawRows.length > limit;
      const sliced = truncated ? rawRows.slice(0, limit) : rawRows;
      const columns = sliced.length > 0 ? Object.keys(sliced[0]) : [];
      return {
        columns,
        rows: sliced.map((r) => ({ ...r })),
        row_count: sliced.length,
        truncated,
        engine: 'sqlite',
        elapsed_ms: Number((performance.now() - start).toFixed(2)),
      };
    } finally {
      this.db.exec('PRAGMA query_only = OFF;');
    }
  }

  async deleteActorData(
    projectId: string,
    actorId: string
  ): Promise<{ deletedObjectKeys: string[] }> {
    const anonRows = this.db
      .prepare(
        `SELECT anonymous_id FROM identity_mappings
         WHERE project_id = ? AND (canonical_user_id = ? OR anonymous_id = ?)`
      )
      .all(projectId, actorId, actorId) as Array<{ anonymous_id: string }>;
    const anonIds = new Set<string>([actorId, ...anonRows.map((a) => a.anonymous_id)]);

    const sessionSet = new Set<string>();
    const allEvSessions = this.db
      .prepare(
        `SELECT DISTINCT session_id, anonymous_id, user_id FROM events WHERE project_id = ?`
      )
      .all(projectId) as Array<{ session_id: string; anonymous_id: string; user_id: string }>;
    for (const s of allEvSessions) {
      if (s.user_id === actorId || anonIds.has(s.anonymous_id)) {
        sessionSet.add(s.session_id);
      }
    }

    const deletedObjectKeys: string[] = [];
    this.db.exec('BEGIN');
    try {
      for (const sid of sessionSet) {
        const chunkRows = this.db
          .prepare(`SELECT object_key FROM replay_chunks_meta WHERE project_id = ? AND session_id = ?`)
          .all(projectId, sid) as Array<{ object_key: string }>;
        for (const c of chunkRows) {
          deletedObjectKeys.push(c.object_key);
        }
        this.db
          .prepare(`DELETE FROM replay_chunks_meta WHERE project_id = ? AND session_id = ?`)
          .run(projectId, sid);
      }

      for (const aid of anonIds) {
        this.db
          .prepare(`DELETE FROM events WHERE project_id = ? AND anonymous_id = ?`)
          .run(projectId, aid);
      }
      this.db
        .prepare(`DELETE FROM events WHERE project_id = ? AND user_id = ?`)
        .run(projectId, actorId);
      this.db
        .prepare(
          `DELETE FROM identity_mappings WHERE project_id = ? AND (canonical_user_id = ? OR anonymous_id = ?)`
        )
        .run(projectId, actorId, actorId);

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { deletedObjectKeys };
  }

  async deleteProjectData(projectId: string): Promise<{ deletedObjectKeys: string[] }> {
    const chunkRows = this.db
      .prepare('SELECT object_key FROM replay_chunks_meta WHERE project_id = ?')
      .all(projectId) as Array<{ object_key: string }>;
    const deletedObjectKeys = chunkRows.map((c) => c.object_key);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM replay_chunks_meta WHERE project_id = ?').run(projectId);
      this.db.prepare('DELETE FROM events WHERE project_id = ?').run(projectId);
      this.db.prepare('DELETE FROM identity_mappings WHERE project_id = ?').run(projectId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return { deletedObjectKeys };
  }

  async ping(): Promise<DependencyHealth> {
    const start = performance.now();
    try {
      this.db.prepare('SELECT 1 AS ok').get();
      return { ok: true, latency_ms: Number((performance.now() - start).toFixed(2)) };
    } catch (err) {
      return {
        ok: false,
        latency_ms: Number((performance.now() - start).toFixed(2)),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getEngineDiagnostics(): Promise<EngineDiagnostics> {
    const sinceMs = Date.now() - 24 * 3_600_000;
    const sinceIso = new Date(sinceMs).toISOString();
    const totalEventsRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM events').get() as
      | { cnt?: number }
      | undefined;
    const totalChunksRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM replay_chunks_meta')
      .get() as { cnt?: number } | undefined;

    const eventStats = this.db
      .prepare(
        `SELECT project_id,
                COUNT(*) AS events_24h,
                SUM(CASE WHEN event_type = '$error' OR (event_type = '$network' AND (http_status >= 400 OR http_status = 0)) THEN 1 ELSE 0 END) AS errors_24h
         FROM events
         WHERE event_time_ms >= ?
         GROUP BY project_id
         ORDER BY events_24h DESC
         LIMIT 20`
      )
      .all(sinceMs) as Array<{ project_id: string; events_24h: number; errors_24h: number }>;

    const replayStats = this.db
      .prepare(
        `SELECT project_id,
                COUNT(*) AS replay_chunks_24h,
                COALESCE(SUM(byte_size), 0) AS replay_bytes_24h
         FROM replay_chunks_meta
         WHERE created_at >= ?
         GROUP BY project_id`
      )
      .all(sinceIso) as Array<{
      project_id: string;
      replay_chunks_24h: number;
      replay_bytes_24h: number;
    }>;

    const replayMap = new Map(replayStats.map((r) => [r.project_id, r]));
    const projectIds = new Set<string>([
      ...eventStats.map((e) => e.project_id),
      ...replayStats.map((r) => r.project_id),
    ]);
    const eventMap = new Map(eventStats.map((e) => [e.project_id, e]));

    const top_projects_24h = Array.from(projectIds)
      .map((pid) => ({
        project_id: pid,
        events_24h: Number(eventMap.get(pid)?.events_24h ?? 0),
        errors_24h: Number(eventMap.get(pid)?.errors_24h ?? 0),
        replay_chunks_24h: Number(replayMap.get(pid)?.replay_chunks_24h ?? 0),
        replay_bytes_24h: Number(replayMap.get(pid)?.replay_bytes_24h ?? 0),
      }))
      .sort((a, b) => b.events_24h - a.events_24h || b.replay_bytes_24h - a.replay_bytes_24h)
      .slice(0, 20);

    return {
      engine: 'sqlite',
      top_projects_24h,
      sqlite: {
        events_count: Number(totalEventsRow?.cnt ?? 0),
        replay_chunks_count: Number(totalChunksRow?.cnt ?? 0),
      },
    };
  }

  async close(): Promise<void> {
    this.db.close();
  }

  private mapProject(row: Record<string, unknown>): ProjectConfig {
    let origins: string[] = ['*'];
    try {
      origins = JSON.parse(String(row.allowed_origins)) as string[];
    } catch {
      origins = ['*'];
    }
    return {
      id: String(row.id),
      name: String(row.name),
      environment: (String(row.environment || 'prod') as ProjectEnvironment),
      visibility: (String(row.visibility || 'private') as ProjectVisibility),
      owner_user_id: String(row.owner_user_id ?? ''),
      owner_name: String(row.owner_name ?? ''),
      public_api_key: String(row.public_api_key),
      allowed_origins: origins,
      replay_mode: String(row.replay_mode) as ReplayMode,
      replay_sample_rate: Number(row.replay_sample_rate),
      rate_limit_qps: Number(row.rate_limit_qps),
      retention_days: Number(row.retention_days),
      trace_url_template: String(row.trace_url_template ?? ''),
      created_at: String(row.created_at),
    };
  }

  // ==================== Route B1: Error Issue Triage State (ControlPlaneStore) ====================

  async upsertErrorIssues(items: ErrorIssueUpsertInput[]): Promise<ErrorIssueUpsertResult> {
    if (items.length === 0) return { regressed: [] };
    const nowIso = new Date().toISOString();
    const regressed: ErrorIssueUpsertResult['regressed'] = [];
    const dedup = new Map<string, ErrorIssueUpsertInput>();
    for (const item of items) {
      const k = `${item.project_id}\0${item.fingerprint}`;
      const prev = dedup.get(k);
      if (!prev || item.event_time > prev.event_time) {
        dedup.set(k, item);
      }
    }

    const selectStmt = this.db.prepare(
      `SELECT status, resolved_in_release, resolved_at, first_seen_at, first_seen_release, title, culprit
       FROM error_issues
       WHERE project_id = ? AND fingerprint = ?
       LIMIT 1`
    );
    const upsertStmt = this.db.prepare(
      `INSERT INTO error_issues (
         project_id, fingerprint, title, culprit, event_name, status, level,
         first_seen_at, last_seen_at, first_seen_release, last_seen_release,
         sample_session_id, sample_event_id, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, fingerprint) DO UPDATE SET
         title = CASE WHEN error_issues.title = '' THEN excluded.title ELSE error_issues.title END,
         culprit = CASE WHEN excluded.culprit != '' THEN excluded.culprit ELSE error_issues.culprit END,
         status = excluded.status,
         first_seen_at = CASE WHEN excluded.first_seen_at < error_issues.first_seen_at THEN excluded.first_seen_at ELSE error_issues.first_seen_at END,
         last_seen_at = CASE WHEN excluded.last_seen_at > error_issues.last_seen_at THEN excluded.last_seen_at ELSE error_issues.last_seen_at END,
         first_seen_release = CASE WHEN error_issues.first_seen_release = '' THEN excluded.first_seen_release ELSE error_issues.first_seen_release END,
         last_seen_release = CASE WHEN excluded.last_seen_release != '' THEN excluded.last_seen_release ELSE error_issues.last_seen_release END,
         sample_session_id = CASE WHEN excluded.sample_session_id != '' THEN excluded.sample_session_id ELSE error_issues.sample_session_id END,
         sample_event_id = CASE WHEN excluded.sample_event_id != '' THEN excluded.sample_event_id ELSE error_issues.sample_event_id END,
         updated_at = excluded.updated_at`
    );

    for (const item of dedup.values()) {
      const existing = selectStmt.get(item.project_id, item.fingerprint) as
        | Record<string, unknown>
        | undefined;
      let nextStatus: ErrorIssueStatus = existing
        ? (String(existing.status) as ErrorIssueStatus)
        : 'open';
      const resolvedInRelease = existing ? String(existing.resolved_in_release ?? '') : '';
      const resolvedAt = existing && existing.resolved_at ? String(existing.resolved_at) : null;

      if (
        existing &&
        shouldFlipResolvedToRegressed({
          currentStatus: nextStatus,
          resolvedInRelease,
          resolvedAt,
          incomingRelease: item.release_version,
          incomingEventTime: item.event_time,
        })
      ) {
        nextStatus = 'regressed';
        regressed.push({
          project_id: item.project_id,
          fingerprint: item.fingerprint,
          title: item.title,
          release_version: item.release_version,
        });
      }

      upsertStmt.run(
        item.project_id,
        item.fingerprint,
        item.title.slice(0, 256),
        item.culprit.slice(0, 512),
        item.event_name.slice(0, 64),
        nextStatus,
        item.level ?? 'error',
        item.event_time,
        item.event_time,
        item.release_version.slice(0, 128),
        item.release_version.slice(0, 128),
        item.session_id.slice(0, 128),
        item.event_id.slice(0, 128),
        nowIso
      );
    }

    return { regressed };
  }

  async listErrorIssuesMeta(
    projectId: string,
    fingerprints?: string[]
  ): Promise<ErrorIssueRecord[]> {
    if (Array.isArray(fingerprints) && fingerprints.length > 0) {
      const placeholders = fingerprints.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT ei.*, COALESCE(u.name, '') AS assignee_name
           FROM error_issues ei
           LEFT JOIN users u ON u.id = ei.assignee_user_id AND ei.assignee_user_id != ''
           WHERE ei.project_id = ? AND ei.fingerprint IN (${placeholders})
           ORDER BY ei.last_seen_at DESC`
        )
        .all(projectId, ...fingerprints) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapErrorIssue(r));
    }
    const rows = this.db
      .prepare(
        `SELECT ei.*, COALESCE(u.name, '') AS assignee_name
         FROM error_issues ei
         LEFT JOIN users u ON u.id = ei.assignee_user_id AND ei.assignee_user_id != ''
         WHERE ei.project_id = ?
         ORDER BY ei.last_seen_at DESC
         LIMIT 1000`
      )
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapErrorIssue(r));
  }

  async getErrorIssueMeta(projectId: string, fingerprint: string): Promise<ErrorIssueRecord | null> {
    const row = this.db
      .prepare(
        `SELECT ei.*, COALESCE(u.name, '') AS assignee_name
         FROM error_issues ei
         LEFT JOIN users u ON u.id = ei.assignee_user_id AND ei.assignee_user_id != ''
         WHERE ei.project_id = ? AND ei.fingerprint = ?
         LIMIT 1`
      )
      .get(projectId, fingerprint) as Record<string, unknown> | undefined;
    return row ? this.mapErrorIssue(row) : null;
  }

  async updateErrorIssue(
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
  ): Promise<ErrorIssueRecord | null> {
    const existing = await this.getErrorIssueMeta(projectId, fingerprint);
    const nowIso = new Date().toISOString();
    const nextStatus = patch.status ?? existing?.status ?? 'open';
    const nextLevel = patch.level ?? existing?.level ?? 'error';
    const nextAssignee =
      patch.assignee_user_id !== undefined
        ? (patch.assignee_user_id ?? '')
        : (existing?.assignee_user_id ?? '');
    const nextResolvedAt =
      nextStatus === 'resolved'
        ? (existing?.status === 'resolved' ? existing.resolved_at : nowIso)
        : null;
    const nextResolvedRelease =
      nextStatus === 'resolved'
        ? (patch.resolved_in_release ??
            existing?.resolved_in_release ??
            existing?.last_seen_release ??
            patch.fallbackLastSeenRelease ??
            '')
        : '';
    const nextIgnoredUntil =
      nextStatus === 'ignored'
        ? (patch.ignored_until !== undefined ? patch.ignored_until : (existing?.ignored_until ?? null))
        : null;
    const nextNote = patch.note !== undefined ? patch.note : (existing?.note ?? '');

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO error_issues (
             project_id, fingerprint, title, culprit, event_name, status, level, assignee_user_id,
             first_seen_at, last_seen_at, first_seen_release, last_seen_release,
             resolved_in_release, resolved_at, ignored_until,
             sample_session_id, sample_event_id, note, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          projectId,
          fingerprint,
          (patch.fallbackTitle || fingerprint).slice(0, 256),
          (patch.fallbackCulprit || '').slice(0, 512),
          (patch.fallbackEventName || '$js_error').slice(0, 64),
          nextStatus,
          nextLevel,
          nextAssignee,
          patch.fallbackFirstSeenAt || nowIso,
          patch.fallbackLastSeenAt || nowIso,
          (patch.fallbackFirstSeenRelease || '').slice(0, 128),
          (patch.fallbackLastSeenRelease || '').slice(0, 128),
          nextResolvedRelease.slice(0, 128),
          nextResolvedAt,
          nextIgnoredUntil,
          (patch.fallbackSampleSessionId || '').slice(0, 128),
          (patch.fallbackSampleEventId || '').slice(0, 128),
          nextNote.slice(0, 4000),
          nowIso
        );
      return this.getErrorIssueMeta(projectId, fingerprint);
    }

    this.db
      .prepare(
        `UPDATE error_issues
         SET status = ?, level = ?, assignee_user_id = ?, resolved_in_release = ?,
             resolved_at = ?, ignored_until = ?, note = ?, updated_at = ?
         WHERE project_id = ? AND fingerprint = ?`
      )
      .run(
        nextStatus,
        nextLevel,
        nextAssignee,
        nextResolvedRelease.slice(0, 128),
        nextResolvedAt,
        nextIgnoredUntil,
        nextNote.slice(0, 4000),
        nowIso,
        projectId,
        fingerprint
      );
    return this.getErrorIssueMeta(projectId, fingerprint);
  }

  async bulkUpdateErrorIssues(
    projectId: string,
    fingerprints: string[],
    patch: ErrorIssueUpdateInput
  ): Promise<number> {
    const unique = Array.from(new Set(fingerprints.map((f) => f.trim()).filter(Boolean)));
    let updated = 0;
    for (const fp of unique) {
      const res = await this.updateErrorIssue(projectId, fp, patch);
      if (res) updated++;
    }
    return updated;
  }

  private mapErrorIssue(row: Record<string, unknown>): ErrorIssueRecord {
    return {
      project_id: String(row.project_id),
      fingerprint: String(row.fingerprint),
      title: String(row.title ?? ''),
      culprit: String(row.culprit ?? ''),
      event_name: String(row.event_name ?? '$js_error'),
      status: String(row.status ?? 'open') as ErrorIssueStatus,
      level: String(row.level ?? 'error') as ErrorIssueLevel,
      assignee_user_id: String(row.assignee_user_id ?? ''),
      assignee_name: String(row.assignee_name ?? ''),
      first_seen_at: String(row.first_seen_at),
      last_seen_at: String(row.last_seen_at),
      first_seen_release: String(row.first_seen_release ?? ''),
      last_seen_release: String(row.last_seen_release ?? ''),
      resolved_in_release: String(row.resolved_in_release ?? ''),
      resolved_at: row.resolved_at ? String(row.resolved_at) : null,
      ignored_until: row.ignored_until ? String(row.ignored_until) : null,
      sample_session_id: String(row.sample_session_id ?? ''),
      sample_event_id: String(row.sample_event_id ?? ''),
      note: String(row.note ?? ''),
      updated_at: String(row.updated_at),
    };
  }

  // ==================== Route B1: Stability Analytics (AnalyticsStore) ====================

  private getReplayStartMapForSessions(
    projectId: string,
    sessionIds: string[]
  ): Map<string, number> {
    const map = new Map<string, number>();
    const unique = Array.from(new Set(sessionIds.filter(Boolean)));
    if (unique.length === 0) return map;
    const placeholders = unique.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT session_id, tab_id, MIN(start_client_ts) AS min_ts
         FROM replay_chunks_meta
         WHERE project_id = ? AND session_id IN (${placeholders})
         GROUP BY session_id, tab_id`
      )
      .all(projectId, ...unique) as Array<{ session_id: string; tab_id: string; min_ts: number }>;
    for (const r of rows) {
      map.set(`${r.session_id}\0${r.tab_id}`, Number(r.min_ts));
    }
    return map;
  }

  async getErrorIssuesAggregates(filter: ErrorIssueQueryFilter): Promise<ErrorIssueAggregateRow[]> {
    const rows = this.db
      .prepare(
        `SELECT
           e.event_id, e.event_time, e.event_time_ms, e.event_name, e.session_id,
           e.url_path, e.release_version, e.error_fingerprint, e.error_message, e.props_str,
           COALESCE(NULLIF(e.user_id, ''), NULLIF(m.canonical_user_id, ''), e.anonymous_id) AS resolved_actor_id
         FROM events e
         LEFT JOIN identity_mappings m
           ON m.project_id = e.project_id AND m.anonymous_id = e.anonymous_id
         WHERE e.project_id = ?
           AND e.event_type = '$error'
           AND e.error_fingerprint != ''
           AND e.event_time_ms >= ?
           AND e.event_time_ms <= ?
         ORDER BY e.event_time_ms ASC`
      )
      .all(filter.projectId, filter.fromTsMs, filter.toTsMs) as Array<Record<string, unknown>>;

    interface Acc {
      fingerprint: string;
      occurrences: number;
      actors: Set<string>;
      sessions: Set<string>;
      first_seen_at: string;
      last_seen_at: string;
      first_seen_release: string;
      last_seen_release: string;
      sample_title: string;
      sample_culprit: string;
      sample_event_name: string;
      sample_session_id: string;
      sample_event_id: string;
      brands: Map<string, number>;
      runtimes: Map<string, number>;
      modules: Map<string, number>;
      buckets: Map<string, number>;
    }

    const accByFp = new Map<string, Acc>();
    const inc = (m: Map<string, number>, k: string) => {
      if (!k) return;
      m.set(k, (m.get(k) ?? 0) + 1);
    };

    for (const r of rows) {
      const props = JSON.parse(String(r.props_str || '{}')) as Record<string, string>;
      const brand = props.brand || '';
      const runtimeMode = props.runtime_mode || '';
      const moduleKey = props.module_key || String(r.url_path || '/');
      const release = String(r.release_version || '');

      if (filter.brand && brand !== filter.brand) continue;
      if (filter.runtimeMode && runtimeMode !== filter.runtimeMode) continue;
      if (filter.releaseVersion && release !== filter.releaseVersion) continue;
      if (filter.moduleKey && moduleKey !== filter.moduleKey) continue;

      const fp = String(r.error_fingerprint);
      const eventTime = String(r.event_time);
      const eventTimeMs = Number(r.event_time_ms);
      const hourDate = new Date(Math.floor(eventTimeMs / 3_600_000) * 3_600_000).toISOString();
      const title = String(r.error_message || r.event_name || fp).split('\n')[0].trim();
      const culprit = props.culprit || props.source || String(r.url_path || '');

      let acc = accByFp.get(fp);
      if (!acc) {
        acc = {
          fingerprint: fp,
          occurrences: 0,
          actors: new Set(),
          sessions: new Set(),
          first_seen_at: eventTime,
          last_seen_at: eventTime,
          first_seen_release: release,
          last_seen_release: release,
          sample_title: title,
          sample_culprit: culprit,
          sample_event_name: String(r.event_name || '$js_error'),
          sample_session_id: String(r.session_id || ''),
          sample_event_id: String(r.event_id || ''),
          brands: new Map(),
          runtimes: new Map(),
          modules: new Map(),
          buckets: new Map(),
        };
        accByFp.set(fp, acc);
      }

      acc.occurrences++;
      acc.actors.add(String(r.resolved_actor_id || ''));
      acc.sessions.add(String(r.session_id || ''));
      if (eventTime < acc.first_seen_at) {
        acc.first_seen_at = eventTime;
        if (release) acc.first_seen_release = release;
      }
      if (eventTime >= acc.last_seen_at) {
        acc.last_seen_at = eventTime;
        if (release) acc.last_seen_release = release;
        if (title) acc.sample_title = title;
        if (culprit) acc.sample_culprit = culprit;
        acc.sample_event_name = String(r.event_name || '$js_error');
        acc.sample_session_id = String(r.session_id || '');
        acc.sample_event_id = String(r.event_id || '');
      }
      if (!acc.first_seen_release && release) acc.first_seen_release = release;
      inc(acc.brands, brand);
      inc(acc.runtimes, runtimeMode);
      inc(acc.modules, moduleKey);
      acc.buckets.set(hourDate, (acc.buckets.get(hourDate) ?? 0) + 1);
    }

    const topKeys = (m: Map<string, number>, n: number) =>
      Array.from(m.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, n)
        .map(([k]) => k);

    return Array.from(accByFp.values()).map((acc) => ({
      fingerprint: acc.fingerprint,
      occurrences: acc.occurrences,
      affected_actors: acc.actors.size,
      affected_sessions: acc.sessions.size,
      first_seen_at: acc.first_seen_at,
      last_seen_at: acc.last_seen_at,
      first_seen_release: acc.first_seen_release,
      last_seen_release: acc.last_seen_release,
      sample_title: acc.sample_title,
      sample_culprit: acc.sample_culprit,
      sample_event_name: acc.sample_event_name,
      sample_session_id: acc.sample_session_id,
      sample_event_id: acc.sample_event_id,
      top_brands: topKeys(acc.brands, 4),
      top_runtime_modes: topKeys(acc.runtimes, 3),
      top_modules: topKeys(acc.modules, 4),
      sparkline: Array.from(acc.buckets.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .slice(-24)
        .map(([bucket, count]) => ({ bucket, count })),
    }));
  }

  async getErrorIssueDetailAnalytics(
    projectId: string,
    fingerprint: string,
    fromTsMs: number,
    toTsMs: number,
    sampleLimit = 20
  ): Promise<ErrorIssueDetailAnalytics> {
    const rows = this.db
      .prepare(
        `SELECT
           e.*,
           COALESCE(NULLIF(e.user_id, ''), NULLIF(m.canonical_user_id, ''), e.anonymous_id) AS resolved_actor_id
         FROM events e
         LEFT JOIN identity_mappings m
           ON m.project_id = e.project_id AND m.anonymous_id = e.anonymous_id
         WHERE e.project_id = ?
           AND e.event_type = '$error'
           AND e.error_fingerprint = ?
           AND e.event_time_ms >= ?
           AND e.event_time_ms <= ?
         ORDER BY e.event_time_ms DESC`
      )
      .all(projectId, fingerprint, fromTsMs, toTsMs) as Array<Record<string, unknown>>;

    if (rows.length === 0) {
      return {
        aggregate: null,
        timeseries: [],
        breakdowns: {
          brand: [],
          runtime_mode: [],
          release_version: [],
          browser_name: [],
          module_key: [],
        },
        samples: [],
      };
    }

    const actors = new Set<string>();
    const sessions = new Set<string>();
    const brandCounts = new Map<string, number>();
    const runtimeCounts = new Map<string, number>();
    const releaseCounts = new Map<string, number>();
    const browserCounts = new Map<string, number>();
    const moduleCounts = new Map<string, number>();
    const tsMap = new Map<string, { count: number; actors: Set<string> }>();
    const inc = (m: Map<string, number>, k: string) => m.set(k || '(unknown)', (m.get(k || '(unknown)') ?? 0) + 1);

    let firstSeenAt = String(rows[rows.length - 1].event_time);
    let lastSeenAt = String(rows[0].event_time);
    let firstSeenRelease = '';
    let lastSeenRelease = '';

    for (let i = rows.length - 1; i >= 0; i--) {
      const rel = String(rows[i].release_version || '');
      if (rel) {
        firstSeenRelease = rel;
        break;
      }
    }
    for (let i = 0; i < rows.length; i++) {
      const rel = String(rows[i].release_version || '');
      if (rel) {
        lastSeenRelease = rel;
        break;
      }
    }

    for (const r of rows) {
      const props = JSON.parse(String(r.props_str || '{}')) as Record<string, string>;
      const actor = String(r.resolved_actor_id || '');
      const sid = String(r.session_id || '');
      actors.add(actor);
      sessions.add(sid);
      inc(brandCounts, props.brand || '');
      inc(runtimeCounts, props.runtime_mode || '');
      inc(releaseCounts, String(r.release_version || ''));
      inc(browserCounts, String(r.browser_name || ''));
      inc(moduleCounts, props.module_key || String(r.url_path || '/'));

      const bucket = new Date(Math.floor(Number(r.event_time_ms) / 3_600_000) * 3_600_000).toISOString();
      let entry = tsMap.get(bucket);
      if (!entry) {
        entry = { count: 0, actors: new Set() };
        tsMap.set(bucket, entry);
      }
      entry.count++;
      entry.actors.add(actor);
    }

    const latest = rows[0];
    const latestProps = JSON.parse(String(latest.props_str || '{}')) as Record<string, string>;
    const topNonUnknown = (m: Map<string, number>, n: number) =>
      Array.from(m.entries())
        .filter(([k]) => k && k !== '(unknown)')
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([k]) => k);

    const timeseries = Array.from(tsMap.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([bucket, v]) => ({ bucket, count: v.count, affected_actors: v.actors.size }));

    const aggregate: ErrorIssueAggregateRow = {
      fingerprint,
      occurrences: rows.length,
      affected_actors: actors.size,
      affected_sessions: sessions.size,
      first_seen_at: firstSeenAt,
      last_seen_at: lastSeenAt,
      first_seen_release: firstSeenRelease,
      last_seen_release: lastSeenRelease,
      sample_title: String(latest.error_message || latest.event_name || fingerprint).split('\n')[0].trim(),
      sample_culprit: latestProps.culprit || latestProps.source || String(latest.url_path || ''),
      sample_event_name: String(latest.event_name || '$js_error'),
      sample_session_id: String(latest.session_id || ''),
      sample_event_id: String(latest.event_id || ''),
      top_brands: topNonUnknown(brandCounts, 4),
      top_runtime_modes: topNonUnknown(runtimeCounts, 3),
      top_modules: topNonUnknown(moduleCounts, 4),
      sparkline: timeseries.slice(-24).map((t) => ({ bucket: t.bucket, count: t.count })),
    };

    const sampleSlice = rows.slice(0, Math.max(1, Math.min(50, sampleLimit)));
    const replayMap = this.getReplayStartMapForSessions(
      projectId,
      sampleSlice.map((r) => String(r.session_id || ''))
    );

    const samples: ErrorIssueSampleEvent[] = sampleSlice.map((r) => {
      const props = JSON.parse(String(r.props_str || '{}')) as Record<string, string>;
      const sessionId = String(r.session_id || '');
      const tabId = String(r.tab_id || 'default');
      const replayStart = replayMap.get(`${sessionId}\0${tabId}`) ?? 0;
      const offsetMs = computeReplaySeekOffsetMs({
        targetEventClientTs: Number(r.client_ts || 0),
        replayStartClientTs: replayStart,
      });
      return {
        event_id: String(r.event_id),
        event_time: String(r.event_time),
        event_name: String(r.event_name),
        session_id: sessionId,
        tab_id: tabId,
        resolved_actor_id: String(r.resolved_actor_id || ''),
        url: String(r.url || ''),
        url_path: String(r.url_path || '/'),
        release_version: String(r.release_version || ''),
        brand: props.brand || '',
        runtime_mode: props.runtime_mode || '',
        module_key: props.module_key || String(r.url_path || '/'),
        browser_name: String(r.browser_name || ''),
        os_name: String(r.os_name || ''),
        device_type: String(r.device_type || ''),
        error_message: String(r.error_message || ''),
        stack: props.stack || '',
        component_stack: props.component_stack || '',
        handled: props.handled === 'true',
        frames: parseFramesJson(props.frames_json),
        debug_ids: parseDebugIdsJson(props.debug_ids),
        breadcrumbs: parseBreadcrumbsJson(props.breadcrumbs),
        seek_replay_offset_ms: offsetMs,
        has_replay: offsetMs >= 0,
      };
    });

    return {
      aggregate,
      timeseries,
      breakdowns: {
        brand: buildBreakdownItems(brandCounts, rows.length),
        runtime_mode: buildBreakdownItems(runtimeCounts, rows.length),
        release_version: buildBreakdownItems(releaseCounts, rows.length),
        browser_name: buildBreakdownItems(browserCounts, rows.length),
        module_key: buildBreakdownItems(moduleCounts, rows.length),
      },
      samples,
    };
  }
  async getApiHealthReport(filter: ApiHealthQueryFilter): Promise<ApiHealthSummary> {
    const rows = this.db
      .prepare(
        `SELECT
           event_name, url_path, release_version, http_status, net_duration_ms, props_str, props_num
         FROM events
         WHERE project_id = ?
           AND event_type = '$network'
           AND event_time_ms >= ?
           AND event_time_ms <= ?`
      )
      .all(filter.projectId, filter.fromTsMs, filter.toTsMs) as Array<Record<string, unknown>>;

    interface EpAcc {
      method: string;
      api_route: string;
      weighted_requests: number;
      raw_samples: number;
      http_4xx_count: number;
      http_5xx_count: number;
      net_err_count: number;
      biz_err_count: number;
      slow_count: number;
      durations: number[];
      modules: Map<string, number>;
      brands: Map<string, number>;
    }

    const q = (filter.query || '').trim().toLowerCase();
    const epMap = new Map<string, EpAcc>();
    const allDurations: number[] = [];
    let totalWeighted = 0;
    let totalRaw = 0;
    let total4xx = 0;
    let total5xx = 0;
    let totalNetErr = 0;
    let totalBizErr = 0;

    for (const r of rows) {
      const propsStr = JSON.parse(String(r.props_str || '{}')) as Record<string, string>;
      const propsNum = JSON.parse(String(r.props_num || '{}')) as Record<string, number>;
      const brand = propsStr.brand || '';
      const runtimeMode = propsStr.runtime_mode || '';
      const moduleKey = propsStr.module_key || String(r.url_path || '/');
      const release = String(r.release_version || '');
      const method = (propsStr.method || 'GET').toUpperCase();
      const apiRoute = propsStr.api_route || normalizeApiRoute(propsStr.api_path || String(r.url_path || '/'));

      if (filter.brand && brand !== filter.brand) continue;
      if (filter.runtimeMode && runtimeMode !== filter.runtimeMode) continue;
      if (filter.releaseVersion && release !== filter.releaseVersion) continue;
      if (filter.moduleKey && moduleKey !== filter.moduleKey) continue;
      if (filter.method && method !== filter.method.toUpperCase()) continue;
      if (q && !`${method} ${apiRoute} ${moduleKey}`.toLowerCase().includes(q)) continue;

      const status = Number(r.http_status || 0);
      const dur = Number(r.net_duration_ms || 0);
      const eventName = String(r.event_name || '');
      const weight =
        typeof propsNum.sample_weight === 'number' && propsNum.sample_weight > 0
          ? propsNum.sample_weight
          : 1;

      const is4xx = status >= 400 && status < 500;
      const is5xx = status >= 500;
      const isNetErr = status === 0 && eventName === '$api_error';
      const isBizErr =
        eventName === '$api_biz_error' ||
        (status >= 200 && status < 400 && propsStr.biz_success === 'false');
      const isSlow = eventName === '$api_slow';

      totalWeighted += weight;
      totalRaw++;
      if (is4xx) total4xx++;
      if (is5xx) total5xx++;
      if (isNetErr) totalNetErr++;
      if (isBizErr) totalBizErr++;
      allDurations.push(dur);

      const key = `${method}\0${apiRoute}`;
      let acc = epMap.get(key);
      if (!acc) {
        acc = {
          method,
          api_route: apiRoute,
          weighted_requests: 0,
          raw_samples: 0,
          http_4xx_count: 0,
          http_5xx_count: 0,
          net_err_count: 0,
          biz_err_count: 0,
          slow_count: 0,
          durations: [],
          modules: new Map(),
          brands: new Map(),
        };
        epMap.set(key, acc);
      }
      acc.weighted_requests += weight;
      acc.raw_samples++;
      if (is4xx) acc.http_4xx_count++;
      if (is5xx) acc.http_5xx_count++;
      if (isNetErr) acc.net_err_count++;
      if (isBizErr) acc.biz_err_count++;
      if (isSlow) acc.slow_count++;
      acc.durations.push(dur);
      if (moduleKey) acc.modules.set(moduleKey, (acc.modules.get(moduleKey) ?? 0) + 1);
      if (brand) acc.brands.set(brand, (acc.brands.get(brand) ?? 0) + 1);
    }

    const topKeys = (m: Map<string, number>, n: number) =>
      Array.from(m.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([k]) => k);

    const endpoints: ApiHealthEndpointRow[] = Array.from(epMap.values()).map((acc) => {
      const denom = Math.max(1, acc.weighted_requests);
      const errCount = acc.http_4xx_count + acc.http_5xx_count + acc.net_err_count + acc.biz_err_count;
      return {
        method: acc.method,
        api_route: acc.api_route,
        weighted_requests: Math.round(acc.weighted_requests),
        raw_samples: acc.raw_samples,
        error_count: errCount,
        http_4xx_count: acc.http_4xx_count,
        http_5xx_count: acc.http_5xx_count,
        net_err_count: acc.net_err_count,
        biz_err_count: acc.biz_err_count,
        slow_count: acc.slow_count,
        error_rate_pct: Number(Math.min(100, (errCount / denom) * 100).toFixed(2)),
        http_5xx_rate_pct: Number(Math.min(100, (acc.http_5xx_count / denom) * 100).toFixed(2)),
        biz_error_rate_pct: Number(Math.min(100, (acc.biz_err_count / denom) * 100).toFixed(2)),
        p50_ms: computePercentile(acc.durations, 50),
        p90_ms: computePercentile(acc.durations, 90),
        p95_ms: computePercentile(acc.durations, 95),
        p99_ms: computePercentile(acc.durations, 99),
        top_modules: topKeys(acc.modules, 3),
        top_brands: topKeys(acc.brands, 3),
      };
    });

    const sortBy = filter.sortBy ?? 'error_rate';
    endpoints.sort((a, b) => {
      if (sortBy === 'p95') return b.p95_ms - a.p95_ms || b.weighted_requests - a.weighted_requests;
      if (sortBy === 'errors') return b.error_count - a.error_count || b.error_rate_pct - a.error_rate_pct;
      if (sortBy === 'biz_errors') return b.biz_err_count - a.biz_err_count || b.error_count - a.error_count;
      if (sortBy === 'requests') return b.weighted_requests - a.weighted_requests || b.p95_ms - a.p95_ms;
      return b.error_rate_pct - a.error_rate_pct || b.error_count - a.error_count || b.p95_ms - a.p95_ms;
    });

    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const offset = Math.max(0, filter.offset ?? 0);
    const sliced = endpoints.slice(offset, offset + limit);
    const totalErrors = total4xx + total5xx + totalNetErr + totalBizErr;
    const denom = Math.max(1, totalWeighted);

    return {
      project_id: filter.projectId,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
      total_weighted_requests: Math.round(totalWeighted),
      total_raw_samples: totalRaw,
      total_errors: totalErrors,
      overall_error_rate_pct: Number(Math.min(100, (totalErrors / denom) * 100).toFixed(2)),
      http_5xx_rate_pct: Number(Math.min(100, (total5xx / denom) * 100).toFixed(2)),
      biz_error_rate_pct: Number(Math.min(100, (totalBizErr / denom) * 100).toFixed(2)),
      global_p95_ms: computePercentile(allDurations, 95),
      endpoints: sliced,
      has_more: offset + sliced.length < endpoints.length,
    };
  }

  async getApiHealthEndpointDetail(filter: ApiHealthDetailFilter): Promise<ApiHealthDetailResult> {
    const targetMethod = filter.method.toUpperCase();
    const targetRoute = filter.apiRoute;
    const rows = this.db
      .prepare(
        `SELECT
           e.*,
           COALESCE(NULLIF(e.user_id, ''), NULLIF(m.canonical_user_id, ''), e.anonymous_id) AS resolved_actor_id
         FROM events e
         LEFT JOIN identity_mappings m
           ON m.project_id = e.project_id AND m.anonymous_id = e.anonymous_id
         WHERE e.project_id = ?
           AND e.event_type = '$network'
           AND e.event_time_ms >= ?
           AND e.event_time_ms <= ?
         ORDER BY e.event_time_ms DESC`
      )
      .all(filter.projectId, filter.fromTsMs, filter.toTsMs) as Array<Record<string, unknown>>;

    const matched: Array<{
      row: Record<string, unknown>;
      propsStr: Record<string, string>;
      propsNum: Record<string, number>;
      apiRoute: string;
      method: string;
    }> = [];

    for (const r of rows) {
      const propsStr = JSON.parse(String(r.props_str || '{}')) as Record<string, string>;
      const propsNum = JSON.parse(String(r.props_num || '{}')) as Record<string, number>;
      const method = (propsStr.method || 'GET').toUpperCase();
      const apiRoute = propsStr.api_route || normalizeApiRoute(propsStr.api_path || String(r.url_path || '/'));
      if (method !== targetMethod || apiRoute !== targetRoute) continue;
      if (filter.brand && (propsStr.brand || '') !== filter.brand) continue;
      if (filter.runtimeMode && (propsStr.runtime_mode || '') !== filter.runtimeMode) continue;
      if (filter.releaseVersion && String(r.release_version || '') !== filter.releaseVersion) continue;
      const modKey = propsStr.module_key || String(r.url_path || '/');
      if (filter.moduleKey && modKey !== filter.moduleKey) continue;
      matched.push({ row: r, propsStr, propsNum, apiRoute, method });
    }

    const durations: number[] = [];
    let weighted = 0;
    let http4xx = 0;
    let http5xx = 0;
    let netErr = 0;
    let bizErr = 0;
    let slowCount = 0;
    const brandCounts = new Map<string, number>();
    const runtimeCounts = new Map<string, number>();
    const moduleCounts = new Map<string, number>();
    const releaseCounts = new Map<string, number>();
    const statusMap = new Map<
      string,
      { code: string; kind: 'http_2xx' | 'http_4xx' | 'http_5xx' | 'network' | 'biz_error'; count: number }
    >();
    const tsMap = new Map<
      string,
      { weighted: number; errors: number; bizErrors: number; durations: number[] }
    >();
    const inc = (m: Map<string, number>, k: string) =>
      m.set(k || '(unknown)', (m.get(k || '(unknown)') ?? 0) + 1);

    for (const { row: r, propsStr, propsNum } of matched) {
      const status = Number(r.http_status || 0);
      const dur = Number(r.net_duration_ms || 0);
      const eventName = String(r.event_name || '');
      const weight =
        typeof propsNum.sample_weight === 'number' && propsNum.sample_weight > 0
          ? propsNum.sample_weight
          : 1;
      const is4xx = status >= 400 && status < 500;
      const is5xx = status >= 500;
      const isNet = status === 0 && eventName === '$api_error';
      const isBiz =
        eventName === '$api_biz_error' ||
        (status >= 200 && status < 400 && propsStr.biz_success === 'false');
      const isSlow = eventName === '$api_slow';

      weighted += weight;
      durations.push(dur);
      if (is4xx) http4xx++;
      if (is5xx) http5xx++;
      if (isNet) netErr++;
      if (isBiz) bizErr++;
      if (isSlow) slowCount++;

      inc(brandCounts, propsStr.brand || '');
      inc(runtimeCounts, propsStr.runtime_mode || '');
      inc(moduleCounts, propsStr.module_key || String(r.url_path || '/'));
      inc(releaseCounts, String(r.release_version || ''));

      const statusKey = isBiz
        ? `biz:${propsStr.biz_error_code || 'err'}`
        : isNet
          ? 'net:0'
          : `http:${status}`;
      const statusLabel = isBiz
        ? `BIZ ${propsStr.biz_error_code || 'ERR'}`
        : isNet
          ? 'NET ERR (0)'
          : `HTTP ${status}`;
      const statusKind: 'http_2xx' | 'http_4xx' | 'http_5xx' | 'network' | 'biz_error' = isBiz
        ? 'biz_error'
        : isNet
          ? 'network'
          : is5xx
            ? 'http_5xx'
            : is4xx
              ? 'http_4xx'
              : 'http_2xx';
      const prevStatus = statusMap.get(statusKey);
      if (prevStatus) prevStatus.count++;
      else statusMap.set(statusKey, { code: statusLabel, kind: statusKind, count: 1 });

      const bucket = new Date(Math.floor(Number(r.event_time_ms) / 3_600_000) * 3_600_000).toISOString();
      let tb = tsMap.get(bucket);
      if (!tb) {
        tb = { weighted: 0, errors: 0, bizErrors: 0, durations: [] };
        tsMap.set(bucket, tb);
      }
      tb.weighted += weight;
      if (is4xx || is5xx || isNet || isBiz) tb.errors++;
      if (isBiz) tb.bizErrors++;
      tb.durations.push(dur);
    }

    const errTotal = http4xx + http5xx + netErr + bizErr;
    const denom = Math.max(1, weighted);
    const topNonUnknown = (m: Map<string, number>, n: number) =>
      Array.from(m.entries())
        .filter(([k]) => k && k !== '(unknown)')
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([k]) => k);

    const summary: ApiHealthEndpointRow = {
      method: targetMethod,
      api_route: targetRoute,
      weighted_requests: Math.round(weighted),
      raw_samples: matched.length,
      error_count: errTotal,
      http_4xx_count: http4xx,
      http_5xx_count: http5xx,
      net_err_count: netErr,
      biz_err_count: bizErr,
      slow_count: slowCount,
      error_rate_pct: Number(Math.min(100, (errTotal / denom) * 100).toFixed(2)),
      http_5xx_rate_pct: Number(Math.min(100, (http5xx / denom) * 100).toFixed(2)),
      biz_error_rate_pct: Number(Math.min(100, (bizErr / denom) * 100).toFixed(2)),
      p50_ms: computePercentile(durations, 50),
      p90_ms: computePercentile(durations, 90),
      p95_ms: computePercentile(durations, 95),
      p99_ms: computePercentile(durations, 99),
      top_modules: topNonUnknown(moduleCounts, 3),
      top_brands: topNonUnknown(brandCounts, 3),
    };

    const sampleLimit = Math.max(1, Math.min(50, filter.sampleLimit ?? 25));
    const abnormalFirst = matched.filter(({ row: r, propsStr }) => {
      const st = Number(r.http_status || 0);
      const en = String(r.event_name || '');
      return st === 0 || st >= 400 || en === '$api_biz_error' || en === '$api_slow' || propsStr.biz_success === 'false';
    });
    const sampleSource = (abnormalFirst.length > 0 ? abnormalFirst : matched).slice(0, sampleLimit);
    const replayMap = this.getReplayStartMapForSessions(
      filter.projectId,
      sampleSource.map((s) => String(s.row.session_id || ''))
    );

    const samples: ApiHealthSample[] = sampleSource.map(({ row: r, propsStr, apiRoute, method }) => {
      const sid = String(r.session_id || '');
      const tabId = String(r.tab_id || 'default');
      const replayStart = replayMap.get(`${sid}\0${tabId}`) ?? 0;
      const offsetMs = computeReplaySeekOffsetMs({
        targetEventClientTs: Number(r.client_ts || 0),
        replayStartClientTs: replayStart,
      });
      return {
        event_id: String(r.event_id),
        event_time: String(r.event_time),
        event_name: String(r.event_name),
        session_id: sid,
        tab_id: tabId,
        resolved_actor_id: String(r.resolved_actor_id || ''),
        method,
        api_path: propsStr.api_path || String(r.url_path || '/'),
        api_route: apiRoute,
        http_status: Number(r.http_status || 0),
        net_duration_ms: Number(r.net_duration_ms || 0),
        biz_error_code: propsStr.biz_error_code || '',
        biz_error_message: propsStr.biz_error_message || '',
        error_message: String(r.error_message || ''),
        trace_id: String(r.trace_id || propsStr.trace_id || ''),
        brand: propsStr.brand || '',
        runtime_mode: propsStr.runtime_mode || '',
        module_key: propsStr.module_key || String(r.url_path || '/'),
        release_version: String(r.release_version || ''),
        seek_replay_offset_ms: offsetMs,
        has_replay: offsetMs >= 0,
      };
    });

    return {
      project_id: filter.projectId,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
      method: targetMethod,
      api_route: targetRoute,
      summary,
      timeseries: Array.from(tsMap.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([bucket, v]) => ({
          bucket,
          weighted_requests: Math.round(v.weighted),
          errors: v.errors,
          biz_errors: v.bizErrors,
          p50_ms: computePercentile(v.durations, 50),
          p95_ms: computePercentile(v.durations, 95),
          p99_ms: computePercentile(v.durations, 99),
        })),
      status_breakdown: Array.from(statusMap.values()).sort((a, b) => b.count - a.count),
      breakdowns: {
        brand: buildBreakdownItems(brandCounts, matched.length),
        runtime_mode: buildBreakdownItems(runtimeCounts, matched.length),
        module_key: buildBreakdownItems(moduleCounts, matched.length),
        release_version: buildBreakdownItems(releaseCounts, matched.length),
      },
      samples,
    };
  }

  // ==================== Route B2: SourceMaps & Project Alert Rules ====================

  private mapSourceMapRow(r: Record<string, unknown>): ReleaseSourceMapRecord {
    return {
      id: String(r.id),
      project_id: String(r.project_id),
      release_version: String(r.release_version),
      file_name: String(r.file_name),
      url_path: String(r.url_path),
      debug_id: String(r.debug_id ?? ''),
      object_key: String(r.object_key),
      byte_size: Number(r.byte_size ?? 0),
      sha256: String(r.sha256),
      uploaded_by: String(r.uploaded_by ?? ''),
      created_at: String(r.created_at),
    };
  }

  async upsertReleaseSourceMap(input: UpsertSourceMapInput): Promise<ReleaseSourceMapRecord> {
    const id = input.id ?? `sm_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO release_sourcemaps (
           id, project_id, release_version, file_name, url_path, debug_id,
           object_key, byte_size, sha256, uploaded_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, release_version, url_path)
         DO UPDATE SET
           file_name = excluded.file_name,
           debug_id = excluded.debug_id,
           object_key = excluded.object_key,
           byte_size = excluded.byte_size,
           sha256 = excluded.sha256,
           uploaded_by = excluded.uploaded_by,
           created_at = excluded.created_at`
      )
      .run(
        id,
        input.project_id,
        input.release_version,
        input.file_name,
        input.url_path,
        input.debug_id ?? '',
        input.object_key,
        input.byte_size,
        input.sha256,
        input.uploaded_by,
        createdAt
      );
    // Invalidate symbolication cache for this release when a map is updated
    this.db
      .prepare('DELETE FROM symbolicated_frames_cache WHERE project_id = ? AND release_version = ?')
      .run(input.project_id, input.release_version);
    const row = this.db
      .prepare(
        'SELECT * FROM release_sourcemaps WHERE project_id = ? AND release_version = ? AND url_path = ? LIMIT 1'
      )
      .get(input.project_id, input.release_version, input.url_path) as Record<string, unknown>;
    return this.mapSourceMapRow(row);
  }

  async listReleaseSourceMaps(
    projectId: string,
    releaseVersion?: string
  ): Promise<ReleaseSourceMapRecord[]> {
    const rows = releaseVersion
      ? (this.db
          .prepare(
            `SELECT * FROM release_sourcemaps
             WHERE project_id = ? AND release_version = ?
             ORDER BY created_at DESC, url_path ASC`
          )
          .all(projectId, releaseVersion) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT * FROM release_sourcemaps
             WHERE project_id = ?
             ORDER BY created_at DESC, release_version DESC, url_path ASC`
          )
          .all(projectId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapSourceMapRow(r));
  }

  async findSourceMapForFrame(
    projectId: string,
    releaseVersion: string,
    urlPathOrFile: string,
    debugId?: string
  ): Promise<ReleaseSourceMapRecord | null> {
    if (debugId && debugId.trim()) {
      const byDebugId = this.db
        .prepare(
          `SELECT * FROM release_sourcemaps
           WHERE project_id = ? AND debug_id = ?
           ORDER BY created_at DESC
           LIMIT 1`
        )
        .get(projectId, debugId.trim()) as Record<string, unknown> | undefined;
      if (byDebugId) return this.mapSourceMapRow(byDebugId);
    }

    if (releaseVersion) {
      const releaseCandidates = await this.listReleaseSourceMaps(projectId, releaseVersion);
      const best = pickBestSourceMapMatch(releaseCandidates, urlPathOrFile);
      if (best) return best;
    }

    return null;
  }

  async deleteReleaseSourceMaps(
    projectId: string,
    releaseVersion: string
  ): Promise<{ deletedCount: number; deletedObjectKeys: string[] }> {
    const existing = await this.listReleaseSourceMaps(projectId, releaseVersion);
    const deletedObjectKeys = existing.map((r) => r.object_key);
    this.db
      .prepare('DELETE FROM symbolicated_frames_cache WHERE project_id = ? AND release_version = ?')
      .run(projectId, releaseVersion);
    const res = this.db
      .prepare('DELETE FROM release_sourcemaps WHERE project_id = ? AND release_version = ?')
      .run(projectId, releaseVersion);
    return { deletedCount: Number(res.changes ?? 0), deletedObjectKeys };
  }

  async getSymbolicatedFramesCache(
    projectId: string,
    releaseVersion: string,
    frameHashes: string[]
  ): Promise<Map<string, SymbolicatedFrameCacheEntry>> {
    const out = new Map<string, SymbolicatedFrameCacheEntry>();
    if (frameHashes.length === 0) return out;
    const placeholders = frameHashes.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM symbolicated_frames_cache
         WHERE project_id = ? AND release_version = ? AND frame_hash IN (${placeholders})`
      )
      .all(projectId, releaseVersion, ...frameHashes) as Array<Record<string, unknown>>;
    for (const r of rows) {
      let source_context: ErrorStackFrameSourceContext | undefined;
      const rawCtx = String(r.source_context ?? '');
      if (rawCtx) {
        try {
          source_context = JSON.parse(rawCtx) as ErrorStackFrameSourceContext;
        } catch {
          source_context = undefined;
        }
      }
      const entry: SymbolicatedFrameCacheEntry = {
        project_id: String(r.project_id),
        release_version: String(r.release_version),
        frame_hash: String(r.frame_hash),
        orig_file: String(r.orig_file),
        orig_fn: String(r.orig_fn ?? ''),
        orig_line: Number(r.orig_line ?? 0),
        orig_col: Number(r.orig_col ?? 0),
        source_context,
        sourcemap_id: String(r.sourcemap_id ?? ''),
      };
      out.set(entry.frame_hash, entry);
    }
    return out;
  }

  async upsertSymbolicatedFramesCache(entries: SymbolicatedFrameCacheEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO symbolicated_frames_cache (
         project_id, release_version, frame_hash, orig_file, orig_fn,
         orig_line, orig_col, source_context, sourcemap_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, release_version, frame_hash)
       DO UPDATE SET
         orig_file = excluded.orig_file,
         orig_fn = excluded.orig_fn,
         orig_line = excluded.orig_line,
         orig_col = excluded.orig_col,
         source_context = excluded.source_context,
         sourcemap_id = excluded.sourcemap_id,
         created_at = excluded.created_at`
    );
    this.db.exec('BEGIN');
    try {
      for (const e of entries) {
        stmt.run(
          e.project_id,
          e.release_version,
          e.frame_hash,
          e.orig_file,
          e.orig_fn,
          e.orig_line,
          e.orig_col,
          e.source_context ? JSON.stringify(e.source_context) : '',
          e.sourcemap_id,
          now
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private mapProjectAlertRule(r: Record<string, unknown>): ProjectAlertRuleRecord {
    return {
      id: String(r.id),
      project_id: String(r.project_id),
      name: String(r.name),
      rule_type: String(r.rule_type) as ProjectAlertRuleType,
      enabled: Number(r.enabled) === 1,
      channel: String(r.channel) as ProjectAlertChannel,
      webhook_url: String(r.webhook_url),
      window_minutes: Number(r.window_minutes),
      cooldown_minutes: Number(r.cooldown_minutes),
      threshold_count: Number(r.threshold_count),
      threshold_rate_pct: Number(r.threshold_rate_pct),
      threshold_latency_ms: Number(r.threshold_latency_ms),
      brand_filter: String(r.brand_filter ?? ''),
      module_filter: String(r.module_filter ?? ''),
      api_route_filter: String(r.api_route_filter ?? ''),
      last_triggered_at: r.last_triggered_at ? String(r.last_triggered_at) : null,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    };
  }

  private mapProjectAlertEvent(r: Record<string, unknown>): ProjectAlertEventRecord {
    return {
      id: String(r.id),
      rule_id: String(r.rule_id),
      project_id: String(r.project_id),
      rule_type: String(r.rule_type) as ProjectAlertRuleType,
      severity: String(r.severity) === 'critical' ? 'critical' : 'warning',
      title: String(r.title),
      message: String(r.message),
      fingerprint: String(r.fingerprint ?? ''),
      metric_value: String(r.metric_value ?? ''),
      threshold_value: String(r.threshold_value ?? ''),
      delivered: Number(r.delivered) === 1,
      delivery_error: String(r.delivery_error ?? ''),
      triggered_at: String(r.triggered_at),
    };
  }

  async listProjectAlertRules(projectId: string): Promise<ProjectAlertRuleRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM project_alert_rules WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProjectAlertRule(r));
  }

  async getProjectAlertRule(
    projectId: string,
    ruleId: string
  ): Promise<ProjectAlertRuleRecord | null> {
    const row = this.db
      .prepare('SELECT * FROM project_alert_rules WHERE project_id = ? AND id = ? LIMIT 1')
      .get(projectId, ruleId) as Record<string, unknown> | undefined;
    return row ? this.mapProjectAlertRule(row) : null;
  }

  async createProjectAlertRule(
    projectId: string,
    input: ProjectAlertRuleInput
  ): Promise<ProjectAlertRuleRecord> {
    const id = `ar_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO project_alert_rules (
           id, project_id, name, rule_type, enabled, channel, webhook_url,
           window_minutes, cooldown_minutes, threshold_count, threshold_rate_pct, threshold_latency_ms,
           brand_filter, module_filter, api_route_filter, last_triggered_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
      )
      .run(
        id,
        projectId,
        input.name,
        input.rule_type,
        input.enabled === false ? 0 : 1,
        input.channel ?? 'feishu',
        input.webhook_url,
        input.window_minutes ?? 15,
        input.cooldown_minutes ?? 30,
        input.threshold_count ?? 20,
        input.threshold_rate_pct ?? 5,
        input.threshold_latency_ms ?? 2000,
        input.brand_filter ?? '',
        input.module_filter ?? '',
        input.api_route_filter ?? '',
        now,
        now
      );
    const created = await this.getProjectAlertRule(projectId, id);
    return created!;
  }

  async updateProjectAlertRule(
    projectId: string,
    ruleId: string,
    patch: Partial<ProjectAlertRuleInput>
  ): Promise<ProjectAlertRuleRecord | null> {
    const existing = await this.getProjectAlertRule(projectId, ruleId);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE project_alert_rules
         SET name = ?, rule_type = ?, enabled = ?, channel = ?, webhook_url = ?,
             window_minutes = ?, cooldown_minutes = ?, threshold_count = ?,
             threshold_rate_pct = ?, threshold_latency_ms = ?,
             brand_filter = ?, module_filter = ?, api_route_filter = ?, updated_at = ?
         WHERE project_id = ? AND id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.rule_type ?? existing.rule_type,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        patch.channel ?? existing.channel,
        patch.webhook_url ?? existing.webhook_url,
        patch.window_minutes ?? existing.window_minutes,
        patch.cooldown_minutes ?? existing.cooldown_minutes,
        patch.threshold_count ?? existing.threshold_count,
        patch.threshold_rate_pct ?? existing.threshold_rate_pct,
        patch.threshold_latency_ms ?? existing.threshold_latency_ms,
        patch.brand_filter ?? existing.brand_filter,
        patch.module_filter ?? existing.module_filter,
        patch.api_route_filter ?? existing.api_route_filter,
        now,
        projectId,
        ruleId
      );
    return this.getProjectAlertRule(projectId, ruleId);
  }

  async deleteProjectAlertRule(projectId: string, ruleId: string): Promise<boolean> {
    const res = this.db
      .prepare('DELETE FROM project_alert_rules WHERE project_id = ? AND id = ?')
      .run(projectId, ruleId);
    return Number(res.changes ?? 0) > 0;
  }

  async listProjectIdsWithEnabledAlertRules(): Promise<string[]> {
    const rows = this.db
      .prepare(
        'SELECT DISTINCT project_id FROM project_alert_rules WHERE enabled = 1 ORDER BY project_id ASC'
      )
      .all() as Array<{ project_id: string }>;
    return rows.map((r) => String(r.project_id));
  }

  async markProjectAlertRuleTriggered(
    projectId: string,
    ruleId: string,
    triggeredAtIso: string
  ): Promise<void> {
    this.db
      .prepare(
        'UPDATE project_alert_rules SET last_triggered_at = ?, updated_at = ? WHERE project_id = ? AND id = ?'
      )
      .run(triggeredAtIso, triggeredAtIso, projectId, ruleId);
  }

  async claimProjectAlertRuleTrigger(
    projectId: string,
    ruleId: string,
    triggeredAtIso: string,
    cooldownMinutes: number
  ): Promise<boolean> {
    const triggeredMs = Date.parse(triggeredAtIso);
    const cutoffIso = new Date(
      (Number.isFinite(triggeredMs) ? triggeredMs : Date.now()) -
        Math.max(1, cooldownMinutes) * 60_000
    ).toISOString();
    const res = this.db
      .prepare(
        `UPDATE project_alert_rules
         SET last_triggered_at = ?, updated_at = ?
         WHERE project_id = ?
           AND id = ?
           AND enabled = 1
           AND (last_triggered_at IS NULL OR last_triggered_at <= ?)`
      )
      .run(triggeredAtIso, triggeredAtIso, projectId, ruleId, cutoffIso);
    return Number(res.changes ?? 0) > 0;
  }

  async recordProjectAlertEvent(
    input: CreateProjectAlertEventInput
  ): Promise<ProjectAlertEventRecord> {
    const id = input.id ?? `ae_${crypto.randomBytes(8).toString('hex')}`;
    const triggeredAt = input.triggered_at ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO project_alert_events (
           id, rule_id, project_id, rule_type, severity, title, message,
           fingerprint, metric_value, threshold_value, delivered, delivery_error, triggered_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.rule_id,
        input.project_id,
        input.rule_type,
        input.severity,
        input.title,
        input.message,
        input.fingerprint,
        input.metric_value,
        input.threshold_value,
        input.delivered ? 1 : 0,
        input.delivery_error ?? '',
        triggeredAt
      );
    const row = this.db
      .prepare('SELECT * FROM project_alert_events WHERE id = ? LIMIT 1')
      .get(id) as Record<string, unknown>;
    return this.mapProjectAlertEvent(row);
  }

  async listProjectAlertEvents(projectId: string, limit = 50): Promise<ProjectAlertEventRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const rows = this.db
      .prepare(
        `SELECT * FROM project_alert_events
         WHERE project_id = ?
         ORDER BY triggered_at DESC
         LIMIT ?`
      )
      .all(projectId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProjectAlertEvent(r));
  }

  // ==================== Route B3: RUM Web Vitals, Soft-Nav & Frustration ====================

  async getWebVitalsSummary(filter: VitalsQueryFilter): Promise<WebVitalsSummaryResult> {
    const rows = this.db
      .prepare(
        `SELECT url_path, release_version, device_type, props_str, props_num
         FROM events
         WHERE project_id = ?
           AND event_type = '$vital'
           AND event_name = '$web_vital'
           AND event_time_ms >= ?
           AND event_time_ms <= ?`
      )
      .all(filter.projectId, filter.fromTsMs, filter.toTsMs) as Array<Record<string, unknown>>;

    interface MetricAcc {
      values: number[];
      good: number;
      ni: number;
      poor: number;
    }
    interface DimAcc {
      total: number;
      poor: number;
      byMetric: Map<WebVitalMetricName, number[]>;
    }

    const metricMap = new Map<WebVitalMetricName, MetricAcc>();
    for (const m of ALL_WEB_VITAL_METRICS) {
      metricMap.set(m, { values: [], good: 0, ni: 0, poor: 0 });
    }
    const byModuleMap = new Map<string, DimAcc>();
    const byReleaseMap = new Map<string, DimAcc>();
    const byBrandMap = new Map<string, DimAcc>();
    const byDeviceMap = new Map<string, DimAcc>();

    const pushDim = (
      map: Map<string, DimAcc>,
      key: string,
      metric: WebVitalMetricName,
      val: number,
      rating: string
    ) => {
      const k = key || '(unknown)';
      const acc = map.get(k) ?? { total: 0, poor: 0, byMetric: new Map() };
      acc.total++;
      if (rating === 'poor') acc.poor++;
      const list = acc.byMetric.get(metric) ?? [];
      list.push(val);
      acc.byMetric.set(metric, list);
      map.set(k, acc);
    };

    for (const r of rows) {
      const propsStr = JSON.parse(String(r.props_str || '{}')) as Record<string, string>;
      const propsNum = JSON.parse(String(r.props_num || '{}')) as Record<string, number>;
      const metricRaw = (propsStr.metric || '').toUpperCase() as WebVitalMetricName;
      if (!metricMap.has(metricRaw)) continue;

      const brand = propsStr.brand || '';
      const runtimeMode = propsStr.runtime_mode || '';
      const releaseVersion = String(r.release_version || '');
      const moduleKey = propsStr.module_key || String(r.url_path || '/');
      const deviceType = String(r.device_type || 'desktop');

      if (filter.brand && brand !== filter.brand) continue;
      if (filter.runtimeMode && runtimeMode !== filter.runtimeMode) continue;
      if (filter.releaseVersion && releaseVersion !== filter.releaseVersion) continue;
      if (filter.moduleKey && moduleKey !== filter.moduleKey) continue;
      if (filter.deviceType && deviceType !== filter.deviceType) continue;

      const val = Number(propsNum.value);
      if (!Number.isFinite(val) || val < 0) continue;
      const rating = rateWebVital(metricRaw, val);

      const mAcc = metricMap.get(metricRaw)!;
      mAcc.values.push(val);
      if (rating === 'good') mAcc.good++;
      else if (rating === 'needs-improvement') mAcc.ni++;
      else mAcc.poor++;

      pushDim(byModuleMap, moduleKey, metricRaw, val, rating);
      pushDim(byReleaseMap, releaseVersion || '(unversioned)', metricRaw, val, rating);
      pushDim(byBrandMap, brand || '(default)', metricRaw, val, rating);
      pushDim(byDeviceMap, deviceType, metricRaw, val, rating);
    }

    const metrics: WebVitalMetricSummary[] = ALL_WEB_VITAL_METRICS.map((metric) => {
      const acc = metricMap.get(metric)!;
      const n = acc.values.length;
      const denom = Math.max(1, n);
      const p50 = roundVitalMetricValue(metric, computeFloatPercentile(acc.values, 50));
      const p75 = roundVitalMetricValue(metric, computeFloatPercentile(acc.values, 75));
      const p90 = roundVitalMetricValue(metric, computeFloatPercentile(acc.values, 90));
      const p95 = roundVitalMetricValue(metric, computeFloatPercentile(acc.values, 95));
      return {
        metric,
        sample_count: n,
        p50,
        p75,
        p90,
        p95,
        good_pct: n > 0 ? Number(((acc.good / denom) * 100).toFixed(1)) : 0,
        ni_pct: n > 0 ? Number(((acc.ni / denom) * 100).toFixed(1)) : 0,
        poor_pct: n > 0 ? Number(((acc.poor / denom) * 100).toFixed(1)) : 0,
        rating: n > 0 ? rateWebVital(metric, p75) : 'good',
      };
    });

    const mapDim = (m: Map<string, DimAcc>): WebVitalsBreakdownRow[] =>
      Array.from(m.entries())
        .map(([key, acc]) => ({
          key,
          sample_count: acc.total,
          lcp_p75: roundVitalMetricValue('LCP', computeFloatPercentile(acc.byMetric.get('LCP') ?? [], 75)),
          inp_p75: roundVitalMetricValue('INP', computeFloatPercentile(acc.byMetric.get('INP') ?? [], 75)),
          cls_p75: roundVitalMetricValue('CLS', computeFloatPercentile(acc.byMetric.get('CLS') ?? [], 75)),
          ttfb_p75: roundVitalMetricValue('TTFB', computeFloatPercentile(acc.byMetric.get('TTFB') ?? [], 75)),
          fcp_p75: roundVitalMetricValue('FCP', computeFloatPercentile(acc.byMetric.get('FCP') ?? [], 75)),
          poor_pct: Number(((acc.poor / Math.max(1, acc.total)) * 100).toFixed(1)),
        }))
        .sort((a, b) => b.sample_count - a.sample_count || b.lcp_p75 - a.lcp_p75)
        .slice(0, 30);

    return {
      project_id: filter.projectId,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
      metrics,
      by_module: mapDim(byModuleMap),
      by_release: mapDim(byReleaseMap),
      by_brand: mapDim(byBrandMap),
      by_device: mapDim(byDeviceMap),
    };
  }

  async getRoutePerfSummary(filter: VitalsQueryFilter): Promise<RoutePerfSummaryResult> {
    const rows = this.db
      .prepare(
        `SELECT event_name, url_path, release_version, device_type, props_str, props_num
         FROM events
         WHERE project_id = ?
           AND event_type = '$vital'
           AND event_name IN ('$route_perf', '$long_task')
           AND event_time_ms >= ?
           AND event_time_ms <= ?`
      )
      .all(filter.projectId, filter.fromTsMs, filter.toTsMs) as Array<Record<string, unknown>>;

    interface RouteAcc {
      module_key: string;
      from_module_key: string;
      transition_type: string;
      routeChanges: number[];
      apiSettles: number[];
      longTaskCounts: number[];
      blockingMs: number[];
      brands: Map<string, number>;
    }
    interface ScriptAcc {
      count: number;
      durations: number[];
      blockingTotal: number;
    }

    const routeMap = new Map<string, RouteAcc>();
    const scriptMap = new Map<string, ScriptAcc>();
    let longTasksTotal = 0;

    for (const r of rows) {
      const propsStr = JSON.parse(String(r.props_str || '{}')) as Record<string, string>;
      const propsNum = JSON.parse(String(r.props_num || '{}')) as Record<string, number>;
      const brand = propsStr.brand || '';
      const runtimeMode = propsStr.runtime_mode || '';
      const releaseVersion = String(r.release_version || '');
      const moduleKey = propsStr.module_key || String(r.url_path || '/');
      const deviceType = String(r.device_type || 'desktop');

      if (filter.brand && brand !== filter.brand) continue;
      if (filter.runtimeMode && runtimeMode !== filter.runtimeMode) continue;
      if (filter.releaseVersion && releaseVersion !== filter.releaseVersion) continue;
      if (filter.moduleKey && moduleKey !== filter.moduleKey) continue;
      if (filter.deviceType && deviceType !== filter.deviceType) continue;

      if (String(r.event_name) === '$route_perf') {
        const fromMod = propsStr.from_module_key || '';
        const transType = propsStr.transition_type || 'spa_push';
        const key = `${moduleKey}\0${fromMod}\0${transType}`;
        const acc: RouteAcc = routeMap.get(key) ?? {
          module_key: moduleKey,
          from_module_key: fromMod,
          transition_type: transType,
          routeChanges: [],
          apiSettles: [],
          longTaskCounts: [],
          blockingMs: [],
          brands: new Map(),
        };
        const rc = Number(propsNum.route_change_ms ?? 0);
        if (Number.isFinite(rc) && rc >= 0) acc.routeChanges.push(rc);
        const settle = Number(propsNum.api_settle_ms ?? 0);
        if (Number.isFinite(settle) && settle >= 0) acc.apiSettles.push(settle);
        const ltc = Number(propsNum.long_task_count ?? 0);
        if (Number.isFinite(ltc) && ltc >= 0) acc.longTaskCounts.push(ltc);
        const block = Number(propsNum.total_blocking_ms ?? 0);
        if (Number.isFinite(block) && block >= 0) acc.blockingMs.push(block);
        if (brand) acc.brands.set(brand, (acc.brands.get(brand) ?? 0) + 1);
        routeMap.set(key, acc);
      } else if (String(r.event_name) === '$long_task') {
        longTasksTotal++;
        const scriptUrl = propsStr.script_url || '(inline/unknown)';
        const dur = Number(propsNum.duration_ms ?? 0);
        const blk = Number(propsNum.blocking_ms ?? Math.max(0, dur - 50));
        const sAcc: ScriptAcc = scriptMap.get(scriptUrl) ?? { count: 0, durations: [], blockingTotal: 0 };
        sAcc.count++;
        if (Number.isFinite(dur) && dur >= 0) sAcc.durations.push(dur);
        if (Number.isFinite(blk) && blk >= 0) sAcc.blockingTotal += blk;
        scriptMap.set(scriptUrl, sAcc);
      }
    }

    const routes: RoutePerfRow[] = Array.from(routeMap.values())
      .map((acc) => {
        const avgLt =
          acc.longTaskCounts.length > 0
            ? Number(
                (
                  acc.longTaskCounts.reduce((s, v) => s + v, 0) / acc.longTaskCounts.length
                ).toFixed(2)
              )
            : 0;
        const topBrands = Array.from(acc.brands.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([k]) => k);
        return {
          module_key: acc.module_key,
          from_module_key: acc.from_module_key,
          transition_type: acc.transition_type,
          sample_count: acc.routeChanges.length,
          route_change_p50_ms: Math.round(computeFloatPercentile(acc.routeChanges, 50)),
          route_change_p75_ms: Math.round(computeFloatPercentile(acc.routeChanges, 75)),
          route_change_p95_ms: Math.round(computeFloatPercentile(acc.routeChanges, 95)),
          api_settle_p75_ms: Math.round(computeFloatPercentile(acc.apiSettles, 75)),
          avg_long_tasks: avgLt,
          total_blocking_p75_ms: Math.round(computeFloatPercentile(acc.blockingMs, 75)),
          top_brands: topBrands,
        };
      })
      .sort((a, b) => b.route_change_p75_ms - a.route_change_p75_ms || b.sample_count - a.sample_count)
      .slice(0, 40);

    const long_task_scripts: LongTaskScriptRow[] = Array.from(scriptMap.entries())
      .map(([script_url, s]) => ({
        script_url,
        count: s.count,
        p95_ms: Math.round(computeFloatPercentile(s.durations, 95)),
        total_blocking_ms: Math.round(s.blockingTotal),
      }))
      .sort((a, b) => b.total_blocking_ms - a.total_blocking_ms || b.count - a.count)
      .slice(0, 20);

    return {
      project_id: filter.projectId,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
      routes,
      long_tasks_total: longTasksTotal,
      long_task_scripts,
    };
  }

  async getFrustrationSummary(filter: FrustrationQueryFilter): Promise<FrustrationSummaryResult> {
    const rows = this.db
      .prepare(
        `SELECT
           e.event_id, e.event_time, e.client_ts, e.event_name, e.session_id, e.tab_id,
           e.url_path, e.release_version, e.props_str,
           COALESCE(NULLIF(e.user_id, ''), NULLIF(m.canonical_user_id, ''), e.anonymous_id) AS resolved_actor_id
         FROM events e
         LEFT JOIN identity_mappings m
           ON m.project_id = e.project_id AND m.anonymous_id = e.anonymous_id
         WHERE e.project_id = ?
           AND e.event_type = '$frustration'
           AND e.event_name IN ('$rage_click', '$dead_click')
           AND e.event_time_ms >= ?
           AND e.event_time_ms <= ?
         ORDER BY e.event_time_ms DESC`
      )
      .all(filter.projectId, filter.fromTsMs, filter.toTsMs) as Array<Record<string, unknown>>;

    interface HotspotAcc {
      event_name: '$rage_click' | '$dead_click';
      target_selector: string;
      target_tag: string;
      module_key: string;
      count: number;
      actors: Set<string>;
      sessions: Set<string>;
      brands: Map<string, number>;
      runtimeModes: Map<string, number>;
      sample_session_id: string;
      sample_tab_id: string;
      sample_event_id: string;
      sample_client_ts: number;
      last_seen_at: string;
    }

    const hotspotMap = new Map<string, HotspotAcc>();
    const allSessions = new Set<string>();
    let totalRage = 0;
    let totalDead = 0;

    for (const r of rows) {
      const props = JSON.parse(String(r.props_str || '{}')) as Record<string, string>;
      const brand = props.brand || '';
      const runtimeMode = props.runtime_mode || '';
      const releaseVersion = String(r.release_version || '');
      const moduleKey = props.module_key || String(r.url_path || '/');

      if (filter.brand && brand !== filter.brand) continue;
      if (filter.runtimeMode && runtimeMode !== filter.runtimeMode) continue;
      if (filter.releaseVersion && releaseVersion !== filter.releaseVersion) continue;
      if (filter.moduleKey && moduleKey !== filter.moduleKey) continue;

      const evName = String(r.event_name) as '$rage_click' | '$dead_click';
      if (evName === '$rage_click') totalRage++;
      else totalDead++;

      const sessionId = String(r.session_id || '');
      const tabId = String(r.tab_id || 'default');
      const actor = String(r.resolved_actor_id || '');
      if (sessionId) allSessions.add(sessionId);

      const selector = props.target_selector || '(unknown)';
      const tag = props.target_tag || 'unknown';
      const key = `${evName}\0${moduleKey}\0${selector}`;
      const existing = hotspotMap.get(key);
      if (!existing) {
        const acc: HotspotAcc = {
          event_name: evName,
          target_selector: selector,
          target_tag: tag,
          module_key: moduleKey,
          count: 1,
          actors: new Set(actor ? [actor] : []),
          sessions: new Set(sessionId ? [sessionId] : []),
          brands: new Map(brand ? [[brand, 1]] : []),
          runtimeModes: new Map(runtimeMode ? [[runtimeMode, 1]] : []),
          sample_session_id: sessionId,
          sample_tab_id: tabId,
          sample_event_id: String(r.event_id || ''),
          sample_client_ts: Number(r.client_ts || 0),
          last_seen_at: String(r.event_time || ''),
        };
        hotspotMap.set(key, acc);
      } else {
        existing.count++;
        if (actor) existing.actors.add(actor);
        if (sessionId) existing.sessions.add(sessionId);
        if (brand) existing.brands.set(brand, (existing.brands.get(brand) ?? 0) + 1);
        if (runtimeMode)
          existing.runtimeModes.set(runtimeMode, (existing.runtimeModes.get(runtimeMode) ?? 0) + 1);
      }
    }

    const limit = Math.max(1, Math.min(100, filter.limit ?? 30));
    const sorted = Array.from(hotspotMap.values())
      .sort((a, b) => b.count - a.count || b.sessions.size - a.sessions.size)
      .slice(0, limit);

    const replayMap = this.getReplayStartMapForSessions(
      filter.projectId,
      sorted.map((s) => s.sample_session_id)
    );

    const hotspots: FrustrationHotspotRow[] = sorted.map((acc) => {
      const replayStart = replayMap.get(`${acc.sample_session_id}\0${acc.sample_tab_id}`) ?? 0;
      const offsetMs = computeReplaySeekOffsetMs({
        targetEventClientTs: acc.sample_client_ts,
        replayStartClientTs: replayStart,
      });
      return {
        event_name: acc.event_name,
        target_selector: acc.target_selector,
        target_tag: acc.target_tag,
        module_key: acc.module_key,
        count: acc.count,
        affected_actors: acc.actors.size,
        affected_sessions: acc.sessions.size,
        top_brands: Array.from(acc.brands.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([k]) => k),
        top_runtime_modes: Array.from(acc.runtimeModes.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([k]) => k),
        sample_session_id: acc.sample_session_id,
        sample_tab_id: acc.sample_tab_id,
        sample_event_id: acc.sample_event_id,
        sample_seek_replay_offset_ms: offsetMs,
        sample_has_replay: offsetMs >= 0,
        last_seen_at: acc.last_seen_at,
      };
    });

    return {
      project_id: filter.projectId,
      from_ts_ms: filter.fromTsMs,
      to_ts_ms: filter.toTsMs,
      total_rage_clicks: totalRage,
      total_dead_clicks: totalDead,
      affected_sessions: allSessions.size,
      hotspots,
    };
  }

  private mapUser(row: Record<string, unknown>): ConsoleUser {
    return {
      id: String(row.id),
      provider: String(row.provider),
      subject: String(row.subject),
      tenant_key: String(row.tenant_key),
      name: String(row.name),
      avatar_url: String(row.avatar_url ?? ''),
      role: String(row.role) as UserRole,
      enabled: Number(row.enabled) === 1,
      last_login_at: row.last_login_at ? String(row.last_login_at) : null,
      created_at: String(row.created_at),
    };
  }

  private mapApiToken(row: Record<string, unknown>): UserApiTokenRecord {
    let scopes: ApiTokenScope[] = ['read', 'write'];
    try {
      scopes = JSON.parse(String(row.scopes)) as ApiTokenScope[];
    } catch {
      scopes = ['read', 'write'];
    }
    let allowedIps: string[] = [];
    try {
      const parsed = JSON.parse(String(row.allowed_ips || '[]'));
      if (Array.isArray(parsed)) allowedIps = parsed.map(String);
    } catch {
      allowedIps = [];
    }
    let allowedProjectIds: string[] = [];
    try {
      const parsed = JSON.parse(String(row.allowed_project_ids || '[]'));
      if (Array.isArray(parsed)) allowedProjectIds = parsed.map(String);
    } catch {
      allowedProjectIds = [];
    }
    return {
      id: String(row.id),
      user_id: String(row.user_id),
      name: String(row.name),
      prefix: String(row.prefix),
      scopes,
      allowed_ips: allowedIps,
      allowed_project_ids: allowedProjectIds,
      last_used_ip: String(row.last_used_ip ?? ''),
      created_at: String(row.created_at),
      last_used_at: row.last_used_at ? String(row.last_used_at) : null,
      expires_at: row.expires_at ? String(row.expires_at) : null,
      revoked_at: row.revoked_at ? String(row.revoked_at) : null,
    };
  }

  private mapTimelineRow(r: Record<string, unknown>): TimelineEvent {
    const clientTs = Number(r.client_ts);
    const replayStartTs = Number(r.replay_start_ts ?? 0);
    return {
      project_id: String(r.project_id),
      event_time: String(r.event_time),
      event_time_ms: Number(r.event_time_ms),
      client_ts: clientTs,
      ingested_at: String(r.ingested_at),
      event_id: String(r.event_id),
      seq_id: Number(r.seq_id),
      event_type: String(r.event_type) as TimelineEvent['event_type'],
      event_name: String(r.event_name),
      session_id: String(r.session_id),
      tab_id: String(r.tab_id),
      anonymous_id: String(r.anonymous_id),
      user_id: String(r.user_id ?? ''),
      resolved_actor_id: String(r.resolved_actor_id),
      url: String(r.url ?? ''),
      url_path: String(r.url_path ?? '/'),
      referrer_domain: String(r.referrer_domain ?? ''),
      utm_source: String(r.utm_source ?? ''),
      utm_medium: String(r.utm_medium ?? ''),
      utm_campaign: String(r.utm_campaign ?? ''),
      country: String(r.country ?? ''),
      region: String(r.region ?? ''),
      device_type: String(r.device_type ?? ''),
      os_name: String(r.os_name ?? ''),
      browser_name: String(r.browser_name ?? ''),
      release_version: String(r.release_version ?? ''),
      active_duration_ms: Number(r.active_duration_ms ?? 0),
      max_scroll_pct: Number(r.max_scroll_pct ?? 0),
      http_status: Number(r.http_status ?? 0),
      net_duration_ms: Number(r.net_duration_ms ?? 0),
      trace_id: String(r.trace_id ?? ''),
      error_fingerprint: String(r.error_fingerprint ?? ''),
      error_message: String(r.error_message ?? ''),
      props_str: JSON.parse(String(r.props_str || '{}')) as Record<string, string>,
      props_num: JSON.parse(String(r.props_num || '{}')) as Record<string, number>,
      seek_replay_offset_ms: computeReplaySeekOffsetMs({
        targetEventClientTs: clientTs,
        replayStartClientTs: replayStartTs,
      }),
    };
  }

  // ==================== Cybersecurity Analytics & Control Plane ====================

  private querySecurityRows(
    projectId: string,
    fromTsMs: number,
    toTsMs: number,
    extraWhere = '',
    extraParams: Array<string | number> = []
  ): SecurityEventRow[] {
    const raw = this.db
      .prepare(
        `SELECT e.event_id, e.event_time, e.event_time_ms, e.client_ts, e.event_type, e.event_name,
                e.session_id, e.tab_id,
                COALESCE(NULLIF(e.user_id, ''), NULLIF(im.canonical_user_id, ''), e.anonymous_id) AS resolved_actor_id,
                e.url, e.url_path, e.country, e.device_type, e.browser_name, e.release_version,
                e.http_status, e.props_str, e.props_num
         FROM events e
         LEFT JOIN identity_mappings im
           ON im.project_id = e.project_id AND im.anonymous_id = e.anonymous_id
         WHERE e.project_id = ? AND e.event_type = '$security'
           AND e.event_time_ms >= ? AND e.event_time_ms <= ? ${extraWhere}
         ORDER BY e.event_time_ms DESC
         LIMIT 50000`
      )
      .all(projectId, fromTsMs, toTsMs, ...extraParams) as Array<Record<string, unknown>>;

    return raw.map((r) => ({
      event_id: String(r.event_id),
      event_time: String(r.event_time),
      event_time_ms: Number(r.event_time_ms),
      client_ts: Number(r.client_ts),
      event_type: String(r.event_type),
      event_name: String(r.event_name),
      session_id: String(r.session_id),
      tab_id: String(r.tab_id),
      resolved_actor_id: String(r.resolved_actor_id || ''),
      url: String(r.url || ''),
      url_path: String(r.url_path || '/'),
      country: String(r.country || ''),
      device_type: String(r.device_type || ''),
      browser_name: String(r.browser_name || ''),
      release_version: String(r.release_version || ''),
      http_status: Number(r.http_status || 0),
      props_str: JSON.parse(String(r.props_str || '{}')) as Record<string, string>,
      props_num: JSON.parse(String(r.props_num || '{}')) as Record<string, number>,
    }));
  }

  async getSecurityPostureReport(
    projectId: string,
    fromTsMs: number,
    toTsMs: number,
    allowedDomains: string[] = []
  ): Promise<SecurityPostureReport> {
    const rows = this.querySecurityRows(projectId, fromTsMs, toTsMs);
    return computeSecurityPostureFromRows({
      projectId,
      fromTsMs,
      toTsMs,
      rows,
      allowedDomains,
    });
  }

  async getSecurityIncidentsAggregates(
    filter: SecurityIncidentQueryFilter
  ): Promise<SecurityIncidentAggregateRow[]> {
    const rows = this.querySecurityRows(filter.projectId, filter.fromTsMs, filter.toTsMs);
    return computeSecurityIncidentAggregatesFromRows(rows);
  }

  async getSecurityIncidentDetailAnalytics(
    projectId: string,
    fingerprint: string,
    fromTsMs: number,
    toTsMs: number,
    sampleLimit = 20
  ): Promise<SecurityIncidentDetailAnalytics> {
    const allRows = this.querySecurityRows(projectId, fromTsMs, toTsMs);
    const matching = allRows.filter((r) => extractSecurityFieldsFromRow(r).fingerprint === fingerprint);
    const replayMap = this.getReplayStartMapForSessions(
      projectId,
      matching.map((m) => m.session_id)
    );
    return computeSecurityIncidentDetailFromRows({
      rows: matching,
      replayStartMap: replayMap,
      sampleLimit,
    });
  }

  async getActorRiskProfile(
    projectId: string,
    actorId: string,
    fromTsMs: number,
    toTsMs: number,
    policyMatches: SecurityPolicyListEntry[] = []
  ): Promise<SecurityActorRiskProfile> {
    const allSec = this.querySecurityRows(projectId, fromTsMs, toTsMs).filter(
      (r) => r.resolved_actor_id === actorId
    );
    const errRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM events e
         LEFT JOIN identity_mappings im
           ON im.project_id = e.project_id AND im.anonymous_id = e.anonymous_id
         WHERE e.project_id = ? AND e.event_type = '$network'
           AND e.event_time_ms >= ? AND e.event_time_ms <= ?
           AND e.http_status IN (401, 403, 404)
           AND COALESCE(NULLIF(e.user_id, ''), NULLIF(im.canonical_user_id, ''), e.anonymous_id) = ?`
      )
      .get(projectId, fromTsMs, toTsMs, actorId) as { cnt?: number } | undefined;

    const replayMap = this.getReplayStartMapForSessions(
      projectId,
      allSec.map((s) => s.session_id)
    );
    return computeActorRiskProfileFromRows({
      projectId,
      actorId,
      fromTsMs,
      toTsMs,
      securityRows: allSec,
      api4xx401403Count: Number(errRow?.cnt ?? 0),
      replayStartMap: replayMap,
      policyMatches,
    });
  }

  async getSecurityAutomationClusters(
    projectId: string,
    fromTsMs: number,
    toTsMs: number,
    limit = 20
  ): Promise<SecurityAutomationClustersReport> {
    // Stage 1: site-wide write/error API sessions (zero hardcoded business route keywords)
    const targetSessionRows = this.db
      .prepare(
        `SELECT session_id
         FROM events
         WHERE project_id = ? AND event_time_ms >= ? AND event_time_ms <= ?
           AND (
             (event_type = 'custom' AND event_name = '$api_action')
             OR (
               event_type = '$network'
               AND (
                 UPPER(COALESCE(json_extract(props_str, '$.method'), '')) IN ('POST', 'PUT', 'PATCH', 'DELETE')
                 OR http_status >= 400
               )
             )
           )
           AND COALESCE(NULLIF(json_extract(props_str, '$.api_route'), ''), json_extract(props_str, '$.api_path'), '') NOT IN ('', '/:other')
         GROUP BY session_id
         ORDER BY MAX(event_time_ms) DESC
         LIMIT 2000`
      )
      .all(projectId, fromTsMs, toTsMs) as Array<{ session_id: string }>;

    const targetIds = targetSessionRows.map((r) => String(r.session_id || '')).filter(Boolean);
    const epRawEvents: Array<Record<string, unknown>> = [];
    if (targetIds.length > 0) {
      // Chunk IN clause to stay well under SQLite variable limit
      for (let i = 0; i < targetIds.length; i += 400) {
        const chunk = targetIds.slice(i, i + 400);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT
              session_id, anonymous_id, user_id, event_type, event_name, url_path,
              browser_name, os_name, http_status, error_message, event_time_ms, props_str, props_num
             FROM events
             WHERE project_id = ? AND event_time_ms >= ? AND event_time_ms <= ?
               AND session_id IN (${placeholders})
             ORDER BY event_time_ms ASC`
          )
          .all(projectId, fromTsMs, toTsMs, ...chunk) as Array<Record<string, unknown>>;
        epRawEvents.push(...rows);
      }
    }

    const botRawEvents = this.db
      .prepare(
        `SELECT
          session_id, anonymous_id, event_type, event_name, url_path,
          browser_name, os_name, error_message, event_time_ms, props_str, props_num
         FROM events
         WHERE project_id = ? AND event_time_ms >= ? AND event_time_ms <= ?
           AND event_type = '$security' AND event_name = '$sec_bot_signal'
         ORDER BY event_time_ms DESC
         LIMIT 2000`
      )
      .all(projectId, fromTsMs, toTsMs) as Array<Record<string, unknown>>;

    const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

    interface EpAccum {
      session_id: string;
      anonymous_id: string;
      entry_path: string;
      target_api_route: string;
      target_api_method: string;
      browser_name: string;
      os_name: string;
      paths: Set<string>;
      identified: boolean;
      has_pageleave: boolean;
      pv_ms: number;
      action_ms: number;
      first_ms: number;
      last_ms: number;
      co_error: string;
      has_error: boolean;
    }

    const bySession = new Map<string, EpAccum>();
    const botSignalRows: BotSignalSessionRow[] = [];

    for (const r of botRawEvents) {
      const sid = String(r.session_id ?? '');
      const anon = String(r.anonymous_id ?? '');
      const urlPath = String(r.url_path ?? '/');
      const browser = String(r.browser_name ?? '');
      const os = String(r.os_name ?? '');
      const tsMs = Number(r.event_time_ms ?? 0);
      let propsStr: Record<string, string> = {};
      let propsNum: Record<string, number> = {};
      try {
        propsStr = JSON.parse(String(r.props_str || '{}')) as Record<string, string>;
      } catch {
        propsStr = {};
      }
      try {
        propsNum = JSON.parse(String(r.props_num || '{}')) as Record<string, number>;
      } catch {
        propsNum = {};
      }
      botSignalRows.push({
        session_id: sid,
        anonymous_id: anon,
        url_path: urlPath,
        api_route: String(propsStr.api_route || ''),
        anomaly_kind: String(propsStr.anomaly_kind || ''),
        browser_name: browser,
        os_name: os,
        signal_flags: String(propsStr.signal_flags || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        kinematics_score: Number(propsNum.bot_kinematics_score ?? 0),
        som_overlay_detected: propsStr.som_overlay_detected === 'true',
        page_depth: Number(propsNum.page_depth ?? 1),
        event_time_ms: tsMs,
      });
    }

    for (const r of epRawEvents) {
      const sid = String(r.session_id ?? '');
      const anon = String(r.anonymous_id ?? '');
      const userId = String(r.user_id ?? '');
      const evType = String(r.event_type ?? '');
      const evName = String(r.event_name ?? '');
      const urlPath = String(r.url_path ?? '/');
      const browser = String(r.browser_name ?? '');
      const os = String(r.os_name ?? '');
      const httpStatus = Number(r.http_status ?? 0);
      const errMsg = String(r.error_message ?? '');
      const tsMs = Number(r.event_time_ms ?? 0);

      let propsStr: Record<string, string> = {};
      try {
        propsStr = JSON.parse(String(r.props_str || '{}')) as Record<string, string>;
      } catch {
        propsStr = {};
      }

      let acc = bySession.get(sid);
      if (!acc) {
        acc = {
          session_id: sid,
          anonymous_id: anon,
          entry_path: urlPath,
          target_api_route: '',
          target_api_method: '',
          browser_name: browser,
          os_name: os,
          paths: new Set<string>(),
          identified: false,
          has_pageleave: false,
          pv_ms: 0,
          action_ms: 0,
          first_ms: tsMs,
          last_ms: tsMs,
          co_error: '',
          has_error: false,
        };
        bySession.set(sid, acc);
      }
      acc.paths.add(urlPath);
      if (tsMs < acc.first_ms) acc.first_ms = tsMs;
      if (tsMs > acc.last_ms) acc.last_ms = tsMs;
      if (evType === '$pageview' && acc.pv_ms === 0) acc.pv_ms = tsMs;
      if (evType === '$pageleave') acc.has_pageleave = true;
      if (evType === '$identify' || userId.length > 0) acc.identified = true;
      if (evType === '$error') {
        acc.has_error = true;
        if (errMsg && !acc.co_error) acc.co_error = errMsg;
      }

      const method = String(propsStr.method || '').toUpperCase();
      const isWriteOrErrApi =
        (evType === 'custom' && evName === '$api_action') ||
        (evType === '$network' && (WRITE_METHODS.has(method) || httpStatus >= 400));
      if (isWriteOrErrApi) {
        const route = (propsStr.api_route || propsStr.api_path || '').trim();
        if (route && route !== '/:other' && !acc.target_api_route) {
          acc.target_api_route = route;
          acc.target_api_method = method;
          acc.action_ms = tsMs;
        }
      }
    }

    const actionSessions: WriteActionSessionRow[] = [];
    for (const acc of bySession.values()) {
      if (!acc.target_api_route) continue;
      actionSessions.push({
        session_id: acc.session_id,
        anonymous_id: acc.anonymous_id,
        entry_path: acc.entry_path,
        target_api_route: acc.target_api_route,
        target_api_method: acc.target_api_method,
        browser_name: acc.browser_name,
        os_name: acc.os_name,
        uniq_paths: acc.paths.size,
        identified: acc.identified,
        has_pageleave: acc.has_pageleave,
        pv_to_action_s:
          acc.pv_ms > 0 && acc.action_ms >= acc.pv_ms
            ? Number(((acc.action_ms - acc.pv_ms) / 1000).toFixed(2))
            : null,
        post_action_exit_s:
          acc.action_ms > 0 && acc.last_ms >= acc.action_ms
            ? Number(((acc.last_ms - acc.action_ms) / 1000).toFixed(2))
            : null,
        co_occurring_error: acc.co_error,
        has_error: acc.has_error,
        first_seen_ms: acc.first_ms,
        last_seen_ms: acc.last_ms,
      });
    }

    return computeAutomationClustersFromData({
      projectId,
      fromTsMs,
      toTsMs,
      actionSessions,
      botSignalRows,
      limit,
    });
  }

  private mapSecurityConfig(row: Record<string, unknown>): ProjectSecurityConfig {
    const parseArr = (v: unknown, fb: string[] = []): string[] => {
      try {
        const parsed = JSON.parse(String(v || '[]'));
        return Array.isArray(parsed) ? parsed.map(String) : fb;
      } catch {
        return fb;
      }
    };
    let thresholds = { observe: 30, challenge: 60, block: 80 };
    try {
      const t = JSON.parse(String(row.risk_thresholds_json || '{}')) as Partial<typeof thresholds>;
      thresholds = {
        observe: Number(t.observe ?? 30),
        challenge: Number(t.challenge ?? 60),
        block: Number(t.block ?? 80),
      };
    } catch {
      // default
    }
    const secretHash = String(row.server_secret_key_hash ?? '');
    return {
      project_id: String(row.project_id),
      enabled: Number(row.enabled) === 1,
      collect_csp: Number(row.collect_csp) === 1,
      collect_dom_tamper: Number(row.collect_dom_tamper) === 1,
      collect_sri: Number(row.collect_sri) === 1,
      collect_phishing: Number(row.collect_phishing) === 1,
      collect_exfil: Number(row.collect_exfil) === 1,
      collect_bot_signals: Number(row.collect_bot_signals) === 1,
      replay_on_security: Number(row.replay_on_security) === 1,
      replay_min_severity: String(row.replay_min_severity || 'high') as SecuritySeverity,
      allowed_hosts: parseArr(row.allowed_hosts),
      allowed_script_domains: parseArr(row.allowed_script_domains),
      allowed_connect_domains: parseArr(row.allowed_connect_domains),
      allowed_frame_ancestors: parseArr(row.allowed_frame_ancestors),
      sensitive_routes: parseArr(row.sensitive_routes),
      risk_thresholds: thresholds,
      soar_webhook_url: String(row.soar_webhook_url ?? ''),
      ip_hash_salt_version: Number(row.ip_hash_salt_version ?? 1),
      has_server_secret_key: secretHash.length > 0,
      server_secret_key_prefix: String(row.server_secret_key_prefix ?? ''),
      updated_at: String(row.updated_at),
    };
  }

  async getProjectSecurityConfig(projectId: string): Promise<ProjectSecurityConfig | null> {
    const row = this.db
      .prepare('SELECT * FROM project_security_configs WHERE project_id = ?')
      .get(projectId) as Record<string, unknown> | undefined;
    return row ? this.mapSecurityConfig(row) : null;
  }

  async upsertProjectSecurityConfig(
    projectId: string,
    patch: ProjectSecurityConfigInput
  ): Promise<ProjectSecurityConfig> {
    const existing = (await this.getProjectSecurityConfig(projectId)) ?? buildDefaultProjectSecurityConfig(projectId);
    const prevSecret = this.db
      .prepare(
        'SELECT server_secret_key_hash, server_secret_key_prefix FROM project_security_configs WHERE project_id = ?'
      )
      .get(projectId) as { server_secret_key_hash?: string; server_secret_key_prefix?: string } | undefined;

    const merged: ProjectSecurityConfig = {
      ...existing,
      enabled: patch.enabled ?? existing.enabled,
      collect_csp: patch.collect_csp ?? existing.collect_csp,
      collect_dom_tamper: patch.collect_dom_tamper ?? existing.collect_dom_tamper,
      collect_sri: patch.collect_sri ?? existing.collect_sri,
      collect_phishing: patch.collect_phishing ?? existing.collect_phishing,
      collect_exfil: patch.collect_exfil ?? existing.collect_exfil,
      collect_bot_signals: patch.collect_bot_signals ?? existing.collect_bot_signals,
      replay_on_security: patch.replay_on_security ?? existing.replay_on_security,
      replay_min_severity: patch.replay_min_severity ?? existing.replay_min_severity,
      allowed_hosts: patch.allowed_hosts ?? existing.allowed_hosts,
      allowed_script_domains: patch.allowed_script_domains ?? existing.allowed_script_domains,
      allowed_connect_domains: patch.allowed_connect_domains ?? existing.allowed_connect_domains,
      allowed_frame_ancestors: patch.allowed_frame_ancestors ?? existing.allowed_frame_ancestors,
      sensitive_routes: patch.sensitive_routes ?? existing.sensitive_routes,
      risk_thresholds: {
        observe: patch.risk_thresholds?.observe ?? existing.risk_thresholds.observe,
        challenge: patch.risk_thresholds?.challenge ?? existing.risk_thresholds.challenge,
        block: patch.risk_thresholds?.block ?? existing.risk_thresholds.block,
      },
      soar_webhook_url: patch.soar_webhook_url !== undefined ? patch.soar_webhook_url : existing.soar_webhook_url,
      updated_at: new Date().toISOString(),
    };

    this.db
      .prepare(
        `INSERT INTO project_security_configs (
          project_id, enabled, collect_csp, collect_dom_tamper, collect_sri,
          collect_phishing, collect_exfil, collect_bot_signals, replay_on_security,
          replay_min_severity, allowed_hosts, allowed_script_domains, allowed_connect_domains,
          allowed_frame_ancestors, sensitive_routes, risk_thresholds_json, soar_webhook_url,
          ip_hash_salt_version, server_secret_key_hash, server_secret_key_prefix, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET
          enabled = excluded.enabled,
          collect_csp = excluded.collect_csp,
          collect_dom_tamper = excluded.collect_dom_tamper,
          collect_sri = excluded.collect_sri,
          collect_phishing = excluded.collect_phishing,
          collect_exfil = excluded.collect_exfil,
          collect_bot_signals = excluded.collect_bot_signals,
          replay_on_security = excluded.replay_on_security,
          replay_min_severity = excluded.replay_min_severity,
          allowed_hosts = excluded.allowed_hosts,
          allowed_script_domains = excluded.allowed_script_domains,
          allowed_connect_domains = excluded.allowed_connect_domains,
          allowed_frame_ancestors = excluded.allowed_frame_ancestors,
          sensitive_routes = excluded.sensitive_routes,
          risk_thresholds_json = excluded.risk_thresholds_json,
          soar_webhook_url = excluded.soar_webhook_url,
          updated_at = excluded.updated_at`
      )
      .run(
        projectId,
        merged.enabled ? 1 : 0,
        merged.collect_csp ? 1 : 0,
        merged.collect_dom_tamper ? 1 : 0,
        merged.collect_sri ? 1 : 0,
        merged.collect_phishing ? 1 : 0,
        merged.collect_exfil ? 1 : 0,
        merged.collect_bot_signals ? 1 : 0,
        merged.replay_on_security ? 1 : 0,
        merged.replay_min_severity,
        JSON.stringify(merged.allowed_hosts),
        JSON.stringify(merged.allowed_script_domains),
        JSON.stringify(merged.allowed_connect_domains),
        JSON.stringify(merged.allowed_frame_ancestors),
        JSON.stringify(merged.sensitive_routes),
        JSON.stringify(merged.risk_thresholds),
        merged.soar_webhook_url,
        merged.ip_hash_salt_version,
        prevSecret?.server_secret_key_hash ?? '',
        prevSecret?.server_secret_key_prefix ?? '',
        merged.updated_at
      );

    return (await this.getProjectSecurityConfig(projectId))!;
  }

  async rotateProjectSecretKey(
    projectId: string
  ): Promise<{ secret_key: string; prefix: string; config: ProjectSecurityConfig } | null> {
    const project = await this.getProjectById(projectId);
    if (!project) return null;
    await this.upsertProjectSecurityConfig(projectId, {});
    const envPrefix = project.environment === 'prod' ? 'sk_live_' : 'sk_test_';
    const secretKey = `${envPrefix}${crypto.randomBytes(24).toString('hex')}`;
    const digest = crypto.createHash('sha256').update(secretKey).digest('hex');
    const prefix = `${secretKey.slice(0, 14)}...`;
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE project_security_configs
         SET server_secret_key_hash = ?, server_secret_key_prefix = ?, updated_at = ?
         WHERE project_id = ?`
      )
      .run(digest, prefix, nowIso, projectId);
    const config = (await this.getProjectSecurityConfig(projectId))!;
    return { secret_key: secretKey, prefix, config };
  }

  async verifyProjectSecretKey(secretKey: string): Promise<ProjectConfig | null> {
    const trimmed = (secretKey || '').trim();
    if (!trimmed) return null;
    const digest = crypto.createHash('sha256').update(trimmed).digest('hex');
    const row = this.db
      .prepare('SELECT project_id FROM project_security_configs WHERE server_secret_key_hash = ? LIMIT 1')
      .get(digest) as { project_id?: string } | undefined;
    if (!row?.project_id) return null;
    return this.getProjectById(row.project_id);
  }

  private mapSecurityRule(row: Record<string, unknown>): SecurityRiskRuleRecord {
    let filterJson: Record<string, string> = {};
    try {
      filterJson = JSON.parse(String(row.filter_json || '{}')) as Record<string, string>;
    } catch {
      filterJson = {};
    }
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      name: String(row.name),
      rule_type: String(row.rule_type) as SecurityRuleType,
      enabled: Number(row.enabled) === 1,
      mode: String(row.mode || 'dry_run') as SecurityRuleMode,
      window_seconds: Number(row.window_seconds ?? 300),
      threshold_count: Number(row.threshold_count ?? 10),
      distinct_threshold: Number(row.distinct_threshold ?? 1),
      score_weight: Number(row.score_weight ?? 60),
      action: String(row.action || 'observe') as SecurityRiskAction,
      cooldown_minutes: Number(row.cooldown_minutes ?? 15),
      filter_json: filterJson,
      last_triggered_at: row.last_triggered_at ? String(row.last_triggered_at) : null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  async listSecurityRiskRules(projectId: string): Promise<SecurityRiskRuleRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM security_risk_rules WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSecurityRule(r));
  }

  async createSecurityRiskRule(
    projectId: string,
    input: SecurityRiskRuleInput
  ): Promise<SecurityRiskRuleRecord> {
    const id = `srule_${crypto.randomBytes(8).toString('hex')}`;
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO security_risk_rules (
          id, project_id, name, rule_type, enabled, mode, window_seconds,
          threshold_count, distinct_threshold, score_weight, action,
          cooldown_minutes, filter_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        projectId,
        input.name.slice(0, 128),
        input.rule_type,
        input.enabled === false ? 0 : 1,
        input.mode ?? 'dry_run',
        input.window_seconds ?? 300,
        input.threshold_count ?? 10,
        input.distinct_threshold ?? 1,
        input.score_weight ?? 60,
        input.action ?? 'observe',
        input.cooldown_minutes ?? 15,
        JSON.stringify(input.filter_json ?? {}),
        nowIso,
        nowIso
      );
    const row = this.db.prepare('SELECT * FROM security_risk_rules WHERE id = ?').get(id) as Record<
      string,
      unknown
    >;
    return this.mapSecurityRule(row);
  }

  async updateSecurityRiskRule(
    projectId: string,
    ruleId: string,
    patch: Partial<SecurityRiskRuleInput>
  ): Promise<SecurityRiskRuleRecord | null> {
    const existingRow = this.db
      .prepare('SELECT * FROM security_risk_rules WHERE project_id = ? AND id = ?')
      .get(projectId, ruleId) as Record<string, unknown> | undefined;
    if (!existingRow) return null;
    const existing = this.mapSecurityRule(existingRow);
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE security_risk_rules SET
          name = ?, rule_type = ?, enabled = ?, mode = ?, window_seconds = ?,
          threshold_count = ?, distinct_threshold = ?, score_weight = ?, action = ?,
          cooldown_minutes = ?, filter_json = ?, updated_at = ?
         WHERE project_id = ? AND id = ?`
      )
      .run(
        (patch.name ?? existing.name).slice(0, 128),
        patch.rule_type ?? existing.rule_type,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        patch.mode ?? existing.mode,
        patch.window_seconds ?? existing.window_seconds,
        patch.threshold_count ?? existing.threshold_count,
        patch.distinct_threshold ?? existing.distinct_threshold,
        patch.score_weight ?? existing.score_weight,
        patch.action ?? existing.action,
        patch.cooldown_minutes ?? existing.cooldown_minutes,
        JSON.stringify(patch.filter_json ?? existing.filter_json),
        nowIso,
        projectId,
        ruleId
      );
    const updated = this.db
      .prepare('SELECT * FROM security_risk_rules WHERE project_id = ? AND id = ?')
      .get(projectId, ruleId) as Record<string, unknown>;
    return this.mapSecurityRule(updated);
  }

  async deleteSecurityRiskRule(projectId: string, ruleId: string): Promise<boolean> {
    const res = this.db
      .prepare('DELETE FROM security_risk_rules WHERE project_id = ? AND id = ?')
      .run(projectId, ruleId);
    return Number(res.changes) > 0;
  }

  private mapSecurityIncident(row: Record<string, unknown>): SecurityIncidentRecord {
    return {
      project_id: String(row.project_id),
      fingerprint: String(row.fingerprint),
      title: String(row.title ?? ''),
      category: String(row.category || 'api_abuse') as SecurityCategory,
      event_name: String(row.event_name || '$sec_access_anomaly'),
      severity: String(row.severity || 'medium') as SecuritySeverity,
      trust_tier: String(row.trust_tier || 'client_advisory') as SecurityTrustTier,
      status: String(row.status || 'open') as SecurityIncidentStatus,
      max_risk_score: Number(row.max_risk_score ?? 0),
      target_host: String(row.target_host ?? ''),
      api_route: String(row.api_route ?? ''),
      assignee_user_id: String(row.assignee_user_id ?? ''),
      assignee_name: String(row.assignee_name ?? ''),
      first_seen_at: String(row.first_seen_at),
      last_seen_at: String(row.last_seen_at),
      sample_session_id: String(row.sample_session_id ?? ''),
      sample_event_id: String(row.sample_event_id ?? ''),
      note: String(row.note ?? ''),
      updated_at: String(row.updated_at),
    };
  }

  async upsertSecurityIncidents(items: SecurityIncidentUpsertInput[]): Promise<void> {
    if (items.length === 0) return;
    const nowIso = new Date().toISOString();
    const selectStmt = this.db.prepare(
      'SELECT * FROM security_incidents WHERE project_id = ? AND fingerprint = ?'
    );
    const insertStmt = this.db.prepare(
      `INSERT INTO security_incidents (
        project_id, fingerprint, title, category, event_name, severity, trust_tier,
        status, max_risk_score, target_host, api_route, first_seen_at, last_seen_at,
        sample_session_id, sample_event_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const updateStmt = this.db.prepare(
      `UPDATE security_incidents SET
        title = ?, severity = ?, trust_tier = ?, max_risk_score = ?,
        last_seen_at = ?, sample_session_id = ?, sample_event_id = ?, updated_at = ?
       WHERE project_id = ? AND fingerprint = ?`
    );

    for (const item of items) {
      const existing = selectStmt.get(item.project_id, item.fingerprint) as
        | Record<string, unknown>
        | undefined;
      if (!existing) {
        insertStmt.run(
          item.project_id,
          item.fingerprint,
          item.title.slice(0, 256),
          item.category,
          item.event_name.slice(0, 64),
          item.severity,
          item.trust_tier,
          item.max_risk_score,
          item.target_host.slice(0, 256),
          item.api_route.slice(0, 256),
          item.event_time,
          item.event_time,
          item.session_id.slice(0, 128),
          item.event_id.slice(0, 128),
          nowIso
        );
      } else {
        const curSev = String(existing.severity || 'medium') as SecuritySeverity;
        const nextSev =
          SECURITY_SEVERITY_RANK[item.severity] > SECURITY_SEVERITY_RANK[curSev]
            ? item.severity
            : curSev;
        const curTrust = String(existing.trust_tier || 'client_advisory') as SecurityTrustTier;
        const nextTrust =
          item.trust_tier === 'server_verified'
            ? 'server_verified'
            : item.trust_tier === 'edge_observed' && curTrust === 'client_advisory'
              ? 'edge_observed'
              : curTrust;
        const nextScore = Math.max(Number(existing.max_risk_score ?? 0), item.max_risk_score);
        const lastSeen =
          item.event_time > String(existing.last_seen_at || '')
            ? item.event_time
            : String(existing.last_seen_at);
        updateStmt.run(
          item.title.slice(0, 256) || String(existing.title),
          nextSev,
          nextTrust,
          nextScore,
          lastSeen,
          item.session_id || String(existing.sample_session_id || ''),
          item.event_id || String(existing.sample_event_id || ''),
          nowIso,
          item.project_id,
          item.fingerprint
        );
      }
    }
  }

  async listSecurityIncidentsMeta(
    projectId: string,
    fingerprints?: string[]
  ): Promise<SecurityIncidentRecord[]> {
    if (fingerprints && fingerprints.length === 0) return [];
    if (fingerprints && fingerprints.length > 0) {
      const placeholders = fingerprints.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT si.*, COALESCE(u.name, '') AS assignee_name
           FROM security_incidents si
           LEFT JOIN users u ON u.id = si.assignee_user_id
           WHERE si.project_id = ? AND si.fingerprint IN (${placeholders})`
        )
        .all(projectId, ...fingerprints) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapSecurityIncident(r));
    }
    const rows = this.db
      .prepare(
        `SELECT si.*, COALESCE(u.name, '') AS assignee_name
         FROM security_incidents si
         LEFT JOIN users u ON u.id = si.assignee_user_id
         WHERE si.project_id = ?
         ORDER BY si.last_seen_at DESC
         LIMIT 500`
      )
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSecurityIncident(r));
  }

  async getSecurityIncidentMeta(
    projectId: string,
    fingerprint: string
  ): Promise<SecurityIncidentRecord | null> {
    const row = this.db
      .prepare(
        `SELECT si.*, COALESCE(u.name, '') AS assignee_name
         FROM security_incidents si
         LEFT JOIN users u ON u.id = si.assignee_user_id
         WHERE si.project_id = ? AND si.fingerprint = ?`
      )
      .get(projectId, fingerprint) as Record<string, unknown> | undefined;
    return row ? this.mapSecurityIncident(row) : null;
  }

  async updateSecurityIncident(
    projectId: string,
    fingerprint: string,
    patch: SecurityIncidentUpdateInput
  ): Promise<SecurityIncidentRecord | null> {
    const existing = await this.getSecurityIncidentMeta(projectId, fingerprint);
    const nowIso = new Date().toISOString();
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO security_incidents (
            project_id, fingerprint, title, category, event_name, severity, trust_tier,
            status, max_risk_score, assignee_user_id, first_seen_at, last_seen_at, note, updated_at
          ) VALUES (?, ?, ?, 'api_abuse', '$sec_access_anomaly', ?, 'client_advisory', ?, 0, ?, ?, ?, ?, ?)`
        )
        .run(
          projectId,
          fingerprint,
          fingerprint,
          patch.severity ?? 'medium',
          patch.status ?? 'open',
          patch.assignee_user_id ?? '',
          nowIso,
          nowIso,
          (patch.note ?? '').slice(0, 4000),
          nowIso
        );
      return this.getSecurityIncidentMeta(projectId, fingerprint);
    }
    this.db
      .prepare(
        `UPDATE security_incidents SET
          status = ?, severity = ?, assignee_user_id = ?, note = ?, updated_at = ?
         WHERE project_id = ? AND fingerprint = ?`
      )
      .run(
        patch.status ?? existing.status,
        patch.severity ?? existing.severity,
        patch.assignee_user_id !== undefined ? (patch.assignee_user_id ?? '') : existing.assignee_user_id,
        patch.note !== undefined ? patch.note.slice(0, 4000) : existing.note,
        nowIso,
        projectId,
        fingerprint
      );
    return this.getSecurityIncidentMeta(projectId, fingerprint);
  }

  private mapPolicyListEntry(row: Record<string, unknown>): SecurityPolicyListEntry {
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      list_type: String(row.list_type) as SecurityPolicyListType,
      entity_type: String(row.entity_type) as SecurityPolicyEntityType,
      entity_value: String(row.entity_value),
      reason: String(row.reason ?? ''),
      source: String(row.source ?? 'manual'),
      expires_at: row.expires_at ? String(row.expires_at) : null,
      created_by: String(row.created_by ?? ''),
      created_at: String(row.created_at),
    };
  }

  async listSecurityPolicyList(projectId: string): Promise<SecurityPolicyListEntry[]> {
    const rows = this.db
      .prepare('SELECT * FROM security_policy_lists WHERE project_id = ? ORDER BY created_at DESC LIMIT 1000')
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPolicyListEntry(r));
  }

  async addSecurityPolicyEntry(
    projectId: string,
    input: SecurityPolicyListInput,
    createdBy: string
  ): Promise<SecurityPolicyListEntry> {
    const id = `spl_${crypto.randomBytes(8).toString('hex')}`;
    const nowIso = new Date().toISOString();
    const val = input.entity_value.trim();
    this.db
      .prepare(
        `INSERT INTO security_policy_lists (
          id, project_id, list_type, entity_type, entity_value, reason, source, expires_at, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, list_type, entity_type, entity_value) DO UPDATE SET
          reason = excluded.reason,
          source = excluded.source,
          expires_at = excluded.expires_at,
          created_by = excluded.created_by`
      )
      .run(
        id,
        projectId,
        input.list_type,
        input.entity_type,
        val,
        (input.reason ?? '').slice(0, 512),
        (input.source ?? 'manual').slice(0, 64),
        input.expires_at ?? null,
        createdBy.slice(0, 128),
        nowIso
      );
    const row = this.db
      .prepare(
        `SELECT * FROM security_policy_lists
         WHERE project_id = ? AND list_type = ? AND entity_type = ? AND entity_value = ?`
      )
      .get(projectId, input.list_type, input.entity_type, val) as Record<string, unknown>;
    return this.mapPolicyListEntry(row);
  }

  async deleteSecurityPolicyEntry(projectId: string, entryId: string): Promise<boolean> {
    const res = this.db
      .prepare('DELETE FROM security_policy_lists WHERE project_id = ? AND id = ?')
      .run(projectId, entryId);
    return Number(res.changes) > 0;
  }

  async matchSecurityPolicyEntries(
    projectId: string,
    entityType: SecurityPolicyEntityType,
    entityValue: string
  ): Promise<SecurityPolicyListEntry[]> {
    const nowIso = new Date().toISOString();
    const rows = this.db
      .prepare(
        `SELECT * FROM security_policy_lists
         WHERE project_id = ? AND entity_type = ? AND lower(entity_value) = lower(?)
           AND (expires_at IS NULL OR expires_at > ?)`
      )
      .all(projectId, entityType, entityValue.trim(), nowIso) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPolicyListEntry(r));
  }

  async recordSecurityEnforcementLog(
    input: CreateSecurityEnforcementLogInput
  ): Promise<SecurityEnforcementLogRecord> {
    const id = input.id ?? `senf_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = input.created_at ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO security_enforcement_logs (
          id, project_id, event_id, session_id, actor_id, ip_hash, rule_id, rule_type,
          action, dry_run, risk_score, reasons_json, webhook_delivered, webhook_error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.project_id,
        (input.event_id ?? '').slice(0, 128),
        (input.session_id ?? '').slice(0, 128),
        (input.actor_id ?? '').slice(0, 128),
        (input.ip_hash ?? '').slice(0, 64),
        (input.rule_id ?? '').slice(0, 64),
        (input.rule_type ?? '').slice(0, 48),
        input.action,
        input.dry_run ? 1 : 0,
        input.risk_score,
        JSON.stringify(input.reasons ?? []),
        input.webhook_delivered ? 1 : 0,
        (input.webhook_error ?? '').slice(0, 512),
        createdAt
      );
    return {
      id,
      project_id: input.project_id,
      event_id: input.event_id ?? '',
      session_id: input.session_id ?? '',
      actor_id: input.actor_id ?? '',
      ip_hash: input.ip_hash ?? '',
      rule_id: input.rule_id ?? '',
      rule_type: input.rule_type ?? '',
      action: input.action,
      dry_run: input.dry_run,
      risk_score: input.risk_score,
      reasons: input.reasons ?? [],
      webhook_delivered: Boolean(input.webhook_delivered),
      webhook_error: input.webhook_error ?? '',
      created_at: createdAt,
    };
  }

  async listSecurityEnforcementLogs(
    projectId: string,
    limit = 100
  ): Promise<SecurityEnforcementLogRecord[]> {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = this.db
      .prepare(
        'SELECT * FROM security_enforcement_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?'
      )
      .all(projectId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      let reasons: string[] = [];
      try {
        reasons = JSON.parse(String(r.reasons_json || '[]')) as string[];
      } catch {
        reasons = [];
      }
      return {
        id: String(r.id),
        project_id: String(r.project_id),
        event_id: String(r.event_id ?? ''),
        session_id: String(r.session_id ?? ''),
        actor_id: String(r.actor_id ?? ''),
        ip_hash: String(r.ip_hash ?? ''),
        rule_id: String(r.rule_id ?? ''),
        rule_type: String(r.rule_type ?? ''),
        action: String(r.action || 'observe') as SecurityRiskAction,
        dry_run: Number(r.dry_run) === 1,
        risk_score: Number(r.risk_score ?? 0),
        reasons,
        webhook_delivered: Number(r.webhook_delivered) === 1,
        webhook_error: String(r.webhook_error ?? ''),
        created_at: String(r.created_at),
      };
    });
  }

  async recordControlPlaneAuditLog(
    input: CreateControlPlaneAuditLogInput
  ): Promise<ControlPlaneAuditLogRecord> {
    const id = input.id ?? `aud_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = input.created_at ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO control_plane_audit_logs (
          id, project_id, actor_user_id, actor_name, action, resource_type, resource_id, detail_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        (input.project_id ?? '').slice(0, 64),
        (input.actor_user_id ?? '').slice(0, 64),
        (input.actor_name ?? '').slice(0, 128),
        input.action.slice(0, 64),
        input.resource_type.slice(0, 64),
        (input.resource_id ?? '').slice(0, 128),
        JSON.stringify(input.detail_json ?? {}),
        createdAt
      );
    return {
      id,
      project_id: input.project_id ?? '',
      actor_user_id: input.actor_user_id,
      actor_name: input.actor_name,
      action: input.action,
      resource_type: input.resource_type,
      resource_id: input.resource_id,
      detail_json: input.detail_json ?? {},
      created_at: createdAt,
    };
  }

  async listControlPlaneAuditLogs(
    projectId?: string,
    limit = 100
  ): Promise<ControlPlaneAuditLogRecord[]> {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = projectId
      ? (this.db
          .prepare(
            'SELECT * FROM control_plane_audit_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?'
          )
          .all(projectId, safeLimit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM control_plane_audit_logs ORDER BY created_at DESC LIMIT ?')
          .all(safeLimit) as Array<Record<string, unknown>>);

    return rows.map((r) => {
      let detail: Record<string, unknown> = {};
      try {
        detail = JSON.parse(String(r.detail_json || '{}')) as Record<string, unknown>;
      } catch {
        detail = {};
      }
      return {
        id: String(r.id),
        project_id: String(r.project_id ?? ''),
        actor_user_id: String(r.actor_user_id ?? ''),
        actor_name: String(r.actor_name ?? ''),
        action: String(r.action),
        resource_type: String(r.resource_type),
        resource_id: String(r.resource_id ?? ''),
        detail_json: detail,
        created_at: String(r.created_at),
      };
    });
  }

  async recordAccessAuditLog(input: CreateAccessAuditLogInput): Promise<AccessAuditLogRecord> {
    const id = input.id ?? `aaud_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = input.created_at ?? new Date().toISOString();
    const record: AccessAuditLogRecord = {
      id,
      project_id: (input.project_id ?? '').slice(0, 64),
      actor_user_id: (input.actor_user_id ?? '').slice(0, 64),
      actor_name: (input.actor_name ?? '').slice(0, 128),
      actor_role: (input.actor_role ?? '').slice(0, 16),
      auth_method: (input.auth_method ?? '').slice(0, 24),
      token_id: (input.token_id ?? '').slice(0, 64),
      token_name: (input.token_name ?? '').slice(0, 128),
      token_prefix: (input.token_prefix ?? '').slice(0, 32),
      client_ip: (input.client_ip ?? '').slice(0, 64),
      user_agent: (input.user_agent ?? '').slice(0, 256),
      channel: input.channel,
      action: input.action.slice(0, 128),
      method: (input.method ?? '').slice(0, 16),
      route: (input.route ?? '').slice(0, 128),
      status_code: Number.isFinite(input.status_code) ? Math.floor(Number(input.status_code)) : 200,
      outcome: input.outcome ?? 'allowed',
      deny_reason: (input.deny_reason ?? '').slice(0, 128),
      duration_ms: Number.isFinite(input.duration_ms)
        ? Math.max(0, Math.round(Number(input.duration_ms)))
        : 0,
      detail_json: input.detail_json ?? {},
      created_at: createdAt,
    };
    this.db
      .prepare(
        `INSERT INTO access_audit_logs (
          id, project_id, actor_user_id, actor_name, actor_role, auth_method,
          token_id, token_name, token_prefix, client_ip, user_agent,
          channel, action, method, route, status_code, outcome, deny_reason,
          duration_ms, detail_json, created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        record.id,
        record.project_id,
        record.actor_user_id,
        record.actor_name,
        record.actor_role,
        record.auth_method,
        record.token_id,
        record.token_name,
        record.token_prefix,
        record.client_ip,
        record.user_agent,
        record.channel,
        record.action,
        record.method,
        record.route,
        record.status_code,
        record.outcome,
        record.deny_reason,
        record.duration_ms,
        JSON.stringify(record.detail_json),
        record.created_at
      );
    return record;
  }

  async listAccessAuditLogs(filter: AccessAuditQueryFilter): Promise<AccessAuditLogRecord[]> {
    const safeLimit = Math.max(1, Math.min(20_000, filter.limit ?? 200));
    const where: string[] = ['created_at >= ?', 'created_at <= ?'];
    const params: Array<string | number> = [filter.fromIso, filter.toIso];

    if (filter.projectId) {
      where.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.channel) {
      where.push('channel = ?');
      params.push(filter.channel);
    }
    if (filter.outcome) {
      where.push('outcome = ?');
      params.push(filter.outcome);
    }
    if (filter.clientIp) {
      where.push('LOWER(client_ip) LIKE ?');
      params.push(`%${filter.clientIp.trim().toLowerCase()}%`);
    }
    if (filter.actorUserId) {
      where.push('actor_user_id = ?');
      params.push(filter.actorUserId);
    }
    if (filter.tokenId) {
      where.push('token_id = ?');
      params.push(filter.tokenId);
    }
    params.push(safeLimit);

    const rows = this.db
      .prepare(
        `SELECT * FROM access_audit_logs
         WHERE ${where.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      let detail: Record<string, unknown> = {};
      try {
        detail = JSON.parse(String(r.detail_json || '{}')) as Record<string, unknown>;
      } catch {
        detail = {};
      }
      return {
        id: String(r.id),
        project_id: String(r.project_id ?? ''),
        actor_user_id: String(r.actor_user_id ?? ''),
        actor_name: String(r.actor_name ?? ''),
        actor_role: String(r.actor_role ?? ''),
        auth_method: String(r.auth_method ?? ''),
        token_id: String(r.token_id ?? ''),
        token_name: String(r.token_name ?? ''),
        token_prefix: String(r.token_prefix ?? ''),
        client_ip: String(r.client_ip ?? ''),
        user_agent: String(r.user_agent ?? ''),
        channel: String(r.channel) as AccessAuditChannel,
        action: String(r.action ?? ''),
        method: String(r.method ?? ''),
        route: String(r.route ?? ''),
        status_code: Number(r.status_code ?? 200),
        outcome: String(r.outcome ?? 'allowed') as AccessAuditOutcome,
        deny_reason: String(r.deny_reason ?? ''),
        duration_ms: Number(r.duration_ms ?? 0),
        detail_json: detail,
        created_at: String(r.created_at),
      };
    });
  }

  private mapSecurityAgentInvestigation(
    row: Record<string, unknown>
  ): SecurityAgentInvestigationRecord {
    const parseStrArr = (raw: unknown): string[] => {
      try {
        const parsed = JSON.parse(String(raw || '[]'));
        return Array.isArray(parsed) ? parsed.map(String) : [];
      } catch {
        return [];
      }
    };
    const parseTrace = (raw: unknown): SecurityAgentToolTraceStep[] => {
      try {
        const parsed = JSON.parse(String(raw || '[]'));
        if (!Array.isArray(parsed)) return [];
        return parsed
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
          .map((x) => ({
            tool: String(x.tool ?? ''),
            args_summary: String(x.args_summary ?? ''),
            duration_ms: Number(x.duration_ms ?? 0),
            ok: Boolean(x.ok),
            result_summary: String(x.result_summary ?? ''),
          }));
      } catch {
        return [];
      }
    };
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      cluster_id: String(row.cluster_id),
      cluster_fingerprint: String(row.cluster_fingerprint ?? ''),
      trigger_source: String(row.trigger_source || 'manual') as SecurityAgentTriggerSource,
      status: String(row.status || 'completed') as SecurityAgentInvestigationStatus,
      verdict: String(row.verdict || 'inconclusive') as SecurityAgentVerdict,
      threat_label: String(row.threat_label ?? ''),
      confidence: Number(row.confidence ?? 0),
      what_script_is_doing: String(row.what_script_is_doing ?? ''),
      evidence_chain: parseStrArr(row.evidence_chain_json),
      ruled_out_hypotheses: parseStrArr(row.ruled_out_json),
      recommended_actions: parseStrArr(row.actions_json),
      tool_trace: parseTrace(row.tool_trace_json),
      model_name: String(row.model_name ?? ''),
      prompt_tokens: Number(row.prompt_tokens ?? 0),
      completion_tokens: Number(row.completion_tokens ?? 0),
      error_message: String(row.error_message ?? ''),
      created_by: String(row.created_by ?? ''),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  async upsertSecurityAgentInvestigation(
    projectId: string,
    clusterId: string,
    input: SecurityAgentInvestigationInput & { id?: string }
  ): Promise<SecurityAgentInvestigationRecord> {
    const id = input.id ?? `sinv_${crypto.randomBytes(8).toString('hex')}`;
    const nowIso = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT id, created_at FROM security_agent_investigations WHERE id = ?')
      .get(id) as { id?: string; created_at?: string } | undefined;

    if (existing?.id) {
      this.db
        .prepare(
          `UPDATE security_agent_investigations SET
            cluster_fingerprint = ?, status = ?, verdict = ?, threat_label = ?,
            confidence = ?, what_script_is_doing = ?, evidence_chain_json = ?,
            ruled_out_json = ?, actions_json = ?, tool_trace_json = ?,
            model_name = ?, prompt_tokens = ?, completion_tokens = ?,
            error_message = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          (input.cluster_fingerprint ?? '').slice(0, 128),
          input.status ?? 'completed',
          input.verdict,
          (input.threat_label ?? '').slice(0, 160),
          Math.max(0, Math.min(100, Number(input.confidence ?? 0))),
          (input.what_script_is_doing ?? '').slice(0, 4000),
          JSON.stringify((input.evidence_chain ?? []).slice(0, 20)),
          JSON.stringify((input.ruled_out_hypotheses ?? []).slice(0, 15)),
          JSON.stringify((input.recommended_actions ?? []).slice(0, 15)),
          JSON.stringify((input.tool_trace ?? []).slice(0, 30)),
          (input.model_name ?? '').slice(0, 128),
          Math.max(0, Math.trunc(Number(input.prompt_tokens ?? 0))),
          Math.max(0, Math.trunc(Number(input.completion_tokens ?? 0))),
          (input.error_message ?? '').slice(0, 1000),
          nowIso,
          id
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO security_agent_investigations (
            id, project_id, cluster_id, cluster_fingerprint, trigger_source, status,
            verdict, threat_label, confidence, what_script_is_doing,
            evidence_chain_json, ruled_out_json, actions_json, tool_trace_json,
            model_name, prompt_tokens, completion_tokens, error_message, created_by,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          projectId,
          clusterId.slice(0, 128),
          (input.cluster_fingerprint ?? '').slice(0, 128),
          input.trigger_source ?? 'manual',
          input.status ?? 'completed',
          input.verdict,
          (input.threat_label ?? '').slice(0, 160),
          Math.max(0, Math.min(100, Number(input.confidence ?? 0))),
          (input.what_script_is_doing ?? '').slice(0, 4000),
          JSON.stringify((input.evidence_chain ?? []).slice(0, 20)),
          JSON.stringify((input.ruled_out_hypotheses ?? []).slice(0, 15)),
          JSON.stringify((input.recommended_actions ?? []).slice(0, 15)),
          JSON.stringify((input.tool_trace ?? []).slice(0, 30)),
          (input.model_name ?? '').slice(0, 128),
          Math.max(0, Math.trunc(Number(input.prompt_tokens ?? 0))),
          Math.max(0, Math.trunc(Number(input.completion_tokens ?? 0))),
          (input.error_message ?? '').slice(0, 1000),
          (input.created_by ?? '').slice(0, 128),
          nowIso,
          nowIso
        );
    }
    const row = this.db
      .prepare('SELECT * FROM security_agent_investigations WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return this.mapSecurityAgentInvestigation(row);
  }

  async getLatestSecurityAgentInvestigation(
    projectId: string,
    clusterId: string
  ): Promise<SecurityAgentInvestigationRecord | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM security_agent_investigations
         WHERE project_id = ? AND cluster_id = ?
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(projectId, clusterId) as Record<string, unknown> | undefined;
    return row ? this.mapSecurityAgentInvestigation(row) : null;
  }

  async listSecurityAgentInvestigations(
    projectId: string,
    options?: { clusterIds?: string[]; limit?: number }
  ): Promise<SecurityAgentInvestigationRecord[]> {
    const clusterIds = (options?.clusterIds ?? []).filter(Boolean);
    if (clusterIds.length > 0) {
      const latestByCluster = new Map<string, SecurityAgentInvestigationRecord>();
      for (let i = 0; i < clusterIds.length; i += 200) {
        const chunk = clusterIds.slice(i, i + 200);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT * FROM security_agent_investigations
             WHERE project_id = ? AND cluster_id IN (${placeholders})
             ORDER BY created_at DESC`
          )
          .all(projectId, ...chunk) as Array<Record<string, unknown>>;
        for (const r of rows) {
          const rec = this.mapSecurityAgentInvestigation(r);
          if (!latestByCluster.has(rec.cluster_id)) {
            latestByCluster.set(rec.cluster_id, rec);
          }
        }
      }
      return Array.from(latestByCluster.values());
    }
    const safeLimit = Math.max(1, Math.min(200, options?.limit ?? 50));
    const rows = this.db
      .prepare(
        `SELECT * FROM security_agent_investigations
         WHERE project_id = ?
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(projectId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSecurityAgentInvestigation(r));
  }

  async countRecentAutoInvestigations(projectId: string, sinceIso: string): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM security_agent_investigations
         WHERE project_id = ? AND trigger_source = 'auto_scheduler' AND created_at >= ?`
      )
      .get(projectId, sinceIso) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  // ==================== Ops Analyst Agent Threads, Messages, Saved Analyses & Feishu DM ====================

  private mapAgentThread(row: Record<string, unknown>): AgentThreadRecord {
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      user_id: String(row.user_id ?? ''),
      user_name: String(row.user_name ?? ''),
      source: String(row.source || 'web') as AgentThreadSource,
      feishu_chat_id: String(row.feishu_chat_id ?? ''),
      title: String(row.title || '新分析对话'),
      message_count: Number(row.message_count ?? 0),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  private mapAgentMessage(row: Record<string, unknown>): AgentMessageRecord {
    const parseArr = <T>(raw: unknown): T[] => {
      try {
        const parsed = JSON.parse(String(raw || '[]'));
        return Array.isArray(parsed) ? (parsed as T[]) : [];
      } catch {
        return [];
      }
    };
    return {
      id: String(row.id),
      thread_id: String(row.thread_id),
      project_id: String(row.project_id),
      role: String(row.role) === 'assistant' ? 'assistant' : 'user',
      content: String(row.content ?? ''),
      blocks: parseArr<AgentMessageBlock>(row.blocks_json),
      tool_trace: parseArr<SecurityAgentToolTraceStep>(row.tool_trace_json),
      model_name: String(row.model_name ?? ''),
      prompt_tokens: Number(row.prompt_tokens ?? 0),
      completion_tokens: Number(row.completion_tokens ?? 0),
      created_at: String(row.created_at),
    };
  }

  private mapSavedAnalysis(row: Record<string, unknown>): SavedAnalysisRecord {
    let spec: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(row.spec_json || '{}'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        spec = parsed as Record<string, unknown>;
      }
    } catch {
      spec = {};
    }
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      name: String(row.name),
      description: String(row.description ?? ''),
      kind: String(row.kind) as SavedAnalysisKind,
      spec,
      source_thread_id: String(row.source_thread_id ?? ''),
      pinned: Boolean(Number(row.pinned ?? 0)),
      created_by: String(row.created_by ?? ''),
      created_by_name: String(row.created_by_name ?? ''),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  async createAgentThread(input: CreateAgentThreadInput): Promise<AgentThreadRecord> {
    const id = input.id ?? `thr_${crypto.randomBytes(8).toString('hex')}`;
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO agent_threads (
          id, project_id, user_id, user_name, source, feishu_chat_id, title, message_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        id,
        input.project_id,
        (input.user_id ?? '').slice(0, 64),
        (input.user_name ?? '').slice(0, 128),
        input.source ?? 'web',
        (input.feishu_chat_id ?? '').slice(0, 128),
        (input.title?.trim() || '新分析对话').slice(0, 160),
        nowIso,
        nowIso
      );
    const row = this.db
      .prepare('SELECT * FROM agent_threads WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return this.mapAgentThread(row);
  }

  async getAgentThread(projectId: string, threadId: string): Promise<AgentThreadRecord | null> {
    const row = this.db
      .prepare('SELECT * FROM agent_threads WHERE project_id = ? AND id = ? LIMIT 1')
      .get(projectId, threadId) as Record<string, unknown> | undefined;
    return row ? this.mapAgentThread(row) : null;
  }

  async listAgentThreads(
    projectId: string,
    options?: { userId?: string; source?: AgentThreadSource; limit?: number }
  ): Promise<AgentThreadRecord[]> {
    const conds = ['project_id = ?'];
    const params: Array<string | number> = [projectId];
    if (options?.userId !== undefined) {
      conds.push('user_id = ?');
      params.push(options.userId);
    }
    if (options?.source) {
      conds.push('source = ?');
      params.push(options.source);
    }
    const safeLimit = Math.max(1, Math.min(100, options?.limit ?? 40));
    params.push(safeLimit);
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_threads
         WHERE ${conds.join(' AND ')}
         ORDER BY updated_at DESC LIMIT ?`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAgentThread(r));
  }

  async updateAgentThreadTitle(
    projectId: string,
    threadId: string,
    title: string
  ): Promise<AgentThreadRecord | null> {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        'UPDATE agent_threads SET title = ?, updated_at = ? WHERE project_id = ? AND id = ?'
      )
      .run(title.trim().slice(0, 160) || '新分析对话', nowIso, projectId, threadId);
    return this.getAgentThread(projectId, threadId);
  }

  async deleteAgentThread(projectId: string, threadId: string): Promise<boolean> {
    const res = this.db
      .prepare('DELETE FROM agent_threads WHERE project_id = ? AND id = ?')
      .run(projectId, threadId);
    return Number(res.changes ?? 0) > 0;
  }

  async appendAgentMessage(input: AppendAgentMessageInput): Promise<AgentMessageRecord> {
    const id = input.id ?? `msg_${crypto.randomBytes(8).toString('hex')}`;
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO agent_messages (
          id, thread_id, project_id, role, content, blocks_json, tool_trace_json,
          model_name, prompt_tokens, completion_tokens, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.thread_id,
        input.project_id,
        input.role,
        input.content.slice(0, 32_000),
        JSON.stringify(input.blocks ?? []),
        JSON.stringify(input.tool_trace ?? []),
        (input.model_name ?? '').slice(0, 128),
        Math.max(0, Math.trunc(Number(input.prompt_tokens ?? 0))),
        Math.max(0, Math.trunc(Number(input.completion_tokens ?? 0))),
        nowIso
      );
    this.db
      .prepare(
        'UPDATE agent_threads SET message_count = message_count + 1, updated_at = ? WHERE id = ?'
      )
      .run(nowIso, input.thread_id);
    const row = this.db
      .prepare('SELECT * FROM agent_messages WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return this.mapAgentMessage(row);
  }

  async listAgentMessages(threadId: string, limit = 100): Promise<AgentMessageRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const rows = this.db
      .prepare(
        `SELECT id, thread_id, project_id, role, content, blocks_json, tool_trace_json,
                model_name, prompt_tokens, completion_tokens, created_at
         FROM (
           SELECT *, rowid AS _rowid FROM agent_messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
         ) sub ORDER BY created_at ASC, _rowid ASC`
      )
      .all(threadId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAgentMessage(r));
  }

  async listSavedAnalyses(
    projectId: string,
    options?: { kind?: SavedAnalysisKind }
  ): Promise<SavedAnalysisRecord[]> {
    const params: string[] = [projectId];
    let sql = 'SELECT * FROM saved_analyses WHERE project_id = ?';
    if (options?.kind) {
      sql += ' AND kind = ?';
      params.push(options.kind);
    }
    sql += ' ORDER BY pinned DESC, updated_at DESC LIMIT 100';
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSavedAnalysis(r));
  }

  async getSavedAnalysis(
    projectId: string,
    analysisId: string
  ): Promise<SavedAnalysisRecord | null> {
    const row = this.db
      .prepare('SELECT * FROM saved_analyses WHERE project_id = ? AND id = ? LIMIT 1')
      .get(projectId, analysisId) as Record<string, unknown> | undefined;
    return row ? this.mapSavedAnalysis(row) : null;
  }

  async createSavedAnalysis(
    projectId: string,
    input: SavedAnalysisInput,
    createdBy: { userId: string; userName: string }
  ): Promise<SavedAnalysisRecord> {
    const id = `ana_${crypto.randomBytes(8).toString('hex')}`;
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO saved_analyses (
          id, project_id, name, description, kind, spec_json, source_thread_id,
          pinned, created_by, created_by_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        projectId,
        input.name.trim().slice(0, 128),
        (input.description ?? '').trim().slice(0, 500),
        input.kind,
        JSON.stringify(input.spec ?? {}),
        (input.source_thread_id ?? '').slice(0, 64),
        input.pinned ? 1 : 0,
        (createdBy.userId ?? '').slice(0, 64),
        (createdBy.userName ?? '').slice(0, 128),
        nowIso,
        nowIso
      );
    const row = this.db
      .prepare('SELECT * FROM saved_analyses WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return this.mapSavedAnalysis(row);
  }

  async updateSavedAnalysis(
    projectId: string,
    analysisId: string,
    patch: {
      name?: string;
      description?: string;
      spec?: Record<string, unknown>;
      pinned?: boolean;
    }
  ): Promise<SavedAnalysisRecord | null> {
    const existing = await this.getSavedAnalysis(projectId, analysisId);
    if (!existing) return null;
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE saved_analyses
         SET name = ?, description = ?, spec_json = ?, pinned = ?, updated_at = ?
         WHERE project_id = ? AND id = ?`
      )
      .run(
        (patch.name?.trim() || existing.name).slice(0, 128),
        (patch.description !== undefined ? patch.description.trim() : existing.description).slice(0, 500),
        JSON.stringify(patch.spec ?? existing.spec),
        (patch.pinned !== undefined ? patch.pinned : existing.pinned) ? 1 : 0,
        nowIso,
        projectId,
        analysisId
      );
    return this.getSavedAnalysis(projectId, analysisId);
  }

  async deleteSavedAnalysis(projectId: string, analysisId: string): Promise<boolean> {
    const res = this.db
      .prepare('DELETE FROM saved_analyses WHERE project_id = ? AND id = ?')
      .run(projectId, analysisId);
    return Number(res.changes ?? 0) > 0;
  }

  async getFeishuUserContext(
    openId: string,
    tenantKey: string
  ): Promise<FeishuUserContextRecord | null> {
    const row = this.db
      .prepare('SELECT * FROM feishu_user_contexts WHERE open_id = ? AND tenant_key = ? LIMIT 1')
      .get(openId, tenantKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      open_id: String(row.open_id),
      tenant_key: String(row.tenant_key),
      active_project_id: String(row.active_project_id ?? ''),
      active_thread_id: String(row.active_thread_id ?? ''),
      pending_question: String(row.pending_question ?? ''),
      updated_at: String(row.updated_at),
    };
  }

  async upsertFeishuUserContext(input: {
    open_id: string;
    tenant_key: string;
    active_project_id?: string;
    active_thread_id?: string;
    pending_question?: string;
  }): Promise<FeishuUserContextRecord> {
    const existing = await this.getFeishuUserContext(input.open_id, input.tenant_key);
    const activeProjectId =
      input.active_project_id !== undefined
        ? input.active_project_id
        : (existing?.active_project_id ?? '');
    const activeThreadId =
      input.active_thread_id !== undefined
        ? input.active_thread_id
        : (existing?.active_thread_id ?? '');
    const pendingQuestion =
      input.pending_question !== undefined
        ? input.pending_question
        : (existing?.pending_question ?? '');
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO feishu_user_contexts (
          open_id, tenant_key, active_project_id, active_thread_id, pending_question, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(open_id, tenant_key) DO UPDATE SET
          active_project_id = excluded.active_project_id,
          active_thread_id = excluded.active_thread_id,
          pending_question = excluded.pending_question,
          updated_at = excluded.updated_at`
      )
      .run(
        input.open_id.slice(0, 128),
        input.tenant_key.slice(0, 128),
        activeProjectId.slice(0, 64),
        activeThreadId.slice(0, 64),
        pendingQuestion.slice(0, 4000),
        nowIso
      );
    return (await this.getFeishuUserContext(input.open_id, input.tenant_key))!;
  }

  async claimFeishuEventId(eventId: string, ttlSeconds = 86_400): Promise<boolean> {
    const nowMs = Date.now();
    const safeTtlMs = Math.max(60, Math.min(86_400 * 7, Math.trunc(ttlSeconds))) * 1000;
    this.db
      .prepare('DELETE FROM feishu_processed_events WHERE processed_at_ms < ?')
      .run(nowMs - safeTtlMs);
    const res = this.db
      .prepare(
        'INSERT OR IGNORE INTO feishu_processed_events (event_id, processed_at_ms) VALUES (?, ?)'
      )
      .run(eventId.slice(0, 128), nowMs);
    return Number(res.changes ?? 0) > 0;
  }
}
