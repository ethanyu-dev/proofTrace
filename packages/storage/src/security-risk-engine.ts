import {
  DEFAULT_RISK_THRESHOLDS,
  SECURITY_SEVERITY_RANK,
  SECURITY_TRUST_MULTIPLIER,
  decideRiskAction,
  isValidWebhookUrl,
  maskIpAddress,
  normalizeApiRoute,
  type NormalizedEvent,
  type ProjectSecurityConfig,
  type SecurityDirective,
  type SecurityPolicyListEntry,
  type SecurityRiskAction,
  type SecurityRiskEvaluateRequest,
  type SecurityRiskEvaluateResponse,
  type SecurityRiskRuleRecord,
  type SecuritySeverity,
  type SecurityTrustTier,
} from '@prooftrace/protocol';
import type { ControlPlaneStore } from './interfaces.js';
import {
  buildDefaultProjectSecurityConfig,
  computeSaltedIpHash,
  extractSecurityFieldsFromRow,
  hashTargetAccount,
} from './security-compute.js';

const ACTION_PRECEDENCE: Record<SecurityRiskAction, number> = {
  allow: 0,
  observe: 1,
  challenge: 2,
  step_up: 3,
  rate_limit: 4,
  block: 5,
};

interface TimedEntry {
  ts: number;
  distinctKey?: string;
}

interface ActorGeoState {
  country: string;
  asn: string;
  ts: number;
}

const MAX_WINDOW_BUCKETS = 25_000;
const MAX_ENTRIES_PER_KEY = 2_000;
const SESSION_UI_TTL_MS = 60 * 60_000;
const DEFAULT_SENSITIVE_ABUSE_PATTERNS = [
  '/v1/user/sms*',
  '/api/*/sms*',
  '/v1/auth/otp*',
  '/v1/auth/send-code*',
  '/v1/auth/send_code*',
];

/**
 * Linear-time O(N+M) wildcard glob matcher (`*` matches any sequence).
 * Avoids per-event RegExp compilation and catastrophic backtracking (ReDoS).
 */
function wildcardMatch(pattern: string, text: string): boolean {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === text[ti]) {
      pi += 1;
      ti += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') {
    pi += 1;
  }
  return pi === pattern.length;
}

function matchesEndpointPattern(rawRoute: string, patternsCsv?: string): boolean {
  const route = (rawRoute || '').split('?')[0].trim().toLowerCase();
  if (!route) return false;
  const patterns = (patternsCsv || '')
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const effective = patterns.length > 0 ? patterns : DEFAULT_SENSITIVE_ABUSE_PATTERNS;
  for (const pat of effective) {
    if (pat === '*' || wildcardMatch(pat, route)) return true;
  }
  return false;
}

export interface SecurityRiskEngineOptions {
  controlPlane: ControlPlaneStore;
  configCacheTtlMs?: number;
  ipHashSaltSecret?: string;
  fetchFn?: typeof fetch;
  onError?: (err: unknown, context: string) => void;
}

export interface ProjectSecurityState {
  config: ProjectSecurityConfig;
  hasPersistedConfig: boolean;
  rules: SecurityRiskRuleRecord[];
  lists: SecurityPolicyListEntry[];
}

export interface BatchRiskObservation {
  directive: SecurityDirective | null;
  highRiskTriggerEvents: Array<{
    event_id: string;
    rule_id: string;
    rule_type: string;
    action: SecurityRiskAction;
    dry_run: boolean;
    risk_score: number;
    reasons: string[];
  }>;
}

/**
 * Bounded real-time behavioral risk engine supporting:
 * - Multi-window velocity counters (credential stuffing, brute force, IDOR enumeration, exfil bursts)
 * - Crowd-consensus verification for client-side supply-chain / CSP alerts (suppressing single-user extension noise)
 * - Impossible-travel detection across actor Geo / ASN transitions
 * - Headless UI-bypass detection (sensitive server writes without any prior `$pageview` in session)
 * - Dry-run vs Enforce rule evaluation with strict Trust-Tier safety caps
 * - SSRF-guarded SOAR Webhook dispatch
 */
export class SecurityRiskEngine {
  private readonly controlPlane: ControlPlaneStore;
  private readonly configCacheTtlMs: number;
  private readonly ipHashSaltSecret: string;
  private readonly fetchFn: typeof fetch;
  private readonly onError?: (err: unknown, context: string) => void;

  private readonly configCache = new Map<
    string,
    ProjectSecurityState & { expiresAt: number }
  >();
  private readonly inFlightState = new Map<string, Promise<ProjectSecurityState>>();
  private readonly windows = new Map<string, TimedEntry[]>();
  private readonly actorLastGeo = new Map<string, ActorGeoState>();
  private readonly sessionHasUi = new Map<string, number>();

  constructor(options: SecurityRiskEngineOptions) {
    this.controlPlane = options.controlPlane;
    this.configCacheTtlMs = options.configCacheTtlMs ?? 60_000;
    this.ipHashSaltSecret =
      options.ipHashSaltSecret ||
      process.env.PROOFTRACE_IP_HASH_SECRET?.trim() ||
      'prooftrace-ephemeral-ip-salt-v1';
    this.fetchFn = options.fetchFn ?? fetch;
    this.onError = options.onError;
  }

  invalidateProject(projectId: string): void {
    this.configCache.delete(projectId);
    this.inFlightState.delete(projectId);
  }

  deriveProjectIpSalt(projectId: string, saltVersion = 1): string {
    return `${this.ipHashSaltSecret}:${projectId}:v${saltVersion}`;
  }

  computeProjectIpHash(projectId: string, rawIp: string, saltVersion = 1): string {
    return computeSaltedIpHash(rawIp, this.deriveProjectIpSalt(projectId, saltVersion));
  }

  async getProjectSecurityState(projectId: string): Promise<ProjectSecurityState> {
    const now = Date.now();
    const cached = this.configCache.get(projectId);
    if (cached && cached.expiresAt > now) {
      return cached;
    }

    // Singleflight deduplication prevents cache-expiry thundering herds against PostgreSQL
    const inFlight = this.inFlightState.get(projectId);
    if (inFlight) {
      return inFlight;
    }

    const loadPromise = (async (): Promise<ProjectSecurityState> => {
      try {
        const [rawCfg, rules, lists] = await Promise.all([
          this.controlPlane.getProjectSecurityConfig(projectId),
          this.controlPlane.listSecurityRiskRules(projectId),
          this.controlPlane.listSecurityPolicyList(projectId),
        ]);
        const fetchNow = Date.now();
        const config = rawCfg ?? buildDefaultProjectSecurityConfig(projectId);
        const activeLists = lists.filter((e) => !e.expires_at || Date.parse(e.expires_at) > fetchNow);
        const entry: ProjectSecurityState & { expiresAt: number } = {
          config,
          hasPersistedConfig: rawCfg !== null,
          rules,
          lists: activeLists,
          expiresAt: fetchNow + this.configCacheTtlMs,
        };
        this.configCache.set(projectId, entry);
        return entry;
      } catch (err) {
        this.onError?.(err, 'getProjectSecurityState');
        // Fail-open stale-while-error fallback: security control-plane blips must NEVER break /v1/e or /v1/config
        const backoffMs = Math.min(15_000, Math.max(1_000, this.configCacheTtlMs));
        const fallbackNow = Date.now();
        if (cached) {
          const staleEntry = { ...cached, expiresAt: fallbackNow + backoffMs };
          this.configCache.set(projectId, staleEntry);
          return staleEntry;
        }
        const defaultEntry: ProjectSecurityState & { expiresAt: number } = {
          config: buildDefaultProjectSecurityConfig(projectId),
          hasPersistedConfig: false,
          rules: [],
          lists: [],
          expiresAt: fallbackNow + backoffMs,
        };
        this.configCache.set(projectId, defaultEntry);
        return defaultEntry;
      }
    })();

    this.inFlightState.set(projectId, loadPromise);
    void loadPromise.finally(() => {
      if (this.inFlightState.get(projectId) === loadPromise) {
        this.inFlightState.delete(projectId);
      }
    });
    return loadPromise;
  }

  private recordActorGeo(geoKey: string, state: ActorGeoState): void {
    if (this.actorLastGeo.size >= MAX_WINDOW_BUCKETS && !this.actorLastGeo.has(geoKey)) {
      const staleCutoff = state.ts - 2 * 3_600_000;
      let removed = 0;
      const targetEvict = Math.floor(MAX_WINDOW_BUCKETS * 0.2);
      for (const [k, entry] of this.actorLastGeo.entries()) {
        if (entry.ts < staleCutoff || removed < targetEvict) {
          this.actorLastGeo.delete(k);
          removed++;
        }
        if (this.actorLastGeo.size <= MAX_WINDOW_BUCKETS * 0.8) break;
      }
    }
    this.actorLastGeo.set(geoKey, state);
  }

  private pruneAndCount(
    key: string,
    windowMs: number,
    now: number,
    pushEntry?: TimedEntry
  ): { count: number; distinctCount: number } {
    let arr = this.windows.get(key);
    if (!arr) {
      if (this.windows.size >= MAX_WINDOW_BUCKETS) {
        // Evict oldest 20% entries
        const evictCount = Math.floor(MAX_WINDOW_BUCKETS * 0.2);
        let removed = 0;
        for (const k of this.windows.keys()) {
          this.windows.delete(k);
          if (++removed >= evictCount) break;
        }
      }
      arr = [];
      this.windows.set(key, arr);
    }
    if (pushEntry) {
      arr.push(pushEntry);
    }
    const cutoff = now - Math.max(1000, windowMs);
    let firstValid = 0;
    while (firstValid < arr.length && arr[firstValid].ts < cutoff) {
      firstValid++;
    }
    if (firstValid > 0) {
      arr.splice(0, firstValid);
    }
    if (arr.length > MAX_ENTRIES_PER_KEY) {
      arr.splice(0, arr.length - MAX_ENTRIES_PER_KEY);
    }
    const distinct = new Set<string>();
    for (const item of arr) {
      if (item.distinctKey) distinct.add(item.distinctKey);
    }
    return { count: arr.length, distinctCount: distinct.size };
  }

  private matchPolicyList(
    lists: SecurityPolicyListEntry[],
    entities: Partial<Record<SecurityPolicyListEntry['entity_type'], string>>
  ): SecurityPolicyListEntry | null {
    const matches: SecurityPolicyListEntry[] = [];
    for (const entry of lists) {
      const target = entities[entry.entity_type];
      if (!target) continue;
      if (entry.entity_value.toLowerCase() === target.toLowerCase()) {
        matches.push(entry);
      }
    }
    if (matches.length === 0) return null;
    // Precedence: allow > block > challenge > watch
    const order: Record<SecurityPolicyListEntry['list_type'], number> = {
      allow: 4,
      block: 3,
      challenge: 2,
      watch: 1,
    };
    matches.sort((a, b) => order[b.list_type] - order[a.list_type]);
    return matches[0];
  }

  /**
   * Observes an ingested telemetry batch (from `/v1/e`), updates sliding velocity counters,
   * enriches `$security` events with real-time risk score / action, and computes an optional
   * Piggyback `SecurityDirective` for the client SDK.
   */
  async observeIngestedBatch(params: {
    projectId: string;
    events: NormalizedEvent[];
    ipHash: string;
    ipPrefix: string;
    asn: string;
    country: string;
    trustTier: SecurityTrustTier;
    nowMs?: number;
  }): Promise<BatchRiskObservation> {
    const now = params.nowMs ?? Date.now();
    const { config, rules, lists } = await this.getProjectSecurityState(params.projectId);
    if (!config.enabled) {
      return { directive: null, highRiskTriggerEvents: [] };
    }

    const enabledRules = rules.filter((r) => r.enabled);
    const hasSecurityEvents = params.events.some((e) => e.event_type === '$security');
    // Fast zero-allocation path for projects with no active security rules, policy lists, or $security events
    if (enabledRules.length === 0 && lists.length === 0 && !hasSecurityEvents) {
      return { directive: null, highRiskTriggerEvents: [] };
    }

    const trackUiBypass = enabledRules.some((r) => r.rule_type === 'headless_bypass_ui');
    const idorRule = enabledRules.find((r) => r.rule_type === 'idor_api_enumeration');
    const sensitiveAbuseRule = enabledRules.find((r) => r.rule_type === 'sensitive_endpoint_abuse');
    const browserUseRule = enabledRules.find((r) => r.rule_type === 'browser_use_automation');

    let maxScore = 0;
    let hasTrustedEvidence = params.trustTier === 'server_verified';
    let highestEnforcedAction: SecurityRiskAction = 'allow';
    let forceReplay = false;
    const reasons: string[] = [];
    const highRiskTriggerEvents: BatchRiskObservation['highRiskTriggerEvents'] = [];

    // Check explicit policy list for the batch source
    const firstEv = params.events[0];
    const batchActor = firstEv?.user_id || firstEv?.anonymous_id || '';
    const policyMatch = this.matchPolicyList(lists, {
      ip_hash: params.ipHash,
      ip_prefix: params.ipPrefix,
      asn: params.asn,
      actor_id: batchActor,
    });
    if (policyMatch?.list_type === 'allow') {
      return { directive: null, highRiskTriggerEvents: [] };
    }
    if (policyMatch?.list_type === 'block') {
      maxScore = 95;
      hasTrustedEvidence = true;
      highestEnforcedAction = 'block';
      forceReplay = config.replay_on_security;
      reasons.push(`Policy blocklist matched (${policyMatch.entity_type})`);
    } else if (policyMatch?.list_type === 'challenge') {
      maxScore = Math.max(maxScore, 70);
      hasTrustedEvidence = true;
      highestEnforcedAction = 'challenge';
      forceReplay = config.replay_on_security;
      reasons.push(`Policy challenge list matched (${policyMatch.entity_type})`);
    } else if (policyMatch?.list_type === 'watch') {
      maxScore = Math.max(maxScore, 40);
      forceReplay = config.replay_on_security;
      reasons.push(`Policy watchlist matched (${policyMatch.entity_type})`);
    }

    for (const ev of params.events) {
      const actor = ev.user_id || ev.anonymous_id;
      const sessKey = `${params.projectId}:${ev.session_id}`;

      if (ev.event_type === '$pageview') {
        if (trackUiBypass) {
          this.sessionHasUi.set(sessKey, now);
          if (this.sessionHasUi.size > MAX_WINDOW_BUCKETS) {
            for (const [k, ts] of this.sessionHasUi.entries()) {
              if (now - ts > SESSION_UI_TTL_MS) this.sessionHasUi.delete(k);
              if (this.sessionHasUi.size <= MAX_WINDOW_BUCKETS * 0.8) break;
            }
          }
        }
        continue;
      }

      // Track sensitive write/SMS endpoint abuse velocity (including HTTP 200) on $network / $api_action
      if (
        sensitiveAbuseRule &&
        (ev.event_type === '$network' || (ev.event_type === 'custom' && ev.event_name === '$api_action'))
      ) {
        const route = ev.props_str.api_route || ev.props_str.api_path || normalizeApiRoute(ev.url_path);
        const method = (ev.props_str.method || 'POST').toUpperCase();
        if (
          (method === 'POST' || method === 'PUT' || method === 'PATCH') &&
          matchesEndpointPattern(route, sensitiveAbuseRule.filter_json?.endpoint_patterns)
        ) {
          const winMs = sensitiveAbuseRule.window_seconds * 1000;
          const bucketId = params.ipHash || params.ipPrefix || params.asn || actor || ev.session_id;
          const distinctSrc = actor || ev.session_id;
          const stats = this.pruneAndCount(
            `sens_abuse:${params.projectId}:${bucketId}:${route}`,
            winMs,
            now,
            { ts: now, distinctKey: distinctSrc }
          );
          if (
            stats.count >= sensitiveAbuseRule.threshold_count &&
            stats.distinctCount >= sensitiveAbuseRule.distinct_threshold
          ) {
            const trustedEdge = params.trustTier !== 'client_advisory' || Boolean(params.ipHash);
            const contribution = Math.round(
              sensitiveAbuseRule.score_weight *
                (trustedEdge ? SECURITY_TRUST_MULTIPLIER.edge_observed : 0.7)
            );
            maxScore = Math.max(maxScore, contribution);
            if (params.trustTier !== 'client_advisory') hasTrustedEvidence = true;
            const reason = `敏感写接口高频滥用: ${route} 在 ${sensitiveAbuseRule.window_seconds}s 内触发 ${stats.count} 次（涉及 ${stats.distinctCount} 个会话/访客）`;
            reasons.push(reason);
            if (
              sensitiveAbuseRule.mode === 'enforce' &&
              ACTION_PRECEDENCE[sensitiveAbuseRule.action] > ACTION_PRECEDENCE[highestEnforcedAction]
            ) {
              highestEnforcedAction = sensitiveAbuseRule.action;
            }
            if (config.replay_on_security) forceReplay = true;
            highRiskTriggerEvents.push({
              event_id: ev.event_id,
              rule_id: sensitiveAbuseRule.id,
              rule_type: sensitiveAbuseRule.rule_type,
              action: sensitiveAbuseRule.action,
              dry_run: sensitiveAbuseRule.mode === 'dry_run',
              risk_score: contribution,
              reasons: [reason],
            });
          }
        }
      }

      // Track 401/403/404 API enumeration velocity on $network events (only when IDOR rule is enabled)
      if (
        ev.event_type === '$network' &&
        (ev.http_status === 401 || ev.http_status === 403 || ev.http_status === 404)
      ) {
        if (!idorRule) continue;
        const route = ev.props_str.api_route || normalizeApiRoute(ev.url_path);
        const winMs = idorRule.window_seconds * 1000;
        const stats = this.pruneAndCount(
          `idor:${params.projectId}:${actor || ev.session_id}:${route}`,
          winMs,
          now,
          { ts: now, distinctKey: ev.url_path }
        );
        if (stats.count >= idorRule.threshold_count) {
          const contribution = Math.round(idorRule.score_weight * SECURITY_TRUST_MULTIPLIER.edge_observed);
          maxScore = Math.max(maxScore, contribution);
          hasTrustedEvidence = true;
          const reason = `IDOR/API 枚举: ${route} 在 ${idorRule.window_seconds}s 内返回 ${stats.count} 次 ${ev.http_status}`;
          reasons.push(reason);
          if (idorRule.mode === 'enforce' && ACTION_PRECEDENCE[idorRule.action] > ACTION_PRECEDENCE[highestEnforcedAction]) {
            highestEnforcedAction = idorRule.action;
          }
          if (config.replay_on_security) forceReplay = true;
          highRiskTriggerEvents.push({
            event_id: ev.event_id,
            rule_id: idorRule.id,
            rule_type: idorRule.rule_type,
            action: idorRule.action,
            dry_run: idorRule.mode === 'dry_run',
            risk_score: contribution,
            reasons: [reason],
          });
        }
        continue;
      }

      if (ev.event_type !== '$security') continue;

      const f = extractSecurityFieldsFromRow(ev);
      const trustMult = SECURITY_TRUST_MULTIPLIER[f.trustTier];
      if (f.trustTier !== 'client_advisory') hasTrustedEvidence = true;

      let eventScore = f.riskScore;
      let eventAction: SecurityRiskAction = f.action;

      // Baseline severity score weighted by trust tier
      const severityBase: Record<SecuritySeverity, number> = {
        low: 15,
        medium: 40,
        high: 70,
        critical: 90,
      };
      eventScore = Math.max(eventScore, Math.round(severityBase[f.severity] * trustMult));

      if (
        config.replay_on_security &&
        SECURITY_SEVERITY_RANK[f.severity] >= SECURITY_SEVERITY_RANK[config.replay_min_severity]
      ) {
        forceReplay = true;
      }

      // Crowd consensus for client-side supply chain / CSP tamper alerts
      if (
        ev.event_name === '$sec_csp_violation' ||
        ev.event_name === '$sec_dom_tamper' ||
        ev.event_name === '$sec_sri_failure'
      ) {
        const rule = enabledRules.find((r) => r.rule_type === 'supply_chain_tamper');
        const winMs = (rule?.window_seconds ?? 300) * 1000;
        const distinctActor = params.ipHash || actor || ev.session_id;
        const stats = this.pruneAndCount(`sc:${params.projectId}:${f.fingerprint}`, winMs, now, {
          ts: now,
          distinctKey: distinctActor,
        });
        ev.props_num.crowd_distinct_actors = stats.distinctCount;
        if (
          rule &&
          stats.count >= rule.threshold_count &&
          stats.distinctCount >= rule.distinct_threshold
        ) {
          eventScore = Math.max(eventScore, Math.min(100, rule.score_weight));
          hasTrustedEvidence = true; // Crowd consensus upgrades confidence!
          ev.props_str.sec_crowd_verified = 'true';
          const reason = `供应链群聚确认: ${f.targetHost || f.fingerprint} 已影响 ${stats.distinctCount} 个独立来源`;
          reasons.push(reason);
          if (rule.mode === 'enforce' && ACTION_PRECEDENCE[rule.action] > ACTION_PRECEDENCE[highestEnforcedAction]) {
            highestEnforcedAction = rule.action;
            eventAction = rule.action;
          }
          highRiskTriggerEvents.push({
            event_id: ev.event_id,
            rule_id: rule.id,
            rule_type: rule.rule_type,
            action: rule.action,
            dry_run: rule.mode === 'dry_run',
            risk_score: eventScore,
            reasons: [reason],
          });
        }
      }

      // Browser-Use / automated browser script detection ($sec_bot_signal)
      if (ev.event_name === '$sec_bot_signal' && browserUseRule) {
        const somDetected = ev.props_str.som_overlay_detected === 'true';
        const kinScore = Number(ev.props_num.bot_kinematics_score ?? 0);
        const winMs = browserUseRule.window_seconds * 1000;
        const clusterKey = `${params.projectId}:${ev.url_path}:${ev.props_str.anomaly_kind || 'bot'}`;
        const distinctActor = actor || params.ipHash || ev.session_id;
        const stats = this.pruneAndCount(`bot_cluster:${clusterKey}`, winMs, now, {
          ts: now,
          distinctKey: distinctActor,
        });
        const directAgentHit = somDetected || kinScore >= 70;
        const crowdHit =
          stats.count >= browserUseRule.threshold_count &&
          stats.distinctCount >= browserUseRule.distinct_threshold;
        if (directAgentHit || crowdHit) {
          const weight = Math.max(browserUseRule.score_weight, Math.min(90, Math.round(kinScore)));
          eventScore = Math.max(
            eventScore,
            Math.round(weight * (crowdHit ? SECURITY_TRUST_MULTIPLIER.edge_observed : Math.max(trustMult, 0.75)))
          );
          if (crowdHit) {
            hasTrustedEvidence = true;
            ev.props_str.sec_crowd_verified = 'true';
          }
          const reason = somDetected
            ? `检测到 AI Browser-Use 高亮覆盖层 (${ev.url_path})`
            : crowdHit
              ? `自动化脚本群体活跃: ${ev.url_path} 在 ${browserUseRule.window_seconds}s 内出现 ${stats.count} 次信号（${stats.distinctCount} 个独立来源）`
              : `检测到高置信度自动化交互运动学特征 (score=${Math.round(kinScore)}, ${ev.url_path})`;
          reasons.push(reason);
          if (
            browserUseRule.mode === 'enforce' &&
            ACTION_PRECEDENCE[browserUseRule.action] > ACTION_PRECEDENCE[highestEnforcedAction]
          ) {
            highestEnforcedAction = browserUseRule.action;
            eventAction = browserUseRule.action;
          }
          if (config.replay_on_security) forceReplay = true;
          highRiskTriggerEvents.push({
            event_id: ev.event_id,
            rule_id: browserUseRule.id,
            rule_type: browserUseRule.rule_type,
            action: browserUseRule.action,
            dry_run: browserUseRule.mode === 'dry_run',
            risk_score: eventScore,
            reasons: [reason],
          });
        }
      }

      // Phishing clone detection
      if (ev.event_name === '$sec_phishing_host') {
        const rule = enabledRules.find((r) => r.rule_type === 'phishing_clone_detect');
        if (rule) {
          eventScore = Math.max(eventScore, Math.round(rule.score_weight * Math.max(trustMult, 0.7)));
          const reason = `检测到非授权域名加载前端: ${f.targetHost || ev.props_str.observed_host || 'unknown'}`;
          reasons.push(reason);
          highRiskTriggerEvents.push({
            event_id: ev.event_id,
            rule_id: rule.id,
            rule_type: rule.rule_type,
            action: rule.action,
            dry_run: rule.mode === 'dry_run',
            risk_score: eventScore,
            reasons: [reason],
          });
        }
      }

      // Data exfiltration burst
      if (ev.event_name === '$sec_exfil_suspect') {
        const rule = enabledRules.find((r) => r.rule_type === 'data_exfil_burst');
        const winMs = (rule?.window_seconds ?? 900) * 1000;
        const stats = this.pruneAndCount(`exfil:${params.projectId}:${actor || params.ipHash}`, winMs, now, {
          ts: now,
          distinctKey: ev.event_id,
        });
        if (rule && stats.count >= rule.threshold_count) {
          eventScore = Math.max(eventScore, Math.round(rule.score_weight * Math.max(trustMult, 0.8)));
          const reason = `敏感数据外泄频率异常: ${stats.count} 次 / ${rule.window_seconds}s`;
          reasons.push(reason);
          if (rule.mode === 'enforce' && ACTION_PRECEDENCE[rule.action] > ACTION_PRECEDENCE[highestEnforcedAction]) {
            highestEnforcedAction = rule.action;
            eventAction = rule.action;
          }
          forceReplay = true;
          highRiskTriggerEvents.push({
            event_id: ev.event_id,
            rule_id: rule.id,
            rule_type: rule.rule_type,
            action: rule.action,
            dry_run: rule.mode === 'dry_run',
            risk_score: eventScore,
            reasons: [reason],
          });
        }
      }

      // Auth events (credential stuffing / brute force / impossible travel)
      if (ev.event_name === '$sec_auth_event') {
        const outcome = ev.props_str.outcome || '';
        const targetAcct = ev.props_str.target_account_hash || '';
        if (outcome === 'fail') {
          const stuffRule = enabledRules.find((r) => r.rule_type === 'credential_stuffing');
          if (params.ipHash) {
            const winMs = (stuffRule?.window_seconds ?? 300) * 1000;
            const stats = this.pruneAndCount(`stuff:${params.projectId}:${params.ipHash}`, winMs, now, {
              ts: now,
              distinctKey: targetAcct || actor || ev.event_id,
            });
            if (
              stuffRule &&
              stats.count >= stuffRule.threshold_count &&
              stats.distinctCount >= stuffRule.distinct_threshold
            ) {
              eventScore = Math.max(eventScore, stuffRule.score_weight);
              const reason = `撞库特征: ip_hash=${params.ipHash.slice(0, 10)} 失败 ${stats.count} 次覆盖 ${stats.distinctCount} 个账号`;
              reasons.push(reason);
              if (stuffRule.mode === 'enforce' && ACTION_PRECEDENCE[stuffRule.action] > ACTION_PRECEDENCE[highestEnforcedAction]) {
                highestEnforcedAction = stuffRule.action;
                eventAction = stuffRule.action;
              }
              highRiskTriggerEvents.push({
                event_id: ev.event_id,
                rule_id: stuffRule.id,
                rule_type: stuffRule.rule_type,
                action: stuffRule.action,
                dry_run: stuffRule.mode === 'dry_run',
                risk_score: eventScore,
                reasons: [reason],
              });
            }
          }

          const bruteRule = enabledRules.find((r) => r.rule_type === 'account_brute_force');
          if (targetAcct) {
            const winMs = (bruteRule?.window_seconds ?? 600) * 1000;
            const stats = this.pruneAndCount(`brute:${params.projectId}:${targetAcct}`, winMs, now, {
              ts: now,
              distinctKey: params.ipHash || ev.session_id,
            });
            if (bruteRule && stats.count >= bruteRule.threshold_count) {
              eventScore = Math.max(eventScore, bruteRule.score_weight);
              const reason = `单账号爆破: 目标账号在 ${bruteRule.window_seconds}s 内连续失败 ${stats.count} 次`;
              reasons.push(reason);
              if (bruteRule.mode === 'enforce' && ACTION_PRECEDENCE[bruteRule.action] > ACTION_PRECEDENCE[highestEnforcedAction]) {
                highestEnforcedAction = bruteRule.action;
                eventAction = bruteRule.action;
              }
              highRiskTriggerEvents.push({
                event_id: ev.event_id,
                rule_id: bruteRule.id,
                rule_type: bruteRule.rule_type,
                action: bruteRule.action,
                dry_run: bruteRule.mode === 'dry_run',
                risk_score: eventScore,
                reasons: [reason],
              });
            }
          }
        } else if (outcome === 'success' && ev.user_id && params.country && params.country !== 'LOCAL') {
          const travelRule = enabledRules.find((r) => r.rule_type === 'impossible_travel');
          const geoKey = `${params.projectId}:${ev.user_id}`;
          const prev = this.actorLastGeo.get(geoKey);
          const winMs = (travelRule?.window_seconds ?? 1800) * 1000;
          if (prev && now - prev.ts <= winMs && prev.country !== params.country) {
            if (travelRule) {
              eventScore = Math.max(eventScore, travelRule.score_weight);
              const reason = `异地瞬移登录: ${prev.country} -> ${params.country} (${Math.round((now - prev.ts) / 1000)}s)`;
              reasons.push(reason);
              if (travelRule.mode === 'enforce' && ACTION_PRECEDENCE[travelRule.action] > ACTION_PRECEDENCE[highestEnforcedAction]) {
                highestEnforcedAction = travelRule.action;
                eventAction = travelRule.action;
              }
              highRiskTriggerEvents.push({
                event_id: ev.event_id,
                rule_id: travelRule.id,
                rule_type: travelRule.rule_type,
                action: travelRule.action,
                dry_run: travelRule.mode === 'dry_run',
                risk_score: eventScore,
                reasons: [reason],
              });
            }
          }
          this.recordActorGeo(geoKey, { country: params.country, asn: params.asn, ts: now });
        }
      }

      // Write back enriched score/action onto the event before storage
      ev.props_num.risk_score = Math.max(ev.props_num.risk_score ?? 0, Math.min(100, eventScore));
      ev.props_str.sec_action = eventAction;
      if (eventScore > maxScore) maxScore = eventScore;
    }

    if (maxScore === 0 && !forceReplay && highestEnforcedAction === 'allow') {
      return { directive: null, highRiskTriggerEvents };
    }

    const thresholdDecision = decideRiskAction({
      score: maxScore,
      thresholds: config.risk_thresholds,
      hasTrustedEvidence,
      hasExplicitBlockList: policyMatch?.list_type === 'block',
    });

    const finalAction =
      ACTION_PRECEDENCE[highestEnforcedAction] > ACTION_PRECEDENCE[thresholdDecision.action]
        ? highestEnforcedAction
        : thresholdDecision.action;

    const directive: SecurityDirective = {
      risk_score: Math.min(100, Math.round(maxScore)),
      risk_level: thresholdDecision.riskLevel,
      action: finalAction,
      force_replay: forceReplay || maxScore >= (config.risk_thresholds.challenge ?? 60),
      challenge_required: finalAction === 'challenge',
      step_up_required: finalAction === 'step_up',
      reasons: reasons.slice(0, 5),
      ttl_sec: 60,
    };

    return { directive, highRiskTriggerEvents };
  }

  /**
   * Synchronous server-to-server risk evaluation endpoint (`POST /v1/risk/evaluate`).
   * Authenticated via `sk_*` (`server_verified` trust tier).
   */
  async evaluateRiskDecision(params: {
    projectId: string;
    req: SecurityRiskEvaluateRequest;
    remoteIp?: string;
    nowMs?: number;
  }): Promise<SecurityRiskEvaluateResponse & { ip_hash: string; ip_prefix: string }> {
    const now = params.nowMs ?? Date.now();
    const { config, rules, lists } = await this.getProjectSecurityState(params.projectId);
    const rawIp = params.req.ip || params.remoteIp || '';
    const ipHash = rawIp ? this.computeProjectIpHash(params.projectId, rawIp, config.ip_hash_salt_version) : '';
    const ipPrefix = rawIp ? maskIpAddress(rawIp) : '';
    const salt = this.deriveProjectIpSalt(params.projectId, config.ip_hash_salt_version);
    const targetAcctHash = params.req.target_account ? hashTargetAccount(params.req.target_account, salt) : '';
    const actor = params.req.actor_id || params.req.anonymous_id || '';
    const country = (params.req.country || '').toUpperCase();
    const asn = params.req.asn || '';

    const policyMatch = this.matchPolicyList(lists, {
      ip_hash: ipHash,
      ip_prefix: ipPrefix,
      asn,
      actor_id: actor,
    });

    if (policyMatch?.list_type === 'allow') {
      return {
        project_id: params.projectId,
        risk_score: 0,
        risk_level: 'low',
        action: 'allow',
        dry_run_actions: [],
        matched_rules: [],
        policy_match: {
          list_type: 'allow',
          entity_type: policyMatch.entity_type,
          reason: policyMatch.reason || 'Allowlisted entity',
        },
        directive: { risk_score: 0, risk_level: 'low', action: 'allow', ttl_sec: 60 },
        evaluated_at: new Date(now).toISOString(),
        ip_hash: ipHash,
        ip_prefix: ipPrefix,
      };
    }

    let score = 0;
    const matchedRules: SecurityRiskEvaluateResponse['matched_rules'] = [];
    const dryRunActions: SecurityRiskAction[] = [];
    let highestEnforcedAction: SecurityRiskAction = 'allow';

    if (policyMatch?.list_type === 'block') {
      score = 100;
      highestEnforcedAction = 'block';
    } else if (policyMatch?.list_type === 'challenge') {
      score = Math.max(score, 70);
      highestEnforcedAction = 'challenge';
    } else if (policyMatch?.list_type === 'watch') {
      score = Math.max(score, 35);
    }

    const enabledRules = rules.filter((r) => r.enabled);
    const recordHit = (rule: SecurityRiskRuleRecord, reason: string) => {
      score = Math.min(100, Math.max(score, rule.score_weight));
      matchedRules.push({
        rule_id: rule.id,
        rule_type: rule.rule_type,
        name: rule.name,
        mode: rule.mode,
        action: rule.action,
        score_contribution: rule.score_weight,
        reason,
      });
      if (rule.mode === 'dry_run') {
        if (!dryRunActions.includes(rule.action)) dryRunActions.push(rule.action);
      } else if (ACTION_PRECEDENCE[rule.action] > ACTION_PRECEDENCE[highestEnforcedAction]) {
        highestEnforcedAction = rule.action;
      }
    };

    // 1. Credential stuffing & account brute force
    if (
      (params.req.action_type === 'login' || params.req.action_type === 'mfa' || params.req.action_type === 'password_reset') &&
      params.req.outcome === 'fail'
    ) {
      const stuffRule = enabledRules.find((r) => r.rule_type === 'credential_stuffing');
      if (stuffRule && ipHash) {
        const stats = this.pruneAndCount(`stuff:${params.projectId}:${ipHash}`, stuffRule.window_seconds * 1000, now, {
          ts: now,
          distinctKey: targetAcctHash || actor || `${now}`,
        });
        if (stats.count >= stuffRule.threshold_count && stats.distinctCount >= stuffRule.distinct_threshold) {
          recordHit(
            stuffRule,
            `IP 哈希 ${ipHash.slice(0, 10)} 在 ${stuffRule.window_seconds}s 内失败 ${stats.count} 次覆盖 ${stats.distinctCount} 个账号`
          );
        }
      }

      const bruteRule = enabledRules.find((r) => r.rule_type === 'account_brute_force');
      if (bruteRule && targetAcctHash) {
        const stats = this.pruneAndCount(
          `brute:${params.projectId}:${targetAcctHash}`,
          bruteRule.window_seconds * 1000,
          now,
          { ts: now, distinctKey: ipHash || params.req.session_id || `${now}` }
        );
        if (stats.count >= bruteRule.threshold_count) {
          recordHit(bruteRule, `目标账号在 ${bruteRule.window_seconds}s 内连续失败 ${stats.count} 次`);
        }
      }
    }

    // 2. Impossible travel on login/payment/permission_change
    if (actor && country && country !== 'LOCAL') {
      const travelRule = enabledRules.find((r) => r.rule_type === 'impossible_travel');
      const geoKey = `${params.projectId}:${actor}`;
      const prev = this.actorLastGeo.get(geoKey);
      if (
        travelRule &&
        prev &&
        now - prev.ts <= travelRule.window_seconds * 1000 &&
        prev.country !== country
      ) {
        recordHit(
          travelRule,
          `账号 ${actor} 在 ${Math.round((now - prev.ts) / 1000)}s 内跨国家切换 (${prev.country} -> ${country})`
        );
      }
      if (params.req.outcome !== 'fail') {
        this.recordActorGeo(geoKey, { country, asn, ts: now });
      }
    }

    // 3. Headless UI bypass on high-value write actions (including SMS send)
    if (
      params.req.action_type === 'sms_send' ||
      params.req.action_type === 'payment' ||
      params.req.action_type === 'export' ||
      params.req.action_type === 'permission_change' ||
      params.req.action_type === 'api_write'
    ) {
      const bypassRule = enabledRules.find((r) => r.rule_type === 'headless_bypass_ui');
      const sessKey = params.req.session_id ? `${params.projectId}:${params.req.session_id}` : '';
      const hasUi = sessKey ? this.sessionHasUi.has(sessKey) : false;
      if (bypassRule && !hasUi) {
        const stats = this.pruneAndCount(
          `bypass:${params.projectId}:${actor || ipHash || 'anon'}`,
          bypassRule.window_seconds * 1000,
          now,
          { ts: now, distinctKey: params.req.api_route || params.req.action_type }
        );
        if (stats.count >= bypassRule.threshold_count) {
          recordHit(
            bypassRule,
            `敏感写操作 (${params.req.action_type}) 缺乏前端 UI 会话轨迹 (${stats.count} 次)`
          );
        }
      }
    }

    // 4. Data exfil / bulk export bursts
    if (params.req.action_type === 'export') {
      const exfilRule = enabledRules.find((r) => r.rule_type === 'data_exfil_burst');
      if (exfilRule) {
        const stats = this.pruneAndCount(
          `exfil:${params.projectId}:${actor || ipHash || 'anon'}`,
          exfilRule.window_seconds * 1000,
          now,
          { ts: now, distinctKey: `${now}` }
        );
        if (stats.count >= exfilRule.threshold_count) {
          recordHit(
            exfilRule,
            `批量导出频率异常: ${stats.count} 次 / ${exfilRule.window_seconds}s`
          );
        }
      }
    }

    // 5. Sensitive endpoint / SMS bombing abuse check (supports HTTP 200 pre-send evaluation)
    const smsRule = enabledRules.find((r) => r.rule_type === 'sensitive_endpoint_abuse');
    if (
      smsRule &&
      (params.req.action_type === 'sms_send' ||
        (params.req.api_route &&
          matchesEndpointPattern(params.req.api_route, smsRule.filter_json?.endpoint_patterns)))
    ) {
      const route = params.req.api_route || '/v1/user/sms';
      const winMs = smsRule.window_seconds * 1000;
      const sourceKey = ipHash || ipPrefix || asn || actor || 'anon';
      const distinctTarget = targetAcctHash || actor || params.req.session_id || `${now}`;
      const stats = this.pruneAndCount(
        `eval_sms:${params.projectId}:${sourceKey}:${route}`,
        winMs,
        now,
        { ts: now, distinctKey: distinctTarget }
      );
      if (stats.count >= smsRule.threshold_count && stats.distinctCount >= smsRule.distinct_threshold) {
        recordHit(
          smsRule,
          `来源 ${sourceKey.slice(0, 12)} 在 ${smsRule.window_seconds}s 内调用 ${route} 达 ${stats.count} 次（涉及 ${stats.distinctCount} 个不同目标）`
        );
      }
      if (targetAcctHash) {
        const targetStats = this.pruneAndCount(
          `eval_sms_target:${params.projectId}:${targetAcctHash}`,
          winMs,
          now,
          { ts: now, distinctKey: sourceKey }
        );
        if (targetStats.count >= Math.max(3, smsRule.threshold_count)) {
          recordHit(
            smsRule,
            `同一目标手机号/账号在 ${smsRule.window_seconds}s 内被高频触发发码 ${targetStats.count} 次（疑似短信轰炸）`
          );
        }
      }
    }

    // Compute final action honoring dry_run vs enforce
    const hasEnforcedHit =
      policyMatch?.list_type === 'block' ||
      policyMatch?.list_type === 'challenge' ||
      matchedRules.some((r) => r.mode === 'enforce');

    const thresholdDecision = decideRiskAction({
      score,
      thresholds: config.risk_thresholds,
      hasTrustedEvidence: true,
      hasExplicitBlockList: policyMatch?.list_type === 'block',
    });

    const effectiveAction: SecurityRiskAction = hasEnforcedHit
      ? ACTION_PRECEDENCE[highestEnforcedAction] > ACTION_PRECEDENCE[thresholdDecision.action]
        ? highestEnforcedAction
        : thresholdDecision.action
      : score >= (config.risk_thresholds.observe ?? DEFAULT_RISK_THRESHOLDS.observe)
        ? 'observe'
        : 'allow';

    const directive: SecurityDirective = {
      risk_score: Math.min(100, Math.round(score)),
      risk_level: thresholdDecision.riskLevel,
      action: effectiveAction,
      force_replay: config.replay_on_security && score >= (config.risk_thresholds.observe ?? 30),
      challenge_required: effectiveAction === 'challenge',
      step_up_required: effectiveAction === 'step_up',
      reasons: matchedRules.map((m) => m.reason).slice(0, 5),
      ttl_sec: 60,
    };

    return {
      project_id: params.projectId,
      risk_score: Math.min(100, Math.round(score)),
      risk_level: thresholdDecision.riskLevel,
      action: effectiveAction,
      dry_run_actions: dryRunActions,
      matched_rules: matchedRules,
      ...(policyMatch
        ? {
            policy_match: {
              list_type: policyMatch.list_type,
              entity_type: policyMatch.entity_type,
              reason: policyMatch.reason,
            },
          }
        : {}),
      directive,
      evaluated_at: new Date(now).toISOString(),
      ip_hash: ipHash,
      ip_prefix: ipPrefix,
    };
  }

  /**
   * Delivers a SOAR / WAF / Business-side enforcement webhook with SSRF validation.
   */
  async deliverSoarWebhook(
    webhookUrl: string,
    payload: Record<string, unknown>
  ): Promise<{ delivered: boolean; error: string }> {
    const trimmed = (webhookUrl || '').trim();
    if (!trimmed) return { delivered: false, error: '' };
    if (!isValidWebhookUrl(trimmed)) {
      return { delivered: false, error: 'Blocked unsafe SOAR webhook URL' };
    }
    try {
      const res = await this.fetchFn(trimmed, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'prooftrace_security',
          ...payload,
          dispatched_at: new Date().toISOString(),
        }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        return { delivered: false, error: `HTTP ${res.status}` };
      }
      return { delivered: true, error: '' };
    } catch (err) {
      return { delivered: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
