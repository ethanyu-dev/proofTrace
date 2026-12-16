import crypto from 'node:crypto';
import { Hono } from 'hono';
import { gunzipSync } from 'fflate';
import { z } from 'zod';
import { EventTypeSchema, ProjectSemanticCatalogInputSchema } from '@prooftrace/protocol';
import { SqlGuardError, type StorageRuntime } from '@prooftrace/storage';
import { buildMergedSemanticCatalog } from './catalog.js';
import {
  handleMcpJsonRpc,
  MCP_TOOL_DEFINITIONS,
  type JsonRpcRequest,
} from './mcp.js';

export interface ConsoleApiOptions {
  storage: StorageRuntime;
  enableDemoApi?: boolean;
}

const CreateProjectSchema = z.object({
  name: z.string().min(1).max(128),
  allowed_origins: z.array(z.string()).optional(),
  replay_mode: z.enum(['off', 'sample', 'on_error', 'always']).optional(),
  replay_sample_rate: z.number().min(0).max(1).optional(),
  rate_limit_qps: z.number().int().min(10).max(100_000).optional(),
  retention_days: z.number().int().min(1).max(3650).optional(),
});

const FunnelRequestSchema = z.object({
  project_id: z.string().min(1),
  window_seconds: z.number().int().min(10).max(86_400 * 30).default(1800),
  from_ts_ms: z.number().finite().optional(),
  to_ts_ms: z.number().finite().optional(),
  steps: z
    .array(
      z.object({
        label: z.string().max(128).optional(),
        event_type: EventTypeSchema,
        event_name: z.string().max(128).optional(),
        url_path: z.string().max(512).optional(),
      })
    )
    .min(1)
    .max(10),
});

const CohortSelectorSchema = z.object({
  label: z.string().max(128).optional(),
  value: z.string().max(256).optional(),
  from_ts_ms: z.number().finite().optional(),
  to_ts_ms: z.number().finite().optional(),
});

const CohortCompareRequestSchema = z.object({
  project_id: z.string().min(1),
  dimension: z.enum(['brand', 'runtime_mode', 'actor_id', 'release_version', 'time_window']),
  from_ts_ms: z.number().finite().optional(),
  to_ts_ms: z.number().finite().optional(),
  hours: z.number().min(1).max(24 * 90).optional(),
  module_group: z.string().max(128).optional(),
  module_key: z.string().max(128).optional(),
  left: CohortSelectorSchema,
  right: CohortSelectorSchema,
});

const AgentSqlRequestSchema = z.object({
  project_id: z.string().min(1).default('proj_demo'),
  sql: z.string().min(1).max(16_000),
  limit: z.number().int().min(1).max(500).optional(),
});

export function createConsoleApiApp(options: ConsoleApiOptions) {
  const { storage } = options;
  const app = new Hono();

  app.use('*', async (c, next) => {
    const origin = c.req.header('origin');
    c.header('Access-Control-Allow-Origin', origin || '*');
    c.header('Vary', 'Origin');
    c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    c.header(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Request-Id, traceparent, Mcp-Session-Id, Accept'
    );
    c.header('Access-Control-Expose-Headers', 'x-request-id, traceparent, x-trace-id');
    if (c.req.method === 'OPTIONS') return c.body(null, 204);
    return next();
  });

  app.get('/health', (c) =>
    c.json({
      status: 'ok',
      service: 'console-api',
      timestamp: new Date().toISOString(),
    })
  );

  // ==================== Projects & Schema Control Plane ====================
  app.get('/api/projects', async (c) => {
    const projects = await storage.controlPlane.listProjects();
    return c.json({ projects });
  });

  app.post('/api/projects', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = CreateProjectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid project payload', details: parsed.error.issues }, 400);
    }
    const project = await storage.controlPlane.createProject(parsed.data);
    return c.json({ project }, 201);
  });

  app.get('/api/schema', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const entries = await storage.controlPlane.listEventSchemas(projectId);
    const grouped: Record<string, Array<{ prop_key: string; value_type: string }>> = {};
    for (const e of entries) {
      if (!grouped[e.event_name]) grouped[e.event_name] = [];
      if (e.prop_key !== '__event__') {
        grouped[e.event_name].push({ prop_key: e.prop_key, value_type: e.value_type });
      }
    }
    return c.json({
      project_id: projectId,
      events: Object.entries(grouped).map(([event_name, properties]) => ({
        event_name,
        properties,
      })),
    });
  });

  // ==================== Overview KPI & Trends ====================
  app.get('/api/overview', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const hours = Math.min(24 * 90, Math.max(1, Number(c.req.query('hours') || 24)));
    const toTsMs = Date.now() + 60_000;
    const fromTsMs = Date.now() - hours * 3_600_000;
    const metrics = await storage.analytics.getOverviewMetrics(projectId, fromTsMs, toTsMs);
    return c.json(metrics);
  });

  // ==================== Sessions Explorer ====================
  app.get('/api/sessions', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const hours = Math.min(24 * 90, Math.max(1, Number(c.req.query('hours') || 24 * 7)));
    const eventName = c.req.query('eventName') || undefined;
    const hasErrors = c.req.query('hasErrors') === '1' || c.req.query('hasErrors') === 'true';
    const hasReplay = c.req.query('hasReplay') === '1' || c.req.query('hasReplay') === 'true';
    const actorQuery = c.req.query('q') || undefined;
    const limit = Number(c.req.query('limit') || 50);

    const sessions = await storage.analytics.listSessions({
      projectId,
      fromTsMs: Date.now() - hours * 3_600_000,
      toTsMs: Date.now() + 60_000,
      eventName,
      hasErrors: hasErrors || undefined,
      hasReplay: hasReplay || undefined,
      actorQuery,
      limit,
    });
    return c.json({ sessions });
  });

  // ==================== Session & Cross-Session User Timelines ====================
  app.get('/api/sessions/:sessionId/timeline', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const sessionId = c.req.param('sessionId');
    const [events, replayChunks] = await Promise.all([
      storage.analytics.getSessionTimeline(projectId, sessionId),
      storage.analytics.listReplayChunks(projectId, sessionId),
    ]);
    return c.json({
      session_id: sessionId,
      events,
      replay_chunks: replayChunks,
    });
  });

  app.get('/api/users/:actorId/timeline', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const actorId = decodeURIComponent(c.req.param('actorId'));
    const days = Math.min(180, Math.max(1, Number(c.req.query('days') || 30)));
    const events = await storage.analytics.getActorTimeline(
      projectId,
      actorId,
      Date.now() - days * 86_400_000
    );
    const uniqueSessions = Array.from(new Set(events.map((e) => e.session_id)));
    const uniqueAnonIds = Array.from(new Set(events.map((e) => e.anonymous_id)));
    return c.json({
      actor_id: actorId,
      session_ids: uniqueSessions,
      linked_anonymous_ids: uniqueAnonIds,
      events,
    });
  });

  // ==================== Custom Event Funnel + Drop-off Error Attribution ====================
  app.post('/api/funnel', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = FunnelRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid funnel query', details: parsed.error.issues }, 400);
    }
    const now = Date.now();
    const res = await storage.analytics.runFunnel({
      project_id: parsed.data.project_id,
      window_seconds: parsed.data.window_seconds,
      from_ts_ms: parsed.data.from_ts_ms ?? now - 7 * 86_400_000,
      to_ts_ms: parsed.data.to_ts_ms ?? now + 60_000,
      steps: parsed.data.steps,
    });
    return c.json(res);
  });

  // ==================== rrweb Replay Chunk Index & HLS-like Keyframe Stream ====================
  app.get('/api/replays/:sessionId/chunks', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const sessionId = c.req.param('sessionId');
    const tabId = c.req.query('tabId') || undefined;
    const chunks = await storage.analytics.listReplayChunks(projectId, sessionId, tabId);
    return c.json({ session_id: sessionId, chunks });
  });

  app.get('/api/replays/:sessionId/stream', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const sessionId = c.req.param('sessionId');
    const requestedTab = c.req.query('tabId') || undefined;
    const fromTs = c.req.query('fromTs') ? Number(c.req.query('fromTs')) : undefined;

    const allChunks = await storage.analytics.listReplayChunks(projectId, sessionId);
    if (allChunks.length === 0) {
      return c.json({ error: 'No replay found for session' }, 404);
    }

    // Group available tabs so UI can offer tab switcher without corrupting DOM diff trees
    const tabCounts = new Map<string, number>();
    for (const ch of allChunks) {
      tabCounts.set(ch.tab_id, (tabCounts.get(ch.tab_id) ?? 0) + 1);
    }
    const availableTabs = Array.from(tabCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([tid]) => tid);

    const activeTab =
      requestedTab && tabCounts.has(requestedTab) ? requestedTab : availableTabs[0];

    const tabChunks = allChunks
      .filter((ch) => ch.tab_id === activeTab)
      .sort((a, b) => a.chunk_index - b.chunk_index);

    // HLS-like keyframe seek: if `fromTs` is provided, start from nearest preceding FullSnapshot chunk K
    let startIdx = 0;
    if (fromTs && Number.isFinite(fromTs)) {
      let targetChunkIdx = tabChunks.findIndex((ch) => ch.end_client_ts >= fromTs);
      if (targetChunkIdx === -1) targetChunkIdx = tabChunks.length - 1;
      for (let i = targetChunkIdx; i >= 0; i--) {
        if (tabChunks[i].has_full_snapshot) {
          startIdx = i;
          break;
        }
      }
    }

    const selectedChunks = tabChunks.slice(startIdx);
    const mergedEvents: Array<Record<string, unknown>> = [];
    const decoder = new TextDecoder();

    for (const ch of selectedChunks) {
      const gz = await storage.blobs.getChunk(ch.object_key);
      if (!gz) continue;
      try {
        const rawJson = decoder.decode(gunzipSync(gz));
        const parsed = JSON.parse(rawJson) as Array<Record<string, unknown>>;
        if (Array.isArray(parsed)) {
          for (const ev of parsed) {
            mergedEvents.push(ev);
          }
        }
      } catch {
        // Skip corrupt chunk gracefully
      }
    }

    mergedEvents.sort((a, b) => Number(a.timestamp ?? 0) - Number(b.timestamp ?? 0));

    return c.json({
      session_id: sessionId,
      tab_id: activeTab,
      available_tabs: availableTabs,
      total_chunks: tabChunks.length,
      loaded_chunks: selectedChunks.length,
      keyframe_chunk_index: selectedChunks[0]?.chunk_index ?? 0,
      start_client_ts: mergedEvents[0]?.timestamp ?? tabChunks[0]?.start_client_ts ?? 0,
      end_client_ts:
        mergedEvents[mergedEvents.length - 1]?.timestamp ??
        tabChunks[tabChunks.length - 1]?.end_client_ts ??
        0,
      events: mergedEvents,
    });
  });

  // ==================== GDPR / PIPL Right-to-be-Forgotten Endpoint ====================
  app.delete('/api/privacy/actor/:actorId', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const actorId = decodeURIComponent(c.req.param('actorId'));
    const { deletedObjectKeys } = await storage.analytics.deleteActorData(projectId, actorId);
    if (deletedObjectKeys.length > 0) {
      await storage.blobs.deleteChunks(deletedObjectKeys);
    }
    return c.json({
      deleted: true,
      actor_id: actorId,
      purged_replay_chunks: deletedObjectKeys.length,
    });
  });

  // ==================== Phase 1: User Dwell & Module Usage Analytics ====================
  app.get('/api/analytics/users', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const hours = Math.min(24 * 90, Math.max(1, Number(c.req.query('hours') || 24 * 7)));
    const brand = c.req.query('brand') || undefined;
    const runtimeMode = c.req.query('runtimeMode') || undefined;
    const actorQuery = c.req.query('q') || undefined;
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') || 50)));
    const now = Date.now();

    const users = await storage.analytics.getUserActivitySummaries({
      projectId,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      brand,
      runtimeMode,
      actorQuery,
      limit,
    });
    return c.json({ project_id: projectId, hours, users });
  });

  app.get('/api/analytics/users/:actorId/summary', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const actorId = decodeURIComponent(c.req.param('actorId'));
    const hours = Math.min(24 * 90, Math.max(1, Number(c.req.query('hours') || 24 * 30)));
    const brand = c.req.query('brand') || undefined;
    const runtimeMode = c.req.query('runtimeMode') || undefined;
    const now = Date.now();

    const users = await storage.analytics.getUserActivitySummaries({
      projectId,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      actorId,
      brand,
      runtimeMode,
      limit: 1,
    });
    return c.json({
      project_id: projectId,
      actor_id: actorId,
      hours,
      summary: users[0] ?? null,
    });
  });

  app.get('/api/analytics/modules', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const hours = Math.min(24 * 90, Math.max(1, Number(c.req.query('hours') || 24 * 7)));
    const actorId = c.req.query('actorId') || undefined;
    const brand = c.req.query('brand') || undefined;
    const runtimeMode = c.req.query('runtimeMode') || undefined;
    const moduleGroup = c.req.query('moduleGroup') || undefined;
    const moduleKey = c.req.query('moduleKey') || undefined;
    const rawGroupBy = c.req.query('groupBy') || 'module_key';
    const groupBy = (['module_key', 'module_group', 'sub_module', 'actor'].includes(rawGroupBy)
      ? rawGroupBy
      : 'module_key') as 'module_key' | 'module_group' | 'sub_module' | 'actor';
    const now = Date.now();

    const report = await storage.analytics.getModuleUsageReport({
      projectId,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      actorId,
      brand,
      runtimeMode,
      moduleGroup,
      moduleKey,
      groupBy,
    });
    return c.json(report);
  });

  app.post('/api/analytics/compare', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = CohortCompareRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid cohort compare payload', details: parsed.error.issues }, 400);
    }
    const now = Date.now();
    const hours = parsed.data.hours ?? 24 * 7;
    const result = await storage.analytics.compareCohorts({
      project_id: parsed.data.project_id,
      dimension: parsed.data.dimension,
      from_ts_ms: parsed.data.from_ts_ms ?? now - hours * 3_600_000,
      to_ts_ms: parsed.data.to_ts_ms ?? now + 60_000,
      module_group: parsed.data.module_group,
      module_key: parsed.data.module_key,
      left: parsed.data.left,
      right: parsed.data.right,
    });
    return c.json(result);
  });

  // ==================== Phase 3: Semantic Catalog, Agent Query API & MCP Server ====================
  app.get('/api/agent/catalog', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const catalog = await buildMergedSemanticCatalog(storage, projectId);
    return c.json(catalog);
  });

  app.put('/api/projects/:projectId/catalog', async (c) => {
    const projectId = c.req.param('projectId');
    const project = await storage.controlPlane.getProjectById(projectId);
    if (!project) {
      return c.json({ error: `Project not found: ${projectId}` }, 404);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = ProjectSemanticCatalogInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid semantic catalog payload', details: parsed.error.issues }, 400);
    }
    const saved = await storage.controlPlane.upsertProjectSemanticCatalog(projectId, {
      project_id: projectId,
      app_name: parsed.data.app_name,
      updated_at: new Date().toISOString(),
      modules: parsed.data.modules,
      events: parsed.data.events,
      metrics_glossary: parsed.data.metrics_glossary ?? [],
      notes: parsed.data.notes,
    });
    return c.json({ catalog: saved });
  });

  app.get('/api/agent/narrative', async (c) => {
    const projectId = c.req.query('projectId') || 'proj_demo';
    const sessionId = c.req.query('sessionId') || undefined;
    const actorId = c.req.query('actorId') || undefined;
    if (!sessionId && !actorId) {
      return c.json({ error: 'Query parameter sessionId or actorId is required' }, 400);
    }
    const hours = Math.min(24 * 90, Math.max(1, Number(c.req.query('hours') || 24 * 7)));
    const maxSteps = Math.min(200, Math.max(10, Number(c.req.query('maxSteps') || 80)));
    const now = Date.now();
    const narrative = await storage.analytics.getSessionNarrative(projectId, {
      sessionId,
      actorId,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      maxSteps,
    });
    return c.json(narrative);
  });

  app.post('/api/agent/query', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = AgentSqlRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid SQL query payload', details: parsed.error.issues }, 400);
    }
    try {
      const result = await storage.analytics.runReadonlySql(
        parsed.data.project_id,
        parsed.data.sql,
        { limit: parsed.data.limit }
      );
      return c.json(result);
    } catch (err) {
      if (err instanceof SqlGuardError) {
        return c.json({ error: err.message, code: 'SQL_GUARD_REJECTED' }, 400);
      }
      return c.json(
        { error: err instanceof Error ? err.message : 'SQL execution failed', code: 'SQL_EXEC_ERROR' },
        400
      );
    }
  });

  app.get('/api/agent/tools', (c) =>
    c.json({
      mcp_endpoint: '/mcp',
      protocol: 'JSON-RPC 2.0 (Model Context Protocol)',
      tools: MCP_TOOL_DEFINITIONS,
    })
  );

  // Streamable HTTP MCP JSON-RPC 2.0 Endpoint
  app.post('/mcp', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } },
        400
      );
    }

    if (Array.isArray(body)) {
      const responses = (
        await Promise.all(body.map((item) => handleMcpJsonRpc(storage, item as JsonRpcRequest)))
      ).filter(Boolean);
      if (responses.length === 0) return c.body(null, 202);
      return c.json(responses);
    }

    const res = await handleMcpJsonRpc(storage, body as JsonRpcRequest);
    if (!res) return c.body(null, 202);
    return c.json(res);
  });

  // ==================== Optional Demo Storefront Backend API (for Live Verification) ====================
  if (options.enableDemoApi) {
    app.post('/demo-api/checkout', async (c) => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const spanId = crypto.randomBytes(8).toString('hex');
      c.header('traceparent', `00-${traceId}-${spanId}-01`);
      c.header('x-request-id', traceId);
      const body = await c.req.json().catch(() => ({}));
      return c.json({ ok: true, order_id: `ord_${traceId.slice(0, 8)}`, trace_id: traceId, body });
    });

    app.post('/demo-api/checkout-fail', async (c) => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const spanId = crypto.randomBytes(8).toString('hex');
      c.header('traceparent', `00-${traceId}-${spanId}-01`);
      c.header('x-request-id', traceId);
      return c.json(
        {
          code: 'PAYMENT_GATEWAY_TIMEOUT',
          message: 'Upstream Stripe/PSP gateway timed out after 502 Bad Gateway',
          trace_id: traceId,
        },
        502
      );
    });

    app.get('/demo-api/slow-inventory', async (c) => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const spanId = crypto.randomBytes(8).toString('hex');
      c.header('traceparent', `00-${traceId}-${spanId}-01`);
      c.header('x-request-id', traceId);
      const delayMs = Math.min(4000, Number(c.req.query('delayMs') || 2200));
      await new Promise((r) => setTimeout(r, delayMs));
      return c.json({ stock: 12, latency_ms: delayMs, trace_id: traceId });
    });
  }

  return app;
}
