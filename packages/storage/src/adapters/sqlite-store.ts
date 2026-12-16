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
  computeReplaySeekOffsetMs,
  type CohortCompareRequest,
  type CohortCompareResult,
  type EventSchemaEntry,
  type FunnelDropoffError,
  type FunnelRequest,
  type FunnelResult,
  type FunnelStepResult,
  type IdentityMapping,
  type ModuleUsageReport,
  type NormalizedEvent,
  type OverviewMetrics,
  type ProjectConfig,
  type ProjectSemanticCatalog,
  type ReadonlyQueryResult,
  type ReplayChunkMeta,
  type ReplayMode,
  type SessionNarrativeResult,
  type SessionSummary,
  type TimelineEvent,
  type UserActivitySummary,
} from '@prooftrace/protocol';
import {
  buildSessionNarrative,
  computeCohortComparison,
  computeModuleUsageReport,
  computeUserActivitySummaries,
  type AnalyticsEventRow,
  type ModuleUsageQueryFilter,
  type UserActivityQueryFilter,
} from '../analytics-compute.js';
import { prepareSafeReadonlySql } from '../safe-sql.js';
import type {
  AnalyticsStore,
  ControlPlaneStore,
  CreateProjectInput,
  SessionFilter,
} from '../interfaces.js';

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
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public_api_key TEXT UNIQUE NOT NULL,
        allowed_origins TEXT NOT NULL DEFAULT '["*"]',
        replay_mode TEXT NOT NULL DEFAULT 'always',
        replay_sample_rate REAL NOT NULL DEFAULT 1.0,
        rate_limit_qps INTEGER NOT NULL DEFAULT 1000,
        retention_days INTEGER NOT NULL DEFAULT 180,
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
    `);

    if (this.seedDemoProject) {
      const existing = await this.getProjectByApiKey(DEFAULT_DEMO_API_KEY);
      if (!existing) {
        await this.createProject({
          id: DEFAULT_DEMO_PROJECT_ID,
          name: 'Demo SaaS Storefront',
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
    const public_api_key =
      input.public_api_key ?? `pk_live_${crypto.randomBytes(12).toString('hex')}`;
    const created_at = new Date().toISOString();
    const project: ProjectConfig = {
      id,
      name: input.name,
      public_api_key,
      allowed_origins: input.allowed_origins ?? ['*'],
      replay_mode: input.replay_mode ?? 'on_error',
      replay_sample_rate: input.replay_sample_rate ?? 0.2,
      rate_limit_qps: input.rate_limit_qps ?? 1000,
      retention_days: input.retention_days ?? 180,
      created_at,
    };

    this.db
      .prepare(
        `INSERT INTO projects (
          id, name, public_api_key, allowed_origins, replay_mode,
          replay_sample_rate, rate_limit_qps, retention_days, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        project.id,
        project.name,
        project.public_api_key,
        JSON.stringify(project.allowed_origins),
        project.replay_mode,
        project.replay_sample_rate,
        project.rate_limit_qps,
        project.retention_days,
        project.created_at
      );

    return project;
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
         WHERE project_id = ?`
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
    const fromMs = filter.fromTsMs ?? Date.now() - 30 * 86_400_000;
    const toMs = filter.toTsMs ?? Date.now() + 86_400_000;
    const limit = Math.min(filter.limit ?? 50, 200);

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

    const replayCountsRaw = this.db
      .prepare(
        `SELECT session_id, COUNT(*) AS cnt
         FROM replay_chunks_meta
         WHERE project_id = ?
         GROUP BY session_id`
      )
      .all(filter.projectId) as Array<{ session_id: string; cnt: number }>;
    const replayCountMap = new Map(replayCountsRaw.map((r) => [r.session_id, Number(r.cnt)]));

    const bySession = new Map<
      string,
      SessionSummary & { _eventSet: Set<string>; _startMs: number; _endMs: number }
    >();

    for (const r of rows) {
      const sid = String(r.session_id);
      const tMs = Number(r.event_time_ms);
      const existing = bySession.get(sid);
      const userId = String(r.user_id ?? '');
      const resolvedActor = String(r.resolved_actor_id);

      if (!existing) {
        const eventSet = new Set<string>([String(r.event_name)]);
        const chunkCount = replayCountMap.get(sid) ?? 0;
        bySession.set(sid, {
          project_id: filter.projectId,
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
          api_error_count: r.event_type === '$network' && Number(r.http_status) >= 400 ? 1 : 0,
          total_active_ms: Number(r.active_duration_ms ?? 0),
          triggered_events: [],
          has_replay: chunkCount > 0,
          replay_chunk_count: chunkCount,
          _eventSet: eventSet,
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
          existing.exit_path = String(r.url_path || existing.exit_path);
        }
        if (r.event_type === '$pageview') existing.pv_count++;
        if (r.event_type === 'custom') existing.custom_event_count++;
        if (r.event_type === '$error') existing.js_error_count++;
        if (r.event_type === '$network' && Number(r.http_status) >= 400) existing.api_error_count++;
        existing.total_active_ms += Number(r.active_duration_ms ?? 0);
        existing._eventSet.add(String(r.event_name));
      }
    }

    const results: SessionSummary[] = [];
    for (const s of bySession.values()) {
      const triggered = Array.from(s._eventSet);
      if (filter.eventName && !s._eventSet.has(filter.eventName)) continue;
      if (filter.hasErrors && s.js_error_count === 0 && s.api_error_count === 0) continue;
      if (filter.hasReplay && !s.has_replay) continue;
      if (filter.actorQuery) {
        const q = filter.actorQuery.toLowerCase();
        const match =
          s.resolved_actor_id.toLowerCase().includes(q) ||
          s.anonymous_id.toLowerCase().includes(q) ||
          s.user_id.toLowerCase().includes(q) ||
          s.session_id.toLowerCase().includes(q);
        if (!match) continue;
      }

      const { _eventSet: _es, _startMs: _sm, _endMs: _em, ...clean } = s;
      clean.triggered_events = triggered;
      results.push(clean);
    }

    results.sort((a, b) => b.start_time.localeCompare(a.start_time));
    return results.slice(0, limit);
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

  async runFunnel(req: FunnelRequest): Promise<FunnelResult> {
    if (req.steps.length === 0) {
      return { steps: [], window_seconds: req.window_seconds };
    }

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

    const eventsByActor = new Map<string, Array<Record<string, unknown>>>();
    for (const r of rows) {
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
      return true;
    };

    const reachedCounts = new Array<number>(req.steps.length).fill(0);
    // Track errors seen by actors who dropped off AFTER step i (failed to reach step i+1)
    const dropoffErrorsByStep = req.steps.map(
      () => new Map<string, { event_type: string; event_name: string; message: string; actors: Set<string> }>()
    );

    for (const [actor, evs] of eventsByActor.entries()) {
      // Exact ClickHouse windowFunnel semantics: find maximum step reached within windowMs of step 0
      let bestStep = 0;
      let bestLastTs = 0;

      for (let i = 0; i < evs.length; i++) {
        if (!stepMatches(evs[i], 0)) continue;
        const startTs = Number(evs[i].event_time_ms);
        let curStep = 1;
        let lastTs = startTs;

        for (let j = i + 1; j < evs.length && curStep < req.steps.length; j++) {
          const ts = Number(evs[j].event_time_ms);
          if (ts - startTs > windowMs) break;
          if (stepMatches(evs[j], curStep)) {
            curStep++;
            lastTs = ts;
          }
        }

        if (curStep > bestStep) {
          bestStep = curStep;
          bestLastTs = lastTs;
        }
        if (bestStep === req.steps.length) break;
      }

      for (let s = 0; s < bestStep; s++) {
        reachedCounts[s]++;
      }

      // Drop-off attribution: if actor reached step `bestStep` (< total steps), inspect errors occurring
      // within windowMs after `bestLastTs`
      if (bestStep > 0 && bestStep < req.steps.length) {
        const dropMap = dropoffErrorsByStep[bestStep - 1];
        for (const ev of evs) {
          const ts = Number(ev.event_time_ms);
          if (ts < bestLastTs || ts > bestLastTs + windowMs) continue;
          const isErr =
            ev.event_type === '$error' ||
            (ev.event_type === '$network' && Number(ev.http_status) >= 400);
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
        label: s.label || s.event_name || s.url_path || s.event_type,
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

  async getUserActivitySummaries(filter: UserActivityQueryFilter): Promise<UserActivitySummary[]> {
    const rows = this.queryAnalyticsRows(
      filter.projectId,
      filter.fromTsMs,
      filter.toTsMs,
      filter.actorId
    );
    return computeUserActivitySummaries(filter.projectId, rows, filter);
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
      public_api_key: String(row.public_api_key),
      allowed_origins: origins,
      replay_mode: String(row.replay_mode) as ReplayMode,
      replay_sample_rate: Number(row.replay_sample_rate),
      rate_limit_qps: Number(row.rate_limit_qps),
      retention_days: Number(row.retention_days),
      created_at: String(row.created_at),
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
}
