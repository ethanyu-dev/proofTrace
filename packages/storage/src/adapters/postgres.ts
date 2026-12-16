import crypto from 'node:crypto';
import { Pool } from 'pg';
import type {
  EventSchemaEntry,
  ProjectConfig,
  ProjectSemanticCatalog,
  ReplayMode,
} from '@prooftrace/protocol';
import type { ControlPlaneStore, CreateProjectInput } from '../interfaces.js';
import { DEFAULT_DEMO_API_KEY, DEFAULT_DEMO_PROJECT_ID } from './sqlite-store.js';

export class PostgresControlPlaneStore implements ControlPlaneStore {
  private readonly pool: Pool;
  private readonly seedDemoProject: boolean;

  constructor(connectionString: string, options?: { seedDemoProject?: boolean }) {
    this.pool = new Pool({ connectionString, max: 10 });
    this.seedDemoProject = options?.seedDemoProject ?? true;
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS projects (
        id                 VARCHAR(64) PRIMARY KEY,
        name               VARCHAR(128) NOT NULL,
        public_api_key     VARCHAR(64) UNIQUE NOT NULL,
        allowed_origins    TEXT[] NOT NULL DEFAULT ARRAY['*'],
        replay_mode        VARCHAR(32) NOT NULL DEFAULT 'always',
        replay_sample_rate NUMERIC(4,3) NOT NULL DEFAULT 1.000,
        rate_limit_qps     INT NOT NULL DEFAULT 2000,
        retention_days     INT NOT NULL DEFAULT 180,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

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

    if (this.seedDemoProject) {
      await this.pool.query(
        `INSERT INTO projects (
          id, name, public_api_key, allowed_origins, replay_mode,
          replay_sample_rate, rate_limit_qps, retention_days
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (id) DO NOTHING`,
        [
          DEFAULT_DEMO_PROJECT_ID,
          'Demo SaaS Storefront',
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

  async getProjectByApiKey(apiKey: string): Promise<ProjectConfig | null> {
    const res = await this.pool.query(
      'SELECT * FROM projects WHERE public_api_key = $1 LIMIT 1',
      [apiKey]
    );
    return res.rows[0] ? this.mapProject(res.rows[0]) : null;
  }

  async getProjectById(projectId: string): Promise<ProjectConfig | null> {
    const res = await this.pool.query('SELECT * FROM projects WHERE id = $1 LIMIT 1', [projectId]);
    return res.rows[0] ? this.mapProject(res.rows[0]) : null;
  }

  async listProjects(): Promise<ProjectConfig[]> {
    const res = await this.pool.query('SELECT * FROM projects ORDER BY created_at DESC');
    return res.rows.map((r) => this.mapProject(r));
  }

  async createProject(input: CreateProjectInput): Promise<ProjectConfig> {
    const id = input.id ?? `proj_${crypto.randomBytes(6).toString('hex')}`;
    const apiKey =
      input.public_api_key ?? `pk_live_${crypto.randomBytes(12).toString('hex')}`;
    const res = await this.pool.query(
      `INSERT INTO projects (
        id, name, public_api_key, allowed_origins, replay_mode,
        replay_sample_rate, rate_limit_qps, retention_days
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *`,
      [
        id,
        input.name,
        apiKey,
        input.allowed_origins ?? ['*'],
        input.replay_mode ?? 'on_error',
        input.replay_sample_rate ?? 0.2,
        input.rate_limit_qps ?? 1000,
        input.retention_days ?? 180,
      ]
    );
    return this.mapProject(res.rows[0]);
  }

  async upsertEventSchemas(entries: EventSchemaEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const e of entries) {
        await client.query(
          `INSERT INTO event_schema_registry (project_id, event_name, prop_key, value_type, last_seen_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (project_id, event_name, prop_key)
           DO UPDATE SET value_type = EXCLUDED.value_type, last_seen_at = EXCLUDED.last_seen_at`,
          [e.project_id, e.event_name, e.prop_key, e.value_type, e.last_seen_at]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listEventSchemas(projectId: string): Promise<EventSchemaEntry[]> {
    const res = await this.pool.query(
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
      last_seen_at: new Date(r.last_seen_at).toISOString(),
    }));
  }

  async countDistinctEventNames(projectId: string): Promise<number> {
    const res = await this.pool.query(
      'SELECT COUNT(DISTINCT event_name) AS cnt FROM event_schema_registry WHERE project_id = $1',
      [projectId]
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async getProjectSemanticCatalog(projectId: string): Promise<ProjectSemanticCatalog | null> {
    const res = await this.pool.query(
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
    await this.pool.query(
      `INSERT INTO project_semantic_catalogs (project_id, catalog_json, updated_at)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (project_id)
       DO UPDATE SET catalog_json = EXCLUDED.catalog_json, updated_at = EXCLUDED.updated_at`,
      [projectId, JSON.stringify(normalized), normalized.updated_at]
    );
    return normalized;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private mapProject(row: Record<string, unknown>): ProjectConfig {
    return {
      id: String(row.id),
      name: String(row.name),
      public_api_key: String(row.public_api_key),
      allowed_origins: Array.isArray(row.allowed_origins)
        ? row.allowed_origins.map(String)
        : ['*'],
      replay_mode: String(row.replay_mode) as ReplayMode,
      replay_sample_rate: Number(row.replay_sample_rate),
      rate_limit_qps: Number(row.rate_limit_qps),
      retention_days: Number(row.retention_days),
      created_at: new Date(String(row.created_at)).toISOString(),
    };
  }
}
