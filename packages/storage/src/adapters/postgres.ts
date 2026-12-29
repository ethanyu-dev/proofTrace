import crypto from 'node:crypto';
import { Pool, type QueryResult, type QueryResultRow } from 'pg';
import {
  SECURITY_SEVERITY_RANK,
  type AccessAuditChannel,
  type AccessAuditLogRecord,
  type AccessAuditOutcome,
  type AdminUserApiTokenRecord,
  type AdminUserSummary,
  type AgentMessageBlock,
  type AgentMessageRecord,
  type AgentThreadRecord,
  type AgentThreadSource,
  type ApiTokenScope,
  type ConsoleUser,
  type ControlPlaneAuditLogRecord,
  type ErrorIssueLevel,
  type ErrorIssueRecord,
  type ErrorIssueStatus,
  type ErrorIssueUpdateInput,
  type ErrorStackFrameSourceContext,
  type EventSchemaEntry,
  type FeishuUserContextRecord,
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
  type ReleaseSourceMapRecord,
  type ReplayMode,
  type SavedAnalysisInput,
  type SavedAnalysisKind,
  type SavedAnalysisRecord,
  type SecurityAgentInvestigationInput,
  type SecurityAgentInvestigationRecord,
  type SecurityAgentInvestigationStatus,
  type SecurityAgentToolTraceStep,
  type SecurityAgentTriggerSource,
  type SecurityAgentVerdict,
  type SecurityCategory,
  type SecurityEnforcementLogRecord,
  type SecurityIncidentRecord,
  type SecurityIncidentStatus,
  type SecurityIncidentUpdateInput,
  type SecurityPolicyEntityType,
  type SecurityPolicyListEntry,
  type SecurityPolicyListInput,
  type SecurityPolicyListType,
  type SecurityRiskAction,
  type SecurityRiskRuleInput,
  type SecurityRiskRuleRecord,
  type SecurityRuleMode,
  type SecurityRuleType,
  type SecuritySeverity,
  type SecurityTrustTier,
  type UserApiTokenRecord,
  type UserRole,
  type WorkspaceInviteRecord,
} from '@prooftrace/protocol';
import type {
  AccessAuditQueryFilter,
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
  ErrorIssueUpsertInput,
  ErrorIssueUpsertResult,
  RedeemInviteResult,
  RedeemWorkspaceInviteResult,
  SecurityIncidentUpsertInput,
  SessionWithUser,
  SymbolicatedFrameCacheEntry,
  UpdateProjectInput,
  UpdateUserApiTokenInput,
  UpsertSourceMapInput,
  UpsertUserInput,
  UserApiTokenWithUser,
} from '../interfaces.js';
import { pickBestSourceMapMatch, shouldFlipResolvedToRegressed } from '../stability-compute.js';
import { buildDefaultProjectSecurityConfig } from '../security-compute.js';
import { DEFAULT_DEMO_API_KEY, DEFAULT_DEMO_PROJECT_ID } from './sqlite-store.js';
import {
  DEFAULT_QUERY_BUCKETS_SEC,
  type DependencyHealth,
  type MetricsRegistry,
  type PgPoolStats,
  type StructuredLogger,
} from '../observability/index.js';

export interface PostgresControlPlaneOptions {
  seedDemoProject?: boolean;
  maxConnections?: number;
  statementTimeoutMs?: number;
  slowQueryMs?: number;
  metrics?: MetricsRegistry;
  logger?: StructuredLogger;
  /** Optional injected Pool instance for testing */
  pool?: Pool;
}

export class PostgresControlPlaneStore implements ControlPlaneStore {
  private readonly pool: Pool;
  private readonly maxConnections: number;
  private readonly slowQueryMs: number;
  private readonly seedDemoProject: boolean;
  private readonly metrics?: MetricsRegistry;
  private readonly logger?: StructuredLogger;
  private unsubMetrics?: () => void;

  constructor(connectionString: string, options?: PostgresControlPlaneOptions) {
    this.maxConnections = Math.max(2, Math.min(100, options?.maxConnections ?? 20));
    this.slowQueryMs = Math.max(
      50,
      Number.isFinite(options?.slowQueryMs) ? Number(options?.slowQueryMs) : 500
    );
    const statementTimeout = Math.max(1000, options?.statementTimeoutMs ?? 10_000);
    this.pool =
      options?.pool ??
      new Pool({
        connectionString,
        max: this.maxConnections,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
        statement_timeout: statementTimeout,
      });
    this.seedDemoProject = options?.seedDemoProject ?? true;
    this.metrics = options?.metrics;
    this.logger = options?.logger;

    if (typeof this.pool.on === 'function') {
      this.pool.on('error', (err) => {
        this.logger?.error('PostgreSQL pool idle client error', { err });
      });
    }

    if (this.metrics) {
      const poolGauge = this.metrics.gauge(
        'prooftrace_pg_pool_connections',
        'PostgreSQL control-plane connection pool counts by state'
      );
      this.unsubMetrics = this.metrics.onBeforeScrape(() => {
        const st = this.getPoolStats();
        poolGauge.set(st.total, { state: 'total' });
        poolGauge.set(st.idle, { state: 'idle' });
        poolGauge.set(st.waiting, { state: 'waiting' });
        poolGauge.set(Math.max(0, st.total - st.idle), { state: 'active' });
      });
    }
  }

  getPoolStats(): PgPoolStats {
    return {
      total: this.pool.totalCount,
      idle: this.pool.idleCount,
      waiting: this.pool.waitingCount,
      max: this.maxConnections,
    };
  }

  async ping(): Promise<DependencyHealth> {
    const start = performance.now();
    try {
      await this.pool.query('SELECT 1');
      return { ok: true, latency_ms: Number((performance.now() - start).toFixed(2)) };
    } catch (err) {
      return {
        ok: false,
        latency_ms: Number((performance.now() - start).toFixed(2)),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private observeOp(op: string, startMs: number, status: 'ok' | 'error'): number {
    const durMs = performance.now() - startMs;
    this.metrics
      ?.histogram(
        'prooftrace_storage_query_duration_seconds',
        'Storage backend operation duration in seconds',
        DEFAULT_QUERY_BUCKETS_SEC
      )
      .observe(durMs / 1000, { store: 'postgres', operation: op, status });
    return durMs;
  }

  private async queryObserved<R extends QueryResultRow = Record<string, unknown>>(
    op: string,
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    const start = performance.now();
    try {
      const res = await this.pool.query<R>(text, values);
      const durMs = this.observeOp(op, start, 'ok');
      if (durMs >= this.slowQueryMs) {
        this.logger?.warn('Slow PostgreSQL query detected', {
          operation: op,
          duration_ms: Number(durMs.toFixed(2)),
          row_count: res.rowCount ?? res.rows.length,
        });
      }
      return res;
    } catch (err) {
      const durMs = this.observeOp(op, start, 'error');
      this.logger?.error('PostgreSQL query failed', {
        operation: op,
        duration_ms: Number(durMs.toFixed(2)),
        err,
      });
      throw err;
    }
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS projects (
        id                 VARCHAR(64) PRIMARY KEY,
        name               VARCHAR(128) NOT NULL,
        environment        VARCHAR(16) NOT NULL DEFAULT 'prod',
        visibility         VARCHAR(16) NOT NULL DEFAULT 'private',
        owner_user_id      VARCHAR(64) NOT NULL DEFAULT '',
        owner_name         VARCHAR(128) NOT NULL DEFAULT '',
        public_api_key     VARCHAR(64) UNIQUE NOT NULL,
        allowed_origins    TEXT[] NOT NULL DEFAULT ARRAY['*'],
        replay_mode        VARCHAR(32) NOT NULL DEFAULT 'always',
        replay_sample_rate NUMERIC(4,3) NOT NULL DEFAULT 1.000,
        rate_limit_qps     INT NOT NULL DEFAULT 2000,
        retention_days     INT NOT NULL DEFAULT 180,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // Zero-touch backward-compatible schema upgrades on existing production Postgres DBs
    await this.pool.query(
      `ALTER TABLE projects ADD COLUMN IF NOT EXISTS environment VARCHAR(16) NOT NULL DEFAULT 'prod';`
    );
    await this.pool.query(
      `ALTER TABLE projects ADD COLUMN IF NOT EXISTS visibility VARCHAR(16) NOT NULL DEFAULT 'private';`
    );
    await this.pool.query(
      `ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_user_id VARCHAR(64) NOT NULL DEFAULT '';`
    );
    await this.pool.query(
      `ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_name VARCHAR(128) NOT NULL DEFAULT '';`
    );
    await this.pool.query(
      `ALTER TABLE projects ADD COLUMN IF NOT EXISTS trace_url_template TEXT NOT NULL DEFAULT '';`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS event_schema_registry (
        project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        event_name         VARCHAR(128) NOT NULL,
        prop_key           VARCHAR(128) NOT NULL,
        value_type         VARCHAR(16) NOT NULL,
        last_seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (project_id, event_name, prop_key)
      );
    `);

    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_event_schema_project_event
      ON event_schema_registry (project_id, event_name);
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS project_semantic_catalogs (
        project_id         VARCHAR(64) PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        catalog_json       JSONB NOT NULL,
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id                 VARCHAR(64) PRIMARY KEY,
        provider           VARCHAR(128) NOT NULL,
        subject            VARCHAR(128) NOT NULL,
        tenant_key         VARCHAR(128) NOT NULL,
        name               VARCHAR(128) NOT NULL,
        avatar_url         TEXT NOT NULL DEFAULT '',
        role               VARCHAR(16) NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'member', 'admin')),
        enabled            BOOLEAN NOT NULL DEFAULT true,
        last_login_at      TIMESTAMPTZ,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (provider, subject, tenant_key)
      );
    `);

    await this.pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint c
          JOIN pg_class t ON t.oid = c.conrelid
          WHERE t.relname = 'users'
            AND c.conname = 'users_role_check'
            AND pg_get_constraintdef(c.oid) LIKE '%viewer%'
        ) THEN
          ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
          ALTER TABLE users
            ADD CONSTRAINT users_role_check
            CHECK (role IN ('viewer', 'member', 'admin'));
          ALTER TABLE users ALTER COLUMN role SET DEFAULT 'viewer';
        END IF;
      EXCEPTION
        WHEN duplicate_object THEN NULL;
      END $$;
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS user_sessions (
        digest             VARCHAR(64) PRIMARY KEY,
        user_id            VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        csrf_token         VARCHAR(128) NOT NULL,
        expires_at         TIMESTAMPTZ NOT NULL,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id);`
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions (expires_at);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS login_states (
        digest             VARCHAR(64) PRIMARY KEY,
        browser_digest     VARCHAR(64) NOT NULL,
        return_to          TEXT,
        expires_at         TIMESTAMPTZ NOT NULL
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_login_states_expires ON login_states (expires_at);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS user_api_tokens (
        id                  VARCHAR(64) PRIMARY KEY,
        user_id             VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name                VARCHAR(128) NOT NULL,
        prefix              VARCHAR(32) NOT NULL,
        token_digest        VARCHAR(64) UNIQUE NOT NULL,
        scopes              TEXT[] NOT NULL DEFAULT ARRAY['read', 'write'],
        allowed_ips         TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
        allowed_project_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
        last_used_ip        VARCHAR(64) NOT NULL DEFAULT '',
        created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_used_at        TIMESTAMPTZ,
        expires_at          TIMESTAMPTZ,
        revoked_at          TIMESTAMPTZ
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_user_api_tokens_user ON user_api_tokens (user_id);`
    );
    await this.pool.query(
      `ALTER TABLE user_api_tokens ADD COLUMN IF NOT EXISTS allowed_ips TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];`
    );
    await this.pool.query(
      `ALTER TABLE user_api_tokens ADD COLUMN IF NOT EXISTS allowed_project_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];`
    );
    await this.pool.query(
      `ALTER TABLE user_api_tokens ADD COLUMN IF NOT EXISTS last_used_ip VARCHAR(64) NOT NULL DEFAULT '';`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS workspace_invites (
        id                 VARCHAR(64) PRIMARY KEY,
        token_digest       VARCHAR(64) UNIQUE NOT NULL,
        role               VARCHAR(16) NOT NULL DEFAULT 'member' CHECK (role IN ('viewer', 'member', 'admin')),
        note               VARCHAR(256) NOT NULL DEFAULT '',
        created_by         VARCHAR(64) NOT NULL DEFAULT '',
        created_by_name    VARCHAR(128) NOT NULL DEFAULT '',
        max_uses           INT NOT NULL DEFAULT 1,
        use_count          INT NOT NULL DEFAULT 0,
        expires_at         TIMESTAMPTZ NOT NULL,
        revoked_at         TIMESTAMPTZ,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_workspace_invites_created ON workspace_invites (created_at DESC);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS project_members (
        project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id            VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role               VARCHAR(16) NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'editor')),
        added_by           VARCHAR(64) NOT NULL DEFAULT '',
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (project_id, user_id)
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_project_members_user ON project_members (user_id);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS project_invites (
        id                 VARCHAR(64) PRIMARY KEY,
        project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        token_digest       VARCHAR(64) UNIQUE NOT NULL,
        role               VARCHAR(16) NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'editor')),
        created_by         VARCHAR(64) NOT NULL DEFAULT '',
        created_by_name    VARCHAR(128) NOT NULL DEFAULT '',
        max_uses           INT NOT NULL DEFAULT 10,
        use_count          INT NOT NULL DEFAULT 0,
        expires_at         TIMESTAMPTZ NOT NULL,
        revoked_at         TIMESTAMPTZ,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_project_invites_project ON project_invites (project_id);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS error_issues (
        project_id           VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        fingerprint          VARCHAR(128) NOT NULL,
        title                VARCHAR(256) NOT NULL DEFAULT '',
        culprit              VARCHAR(512) NOT NULL DEFAULT '',
        event_name           VARCHAR(64) NOT NULL DEFAULT '$js_error',
        status               VARCHAR(16) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored', 'regressed')),
        level                VARCHAR(16) NOT NULL DEFAULT 'error' CHECK (level IN ('fatal', 'error', 'warning')),
        assignee_user_id     VARCHAR(64) NOT NULL DEFAULT '',
        first_seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_seen_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        first_seen_release   VARCHAR(128) NOT NULL DEFAULT '',
        last_seen_release    VARCHAR(128) NOT NULL DEFAULT '',
        resolved_in_release  VARCHAR(128) NOT NULL DEFAULT '',
        resolved_at          TIMESTAMPTZ,
        ignored_until        TIMESTAMPTZ,
        sample_session_id    VARCHAR(128) NOT NULL DEFAULT '',
        sample_event_id      VARCHAR(128) NOT NULL DEFAULT '',
        note                 TEXT NOT NULL DEFAULT '',
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (project_id, fingerprint)
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_error_issues_project_status_last_seen ON error_issues (project_id, status, last_seen_at DESC);`
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_error_issues_project_last_seen ON error_issues (project_id, last_seen_at DESC);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS release_sourcemaps (
        id                 VARCHAR(64) PRIMARY KEY,
        project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        release_version    VARCHAR(128) NOT NULL,
        file_name          VARCHAR(256) NOT NULL,
        url_path           VARCHAR(512) NOT NULL,
        debug_id           VARCHAR(128) NOT NULL DEFAULT '',
        object_key         VARCHAR(512) NOT NULL,
        byte_size          INT NOT NULL DEFAULT 0,
        sha256             VARCHAR(64) NOT NULL,
        uploaded_by        VARCHAR(128) NOT NULL DEFAULT '',
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (project_id, release_version, url_path)
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_release_sourcemaps_proj_rel ON release_sourcemaps (project_id, release_version);`
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_release_sourcemaps_debug_id ON release_sourcemaps (project_id, debug_id) WHERE debug_id != '';`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS symbolicated_frames_cache (
        project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        release_version    VARCHAR(128) NOT NULL,
        frame_hash         VARCHAR(64) NOT NULL,
        orig_file          VARCHAR(512) NOT NULL,
        orig_fn            VARCHAR(256) NOT NULL DEFAULT '',
        orig_line          INT NOT NULL DEFAULT 0,
        orig_col           INT NOT NULL DEFAULT 0,
        context_json       TEXT NOT NULL DEFAULT '',
        sourcemap_id       VARCHAR(64) NOT NULL DEFAULT '',
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (project_id, release_version, frame_hash)
      );
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS project_alert_rules (
        id                   VARCHAR(64) PRIMARY KEY,
        project_id           VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name                 VARCHAR(128) NOT NULL,
        rule_type            VARCHAR(32) NOT NULL CHECK (rule_type IN ('error_regression', 'error_spike', 'api_degradation', 'vitals_regression', 'security_incident_critical', 'supply_chain_anomaly', 'auth_attack_spike', 'api_abuse_spike')),
        enabled              BOOLEAN NOT NULL DEFAULT true,
        channel              VARCHAR(16) NOT NULL DEFAULT 'feishu' CHECK (channel IN ('feishu', 'webhook')),
        webhook_url          TEXT NOT NULL,
        window_minutes       INT NOT NULL DEFAULT 5,
        cooldown_minutes     INT NOT NULL DEFAULT 30,
        threshold_count      INT NOT NULL DEFAULT 20,
        threshold_rate_pct   DOUBLE PRECISION NOT NULL DEFAULT 5.0,
        threshold_latency_ms INT NOT NULL DEFAULT 2500,
        brand_filter         VARCHAR(128) NOT NULL DEFAULT '',
        module_filter        VARCHAR(256) NOT NULL DEFAULT '',
        api_route_filter     VARCHAR(256) NOT NULL DEFAULT '',
        last_triggered_at    TIMESTAMPTZ,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_project_alert_rules_project ON project_alert_rules (project_id, enabled);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS project_alert_events (
        id                 VARCHAR(64) PRIMARY KEY,
        rule_id            VARCHAR(64) NOT NULL,
        project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        rule_type          VARCHAR(32) NOT NULL,
        severity           VARCHAR(16) NOT NULL DEFAULT 'warning',
        title              VARCHAR(256) NOT NULL,
        message            TEXT NOT NULL,
        fingerprint        VARCHAR(128) NOT NULL DEFAULT '',
        metric_value       VARCHAR(128) NOT NULL DEFAULT '',
        threshold_value    VARCHAR(128) NOT NULL DEFAULT '',
        delivered          BOOLEAN NOT NULL DEFAULT false,
        delivery_error     TEXT NOT NULL DEFAULT '',
        triggered_at       TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_project_alert_events_project_time ON project_alert_events (project_id, triggered_at DESC);`
    );

    await this.pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint c
          JOIN pg_class t ON t.oid = c.conrelid
          WHERE t.relname = 'project_alert_rules'
            AND c.conname = 'project_alert_rules_rule_type_check'
            AND pg_get_constraintdef(c.oid) LIKE '%security_incident_critical%'
        ) THEN
          ALTER TABLE project_alert_rules DROP CONSTRAINT IF EXISTS project_alert_rules_rule_type_check;
          ALTER TABLE project_alert_rules
            ADD CONSTRAINT project_alert_rules_rule_type_check
            CHECK (rule_type IN (
              'error_regression', 'error_spike', 'api_degradation', 'vitals_regression',
              'security_incident_critical', 'supply_chain_anomaly', 'auth_attack_spike', 'api_abuse_spike'
            ));
        END IF;
      EXCEPTION
        WHEN duplicate_object THEN NULL;
      END $$;
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS project_security_configs (
        project_id               VARCHAR(64) PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        enabled                  BOOLEAN NOT NULL DEFAULT true,
        collect_csp              BOOLEAN NOT NULL DEFAULT true,
        collect_dom_tamper       BOOLEAN NOT NULL DEFAULT true,
        collect_sri              BOOLEAN NOT NULL DEFAULT true,
        collect_phishing         BOOLEAN NOT NULL DEFAULT true,
        collect_exfil            BOOLEAN NOT NULL DEFAULT true,
        collect_bot_signals      BOOLEAN NOT NULL DEFAULT true,
        replay_on_security       BOOLEAN NOT NULL DEFAULT true,
        replay_min_severity      VARCHAR(16) NOT NULL DEFAULT 'high',
        allowed_hosts            TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
        allowed_script_domains   TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
        allowed_connect_domains  TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
        allowed_frame_ancestors  TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
        sensitive_routes         TEXT[] NOT NULL DEFAULT ARRAY['/checkout', '/billing', '/settings', '/admin', '/account'],
        risk_thresholds_json     JSONB NOT NULL DEFAULT '{"observe":30,"challenge":60,"block":80}'::jsonb,
        soar_webhook_url         TEXT NOT NULL DEFAULT '',
        ip_hash_salt_version     INT NOT NULL DEFAULT 1,
        server_secret_key_hash   VARCHAR(64) NOT NULL DEFAULT '',
        server_secret_key_prefix VARCHAR(32) NOT NULL DEFAULT '',
        updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_project_security_secret_hash ON project_security_configs (server_secret_key_hash) WHERE server_secret_key_hash != '';`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS security_risk_rules (
        id                 VARCHAR(64) PRIMARY KEY,
        project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name               VARCHAR(128) NOT NULL,
        rule_type          VARCHAR(48) NOT NULL,
        enabled            BOOLEAN NOT NULL DEFAULT true,
        mode               VARCHAR(16) NOT NULL DEFAULT 'dry_run' CHECK (mode IN ('dry_run', 'enforce')),
        window_seconds     INT NOT NULL DEFAULT 300,
        threshold_count    INT NOT NULL DEFAULT 10,
        distinct_threshold INT NOT NULL DEFAULT 1,
        score_weight       INT NOT NULL DEFAULT 60,
        action             VARCHAR(24) NOT NULL DEFAULT 'observe',
        cooldown_minutes   INT NOT NULL DEFAULT 15,
        filter_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
        last_triggered_at  TIMESTAMPTZ,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_security_risk_rules_project ON security_risk_rules (project_id, enabled);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS security_incidents (
        project_id        VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        fingerprint       VARCHAR(128) NOT NULL,
        title             VARCHAR(256) NOT NULL DEFAULT '',
        category          VARCHAR(32) NOT NULL DEFAULT 'api_abuse',
        event_name        VARCHAR(64) NOT NULL DEFAULT '$sec_access_anomaly',
        severity          VARCHAR(16) NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high', 'critical')),
        trust_tier        VARCHAR(24) NOT NULL DEFAULT 'client_advisory',
        status            VARCHAR(24) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'confirmed', 'false_positive', 'mitigated')),
        max_risk_score    DOUBLE PRECISION NOT NULL DEFAULT 0,
        target_host       VARCHAR(256) NOT NULL DEFAULT '',
        api_route         VARCHAR(256) NOT NULL DEFAULT '',
        assignee_user_id  VARCHAR(64) NOT NULL DEFAULT '',
        first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        sample_session_id VARCHAR(128) NOT NULL DEFAULT '',
        sample_event_id   VARCHAR(128) NOT NULL DEFAULT '',
        note              TEXT NOT NULL DEFAULT '',
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (project_id, fingerprint)
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_security_incidents_project_status ON security_incidents (project_id, status, last_seen_at DESC);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS security_policy_lists (
        id           VARCHAR(64) PRIMARY KEY,
        project_id   VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        list_type    VARCHAR(16) NOT NULL CHECK (list_type IN ('allow', 'watch', 'challenge', 'block')),
        entity_type  VARCHAR(24) NOT NULL CHECK (entity_type IN ('ip_hash', 'ip_prefix', 'asn', 'actor_id', 'domain')),
        entity_value VARCHAR(256) NOT NULL,
        reason       TEXT NOT NULL DEFAULT '',
        source       VARCHAR(64) NOT NULL DEFAULT 'manual',
        expires_at   TIMESTAMPTZ,
        created_by   VARCHAR(128) NOT NULL DEFAULT '',
        created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (project_id, list_type, entity_type, entity_value)
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_security_policy_lists_project ON security_policy_lists (project_id, entity_type, entity_value);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS security_enforcement_logs (
        id                VARCHAR(64) PRIMARY KEY,
        project_id        VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        event_id          VARCHAR(128) NOT NULL DEFAULT '',
        session_id        VARCHAR(128) NOT NULL DEFAULT '',
        actor_id          VARCHAR(128) NOT NULL DEFAULT '',
        ip_hash           VARCHAR(64) NOT NULL DEFAULT '',
        rule_id           VARCHAR(64) NOT NULL DEFAULT '',
        rule_type         VARCHAR(48) NOT NULL DEFAULT '',
        action            VARCHAR(24) NOT NULL DEFAULT 'observe',
        dry_run           BOOLEAN NOT NULL DEFAULT false,
        risk_score        DOUBLE PRECISION NOT NULL DEFAULT 0,
        reasons_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
        webhook_delivered BOOLEAN NOT NULL DEFAULT false,
        webhook_error     TEXT NOT NULL DEFAULT '',
        created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_security_enforcement_logs_project_time ON security_enforcement_logs (project_id, created_at DESC);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS control_plane_audit_logs (
        id            VARCHAR(64) PRIMARY KEY,
        project_id    VARCHAR(64) NOT NULL DEFAULT '',
        actor_user_id VARCHAR(64) NOT NULL DEFAULT '',
        actor_name    VARCHAR(128) NOT NULL DEFAULT '',
        action        VARCHAR(64) NOT NULL,
        resource_type VARCHAR(64) NOT NULL,
        resource_id   VARCHAR(128) NOT NULL DEFAULT '',
        detail_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_control_plane_audit_project_time ON control_plane_audit_logs (project_id, created_at DESC);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS access_audit_logs (
        id            VARCHAR(64) PRIMARY KEY,
        project_id    VARCHAR(64) NOT NULL DEFAULT '',
        actor_user_id VARCHAR(64) NOT NULL DEFAULT '',
        actor_name    VARCHAR(128) NOT NULL DEFAULT '',
        actor_role    VARCHAR(16) NOT NULL DEFAULT '',
        auth_method   VARCHAR(24) NOT NULL DEFAULT '',
        token_id      VARCHAR(64) NOT NULL DEFAULT '',
        token_name    VARCHAR(128) NOT NULL DEFAULT '',
        token_prefix  VARCHAR(32) NOT NULL DEFAULT '',
        client_ip     VARCHAR(64) NOT NULL DEFAULT '',
        user_agent    VARCHAR(256) NOT NULL DEFAULT '',
        channel       VARCHAR(24) NOT NULL DEFAULT 'api',
        action        VARCHAR(128) NOT NULL DEFAULT '',
        method        VARCHAR(16) NOT NULL DEFAULT '',
        route         VARCHAR(128) NOT NULL DEFAULT '',
        status_code   INT NOT NULL DEFAULT 200,
        outcome       VARCHAR(16) NOT NULL DEFAULT 'allowed',
        deny_reason   VARCHAR(128) NOT NULL DEFAULT '',
        duration_ms   INT NOT NULL DEFAULT 0,
        detail_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_access_audit_time ON access_audit_logs (created_at DESC);`
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_access_audit_project_time ON access_audit_logs (project_id, created_at DESC);`
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_access_audit_ip_time ON access_audit_logs (client_ip, created_at DESC);`
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_access_audit_token_time ON access_audit_logs (token_id, created_at DESC);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS security_agent_investigations (
        id                   VARCHAR(64) PRIMARY KEY,
        project_id           VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        cluster_id           VARCHAR(128) NOT NULL,
        cluster_fingerprint  VARCHAR(128) NOT NULL DEFAULT '',
        trigger_source       VARCHAR(32) NOT NULL DEFAULT 'manual' CHECK (trigger_source IN ('manual', 'auto_scheduler', 'external_mcp')),
        status               VARCHAR(24) NOT NULL DEFAULT 'completed' CHECK (status IN ('running', 'completed', 'failed')),
        verdict              VARCHAR(32) NOT NULL DEFAULT 'inconclusive' CHECK (verdict IN ('malicious_automation', 'grey_scraping', 'benign_bot', 'product_bug', 'inconclusive')),
        threat_label         VARCHAR(160) NOT NULL DEFAULT '',
        confidence           DOUBLE PRECISION NOT NULL DEFAULT 0,
        what_script_is_doing TEXT NOT NULL DEFAULT '',
        evidence_chain_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
        ruled_out_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
        actions_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
        tool_trace_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
        model_name           VARCHAR(128) NOT NULL DEFAULT '',
        prompt_tokens        INTEGER NOT NULL DEFAULT 0,
        completion_tokens    INTEGER NOT NULL DEFAULT 0,
        error_message        TEXT NOT NULL DEFAULT '',
        created_by           VARCHAR(128) NOT NULL DEFAULT '',
        created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_sec_agent_inv_project_cluster ON security_agent_investigations (project_id, cluster_id, created_at DESC);`
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_sec_agent_inv_project_trigger_time ON security_agent_investigations (project_id, trigger_source, created_at DESC);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS agent_threads (
        id              VARCHAR(64) PRIMARY KEY,
        project_id      VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id         VARCHAR(64) NOT NULL DEFAULT '',
        user_name       VARCHAR(128) NOT NULL DEFAULT '',
        source          VARCHAR(24) NOT NULL DEFAULT 'web' CHECK (source IN ('web', 'feishu_dm')),
        feishu_chat_id  VARCHAR(128) NOT NULL DEFAULT '',
        title           VARCHAR(160) NOT NULL DEFAULT '新分析对话',
        message_count   INT NOT NULL DEFAULT 0,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_agent_threads_project_user_updated ON agent_threads (project_id, user_id, updated_at DESC);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS agent_messages (
        id                VARCHAR(64) PRIMARY KEY,
        thread_id         VARCHAR(64) NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
        project_id        VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        role              VARCHAR(16) NOT NULL CHECK (role IN ('user', 'assistant')),
        content           TEXT NOT NULL DEFAULT '',
        blocks_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
        tool_trace_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
        model_name        VARCHAR(128) NOT NULL DEFAULT '',
        prompt_tokens     INT NOT NULL DEFAULT 0,
        completion_tokens INT NOT NULL DEFAULT 0,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_agent_messages_thread_time ON agent_messages (thread_id, created_at ASC);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS saved_analyses (
        id               VARCHAR(64) PRIMARY KEY,
        project_id       VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name             VARCHAR(128) NOT NULL,
        description      TEXT NOT NULL DEFAULT '',
        kind             VARCHAR(24) NOT NULL CHECK (kind IN ('funnel', 'module_usage', 'cohort', 'sql')),
        spec_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
        source_thread_id VARCHAR(64) NOT NULL DEFAULT '',
        pinned           BOOLEAN NOT NULL DEFAULT false,
        created_by       VARCHAR(64) NOT NULL DEFAULT '',
        created_by_name  VARCHAR(128) NOT NULL DEFAULT '',
        created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_saved_analyses_project_pinned ON saved_analyses (project_id, pinned DESC, updated_at DESC);`
    );

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS feishu_user_contexts (
        open_id           VARCHAR(128) NOT NULL,
        tenant_key        VARCHAR(128) NOT NULL,
        active_project_id VARCHAR(64) NOT NULL DEFAULT '',
        active_thread_id  VARCHAR(64) NOT NULL DEFAULT '',
        pending_question  TEXT NOT NULL DEFAULT '',
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (open_id, tenant_key)
      );
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS feishu_processed_events (
        event_id     VARCHAR(128) PRIMARY KEY,
        processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_feishu_processed_events_time ON feishu_processed_events (processed_at);`
    );

    if (this.seedDemoProject) {
      await this.pool.query(
        `INSERT INTO projects (
          id, name, environment, visibility, owner_user_id, owner_name,
          public_api_key, allowed_origins, replay_mode,
          replay_sample_rate, rate_limit_qps, retention_days
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (id) DO NOTHING`,
        [
          DEFAULT_DEMO_PROJECT_ID,
          'Demo SaaS Storefront',
          'dev',
          'private',
          '',
          'System',
          DEFAULT_DEMO_API_KEY,
          ['*'],
          'always',
          1.0,
          2000,
          180,
        ]
      );
    }
  }

  // ==================== Projects ====================

  async getProjectByApiKey(apiKey: string): Promise<ProjectConfig | null> {
    const res = await this.queryObserved(
      'get_project_by_api_key',
      'SELECT * FROM projects WHERE public_api_key = $1 LIMIT 1',
      [apiKey]
    );
    return res.rows[0] ? this.mapProject(res.rows[0]) : null;
  }

  async getProjectById(projectId: string): Promise<ProjectConfig | null> {
    const res = await this.queryObserved(
      'get_project_by_id',
      'SELECT * FROM projects WHERE id = $1 LIMIT 1',
      [projectId]
    );
    return res.rows[0] ? this.mapProject(res.rows[0]) : null;
  }

  async listProjects(): Promise<ProjectConfig[]> {
    const res = await this.queryObserved(
      'list_projects',
      'SELECT * FROM projects ORDER BY created_at DESC'
    );
    return res.rows.map((r) => this.mapProject(r));
  }

  async createProject(input: CreateProjectInput): Promise<ProjectConfig> {
    const id = input.id ?? `proj_${crypto.randomBytes(6).toString('hex')}`;
    const environment: ProjectEnvironment = input.environment ?? 'prod';
    const visibility: ProjectVisibility = input.visibility ?? 'private';
    const prefix = environment === 'prod' ? 'pk_live_' : 'pk_test_';
    const apiKey = input.public_api_key ?? `${prefix}${crypto.randomBytes(12).toString('hex')}`;
    const replayMode = input.replay_mode ?? 'sample';
    const replaySampleRate =
      input.replay_sample_rate ?? (replayMode === 'always' ? 1 : replayMode === 'off' ? 0 : 0.2);
    const res = await this.queryObserved(
      'create_project',
      `INSERT INTO projects (
        id, name, environment, visibility, owner_user_id, owner_name,
        public_api_key, allowed_origins, replay_mode,
        replay_sample_rate, rate_limit_qps, retention_days, trace_url_template
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING *`,
      [
        id,
        input.name,
        environment,
        visibility,
        input.owner_user_id ?? '',
        input.owner_name ?? '',
        apiKey,
        input.allowed_origins ?? ['*'],
        replayMode,
        replaySampleRate,
        input.rate_limit_qps ?? 1000,
        input.retention_days ?? 180,
        input.trace_url_template ?? '',
      ]
    );
    return this.mapProject(res.rows[0]);
  }

  async updateProject(
    projectId: string,
    patch: UpdateProjectInput
  ): Promise<ProjectConfig | null> {
    const existing = await this.getProjectById(projectId);
    if (!existing) return null;
    const res = await this.queryObserved(
      'update_project',
      `UPDATE projects
       SET name = $2, environment = $3, visibility = $4, allowed_origins = $5,
           replay_mode = $6, replay_sample_rate = $7, rate_limit_qps = $8, retention_days = $9,
           trace_url_template = $10
       WHERE id = $1
       RETURNING *`,
      [
        projectId,
        patch.name ?? existing.name,
        patch.environment ?? existing.environment,
        patch.visibility ?? existing.visibility,
        patch.allowed_origins ?? existing.allowed_origins,
        patch.replay_mode ?? existing.replay_mode,
        patch.replay_sample_rate ??
          (patch.replay_mode === 'always' ? 1 : existing.replay_sample_rate),
        patch.rate_limit_qps ?? existing.rate_limit_qps,
        patch.retention_days ?? existing.retention_days,
        patch.trace_url_template !== undefined
          ? patch.trace_url_template
          : (existing.trace_url_template ?? ''),
      ]
    );
    return res.rows[0] ? this.mapProject(res.rows[0]) : null;
  }

  async rotateProjectApiKey(
    projectId: string
  ): Promise<{ project: ProjectConfig; previous_api_key: string } | null> {
    const existing = await this.getProjectById(projectId);
    if (!existing) return null;
    const prefix = existing.environment === 'prod' ? 'pk_live_' : 'pk_test_';
    const nextKey = `${prefix}${crypto.randomBytes(12).toString('hex')}`;
    const res = await this.queryObserved(
      'rotate_project_api_key',
      'UPDATE projects SET public_api_key = $2 WHERE id = $1 RETURNING *',
      [projectId, nextKey]
    );
    if (!res.rows[0]) return null;
    return {
      project: this.mapProject(res.rows[0]),
      previous_api_key: existing.public_api_key,
    };
  }

  async deleteProject(projectId: string): Promise<boolean> {
    const res = await this.queryObserved(
      'delete_project',
      'DELETE FROM projects WHERE id = $1',
      [projectId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  // ==================== Schemas & Semantic Catalog ====================

  async upsertEventSchemas(entries: EventSchemaEntry[]): Promise<void> {
    if (entries.length === 0) return;
    // Deduplicate by PK within the batch so PostgreSQL ON CONFLICT DO UPDATE never hits duplicate rows
    const dedup = new Map<string, EventSchemaEntry>();
    for (const e of entries) {
      dedup.set(`${e.project_id}\0${e.event_name}\0${e.prop_key}`, e);
    }
    // Sort deterministically by PK so concurrent multi-replica worker flushes acquire PG row locks
    // in a canonical order and never deadlock (SQLSTATE 40P01) on overlapping schema batches.
    const list = Array.from(dedup.entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, v]) => v);
    const projectIds: string[] = [];
    const eventNames: string[] = [];
    const propKeys: string[] = [];
    const valueTypes: string[] = [];
    const lastSeenAts: string[] = [];
    for (const e of list) {
      projectIds.push(e.project_id);
      eventNames.push(e.event_name);
      propKeys.push(e.prop_key);
      valueTypes.push(e.value_type);
      lastSeenAts.push(e.last_seen_at);
    }

    await this.queryObserved(
      'upsert_event_schemas',
      `INSERT INTO event_schema_registry (project_id, event_name, prop_key, value_type, last_seen_at)
       SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::timestamptz[])
       ON CONFLICT (project_id, event_name, prop_key)
       DO UPDATE SET value_type = EXCLUDED.value_type, last_seen_at = EXCLUDED.last_seen_at`,
      [projectIds, eventNames, propKeys, valueTypes, lastSeenAts]
    );
  }

  async listEventSchemas(projectId: string): Promise<EventSchemaEntry[]> {
    const res = await this.queryObserved(
      'list_event_schemas',
      `SELECT project_id, event_name, prop_key, value_type, last_seen_at
       FROM event_schema_registry
       WHERE project_id = $1
       ORDER BY event_name ASC, prop_key ASC`,
      [projectId]
    );
    return res.rows.map((r) => ({
      project_id: String(r.project_id),
      event_name: String(r.event_name),
      prop_key: String(r.prop_key),
      value_type: r.value_type as EventSchemaEntry['value_type'],
      last_seen_at: new Date(String(r.last_seen_at)).toISOString(),
    }));
  }

  async countDistinctEventNames(projectId: string): Promise<number> {
    const res = await this.queryObserved(
      'count_distinct_event_names',
      'SELECT COUNT(DISTINCT event_name) AS cnt FROM event_schema_registry WHERE project_id = $1',
      [projectId]
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async getProjectSemanticCatalog(projectId: string): Promise<ProjectSemanticCatalog | null> {
    const res = await this.queryObserved(
      'get_project_semantic_catalog',
      'SELECT catalog_json FROM project_semantic_catalogs WHERE project_id = $1 LIMIT 1',
      [projectId]
    );
    const raw = res.rows[0]?.catalog_json;
    if (!raw) return null;
    return (typeof raw === 'string' ? JSON.parse(raw) : raw) as ProjectSemanticCatalog;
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
    await this.queryObserved(
      'upsert_project_semantic_catalog',
      `INSERT INTO project_semantic_catalogs (project_id, catalog_json, updated_at)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (project_id)
       DO UPDATE SET catalog_json = EXCLUDED.catalog_json, updated_at = EXCLUDED.updated_at`,
      [projectId, JSON.stringify(normalized), normalized.updated_at]
    );
    return normalized;
  }

  // ==================== Users, Sessions, Tokens, Members & Invites ====================

  async upsertUser(input: UpsertUserInput): Promise<ConsoleUser> {
    const id = `usr_${crypto.randomBytes(8).toString('hex')}`;
    const role: UserRole = input.promote_to_admin ? 'admin' : input.initial_role;
    const res = await this.queryObserved(
      'upsert_user',
      `INSERT INTO users (
        id, provider, subject, tenant_key, name, avatar_url, role, enabled, last_login_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, true, now())
      ON CONFLICT (provider, subject, tenant_key)
      DO UPDATE SET
        name = EXCLUDED.name,
        avatar_url = CASE WHEN EXCLUDED.avatar_url <> '' THEN EXCLUDED.avatar_url ELSE users.avatar_url END,
        role = CASE WHEN $8 THEN 'admin' ELSE users.role END,
        last_login_at = now(),
        updated_at = now()
      RETURNING *`,
      [
        id,
        input.provider,
        input.subject,
        input.tenant_key,
        input.name,
        input.avatar_url ?? '',
        role,
        Boolean(input.promote_to_admin),
      ]
    );
    return this.mapUser(res.rows[0]);
  }

  async getUserById(userId: string): Promise<ConsoleUser | null> {
    const res = await this.queryObserved(
      'get_user_by_id',
      'SELECT * FROM users WHERE id = $1 LIMIT 1',
      [userId]
    );
    return res.rows[0] ? this.mapUser(res.rows[0]) : null;
  }

  async getUserByProviderSubject(
    provider: string,
    subject: string,
    tenantKey: string
  ): Promise<ConsoleUser | null> {
    const res = await this.queryObserved(
      'get_user_by_provider_subject',
      'SELECT * FROM users WHERE provider = $1 AND subject = $2 AND tenant_key = $3 LIMIT 1',
      [provider, subject, tenantKey]
    );
    return res.rows[0] ? this.mapUser(res.rows[0]) : null;
  }

  async listUsers(): Promise<ConsoleUser[]> {
    const res = await this.queryObserved(
      'list_users',
      'SELECT * FROM users ORDER BY created_at ASC, id ASC LIMIT 500'
    );
    return res.rows.map((r) => this.mapUser(r));
  }

  async listAdminUserSummaries(): Promise<AdminUserSummary[]> {
    const res = await this.queryObserved(
      'list_admin_user_summaries',
      `SELECT u.*,
              (SELECT COUNT(*) FROM projects p WHERE p.owner_user_id = u.id) AS owned_project_count,
              (SELECT COUNT(*) FROM project_members pm WHERE pm.user_id = u.id) AS member_project_count,
              (SELECT COUNT(*) FROM user_api_tokens t
               WHERE t.user_id = u.id
                 AND t.revoked_at IS NULL
                 AND (t.expires_at IS NULL OR t.expires_at > now())) AS active_token_count
       FROM users u
       ORDER BY u.created_at ASC, u.id ASC
       LIMIT 500`
    );
    return res.rows.map((r) => ({
      ...this.mapUser(r),
      owned_project_count: Number(r.owned_project_count ?? 0),
      member_project_count: Number(r.member_project_count ?? 0),
      active_token_count: Number(r.active_token_count ?? 0),
    }));
  }

  async updateUserRole(userId: string, role: UserRole): Promise<ConsoleUser | null> {
    const res = await this.queryObserved(
      'update_user_role',
      'UPDATE users SET role = $2, updated_at = now() WHERE id = $1 RETURNING *',
      [userId, role]
    );
    return res.rows[0] ? this.mapUser(res.rows[0]) : null;
  }

  async updateUserEnabled(userId: string, enabled: boolean): Promise<ConsoleUser | null> {
    const res = await this.queryObserved(
      'update_user_enabled',
      'UPDATE users SET enabled = $2, updated_at = now() WHERE id = $1 RETURNING *',
      [userId, enabled]
    );
    if (!res.rows[0]) return null;
    if (!enabled) {
      await this.deleteSessionsByUserId(userId);
    }
    return this.mapUser(res.rows[0]);
  }

  async createSession(input: CreateSessionInput): Promise<void> {
    await this.queryObserved(
      'create_session',
      `INSERT INTO user_sessions (digest, user_id, csrf_token, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [input.digest, input.user_id, input.csrf_token, input.expires_at]
    );
  }

  async getSessionByDigest(digest: string): Promise<SessionWithUser | null> {
    const res = await this.queryObserved(
      'get_session_by_digest',
      `SELECT s.digest, s.csrf_token, s.expires_at,
              u.id AS u_id, u.provider AS u_provider, u.subject AS u_subject,
              u.tenant_key AS u_tenant_key, u.name AS u_name, u.avatar_url AS u_avatar_url,
              u.role AS u_role, u.enabled AS u_enabled, u.last_login_at AS u_last_login_at,
              u.created_at AS u_created_at
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.digest = $1 AND s.expires_at > now() AND u.enabled = true
       LIMIT 1`,
      [digest]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      digest: String(row.digest),
      csrf_token: String(row.csrf_token),
      expires_at: new Date(String(row.expires_at)).toISOString(),
      user: {
        id: String(row.u_id),
        provider: String(row.u_provider),
        subject: String(row.u_subject),
        tenant_key: String(row.u_tenant_key),
        name: String(row.u_name),
        avatar_url: String(row.u_avatar_url ?? ''),
        role: String(row.u_role) as UserRole,
        enabled: Boolean(row.u_enabled),
        last_login_at: row.u_last_login_at
          ? new Date(String(row.u_last_login_at)).toISOString()
          : null,
        created_at: new Date(String(row.u_created_at)).toISOString(),
      },
    };
  }

  async deleteSessionByDigest(digest: string): Promise<void> {
    await this.queryObserved(
      'delete_session_by_digest',
      'DELETE FROM user_sessions WHERE digest = $1',
      [digest]
    );
  }

  async deleteSessionsByUserId(userId: string): Promise<void> {
    await this.queryObserved(
      'delete_sessions_by_user_id',
      'DELETE FROM user_sessions WHERE user_id = $1',
      [userId]
    );
  }

  async createLoginState(input: CreateLoginStateInput): Promise<void> {
    await this.queryObserved(
      'create_login_state',
      `INSERT INTO login_states (digest, browser_digest, return_to, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [input.digest, input.browser_digest, input.return_to, input.expires_at]
    );
  }

  async consumeLoginState(
    digest: string,
    browserDigest: string
  ): Promise<{ return_to: string | null } | null> {
    const res = await this.queryObserved(
      'consume_login_state',
      `DELETE FROM login_states
       WHERE digest = $1 AND browser_digest = $2 AND expires_at > now()
       RETURNING return_to`,
      [digest, browserDigest]
    );
    if (!res.rows[0]) return null;
    return { return_to: (res.rows[0].return_to as string | null) ?? null };
  }

  async purgeExpiredAuthRecords(): Promise<void> {
    await this.queryObserved(
      'purge_expired_sessions',
      'DELETE FROM user_sessions WHERE expires_at <= now()'
    );
    await this.queryObserved(
      'purge_expired_login_states',
      'DELETE FROM login_states WHERE expires_at <= now()'
    );
    const retentionDays = Math.max(
      7,
      Math.min(365, Number(process.env.ACCESS_AUDIT_RETENTION_DAYS ?? 90) || 90)
    );
    const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    await this.queryObserved(
      'purge_expired_access_audit_logs',
      'DELETE FROM access_audit_logs WHERE created_at < $1',
      [cutoffIso]
    );
  }

  async createWorkspaceInvite(input: CreateWorkspaceInviteInput): Promise<WorkspaceInviteRecord> {
    const res = await this.queryObserved(
      'create_workspace_invite',
      `INSERT INTO workspace_invites (
        id, token_digest, role, note, created_by, created_by_name,
        max_uses, use_count, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)
      RETURNING *`,
      [
        input.id,
        input.token_digest,
        input.role,
        (input.note ?? '').slice(0, 256),
        input.created_by,
        input.created_by_name,
        input.max_uses,
        input.expires_at,
      ]
    );
    return this.mapWorkspaceInvite(res.rows[0]);
  }

  async listWorkspaceInvites(): Promise<WorkspaceInviteRecord[]> {
    const res = await this.queryObserved(
      'list_workspace_invites',
      'SELECT * FROM workspace_invites ORDER BY created_at DESC LIMIT 100'
    );
    return res.rows.map((r) => this.mapWorkspaceInvite(r));
  }

  async revokeWorkspaceInvite(inviteId: string): Promise<boolean> {
    const res = await this.queryObserved(
      'revoke_workspace_invite',
      'UPDATE workspace_invites SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
      [inviteId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async redeemWorkspaceInvite(
    tokenDigest: string,
    userId: string
  ): Promise<RedeemWorkspaceInviteResult | null> {
    const roleRank: Record<UserRole, number> = { viewer: 1, member: 2, admin: 3 };
    const start = performance.now();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const invRes = await client.query(
        `SELECT * FROM workspace_invites
         WHERE token_digest = $1
           AND revoked_at IS NULL
           AND expires_at > now()
           AND use_count < max_uses
         FOR UPDATE`,
        [tokenDigest]
      );
      const invite = invRes.rows[0];
      if (!invite) {
        await client.query('ROLLBACK');
        this.observeOp('redeem_workspace_invite', start, 'ok');
        return null;
      }

      const userRes = await client.query('SELECT role FROM users WHERE id = $1 FOR UPDATE', [userId]);
      const userRow = userRes.rows[0];
      if (!userRow) {
        await client.query('ROLLBACK');
        this.observeOp('redeem_workspace_invite', start, 'ok');
        return null;
      }

      const inviteId = String(invite.id);
      const targetRole = String(invite.role) as UserRole;
      const previousRole = String(userRow.role) as UserRole;

      if (roleRank[previousRole] >= roleRank[targetRole]) {
        await client.query('COMMIT');
        this.observeOp('redeem_workspace_invite', start, 'ok');
        return {
          invite_id: inviteId,
          role: previousRole,
          previous_role: previousRole,
          upgraded: false,
        };
      }

      await client.query('UPDATE users SET role = $2, updated_at = now() WHERE id = $1', [
        userId,
        targetRole,
      ]);
      await client.query('UPDATE workspace_invites SET use_count = use_count + 1 WHERE id = $1', [
        inviteId,
      ]);
      await client.query('COMMIT');
      this.observeOp('redeem_workspace_invite', start, 'ok');
      return {
        invite_id: inviteId,
        role: targetRole,
        previous_role: previousRole,
        upgraded: true,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      this.observeOp('redeem_workspace_invite', start, 'error');
      this.logger?.error('PostgreSQL redeemWorkspaceInvite transaction failed', { err });
      throw err;
    } finally {
      client.release();
    }
  }

  async createUserApiToken(input: CreateUserApiTokenInput): Promise<UserApiTokenRecord> {
    const res = await this.queryObserved(
      'create_user_api_token',
      `INSERT INTO user_api_tokens (
        id, user_id, name, prefix, token_digest, scopes, allowed_ips, allowed_project_ids, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *`,
      [
        input.id,
        input.user_id,
        input.name,
        input.prefix,
        input.token_digest,
        input.scopes,
        input.allowed_ips ?? [],
        input.allowed_project_ids ?? [],
        input.expires_at,
      ]
    );
    return this.mapApiToken(res.rows[0]);
  }

  async listUserApiTokens(userId: string): Promise<UserApiTokenRecord[]> {
    const res = await this.queryObserved(
      'list_user_api_tokens',
      'SELECT * FROM user_api_tokens WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100',
      [userId]
    );
    return res.rows.map((r) => this.mapApiToken(r));
  }

  async listAllUserApiTokens(limit = 300): Promise<AdminUserApiTokenRecord[]> {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const res = await this.queryObserved(
      'list_all_user_api_tokens',
      `SELECT t.*,
              u.name AS u_name, u.avatar_url AS u_avatar_url,
              u.role AS u_role, u.enabled AS u_enabled
       FROM user_api_tokens t
       JOIN users u ON u.id = t.user_id
       ORDER BY t.created_at DESC
       LIMIT $1`,
      [safeLimit]
    );
    return res.rows.map((r) => ({
      ...this.mapApiToken(r),
      user_name: String(r.u_name ?? ''),
      user_avatar_url: String(r.u_avatar_url ?? ''),
      user_role: String(r.u_role) as UserRole,
      user_enabled: Boolean(r.u_enabled),
    }));
  }

  async getUserApiTokenByDigest(digest: string): Promise<UserApiTokenWithUser | null> {
    const res = await this.queryObserved(
      'get_user_api_token_by_digest',
      `SELECT t.*,
              u.id AS u_id, u.provider AS u_provider, u.subject AS u_subject,
              u.tenant_key AS u_tenant_key, u.name AS u_name, u.avatar_url AS u_avatar_url,
              u.role AS u_role, u.enabled AS u_enabled, u.last_login_at AS u_last_login_at,
              u.created_at AS u_created_at
       FROM user_api_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token_digest = $1
         AND t.revoked_at IS NULL
         AND (t.expires_at IS NULL OR t.expires_at > now())
         AND u.enabled = true
       LIMIT 1`,
      [digest]
    );
    const row = res.rows[0];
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
        enabled: Boolean(row.u_enabled),
        last_login_at: row.u_last_login_at
          ? new Date(String(row.u_last_login_at)).toISOString()
          : null,
        created_at: new Date(String(row.u_created_at)).toISOString(),
      },
    };
  }

  async touchUserApiToken(tokenId: string, clientIp?: string): Promise<void> {
    if (clientIp) {
      await this.queryObserved(
        'touch_user_api_token',
        'UPDATE user_api_tokens SET last_used_at = now(), last_used_ip = $2 WHERE id = $1',
        [tokenId, clientIp.slice(0, 64)]
      );
      return;
    }
    await this.queryObserved(
      'touch_user_api_token',
      'UPDATE user_api_tokens SET last_used_at = now() WHERE id = $1',
      [tokenId]
    );
  }

  async updateUserApiToken(
    tokenId: string,
    patch: UpdateUserApiTokenInput,
    userId?: string
  ): Promise<UserApiTokenRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.name !== undefined) {
      params.push(patch.name.slice(0, 128));
      sets.push(`name = $${params.length}`);
    }
    if (patch.allowed_ips !== undefined) {
      params.push(patch.allowed_ips);
      sets.push(`allowed_ips = $${params.length}`);
    }
    if (patch.allowed_project_ids !== undefined) {
      params.push(patch.allowed_project_ids);
      sets.push(`allowed_project_ids = $${params.length}`);
    }
    if (sets.length === 0) {
      const existing = userId
        ? await this.queryObserved(
            'get_user_api_token',
            'SELECT * FROM user_api_tokens WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL LIMIT 1',
            [tokenId, userId]
          )
        : await this.queryObserved(
            'get_user_api_token',
            'SELECT * FROM user_api_tokens WHERE id = $1 AND revoked_at IS NULL LIMIT 1',
            [tokenId]
          );
      return existing.rows[0] ? this.mapApiToken(existing.rows[0]) : null;
    }

    params.push(tokenId);
    const idIdx = params.length;
    let whereClause = `id = $${idIdx} AND revoked_at IS NULL`;
    if (userId) {
      params.push(userId);
      whereClause += ` AND user_id = $${params.length}`;
    }
    const res = await this.queryObserved(
      'update_user_api_token',
      `UPDATE user_api_tokens SET ${sets.join(', ')} WHERE ${whereClause} RETURNING *`,
      params
    );
    return res.rows[0] ? this.mapApiToken(res.rows[0]) : null;
  }

  async revokeUserApiToken(tokenId: string, userId?: string): Promise<boolean> {
    const res = userId
      ? await this.queryObserved(
          'revoke_user_api_token',
          'UPDATE user_api_tokens SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
          [tokenId, userId]
        )
      : await this.queryObserved(
          'revoke_user_api_token',
          'UPDATE user_api_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
          [tokenId]
        );
    return (res.rowCount ?? 0) > 0;
  }

  async listProjectMembers(projectId: string): Promise<ProjectMemberRecord[]> {
    const res = await this.queryObserved(
      'list_project_members',
      `SELECT pm.*, u.name AS user_name, u.avatar_url AS user_avatar_url
       FROM project_members pm
       JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = $1
       ORDER BY pm.created_at ASC`,
      [projectId]
    );
    return res.rows.map((r) => ({
      project_id: String(r.project_id),
      user_id: String(r.user_id),
      user_name: String(r.user_name ?? ''),
      user_avatar_url: String(r.user_avatar_url ?? ''),
      role: String(r.role) as ProjectMemberRole,
      added_by: String(r.added_by ?? ''),
      created_at: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async listMembershipsForUser(
    userId: string
  ): Promise<Array<{ project_id: string; role: ProjectMemberRole }>> {
    const res = await this.queryObserved(
      'list_memberships_for_user',
      'SELECT project_id, role FROM project_members WHERE user_id = $1',
      [userId]
    );
    return res.rows.map((r) => ({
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
    const res = await this.queryObserved(
      'upsert_project_member',
      `INSERT INTO project_members (project_id, user_id, role, added_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, user_id)
       DO UPDATE SET role = EXCLUDED.role, added_by = EXCLUDED.added_by
       RETURNING *`,
      [input.project_id, input.user_id, input.role, input.added_by]
    );
    const user = await this.getUserById(input.user_id);
    return {
      project_id: input.project_id,
      user_id: input.user_id,
      user_name: user?.name ?? input.user_id,
      user_avatar_url: user?.avatar_url ?? '',
      role: input.role,
      added_by: input.added_by,
      created_at: new Date(String(res.rows[0].created_at)).toISOString(),
    };
  }

  async removeProjectMember(projectId: string, userId: string): Promise<boolean> {
    const res = await this.queryObserved(
      'remove_project_member',
      'DELETE FROM project_members WHERE project_id = $1 AND user_id = $2',
      [projectId, userId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async createProjectInvite(input: CreateProjectInviteInput): Promise<ProjectInviteRecord> {
    const res = await this.queryObserved(
      'create_project_invite',
      `INSERT INTO project_invites (
        id, project_id, token_digest, role, created_by, created_by_name,
        max_uses, use_count, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)
      RETURNING *`,
      [
        input.id,
        input.project_id,
        input.token_digest,
        input.role,
        input.created_by,
        input.created_by_name,
        input.max_uses,
        input.expires_at,
      ]
    );
    return this.mapInvite(res.rows[0]);
  }

  async listProjectInvites(projectId: string): Promise<ProjectInviteRecord[]> {
    const res = await this.queryObserved(
      'list_project_invites',
      'SELECT * FROM project_invites WHERE project_id = $1 ORDER BY created_at DESC LIMIT 50',
      [projectId]
    );
    return res.rows.map((r) => this.mapInvite(r));
  }

  async revokeProjectInvite(projectId: string, inviteId: string): Promise<boolean> {
    const res = await this.queryObserved(
      'revoke_project_invite',
      'UPDATE project_invites SET revoked_at = now() WHERE id = $1 AND project_id = $2 AND revoked_at IS NULL',
      [inviteId, projectId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async redeemProjectInvite(
    tokenDigest: string,
    userId: string
  ): Promise<RedeemInviteResult | null> {
    const start = performance.now();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const invRes = await client.query(
        `SELECT * FROM project_invites
         WHERE token_digest = $1
           AND revoked_at IS NULL
           AND expires_at > now()
           AND use_count < max_uses
         FOR UPDATE`,
        [tokenDigest]
      );
      const invite = invRes.rows[0];
      if (!invite) {
        await client.query('ROLLBACK');
        this.observeOp('redeem_project_invite', start, 'ok');
        return null;
      }

      const projectId = String(invite.project_id);
      const inviteRole = String(invite.role) as ProjectMemberRole;
      const inviteId = String(invite.id);

      // Project owner already has full access: do not pollute project_members or burn a use
      const projRes = await client.query('SELECT owner_user_id FROM projects WHERE id = $1 LIMIT 1', [
        projectId,
      ]);
      if (projRes.rows[0]?.owner_user_id && String(projRes.rows[0].owner_user_id) === userId) {
        await client.query('COMMIT');
        this.observeOp('redeem_project_invite', start, 'ok');
        return { project_id: projectId, role: 'editor', invite_id: inviteId };
      }

      const memRes = await client.query(
        'SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1',
        [projectId, userId]
      );
      const effectiveRole: ProjectMemberRole =
        memRes.rows[0]?.role === 'editor' || inviteRole === 'editor' ? 'editor' : 'viewer';

      if (memRes.rows[0]?.role === effectiveRole) {
        await client.query('COMMIT');
        this.observeOp('redeem_project_invite', start, 'ok');
        return { project_id: projectId, role: effectiveRole, invite_id: inviteId };
      }

      await client.query(
        `INSERT INTO project_members (project_id, user_id, role, added_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (project_id, user_id)
         DO UPDATE SET role = EXCLUDED.role`,
        [projectId, userId, effectiveRole, String(invite.created_by ?? '')]
      );

      await client.query('UPDATE project_invites SET use_count = use_count + 1 WHERE id = $1', [
        inviteId,
      ]);

      await client.query('COMMIT');
      this.observeOp('redeem_project_invite', start, 'ok');
      return { project_id: projectId, role: effectiveRole, invite_id: inviteId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      this.observeOp('redeem_project_invite', start, 'error');
      this.logger?.error('PostgreSQL redeemProjectInvite transaction failed', { err });
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    this.unsubMetrics?.();
    await this.pool.end();
  }

  // ==================== Route B1: Error Issue Triage State ====================

  async upsertErrorIssues(items: ErrorIssueUpsertInput[]): Promise<ErrorIssueUpsertResult> {
    if (items.length === 0) return { regressed: [] };
    const start = performance.now();
    const regressed: ErrorIssueUpsertResult['regressed'] = [];
    const dedup = new Map<string, ErrorIssueUpsertInput>();
    for (const item of items) {
      const k = `${item.project_id}\0${item.fingerprint}`;
      const prev = dedup.get(k);
      if (!prev || item.event_time > prev.event_time) {
        dedup.set(k, item);
      }
    }

    // Sort deterministically by (project_id, fingerprint) to avoid lock-order deadlocks across worker replicas
    const orderedItems = Array.from(dedup.entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, v]) => v);

    try {
      for (const item of orderedItems) {
        const existingRes = await this.pool.query(
          `SELECT status, resolved_in_release, resolved_at, first_seen_at, first_seen_release
           FROM error_issues
           WHERE project_id = $1 AND fingerprint = $2
           LIMIT 1`,
          [item.project_id, item.fingerprint]
        );
        const existing = existingRes.rows[0] as Record<string, unknown> | undefined;
        let nextStatus: ErrorIssueStatus = existing
          ? (String(existing.status) as ErrorIssueStatus)
          : 'open';
        const resolvedInRelease = existing ? String(existing.resolved_in_release ?? '') : '';
        const resolvedAt =
          existing && existing.resolved_at
            ? new Date(String(existing.resolved_at)).toISOString()
            : null;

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

        await this.pool.query(
          `INSERT INTO error_issues (
             project_id, fingerprint, title, culprit, event_name, status, level,
             first_seen_at, last_seen_at, first_seen_release, last_seen_release,
             sample_session_id, sample_event_id, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $8::timestamptz, $9, $9, $10, $11, now())
           ON CONFLICT (project_id, fingerprint)
           DO UPDATE SET
             title = CASE WHEN error_issues.title = '' THEN EXCLUDED.title ELSE error_issues.title END,
             culprit = CASE WHEN EXCLUDED.culprit != '' THEN EXCLUDED.culprit ELSE error_issues.culprit END,
             status = $6,
             first_seen_at = LEAST(error_issues.first_seen_at, EXCLUDED.first_seen_at),
             last_seen_at = GREATEST(error_issues.last_seen_at, EXCLUDED.last_seen_at),
             first_seen_release = CASE WHEN error_issues.first_seen_release = '' THEN EXCLUDED.first_seen_release ELSE error_issues.first_seen_release END,
             last_seen_release = CASE WHEN EXCLUDED.last_seen_release != '' THEN EXCLUDED.last_seen_release ELSE error_issues.last_seen_release END,
             sample_session_id = CASE WHEN EXCLUDED.sample_session_id != '' THEN EXCLUDED.sample_session_id ELSE error_issues.sample_session_id END,
             sample_event_id = CASE WHEN EXCLUDED.sample_event_id != '' THEN EXCLUDED.sample_event_id ELSE error_issues.sample_event_id END,
             updated_at = now()`,
          [
            item.project_id,
            item.fingerprint,
            item.title.slice(0, 256),
            item.culprit.slice(0, 512),
            item.event_name.slice(0, 64),
            nextStatus,
            item.level ?? 'error',
            item.event_time,
            item.release_version.slice(0, 128),
            item.session_id.slice(0, 128),
            item.event_id.slice(0, 128),
          ]
        );
      }
      this.observeOp('upsert_error_issues', start, 'ok');
      return { regressed };
    } catch (err) {
      this.observeOp('upsert_error_issues', start, 'error');
      throw err;
    }
  }

  async listErrorIssuesMeta(
    projectId: string,
    fingerprints?: string[]
  ): Promise<ErrorIssueRecord[]> {
    const start = performance.now();
    try {
      const hasList = Array.isArray(fingerprints) && fingerprints.length > 0;
      const res = hasList
        ? await this.pool.query(
            `SELECT ei.*, COALESCE(u.name, '') AS assignee_name
             FROM error_issues ei
             LEFT JOIN users u ON u.id = ei.assignee_user_id AND ei.assignee_user_id != ''
             WHERE ei.project_id = $1 AND ei.fingerprint = ANY($2::text[])
             ORDER BY ei.last_seen_at DESC`,
            [projectId, fingerprints]
          )
        : await this.pool.query(
            `SELECT ei.*, COALESCE(u.name, '') AS assignee_name
             FROM error_issues ei
             LEFT JOIN users u ON u.id = ei.assignee_user_id AND ei.assignee_user_id != ''
             WHERE ei.project_id = $1
             ORDER BY ei.last_seen_at DESC
             LIMIT 1000`,
            [projectId]
          );
      this.observeOp('list_error_issues_meta', start, 'ok');
      return res.rows.map((r) => this.mapErrorIssue(r));
    } catch (err) {
      this.observeOp('list_error_issues_meta', start, 'error');
      throw err;
    }
  }

  async getErrorIssueMeta(projectId: string, fingerprint: string): Promise<ErrorIssueRecord | null> {
    const res = await this.queryObserved(
      'get_error_issue_meta',
      `SELECT ei.*, COALESCE(u.name, '') AS assignee_name
       FROM error_issues ei
       LEFT JOIN users u ON u.id = ei.assignee_user_id AND ei.assignee_user_id != ''
       WHERE ei.project_id = $1 AND ei.fingerprint = $2
       LIMIT 1`,
      [projectId, fingerprint]
    );
    return res.rows[0] ? this.mapErrorIssue(res.rows[0]) : null;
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
      await this.queryObserved(
        'update_error_issue',
        `INSERT INTO error_issues (
           project_id, fingerprint, title, culprit, event_name, status, level, assignee_user_id,
           first_seen_at, last_seen_at, first_seen_release, last_seen_release,
           resolved_in_release, resolved_at, ignored_until,
           sample_session_id, sample_event_id, note, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8,
           $9::timestamptz, $10::timestamptz, $11, $12,
           $13, $14::timestamptz, $15::timestamptz,
           $16, $17, $18, now()
         )
         ON CONFLICT (project_id, fingerprint) DO UPDATE SET
           status = EXCLUDED.status,
           level = EXCLUDED.level,
           assignee_user_id = EXCLUDED.assignee_user_id,
           resolved_in_release = EXCLUDED.resolved_in_release,
           resolved_at = EXCLUDED.resolved_at,
           ignored_until = EXCLUDED.ignored_until,
           note = EXCLUDED.note,
           updated_at = now()`,
        [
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
        ]
      );
      return this.getErrorIssueMeta(projectId, fingerprint);
    }

    await this.queryObserved(
      'update_error_issue',
      `UPDATE error_issues
       SET status = $3,
           level = $4,
           assignee_user_id = $5,
           resolved_in_release = $6,
           resolved_at = $7::timestamptz,
           ignored_until = $8::timestamptz,
           note = $9,
           updated_at = now()
       WHERE project_id = $1 AND fingerprint = $2`,
      [
        projectId,
        fingerprint,
        nextStatus,
        nextLevel,
        nextAssignee,
        nextResolvedRelease.slice(0, 128),
        nextResolvedAt,
        nextIgnoredUntil,
        nextNote.slice(0, 4000),
      ]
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

  // ==================== Route B2: Release SourceMaps & Symbolication Cache ====================

  async upsertReleaseSourceMap(input: UpsertSourceMapInput): Promise<ReleaseSourceMapRecord> {
    const id = input.id ?? `sm_${crypto.randomBytes(8).toString('hex')}`;
    const res = await this.queryObserved(
      'upsert_release_sourcemap',
      `INSERT INTO release_sourcemaps (
         id, project_id, release_version, file_name, url_path, debug_id,
         object_key, byte_size, sha256, uploaded_by, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
       ON CONFLICT (project_id, release_version, url_path) DO UPDATE SET
         file_name = EXCLUDED.file_name,
         debug_id = EXCLUDED.debug_id,
         object_key = EXCLUDED.object_key,
         byte_size = EXCLUDED.byte_size,
         sha256 = EXCLUDED.sha256,
         uploaded_by = EXCLUDED.uploaded_by,
         created_at = now()
       RETURNING *`,
      [
        id,
        input.project_id,
        input.release_version.slice(0, 128),
        input.file_name.slice(0, 256),
        input.url_path.slice(0, 512),
        (input.debug_id ?? '').slice(0, 128),
        input.object_key.slice(0, 512),
        Math.max(0, Math.floor(input.byte_size)),
        input.sha256.slice(0, 64),
        input.uploaded_by.slice(0, 128),
      ]
    );
    // Invalidate cached frames for this release since a map was uploaded/replaced
    await this.queryObserved(
      'invalidate_symbolicated_frames_cache',
      `DELETE FROM symbolicated_frames_cache WHERE project_id = $1 AND release_version = $2`,
      [input.project_id, input.release_version.slice(0, 128)]
    );
    return this.mapSourceMap(res.rows[0]);
  }

  async listReleaseSourceMaps(
    projectId: string,
    releaseVersion?: string
  ): Promise<ReleaseSourceMapRecord[]> {
    const res = releaseVersion
      ? await this.queryObserved(
          'list_release_sourcemaps',
          `SELECT * FROM release_sourcemaps WHERE project_id = $1 AND release_version = $2 ORDER BY created_at DESC`,
          [projectId, releaseVersion]
        )
      : await this.queryObserved(
          'list_release_sourcemaps',
          `SELECT * FROM release_sourcemaps WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1000`,
          [projectId]
        );
    return res.rows.map((r) => this.mapSourceMap(r));
  }

  async findSourceMapForFrame(
    projectId: string,
    releaseVersion: string,
    urlPathOrFile: string,
    debugId?: string
  ): Promise<ReleaseSourceMapRecord | null> {
    if (debugId && debugId.trim()) {
      const byDebug = await this.queryObserved(
        'find_sourcemap_by_debug_id',
        `SELECT * FROM release_sourcemaps WHERE project_id = $1 AND debug_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [projectId, debugId.trim()]
      );
      if (byDebug.rows[0]) return this.mapSourceMap(byDebug.rows[0]);
    }
    if (!releaseVersion || !releaseVersion.trim()) return null;
    const candidates = await this.listReleaseSourceMaps(projectId, releaseVersion.trim());
    return pickBestSourceMapMatch(candidates, urlPathOrFile);
  }

  async deleteReleaseSourceMaps(
    projectId: string,
    releaseVersion: string
  ): Promise<{ deletedCount: number; deletedObjectKeys: string[] }> {
    const existing = await this.listReleaseSourceMaps(projectId, releaseVersion);
    if (existing.length === 0) return { deletedCount: 0, deletedObjectKeys: [] };
    await this.queryObserved(
      'delete_release_sourcemaps',
      `DELETE FROM release_sourcemaps WHERE project_id = $1 AND release_version = $2`,
      [projectId, releaseVersion]
    );
    await this.queryObserved(
      'invalidate_symbolicated_frames_cache',
      `DELETE FROM symbolicated_frames_cache WHERE project_id = $1 AND release_version = $2`,
      [projectId, releaseVersion]
    );
    return {
      deletedCount: existing.length,
      deletedObjectKeys: existing.map((m) => m.object_key),
    };
  }

  async getSymbolicatedFramesCache(
    projectId: string,
    releaseVersion: string,
    frameHashes: string[]
  ): Promise<Map<string, SymbolicatedFrameCacheEntry>> {
    const map = new Map<string, SymbolicatedFrameCacheEntry>();
    if (frameHashes.length === 0) return map;
    const res = await this.queryObserved(
      'get_symbolicated_frames_cache',
      `SELECT * FROM symbolicated_frames_cache
       WHERE project_id = $1 AND release_version = $2 AND frame_hash = ANY($3::text[])`,
      [projectId, releaseVersion, frameHashes]
    );
    for (const r of res.rows) {
      let source_context: ErrorStackFrameSourceContext | undefined;
      if (r.context_json) {
        try {
          source_context = JSON.parse(String(r.context_json)) as ErrorStackFrameSourceContext;
        } catch {
          source_context = undefined;
        }
      }
      map.set(String(r.frame_hash), {
        project_id: String(r.project_id),
        release_version: String(r.release_version),
        frame_hash: String(r.frame_hash),
        orig_file: String(r.orig_file),
        orig_fn: String(r.orig_fn ?? ''),
        orig_line: Number(r.orig_line ?? 0),
        orig_col: Number(r.orig_col ?? 0),
        source_context,
        sourcemap_id: String(r.sourcemap_id ?? ''),
      });
    }
    return map;
  }

  async upsertSymbolicatedFramesCache(entries: SymbolicatedFrameCacheEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const start = performance.now();
    try {
      for (const e of entries) {
        await this.pool.query(
          `INSERT INTO symbolicated_frames_cache (
             project_id, release_version, frame_hash, orig_file, orig_fn,
             orig_line, orig_col, context_json, sourcemap_id, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
           ON CONFLICT (project_id, release_version, frame_hash) DO UPDATE SET
             orig_file = EXCLUDED.orig_file,
             orig_fn = EXCLUDED.orig_fn,
             orig_line = EXCLUDED.orig_line,
             orig_col = EXCLUDED.orig_col,
             context_json = EXCLUDED.context_json,
             sourcemap_id = EXCLUDED.sourcemap_id,
             created_at = now()`,
          [
            e.project_id,
            e.release_version,
            e.frame_hash,
            e.orig_file.slice(0, 512),
            e.orig_fn.slice(0, 256),
            e.orig_line,
            e.orig_col,
            e.source_context ? JSON.stringify(e.source_context) : '',
            e.sourcemap_id.slice(0, 64),
          ]
        );
      }
      this.observeOp('upsert_symbolicated_frames_cache', start, 'ok');
    } catch (err) {
      this.observeOp('upsert_symbolicated_frames_cache', start, 'error');
      throw err;
    }
  }

  // ==================== Route B2: Project Alert Rules & Delivery Audit ====================

  async listProjectAlertRules(projectId: string): Promise<ProjectAlertRuleRecord[]> {
    const res = await this.queryObserved(
      'list_project_alert_rules',
      `SELECT * FROM project_alert_rules WHERE project_id = $1 ORDER BY created_at DESC`,
      [projectId]
    );
    return res.rows.map((r) => this.mapAlertRule(r));
  }

  async getProjectAlertRule(
    projectId: string,
    ruleId: string
  ): Promise<ProjectAlertRuleRecord | null> {
    const res = await this.queryObserved(
      'get_project_alert_rule',
      `SELECT * FROM project_alert_rules WHERE project_id = $1 AND id = $2 LIMIT 1`,
      [projectId, ruleId]
    );
    return res.rows[0] ? this.mapAlertRule(res.rows[0]) : null;
  }

  async createProjectAlertRule(
    projectId: string,
    input: ProjectAlertRuleInput
  ): Promise<ProjectAlertRuleRecord> {
    const id = `alr_${crypto.randomBytes(8).toString('hex')}`;
    const res = await this.queryObserved(
      'create_project_alert_rule',
      `INSERT INTO project_alert_rules (
         id, project_id, name, rule_type, enabled, channel, webhook_url,
         window_minutes, cooldown_minutes, threshold_count, threshold_rate_pct, threshold_latency_ms,
         brand_filter, module_filter, api_route_filter, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, now(), now())
       RETURNING *`,
      [
        id,
        projectId,
        input.name.slice(0, 128),
        input.rule_type,
        input.enabled !== false,
        input.channel ?? 'feishu',
        input.webhook_url.slice(0, 1024),
        input.window_minutes ?? 5,
        input.cooldown_minutes ?? 30,
        input.threshold_count ?? 20,
        input.threshold_rate_pct ?? 5,
        input.threshold_latency_ms ?? 2500,
        (input.brand_filter ?? '').slice(0, 128),
        (input.module_filter ?? '').slice(0, 256),
        (input.api_route_filter ?? '').slice(0, 256),
      ]
    );
    return this.mapAlertRule(res.rows[0]);
  }

  async updateProjectAlertRule(
    projectId: string,
    ruleId: string,
    patch: Partial<ProjectAlertRuleInput>
  ): Promise<ProjectAlertRuleRecord | null> {
    const existing = await this.getProjectAlertRule(projectId, ruleId);
    if (!existing) return null;
    const res = await this.queryObserved(
      'update_project_alert_rule',
      `UPDATE project_alert_rules
       SET name = $3, rule_type = $4, enabled = $5, channel = $6, webhook_url = $7,
           window_minutes = $8, cooldown_minutes = $9, threshold_count = $10,
           threshold_rate_pct = $11, threshold_latency_ms = $12,
           brand_filter = $13, module_filter = $14, api_route_filter = $15,
           updated_at = now()
       WHERE project_id = $1 AND id = $2
       RETURNING *`,
      [
        projectId,
        ruleId,
        (patch.name ?? existing.name).slice(0, 128),
        patch.rule_type ?? existing.rule_type,
        patch.enabled !== undefined ? patch.enabled : existing.enabled,
        patch.channel ?? existing.channel,
        (patch.webhook_url ?? existing.webhook_url).slice(0, 1024),
        patch.window_minutes ?? existing.window_minutes,
        patch.cooldown_minutes ?? existing.cooldown_minutes,
        patch.threshold_count ?? existing.threshold_count,
        patch.threshold_rate_pct ?? existing.threshold_rate_pct,
        patch.threshold_latency_ms ?? existing.threshold_latency_ms,
        (patch.brand_filter ?? existing.brand_filter).slice(0, 128),
        (patch.module_filter ?? existing.module_filter).slice(0, 256),
        (patch.api_route_filter ?? existing.api_route_filter).slice(0, 256),
      ]
    );
    return res.rows[0] ? this.mapAlertRule(res.rows[0]) : null;
  }

  async deleteProjectAlertRule(projectId: string, ruleId: string): Promise<boolean> {
    const res = await this.queryObserved(
      'delete_project_alert_rule',
      `DELETE FROM project_alert_rules WHERE project_id = $1 AND id = $2`,
      [projectId, ruleId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listProjectIdsWithEnabledAlertRules(): Promise<string[]> {
    const res = await this.queryObserved(
      'list_project_ids_with_enabled_alert_rules',
      `SELECT DISTINCT project_id FROM project_alert_rules WHERE enabled = true ORDER BY project_id ASC`
    );
    return res.rows.map((r) => String(r.project_id));
  }

  async markProjectAlertRuleTriggered(
    projectId: string,
    ruleId: string,
    triggeredAtIso: string
  ): Promise<void> {
    await this.queryObserved(
      'mark_project_alert_rule_triggered',
      `UPDATE project_alert_rules SET last_triggered_at = $3::timestamptz, updated_at = now()
       WHERE project_id = $1 AND id = $2`,
      [projectId, ruleId, triggeredAtIso]
    );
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
    const res = await this.queryObserved(
      'claim_project_alert_rule_trigger',
      `UPDATE project_alert_rules
       SET last_triggered_at = $3::timestamptz, updated_at = now()
       WHERE project_id = $1
         AND id = $2
         AND enabled = true
         AND (last_triggered_at IS NULL OR last_triggered_at <= $4::timestamptz)
       RETURNING id`,
      [projectId, ruleId, triggeredAtIso, cutoffIso]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async recordProjectAlertEvent(
    input: CreateProjectAlertEventInput
  ): Promise<ProjectAlertEventRecord> {
    const id = input.id ?? `ale_${crypto.randomBytes(8).toString('hex')}`;
    const res = await this.queryObserved(
      'record_project_alert_event',
      `INSERT INTO project_alert_events (
         id, rule_id, project_id, rule_type, severity, title, message,
         fingerprint, metric_value, threshold_value, delivered, delivery_error, triggered_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE($13::timestamptz, now()))
       RETURNING *`,
      [
        id,
        input.rule_id,
        input.project_id,
        input.rule_type,
        input.severity,
        input.title.slice(0, 256),
        input.message.slice(0, 4000),
        input.fingerprint.slice(0, 128),
        input.metric_value.slice(0, 128),
        input.threshold_value.slice(0, 128),
        input.delivered,
        (input.delivery_error ?? '').slice(0, 1024),
        input.triggered_at ?? null,
      ]
    );
    return this.mapAlertEvent(res.rows[0]);
  }

  async listProjectAlertEvents(
    projectId: string,
    limit = 30
  ): Promise<ProjectAlertEventRecord[]> {
    const res = await this.queryObserved(
      'list_project_alert_events',
      `SELECT * FROM project_alert_events WHERE project_id = $1 ORDER BY triggered_at DESC LIMIT $2`,
      [projectId, Math.max(1, Math.min(200, limit))]
    );
    return res.rows.map((r) => this.mapAlertEvent(r));
  }

  private mapSourceMap(row: Record<string, unknown>): ReleaseSourceMapRecord {
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      release_version: String(row.release_version),
      file_name: String(row.file_name),
      url_path: String(row.url_path),
      debug_id: String(row.debug_id ?? ''),
      object_key: String(row.object_key),
      byte_size: Number(row.byte_size ?? 0),
      sha256: String(row.sha256),
      uploaded_by: String(row.uploaded_by ?? ''),
      created_at: new Date(String(row.created_at)).toISOString(),
    };
  }

  private mapAlertRule(row: Record<string, unknown>): ProjectAlertRuleRecord {
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      name: String(row.name),
      rule_type: String(row.rule_type) as ProjectAlertRuleType,
      enabled: Boolean(row.enabled),
      channel: String(row.channel || 'feishu') as ProjectAlertChannel,
      webhook_url: String(row.webhook_url),
      window_minutes: Number(row.window_minutes ?? 5),
      cooldown_minutes: Number(row.cooldown_minutes ?? 30),
      threshold_count: Number(row.threshold_count ?? 20),
      threshold_rate_pct: Number(row.threshold_rate_pct ?? 5),
      threshold_latency_ms: Number(row.threshold_latency_ms ?? 2500),
      brand_filter: String(row.brand_filter ?? ''),
      module_filter: String(row.module_filter ?? ''),
      api_route_filter: String(row.api_route_filter ?? ''),
      last_triggered_at: row.last_triggered_at
        ? new Date(String(row.last_triggered_at)).toISOString()
        : null,
      created_at: new Date(String(row.created_at)).toISOString(),
      updated_at: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private mapAlertEvent(row: Record<string, unknown>): ProjectAlertEventRecord {
    return {
      id: String(row.id),
      rule_id: String(row.rule_id),
      project_id: String(row.project_id),
      rule_type: String(row.rule_type) as ProjectAlertRuleType,
      severity: String(row.severity || 'warning') as 'warning' | 'critical',
      title: String(row.title),
      message: String(row.message),
      fingerprint: String(row.fingerprint ?? ''),
      metric_value: String(row.metric_value ?? ''),
      threshold_value: String(row.threshold_value ?? ''),
      delivered: Boolean(row.delivered),
      delivery_error: String(row.delivery_error ?? ''),
      triggered_at: new Date(String(row.triggered_at)).toISOString(),
    };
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
      first_seen_at: new Date(String(row.first_seen_at)).toISOString(),
      last_seen_at: new Date(String(row.last_seen_at)).toISOString(),
      first_seen_release: String(row.first_seen_release ?? ''),
      last_seen_release: String(row.last_seen_release ?? ''),
      resolved_in_release: String(row.resolved_in_release ?? ''),
      resolved_at: row.resolved_at ? new Date(String(row.resolved_at)).toISOString() : null,
      ignored_until: row.ignored_until ? new Date(String(row.ignored_until)).toISOString() : null,
      sample_session_id: String(row.sample_session_id ?? ''),
      sample_event_id: String(row.sample_event_id ?? ''),
      note: String(row.note ?? ''),
      updated_at: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private mapProject(row: Record<string, unknown>): ProjectConfig {
    return {
      id: String(row.id),
      name: String(row.name),
      environment: String(row.environment || 'prod') as ProjectEnvironment,
      visibility: String(row.visibility || 'private') as ProjectVisibility,
      owner_user_id: String(row.owner_user_id ?? ''),
      owner_name: String(row.owner_name ?? ''),
      public_api_key: String(row.public_api_key),
      allowed_origins: Array.isArray(row.allowed_origins)
        ? row.allowed_origins.map(String)
        : ['*'],
      replay_mode: String(row.replay_mode) as ReplayMode,
      replay_sample_rate: Number(row.replay_sample_rate),
      rate_limit_qps: Number(row.rate_limit_qps),
      retention_days: Number(row.retention_days),
      trace_url_template: String(row.trace_url_template ?? ''),
      created_at: new Date(String(row.created_at)).toISOString(),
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
      enabled: Boolean(row.enabled),
      last_login_at: row.last_login_at ? new Date(String(row.last_login_at)).toISOString() : null,
      created_at: new Date(String(row.created_at)).toISOString(),
    };
  }

  private mapApiToken(row: Record<string, unknown>): UserApiTokenRecord {
    return {
      id: String(row.id),
      user_id: String(row.user_id),
      name: String(row.name),
      prefix: String(row.prefix),
      scopes: Array.isArray(row.scopes)
        ? (row.scopes.map(String) as ApiTokenScope[])
        : ['read', 'write'],
      allowed_ips: Array.isArray(row.allowed_ips) ? row.allowed_ips.map(String) : [],
      allowed_project_ids: Array.isArray(row.allowed_project_ids)
        ? row.allowed_project_ids.map(String)
        : [],
      last_used_ip: String(row.last_used_ip ?? ''),
      created_at: new Date(String(row.created_at)).toISOString(),
      last_used_at: row.last_used_at ? new Date(String(row.last_used_at)).toISOString() : null,
      expires_at: row.expires_at ? new Date(String(row.expires_at)).toISOString() : null,
      revoked_at: row.revoked_at ? new Date(String(row.revoked_at)).toISOString() : null,
    };
  }

  private mapWorkspaceInvite(row: Record<string, unknown>): WorkspaceInviteRecord {
    return {
      id: String(row.id),
      role: String(row.role) as UserRole,
      note: String(row.note ?? ''),
      created_by: String(row.created_by ?? ''),
      created_by_name: String(row.created_by_name ?? ''),
      max_uses: Number(row.max_uses),
      use_count: Number(row.use_count),
      expires_at: new Date(String(row.expires_at)).toISOString(),
      revoked_at: row.revoked_at ? new Date(String(row.revoked_at)).toISOString() : null,
      created_at: new Date(String(row.created_at)).toISOString(),
    };
  }

  private mapInvite(row: Record<string, unknown>): ProjectInviteRecord {
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      role: String(row.role) as ProjectMemberRole,
      created_by: String(row.created_by ?? ''),
      created_by_name: String(row.created_by_name ?? ''),
      max_uses: Number(row.max_uses),
      use_count: Number(row.use_count),
      expires_at: new Date(String(row.expires_at)).toISOString(),
      revoked_at: row.revoked_at ? new Date(String(row.revoked_at)).toISOString() : null,
      created_at: new Date(String(row.created_at)).toISOString(),
    };
  }

  // ==================== Cybersecurity Control Plane ====================

  private mapSecurityConfig(row: Record<string, unknown>): ProjectSecurityConfig {
    const rawT =
      typeof row.risk_thresholds_json === 'string'
        ? (JSON.parse(row.risk_thresholds_json) as Record<string, unknown>)
        : ((row.risk_thresholds_json ?? {}) as Record<string, unknown>);
    const secretHash = String(row.server_secret_key_hash ?? '');
    return {
      project_id: String(row.project_id),
      enabled: Boolean(row.enabled),
      collect_csp: Boolean(row.collect_csp),
      collect_dom_tamper: Boolean(row.collect_dom_tamper),
      collect_sri: Boolean(row.collect_sri),
      collect_phishing: Boolean(row.collect_phishing),
      collect_exfil: Boolean(row.collect_exfil),
      collect_bot_signals: Boolean(row.collect_bot_signals),
      replay_on_security: Boolean(row.replay_on_security),
      replay_min_severity: String(row.replay_min_severity || 'high') as SecuritySeverity,
      allowed_hosts: Array.isArray(row.allowed_hosts) ? row.allowed_hosts.map(String) : [],
      allowed_script_domains: Array.isArray(row.allowed_script_domains)
        ? row.allowed_script_domains.map(String)
        : [],
      allowed_connect_domains: Array.isArray(row.allowed_connect_domains)
        ? row.allowed_connect_domains.map(String)
        : [],
      allowed_frame_ancestors: Array.isArray(row.allowed_frame_ancestors)
        ? row.allowed_frame_ancestors.map(String)
        : [],
      sensitive_routes: Array.isArray(row.sensitive_routes) ? row.sensitive_routes.map(String) : [],
      risk_thresholds: {
        observe: Number(rawT.observe ?? 30),
        challenge: Number(rawT.challenge ?? 60),
        block: Number(rawT.block ?? 80),
      },
      soar_webhook_url: String(row.soar_webhook_url ?? ''),
      ip_hash_salt_version: Number(row.ip_hash_salt_version ?? 1),
      has_server_secret_key: secretHash.length > 0,
      server_secret_key_prefix: String(row.server_secret_key_prefix ?? ''),
      updated_at: new Date(String(row.updated_at)).toISOString(),
    };
  }

  async getProjectSecurityConfig(projectId: string): Promise<ProjectSecurityConfig | null> {
    const res = await this.queryObserved(
      'get_project_security_config',
      'SELECT * FROM project_security_configs WHERE project_id = $1 LIMIT 1',
      [projectId]
    );
    return res.rows[0] ? this.mapSecurityConfig(res.rows[0]) : null;
  }

  async upsertProjectSecurityConfig(
    projectId: string,
    patch: ProjectSecurityConfigInput
  ): Promise<ProjectSecurityConfig> {
    const existing =
      (await this.getProjectSecurityConfig(projectId)) ?? buildDefaultProjectSecurityConfig(projectId);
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

    const res = await this.queryObserved(
      'upsert_project_security_config',
      `INSERT INTO project_security_configs (
        project_id, enabled, collect_csp, collect_dom_tamper, collect_sri,
        collect_phishing, collect_exfil, collect_bot_signals, replay_on_security,
        replay_min_severity, allowed_hosts, allowed_script_domains, allowed_connect_domains,
        allowed_frame_ancestors, sensitive_routes, risk_thresholds_json, soar_webhook_url,
        ip_hash_salt_version, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,now())
      ON CONFLICT (project_id) DO UPDATE SET
        enabled = EXCLUDED.enabled,
        collect_csp = EXCLUDED.collect_csp,
        collect_dom_tamper = EXCLUDED.collect_dom_tamper,
        collect_sri = EXCLUDED.collect_sri,
        collect_phishing = EXCLUDED.collect_phishing,
        collect_exfil = EXCLUDED.collect_exfil,
        collect_bot_signals = EXCLUDED.collect_bot_signals,
        replay_on_security = EXCLUDED.replay_on_security,
        replay_min_severity = EXCLUDED.replay_min_severity,
        allowed_hosts = EXCLUDED.allowed_hosts,
        allowed_script_domains = EXCLUDED.allowed_script_domains,
        allowed_connect_domains = EXCLUDED.allowed_connect_domains,
        allowed_frame_ancestors = EXCLUDED.allowed_frame_ancestors,
        sensitive_routes = EXCLUDED.sensitive_routes,
        risk_thresholds_json = EXCLUDED.risk_thresholds_json,
        soar_webhook_url = EXCLUDED.soar_webhook_url,
        updated_at = now()
      RETURNING *`,
      [
        projectId,
        merged.enabled,
        merged.collect_csp,
        merged.collect_dom_tamper,
        merged.collect_sri,
        merged.collect_phishing,
        merged.collect_exfil,
        merged.collect_bot_signals,
        merged.replay_on_security,
        merged.replay_min_severity,
        merged.allowed_hosts,
        merged.allowed_script_domains,
        merged.allowed_connect_domains,
        merged.allowed_frame_ancestors,
        merged.sensitive_routes,
        JSON.stringify(merged.risk_thresholds),
        merged.soar_webhook_url,
        merged.ip_hash_salt_version,
      ]
    );
    return this.mapSecurityConfig(res.rows[0]);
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
    const res = await this.queryObserved(
      'rotate_project_secret_key',
      `UPDATE project_security_configs
       SET server_secret_key_hash = $1, server_secret_key_prefix = $2, updated_at = now()
       WHERE project_id = $3 RETURNING *`,
      [digest, prefix, projectId]
    );
    return { secret_key: secretKey, prefix, config: this.mapSecurityConfig(res.rows[0]) };
  }

  async verifyProjectSecretKey(secretKey: string): Promise<ProjectConfig | null> {
    const trimmed = (secretKey || '').trim();
    if (!trimmed) return null;
    const digest = crypto.createHash('sha256').update(trimmed).digest('hex');
    const res = await this.queryObserved(
      'verify_project_secret_key',
      'SELECT project_id FROM project_security_configs WHERE server_secret_key_hash = $1 LIMIT 1',
      [digest]
    );
    const projectId = res.rows[0]?.project_id ? String(res.rows[0].project_id) : '';
    return projectId ? this.getProjectById(projectId) : null;
  }

  private mapSecurityRule(row: Record<string, unknown>): SecurityRiskRuleRecord {
    const filterJson =
      typeof row.filter_json === 'string'
        ? (JSON.parse(row.filter_json) as Record<string, string>)
        : ((row.filter_json ?? {}) as Record<string, string>);
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      name: String(row.name),
      rule_type: String(row.rule_type) as SecurityRuleType,
      enabled: Boolean(row.enabled),
      mode: String(row.mode || 'dry_run') as SecurityRuleMode,
      window_seconds: Number(row.window_seconds ?? 300),
      threshold_count: Number(row.threshold_count ?? 10),
      distinct_threshold: Number(row.distinct_threshold ?? 1),
      score_weight: Number(row.score_weight ?? 60),
      action: String(row.action || 'observe') as SecurityRiskAction,
      cooldown_minutes: Number(row.cooldown_minutes ?? 15),
      filter_json: filterJson,
      last_triggered_at: row.last_triggered_at
        ? new Date(String(row.last_triggered_at)).toISOString()
        : null,
      created_at: new Date(String(row.created_at)).toISOString(),
      updated_at: new Date(String(row.updated_at)).toISOString(),
    };
  }

  async listSecurityRiskRules(projectId: string): Promise<SecurityRiskRuleRecord[]> {
    const res = await this.queryObserved(
      'list_security_risk_rules',
      'SELECT * FROM security_risk_rules WHERE project_id = $1 ORDER BY created_at DESC',
      [projectId]
    );
    return res.rows.map((r) => this.mapSecurityRule(r));
  }

  async createSecurityRiskRule(
    projectId: string,
    input: SecurityRiskRuleInput
  ): Promise<SecurityRiskRuleRecord> {
    const id = `srule_${crypto.randomBytes(8).toString('hex')}`;
    const res = await this.queryObserved(
      'create_security_risk_rule',
      `INSERT INTO security_risk_rules (
        id, project_id, name, rule_type, enabled, mode, window_seconds,
        threshold_count, distinct_threshold, score_weight, action,
        cooldown_minutes, filter_json, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,now(),now())
      RETURNING *`,
      [
        id,
        projectId,
        input.name.slice(0, 128),
        input.rule_type,
        input.enabled ?? true,
        input.mode ?? 'dry_run',
        input.window_seconds ?? 300,
        input.threshold_count ?? 10,
        input.distinct_threshold ?? 1,
        input.score_weight ?? 60,
        input.action ?? 'observe',
        input.cooldown_minutes ?? 15,
        JSON.stringify(input.filter_json ?? {}),
      ]
    );
    return this.mapSecurityRule(res.rows[0]);
  }

  async updateSecurityRiskRule(
    projectId: string,
    ruleId: string,
    patch: Partial<SecurityRiskRuleInput>
  ): Promise<SecurityRiskRuleRecord | null> {
    const prev = await this.queryObserved(
      'get_security_risk_rule',
      'SELECT * FROM security_risk_rules WHERE project_id = $1 AND id = $2',
      [projectId, ruleId]
    );
    if (!prev.rows[0]) return null;
    const existing = this.mapSecurityRule(prev.rows[0]);
    const res = await this.queryObserved(
      'update_security_risk_rule',
      `UPDATE security_risk_rules SET
        name = $1, rule_type = $2, enabled = $3, mode = $4, window_seconds = $5,
        threshold_count = $6, distinct_threshold = $7, score_weight = $8, action = $9,
        cooldown_minutes = $10, filter_json = $11::jsonb, updated_at = now()
       WHERE project_id = $12 AND id = $13 RETURNING *`,
      [
        (patch.name ?? existing.name).slice(0, 128),
        patch.rule_type ?? existing.rule_type,
        patch.enabled ?? existing.enabled,
        patch.mode ?? existing.mode,
        patch.window_seconds ?? existing.window_seconds,
        patch.threshold_count ?? existing.threshold_count,
        patch.distinct_threshold ?? existing.distinct_threshold,
        patch.score_weight ?? existing.score_weight,
        patch.action ?? existing.action,
        patch.cooldown_minutes ?? existing.cooldown_minutes,
        JSON.stringify(patch.filter_json ?? existing.filter_json),
        projectId,
        ruleId,
      ]
    );
    return res.rows[0] ? this.mapSecurityRule(res.rows[0]) : null;
  }

  async deleteSecurityRiskRule(projectId: string, ruleId: string): Promise<boolean> {
    const res = await this.queryObserved(
      'delete_security_risk_rule',
      'DELETE FROM security_risk_rules WHERE project_id = $1 AND id = $2',
      [projectId, ruleId]
    );
    return (res.rowCount ?? 0) > 0;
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
      first_seen_at: new Date(String(row.first_seen_at)).toISOString(),
      last_seen_at: new Date(String(row.last_seen_at)).toISOString(),
      sample_session_id: String(row.sample_session_id ?? ''),
      sample_event_id: String(row.sample_event_id ?? ''),
      note: String(row.note ?? ''),
      updated_at: new Date(String(row.updated_at)).toISOString(),
    };
  }

  async upsertSecurityIncidents(items: SecurityIncidentUpsertInput[]): Promise<void> {
    if (items.length === 0) return;
    for (const item of items) {
      const existing = await this.getSecurityIncidentMeta(item.project_id, item.fingerprint);
      if (!existing) {
        await this.queryObserved(
          'insert_security_incident',
          `INSERT INTO security_incidents (
            project_id, fingerprint, title, category, event_name, severity, trust_tier,
            status, max_risk_score, target_host, api_route, first_seen_at, last_seen_at,
            sample_session_id, sample_event_id, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,'open',$8,$9,$10,$11,$12,$13,$14,now())
          ON CONFLICT (project_id, fingerprint) DO UPDATE SET
            max_risk_score = GREATEST(security_incidents.max_risk_score, EXCLUDED.max_risk_score),
            last_seen_at = GREATEST(security_incidents.last_seen_at, EXCLUDED.last_seen_at),
            sample_session_id = COALESCE(NULLIF(EXCLUDED.sample_session_id, ''), security_incidents.sample_session_id),
            sample_event_id = COALESCE(NULLIF(EXCLUDED.sample_event_id, ''), security_incidents.sample_event_id),
            updated_at = now()`,
          [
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
          ]
        );
      } else {
        const nextSev =
          SECURITY_SEVERITY_RANK[item.severity] > SECURITY_SEVERITY_RANK[existing.severity]
            ? item.severity
            : existing.severity;
        const nextTrust =
          item.trust_tier === 'server_verified'
            ? 'server_verified'
            : item.trust_tier === 'edge_observed' && existing.trust_tier === 'client_advisory'
              ? 'edge_observed'
              : existing.trust_tier;
        await this.queryObserved(
          'update_security_incident_ingest',
          `UPDATE security_incidents SET
            severity = $1, trust_tier = $2,
            max_risk_score = GREATEST(max_risk_score, $3),
            last_seen_at = GREATEST(last_seen_at, $4::timestamptz),
            sample_session_id = COALESCE(NULLIF($5, ''), sample_session_id),
            sample_event_id = COALESCE(NULLIF($6, ''), sample_event_id),
            updated_at = now()
           WHERE project_id = $7 AND fingerprint = $8`,
          [
            nextSev,
            nextTrust,
            item.max_risk_score,
            item.event_time,
            item.session_id.slice(0, 128),
            item.event_id.slice(0, 128),
            item.project_id,
            item.fingerprint,
          ]
        );
      }
    }
  }

  async listSecurityIncidentsMeta(
    projectId: string,
    fingerprints?: string[]
  ): Promise<SecurityIncidentRecord[]> {
    if (fingerprints && fingerprints.length === 0) return [];
    const res =
      fingerprints && fingerprints.length > 0
        ? await this.queryObserved(
            'list_security_incidents_meta_fps',
            `SELECT si.*, COALESCE(u.name, '') AS assignee_name
             FROM security_incidents si
             LEFT JOIN users u ON u.id = si.assignee_user_id
             WHERE si.project_id = $1 AND si.fingerprint = ANY($2::text[])`,
            [projectId, fingerprints]
          )
        : await this.queryObserved(
            'list_security_incidents_meta',
            `SELECT si.*, COALESCE(u.name, '') AS assignee_name
             FROM security_incidents si
             LEFT JOIN users u ON u.id = si.assignee_user_id
             WHERE si.project_id = $1
             ORDER BY si.last_seen_at DESC LIMIT 500`,
            [projectId]
          );
    return res.rows.map((r) => this.mapSecurityIncident(r));
  }

  async getSecurityIncidentMeta(
    projectId: string,
    fingerprint: string
  ): Promise<SecurityIncidentRecord | null> {
    const res = await this.queryObserved(
      'get_security_incident_meta',
      `SELECT si.*, COALESCE(u.name, '') AS assignee_name
       FROM security_incidents si
       LEFT JOIN users u ON u.id = si.assignee_user_id
       WHERE si.project_id = $1 AND si.fingerprint = $2`,
      [projectId, fingerprint]
    );
    return res.rows[0] ? this.mapSecurityIncident(res.rows[0]) : null;
  }

  async updateSecurityIncident(
    projectId: string,
    fingerprint: string,
    patch: SecurityIncidentUpdateInput
  ): Promise<SecurityIncidentRecord | null> {
    const existing = await this.getSecurityIncidentMeta(projectId, fingerprint);
    if (!existing) {
      await this.queryObserved(
        'upsert_security_incident_manual',
        `INSERT INTO security_incidents (
          project_id, fingerprint, title, severity, status, assignee_user_id, note, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,now())
        ON CONFLICT (project_id, fingerprint) DO UPDATE SET
          severity = EXCLUDED.severity, status = EXCLUDED.status,
          assignee_user_id = EXCLUDED.assignee_user_id, note = EXCLUDED.note, updated_at = now()`,
        [
          projectId,
          fingerprint,
          fingerprint,
          patch.severity ?? 'medium',
          patch.status ?? 'open',
          patch.assignee_user_id ?? '',
          (patch.note ?? '').slice(0, 4000),
        ]
      );
      return this.getSecurityIncidentMeta(projectId, fingerprint);
    }
    await this.queryObserved(
      'update_security_incident',
      `UPDATE security_incidents SET
        status = $1, severity = $2, assignee_user_id = $3, note = $4, updated_at = now()
       WHERE project_id = $5 AND fingerprint = $6`,
      [
        patch.status ?? existing.status,
        patch.severity ?? existing.severity,
        patch.assignee_user_id !== undefined ? (patch.assignee_user_id ?? '') : existing.assignee_user_id,
        patch.note !== undefined ? patch.note.slice(0, 4000) : existing.note,
        projectId,
        fingerprint,
      ]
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
      expires_at: row.expires_at ? new Date(String(row.expires_at)).toISOString() : null,
      created_by: String(row.created_by ?? ''),
      created_at: new Date(String(row.created_at)).toISOString(),
    };
  }

  async listSecurityPolicyList(projectId: string): Promise<SecurityPolicyListEntry[]> {
    const res = await this.queryObserved(
      'list_security_policy_list',
      'SELECT * FROM security_policy_lists WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1000',
      [projectId]
    );
    return res.rows.map((r) => this.mapPolicyListEntry(r));
  }

  async addSecurityPolicyEntry(
    projectId: string,
    input: SecurityPolicyListInput,
    createdBy: string
  ): Promise<SecurityPolicyListEntry> {
    const id = `spl_${crypto.randomBytes(8).toString('hex')}`;
    const res = await this.queryObserved(
      'add_security_policy_entry',
      `INSERT INTO security_policy_lists (
        id, project_id, list_type, entity_type, entity_value, reason, source, expires_at, created_by, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
      ON CONFLICT (project_id, list_type, entity_type, entity_value) DO UPDATE SET
        reason = EXCLUDED.reason, source = EXCLUDED.source,
        expires_at = EXCLUDED.expires_at, created_by = EXCLUDED.created_by
      RETURNING *`,
      [
        id,
        projectId,
        input.list_type,
        input.entity_type,
        input.entity_value.trim(),
        (input.reason ?? '').slice(0, 512),
        (input.source ?? 'manual').slice(0, 64),
        input.expires_at ?? null,
        createdBy.slice(0, 128),
      ]
    );
    return this.mapPolicyListEntry(res.rows[0]);
  }

  async deleteSecurityPolicyEntry(projectId: string, entryId: string): Promise<boolean> {
    const res = await this.queryObserved(
      'delete_security_policy_entry',
      'DELETE FROM security_policy_lists WHERE project_id = $1 AND id = $2',
      [projectId, entryId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async matchSecurityPolicyEntries(
    projectId: string,
    entityType: SecurityPolicyEntityType,
    entityValue: string
  ): Promise<SecurityPolicyListEntry[]> {
    const res = await this.queryObserved(
      'match_security_policy_entries',
      `SELECT * FROM security_policy_lists
       WHERE project_id = $1 AND entity_type = $2 AND lower(entity_value) = lower($3)
         AND (expires_at IS NULL OR expires_at > now())`,
      [projectId, entityType, entityValue.trim()]
    );
    return res.rows.map((r) => this.mapPolicyListEntry(r));
  }

  async recordSecurityEnforcementLog(
    input: CreateSecurityEnforcementLogInput
  ): Promise<SecurityEnforcementLogRecord> {
    const id = input.id ?? `senf_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = input.created_at ?? new Date().toISOString();
    await this.queryObserved(
      'record_security_enforcement_log',
      `INSERT INTO security_enforcement_logs (
        id, project_id, event_id, session_id, actor_id, ip_hash, rule_id, rule_type,
        action, dry_run, risk_score, reasons_json, webhook_delivered, webhook_error, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15)`,
      [
        id,
        input.project_id,
        (input.event_id ?? '').slice(0, 128),
        (input.session_id ?? '').slice(0, 128),
        (input.actor_id ?? '').slice(0, 128),
        (input.ip_hash ?? '').slice(0, 64),
        (input.rule_id ?? '').slice(0, 64),
        (input.rule_type ?? '').slice(0, 48),
        input.action,
        input.dry_run,
        input.risk_score,
        JSON.stringify(input.reasons ?? []),
        Boolean(input.webhook_delivered),
        (input.webhook_error ?? '').slice(0, 512),
        createdAt,
      ]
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
    const res = await this.queryObserved(
      'list_security_enforcement_logs',
      'SELECT * FROM security_enforcement_logs WHERE project_id = $1 ORDER BY created_at DESC LIMIT $2',
      [projectId, safeLimit]
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      project_id: String(r.project_id),
      event_id: String(r.event_id ?? ''),
      session_id: String(r.session_id ?? ''),
      actor_id: String(r.actor_id ?? ''),
      ip_hash: String(r.ip_hash ?? ''),
      rule_id: String(r.rule_id ?? ''),
      rule_type: String(r.rule_type ?? ''),
      action: String(r.action || 'observe') as SecurityRiskAction,
      dry_run: Boolean(r.dry_run),
      risk_score: Number(r.risk_score ?? 0),
      reasons: Array.isArray(r.reasons_json) ? r.reasons_json.map(String) : [],
      webhook_delivered: Boolean(r.webhook_delivered),
      webhook_error: String(r.webhook_error ?? ''),
      created_at: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async recordControlPlaneAuditLog(
    input: CreateControlPlaneAuditLogInput
  ): Promise<ControlPlaneAuditLogRecord> {
    const id = input.id ?? `aud_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = input.created_at ?? new Date().toISOString();
    await this.queryObserved(
      'record_control_plane_audit_log',
      `INSERT INTO control_plane_audit_logs (
        id, project_id, actor_user_id, actor_name, action, resource_type, resource_id, detail_json, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
      [
        id,
        (input.project_id ?? '').slice(0, 64),
        (input.actor_user_id ?? '').slice(0, 64),
        (input.actor_name ?? '').slice(0, 128),
        input.action.slice(0, 64),
        input.resource_type.slice(0, 64),
        (input.resource_id ?? '').slice(0, 128),
        JSON.stringify(input.detail_json ?? {}),
        createdAt,
      ]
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
    const res = projectId
      ? await this.queryObserved(
          'list_control_plane_audit_logs',
          'SELECT * FROM control_plane_audit_logs WHERE project_id = $1 ORDER BY created_at DESC LIMIT $2',
          [projectId, safeLimit]
        )
      : await this.queryObserved(
          'list_control_plane_audit_logs_all',
          'SELECT * FROM control_plane_audit_logs ORDER BY created_at DESC LIMIT $1',
          [safeLimit]
        );
    return res.rows.map((r) => ({
      id: String(r.id),
      project_id: String(r.project_id ?? ''),
      actor_user_id: String(r.actor_user_id ?? ''),
      actor_name: String(r.actor_name ?? ''),
      action: String(r.action),
      resource_type: String(r.resource_type),
      resource_id: String(r.resource_id ?? ''),
      detail_json:
        typeof r.detail_json === 'string'
          ? (JSON.parse(r.detail_json) as Record<string, unknown>)
          : ((r.detail_json ?? {}) as Record<string, unknown>),
      created_at: new Date(String(r.created_at)).toISOString(),
    }));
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
    await this.queryObserved(
      'record_access_audit_log',
      `INSERT INTO access_audit_logs (
        id, project_id, actor_user_id, actor_name, actor_role, auth_method,
        token_id, token_name, token_prefix, client_ip, user_agent,
        channel, action, method, route, status_code, outcome, deny_reason,
        duration_ms, detail_json, created_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb,$21
      )`,
      [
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
        record.created_at,
      ]
    );
    return record;
  }

  async listAccessAuditLogs(filter: AccessAuditQueryFilter): Promise<AccessAuditLogRecord[]> {
    const safeLimit = Math.max(1, Math.min(20_000, filter.limit ?? 200));
    const where: string[] = ['created_at >= $1', 'created_at <= $2'];
    const params: unknown[] = [filter.fromIso, filter.toIso];

    if (filter.projectId) {
      params.push(filter.projectId);
      where.push(`project_id = $${params.length}`);
    }
    if (filter.channel) {
      params.push(filter.channel);
      where.push(`channel = $${params.length}`);
    }
    if (filter.outcome) {
      params.push(filter.outcome);
      where.push(`outcome = $${params.length}`);
    }
    if (filter.clientIp) {
      params.push(`%${filter.clientIp.trim().toLowerCase()}%`);
      where.push(`LOWER(client_ip) LIKE $${params.length}`);
    }
    if (filter.actorUserId) {
      params.push(filter.actorUserId);
      where.push(`actor_user_id = $${params.length}`);
    }
    if (filter.tokenId) {
      params.push(filter.tokenId);
      where.push(`token_id = $${params.length}`);
    }

    params.push(safeLimit);
    const res = await this.queryObserved(
      'list_access_audit_logs',
      `SELECT * FROM access_audit_logs
       WHERE ${where.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params
    );
    return res.rows.map((r) => ({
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
      detail_json:
        typeof r.detail_json === 'string'
          ? (JSON.parse(r.detail_json) as Record<string, unknown>)
          : ((r.detail_json ?? {}) as Record<string, unknown>),
      created_at: new Date(String(r.created_at)).toISOString(),
    }));
  }

  private mapSecurityAgentInvestigation(
    row: Record<string, unknown>
  ): SecurityAgentInvestigationRecord {
    const parseStrArr = (raw: unknown): string[] => {
      if (Array.isArray(raw)) return raw.map(String);
      if (typeof raw === 'string') {
        try {
          const parsed = JSON.parse(raw);
          return Array.isArray(parsed) ? parsed.map(String) : [];
        } catch {
          return [];
        }
      }
      return [];
    };
    const parseTrace = (raw: unknown): SecurityAgentToolTraceStep[] => {
      let arr: unknown[] = [];
      if (Array.isArray(raw)) arr = raw;
      else if (typeof raw === 'string') {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) arr = parsed;
        } catch {
          arr = [];
        }
      }
      return arr
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        .map((x) => ({
          tool: String(x.tool ?? ''),
          args_summary: String(x.args_summary ?? ''),
          duration_ms: Number(x.duration_ms ?? 0),
          ok: Boolean(x.ok),
          result_summary: String(x.result_summary ?? ''),
        }));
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
      created_at: new Date(String(row.created_at)).toISOString(),
      updated_at: new Date(String(row.updated_at)).toISOString(),
    };
  }

  async upsertSecurityAgentInvestigation(
    projectId: string,
    clusterId: string,
    input: SecurityAgentInvestigationInput & { id?: string }
  ): Promise<SecurityAgentInvestigationRecord> {
    const id = input.id ?? `sinv_${crypto.randomBytes(8).toString('hex')}`;
    const res = await this.queryObserved(
      'upsert_security_agent_investigation',
      `INSERT INTO security_agent_investigations (
        id, project_id, cluster_id, cluster_fingerprint, trigger_source, status,
        verdict, threat_label, confidence, what_script_is_doing,
        evidence_chain_json, ruled_out_json, actions_json, tool_trace_json,
        model_name, prompt_tokens, completion_tokens, error_message, created_by,
        created_at, updated_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16,$17,$18,$19,now(),now()
      )
      ON CONFLICT (id) DO UPDATE SET
        cluster_fingerprint = EXCLUDED.cluster_fingerprint,
        status = EXCLUDED.status,
        verdict = EXCLUDED.verdict,
        threat_label = EXCLUDED.threat_label,
        confidence = EXCLUDED.confidence,
        what_script_is_doing = EXCLUDED.what_script_is_doing,
        evidence_chain_json = EXCLUDED.evidence_chain_json,
        ruled_out_json = EXCLUDED.ruled_out_json,
        actions_json = EXCLUDED.actions_json,
        tool_trace_json = EXCLUDED.tool_trace_json,
        model_name = EXCLUDED.model_name,
        prompt_tokens = EXCLUDED.prompt_tokens,
        completion_tokens = EXCLUDED.completion_tokens,
        error_message = EXCLUDED.error_message,
        updated_at = now()
      RETURNING *`,
      [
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
      ]
    );
    return this.mapSecurityAgentInvestigation(res.rows[0]);
  }

  async getLatestSecurityAgentInvestigation(
    projectId: string,
    clusterId: string
  ): Promise<SecurityAgentInvestigationRecord | null> {
    const res = await this.queryObserved(
      'get_latest_security_agent_investigation',
      `SELECT * FROM security_agent_investigations
       WHERE project_id = $1 AND cluster_id = $2
       ORDER BY created_at DESC LIMIT 1`,
      [projectId, clusterId]
    );
    return res.rows[0] ? this.mapSecurityAgentInvestigation(res.rows[0]) : null;
  }

  async listSecurityAgentInvestigations(
    projectId: string,
    options?: { clusterIds?: string[]; limit?: number }
  ): Promise<SecurityAgentInvestigationRecord[]> {
    const clusterIds = (options?.clusterIds ?? []).filter(Boolean);
    if (clusterIds.length > 0) {
      const res = await this.queryObserved(
        'list_latest_security_agent_investigations_by_clusters',
        `SELECT DISTINCT ON (cluster_id) *
         FROM security_agent_investigations
         WHERE project_id = $1 AND cluster_id = ANY($2::text[])
         ORDER BY cluster_id, created_at DESC`,
        [projectId, clusterIds]
      );
      return res.rows.map((r) => this.mapSecurityAgentInvestigation(r));
    }
    const safeLimit = Math.max(1, Math.min(200, options?.limit ?? 50));
    const res = await this.queryObserved(
      'list_security_agent_investigations',
      `SELECT * FROM security_agent_investigations
       WHERE project_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [projectId, safeLimit]
    );
    return res.rows.map((r) => this.mapSecurityAgentInvestigation(r));
  }

  async countRecentAutoInvestigations(projectId: string, sinceIso: string): Promise<number> {
    const res = await this.queryObserved(
      'count_recent_auto_investigations',
      `SELECT COUNT(*)::int AS cnt
       FROM security_agent_investigations
       WHERE project_id = $1 AND trigger_source = 'auto_scheduler' AND created_at >= $2`,
      [projectId, sinceIso]
    );
    return Number(res.rows[0]?.cnt ?? 0);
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
      created_at: new Date(String(row.created_at)).toISOString(),
      updated_at: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private mapAgentMessage(row: Record<string, unknown>): AgentMessageRecord {
    const parseArray = <T>(raw: unknown): T[] => {
      if (Array.isArray(raw)) return raw as T[];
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
      blocks: parseArray<AgentMessageBlock>(row.blocks_json),
      tool_trace: parseArray<SecurityAgentToolTraceStep>(row.tool_trace_json),
      model_name: String(row.model_name ?? ''),
      prompt_tokens: Number(row.prompt_tokens ?? 0),
      completion_tokens: Number(row.completion_tokens ?? 0),
      created_at: new Date(String(row.created_at)).toISOString(),
    };
  }

  private mapSavedAnalysis(row: Record<string, unknown>): SavedAnalysisRecord {
    let spec: Record<string, unknown> = {};
    if (row.spec_json && typeof row.spec_json === 'object' && !Array.isArray(row.spec_json)) {
      spec = row.spec_json as Record<string, unknown>;
    } else if (typeof row.spec_json === 'string') {
      try {
        const parsed = JSON.parse(row.spec_json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          spec = parsed as Record<string, unknown>;
        }
      } catch {
        spec = {};
      }
    }
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      name: String(row.name),
      description: String(row.description ?? ''),
      kind: String(row.kind) as SavedAnalysisKind,
      spec,
      source_thread_id: String(row.source_thread_id ?? ''),
      pinned: Boolean(row.pinned),
      created_by: String(row.created_by ?? ''),
      created_by_name: String(row.created_by_name ?? ''),
      created_at: new Date(String(row.created_at)).toISOString(),
      updated_at: new Date(String(row.updated_at)).toISOString(),
    };
  }

  async createAgentThread(input: CreateAgentThreadInput): Promise<AgentThreadRecord> {
    const id = input.id ?? `thr_${crypto.randomBytes(8).toString('hex')}`;
    const res = await this.queryObserved(
      'create_agent_thread',
      `INSERT INTO agent_threads (
        id, project_id, user_id, user_name, source, feishu_chat_id, title, message_count, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, now(), now())
      RETURNING *`,
      [
        id,
        input.project_id,
        (input.user_id ?? '').slice(0, 64),
        (input.user_name ?? '').slice(0, 128),
        input.source ?? 'web',
        (input.feishu_chat_id ?? '').slice(0, 128),
        (input.title?.trim() || '新分析对话').slice(0, 160),
      ]
    );
    return this.mapAgentThread(res.rows[0]);
  }

  async getAgentThread(projectId: string, threadId: string): Promise<AgentThreadRecord | null> {
    const res = await this.queryObserved(
      'get_agent_thread',
      `SELECT * FROM agent_threads WHERE project_id = $1 AND id = $2 LIMIT 1`,
      [projectId, threadId]
    );
    return res.rows[0] ? this.mapAgentThread(res.rows[0]) : null;
  }

  async listAgentThreads(
    projectId: string,
    options?: { userId?: string; source?: AgentThreadSource; limit?: number }
  ): Promise<AgentThreadRecord[]> {
    const conds = ['project_id = $1'];
    const params: unknown[] = [projectId];
    if (options?.userId !== undefined) {
      params.push(options.userId);
      conds.push(`user_id = $${params.length}`);
    }
    if (options?.source) {
      params.push(options.source);
      conds.push(`source = $${params.length}`);
    }
    const safeLimit = Math.max(1, Math.min(100, options?.limit ?? 40));
    params.push(safeLimit);
    const res = await this.queryObserved(
      'list_agent_threads',
      `SELECT * FROM agent_threads
       WHERE ${conds.join(' AND ')}
       ORDER BY updated_at DESC
       LIMIT $${params.length}`,
      params
    );
    return res.rows.map((r) => this.mapAgentThread(r));
  }

  async updateAgentThreadTitle(
    projectId: string,
    threadId: string,
    title: string
  ): Promise<AgentThreadRecord | null> {
    const res = await this.queryObserved(
      'update_agent_thread_title',
      `UPDATE agent_threads SET title = $3, updated_at = now()
       WHERE project_id = $1 AND id = $2
       RETURNING *`,
      [projectId, threadId, title.trim().slice(0, 160) || '新分析对话']
    );
    return res.rows[0] ? this.mapAgentThread(res.rows[0]) : null;
  }

  async deleteAgentThread(projectId: string, threadId: string): Promise<boolean> {
    const res = await this.queryObserved(
      'delete_agent_thread',
      `DELETE FROM agent_threads WHERE project_id = $1 AND id = $2`,
      [projectId, threadId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  private agentMsgSeq = 0;

  async appendAgentMessage(input: AppendAgentMessageInput): Promise<AgentMessageRecord> {
    const seq = (++this.agentMsgSeq % 1_679_616).toString(36).padStart(4, '0');
    const id =
      input.id ??
      `msg_${Date.now().toString(36).padStart(9, '0')}_${seq}_${crypto.randomBytes(4).toString('hex')}`;
    const res = await this.queryObserved(
      'append_agent_message',
      `INSERT INTO agent_messages (
        id, thread_id, project_id, role, content, blocks_json, tool_trace_json,
        model_name, prompt_tokens, completion_tokens, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, clock_timestamp())
      RETURNING *`,
      [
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
      ]
    );
    await this.queryObserved(
      'touch_agent_thread',
      `UPDATE agent_threads
       SET message_count = message_count + 1, updated_at = clock_timestamp()
       WHERE id = $1`,
      [input.thread_id]
    );
    return this.mapAgentMessage(res.rows[0]);
  }

  async listAgentMessages(threadId: string, limit = 100): Promise<AgentMessageRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const res = await this.queryObserved(
      'list_agent_messages',
      `SELECT * FROM (
         SELECT * FROM agent_messages WHERE thread_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2
       ) sub ORDER BY created_at ASC, id ASC`,
      [threadId, safeLimit]
    );
    return res.rows.map((r) => this.mapAgentMessage(r));
  }

  async listSavedAnalyses(
    projectId: string,
    options?: { kind?: SavedAnalysisKind }
  ): Promise<SavedAnalysisRecord[]> {
    const params: unknown[] = [projectId];
    let sql = `SELECT * FROM saved_analyses WHERE project_id = $1`;
    if (options?.kind) {
      params.push(options.kind);
      sql += ` AND kind = $2`;
    }
    sql += ` ORDER BY pinned DESC, updated_at DESC LIMIT 100`;
    const res = await this.queryObserved('list_saved_analyses', sql, params);
    return res.rows.map((r) => this.mapSavedAnalysis(r));
  }

  async getSavedAnalysis(
    projectId: string,
    analysisId: string
  ): Promise<SavedAnalysisRecord | null> {
    const res = await this.queryObserved(
      'get_saved_analysis',
      `SELECT * FROM saved_analyses WHERE project_id = $1 AND id = $2 LIMIT 1`,
      [projectId, analysisId]
    );
    return res.rows[0] ? this.mapSavedAnalysis(res.rows[0]) : null;
  }

  async createSavedAnalysis(
    projectId: string,
    input: SavedAnalysisInput,
    createdBy: { userId: string; userName: string }
  ): Promise<SavedAnalysisRecord> {
    const id = `ana_${crypto.randomBytes(8).toString('hex')}`;
    const res = await this.queryObserved(
      'create_saved_analysis',
      `INSERT INTO saved_analyses (
        id, project_id, name, description, kind, spec_json, source_thread_id,
        pinned, created_by, created_by_name, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, now(), now())
      RETURNING *`,
      [
        id,
        projectId,
        input.name.trim().slice(0, 128),
        (input.description ?? '').trim().slice(0, 500),
        input.kind,
        JSON.stringify(input.spec ?? {}),
        (input.source_thread_id ?? '').slice(0, 64),
        Boolean(input.pinned),
        (createdBy.userId ?? '').slice(0, 64),
        (createdBy.userName ?? '').slice(0, 128),
      ]
    );
    return this.mapSavedAnalysis(res.rows[0]);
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
    const res = await this.queryObserved(
      'update_saved_analysis',
      `UPDATE saved_analyses
       SET name = $3, description = $4, spec_json = $5::jsonb, pinned = $6, updated_at = now()
       WHERE project_id = $1 AND id = $2
       RETURNING *`,
      [
        projectId,
        analysisId,
        (patch.name?.trim() || existing.name).slice(0, 128),
        (patch.description !== undefined ? patch.description.trim() : existing.description).slice(0, 500),
        JSON.stringify(patch.spec ?? existing.spec),
        patch.pinned !== undefined ? patch.pinned : existing.pinned,
      ]
    );
    return res.rows[0] ? this.mapSavedAnalysis(res.rows[0]) : null;
  }

  async deleteSavedAnalysis(projectId: string, analysisId: string): Promise<boolean> {
    const res = await this.queryObserved(
      'delete_saved_analysis',
      `DELETE FROM saved_analyses WHERE project_id = $1 AND id = $2`,
      [projectId, analysisId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async getFeishuUserContext(
    openId: string,
    tenantKey: string
  ): Promise<FeishuUserContextRecord | null> {
    const res = await this.queryObserved(
      'get_feishu_user_context',
      `SELECT * FROM feishu_user_contexts WHERE open_id = $1 AND tenant_key = $2 LIMIT 1`,
      [openId, tenantKey]
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      open_id: String(r.open_id),
      tenant_key: String(r.tenant_key),
      active_project_id: String(r.active_project_id ?? ''),
      active_thread_id: String(r.active_thread_id ?? ''),
      pending_question: String(r.pending_question ?? ''),
      updated_at: new Date(String(r.updated_at)).toISOString(),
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

    const res = await this.queryObserved(
      'upsert_feishu_user_context',
      `INSERT INTO feishu_user_contexts (
        open_id, tenant_key, active_project_id, active_thread_id, pending_question, updated_at
      ) VALUES ($1, $2, $3, $4, $5, now())
      ON CONFLICT (open_id, tenant_key) DO UPDATE SET
        active_project_id = EXCLUDED.active_project_id,
        active_thread_id = EXCLUDED.active_thread_id,
        pending_question = EXCLUDED.pending_question,
        updated_at = now()
      RETURNING *`,
      [
        input.open_id.slice(0, 128),
        input.tenant_key.slice(0, 128),
        activeProjectId.slice(0, 64),
        activeThreadId.slice(0, 64),
        pendingQuestion.slice(0, 4000),
      ]
    );
    const r = res.rows[0];
    return {
      open_id: String(r.open_id),
      tenant_key: String(r.tenant_key),
      active_project_id: String(r.active_project_id ?? ''),
      active_thread_id: String(r.active_thread_id ?? ''),
      pending_question: String(r.pending_question ?? ''),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  async claimFeishuEventId(eventId: string, ttlSeconds = 86_400): Promise<boolean> {
    const safeTtl = Math.max(60, Math.min(86_400 * 7, Math.trunc(ttlSeconds)));
    void this.pool
      .query(
        `DELETE FROM feishu_processed_events WHERE processed_at < now() - ($1::int * INTERVAL '1 second')`,
        [safeTtl]
      )
      .catch(() => {});
    const res = await this.queryObserved(
      'claim_feishu_event_id',
      `INSERT INTO feishu_processed_events (event_id, processed_at)
       VALUES ($1, now())
       ON CONFLICT (event_id) DO NOTHING`,
      [eventId.slice(0, 128)]
    );
    return (res.rowCount ?? 0) > 0;
  }
}
