import crypto from 'node:crypto';
import { Pool, type QueryResult, type QueryResultRow } from 'pg';
import type {
  ApiTokenScope,
  ConsoleUser,
  ErrorIssueLevel,
  ErrorIssueRecord,
  ErrorIssueStatus,
  ErrorIssueUpdateInput,
  ErrorStackFrameSourceContext,
  EventSchemaEntry,
  ProjectAlertChannel,
  ProjectAlertEventRecord,
  ProjectAlertRuleInput,
  ProjectAlertRuleRecord,
  ProjectAlertRuleType,
  ProjectConfig,
  ProjectEnvironment,
  ProjectInviteRecord,
  ProjectMemberRecord,
  ProjectMemberRole,
  ProjectSemanticCatalog,
  ProjectVisibility,
  ReleaseSourceMapRecord,
  ReplayMode,
  UserApiTokenRecord,
  UserRole,
} from '@prooftrace/protocol';
import type {
  ControlPlaneStore,
  CreateLoginStateInput,
  CreateProjectAlertEventInput,
  CreateProjectInput,
  CreateProjectInviteInput,
  CreateSessionInput,
  CreateUserApiTokenInput,
  ErrorIssueUpsertInput,
  ErrorIssueUpsertResult,
  RedeemInviteResult,
  SessionWithUser,
  SymbolicatedFrameCacheEntry,
  UpdateProjectInput,
  UpsertSourceMapInput,
  UpsertUserInput,
  UserApiTokenWithUser,
} from '../interfaces.js';
import { pickBestSourceMapMatch, shouldFlipResolvedToRegressed } from '../stability-compute.js';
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
        role               VARCHAR(16) NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
        enabled            BOOLEAN NOT NULL DEFAULT true,
        last_login_at      TIMESTAMPTZ,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (provider, subject, tenant_key)
      );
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
        id                 VARCHAR(64) PRIMARY KEY,
        user_id            VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name               VARCHAR(128) NOT NULL,
        prefix             VARCHAR(32) NOT NULL,
        token_digest       VARCHAR(64) UNIQUE NOT NULL,
        scopes             TEXT[] NOT NULL DEFAULT ARRAY['read', 'write'],
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_used_at       TIMESTAMPTZ,
        expires_at         TIMESTAMPTZ,
        revoked_at         TIMESTAMPTZ
      );
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_user_api_tokens_user ON user_api_tokens (user_id);`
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
        rule_type            VARCHAR(32) NOT NULL CHECK (rule_type IN ('error_regression', 'error_spike', 'api_degradation', 'vitals_regression')),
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
          'team',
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

  async listUsers(): Promise<ConsoleUser[]> {
    const res = await this.queryObserved(
      'list_users',
      'SELECT * FROM users ORDER BY created_at ASC, id ASC LIMIT 500'
    );
    return res.rows.map((r) => this.mapUser(r));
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
  }

  async createUserApiToken(input: CreateUserApiTokenInput): Promise<UserApiTokenRecord> {
    const res = await this.queryObserved(
      'create_user_api_token',
      `INSERT INTO user_api_tokens (
        id, user_id, name, prefix, token_digest, scopes, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *`,
      [
        input.id,
        input.user_id,
        input.name,
        input.prefix,
        input.token_digest,
        input.scopes,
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

  async touchUserApiToken(tokenId: string): Promise<void> {
    await this.queryObserved(
      'touch_user_api_token',
      'UPDATE user_api_tokens SET last_used_at = now() WHERE id = $1',
      [tokenId]
    );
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
      created_at: new Date(String(row.created_at)).toISOString(),
      last_used_at: row.last_used_at ? new Date(String(row.last_used_at)).toISOString() : null,
      expires_at: row.expires_at ? new Date(String(row.expires_at)).toISOString() : null,
      revoked_at: row.revoked_at ? new Date(String(row.revoked_at)).toISOString() : null,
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
}
