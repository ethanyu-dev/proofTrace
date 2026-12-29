import { z } from 'zod';
import { truncateString } from './privacy.js';

export const MAX_EVENTS_PER_BATCH = 200;
export const MAX_PROPS_KEYS = 64;
export const MAX_PROP_STRING_LENGTH = 2048;
export const MAX_EVENT_NAME_LENGTH = 128;
export const MAX_EVENT_BATCH_BYTES = 512 * 1024; // 512 KB
export const MAX_REPLAY_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB compressed
export const MAX_REPLAY_DECOMPRESSED_BYTES = 15 * 1024 * 1024; // 15 MB zip-bomb guard

export const EventTypeSchema = z.enum([
  '$pageview',
  '$pageleave',
  '$heartbeat',
  '$subview',
  'custom',
  '$error',
  '$network',
  '$identify',
  '$vital',
  '$frustration',
  '$security',
]);

export const EventContextSchema = z.object({
  anonymous_id: z.string().min(4).max(128),
  user_id: z.string().max(128).optional().default(''),
  session_id: z.string().min(4).max(128),
  tab_id: z.string().min(1).max(64).default('default'),
  release: z.string().max(128).optional().default(''),
  locale: z.string().max(32).optional().default(''),
  timezone: z.string().max(64).optional().default(''),
  referrer: z.string().max(2048).optional().default(''),
  screen: z
    .object({
      w: z.number().int().min(0).max(20000),
      h: z.number().int().min(0).max(20000),
      dpr: z.number().min(0).max(10).optional(),
    })
    .optional(),
  utm: z
    .object({
      source: z.string().max(128).optional(),
      medium: z.string().max(128).optional(),
      campaign: z.string().max(128).optional(),
      term: z.string().max(128).optional(),
      content: z.string().max(128).optional(),
    })
    .optional(),
});

export const RawTelemetryEventSchema = z.object({
  event_id: z.string().min(8).max(64),
  seq_id: z.number().int().min(0).max(2_147_483_647),
  event_type: EventTypeSchema,
  event_name: z.string().min(1).max(MAX_EVENT_NAME_LENGTH),
  client_ts: z.number().finite(),
  url: z.string().max(4096).default(''),
  path: z.string().max(1024).optional(),
  referrer_page: z.string().max(1024).optional(),
  active_duration_ms: z.number().min(0).max(86_400_000).optional(),
  max_scroll_pct: z.number().min(0).max(100).optional(),
  http_status: z.number().int().min(0).max(999).optional(),
  net_duration_ms: z.number().min(0).max(3_600_000).optional(),
  trace_id: z.string().max(128).optional(),
  error_fingerprint: z.string().max(128).optional(),
  error_message: z.string().max(2048).optional(),
  props: z.record(z.string(), z.unknown()).optional(),
});

export const BatchEnvelopeSchema = z.object({
  api_key: z.string().min(6).max(128),
  sdk: z
    .object({
      name: z.string().max(64),
      version: z.string().max(32),
    })
    .optional(),
  sent_at: z.number().finite(),
  context: EventContextSchema,
  events: z.array(RawTelemetryEventSchema).min(1).max(MAX_EVENTS_PER_BATCH),
});

export const ReplayChunkHeadersSchema = z.object({
  api_key: z.string().min(6).max(128),
  session_id: z.string().min(4).max(128),
  tab_id: z.string().min(1).max(64).default('default'),
  chunk_index: z.coerce.number().int().min(0).max(100_000),
  start_client_ts: z.coerce.number().finite(),
  end_client_ts: z.coerce.number().finite(),
  has_full_snapshot: z
    .union([z.literal('1'), z.literal('0'), z.literal('true'), z.literal('false')])
    .transform((v) => v === '1' || v === 'true'),
  events_count: z.coerce.number().int().min(1).max(50_000),
});

const DANGEROUS_PROP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_PROP_KEY_RE =
  /^(password|passwd|pwd|secret|api_?key|access_?token|refresh_?token|id_?token|session_?token|auth_?token|authorization|cookie|set_cookie|credit_?card|card_?number|cvv|cvc|ssn|private_?key|client_?secret)$/i;

/**
 * Splits arbitrary dynamic properties into ClickHouse-optimized typed maps
 * (`props_str` and `props_num`) while enforcing cardinality, PII redaction, & string length guardrails.
 */
export function sanitizeProperties(rawProps?: Record<string, unknown>): {
  props_str: Record<string, string>;
  props_num: Record<string, number>;
  discovered: Array<{ key: string; value_type: 'string' | 'number' | 'boolean' }>;
} {
  const props_str: Record<string, string> = {};
  const props_num: Record<string, number> = {};
  const discoveredMap = new Map<string, 'string' | 'number' | 'boolean'>();

  if (!rawProps || typeof rawProps !== 'object') {
    return { props_str, props_num, discovered: [] };
  }

  let count = 0;
  for (const [rawKey, val] of Object.entries(rawProps)) {
    if (count >= MAX_PROPS_KEYS) break;
    if (val === undefined || val === null) continue;

    const key = rawKey.trim().slice(0, 128);
    if (!key || DANGEROUS_PROP_KEYS.has(key)) continue;

    if (SENSITIVE_PROP_KEY_RE.test(key)) {
      props_str[key] = '[REDACTED]';
      if (!discoveredMap.has(key)) count++;
      discoveredMap.set(key, 'string');
      continue;
    }

    if (typeof val === 'number') {
      if (!Number.isFinite(val)) continue;
      props_num[key] = val;
      if (!discoveredMap.has(key)) count++;
      discoveredMap.set(key, 'number');
    } else if (typeof val === 'boolean') {
      props_str[key] = val ? 'true' : 'false';
      props_num[key] = val ? 1 : 0;
      if (!discoveredMap.has(key)) count++;
      discoveredMap.set(key, 'boolean');
    } else if (typeof val === 'string') {
      props_str[key] = truncateString(val, MAX_PROP_STRING_LENGTH);
      if (!discoveredMap.has(key)) count++;
      discoveredMap.set(key, 'string');
    } else {
      try {
        const serialized = JSON.stringify(val);
        if (serialized === undefined) continue;
        props_str[key] = truncateString(serialized, MAX_PROP_STRING_LENGTH);
        if (!discoveredMap.has(key)) count++;
        discoveredMap.set(key, 'string');
      } catch {
        // Ignore unserializable objects
      }
    }
  }

  const discovered = Array.from(discoveredMap.entries()).map(([key, value_type]) => ({
    key,
    value_type,
  }));
  return { props_str, props_num, discovered };
}

export const ModuleCatalogItemSchema = z.object({
  module_group: z.string().min(1).max(128),
  module_key: z.string().min(1).max(128),
  label: z.string().min(1).max(256),
  path: z.string().min(1).max(512),
  sub_modules: z.array(z.string().min(1).max(128)).max(64).optional(),
  spec_summary: z.string().max(4000).optional(),
  hidden_brands: z.array(z.string().min(1).max(64)).max(16).optional(),
});

export const SemanticEventPropertyDocSchema = z.object({
  key: z.string().min(1).max(128),
  type: z.string().min(1).max(32),
  description: z.string().max(512),
  enum_values: z.array(z.string().max(128)).max(64).optional(),
});

export const SemanticEventDocSchema = z.object({
  event_name: z.string().min(1).max(128),
  event_type: EventTypeSchema.optional(),
  description: z.string().max(1024),
  properties: z.array(SemanticEventPropertyDocSchema).max(64).optional(),
});

export const MetricGlossaryItemSchema = z.object({
  name: z.string().min(1).max(128),
  unit: z.string().min(1).max(32),
  description: z.string().max(1024),
  formula: z.string().max(1024),
  caveats: z.string().max(1024).optional(),
});

export const ProjectEnvironmentSchema = z.enum(['dev', 'test', 'staging', 'prod']);
export const ProjectVisibilitySchema = z.enum(['private', 'team']);
export const ProjectMemberRoleSchema = z.enum(['viewer', 'editor']);
export const UserRoleSchema = z.enum(['viewer', 'member', 'admin']);
export const AccessAuditChannelSchema = z.enum(['mcp', 'api', 'auth', 'admin']);
export const AccessAuditOutcomeSchema = z.enum(['allowed', 'denied', 'error']);
export const ApiTokenScopeSchema = z.enum(['read', 'write', 'admin']);
export const ErrorIssueStatusSchema = z.enum(['open', 'resolved', 'ignored', 'regressed']);
export const ErrorIssueLevelSchema = z.enum(['fatal', 'error', 'warning']);
export const ProjectAlertRuleTypeSchema = z.enum([
  'error_regression',
  'error_spike',
  'api_degradation',
  'vitals_regression',
  'security_incident_critical',
  'supply_chain_anomaly',
  'auth_attack_spike',
  'api_abuse_spike',
]);
export const ProjectAlertChannelSchema = z.enum(['feishu', 'webhook']);
export const WebVitalMetricNameSchema = z.enum(['LCP', 'INP', 'CLS', 'FCP', 'TTFB']);

export const SecuritySeveritySchema = z.enum(['low', 'medium', 'high', 'critical']);
export const SecurityTrustTierSchema = z.enum(['client_advisory', 'edge_observed', 'server_verified']);
export const SecurityRiskActionSchema = z.enum([
  'allow',
  'observe',
  'challenge',
  'step_up',
  'rate_limit',
  'block',
]);
export const SecurityIncidentStatusSchema = z.enum([
  'open',
  'investigating',
  'confirmed',
  'false_positive',
  'mitigated',
]);
export const SecurityRuleTypeSchema = z.enum([
  'credential_stuffing',
  'account_brute_force',
  'impossible_travel',
  'idor_api_enumeration',
  'headless_bypass_ui',
  'data_exfil_burst',
  'supply_chain_tamper',
  'phishing_clone_detect',
  'sensitive_endpoint_abuse',
  'browser_use_automation',
]);
export const SecurityRuleModeSchema = z.enum(['dry_run', 'enforce']);
export const SecurityPolicyListTypeSchema = z.enum(['allow', 'watch', 'challenge', 'block']);
export const SecurityPolicyEntityTypeSchema = z.enum([
  'ip_hash',
  'ip_prefix',
  'asn',
  'actor_id',
  'domain',
]);

export const ProjectSecurityConfigInputSchema = z.object({
  enabled: z.boolean().optional(),
  collect_csp: z.boolean().optional(),
  collect_dom_tamper: z.boolean().optional(),
  collect_sri: z.boolean().optional(),
  collect_phishing: z.boolean().optional(),
  collect_exfil: z.boolean().optional(),
  collect_bot_signals: z.boolean().optional(),
  replay_on_security: z.boolean().optional(),
  replay_min_severity: SecuritySeveritySchema.optional(),
  allowed_hosts: z.array(z.string().min(1).max(255)).max(128).optional(),
  allowed_script_domains: z.array(z.string().min(1).max(255)).max(256).optional(),
  allowed_connect_domains: z.array(z.string().min(1).max(255)).max(256).optional(),
  allowed_frame_ancestors: z.array(z.string().min(1).max(255)).max(64).optional(),
  sensitive_routes: z.array(z.string().min(1).max(255)).max(128).optional(),
  risk_thresholds: z
    .object({
      observe: z.number().int().min(1).max(99).optional(),
      challenge: z.number().int().min(1).max(100).optional(),
      block: z.number().int().min(1).max(100).optional(),
    })
    .optional(),
  soar_webhook_url: z.string().max(1024).optional(),
});

export const SecurityRiskRuleInputSchema = z.object({
  name: z.string().min(1).max(128),
  rule_type: SecurityRuleTypeSchema,
  enabled: z.boolean().optional(),
  mode: SecurityRuleModeSchema.optional(),
  window_seconds: z.number().int().min(30).max(86_400).optional(),
  threshold_count: z.number().int().min(1).max(100_000).optional(),
  distinct_threshold: z.number().int().min(1).max(10_000).optional(),
  score_weight: z.number().int().min(1).max(100).optional(),
  action: SecurityRiskActionSchema.optional(),
  cooldown_minutes: z.number().int().min(1).max(1440).optional(),
  filter_json: z.record(z.string().max(64), z.string().max(256)).optional(),
});

export const SecurityPolicyListInputSchema = z.object({
  list_type: SecurityPolicyListTypeSchema,
  entity_type: SecurityPolicyEntityTypeSchema,
  entity_value: z.string().min(1).max(256),
  reason: z.string().max(512).optional(),
  source: z.string().max(64).optional(),
  expires_at: z.string().max(64).nullable().optional(),
});

export const SecurityRiskEvaluateRequestSchema = z.object({
  action_type: z.enum([
    'login',
    'mfa',
    'password_reset',
    'sms_send',
    'payment',
    'export',
    'permission_change',
    'api_write',
    'custom',
  ]),
  actor_id: z.string().max(128).optional(),
  anonymous_id: z.string().max(128).optional(),
  session_id: z.string().max(128).optional(),
  target_account: z.string().max(256).optional(),
  api_route: z.string().max(512).optional(),
  url_path: z.string().max(512).optional(),
  ip: z.string().max(128).optional(),
  country: z.string().max(16).optional(),
  asn: z.string().max(64).optional(),
  user_agent: z.string().max(512).optional(),
  outcome: z.enum(['attempt', 'success', 'fail']).optional(),
  trace_id: z.string().max(128).optional(),
  metadata: z.record(z.string().max(64), z.union([z.string().max(512), z.number().finite(), z.boolean()])).optional(),
});

export const SecurityAgentVerdictSchema = z.enum([
  'malicious_automation',
  'grey_scraping',
  'benign_bot',
  'product_bug',
  'inconclusive',
]);

export const SecurityAgentInvestigationStatusSchema = z.enum([
  'running',
  'completed',
  'failed',
]);

export const SecurityAgentTriggerSourceSchema = z.enum([
  'manual',
  'auto_scheduler',
  'external_mcp',
]);

export const SecurityAgentToolTraceStepSchema = z.object({
  tool: z.string().min(1).max(64),
  args_summary: z.string().max(400).default(''),
  duration_ms: z.number().min(0).max(600_000).default(0),
  ok: z.boolean().default(true),
  result_summary: z.string().max(500).default(''),
});

export const SecurityAgentInvestigationInputSchema = z.object({
  cluster_fingerprint: z.string().max(128).optional(),
  trigger_source: SecurityAgentTriggerSourceSchema.optional(),
  status: SecurityAgentInvestigationStatusSchema.optional(),
  verdict: SecurityAgentVerdictSchema,
  threat_label: z.string().min(1).max(160),
  confidence: z.number().min(0).max(100),
  what_script_is_doing: z.string().min(1).max(2000),
  evidence_chain: z.array(z.string().min(1).max(500)).max(20).optional(),
  ruled_out_hypotheses: z.array(z.string().min(1).max(500)).max(15).optional(),
  recommended_actions: z.array(z.string().min(1).max(500)).max(15).optional(),
  tool_trace: z.array(SecurityAgentToolTraceStepSchema).max(30).optional(),
  model_name: z.string().max(128).optional(),
  prompt_tokens: z.number().int().min(0).max(10_000_000).optional(),
  completion_tokens: z.number().int().min(0).max(10_000_000).optional(),
  error_message: z.string().max(500).optional(),
  created_by: z.string().max(128).optional(),
});

export const MAX_SOURCEMAP_COMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MB gzipped
export const MAX_SOURCEMAP_DECOMPRESSED_BYTES = 80 * 1024 * 1024; // 80 MB unzipped guard

export { WEB_VITAL_THRESHOLDS, rateWebVital } from './analytics.js';

/**
 * Validates outbound project alert webhook URLs (http/https only; blocks cloud metadata endpoints).
 */
export function isValidWebhookUrl(raw: string): boolean {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed.length > 1024) return false;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '127.0.0.1' ||
      host.startsWith('127.') ||
      host === '169.254.169.254' ||
      host.startsWith('169.254.') ||
      host === 'metadata.google.internal' ||
      host === 'metadata.goog' ||
      host === '0.0.0.0' ||
      host === '[::]' ||
      host === '[::1]' ||
      host.startsWith('[fe80:')
    ) {
      return false;
    }
    return Boolean(host);
  } catch {
    return false;
  }
}

/**
 * Validates optional project trace deep-link templates (e.g. `https://grafana.internal/explore?traceId={{trace_id}}`).
 * Enforces http(s) scheme to prevent `javascript:` / `data:` URL injection in the Web Console.
 */
export function isValidTraceUrlTemplate(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.length > 1024) return false;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const sample = trimmed.replaceAll('{{trace_id}}', '0000000000000000');
    const parsed = new URL(sample);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export const ProjectSemanticCatalogInputSchema = z.object({
  app_name: z.string().max(128).optional(),
  modules: z.array(ModuleCatalogItemSchema).max(500).default([]),
  events: z.array(SemanticEventDocSchema).max(500).default([]),
  metrics_glossary: z.array(MetricGlossaryItemSchema).max(100).optional(),
  notes: z.string().max(8000).optional(),
});

export const FunnelPropFilterSchema = z.object({
  key: z.string().min(1).max(64),
  op: z.enum(['eq', 'neq', 'contains']).default('eq'),
  value: z.string().max(256),
});

export const FunnelStepInputSchema = z.object({
  label: z.string().max(128).optional(),
  event_type: EventTypeSchema,
  event_name: z.string().max(128).optional(),
  url_path: z.string().max(512).optional(),
  url_path_prefix: z.string().max(512).optional(),
  prop_filters: z.array(FunnelPropFilterSchema).max(8).optional(),
});

export const FunnelRequestSchema = z.object({
  project_id: z.string().min(1),
  window_seconds: z.number().int().min(10).max(86_400 * 30).default(1800),
  from_ts_ms: z.number().finite().optional(),
  to_ts_ms: z.number().finite().optional(),
  steps: z.array(FunnelStepInputSchema).min(1).max(10),
  brand: z.string().max(128).optional(),
  runtime_mode: z.string().max(64).optional(),
});

export const FunnelStepSessionsRequestSchema = FunnelRequestSchema.extend({
  step_index: z.number().int().min(1).max(10),
  outcome: z.enum(['dropped', 'converted']).default('dropped'),
  limit: z.number().int().min(1).max(50).optional(),
});

export const SavedAnalysisKindSchema = z.enum(['funnel', 'module_usage', 'cohort', 'sql']);

export const SavedAnalysisInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(500).optional(),
  kind: SavedAnalysisKindSchema,
  spec: z.record(z.string(), z.unknown()),
  source_thread_id: z.string().max(64).optional(),
  pinned: z.boolean().optional(),
});

export const SavedAnalysisUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(500).optional(),
  spec: z.record(z.string(), z.unknown()).optional(),
  pinned: z.boolean().optional(),
});

export const AgentThreadCreateSchema = z.object({
  title: z.string().trim().max(160).optional(),
});

export const AgentThreadUpdateSchema = z.object({
  title: z.string().trim().min(1).max(160),
});

export const AgentMessageSendSchema = z.object({
  content: z.string().trim().min(1).max(4000),
  stream: z.boolean().optional(),
});
