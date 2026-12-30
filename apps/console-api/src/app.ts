import crypto from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  AccessAuditChannelSchema,
  AccessAuditOutcomeSchema,
  AgentMessageSendSchema,
  AgentThreadCreateSchema,
  AgentThreadUpdateSchema,
  ApiTokenScopeSchema,
  buildCspSuggestion,
  BUILTIN_SECURITY_RULE_TEMPLATES,
  ErrorIssueLevelSchema,
  ErrorIssueStatusSchema,
  FunnelRequestSchema,
  FunnelStepSessionsRequestSchema,
  isValidIpOrCidr,
  isValidTraceUrlTemplate,
  isValidWebhookUrl,
  MAX_REPLAY_DECOMPRESSED_BYTES,
  MAX_SOURCEMAP_COMPRESSED_BYTES,
  MAX_SOURCEMAP_DECOMPRESSED_BYTES,
  normalizeIpOrCidr,
  ProjectAlertChannelSchema,
  ProjectAlertRuleTypeSchema,
  ProjectEnvironmentSchema,
  ProjectMemberRoleSchema,
  ProjectSecurityConfigInputSchema,
  ProjectSemanticCatalogInputSchema,
  ProjectVisibilitySchema,
  SavedAnalysisInputSchema,
  SavedAnalysisKindSchema,
  SavedAnalysisUpdateSchema,
  SecurityAgentInvestigationInputSchema,
  SecurityIncidentStatusSchema,
  SecurityPolicyListInputSchema,
  SecurityRiskRuleInputSchema,
  SecuritySeveritySchema,
  UserRoleSchema,
  parseOriginListEnv,
  sanitizeReplayEventsCss,
  type AccessAuditChannel,
  type AccessAuditOutcome,
  type ApiHealthSortBy,
  type ErrorIssueDetail,
  type ErrorIssueSortBy,
  type ErrorIssueStatus,
  type ErrorIssueSummary,
  type ReleaseSourceMapSummary,
  type SecurityCategory,
  type SecurityIncidentDetail,
  type SecurityIncidentSortBy,
  type SecurityIncidentStatus,
  type SecuritySeverity,
  type SecurityTrustTier,
} from '@prooftrace/protocol';
import {
  DEFAULT_HTTP_BUCKETS_SEC,
  SourceMapSymbolicator,
  SqlGuardError,
  buildAccessAuditOverview,
  buildDefaultProjectSecurityConfig,
  buildMergedErrorIssueSummary,
  buildMergedSecurityIncidentSummary,
  buildSourceMapObjectKey,
  evaluateOperationalAlerts,
  evaluateProjectAlertRules,
  extractOrCreateRequestIds,
  getRequestContext,
  hydrateAutomationClustersWithInvestigations,
  isMetricsAuthorized,
  mergeErrorIssuesList,
  mergeSecurityIncidentsList,
  normalizeSourceMapUrlPath,
  runProjectAlertsEvaluationCycle,
  runWithRequestContext,
  safeGunzipStreamWithLimit,
  sanitizeDependenciesForProbe,
  testProjectAlertRule,
  updateRequestContext,
  type OpsAlert,
  type ProjectMetricsSignal,
  type StorageRuntime,
} from '@prooftrace/storage';
import {
  AuthHttpError,
  AuthService,
  randomToken,
  sha256Hex,
  type AuthErrorAuditContext,
  type AuthPrincipal,
  type AuthServiceOptions,
} from './auth.js';
import { buildMergedSemanticCatalog } from './catalog.js';
import {
  handleMcpJsonRpc,
  MCP_TOOL_DEFINITIONS,
  type JsonRpcRequest,
  type McpAccessContext,
} from './mcp.js';
import {
  resolveSecurityAgentConfigFromEnv,
  SecurityInvestigationAgent,
  type SecurityAgentConfig,
} from './security-agent.js';
import {
  buildOpsSuggestionsForProject,
  OpsAnalystAgent,
  resolveOpsAgentConfigFromEnv,
  type OpsAgentConfig,
} from './ops-agent.js';
import {
  FeishuDmBotService,
  resolveFeishuBotConfigFromEnv,
  type FeishuBotConfig,
} from './feishu-bot.js';

export interface ConsoleApiOptions {
  storage: StorageRuntime;
  enableDemoApi?: boolean;
  auth?: AuthServiceOptions;
  /** Optional hook to immediately evict stale project API keys/origins/security configs in unified ingest-gateway */
  onProjectMutated?: (apiKey?: string, projectId?: string) => void;
  /** Optional hook returning per-project ingest gateway alert signals in unified deployments */
  getGatewayAlertSignals?: () => ProjectMetricsSignal[];
  /** Optional draining state callback for readiness probes during graceful shutdown */
  isDraining?: () => boolean;
  /** Suppress registering /metrics when mounted alongside ingest-gateway */
  disableMetricsRoute?: boolean;
  /** Slow query warning log threshold in ms (default 1000ms) */
  slowQueryMs?: number;
  /** Optional fetch implementation for outbound project alert webhook delivery (useful for tests) */
  alertFetchFn?: typeof fetch;
  /** Optional pre-built SecurityInvestigationAgent shared with background scheduler (or tests) */
  securityAgent?: SecurityInvestigationAgent;
  /** Optional explicit SecurityAgentConfig override (useful for tests) */
  securityAgentConfig?: SecurityAgentConfig;
  /** Optional fetch implementation for Security Agent LLM calls (useful for tests) */
  agentFetchFn?: typeof fetch;
  /** Optional pre-built OpsAnalystAgent (isolated from Security Agent config) */
  opsAgent?: OpsAnalystAgent;
  /** Optional explicit OpsAgentConfig override (useful for tests) */
  opsAgentConfig?: OpsAgentConfig;
  /** Optional fetch implementation for Ops Agent LLM calls (useful for tests) */
  opsAgentFetchFn?: typeof fetch;
  /** Optional explicit FeishuBotConfig override (useful for tests) */
  feishuBotConfig?: FeishuBotConfig;
  /** Optional fetch implementation for Feishu Open API calls (useful for tests) */
  feishuBotFetchFn?: typeof fetch;
  /** Optional extra operator-configured trusted origins allowed for external replay CSS */
  trustedReplayStyleOrigins?: string[];
}

const KNOWN_STATIC_API_ROUTES = new Set([
  '/api/auth/config',
  '/api/auth/feishu',
  '/api/auth/feishu/callback',
  '/api/auth/local',
  '/api/auth/me',
  '/api/auth/logout',
  '/api/auth/tokens',
  '/api/users/directory',
  '/api/admin/users',
  '/api/admin/invites',
  '/api/admin/tokens',
  '/api/admin/audit/overview',
  '/api/admin/audit/control-plane',
  '/api/admin/ops/health',
  '/api/admin/ops/alerts/check',
  '/api/admin/ops/project-alerts/evaluate',
  '/api/projects',
  '/api/invites/redeem',
  '/api/workspace-invites/redeem',
  '/api/schema',
  '/api/overview',
  '/api/sessions',
  '/api/funnel',
  '/api/funnel/sessions',
  '/api/analytics/users',
  '/api/analytics/modules',
  '/api/analytics/compare',
  '/api/agent/catalog',
  '/api/agent/narrative',
  '/api/agent/query',
  '/api/agent/tools',
  '/api/integrations/feishu/events',
  '/api/integrations/feishu/card',
  '/demo-api/checkout',
  '/demo-api/checkout-fail',
  '/demo-api/slow-inventory',
]);

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

const MAX_REPLAY_STREAM_CHUNKS = 40;
const MAX_REPLAY_STREAM_TOTAL_BYTES = 40 * 1024 * 1024;
const MAX_MCP_BATCH_SIZE = 20;

function normalizeConsoleRoute(pathname: string): string {
  if (pathname === '/health' || pathname === '/healthz' || pathname === '/readyz' || pathname === '/metrics' || pathname === '/mcp') {
    return pathname;
  }
  if (KNOWN_STATIC_API_ROUTES.has(pathname)) {
    return pathname;
  }
  if (pathname.startsWith('/api/projects/')) {
    const rest = pathname.slice('/api/projects/'.length).split('/');
    if (rest.length === 1) return '/api/projects/:projectId';
    if (rest[1] === 'members' && rest.length >= 3) return '/api/projects/:projectId/members/:userId';
    if (rest[1] === 'invites' && rest.length >= 3) return '/api/projects/:projectId/invites/:inviteId';
    if (rest[1] === 'issues' && rest.length >= 3) {
      return rest[2] === 'bulk' ? '/api/projects/:projectId/issues/bulk' : '/api/projects/:projectId/issues/:fingerprint';
    }
    if (rest[1] === 'api-health' && rest[2] === 'detail') return '/api/projects/:projectId/api-health/detail';
    if (rest[1] === 'releases') {
      return rest.length >= 4 ? '/api/projects/:projectId/releases/:release/sourcemaps' : '/api/projects/:projectId/releases/sourcemaps';
    }
    if (rest[1] === 'alert-rules') {
      if (rest[2] === 'evaluate') return '/api/projects/:projectId/alert-rules/evaluate';
      if (rest.length >= 4 && rest[3] === 'test') return '/api/projects/:projectId/alert-rules/:ruleId/test';
      if (rest.length >= 3) return '/api/projects/:projectId/alert-rules/:ruleId';
      return '/api/projects/:projectId/alert-rules';
    }
    if (rest[1] === 'vitals') {
      return rest[2] === 'routes' ? '/api/projects/:projectId/vitals/routes' : '/api/projects/:projectId/vitals/summary';
    }
    if (
      [
        'members',
        'invites',
        'rotate-key',
        'catalog',
        'issues',
        'api-health',
        'frustrations',
        'security',
        'agent',
        'saved-analyses',
      ].includes(rest[1] || '')
    ) {
      return `/api/projects/:projectId/${rest[1]}`;
    }
    return '/api/projects/:projectId/other';
  }
  if (/^\/api\/sessions\/[^/]+\/timeline$/.test(pathname)) return '/api/sessions/:sessionId/timeline';
  if (/^\/api\/users\/[^/]+\/timeline$/.test(pathname)) return '/api/users/:actorId/timeline';
  if (/^\/api\/replays\/[^/]+\/chunks\/\d+$/.test(pathname)) return '/api/replays/:sessionId/chunks/:chunkIndex';
  if (/^\/api\/replays\/[^/]+\/chunks$/.test(pathname)) return '/api/replays/:sessionId/chunks';
  if (/^\/api\/replays\/[^/]+\/stream$/.test(pathname)) return '/api/replays/:sessionId/stream';
  if (/^\/api\/privacy\/actor\/[^/]+$/.test(pathname)) return '/api/privacy/actor/:actorId';
  if (/^\/api\/analytics\/users\/[^/]+\/summary$/.test(pathname)) return '/api/analytics/users/:actorId/summary';
  if (/^\/api\/auth\/tokens\/[^/]+\/revoke$/.test(pathname)) return '/api/auth/tokens/:tokenId/revoke';
  if (/^\/api\/auth\/tokens\/[^/]+$/.test(pathname)) return '/api/auth/tokens/:tokenId';
  if (/^\/api\/admin\/invites\/[^/]+$/.test(pathname)) return '/api/admin/invites/:inviteId';
  if (/^\/api\/admin\/users\/[^/]+\/(role|status)$/.test(pathname)) {
    return pathname.endsWith('/role') ? '/api/admin/users/:userId/role' : '/api/admin/users/:userId/status';
  }
  if (pathname.startsWith('/api/')) return '/api/unknown';
  if (pathname.startsWith('/demo-api/')) return '/demo-api/unknown';
  return '/other';
}

const CreateProjectSchema = z.object({
  name: z.string().trim().min(1).max(128),
  environment: ProjectEnvironmentSchema.default('prod'),
  visibility: ProjectVisibilitySchema.default('private'),
  allowed_origins: z.array(z.string().trim().min(1).max(256)).max(64).optional(),
  replay_mode: z.enum(['off', 'sample', 'on_error', 'always']).optional(),
  replay_sample_rate: z.number().min(0).max(1).optional(),
  rate_limit_qps: z.number().int().min(10).max(100_000).optional(),
  retention_days: z.number().int().min(1).max(3650).optional(),
  trace_url_template: z
    .string()
    .trim()
    .max(1024)
    .refine(isValidTraceUrlTemplate, 'Trace URL template must start with http:// or https://')
    .optional(),
});

const UpdateProjectSchema = z.object({
  name: z.string().trim().min(1).max(128).optional(),
  environment: ProjectEnvironmentSchema.optional(),
  visibility: ProjectVisibilitySchema.optional(),
  allowed_origins: z.array(z.string().trim().min(1).max(256)).max(64).optional(),
  replay_mode: z.enum(['off', 'sample', 'on_error', 'always']).optional(),
  replay_sample_rate: z.number().min(0).max(1).optional(),
  rate_limit_qps: z.number().int().min(10).max(100_000).optional(),
  retention_days: z.number().int().min(1).max(3650).optional(),
  trace_url_template: z
    .string()
    .trim()
    .max(1024)
    .refine(isValidTraceUrlTemplate, 'Trace URL template must start with http:// or https://')
    .optional(),
});

const UpdateErrorIssueSchema = z.object({
  status: ErrorIssueStatusSchema.optional(),
  level: ErrorIssueLevelSchema.optional(),
  assignee_user_id: z.string().trim().max(64).nullable().optional(),
  resolved_in_release: z.string().trim().max(128).optional(),
  ignored_until: z.string().trim().max(64).nullable().optional(),
  note: z.string().max(4000).optional(),
});

const BulkUpdateErrorIssuesSchema = z.object({
  fingerprints: z.array(z.string().trim().min(1).max(128)).min(1).max(100),
  status: ErrorIssueStatusSchema.optional(),
  level: ErrorIssueLevelSchema.optional(),
  assignee_user_id: z.string().trim().max(64).nullable().optional(),
  resolved_in_release: z.string().trim().max(128).optional(),
  ignored_until: z.string().trim().max(64).nullable().optional(),
});

const ProjectAlertRuleBaseSchema = z.object({
  name: z.string().trim().min(1).max(128),
  rule_type: ProjectAlertRuleTypeSchema,
  enabled: z.boolean().optional(),
  channel: ProjectAlertChannelSchema,
  webhook_url: z
    .string()
    .trim()
    .min(8)
    .max(1024)
    .refine(isValidWebhookUrl, 'Webhook URL must be a valid public http(s) URL'),
  window_minutes: z.number().int().min(1).max(1440).optional(),
  cooldown_minutes: z.number().int().min(1).max(1440).optional(),
  threshold_count: z.number().int().min(1).max(1_000_000).optional(),
  threshold_rate_pct: z.number().min(0.1).max(100).optional(),
  threshold_latency_ms: z.number().int().min(50).max(600_000).optional(),
  brand_filter: z.string().trim().max(128).optional(),
  module_filter: z.string().trim().max(256).optional(),
  api_route_filter: z.string().trim().max(256).optional(),
});

const CreateProjectAlertRuleSchema = ProjectAlertRuleBaseSchema.extend({
  channel: ProjectAlertChannelSchema.default('feishu'),
});

const UpdateProjectAlertRuleSchema = ProjectAlertRuleBaseSchema.partial();

const AllowedIpsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(isValidIpOrCidr, 'Each IP allowlist entry must be a valid IPv4/IPv6 address or CIDR')
  )
  .max(64)
  .transform((entries) =>
    Array.from(
      new Set(entries.map((entry) => normalizeIpOrCidr(entry)).filter((v): v is string => Boolean(v)))
    )
  );

const AllowedProjectIdsSchema = z
  .array(z.string().trim().min(1).max(64))
  .max(100)
  .transform((ids) => Array.from(new Set(ids)));

const CreateApiTokenSchema = z.object({
  name: z.string().trim().min(1).max(128),
  scopes: z.array(ApiTokenScopeSchema).min(1).max(3).default(['read', 'write']),
  expires_in_days: z.number().int().min(1).max(365).nullable().optional(),
  allowed_ips: AllowedIpsSchema.optional(),
  allowed_project_ids: AllowedProjectIdsSchema.optional(),
});

const UpdateApiTokenSchema = z.object({
  name: z.string().trim().min(1).max(128).optional(),
  allowed_ips: AllowedIpsSchema.optional(),
  allowed_project_ids: AllowedProjectIdsSchema.optional(),
});

const CreateWorkspaceInviteSchema = z.object({
  role: UserRoleSchema.default('member'),
  note: z.string().trim().max(256).optional(),
  expires_in_hours: z.number().int().min(1).max(24 * 30).default(72),
  max_uses: z.number().int().min(1).max(100).default(1),
});

const AddProjectMemberSchema = z.object({
  user_id: z.string().trim().min(1).max(64),
  role: ProjectMemberRoleSchema.default('viewer'),
});

const CreateProjectInviteSchema = z.object({
  role: ProjectMemberRoleSchema.default('viewer'),
  expires_in_hours: z.number().int().min(1).max(24 * 30).default(72),
  max_uses: z.number().int().min(1).max(100).default(10),
});

const RedeemInviteSchema = z.object({
  token: z.string().trim().min(8).max(256),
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

function getPrincipalDisplayName(
  principal: { kind: 'open_local'; name: string } | { kind: 'user' | 'api_token'; user: { name: string } }
): string {
  return principal.kind === 'open_local' ? principal.name : principal.user.name;
}

export function createConsoleApiApp(options: ConsoleApiOptions) {
  const { storage, onProjectMutated, getGatewayAlertSignals, isDraining } = options;
  const auth = new AuthService(storage, options.auth);
  const symbolicator = new SourceMapSymbolicator(storage.controlPlane, storage.blobs);
  const securityAgent =
    options.securityAgent ??
    new SecurityInvestigationAgent(
      storage,
      options.securityAgentConfig ?? resolveSecurityAgentConfigFromEnv(process.env),
      options.agentFetchFn ?? fetch
    );
  const opsAgent =
    options.opsAgent ??
    new OpsAnalystAgent(
      storage,
      options.opsAgentConfig ?? resolveOpsAgentConfigFromEnv(process.env),
      options.opsAgentFetchFn ?? fetch
    );
  const feishuBotConfig = options.feishuBotConfig ?? resolveFeishuBotConfigFromEnv(process.env);
  const feishuBot = new FeishuDmBotService(
    storage,
    auth,
    opsAgent,
    feishuBotConfig,
    options.feishuBotFetchFn ?? fetch
  );
  const logger = storage.logger.child('console-api');
  const slowQueryMs = options.slowQueryMs ?? Number(process.env.SLOW_QUERY_MS ?? 1000);
  const extraTrustedReplayStyleOrigins =
    options.trustedReplayStyleOrigins ??
    parseOriginListEnv(
      process.env.TRUSTED_REPLAY_STYLE_ORIGINS || process.env.CSP_TRUSTED_STYLE_ORIGINS
    );
  const app = new Hono();

  const httpRequests = storage.metrics.counter(
    'prooftrace_http_requests_total',
    'Total HTTP requests handled by service, normalized route, method, and status'
  );
  const httpDuration = storage.metrics.histogram(
    'prooftrace_http_request_duration_seconds',
    'HTTP request duration in seconds by service and normalized route',
    DEFAULT_HTTP_BUCKETS_SEC
  );
  const httpInFlight = storage.metrics.gauge(
    'prooftrace_http_requests_in_flight',
    'Current in-flight HTTP requests by service and normalized route'
  );
  const replayStreamChunks = storage.metrics.histogram(
    'prooftrace_replay_stream_chunks_fetched',
    'Number of S3 replay chunks fetched per /api/replays/:sessionId/stream call',
    [1, 2, 5, 10, 25, 50, 100, 250]
  );

  const requestAuditState = new WeakMap<
    Request,
    {
      denyReason?: string;
      errorAuditContext?: AuthErrorAuditContext;
      skipDefaultAccessAudit?: boolean;
    }
  >();

  const getAuditState = (req: Request) => {
    let state = requestAuditState.get(req);
    if (!state) {
      state = {};
      requestAuditState.set(req, state);
    }
    return state;
  };

  const extractPathProjectId = (pathname: string): string => {
    const m = pathname.match(/^\/api\/projects\/([^/]+)/);
    return m ? safeDecodeParam(m[1]) : '';
  };

  const resolveAuditChannel = (route: string): AccessAuditChannel => {
    if (route === '/mcp') return 'mcp';
    if (route.startsWith('/api/auth/')) return 'auth';
    if (route.startsWith('/api/admin/')) return 'admin';
    return 'api';
  };

  const shouldSkipAccessAudit = (route: string, method: string): boolean => {
    if (method === 'OPTIONS') return true;
    if (
      route === '/health' ||
      route === '/healthz' ||
      route === '/readyz' ||
      route === '/metrics' ||
      route === '/api/auth/config' ||
      route === '/api/auth/me' ||
      route === '/api/admin/audit/overview' ||
      route === '/api/admin/audit/control-plane' ||
      route.startsWith('/demo-api/')
    ) {
      return true;
    }
    return !route.startsWith('/api/') && route !== '/mcp';
  };

  const recordAudit = (
    principal: AuthPrincipal,
    projectId: string,
    action: string,
    resourceType: string,
    resourceId: string,
    detail?: Record<string, unknown>,
    clientIp?: string
  ) => {
    const mergedDetail = clientIp ? { ...(detail ?? {}), client_ip: clientIp } : detail;
    void storage.controlPlane
      .recordControlPlaneAuditLog({
        project_id: projectId,
        actor_user_id: principal.userId || 'local',
        actor_name: getPrincipalDisplayName(principal),
        action,
        resource_type: resourceType,
        resource_id: resourceId,
        detail_json: mergedDetail,
      })
      .catch(() => {});
  };

  app.onError((err, c) => {
    if (err instanceof AuthHttpError) {
      const state = getAuditState(c.req.raw);
      state.denyReason = err.code;
      if (err.auditContext) state.errorAuditContext = err.auditContext;
      if (err.status >= 500) {
        logger.error('Console API auth server error', {
          route: normalizeConsoleRoute(c.req.path),
          status: err.status,
          code: err.code,
          err,
        });
      }
      return c.json({ error: err.message, code: err.code }, err.status);
    }
    logger.error('Unhandled Console API error', {
      route: normalizeConsoleRoute(c.req.path),
      method: c.req.method,
      err,
    });
    return c.json(
      { error: 'Internal server error', code: 'INTERNAL_ERROR' },
      500
    );
  });

  app.use('/api/*', compress({ threshold: 1024 }));
  app.use('/mcp', compress({ threshold: 1024 }));

  app.use('*', async (c, next) => {
    const origin = c.req.header('origin');
    if (origin && auth.isAllowedCorsOrigin(c, origin)) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Access-Control-Allow-Credentials', 'true');
      c.header('Vary', 'Origin');
    } else if (!origin && !auth.isAuthRequired()) {
      c.header('Access-Control-Allow-Origin', '*');
    }
    c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    c.header(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-CSRF-Token, X-Request-Id, traceparent, Mcp-Session-Id, Accept'
    );
    c.header('Access-Control-Expose-Headers', 'x-request-id, traceparent, x-trace-id, Mcp-Session-Id');
    if (c.req.method === 'OPTIONS') return c.body(null, 204);

    const route = normalizeConsoleRoute(c.req.path);
    const method = c.req.method;
    const { requestId, traceId, traceparent } = extractOrCreateRequestIds((n) => c.req.header(n));
    const queryProjectId = c.req.query('projectId') || undefined;
    c.header('X-Request-Id', requestId);
    c.header('traceparent', traceparent);

    const start = performance.now();
    httpInFlight.inc({ service: 'console-api', route });
    let capturedProjectId = queryProjectId || extractPathProjectId(c.req.path) || '';

    try {
      return await runWithRequestContext(
        {
          requestId,
          traceId,
          service: 'console-api',
          route,
          method,
          projectId: capturedProjectId || undefined,
        },
        async () => {
          await next();
          const ctxProjectId = getRequestContext()?.projectId;
          if (ctxProjectId) capturedProjectId = ctxProjectId;
        }
      );
    } finally {
      const durMs = performance.now() - start;
      const status = c.res.status || 200;
      httpInFlight.dec({ service: 'console-api', route });
      httpRequests.inc({ service: 'console-api', route, method, status: String(status) });
      httpDuration.observe(durMs / 1000, { service: 'console-api', route });

      const auditState = requestAuditState.get(c.req.raw);
      if (!auditState?.skipDefaultAccessAudit && !shouldSkipAccessAudit(route, method)) {
        const principal = auth.getRequestPrincipal(c);
        const errCtx = auditState?.errorAuditContext;
        const resolvedProjectId =
          capturedProjectId || errCtx?.projectId || queryProjectId || extractPathProjectId(c.req.path) || '';
        const clientIp = auth.resolveClientIp(c);
        const userAgent = (c.req.header('user-agent') || '').slice(0, 256);
        const outcome: AccessAuditOutcome =
          status >= 500 ? 'error' : status === 401 || status === 403 ? 'denied' : 'allowed';
        const actorUserId =
          principal && principal.kind !== 'open_local'
            ? principal.user.id
            : errCtx?.actorUserId ?? (principal?.kind === 'open_local' ? 'local' : '');
        const actorName = principal
          ? getPrincipalDisplayName(principal)
          : errCtx?.actorName ?? '';
        const actorRole = principal
          ? principal.kind === 'open_local'
            ? 'admin'
            : principal.user.role
          : errCtx?.actorRole ?? '';
        const authMethod = principal ? principal.authMethod : errCtx?.authMethod ?? '';
        const tokenId =
          principal?.kind === 'api_token' ? principal.token.id : errCtx?.tokenId ?? '';
        const tokenName =
          principal?.kind === 'api_token' ? principal.token.name : errCtx?.tokenName ?? '';
        const tokenPrefix =
          principal?.kind === 'api_token' ? principal.token.prefix : errCtx?.tokenPrefix ?? '';

        void storage.controlPlane
          .recordAccessAuditLog({
            project_id: resolvedProjectId,
            actor_user_id: actorUserId,
            actor_name: actorName,
            actor_role: actorRole,
            auth_method: authMethod,
            token_id: tokenId,
            token_name: tokenName,
            token_prefix: tokenPrefix,
            client_ip: clientIp,
            user_agent: userAgent,
            channel: resolveAuditChannel(route),
            action: `${method} ${route}`,
            method,
            route,
            status_code: status,
            outcome,
            deny_reason: auditState?.denyReason ?? '',
            duration_ms: Math.round(durMs),
            detail_json: errCtx?.detail,
          })
          .catch(() => {});
      }

      const isProbe = route === '/health' || route === '/healthz' || route === '/readyz' || route === '/metrics';
      if (!isProbe) {
        const fields = {
          method,
          route,
          status,
          duration_ms: Number(durMs.toFixed(2)),
          ...(capturedProjectId ? { project_id: capturedProjectId } : {}),
        };
        if (status >= 500) {
          logger.error('HTTP request failed', fields);
        } else if (durMs >= slowQueryMs) {
          logger.warn('Slow Console API request', fields);
        } else {
          logger.info('HTTP request completed', fields);
        }
      }
    }
  });

  async function buildOpsHealthSnapshot(): Promise<{
    status: 'ok' | 'warning' | 'critical';
    alerts: OpsAlert[];
    alert_count: number;
    webhook_configured: boolean;
    runtime: ReturnType<typeof storage.metrics.getNodeRuntimeSnapshot>;
    dependencies: Awaited<ReturnType<typeof storage.checkHealth>>['dependencies'];
    pg_pool: ReturnType<NonNullable<typeof storage.controlPlane.getPoolStats>> | null;
    queue: Awaited<ReturnType<NonNullable<typeof storage.queue.getQueueHealth>>> | null;
    engine: Awaited<ReturnType<NonNullable<typeof storage.analytics.getEngineDiagnostics>>> | null;
    timestamp: string;
  }> {
    const queueHealthPromise = storage.redisQueue
      ? storage.redisQueue.getQueueHealth().catch(() => null)
      : storage.queue.getQueueHealth
        ? storage.queue.getQueueHealth().catch(() => null)
        : Promise.resolve(null);

    const [depHealth, queueHealth, engineDiag] = await Promise.all([
      storage.checkHealth(),
      queueHealthPromise,
      storage.analytics.getEngineDiagnostics
        ? storage.analytics.getEngineDiagnostics().catch(() => null)
        : Promise.resolve(null),
    ]);
    const pgPool = storage.controlPlane.getPoolStats ? storage.controlPlane.getPoolStats() : null;
    const runtime = storage.metrics.getNodeRuntimeSnapshot();

    // Merge gateway sliding-window signals with sliding-window analytics truncation counts
    const sigMap = new Map<string, ProjectMetricsSignal>();
    for (const s of getGatewayAlertSignals?.() ?? []) {
      sigMap.set(s.project_id, { ...s });
    }
    const truncWindow = storage.metrics.windowedCounter('analytics_truncated', 15 * 60_000, 60_000);
    for (const [pid, count] of truncWindow.entries()) {
      if (!pid || count <= 0) continue;
      const prev = sigMap.get(pid) ?? {
        project_id: pid,
        rate_limited_total: 0,
        overflow_total: 0,
      };
      prev.truncated_queries_total = (prev.truncated_queries_total ?? 0) + count;
      prev.truncated_window_minutes = 15;
      sigMap.set(pid, prev);
    }

    const alerts = evaluateOperationalAlerts({
      service: 'console-api',
      runtime,
      dependencies: depHealth.dependencies,
      pgPool,
      queue: queueHealth,
      engine: engineDiag,
      projectSignals: Array.from(sigMap.values()),
    });

    const hasCritical = alerts.some((a) => a.severity === 'critical');
    const status = hasCritical ? 'critical' : alerts.length > 0 ? 'warning' : 'ok';

    return {
      status,
      alerts,
      alert_count: alerts.length,
      webhook_configured: storage.alerts.isWebhookConfigured(),
      runtime,
      dependencies: depHealth.dependencies,
      pg_pool: pgPool,
      queue: queueHealth,
      engine: engineDiag,
      timestamp: new Date().toISOString(),
    };
  }

  app.get('/health', (c) =>
    c.json({
      status: isDraining?.() ? 'draining' : 'ok',
      service: 'console-api',
      queue_mode: storage.queue.mode,
      auth_required: auth.isAuthRequired(),
      timestamp: new Date().toISOString(),
    })
  );

  app.get('/healthz', (c) =>
    c.json({
      status: 'ok',
      service: 'console-api',
      timestamp: new Date().toISOString(),
    })
  );

  app.get('/readyz', async (c) => {
    if (isDraining?.()) {
      return c.json({ status: 'draining', ready: false }, 503);
    }
    const health = await storage.checkHealth();
    const includeDetails =
      process.env.NODE_ENV !== 'production' ||
      (Boolean(process.env.METRICS_BEARER_TOKEN?.trim()) &&
        isMetricsAuthorized((n) => c.req.header(n)));
    return c.json(
      {
        status: health.ok ? 'ready' : 'degraded',
        ready: health.ok,
        queue_mode: storage.queue.mode,
        dependencies: sanitizeDependenciesForProbe(health.dependencies, includeDetails),
        timestamp: new Date().toISOString(),
      },
      health.ok ? 200 : 503
    );
  });

  if (!options.disableMetricsRoute) {
    app.get('/metrics', (c) => {
      if (!isMetricsAuthorized((n) => c.req.header(n))) {
        return c.json({ error: 'Unauthorized metrics scrape' }, 401);
      }
      return c.text(storage.metrics.renderPrometheus(), 200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      });
    });
  }

  // ==================== Auth: Feishu OAuth SSO, Local Login, Sessions & Personal Tokens ====================
  app.get('/api/auth/config', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(auth.getAuthConfig());
  });

  app.get('/api/auth/feishu', async (c) => {
    c.header('Cache-Control', 'no-store');
    const url = await auth.startFeishuLogin(c, c.req.query('returnTo'));
    return c.redirect(url, 302);
  });

  app.get('/api/auth/feishu/callback', async (c) => {
    c.header('Cache-Control', 'no-store');
    const state = getAuditState(c.req.raw);
    state.skipDefaultAccessAudit = true;
    const clientIp = auth.resolveClientIp(c);
    const userAgent = (c.req.header('user-agent') || '').slice(0, 256);
    try {
      const { redirectTo, user } = await auth.completeFeishuLogin(c);
      void storage.controlPlane
        .recordAccessAuditLog({
          actor_user_id: user.id,
          actor_name: user.name,
          actor_role: user.role,
          auth_method: 'feishu_oauth',
          client_ip: clientIp,
          user_agent: userAgent,
          channel: 'auth',
          action: 'auth.login.feishu',
          method: 'GET',
          route: '/api/auth/feishu/callback',
          status_code: 302,
          outcome: 'allowed',
        })
        .catch(() => {});
      return c.redirect(redirectTo, 302);
    } catch (err) {
      logger.warn('Feishu OAuth callback failed', { err });
      void storage.controlPlane
        .recordAccessAuditLog({
          auth_method: 'feishu_oauth',
          client_ip: clientIp,
          user_agent: userAgent,
          channel: 'auth',
          action: 'auth.login.feishu',
          method: 'GET',
          route: '/api/auth/feishu/callback',
          status_code: err instanceof AuthHttpError ? err.status : 401,
          outcome: 'denied',
          deny_reason: err instanceof AuthHttpError ? err.code : 'LOGIN_FAILED',
        })
        .catch(() => {});
      return c.redirect('/login?auth_error=login_failed', 302);
    }
  });

  app.post('/api/auth/local', async (c) => {
    c.header('Cache-Control', 'no-store');
    const body = (await c.req.json().catch(() => null)) as { token?: string } | null;
    const user = await auth.loginLocal(c, String(body?.token ?? ''));
    const state = getAuditState(c.req.raw);
    state.skipDefaultAccessAudit = true;
    void storage.controlPlane
      .recordAccessAuditLog({
        actor_user_id: user.id,
        actor_name: user.name,
        actor_role: user.role,
        auth_method: 'local_token',
        client_ip: auth.resolveClientIp(c),
        user_agent: (c.req.header('user-agent') || '').slice(0, 256),
        channel: 'auth',
        action: 'auth.login.local',
        method: 'POST',
        route: '/api/auth/local',
        status_code: 200,
        outcome: 'allowed',
      })
      .catch(() => {});
    return c.json({ ok: true, user });
  });

  app.get('/api/auth/me', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (!auth.isAuthRequired()) {
      return c.json({ auth_required: false, user: null });
    }
    const principal = await auth.authenticateRequest(c, { requireSessionOnly: true });
    return c.json({ auth_required: true, user: auth.toCurrentUser(principal) });
  });

  app.post('/api/auth/logout', async (c) => {
    c.header('Cache-Control', 'no-store');
    await auth.logout(c);
    return c.json({ ok: true });
  });

  app.get('/api/auth/tokens', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertScope(principal, 'read');
    const clientIp = auth.resolveClientIp(c);
    if (principal.kind === 'open_local') {
      return c.json({ tokens: [], auth_required: false, client_ip: clientIp });
    }
    const tokens = await storage.controlPlane.listUserApiTokens(principal.user.id);
    return c.json({ tokens, auth_required: true, client_ip: clientIp });
  });

  app.post('/api/auth/tokens', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c, { requireSessionOnly: true });
    if (principal.kind === 'open_local') {
      return c.json(
        { error: 'Personal API tokens are only needed when Feishu/local auth is enabled' },
        400
      );
    }
    const body = await c.req.json().catch(() => null);
    const parsed = CreateApiTokenSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid token payload', details: parsed.error.issues }, 400);
    }
    if (parsed.data.scopes.includes('admin') && principal.user.role !== 'admin') {
      return c.json({ error: 'Only admins can create tokens with admin scope' }, 403);
    }
    const plaintext = `pt_pat_${randomToken(28)}`;
    const prefix = plaintext.slice(0, 14);
    const expiresAt =
      parsed.data.expires_in_days !== undefined && parsed.data.expires_in_days !== null
        ? new Date(Date.now() + parsed.data.expires_in_days * 86_400_000).toISOString()
        : null;

    const record = await storage.controlPlane.createUserApiToken({
      id: `tok_${crypto.randomBytes(6).toString('hex')}`,
      user_id: principal.user.id,
      name: parsed.data.name,
      prefix,
      token_digest: sha256Hex(plaintext),
      scopes: Array.from(new Set(parsed.data.scopes)),
      allowed_ips: parsed.data.allowed_ips ?? [],
      allowed_project_ids: parsed.data.allowed_project_ids ?? [],
      expires_at: expiresAt,
    });
    recordAudit(
      principal,
      '',
      'token.created',
      'api_token',
      record.id,
      {
        name: record.name,
        prefix: record.prefix,
        scopes: record.scopes,
        allowed_ips: record.allowed_ips ?? [],
        allowed_project_ids: record.allowed_project_ids ?? [],
        expires_at: record.expires_at,
      },
      auth.resolveClientIp(c)
    );
    return c.json({ token: record, plaintext_token: plaintext }, 201);
  });

  app.patch('/api/auth/tokens/:tokenId', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c, { requireSessionOnly: true });
    if (principal.kind === 'open_local') {
      return c.json({ error: 'Personal API tokens require authentication to be enabled' }, 400);
    }
    const tokenId = c.req.param('tokenId');
    const body = await c.req.json().catch(() => null);
    const parsed = UpdateApiTokenSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid token update payload', details: parsed.error.issues }, 400);
    }
    const updated = await storage.controlPlane.updateUserApiToken(
      tokenId,
      parsed.data,
      principal.user.role === 'admin' ? undefined : principal.user.id
    );
    if (!updated) return c.json({ error: 'Token not found or already revoked' }, 404);
    recordAudit(
      principal,
      '',
      'token.updated',
      'api_token',
      tokenId,
      {
        name: updated.name,
        allowed_ips: updated.allowed_ips ?? [],
        allowed_project_ids: updated.allowed_project_ids ?? [],
      },
      auth.resolveClientIp(c)
    );
    return c.json({ token: updated });
  });

  app.post('/api/auth/tokens/:tokenId/revoke', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c, { requireSessionOnly: true });
    if (principal.kind === 'open_local') {
      return c.json({ revoked: false });
    }
    const tokenId = c.req.param('tokenId');
    const revoked = await storage.controlPlane.revokeUserApiToken(
      tokenId,
      principal.user.role === 'admin' ? undefined : principal.user.id
    );
    if (!revoked) return c.json({ error: 'Token not found or already revoked' }, 404);
    recordAudit(
      principal,
      '',
      'token.revoked',
      'api_token',
      tokenId,
      undefined,
      auth.resolveClientIp(c)
    );
    return c.json({ revoked: true, id: tokenId });
  });

  // Enterprise teammate directory (for adding project members)
  app.get('/api/users/directory', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertScope(principal, 'read');
    const q = (c.req.query('q') || '').trim().toLowerCase();
    const allUsers = await storage.controlPlane.listUsers();
    const users = allUsers
      .filter((u) => auth.isActiveTenantUser(u))
      .filter((u) => !q || u.name.toLowerCase().includes(q) || u.subject.toLowerCase().includes(q))
      .slice(0, 50)
      .map((u) => ({
        id: u.id,
        name: u.name,
        avatar_url: u.avatar_url,
        role: u.role,
      }));
    return c.json({ users });
  });

  // Admin-only Operational Health & Active Bottleneck Alerts
  app.get('/api/admin/ops/health', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const snapshot = await buildOpsHealthSnapshot();
    return c.json(snapshot);
  });

  app.post('/api/admin/ops/alerts/check', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const snapshot = await buildOpsHealthSnapshot();
    const dispatched = await storage.alerts.notify(snapshot.alerts);
    return c.json({
      status: snapshot.status,
      alert_count: snapshot.alert_count,
      alerts: snapshot.alerts,
      dispatched,
      webhook_configured: snapshot.webhook_configured,
      timestamp: snapshot.timestamp,
    });
  });

  app.post('/api/admin/ops/project-alerts/evaluate', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const body = (await c.req.json().catch(() => ({}))) as { ignore_cooldown?: boolean } | null;
    const origin = auth.resolvePublicOrigin(c);
    const outcome = await runProjectAlertsEvaluationCycle({
      analytics: storage.analytics,
      controlPlane: storage.controlPlane,
      publicConsoleUrl: origin,
      fetchFn: options.alertFetchFn,
      ignoreCooldown: Boolean(body?.ignore_cooldown),
      logger: logger.child('project-alerts'),
      metrics: storage.metrics,
    });
    return c.json(outcome);
  });

  // Admin-only user management, workspace invites, token governance & audit center
  app.get('/api/admin/users', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const users = await storage.controlPlane.listAdminUserSummaries();
    return c.json({ users });
  });

  app.post('/api/admin/users/:userId/role', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const userId = c.req.param('userId');
    const body = (await c.req.json().catch(() => null)) as { role?: unknown } | null;
    const parsedRole = UserRoleSchema.safeParse(body?.role);
    if (!parsedRole.success) {
      return c.json({ error: 'role must be viewer, member, or admin' }, 400);
    }
    if (principal.kind !== 'open_local' && principal.user.id === userId) {
      return c.json({ error: 'Cannot change your own role' }, 400);
    }
    const target = await storage.controlPlane.getUserById(userId);
    if (!target) return c.json({ error: 'User not found' }, 404);
    if (target.role === 'admin' && target.enabled && parsedRole.data !== 'admin') {
      const all = await storage.controlPlane.listUsers();
      const activeAdmins = all.filter(
        (u) => u.provider === target.provider && u.role === 'admin' && u.enabled
      );
      if (activeAdmins.length <= 1) {
        return c.json({ error: 'At least one active admin must remain' }, 409);
      }
    }
    const updated = await storage.controlPlane.updateUserRole(userId, parsedRole.data);
    auth.invalidateAccessCache({ userId });
    recordAudit(
      principal,
      '',
      'admin.user.role_updated',
      'user',
      userId,
      {
        target_name: target.name,
        from_role: target.role,
        to_role: parsedRole.data,
      },
      auth.resolveClientIp(c)
    );
    return c.json({ user: updated });
  });

  app.post('/api/admin/users/:userId/status', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const userId = c.req.param('userId');
    const body = (await c.req.json().catch(() => null)) as { enabled?: unknown } | null;
    if (typeof body?.enabled !== 'boolean') {
      return c.json({ error: 'enabled must be a boolean' }, 400);
    }
    if (principal.kind !== 'open_local' && principal.user.id === userId) {
      return c.json({ error: 'Cannot change your own status' }, 400);
    }
    const target = await storage.controlPlane.getUserById(userId);
    if (!target) return c.json({ error: 'User not found' }, 404);
    if (!body.enabled && target.role === 'admin' && target.enabled) {
      const all = await storage.controlPlane.listUsers();
      const activeAdmins = all.filter(
        (u) => u.provider === target.provider && u.role === 'admin' && u.enabled
      );
      if (activeAdmins.length <= 1) {
        return c.json({ error: 'Cannot disable the last active admin' }, 409);
      }
    }
    const updated = await storage.controlPlane.updateUserEnabled(userId, body.enabled);
    auth.invalidateAccessCache({ userId });
    recordAudit(
      principal,
      '',
      'admin.user.status_updated',
      'user',
      userId,
      { target_name: target.name, enabled: body.enabled },
      auth.resolveClientIp(c)
    );
    return c.json({ user: updated });
  });

  app.get('/api/admin/invites', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const invites = await storage.controlPlane.listWorkspaceInvites();
    return c.json({ invites });
  });

  app.post('/api/admin/invites', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const body = await c.req.json().catch(() => ({}));
    const parsed = CreateWorkspaceInviteSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid workspace invite payload', details: parsed.error.issues }, 400);
    }
    const rawToken = `winv_${randomToken(24)}`;
    const expiresAt = new Date(
      Date.now() + parsed.data.expires_in_hours * 3_600_000
    ).toISOString();
    const invite = await storage.controlPlane.createWorkspaceInvite({
      id: `winv_${crypto.randomBytes(6).toString('hex')}`,
      token_digest: sha256Hex(rawToken),
      role: parsed.data.role,
      note: parsed.data.note ?? '',
      created_by: principal.userId || 'local',
      created_by_name: getPrincipalDisplayName(principal),
      max_uses: parsed.data.max_uses,
      expires_at: expiresAt,
    });
    const origin = auth.resolvePublicOrigin(c);
    recordAudit(
      principal,
      '',
      'admin.workspace_invite.created',
      'workspace_invite',
      invite.id,
      { role: invite.role, max_uses: invite.max_uses, note: invite.note },
      auth.resolveClientIp(c)
    );
    return c.json(
      {
        invite,
        invite_token: rawToken,
        invite_url: `${origin}/?ws_invite=${encodeURIComponent(rawToken)}`,
      },
      201
    );
  });

  app.delete('/api/admin/invites/:inviteId', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const inviteId = c.req.param('inviteId');
    const revoked = await storage.controlPlane.revokeWorkspaceInvite(inviteId);
    if (!revoked) return c.json({ error: 'Workspace invite not found or already revoked' }, 404);
    recordAudit(
      principal,
      '',
      'admin.workspace_invite.revoked',
      'workspace_invite',
      inviteId,
      undefined,
      auth.resolveClientIp(c)
    );
    return c.json({ revoked: true, id: inviteId });
  });

  app.post('/api/workspace-invites/redeem', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertScope(principal, 'write');
    if (principal.kind === 'open_local') {
      return c.json({ error: 'Workspace invites require authentication to be enabled' }, 400);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = RedeemInviteSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid invite token' }, 400);
    }
    const redeemed = await storage.controlPlane.redeemWorkspaceInvite(
      sha256Hex(parsed.data.token),
      principal.user.id
    );
    if (!redeemed) {
      return c.json({ error: 'Workspace invite link is invalid, expired, revoked, or exhausted' }, 404);
    }
    auth.invalidateAccessCache({ userId: principal.user.id });
    recordAudit(
      principal,
      '',
      'workspace_invite.redeemed',
      'workspace_invite',
      redeemed.invite_id,
      {
        previous_role: redeemed.previous_role,
        role: redeemed.role,
        upgraded: redeemed.upgraded,
      },
      auth.resolveClientIp(c)
    );
    return c.json({
      joined: true,
      role: redeemed.role,
      previous_role: redeemed.previous_role,
      upgraded: redeemed.upgraded,
    });
  });

  app.get('/api/admin/tokens', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const limit = parseBoundedInt(c.req.query('limit'), 300, 1, 500);
    const tokens = await storage.controlPlane.listAllUserApiTokens(limit);
    return c.json({ tokens });
  });

  app.get('/api/admin/audit/overview', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const limit = parseBoundedInt(c.req.query('limit'), 100, 1, 500);
    const projectId = c.req.query('projectId')?.trim() || undefined;
    const rawChannel = c.req.query('channel')?.trim();
    const channelParsed = rawChannel ? AccessAuditChannelSchema.safeParse(rawChannel) : null;
    const channel = channelParsed?.success ? channelParsed.data : undefined;
    const rawOutcome = c.req.query('outcome')?.trim();
    const outcomeParsed = rawOutcome ? AccessAuditOutcomeSchema.safeParse(rawOutcome) : null;
    const outcome = outcomeParsed?.success ? outcomeParsed.data : undefined;
    const clientIp = c.req.query('ip')?.trim() || undefined;
    const actorUserId = c.req.query('userId')?.trim() || undefined;
    const tokenId = c.req.query('tokenId')?.trim() || undefined;

    const toIso = new Date(Date.now() + 60_000).toISOString();
    const fromIso = new Date(Date.now() - hours * 3_600_000).toISOString();

    const [rows, projects] = await Promise.all([
      storage.controlPlane.listAccessAuditLogs({
        fromIso,
        toIso,
        projectId,
        channel,
        outcome,
        clientIp,
        actorUserId,
        tokenId,
        limit: 20_000,
      }),
      storage.controlPlane.listProjects(),
    ]);
    const projectNameMap = new Map(projects.map((p) => [p.id, p.name]));
    const overview = buildAccessAuditOverview({
      rows,
      fromIso,
      toIso,
      hours,
      projectId: projectId ?? null,
      projectNameMap,
      logLimit: limit,
    });
    return c.json(overview);
  });

  app.get('/api/admin/audit/control-plane', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertAdmin(principal);
    const projectId = c.req.query('projectId')?.trim() || undefined;
    const limit = parseBoundedInt(c.req.query('limit'), 150, 1, 500);
    const logs = await storage.controlPlane.listControlPlaneAuditLogs(projectId, limit);
    return c.json({ logs });
  });

  // ==================== Projects, Ingest Keys, Members & Invite Links ====================
  app.get('/api/projects', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projects = await auth.listAccessibleProjects(principal);
    return c.json({ projects });
  });

  app.post('/api/projects', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertCanCreateProject(principal);
    const body = await c.req.json().catch(() => null);
    const parsed = CreateProjectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid project payload', details: parsed.error.issues }, 400);
    }
    const ownerUserId = principal.kind === 'open_local' ? '' : principal.user.id;
    const ownerName = principal.kind === 'open_local' ? 'Local' : principal.user.name;

    const project = await storage.controlPlane.createProject({
      ...parsed.data,
      visibility: 'private',
      owner_user_id: ownerUserId,
      owner_name: ownerName,
    });
    recordAudit(
      principal,
      project.id,
      'project.created',
      'project',
      project.id,
      { name: project.name, environment: project.environment },
      auth.resolveClientIp(c)
    );
    return c.json(
      {
        project: {
          ...project,
          effective_role: principal.kind === 'open_local' ? 'admin' : 'owner',
        },
      },
      201
    );
  });

  app.patch('/api/projects/:projectId', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const { effectiveRole } = await auth.assertProjectAccess(principal, projectId, 'edit');

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateProjectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid project update payload', details: parsed.error.issues }, 400);
    }
    const sanitizedPatch = {
      ...parsed.data,
      ...(parsed.data.visibility !== undefined ? { visibility: 'private' as const } : {}),
    };
    const updated = await storage.controlPlane.updateProject(projectId, sanitizedPatch);
    if (!updated) return c.json({ error: 'Project not found' }, 404);
    auth.invalidateAccessCache({ projectId });
    onProjectMutated?.(updated.public_api_key);
    recordAudit(
      principal,
      projectId,
      'project.updated',
      'project',
      projectId,
      {
        name: updated.name,
        environment: updated.environment,
        replay_mode: updated.replay_mode,
      },
      auth.resolveClientIp(c)
    );
    return c.json({ project: { ...updated, effective_role: effectiveRole } });
  });

  app.post('/api/projects/:projectId/rotate-key', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const { effectiveRole } = await auth.assertProjectAccess(principal, projectId, 'edit');

    const rotated = await storage.controlPlane.rotateProjectApiKey(projectId);
    if (!rotated) return c.json({ error: 'Project not found' }, 404);
    auth.invalidateAccessCache({ projectId });
    onProjectMutated?.(rotated.previous_api_key, projectId);
    recordAudit(
      principal,
      projectId,
      'project.api_key.rotated',
      'project',
      projectId,
      undefined,
      auth.resolveClientIp(c)
    );
    return c.json({
      project: { ...rotated.project, effective_role: effectiveRole },
      rotated: true,
    });
  });

  app.delete('/api/projects/:projectId', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const { project } = await auth.assertProjectAccess(principal, projectId, 'delete');

    const { deletedObjectKeys } = await storage.analytics.deleteProjectData(projectId);
    const sourceMaps = await storage.controlPlane.listReleaseSourceMaps(projectId);
    const allBlobKeys = [
      ...deletedObjectKeys,
      ...sourceMaps.map((sm) => sm.object_key),
    ];
    if (allBlobKeys.length > 0) {
      await storage.blobs.deleteChunks(allBlobKeys);
    }
    await storage.controlPlane.deleteProject(projectId);
    auth.invalidateAccessCache({ projectId });
    onProjectMutated?.(project.public_api_key, projectId);
    recordAudit(
      principal,
      projectId,
      'project.deleted',
      'project',
      projectId,
      { name: project.name },
      auth.resolveClientIp(c)
    );
    return c.json({
      deleted: true,
      project_id: projectId,
      purged_replay_chunks: deletedObjectKeys.length,
    });
  });

  app.get('/api/projects/:projectId/members', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const { project } = await auth.assertProjectAccess(principal, projectId, 'read');
    const members = await storage.controlPlane.listProjectMembers(projectId);
    return c.json({
      project_id: projectId,
      owner_user_id: project.owner_user_id,
      owner_name: project.owner_name,
      members,
    });
  });

  app.post('/api/projects/:projectId/members', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const { project } = await auth.assertProjectAccess(principal, projectId, 'edit');

    const body = await c.req.json().catch(() => null);
    const parsed = AddProjectMemberSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid member payload', details: parsed.error.issues }, 400);
    }
    if (parsed.data.user_id === project.owner_user_id) {
      return c.json({ error: 'Project owner already has full access' }, 400);
    }
    const targetUser = await storage.controlPlane.getUserById(parsed.data.user_id);
    if (!targetUser || !auth.isActiveTenantUser(targetUser)) {
      return c.json({ error: 'Target user not found or disabled' }, 404);
    }
    const member = await storage.controlPlane.upsertProjectMember({
      project_id: projectId,
      user_id: targetUser.id,
      role: parsed.data.role,
      added_by: principal.userId || 'local',
    });
    auth.invalidateAccessCache({ projectId, userId: targetUser.id });
    recordAudit(
      principal,
      projectId,
      'project.member.added',
      'project_member',
      targetUser.id,
      { target_name: targetUser.name, role: parsed.data.role },
      auth.resolveClientIp(c)
    );
    return c.json({ member }, 201);
  });

  app.delete('/api/projects/:projectId/members/:userId', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const userId = c.req.param('userId');
    await auth.assertProjectAccess(principal, projectId, 'edit');
    const removed = await storage.controlPlane.removeProjectMember(projectId, userId);
    if (!removed) return c.json({ error: 'Member not found' }, 404);
    auth.invalidateAccessCache({ projectId, userId });
    recordAudit(
      principal,
      projectId,
      'project.member.removed',
      'project_member',
      userId,
      undefined,
      auth.resolveClientIp(c)
    );
    return c.json({ removed: true, project_id: projectId, user_id: userId });
  });

  app.get('/api/projects/:projectId/invites', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    await auth.assertProjectAccess(principal, projectId, 'edit');
    const invites = await storage.controlPlane.listProjectInvites(projectId);
    return c.json({ project_id: projectId, invites });
  });

  app.post('/api/projects/:projectId/invites', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    await auth.assertProjectAccess(principal, projectId, 'edit');

    const body = await c.req.json().catch(() => ({}));
    const parsed = CreateProjectInviteSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid invite payload', details: parsed.error.issues }, 400);
    }

    const rawToken = `inv_${randomToken(24)}`;
    const expiresAt = new Date(
      Date.now() + parsed.data.expires_in_hours * 3_600_000
    ).toISOString();
    const invite = await storage.controlPlane.createProjectInvite({
      id: `pinv_${crypto.randomBytes(6).toString('hex')}`,
      project_id: projectId,
      token_digest: sha256Hex(rawToken),
      role: parsed.data.role,
      created_by: principal.userId || 'local',
      created_by_name: principal.kind === 'open_local' ? 'Local' : principal.user.name,
      max_uses: parsed.data.max_uses,
      expires_at: expiresAt,
    });
    const origin = auth.resolvePublicOrigin(c);
    recordAudit(
      principal,
      projectId,
      'project.invite.created',
      'project_invite',
      invite.id,
      { role: invite.role, max_uses: invite.max_uses },
      auth.resolveClientIp(c)
    );
    return c.json(
      {
        invite,
        invite_token: rawToken,
        invite_url: `${origin}/?invite=${encodeURIComponent(rawToken)}`,
      },
      201
    );
  });

  app.delete('/api/projects/:projectId/invites/:inviteId', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const inviteId = c.req.param('inviteId');
    await auth.assertProjectAccess(principal, projectId, 'edit');
    const revoked = await storage.controlPlane.revokeProjectInvite(projectId, inviteId);
    if (!revoked) return c.json({ error: 'Invite not found or already revoked' }, 404);
    recordAudit(
      principal,
      projectId,
      'project.invite.revoked',
      'project_invite',
      inviteId,
      undefined,
      auth.resolveClientIp(c)
    );
    return c.json({ revoked: true, id: inviteId });
  });

  app.post('/api/invites/redeem', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    auth.assertScope(principal, 'write');
    if (principal.kind === 'open_local') {
      return c.json({ error: 'Invites require Feishu/local authentication to be enabled' }, 400);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = RedeemInviteSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid invite token' }, 400);
    }
    const redeemed = await storage.controlPlane.redeemProjectInvite(
      sha256Hex(parsed.data.token),
      principal.user.id
    );
    if (!redeemed) {
      return c.json({ error: 'Invite link is invalid, expired, revoked, or exhausted' }, 404);
    }
    auth.invalidateAccessCache({ projectId: redeemed.project_id, userId: principal.user.id });
    recordAudit(
      principal,
      redeemed.project_id,
      'project.invite.redeemed',
      'project_invite',
      redeemed.invite_id,
      { role: redeemed.role },
      auth.resolveClientIp(c)
    );
    const project = await storage.controlPlane.getProjectById(redeemed.project_id);
    return c.json({
      joined: true,
      project_id: redeemed.project_id,
      project_name: project?.name ?? redeemed.project_id,
      role: redeemed.role,
    });
  });

  // ==================== Schema, Overview, Sessions & Replays (Project-Scoped) ====================
  app.get('/api/schema', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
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

  app.get('/api/overview', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
    const hours = parseBoundedInt(c.req.query('hours'), 24, 1, 24 * 90);
    const toTsMs = Date.now() + 60_000;
    const fromTsMs = Date.now() - hours * 3_600_000;
    const metrics = await storage.analytics.getOverviewMetrics(projectId, fromTsMs, toTsMs);
    return c.json(metrics);
  });

  app.get('/api/sessions', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const eventName = c.req.query('eventName') || undefined;
    const urlPath = c.req.query('urlPath') || undefined;
    const brand = c.req.query('brand') || undefined;
    const runtimeMode = c.req.query('runtimeMode') || undefined;
    const hasErrors = c.req.query('hasErrors') === '1' || c.req.query('hasErrors') === 'true';
    const hasReplay = c.req.query('hasReplay') === '1' || c.req.query('hasReplay') === 'true';
    const meaningfulReplay =
      c.req.query('meaningfulReplay') === '1' || c.req.query('meaningfulReplay') === 'true';
    const actorQuery = c.req.query('q') || undefined;
    const rawSort = c.req.query('sortBy');
    const sortBy =
      rawSort === 'active_ms' || rawSort === 'errors' || rawSort === 'recent'
        ? rawSort
        : undefined;
    const maxOffset = 10_000;
    const limit = parseBoundedInt(c.req.query('limit'), 50, 1, 200);
    const offset = parseBoundedInt(c.req.query('offset'), 0, 0, maxOffset);

    const page = await storage.analytics.listSessionsPage({
      projectId,
      fromTsMs: Date.now() - hours * 3_600_000,
      toTsMs: Date.now() + 60_000,
      eventName,
      urlPath,
      brand,
      runtimeMode,
      hasErrors: hasErrors || undefined,
      hasReplay: hasReplay || undefined,
      meaningfulReplay: meaningfulReplay || undefined,
      actorQuery,
      sortBy,
      limit,
      offset,
    });
    return c.json({
      sessions: page.sessions,
      total: page.total,
      has_more: page.has_more && offset + limit <= maxOffset,
      limit,
      offset,
    });
  });

  app.get('/api/sessions/:sessionId/timeline', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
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
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
    const actorId = safeDecodeParam(c.req.param('actorId'));
    const days = parseBoundedInt(c.req.query('days'), 30, 1, 180);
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

  app.post('/api/funnel', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const body = await c.req.json().catch(() => null);
    const parsed = FunnelRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid funnel query', details: parsed.error.issues }, 400);
    }
    await auth.assertProjectAccess(principal, parsed.data.project_id, 'read');
    updateRequestContext({ projectId: parsed.data.project_id });
    const now = Date.now();
    const res = await storage.analytics.runFunnel({
      project_id: parsed.data.project_id,
      window_seconds: parsed.data.window_seconds,
      from_ts_ms: parsed.data.from_ts_ms ?? now - 7 * 86_400_000,
      to_ts_ms: parsed.data.to_ts_ms ?? now + 60_000,
      steps: parsed.data.steps,
      brand: parsed.data.brand,
      runtime_mode: parsed.data.runtime_mode,
    });
    return c.json(res);
  });

  app.post('/api/funnel/sessions', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const body = await c.req.json().catch(() => null);
    const parsed = FunnelStepSessionsRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid funnel sessions query', details: parsed.error.issues }, 400);
    }
    if (parsed.data.step_index > parsed.data.steps.length) {
      return c.json({ error: 'step_index exceeds funnel steps length' }, 400);
    }
    if (parsed.data.outcome === 'dropped' && parsed.data.step_index < 2) {
      return c.json({ error: 'step_index must be >= 2 when outcome is dropped' }, 400);
    }
    await auth.assertProjectAccess(principal, parsed.data.project_id, 'read');
    updateRequestContext({ projectId: parsed.data.project_id });
    const now = Date.now();
    const res = await storage.analytics.getFunnelStepSessions({
      project_id: parsed.data.project_id,
      window_seconds: parsed.data.window_seconds,
      from_ts_ms: parsed.data.from_ts_ms ?? now - 7 * 86_400_000,
      to_ts_ms: parsed.data.to_ts_ms ?? now + 60_000,
      steps: parsed.data.steps,
      brand: parsed.data.brand,
      runtime_mode: parsed.data.runtime_mode,
      step_index: parsed.data.step_index,
      outcome: parsed.data.outcome,
      limit: parsed.data.limit ?? 15,
    });
    return c.json(res);
  });

  app.get('/api/replays/:sessionId/chunks', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
    const sessionId = c.req.param('sessionId');
    const tabId = c.req.query('tabId') || undefined;
    const chunks = await storage.analytics.listReplayChunks(projectId, sessionId, tabId);
    return c.json({ session_id: sessionId, chunks });
  });

  // Direct immutable gzipped replay chunk passthrough (zero server-side gunzip/re-stringify)
  app.get('/api/replays/:sessionId/chunks/:chunkIndex', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
    const sessionId = c.req.param('sessionId');
    const chunkIndex = Number(c.req.param('chunkIndex'));
    const tabId = c.req.query('tabId') || undefined;
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      return c.json({ error: 'Invalid chunkIndex' }, 400);
    }

    const chunks = await storage.analytics.listReplayChunks(projectId, sessionId, tabId);
    const match = chunks.find((ch) => ch.chunk_index === chunkIndex);
    if (!match) {
      return c.json({ error: 'Replay chunk not found' }, 404);
    }
    const gz = await storage.blobs.getChunk(match.object_key);
    if (!gz) {
      return c.json({ error: 'Replay chunk object missing' }, 404);
    }

    const payload = new Uint8Array(gz.byteLength);
    payload.set(gz);
    return new Response(payload, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Cache-Control': 'private, max-age=3600, immutable',
        'X-Replay-Chunk-Index': String(match.chunk_index),
        'X-Replay-Tab-Id': match.tab_id,
      },
    });
  });

  app.get('/api/replays/:sessionId/stream', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    const { project } = await auth.assertProjectAccess(principal, projectId, 'read');
    const sessionId = c.req.param('sessionId');
    const requestedTab = c.req.query('tabId') || undefined;
    const fromTs = c.req.query('fromTs') ? Number(c.req.query('fromTs')) : undefined;
    const rawChunkOffset = c.req.query('chunkOffset');
    const chunkOffset =
      rawChunkOffset !== undefined &&
      rawChunkOffset !== '' &&
      Number.isFinite(Number(rawChunkOffset))
        ? Math.max(0, Math.floor(Number(rawChunkOffset)))
        : undefined;
    const rawMaxChunks = c.req.query('maxChunks') ? Number(c.req.query('maxChunks')) : undefined;
    const maxChunks =
      rawMaxChunks && Number.isFinite(rawMaxChunks) && rawMaxChunks > 0
        ? Math.min(MAX_REPLAY_STREAM_CHUNKS, Math.floor(rawMaxChunks))
        : MAX_REPLAY_STREAM_CHUNKS;

    const allChunks = await storage.analytics.listReplayChunks(projectId, sessionId);
    if (allChunks.length === 0) {
      return c.json({ error: 'No replay found for session' }, 404);
    }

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
      .sort((a, b) => a.start_client_ts - b.start_client_ts || a.chunk_index - b.chunk_index);

    let startIdx = 0;
    if (chunkOffset !== undefined) {
      // Streaming buffer append cursor: start strictly at chunkOffset without backtracking to an older keyframe
      startIdx = chunkOffset;
    } else if (fromTs && Number.isFinite(fromTs)) {
      let targetChunkIdx = tabChunks.findIndex((ch) => ch.end_client_ts >= fromTs);
      if (targetChunkIdx === -1) targetChunkIdx = tabChunks.length - 1;
      for (let i = targetChunkIdx; i >= 0; i--) {
        if (tabChunks[i].has_full_snapshot) {
          startIdx = i;
          break;
        }
      }
    }

    if (chunkOffset !== undefined && startIdx >= tabChunks.length) {
      const lastChunk = tabChunks[tabChunks.length - 1];
      const lastEndTs = lastChunk?.end_client_ts ?? 0;
      const isSettledEmpty = lastEndTs > 0 && Date.now() - lastEndTs > 5 * 60_000;
      c.header('Cache-Control', isSettledEmpty ? 'private, max-age=300' : 'private, no-cache');
      return c.json({
        session_id: sessionId,
        tab_id: activeTab,
        available_tabs: availableTabs,
        total_chunks: tabChunks.length,
        loaded_chunks: 0,
        next_chunk_offset: tabChunks.length,
        truncated: false,
        keyframe_chunk_index: lastChunk?.chunk_index ?? 0,
        start_client_ts: lastEndTs,
        end_client_ts: lastEndTs,
        events: [],
        css_diagnostics: {
          inlined_stylesheets: 0,
          allowed_external_stylesheets: 0,
          blocked_external_stylesheets: 0,
          blocked_imports: 0,
          blocked_origins: [],
        },
      });
    }

    const allRemainingChunks = tabChunks.slice(startIdx);
    const selectedChunks = allRemainingChunks.slice(0, maxChunks);
    let streamTruncated = allRemainingChunks.length > selectedChunks.length;
    replayStreamChunks.observe(selectedChunks.length);
    const mergedEvents: Array<Record<string, unknown>> = [];
    const decoder = new TextDecoder();

    // Bounded-concurrency S3 fetch + off-main-thread streaming gunzip (avoids serial RTT & Event Loop stall)
    const FETCH_CONCURRENCY = 6;
    const chunkEventsByIdx: Array<Array<Record<string, unknown>>> = new Array(selectedChunks.length);
    const chunkBytesByIdx: number[] = new Array(selectedChunks.length).fill(0);
    let cursor = 0;

    const worker = async () => {
      while (cursor < selectedChunks.length) {
        const idx = cursor++;
        const ch = selectedChunks[idx];
        const gz = await storage.blobs.getChunk(ch.object_key);
        if (!gz) continue;
        try {
          const rawBytes = await safeGunzipStreamWithLimit(gz, MAX_REPLAY_DECOMPRESSED_BYTES);
          const parsed = JSON.parse(decoder.decode(rawBytes)) as Array<Record<string, unknown>>;
          if (Array.isArray(parsed)) {
            chunkEventsByIdx[idx] = parsed;
            chunkBytesByIdx[idx] = rawBytes.byteLength;
          }
        } catch (err) {
          logger.warn('Skipped corrupt replay chunk during stream decode', {
            project_id: projectId,
            session_id: sessionId,
            object_key: ch.object_key,
            err,
          });
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(FETCH_CONCURRENCY, selectedChunks.length) }, () => worker())
    );

    let totalDecodedBytes = 0;
    let loadedChunks = 0;
    let consumedChunks = 0;
    for (let idx = 0; idx < chunkEventsByIdx.length; idx++) {
      const chunkEvents = chunkEventsByIdx[idx];
      if (!chunkEvents) {
        consumedChunks++;
        continue;
      }
      if (loadedChunks > 0 && totalDecodedBytes + chunkBytesByIdx[idx] > MAX_REPLAY_STREAM_TOTAL_BYTES) {
        streamTruncated = true;
        break;
      }
      totalDecodedBytes += chunkBytesByIdx[idx];
      loadedChunks++;
      consumedChunks++;
      for (const ev of chunkEvents) {
        mergedEvents.push(ev);
      }
    }

    mergedEvents.sort((a, b) => Number(a.timestamp ?? 0) - Number(b.timestamp ?? 0));

    const { events: sanitizedEvents, diagnostics: cssDiagnostics } = sanitizeReplayEventsCss(
      mergedEvents,
      {
        allowedOrigins: project.allowed_origins,
        extraTrustedOrigins: extraTrustedReplayStyleOrigins,
      }
    );

    const endClientTs = Number(
      sanitizedEvents[sanitizedEvents.length - 1]?.timestamp ??
        tabChunks[tabChunks.length - 1]?.end_client_ts ??
        0
    );
    const isSettledSession = endClientTs > 0 && Date.now() - endClientTs > 5 * 60_000;
    c.header('Cache-Control', isSettledSession ? 'private, max-age=300' : 'private, no-cache');

    return c.json({
      session_id: sessionId,
      tab_id: activeTab,
      available_tabs: availableTabs,
      total_chunks: tabChunks.length,
      loaded_chunks: loadedChunks,
      next_chunk_offset: startIdx + consumedChunks,
      truncated: streamTruncated,
      keyframe_chunk_index: selectedChunks[0]?.chunk_index ?? 0,
      start_client_ts: sanitizedEvents[0]?.timestamp ?? tabChunks[0]?.start_client_ts ?? 0,
      end_client_ts: endClientTs,
      events: sanitizedEvents,
      css_diagnostics: cssDiagnostics,
    });
  });

  app.delete('/api/privacy/actor/:actorId', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'delete');
    const actorId = safeDecodeParam(c.req.param('actorId'));
    const { deletedObjectKeys } = await storage.analytics.deleteActorData(projectId, actorId);
    if (deletedObjectKeys.length > 0) {
      await storage.blobs.deleteChunks(deletedObjectKeys);
    }
    void storage.controlPlane
      .recordControlPlaneAuditLog({
        project_id: projectId,
        actor_user_id: principal.userId || 'local',
        actor_name: getPrincipalDisplayName(principal),
        action: 'privacy.actor_erased',
        resource_type: 'actor',
        resource_id: actorId,
        detail_json: { purged_replay_chunks: deletedObjectKeys.length },
      })
      .catch(() => {});
    return c.json({
      deleted: true,
      actor_id: actorId,
      purged_replay_chunks: deletedObjectKeys.length,
    });
  });

  // ==================== Cybersecurity Telemetry & Risk Control API ====================
  app.get('/api/projects/:projectId/security/config', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    const config =
      (await storage.controlPlane.getProjectSecurityConfig(projectId)) ??
      buildDefaultProjectSecurityConfig(projectId);
    return c.json({ config });
  });

  app.put('/api/projects/:projectId/security/config', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const { project, effectiveRole } = await auth.assertProjectAccess(principal, projectId, 'edit');
    const body = await c.req.json().catch(() => null);
    const parsed = ProjectSecurityConfigInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid security config payload', details: parsed.error.issues }, 400);
    }
    const patch = parsed.data;
    if (patch.soar_webhook_url && !isValidWebhookUrl(patch.soar_webhook_url)) {
      return c.json({ error: 'Invalid or unsafe SOAR webhook URL' }, 400);
    }
    if (
      (patch.soar_webhook_url !== undefined || patch.risk_thresholds !== undefined) &&
      effectiveRole !== 'owner' &&
      effectiveRole !== 'admin'
    ) {
      return c.json({ error: 'Only project owner or admin can update SOAR webhook or risk thresholds' }, 403);
    }
    const saved = await storage.controlPlane.upsertProjectSecurityConfig(projectId, patch);
    onProjectMutated?.(project.public_api_key, projectId);
    recordAudit(principal, projectId, 'security.config.updated', 'security_config', projectId, {
      enabled: saved.enabled,
      replay_on_security: saved.replay_on_security,
    });
    return c.json({ config: saved });
  });

  app.post('/api/projects/:projectId/security/secret-key/rotate', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const { project } = await auth.assertProjectAccess(principal, projectId, 'delete');
    const rotated = await storage.controlPlane.rotateProjectSecretKey(projectId);
    if (!rotated) return c.json({ error: 'Project not found' }, 404);
    onProjectMutated?.(project.public_api_key, projectId);
    recordAudit(principal, projectId, 'security.secret_key.rotated', 'security_secret', projectId, {
      prefix: rotated.prefix,
    });
    return c.json(rotated);
  });

  app.get('/api/projects/:projectId/security/posture', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const now = Date.now();
    const secCfg = await storage.controlPlane.getProjectSecurityConfig(projectId);
    const allowedDomains = [
      ...(secCfg?.allowed_hosts ?? []),
      ...(secCfg?.allowed_script_domains ?? []),
      ...(secCfg?.allowed_connect_domains ?? []),
    ];
    const posture = await storage.analytics.getSecurityPostureReport(
      projectId,
      now - hours * 3_600_000,
      now + 60_000,
      allowedDomains
    );
    return c.json(posture);
  });

  app.get('/api/projects/:projectId/security/automation-clusters', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const limit = parseBoundedInt(c.req.query('limit'), 20, 1, 50);
    const now = Date.now();
    const report = await storage.analytics.getSecurityAutomationClusters(
      projectId,
      now - hours * 3_600_000,
      now + 60_000,
      limit
    );
    const investigations =
      report.clusters.length > 0
        ? await storage.controlPlane.listSecurityAgentInvestigations(projectId, {
            clusterIds: report.clusters.map((cls) => cls.cluster_id),
          })
        : [];
    const hydrated = hydrateAutomationClustersWithInvestigations(report, investigations);
    return c.json({
      ...hydrated,
      agent_status: securityAgent.getRuntimeStatus(),
    });
  });

  app.post('/api/projects/:projectId/security/automation-clusters/:clusterId/investigate', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const clusterId = safeDecodeParam(c.req.param('clusterId'));
    await auth.assertProjectAccess(principal, projectId, 'edit');

    const body = (await c.req.json().catch(() => ({}))) as { force?: boolean; hours?: number } | null;
    const force = Boolean(body?.force);
    const hours = parseBoundedInt(
      body?.hours !== undefined ? String(body.hours) : c.req.query('hours'),
      24 * 7,
      1,
      24 * 90
    );
    const now = Date.now();
    const fromTsMs = now - hours * 3_600_000;
    const toTsMs = now + 60_000;

    const report = await storage.analytics.getSecurityAutomationClusters(
      projectId,
      fromTsMs,
      toTsMs,
      50
    );
    const cluster = report.clusters.find((cls) => cls.cluster_id === clusterId);
    if (!cluster) {
      return c.json({ error: `Automation cluster not found in last ${hours}h: ${clusterId}` }, 404);
    }

    const agentStatus = securityAgent.getRuntimeStatus();
    if (!agentStatus.configured) {
      const cached = !force
        ? await storage.controlPlane.getLatestSecurityAgentInvestigation(projectId, clusterId)
        : null;
      if (cached && cached.status === 'completed') {
        return c.json({ investigation: cached, cached: true, agent_status: agentStatus });
      }
      return c.json(
        {
          error:
            '未配置安全研判模型。请在服务端设置 GEMINI_API_KEY（推荐，默认 gemini-helium，可配 GEMINI_MODEL=gemini-4-neon 或 gemini-3.8-flash）或 SECURITY_AGENT_LLM_BASE_URL + SECURITY_AGENT_LLM_API_KEY，或通过 MCP save_security_agent_investigation 写回外部 Agent 结论。',
          code: 'SECURITY_AGENT_NOT_CONFIGURED',
          agent_status: agentStatus,
        },
        503
      );
    }

    const proj = await storage.controlPlane.getProjectById(projectId);
    const res = await securityAgent.investigateCluster({
      projectId,
      projectName: proj?.name || projectId,
      cluster,
      fromTsMs,
      toTsMs,
      triggerSource: 'manual',
      createdBy: getPrincipalDisplayName(principal),
      force,
    });
    recordAudit(
      principal,
      projectId,
      'security.agent_investigation.run',
      'security_agent_investigation',
      res.investigation.id,
      {
        cluster_id: clusterId,
        cached: res.cached,
        force,
        verdict: res.investigation.verdict,
        confidence: res.investigation.confidence,
        status: res.investigation.status,
      }
    );
    return c.json({
      investigation: res.investigation,
      cached: res.cached,
      agent_status: agentStatus,
    });
  });

  app.put('/api/projects/:projectId/security/automation-clusters/:clusterId/investigation', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const clusterId = safeDecodeParam(c.req.param('clusterId'));
    await auth.assertProjectAccess(principal, projectId, 'edit');

    const body = await c.req.json().catch(() => null);
    const parsed = SecurityAgentInvestigationInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid security agent investigation payload', details: parsed.error.issues },
        400
      );
    }
    const saved = await storage.controlPlane.upsertSecurityAgentInvestigation(
      projectId,
      clusterId,
      {
        ...parsed.data,
        trigger_source: parsed.data.trigger_source ?? 'external_mcp',
        status: parsed.data.status ?? 'completed',
        created_by: parsed.data.created_by || getPrincipalDisplayName(principal),
      }
    );
    recordAudit(
      principal,
      projectId,
      'security.agent_investigation.saved',
      'security_agent_investigation',
      saved.id,
      {
        cluster_id: clusterId,
        verdict: saved.verdict,
        confidence: saved.confidence,
      }
    );
    return c.json({ investigation: saved });
  });

  app.get('/api/projects/:projectId/security/investigations', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    const limit = parseBoundedInt(c.req.query('limit'), 50, 1, 200);
    const items = await storage.controlPlane.listSecurityAgentInvestigations(projectId, { limit });
    return c.json({ items, agent_status: securityAgent.getRuntimeStatus() });
  });

  app.get('/api/projects/:projectId/security/csp-suggestion', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    const secCfg = await storage.controlPlane.getProjectSecurityConfig(projectId);
    const suggestion = buildCspSuggestion({
      allowedScriptDomains: secCfg?.allowed_script_domains ?? [],
      allowedConnectDomains: secCfg?.allowed_connect_domains ?? [],
      allowedFrameAncestors: secCfg?.allowed_frame_ancestors ?? [],
    });
    return c.json(suggestion);
  });

  app.get('/api/projects/:projectId/security/incidents', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const rawStatus = c.req.query('status') || 'open';
    const status = (
      ['open', 'investigating', 'confirmed', 'false_positive', 'mitigated', 'all'].includes(rawStatus)
        ? rawStatus
        : 'open'
    ) as SecurityIncidentStatus | 'all';
    const rawSeverity = c.req.query('severity')?.trim();
    const severity =
      rawSeverity && ['low', 'medium', 'high', 'critical'].includes(rawSeverity)
        ? (rawSeverity as SecuritySeverity)
        : undefined;
    const rawCat = c.req.query('category')?.trim();
    const category = rawCat ? (rawCat as SecurityCategory) : undefined;
    const rawTrust = c.req.query('trustTier')?.trim();
    const trustTier =
      rawTrust && ['client_advisory', 'edge_observed', 'server_verified'].includes(rawTrust)
        ? (rawTrust as SecurityTrustTier)
        : undefined;
    const rawSort = c.req.query('sort') || 'last_seen';
    const sortBy = (
      ['last_seen', 'occurrences', 'max_risk_score', 'affected_actors'].includes(rawSort)
        ? rawSort
        : 'last_seen'
    ) as SecurityIncidentSortBy;
    const limit = parseBoundedInt(c.req.query('limit'), 50, 1, 200);
    const offset = parseBoundedInt(c.req.query('offset'), 0, 0, 10_000);
    const query = c.req.query('q')?.trim() || undefined;
    const now = Date.now();
    const filter = {
      projectId,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      status,
      severity,
      category,
      trustTier,
      query,
      sortBy,
      limit,
      offset,
    };
    const aggs = await storage.analytics.getSecurityIncidentsAggregates(filter);
    const metas =
      aggs.length > 0
        ? await storage.controlPlane.listSecurityIncidentsMeta(
            projectId,
            aggs.map((a) => a.fingerprint)
          )
        : [];
    return c.json(mergeSecurityIncidentsList(filter, aggs, metas));
  });

  app.get('/api/projects/:projectId/security/incidents/:fingerprint', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const fingerprint = safeDecodeParam(c.req.param('fingerprint'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const sampleLimit = parseBoundedInt(c.req.query('sampleLimit'), 20, 1, 50);
    const now = Date.now();
    const fromTsMs = now - hours * 3_600_000;
    const toTsMs = now + 60_000;
    const [detail, meta] = await Promise.all([
      storage.analytics.getSecurityIncidentDetailAnalytics(
        projectId,
        fingerprint,
        fromTsMs,
        toTsMs,
        sampleLimit
      ),
      storage.controlPlane.getSecurityIncidentMeta(projectId, fingerprint),
    ]);
    if (!detail.aggregate && !meta) {
      return c.json({ error: 'Security incident not found' }, 404);
    }
    const incident = detail.aggregate
      ? buildMergedSecurityIncidentSummary(projectId, detail.aggregate, meta)
      : {
          ...meta!,
          occurrences: 0,
          affected_actors: 0,
          affected_sessions: 0,
          unique_ip_hashes: 0,
          blocked_count: 0,
          challenged_count: 0,
          top_countries: [],
          top_routes: [],
          sparkline: [],
        };
    const resp: SecurityIncidentDetail = {
      project_id: projectId,
      from_ts_ms: fromTsMs,
      to_ts_ms: toTsMs,
      incident,
      timeseries: detail.timeseries,
      breakdowns: detail.breakdowns,
      samples: detail.samples,
    };
    return c.json(resp);
  });

  app.patch('/api/projects/:projectId/security/incidents/:fingerprint', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const fingerprint = safeDecodeParam(c.req.param('fingerprint'));
    await auth.assertProjectAccess(principal, projectId, 'edit');
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        status: SecurityIncidentStatusSchema.optional(),
        severity: SecuritySeveritySchema.optional(),
        assignee_user_id: z.string().max(64).nullable().optional(),
        note: z.string().max(4000).optional(),
      })
      .safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid incident patch payload', details: parsed.error.issues }, 400);
    }
    const updated = await storage.controlPlane.updateSecurityIncident(
      projectId,
      fingerprint,
      parsed.data
    );
    recordAudit(principal, projectId, 'security.incident.updated', 'security_incident', fingerprint, {
      status: parsed.data.status,
      severity: parsed.data.severity,
    });
    return c.json({ incident: updated });
  });

  app.get('/api/projects/:projectId/security/rules', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    const rules = await storage.controlPlane.listSecurityRiskRules(projectId);
    return c.json({ rules, builtin_templates: BUILTIN_SECURITY_RULE_TEMPLATES });
  });

  app.post('/api/projects/:projectId/security/rules', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const { project, effectiveRole } = await auth.assertProjectAccess(principal, projectId, 'edit');
    const body = await c.req.json().catch(() => null);
    const parsed = SecurityRiskRuleInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid security risk rule payload', details: parsed.error.issues }, 400);
    }
    if (parsed.data.mode === 'enforce' && effectiveRole !== 'owner' && effectiveRole !== 'admin') {
      return c.json({ error: 'Only project owner or admin can create enforce-mode security rules' }, 403);
    }
    const created = await storage.controlPlane.createSecurityRiskRule(projectId, parsed.data);
    onProjectMutated?.(project.public_api_key, projectId);
    recordAudit(principal, projectId, 'security.rule.created', 'security_rule', created.id, {
      rule_type: created.rule_type,
      mode: created.mode,
      action: created.action,
    });
    return c.json({ rule: created }, 201);
  });

  app.patch('/api/projects/:projectId/security/rules/:ruleId', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const ruleId = safeDecodeParam(c.req.param('ruleId'));
    const { project, effectiveRole } = await auth.assertProjectAccess(principal, projectId, 'edit');
    const body = await c.req.json().catch(() => null);
    const parsed = SecurityRiskRuleInputSchema.partial().safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid security rule patch', details: parsed.error.issues }, 400);
    }
    const existingRules = await storage.controlPlane.listSecurityRiskRules(projectId);
    const existing = existingRules.find((r) => r.id === ruleId);
    if (!existing) return c.json({ error: 'Security rule not found' }, 404);
    if (
      (existing.mode === 'enforce' || parsed.data.mode === 'enforce') &&
      effectiveRole !== 'owner' &&
      effectiveRole !== 'admin'
    ) {
      return c.json(
        { error: 'Only project owner or admin can modify or promote enforce-mode security rules' },
        403
      );
    }
    const updated = await storage.controlPlane.updateSecurityRiskRule(projectId, ruleId, parsed.data);
    if (!updated) return c.json({ error: 'Security rule not found' }, 404);
    onProjectMutated?.(project.public_api_key, projectId);
    recordAudit(principal, projectId, 'security.rule.updated', 'security_rule', ruleId, {
      mode: updated.mode,
      enabled: updated.enabled,
      action: updated.action,
    });
    return c.json({ rule: updated });
  });

  app.delete('/api/projects/:projectId/security/rules/:ruleId', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const ruleId = safeDecodeParam(c.req.param('ruleId'));
    const { project } = await auth.assertProjectAccess(principal, projectId, 'delete');
    const deleted = await storage.controlPlane.deleteSecurityRiskRule(projectId, ruleId);
    if (!deleted) return c.json({ error: 'Security rule not found' }, 404);
    onProjectMutated?.(project.public_api_key, projectId);
    recordAudit(principal, projectId, 'security.rule.deleted', 'security_rule', ruleId);
    return c.json({ deleted: true });
  });

  app.get('/api/projects/:projectId/security/lists', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    const entries = await storage.controlPlane.listSecurityPolicyList(projectId);
    return c.json({ entries });
  });

  app.post('/api/projects/:projectId/security/lists', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const { project } = await auth.assertProjectAccess(principal, projectId, 'delete');
    const body = await c.req.json().catch(() => null);
    const parsed = SecurityPolicyListInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid policy list entry', details: parsed.error.issues }, 400);
    }
    const entry = await storage.controlPlane.addSecurityPolicyEntry(
      projectId,
      parsed.data,
      getPrincipalDisplayName(principal) || principal.userId || 'admin'
    );
    onProjectMutated?.(project.public_api_key, projectId);
    recordAudit(principal, projectId, 'security.list.added', 'security_policy_list', entry.id, {
      list_type: entry.list_type,
      entity_type: entry.entity_type,
      entity_value: entry.entity_value,
    });
    return c.json({ entry }, 201);
  });

  app.delete('/api/projects/:projectId/security/lists/:entryId', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const entryId = safeDecodeParam(c.req.param('entryId'));
    const { project } = await auth.assertProjectAccess(principal, projectId, 'delete');
    const deleted = await storage.controlPlane.deleteSecurityPolicyEntry(projectId, entryId);
    if (!deleted) return c.json({ error: 'Policy list entry not found' }, 404);
    onProjectMutated?.(project.public_api_key, projectId);
    recordAudit(principal, projectId, 'security.list.deleted', 'security_policy_list', entryId);
    return c.json({ deleted: true });
  });

  app.get('/api/projects/:projectId/security/enforcements', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    const limit = parseBoundedInt(c.req.query('limit'), 100, 1, 500);
    const logs = await storage.controlPlane.listSecurityEnforcementLogs(projectId, limit);
    return c.json({ logs });
  });

  app.get('/api/projects/:projectId/security/audit', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'delete');
    const limit = parseBoundedInt(c.req.query('limit'), 100, 1, 500);
    const logs = await storage.controlPlane.listControlPlaneAuditLogs(projectId, limit);
    return c.json({ logs });
  });

  app.get('/api/projects/:projectId/security/actors/:actorId', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const actorId = safeDecodeParam(c.req.param('actorId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const now = Date.now();
    const policyMatches = await storage.controlPlane.matchSecurityPolicyEntries(
      projectId,
      'actor_id',
      actorId
    );
    const profile = await storage.analytics.getActorRiskProfile(
      projectId,
      actorId,
      now - hours * 3_600_000,
      now + 60_000,
      policyMatches
    );
    return c.json(profile);
  });

  // ==================== Route B1: Error Issues Triage & API Health ====================
  app.get('/api/projects/:projectId/issues', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    updateRequestContext({ projectId });

    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const rawStatus = c.req.query('status') || 'open';
    const status = (['open', 'regressed', 'resolved', 'ignored', 'all'].includes(rawStatus)
      ? rawStatus
      : 'open') as ErrorIssueStatus | 'all';
    const rawSort = c.req.query('sort') || 'last_seen';
    const sortBy = (['last_seen', 'occurrences', 'affected_actors', 'first_seen'].includes(rawSort)
      ? rawSort
      : 'last_seen') as ErrorIssueSortBy;
    const limit = parseBoundedInt(c.req.query('limit'), 50, 1, 200);
    const offset = parseBoundedInt(c.req.query('offset'), 0, 0, 5000);
    const now = Date.now();
    const filter = {
      projectId,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      status,
      brand: c.req.query('brand') || undefined,
      runtimeMode: c.req.query('runtimeMode') || undefined,
      releaseVersion: c.req.query('release') || undefined,
      moduleKey: c.req.query('moduleKey') || undefined,
      query: c.req.query('q') || undefined,
      sortBy,
      limit,
      offset,
    };

    const aggregates = await storage.analytics.getErrorIssuesAggregates(filter);
    const fps = aggregates.map((a) => a.fingerprint);
    const metaRows =
      fps.length > 0 ? await storage.controlPlane.listErrorIssuesMeta(projectId, fps) : [];
    const result = mergeErrorIssuesList(filter, aggregates, metaRows);
    return c.json(result);
  });

  app.get('/api/projects/:projectId/issues/:fingerprint', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const fingerprint = safeDecodeParam(c.req.param('fingerprint'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    updateRequestContext({ projectId });

    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const sampleLimit = parseBoundedInt(c.req.query('sampleLimit'), 20, 1, 50);
    const now = Date.now();
    const fromTsMs = now - hours * 3_600_000;
    const toTsMs = now + 60_000;

    const [detailAnalytics, meta] = await Promise.all([
      storage.analytics.getErrorIssueDetailAnalytics(
        projectId,
        fingerprint,
        fromTsMs,
        toTsMs,
        sampleLimit
      ),
      storage.controlPlane.getErrorIssueMeta(projectId, fingerprint),
    ]);

    if (!detailAnalytics.aggregate && !meta) {
      return c.json({ error: 'Error issue not found' }, 404);
    }

    const issue: ErrorIssueSummary = detailAnalytics.aggregate
      ? buildMergedErrorIssueSummary(projectId, detailAnalytics.aggregate, meta)
      : {
          ...meta!,
          occurrences: 0,
          affected_actors: 0,
          affected_sessions: 0,
          top_brands: [],
          top_runtime_modes: [],
          top_modules: [],
          sparkline: [],
        };

    const shouldSymbolicate = c.req.query('symbolicate') !== 'false';
    const samples = shouldSymbolicate
      ? await Promise.all(
          detailAnalytics.samples.map(async (sample) => {
            if (sample.frames.length === 0) return sample;
            const releaseVersion = sample.release_version || issue.last_seen_release || '';
            const frames = await symbolicator.symbolicateFrames({
              projectId,
              releaseVersion,
              frames: sample.frames,
              debugIdsByFile: sample.debug_ids,
            });
            return { ...sample, frames };
          })
        )
      : detailAnalytics.samples;

    const response: ErrorIssueDetail = {
      project_id: projectId,
      from_ts_ms: fromTsMs,
      to_ts_ms: toTsMs,
      issue,
      timeseries: detailAnalytics.timeseries,
      breakdowns: detailAnalytics.breakdowns,
      samples,
    };
    return c.json(response);
  });

  app.patch('/api/projects/:projectId/issues/:fingerprint', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const fingerprint = safeDecodeParam(c.req.param('fingerprint'));
    await auth.assertProjectAccess(principal, projectId, 'edit');
    updateRequestContext({ projectId });

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateErrorIssueSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid issue update payload', details: parsed.error.issues }, 400);
    }

    const existing = await storage.controlPlane.getErrorIssueMeta(projectId, fingerprint);
    let fallback: Record<string, string | undefined> = {};
    if (!existing) {
      const now = Date.now();
      const detail = await storage.analytics.getErrorIssueDetailAnalytics(
        projectId,
        fingerprint,
        now - 24 * 90 * 3_600_000,
        now + 60_000,
        1
      );
      if (detail.aggregate) {
        fallback = {
          fallbackTitle: detail.aggregate.sample_title,
          fallbackCulprit: detail.aggregate.sample_culprit,
          fallbackEventName: detail.aggregate.sample_event_name,
          fallbackFirstSeenAt: detail.aggregate.first_seen_at,
          fallbackLastSeenAt: detail.aggregate.last_seen_at,
          fallbackFirstSeenRelease: detail.aggregate.first_seen_release,
          fallbackLastSeenRelease: detail.aggregate.last_seen_release,
          fallbackSampleSessionId: detail.aggregate.sample_session_id,
          fallbackSampleEventId: detail.aggregate.sample_event_id,
        };
      }
    }

    const updated = await storage.controlPlane.updateErrorIssue(projectId, fingerprint, {
      ...parsed.data,
      ...fallback,
    });
    return c.json({ issue: updated });
  });

  app.post('/api/projects/:projectId/issues/bulk', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'edit');
    updateRequestContext({ projectId });

    const body = await c.req.json().catch(() => null);
    const parsed = BulkUpdateErrorIssuesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid bulk update payload', details: parsed.error.issues }, 400);
    }
    const { fingerprints, ...patch } = parsed.data;
    const updated_count = await storage.controlPlane.bulkUpdateErrorIssues(
      projectId,
      fingerprints,
      patch
    );
    return c.json({ updated_count });
  });

  app.get('/api/projects/:projectId/api-health', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    updateRequestContext({ projectId });

    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const rawSort = c.req.query('sort') || 'error_rate';
    const sortBy = (['error_rate', 'p95', 'errors', 'biz_errors', 'requests'].includes(rawSort)
      ? rawSort
      : 'error_rate') as ApiHealthSortBy;
    const limit = parseBoundedInt(c.req.query('limit'), 50, 1, 200);
    const offset = parseBoundedInt(c.req.query('offset'), 0, 0, 5000);
    const now = Date.now();

    const report = await storage.analytics.getApiHealthReport({
      projectId,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      brand: c.req.query('brand') || undefined,
      runtimeMode: c.req.query('runtimeMode') || undefined,
      releaseVersion: c.req.query('release') || undefined,
      moduleKey: c.req.query('moduleKey') || undefined,
      method: c.req.query('method') || undefined,
      query: c.req.query('q') || undefined,
      sortBy,
      limit,
      offset,
    });
    return c.json(report);
  });

  app.get('/api/projects/:projectId/api-health/detail', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    updateRequestContext({ projectId });

    const method = (c.req.query('method') || '').trim().toUpperCase();
    const apiRoute = (c.req.query('route') || c.req.query('apiRoute') || '').trim();
    if (!method || !apiRoute) {
      return c.json({ error: 'Both method and route query parameters are required' }, 400);
    }

    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const sampleLimit = parseBoundedInt(c.req.query('sampleLimit'), 25, 1, 50);
    const now = Date.now();

    const detail = await storage.analytics.getApiHealthEndpointDetail({
      projectId,
      method,
      apiRoute,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      brand: c.req.query('brand') || undefined,
      runtimeMode: c.req.query('runtimeMode') || undefined,
      releaseVersion: c.req.query('release') || undefined,
      moduleKey: c.req.query('moduleKey') || undefined,
      sampleLimit,
    });
    return c.json(detail);
  });

  // ==================== Route B2: Release SourceMaps & Project Alert Rules ====================

  app.post('/api/projects/:projectId/releases/:release/sourcemaps', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const release = safeDecodeParam(c.req.param('release')).trim().slice(0, 128);
    if (!release) {
      return c.json({ error: 'Release version is required' }, 400);
    }
    await auth.assertProjectAccess(principal, projectId, 'edit');
    updateRequestContext({ projectId });

    const contentLength = Number(c.req.header('content-length') || 0);
    if (contentLength > MAX_SOURCEMAP_COMPRESSED_BYTES) {
      return c.json(
        { error: `SourceMap payload exceeds maximum limit (${MAX_SOURCEMAP_COMPRESSED_BYTES} bytes)` },
        413
      );
    }

    const contentType = (c.req.header('content-type') || '').toLowerCase();
    let fileName = (c.req.header('x-prooftrace-filename') || '').trim();
    let rawUrlPath = (c.req.header('x-prooftrace-url-path') || '').trim();
    let debugId = (c.req.header('x-prooftrace-debug-id') || '').trim();
    let rawMapBytes: Buffer;
    let gzipBytes: Buffer;

    try {
      if (contentType.includes('application/json') && !c.req.header('x-prooftrace-url-path')) {
        const body = (await c.req.json()) as {
          file_name?: string;
          url_path?: string;
          debug_id?: string;
          content?: string | Record<string, unknown>;
        };
        if (!body || typeof body !== 'object' || !body.content) {
          return c.json({ error: 'Invalid JSON SourceMap upload payload (content required)' }, 400);
        }
        fileName = (body.file_name || fileName || 'bundle.js.map').trim();
        rawUrlPath = (body.url_path || rawUrlPath || `/${fileName}`).trim();
        debugId = (body.debug_id || debugId || '').trim();
        const jsonText =
          typeof body.content === 'string' ? body.content : JSON.stringify(body.content);
        rawMapBytes = Buffer.from(jsonText, 'utf8');
        if (rawMapBytes.byteLength > MAX_SOURCEMAP_DECOMPRESSED_BYTES) {
          return c.json({ error: 'Decompressed SourceMap exceeds 80MB limit' }, 413);
        }
        gzipBytes = gzipSync(rawMapBytes, { level: 6 });
      } else {
        const arrBuf = await c.req.arrayBuffer();
        const incoming = Buffer.from(arrBuf);
        if (incoming.byteLength === 0) {
          return c.json({ error: 'Empty SourceMap body' }, 400);
        }
        if (incoming.byteLength > MAX_SOURCEMAP_COMPRESSED_BYTES) {
          return c.json({ error: 'SourceMap payload exceeds 25MB limit' }, 413);
        }
        const isGzip =
          (incoming.length >= 2 && incoming[0] === 0x1f && incoming[1] === 0x8b) ||
          contentType.includes('gzip');
        if (isGzip) {
          gzipBytes = incoming;
          rawMapBytes = gunzipSync(incoming, {
            maxOutputLength: MAX_SOURCEMAP_DECOMPRESSED_BYTES,
          });
        } else {
          rawMapBytes = incoming;
          if (rawMapBytes.byteLength > MAX_SOURCEMAP_DECOMPRESSED_BYTES) {
            return c.json({ error: 'SourceMap exceeds 80MB limit' }, 413);
          }
          gzipBytes = gzipSync(rawMapBytes, { level: 6 });
        }
      }
    } catch (err) {
      return c.json(
        {
          error: `Failed to decode SourceMap payload: ${err instanceof Error ? err.message : String(err)}`,
        },
        400
      );
    }

    let parsedMap: Record<string, unknown>;
    try {
      parsedMap = JSON.parse(rawMapBytes.toString('utf8')) as Record<string, unknown>;
      const validV3 =
        parsedMap &&
        typeof parsedMap === 'object' &&
        parsedMap.version === 3 &&
        (typeof parsedMap.mappings === 'string' || Array.isArray(parsedMap.sections));
      if (!validV3) {
        return c.json({ error: 'Invalid SourceMap v3 JSON (expected version: 3 and mappings)' }, 400);
      }
    } catch {
      return c.json({ error: 'SourceMap body is not valid JSON' }, 400);
    }

    if (!debugId) {
      const mapDebugId =
        typeof parsedMap.debugId === 'string'
          ? parsedMap.debugId
          : typeof parsedMap.debug_id === 'string'
            ? parsedMap.debug_id
            : '';
      debugId = mapDebugId.trim();
    }

    const urlPath = normalizeSourceMapUrlPath(rawUrlPath || fileName || '/bundle.js');
    const safeFileName = (fileName || `${urlPath.split('/').pop() || 'bundle.js'}.map`).slice(0, 256);
    const sha256 = crypto.createHash('sha256').update(rawMapBytes).digest('hex');
    const objectKey = buildSourceMapObjectKey(projectId, release, sha256);

    await storage.blobs.putChunk(objectKey, new Uint8Array(gzipBytes));
    const uploadedBy =
      principal.kind === 'open_local'
        ? 'local'
        : principal.user.name || principal.user.id;
    const record = await storage.controlPlane.upsertReleaseSourceMap({
      project_id: projectId,
      release_version: release,
      file_name: safeFileName,
      url_path: urlPath,
      debug_id: debugId.slice(0, 128),
      object_key: objectKey,
      byte_size: gzipBytes.byteLength,
      sha256,
      uploaded_by: uploadedBy,
    });
    symbolicator.invalidateCacheForRelease(projectId, release);

    return c.json({ sourcemap: record }, 201);
  });

  app.get('/api/projects/:projectId/releases/sourcemaps', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    updateRequestContext({ projectId });

    const releaseFilter = c.req.query('release') || undefined;
    const rows = await storage.controlPlane.listReleaseSourceMaps(projectId, releaseFilter);
    const grouped = new Map<string, ReleaseSourceMapSummary>();
    for (const r of rows) {
      const existing = grouped.get(r.release_version);
      if (!existing) {
        grouped.set(r.release_version, {
          release_version: r.release_version,
          file_count: 1,
          total_bytes: r.byte_size,
          latest_uploaded_at: r.created_at,
          files: [r],
        });
      } else {
        existing.file_count++;
        existing.total_bytes += r.byte_size;
        if (r.created_at > existing.latest_uploaded_at) {
          existing.latest_uploaded_at = r.created_at;
        }
        existing.files.push(r);
      }
    }
    const releases = Array.from(grouped.values()).sort((a, b) =>
      b.latest_uploaded_at.localeCompare(a.latest_uploaded_at)
    );
    return c.json({
      project_id: projectId,
      total_files: rows.length,
      releases,
    });
  });

  app.delete('/api/projects/:projectId/releases/:release/sourcemaps', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const release = safeDecodeParam(c.req.param('release'));
    await auth.assertProjectAccess(principal, projectId, 'edit');
    updateRequestContext({ projectId });

    const { deletedCount, deletedObjectKeys } = await storage.controlPlane.deleteReleaseSourceMaps(
      projectId,
      release
    );
    if (deletedObjectKeys.length > 0) {
      await storage.blobs.deleteChunks(deletedObjectKeys);
    }
    symbolicator.invalidateCacheForRelease(projectId, release);

    return c.json({
      deleted: true,
      release_version: release,
      deleted_count: deletedCount,
    });
  });

  app.get('/api/projects/:projectId/alert-rules', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const { effectiveRole } = await auth.assertProjectAccess(principal, projectId, 'read');
    updateRequestContext({ projectId });

    const [rawRules, recent_events] = await Promise.all([
      storage.controlPlane.listProjectAlertRules(projectId),
      storage.controlPlane.listProjectAlertEvents(projectId, 30),
    ]);
    const canSeeSecrets = effectiveRole !== 'viewer';
    const rules = canSeeSecrets
      ? rawRules
      : rawRules.map((r) => {
          let maskedUrl = 'https://••••••';
          try {
            const u = new URL(r.webhook_url);
            maskedUrl = `${u.protocol}//${u.host}/••••••`;
          } catch {
            // keep default mask
          }
          return { ...r, webhook_url: maskedUrl };
        });
    return c.json({ project_id: projectId, rules, recent_events });
  });

  app.post('/api/projects/:projectId/alert-rules', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'edit');
    updateRequestContext({ projectId });

    const body = await c.req.json().catch(() => null);
    const parsed = CreateProjectAlertRuleSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid alert rule payload', details: parsed.error.issues }, 400);
    }
    const rule = await storage.controlPlane.createProjectAlertRule(projectId, parsed.data);
    return c.json({ rule }, 201);
  });

  app.patch('/api/projects/:projectId/alert-rules/:ruleId', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const ruleId = safeDecodeParam(c.req.param('ruleId'));
    await auth.assertProjectAccess(principal, projectId, 'edit');
    updateRequestContext({ projectId });

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateProjectAlertRuleSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid alert rule update payload', details: parsed.error.issues }, 400);
    }
    const updated = await storage.controlPlane.updateProjectAlertRule(
      projectId,
      ruleId,
      parsed.data
    );
    if (!updated) return c.json({ error: 'Alert rule not found' }, 404);
    return c.json({ rule: updated });
  });

  app.delete('/api/projects/:projectId/alert-rules/:ruleId', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const ruleId = safeDecodeParam(c.req.param('ruleId'));
    await auth.assertProjectAccess(principal, projectId, 'edit');
    updateRequestContext({ projectId });

    const deleted = await storage.controlPlane.deleteProjectAlertRule(projectId, ruleId);
    if (!deleted) return c.json({ error: 'Alert rule not found' }, 404);
    return c.json({ deleted: true, id: ruleId });
  });

  app.post('/api/projects/:projectId/alert-rules/:ruleId/test', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const ruleId = safeDecodeParam(c.req.param('ruleId'));
    const { project } = await auth.assertProjectAccess(principal, projectId, 'edit');
    updateRequestContext({ projectId });

    const rule = await storage.controlPlane.getProjectAlertRule(projectId, ruleId);
    if (!rule) return c.json({ error: 'Alert rule not found' }, 404);
    const origin = auth.resolvePublicOrigin(c);
    const event = await testProjectAlertRule({
      controlPlane: storage.controlPlane,
      project,
      rule,
      publicConsoleUrl: origin,
      fetchFn: options.alertFetchFn,
    });
    return c.json({ event, delivered: event.delivered });
  });

  app.post('/api/projects/:projectId/alert-rules/evaluate', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    const { project } = await auth.assertProjectAccess(principal, projectId, 'edit');
    updateRequestContext({ projectId });

    const body = (await c.req.json().catch(() => ({}))) as { ignore_cooldown?: boolean } | null;
    const origin = auth.resolvePublicOrigin(c);
    const outcome = await evaluateProjectAlertRules({
      controlPlane: storage.controlPlane,
      analytics: storage.analytics,
      project,
      publicConsoleUrl: origin,
      fetchFn: options.alertFetchFn,
      ignoreCooldown: Boolean(body?.ignore_cooldown),
    });
    return c.json(outcome);
  });

  // ==================== Route B3: RUM Web Vitals, Soft-Nav & Frustration ====================

  app.get('/api/projects/:projectId/vitals/summary', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    updateRequestContext({ projectId });

    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const now = Date.now();
    const summary = await storage.analytics.getWebVitalsSummary({
      projectId,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      brand: c.req.query('brand') || undefined,
      runtimeMode: c.req.query('runtimeMode') || undefined,
      releaseVersion: c.req.query('release') || undefined,
      moduleKey: c.req.query('moduleKey') || undefined,
      deviceType: c.req.query('deviceType') || undefined,
    });
    return c.json(summary);
  });

  app.get('/api/projects/:projectId/vitals/routes', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    updateRequestContext({ projectId });

    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const now = Date.now();
    const routes = await storage.analytics.getRoutePerfSummary({
      projectId,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      brand: c.req.query('brand') || undefined,
      runtimeMode: c.req.query('runtimeMode') || undefined,
      releaseVersion: c.req.query('release') || undefined,
      moduleKey: c.req.query('moduleKey') || undefined,
      deviceType: c.req.query('deviceType') || undefined,
    });
    return c.json(routes);
  });

  app.get('/api/projects/:projectId/frustrations', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = safeDecodeParam(c.req.param('projectId'));
    await auth.assertProjectAccess(principal, projectId, 'read');
    updateRequestContext({ projectId });

    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const limit = parseBoundedInt(c.req.query('limit'), 30, 1, 100);
    const now = Date.now();
    const frustrations = await storage.analytics.getFrustrationSummary({
      projectId,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      brand: c.req.query('brand') || undefined,
      runtimeMode: c.req.query('runtimeMode') || undefined,
      releaseVersion: c.req.query('release') || undefined,
      moduleKey: c.req.query('moduleKey') || undefined,
      limit,
    });
    return c.json(frustrations);
  });

  // ==================== Phase 1: User Dwell & Module Usage Analytics ====================
  app.get('/api/analytics/users', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const brand = c.req.query('brand')?.trim() || undefined;
    const runtimeMode = c.req.query('runtimeMode')?.trim() || undefined;
    const actorQuery = c.req.query('q')?.trim() || undefined;
    const limit = parseBoundedInt(c.req.query('limit'), 50, 1, 200);
    const now = Date.now();

    const report = await storage.analytics.getUserActivityReport({
      projectId,
      fromTsMs: now - hours * 3_600_000,
      toTsMs: now + 60_000,
      brand,
      runtimeMode,
      actorQuery,
      limit,
    });
    return c.json({
      project_id: projectId,
      hours,
      users: report.users,
      total_active_users: report.total_active_users,
      total_deduped_active_ms: report.total_deduped_active_ms,
    });
  });

  app.get('/api/analytics/users/:actorId/summary', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
    const actorId = safeDecodeParam(c.req.param('actorId'));
    const hours = parseBoundedInt(c.req.query('hours'), 24 * 30, 1, 24 * 90);
    const brand = c.req.query('brand')?.trim() || undefined;
    const runtimeMode = c.req.query('runtimeMode')?.trim() || undefined;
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
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const actorId = c.req.query('actorId')?.trim() || undefined;
    const actorQuery = c.req.query('q')?.trim() || undefined;
    const brand = c.req.query('brand')?.trim() || undefined;
    const runtimeMode = c.req.query('runtimeMode')?.trim() || undefined;
    const moduleGroup = c.req.query('moduleGroup')?.trim() || undefined;
    const moduleKey = c.req.query('moduleKey')?.trim() || undefined;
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
      actorQuery,
      brand,
      runtimeMode,
      moduleGroup,
      moduleKey,
      groupBy,
    });
    return c.json(report);
  });

  app.post('/api/analytics/compare', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const body = await c.req.json().catch(() => null);
    const parsed = CohortCompareRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid cohort compare payload', details: parsed.error.issues }, 400);
    }
    await auth.assertProjectAccess(principal, parsed.data.project_id, 'read');
    updateRequestContext({ projectId: parsed.data.project_id });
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
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
    const catalog = await buildMergedSemanticCatalog(storage, projectId);
    return c.json(catalog);
  });

  app.put('/api/projects/:projectId/catalog', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    await auth.assertProjectAccess(principal, projectId, 'edit');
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
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.query('projectId') || 'proj_demo';
    await auth.assertProjectAccess(principal, projectId, 'read');
    const sessionId = c.req.query('sessionId') || undefined;
    const actorId = c.req.query('actorId') || undefined;
    if (!sessionId && !actorId) {
      return c.json({ error: 'Query parameter sessionId or actorId is required' }, 400);
    }
    const hours = parseBoundedInt(c.req.query('hours'), 24 * 7, 1, 24 * 90);
    const maxSteps = parseBoundedInt(c.req.query('maxSteps'), 80, 10, 200);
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
    const principal = await auth.authenticateRequest(c);
    const body = await c.req.json().catch(() => null);
    const parsed = AgentSqlRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid SQL query payload', details: parsed.error.issues }, 400);
    }
    await auth.assertProjectAccess(principal, parsed.data.project_id, 'read');
    try {
      const result = await storage.analytics.runReadonlySql(
        parsed.data.project_id,
        parsed.data.sql,
        { limit: parsed.data.limit }
      );
      recordAudit(
        principal,
        parsed.data.project_id,
        'agent.sql.executed',
        'sql_query',
        '',
        {
          row_count: result.row_count,
          elapsed_ms: result.elapsed_ms,
          sql_preview: parsed.data.sql.slice(0, 160),
        },
        auth.resolveClientIp(c)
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

  app.get('/api/agent/tools', async (c) => {
    const principal = await auth.authenticateRequest(c);
    auth.assertScope(principal, 'read');
    return c.json({
      mcp_endpoint: '/mcp',
      protocol: 'JSON-RPC 2.0 (Model Context Protocol)',
      auth_required: auth.isAuthRequired(),
      ops_agent_status: opsAgent.getRuntimeStatus(feishuBot.isConfigured()),
      tools: MCP_TOOL_DEFINITIONS,
    });
  });

  // ==================== Ops Analyst Agent Threads, Chat & Saved Analyses ====================

  app.get('/api/projects/:projectId/agent/status', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    await auth.assertProjectAccess(principal, projectId, 'read');
    return c.json({
      ops_agent: opsAgent.getRuntimeStatus(feishuBot.isConfigured()),
      security_agent: securityAgent.getRuntimeStatus(),
    });
  });

  app.get('/api/projects/:projectId/agent/suggestions', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    await auth.assertProjectAccess(principal, projectId, 'read');
    const suggestions = await buildOpsSuggestionsForProject(storage, projectId);
    return c.json({ suggestions });
  });

  app.get('/api/projects/:projectId/agent/threads', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    await auth.assertProjectAccess(principal, projectId, 'read');
    const limit = parseBoundedInt(c.req.query('limit'), 40, 1, 100);
    const threads = await storage.controlPlane.listAgentThreads(projectId, {
      userId: principal.userId,
      limit,
    });
    return c.json({
      threads,
      ops_agent_status: opsAgent.getRuntimeStatus(feishuBot.isConfigured()),
    });
  });

  app.post('/api/projects/:projectId/agent/threads', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    await auth.assertProjectAccess(principal, projectId, 'read');
    const body = await c.req.json().catch(() => ({}));
    const parsed = AgentThreadCreateSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json({ error: 'Invalid thread payload', details: parsed.error.issues }, 400);
    }
    const thread = await storage.controlPlane.createAgentThread({
      project_id: projectId,
      user_id: principal.userId,
      user_name: getPrincipalDisplayName(principal),
      source: 'web',
      title: parsed.data.title || '新分析对话',
    });
    return c.json({ thread }, 201);
  });

  app.get('/api/projects/:projectId/agent/threads/:threadId', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const threadId = c.req.param('threadId');
    await auth.assertProjectAccess(principal, projectId, 'read');
    const thread = await storage.controlPlane.getAgentThread(projectId, threadId);
    if (!thread) {
      return c.json({ error: 'Thread not found' }, 404);
    }
    const isAdmin = principal.kind === 'open_local' || principal.user.role === 'admin';
    if (!isAdmin && thread.user_id !== principal.userId) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    const messages = await storage.controlPlane.listAgentMessages(threadId, 120);
    return c.json({ thread, messages });
  });

  app.patch('/api/projects/:projectId/agent/threads/:threadId', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const threadId = c.req.param('threadId');
    await auth.assertProjectAccess(principal, projectId, 'read');
    const thread = await storage.controlPlane.getAgentThread(projectId, threadId);
    if (!thread) {
      return c.json({ error: 'Thread not found' }, 404);
    }
    const isAdmin = principal.kind === 'open_local' || principal.user.role === 'admin';
    if (!isAdmin && thread.user_id !== principal.userId) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = AgentThreadUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid thread title payload', details: parsed.error.issues }, 400);
    }
    const updated = await storage.controlPlane.updateAgentThreadTitle(
      projectId,
      threadId,
      parsed.data.title
    );
    if (!updated) {
      return c.json({ error: 'Thread not found' }, 404);
    }
    return c.json({ thread: updated });
  });

  app.delete('/api/projects/:projectId/agent/threads/:threadId', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const threadId = c.req.param('threadId');
    await auth.assertProjectAccess(principal, projectId, 'read');
    const thread = await storage.controlPlane.getAgentThread(projectId, threadId);
    if (!thread) {
      return c.json({ error: 'Thread not found' }, 404);
    }
    const isAdmin = principal.kind === 'open_local' || principal.user.role === 'admin';
    if (!isAdmin && thread.user_id !== principal.userId) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    await storage.controlPlane.deleteAgentThread(projectId, threadId);
    return c.json({ deleted: true });
  });

  app.post('/api/projects/:projectId/agent/threads/:threadId/messages', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const threadId = c.req.param('threadId');
    const { project } = await auth.assertProjectAccess(principal, projectId, 'read');
    const thread = await storage.controlPlane.getAgentThread(projectId, threadId);
    if (!thread) {
      return c.json({ error: 'Thread not found' }, 404);
    }
    const isAdmin = principal.kind === 'open_local' || principal.user.role === 'admin';
    if (!isAdmin && thread.user_id !== principal.userId) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = AgentMessageSendSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid message payload', details: parsed.error.issues }, 400);
    }

    if (!opsAgent.isConfigured()) {
      return c.json(
        {
          code: 'OPS_AGENT_NOT_CONFIGURED',
          error:
            '未配置运营分析模型。请在服务端设置 OPS_AGENT_LLM_BASE_URL + OPS_AGENT_LLM_API_KEY + OPS_AGENT_LLM_MODEL（或 GEMINI_API_KEY）。',
          ops_agent_status: opsAgent.getRuntimeStatus(feishuBot.isConfigured()),
        },
        503
      );
    }

    const wantsStream =
      parsed.data.stream === true || (c.req.header('accept') || '').includes('text/event-stream');

    if (wantsStream) {
      c.header('X-Accel-Buffering', 'no');
      c.header('Cache-Control', 'no-cache, no-transform');
      return streamSSE(c, async (stream) => {
        const ac = new AbortController();
        stream.onAbort(() => {
          ac.abort();
        });
        const keepalive = setInterval(() => {
          if (ac.signal.aborted) return;
          void stream.write(': keepalive\n\n').catch(() => {});
        }, 12_000);
        keepalive.unref?.();
        try {
          const result = await opsAgent.replyToThread({
            projectId,
            projectName: project.name,
            threadId,
            userContent: parsed.data.content,
            channel: 'web',
            signal: ac.signal,
            callbacks: {
              onStatus: async (message) => {
                if (ac.signal.aborted) return;
                await stream.writeSSE({
                  event: 'status',
                  data: JSON.stringify({ message }),
                });
              },
              onToolStart: async (tool, label, args) => {
                if (ac.signal.aborted) return;
                await stream.writeSSE({
                  event: 'tool_start',
                  data: JSON.stringify({ tool, label, args }),
                });
              },
              onToolEnd: async (step) => {
                if (ac.signal.aborted) return;
                await stream.writeSSE({
                  event: 'tool_end',
                  data: JSON.stringify({ step }),
                });
              },
              onBlock: async (block) => {
                if (ac.signal.aborted) return;
                await stream.writeSSE({
                  event: 'block',
                  data: JSON.stringify({ block }),
                });
              },
            },
          });
          if (!ac.signal.aborted) {
            await stream.writeSSE({
              event: 'done',
              data: JSON.stringify(result),
            });
          }
        } catch (err) {
          if (!ac.signal.aborted) {
            await stream.writeSSE({
              event: 'error',
              data: JSON.stringify({
                error: err instanceof Error ? err.message : String(err),
              }),
            });
          }
        } finally {
          clearInterval(keepalive);
        }
      });
    }

    try {
      const result = await opsAgent.replyToThread({
        projectId,
        projectName: project.name,
        threadId,
        userContent: parsed.data.content,
        channel: 'web',
      });
      return c.json(result);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Ops Agent execution failed' },
        502
      );
    }
  });

  // Project-Shared Saved Analyses (replaces browser localStorage)
  app.get('/api/projects/:projectId/saved-analyses', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    await auth.assertProjectAccess(principal, projectId, 'read');
    const rawKind = c.req.query('kind');
    const parsedKind = rawKind ? SavedAnalysisKindSchema.safeParse(rawKind) : null;
    const items = await storage.controlPlane.listSavedAnalyses(projectId, {
      kind: parsedKind?.success ? parsedKind.data : undefined,
    });
    return c.json({ items });
  });

  app.post('/api/projects/:projectId/saved-analyses', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    // Allow all project members with read access (including ops viewers) to save analyses to the project
    await auth.assertProjectAccess(principal, projectId, 'read');
    const body = await c.req.json().catch(() => null);
    const parsed = SavedAnalysisInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid saved analysis payload', details: parsed.error.issues }, 400);
    }
    const item = await storage.controlPlane.createSavedAnalysis(projectId, parsed.data, {
      userId: principal.userId,
      userName: getPrincipalDisplayName(principal),
    });
    recordAudit(principal, projectId, 'saved_analysis.created', 'saved_analysis', item.id, {
      kind: item.kind,
      name: item.name,
    });
    return c.json({ item }, 201);
  });

  app.patch('/api/projects/:projectId/saved-analyses/:analysisId', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const analysisId = c.req.param('analysisId');
    const { effectiveRole } = await auth.assertProjectAccess(principal, projectId, 'read');
    const existing = await storage.controlPlane.getSavedAnalysis(projectId, analysisId);
    if (!existing) {
      return c.json({ error: 'Saved analysis not found' }, 404);
    }
    const canManage =
      effectiveRole === 'owner' ||
      effectiveRole === 'editor' ||
      effectiveRole === 'admin' ||
      (Boolean(principal.userId) && existing.created_by === principal.userId);
    if (!canManage) {
      return c.json(
        { error: 'Only the creator or project editors/admins can modify this saved analysis' },
        403
      );
    }
    const body = await c.req.json().catch(() => null);
    const parsed = SavedAnalysisUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid saved analysis patch', details: parsed.error.issues }, 400);
    }
    const item = await storage.controlPlane.updateSavedAnalysis(projectId, analysisId, parsed.data);
    return c.json({ item });
  });

  app.delete('/api/projects/:projectId/saved-analyses/:analysisId', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const projectId = c.req.param('projectId');
    const analysisId = c.req.param('analysisId');
    const { effectiveRole } = await auth.assertProjectAccess(principal, projectId, 'read');
    const existing = await storage.controlPlane.getSavedAnalysis(projectId, analysisId);
    if (!existing) {
      return c.json({ error: 'Saved analysis not found' }, 404);
    }
    const canDelete =
      effectiveRole === 'owner' ||
      effectiveRole === 'editor' ||
      effectiveRole === 'admin' ||
      (Boolean(principal.userId) && existing.created_by === principal.userId);
    if (!canDelete) {
      return c.json(
        { error: 'Only the creator or project editors/admins can delete this saved analysis' },
        403
      );
    }
    await storage.controlPlane.deleteSavedAnalysis(projectId, analysisId);
    recordAudit(principal, projectId, 'saved_analysis.deleted', 'saved_analysis', analysisId, {
      name: existing.name,
    });
    return c.json({ deleted: true });
  });

  // ==================== Feishu Enterprise DM Bot Webhooks ====================

  app.post('/api/integrations/feishu/events', async (c) => {
    const rawBody = await c.req.text();
    const res = await feishuBot.handleEventWebhook({
      rawBody,
      headers: {
        timestamp: c.req.header('x-lark-request-timestamp'),
        nonce: c.req.header('x-lark-request-nonce'),
        signature: c.req.header('x-lark-signature'),
      },
      schedule: (promise) => {
        try {
          c.executionCtx.waitUntil(promise);
        } catch {
          void promise;
        }
      },
    });
    return c.json(res.body, res.status as 200 | 400 | 401 | 403 | 503);
  });

  app.post('/api/integrations/feishu/card', async (c) => {
    const rawBody = await c.req.text();
    const res = await feishuBot.handleCardActionWebhook({
      rawBody,
      headers: {
        timestamp: c.req.header('x-lark-request-timestamp'),
        nonce: c.req.header('x-lark-request-nonce'),
        signature: c.req.header('x-lark-signature'),
      },
      schedule: (promise) => {
        try {
          c.executionCtx.waitUntil(promise);
        } catch {
          void promise;
        }
      },
    });
    return c.json(res.body, res.status as 200 | 400 | 401 | 403 | 503);
  });

  // Streamable HTTP MCP JSON-RPC 2.0 Endpoint (accepts Session Cookie or Bearer Personal API Token)
  app.post('/mcp', async (c) => {
    const principal = await auth.authenticateRequest(c);
    const clientIp = auth.resolveClientIp(c);
    const userAgent = (c.req.header('user-agent') || '').slice(0, 256);
    const auditState = getAuditState(c.req.raw);
    auditState.skipDefaultAccessAudit = true;

    const accessCtx: McpAccessContext = {
      assertProjectRead: async (projectId: string) => {
        await auth.assertProjectAccess(principal, projectId, 'read');
      },
      assertProjectWrite: async (projectId: string) => {
        await auth.assertProjectAccess(principal, projectId, 'edit');
      },
      actorName: getPrincipalDisplayName(principal),
      listAccessibleProjects: () => auth.listAccessibleProjects(principal),
      onAudit: (ev) => {
        void storage.controlPlane
          .recordAccessAuditLog({
            project_id: ev.projectId,
            actor_user_id: principal.kind === 'open_local' ? 'local' : principal.user.id,
            actor_name: getPrincipalDisplayName(principal),
            actor_role: principal.kind === 'open_local' ? 'admin' : principal.user.role,
            auth_method: principal.authMethod,
            token_id: principal.kind === 'api_token' ? principal.token.id : '',
            token_name: principal.kind === 'api_token' ? principal.token.name : '',
            token_prefix: principal.kind === 'api_token' ? principal.token.prefix : '',
            client_ip: clientIp,
            user_agent: userAgent,
            channel: 'mcp',
            action: ev.action,
            method: 'POST',
            route: '/mcp',
            status_code: ev.outcome === 'denied' ? 403 : ev.outcome === 'error' ? 500 : 200,
            outcome: ev.outcome,
            deny_reason: ev.denyReason ?? '',
            duration_ms: ev.durationMs,
            detail_json: ev.detail,
          })
          .catch(() => {});
      },
    };

    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } },
        400
      );
    }

    if (Array.isArray(body)) {
      if (body.length === 0) {
        return c.json(
          { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } },
          400
        );
      }
      if (body.length > MAX_MCP_BATCH_SIZE) {
        return c.json(
          {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message: `Invalid Request: batch size exceeds limit (${MAX_MCP_BATCH_SIZE})`,
            },
          },
          400
        );
      }
      const responses = (
        await Promise.all(
          body.map((item) => handleMcpJsonRpc(storage, item as JsonRpcRequest, accessCtx))
        )
      ).filter(Boolean);
      if (responses.length === 0) return c.body(null, 202);
      return c.json(responses);
    }

    const res = await handleMcpJsonRpc(storage, body as JsonRpcRequest, accessCtx);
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
