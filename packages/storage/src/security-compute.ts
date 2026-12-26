import crypto from 'node:crypto';
import {
  DEFAULT_RISK_THRESHOLDS,
  SECURITY_SEVERITY_RANK,
  classifySecurityCategory,
  computeReplaySeekOffsetMs,
  computeSecurityFingerprint,
  defaultSecuritySeverity,
  isHostAllowed,
  isSecuritySeverity,
  isSecurityTrustTier,
  normalizeSecurityHost,
  truncateString,
  type AutomationClusterIntent,
  type ErrorIssueSparklinePoint,
  type NormalizedEvent,
  type ProjectSecurityConfig,
  type SecurityActorRiskProfile,
  type SecurityAutomationCluster,
  type SecurityAutomationClustersReport,
  type SecurityCategory,
  type SecurityIncidentDetail,
  type SecurityIncidentListResult,
  type SecurityIncidentRecord,
  type SecurityIncidentSampleEvent,
  type SecurityIncidentStatus,
  type SecurityIncidentSummary,
  type SecurityObservedHostRow,
  type SecurityPolicyListEntry,
  type SecurityPostureReport,
  type SecurityRiskAction,
  type SecurityRiskyEntityRow,
  type SecuritySeverity,
  type SecurityTrustTier,
} from '@prooftrace/protocol';
import { buildBreakdownItems } from './stability-compute.js';
import type {
  SecurityIncidentAggregateRow,
  SecurityIncidentQueryFilter,
  SecurityIncidentUpsertInput,
} from './interfaces.js';

export interface SecurityEventRow {
  event_id: string;
  event_time: string;
  event_time_ms: number;
  client_ts: number;
  event_type: string;
  event_name: string;
  session_id: string;
  tab_id: string;
  resolved_actor_id: string;
  url: string;
  url_path: string;
  country: string;
  device_type: string;
  browser_name: string;
  release_version: string;
  http_status: number;
  props_str: Record<string, string>;
  props_num: Record<string, number>;
}

/**
 * Computes a privacy-preserving per-project rotating-salt IP hash (never stores raw IP).
 */
export function computeSaltedIpHash(rawIp: string, salt: string): string {
  const cleaned = (rawIp || '').split(',')[0].trim();
  if (!cleaned) return '';
  return crypto
    .createHmac('sha256', salt || 'prooftrace-default-ip-salt')
    .update(cleaned)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Computes a one-way salted hash for a target login account identifier (e.g. email/username)
 * so credential-stuffing correlation never stores raw PII usernames in analytics tables.
 */
export function hashTargetAccount(rawAccount: string, salt: string): string {
  const cleaned = (rawAccount || '').trim().toLowerCase();
  if (!cleaned) return '';
  return crypto
    .createHmac('sha256', salt || 'prooftrace-default-account-salt')
    .update(cleaned)
    .digest('hex')
    .slice(0, 24);
}

/**
 * Verifies an HMAC-SHA256 edge header signature emitted by Cloudflare Edge Worker so
 * spoofed `x-pt-edge-*` headers sent directly to origin are rejected.
 */
export function verifyEdgeSecuritySignature(params: {
  getHeader: (name: string) => string | undefined | null;
  secret: string;
  maxSkewSec?: number;
  nowMs?: number;
}): {
  verified: boolean;
  clientIp: string;
  asn: string;
  asOrg: string;
  botScore: number | null;
  threatScore: number | null;
  ja4: string;
  colo: string;
  provider: string;
} {
  const empty = {
    verified: false,
    clientIp: '',
    asn: '',
    asOrg: '',
    botScore: null,
    threatScore: null,
    ja4: '',
    colo: '',
    provider: '',
  };
  const secret = (params.secret || '').trim();
  if (!secret) return empty;

  const sig = (params.getHeader('x-prooftrace-edge-sig') || '').trim();
  const tsStr = (params.getHeader('x-prooftrace-edge-ts') || '').trim();
  if (!sig || !tsStr) return empty;

  const tsSec = Number(tsStr);
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const maxSkew = params.maxSkewSec ?? 300;
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > maxSkew) {
    return empty;
  }

  const asn = (params.getHeader('x-pt-edge-asn') || '').trim();
  const asOrg = (params.getHeader('x-pt-edge-as-org') || '').trim();
  const botScoreRaw = (params.getHeader('x-pt-edge-bot-score') || '').trim();
  const threatScoreRaw = (params.getHeader('x-pt-edge-threat-score') || '').trim();
  const ja4 = (params.getHeader('x-pt-edge-ja4') || '').trim();
  const colo = (params.getHeader('x-prooftrace-edge-colo') || '').trim();
  const provider = (params.getHeader('x-prooftrace-edge-provider') || '').trim();
  const clientIp = (
    params.getHeader('x-real-ip') ||
    params.getHeader('cf-connecting-ip') ||
    params.getHeader('eo-connecting-ip') ||
    ''
  )
    .split(',')[0]
    .trim();

  const payload = [tsStr, clientIp, asn, asOrg, botScoreRaw, threatScoreRaw, ja4, colo].join('|');
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');

  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return empty;
  }

  const botScore = botScoreRaw !== '' && Number.isFinite(Number(botScoreRaw)) ? Number(botScoreRaw) : null;
  const threatScore =
    threatScoreRaw !== '' && Number.isFinite(Number(threatScoreRaw)) ? Number(threatScoreRaw) : null;

  return {
    verified: true,
    clientIp,
    asn,
    asOrg,
    botScore,
    threatScore,
    ja4,
    colo,
    provider,
  };
}

export function buildDefaultProjectSecurityConfig(projectId: string): ProjectSecurityConfig {
  return {
    project_id: projectId,
    enabled: true,
    collect_csp: true,
    collect_dom_tamper: true,
    collect_sri: true,
    collect_phishing: true,
    collect_exfil: true,
    collect_bot_signals: true,
    replay_on_security: true,
    replay_min_severity: 'high',
    allowed_hosts: [],
    allowed_script_domains: [],
    allowed_connect_domains: [],
    allowed_frame_ancestors: [],
    sensitive_routes: ['/checkout', '/billing', '/settings', '/admin', '/account'],
    risk_thresholds: { ...DEFAULT_RISK_THRESHOLDS },
    soar_webhook_url: '',
    ip_hash_salt_version: 1,
    has_server_secret_key: false,
    server_secret_key_prefix: '',
    updated_at: new Date().toISOString(),
  };
}

export function extractSecurityFieldsFromRow(row: {
  event_name: string;
  url_path: string;
  props_str: Record<string, string>;
  props_num: Record<string, number>;
}): {
  fingerprint: string;
  category: SecurityCategory;
  severity: SecuritySeverity;
  trustTier: SecurityTrustTier;
  action: SecurityRiskAction;
  riskScore: number;
  targetHost: string;
  apiRoute: string;
  ipHash: string;
  ipPrefix: string;
  asn: string;
  title: string;
} {
  const ps = row.props_str || {};
  const pn = row.props_num || {};
  const category = (ps.sec_category || classifySecurityCategory(row.event_name)) as SecurityCategory;
  const severity: SecuritySeverity = isSecuritySeverity(ps.sec_severity)
    ? ps.sec_severity
    : defaultSecuritySeverity(row.event_name);
  const trustTier: SecurityTrustTier = isSecurityTrustTier(ps.sec_trust_tier)
    ? ps.sec_trust_tier
    : 'client_advisory';
  const rawAction = ps.sec_action;
  const action: SecurityRiskAction =
    rawAction === 'allow' ||
    rawAction === 'observe' ||
    rawAction === 'challenge' ||
    rawAction === 'step_up' ||
    rawAction === 'rate_limit' ||
    rawAction === 'block'
      ? rawAction
      : 'observe';
  const riskScore = Math.max(0, Math.min(100, Number(pn.risk_score ?? 0) || 0));
  const targetHost = normalizeSecurityHost(
    ps.sec_target_host || ps.blocked_host || ps.target_host || ps.resource_host || ps.observed_host || ''
  );
  const apiRoute = ps.api_route || ps.api_path || '';
  const fingerprint =
    ps.sec_fingerprint ||
    computeSecurityFingerprint({
      eventName: row.event_name,
      category,
      targetHost,
      directive: ps.effective_directive || ps.violated_directive,
      apiRoute,
      anomalyKind: ps.anomaly_kind || ps.tamper_kind || ps.auth_action || ps.abuse_kind,
      urlPath: row.url_path,
    });

  const detailHint =
    ps.sec_title ||
    ps.sec_summary ||
    (targetHost ? `${row.event_name} -> ${targetHost}` : '') ||
    (apiRoute ? `${row.event_name} on ${apiRoute}` : '') ||
    `${row.event_name} (${row.url_path || '/'})`;

  return {
    fingerprint,
    category,
    severity,
    trustTier,
    action,
    riskScore,
    targetHost,
    apiRoute,
    ipHash: ps.ip_hash || '',
    ipPrefix: ps.ip_prefix || '',
    asn: ps.asn || '',
    title: truncateString(detailHint, 256),
  };
}

/**
 * Extracts deduplicated control-plane `security_incidents` upsert items from normalized events.
 */
export function extractSecurityIncidentUpsertsFromEvents(
  events: NormalizedEvent[]
): SecurityIncidentUpsertInput[] {
  const byKey = new Map<string, SecurityIncidentUpsertInput>();
  for (const ev of events) {
    if (ev.event_type !== '$security') continue;
    const f = extractSecurityFieldsFromRow(ev);
    const key = `${ev.project_id}\0${f.fingerprint}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        project_id: ev.project_id,
        fingerprint: f.fingerprint,
        title: f.title,
        category: f.category,
        event_name: ev.event_name,
        severity: f.severity,
        trust_tier: f.trustTier,
        max_risk_score: f.riskScore,
        target_host: f.targetHost,
        api_route: f.apiRoute,
        event_time: ev.event_time,
        session_id: ev.session_id || '',
        event_id: ev.event_id || '',
      });
    } else {
      if (SECURITY_SEVERITY_RANK[f.severity] > SECURITY_SEVERITY_RANK[existing.severity]) {
        existing.severity = f.severity;
      }
      if (f.riskScore > existing.max_risk_score) {
        existing.max_risk_score = f.riskScore;
      }
      if (ev.event_time > existing.event_time) {
        existing.event_time = ev.event_time;
        existing.session_id = ev.session_id || existing.session_id;
        existing.event_id = ev.event_id || existing.event_id;
      }
      if (f.trustTier === 'server_verified') {
        existing.trust_tier = 'server_verified';
      } else if (f.trustTier === 'edge_observed' && existing.trust_tier === 'client_advisory') {
        existing.trust_tier = 'edge_observed';
      }
    }
  }
  return Array.from(byKey.values());
}

export function buildMergedSecurityIncidentSummary(
  projectId: string,
  agg: SecurityIncidentAggregateRow,
  meta?: SecurityIncidentRecord | null
): SecurityIncidentSummary {
  const nowIso = new Date().toISOString();
  const base: SecurityIncidentRecord = meta ?? {
    project_id: projectId,
    fingerprint: agg.fingerprint,
    title: agg.sample_title || agg.event_name || agg.fingerprint,
    category: agg.category,
    event_name: agg.event_name,
    severity: agg.severity,
    trust_tier: agg.trust_tier,
    status: 'open',
    max_risk_score: agg.max_risk_score,
    target_host: agg.target_host,
    api_route: agg.api_route,
    assignee_user_id: '',
    assignee_name: '',
    first_seen_at: agg.first_seen_at || nowIso,
    last_seen_at: agg.last_seen_at || nowIso,
    sample_session_id: agg.sample_session_id || '',
    sample_event_id: agg.sample_event_id || '',
    note: '',
    updated_at: agg.last_seen_at || nowIso,
  };

  const mergedSeverity =
    SECURITY_SEVERITY_RANK[agg.severity] > SECURITY_SEVERITY_RANK[base.severity]
      ? agg.severity
      : base.severity;

  return {
    ...base,
    severity: meta ? base.severity : mergedSeverity,
    max_risk_score: Math.max(base.max_risk_score || 0, agg.max_risk_score || 0),
    first_seen_at:
      base.first_seen_at && agg.first_seen_at && agg.first_seen_at < base.first_seen_at
        ? agg.first_seen_at
        : base.first_seen_at || agg.first_seen_at,
    last_seen_at:
      agg.last_seen_at && (!base.last_seen_at || agg.last_seen_at > base.last_seen_at)
        ? agg.last_seen_at
        : base.last_seen_at || agg.last_seen_at,
    sample_session_id: agg.sample_session_id || base.sample_session_id,
    sample_event_id: agg.sample_event_id || base.sample_event_id,
    occurrences: agg.occurrences,
    affected_actors: agg.affected_actors,
    affected_sessions: agg.affected_sessions,
    unique_ip_hashes: agg.unique_ip_hashes,
    blocked_count: agg.blocked_count,
    challenged_count: agg.challenged_count,
    top_countries: agg.top_countries,
    top_routes: agg.top_routes,
    sparkline: agg.sparkline,
  };
}

export function mergeSecurityIncidentsList(
  filter: SecurityIncidentQueryFilter,
  aggregates: SecurityIncidentAggregateRow[],
  metaRows: SecurityIncidentRecord[]
): SecurityIncidentListResult {
  const metaByFp = new Map<string, SecurityIncidentRecord>();
  for (const m of metaRows) metaByFp.set(m.fingerprint, m);

  const q = (filter.query || '').trim().toLowerCase();
  const mergedAll: SecurityIncidentSummary[] = [];

  for (const agg of aggregates) {
    const item = buildMergedSecurityIncidentSummary(filter.projectId, agg, metaByFp.get(agg.fingerprint));
    if (filter.category && item.category !== filter.category) continue;
    if (filter.trustTier && item.trust_tier !== filter.trustTier) continue;
    if (q) {
      const hay = `${item.title} ${item.fingerprint} ${item.event_name} ${item.target_host} ${item.api_route}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    mergedAll.push(item);
  }

  const counts_by_status: Record<SecurityIncidentStatus, number> = {
    open: 0,
    investigating: 0,
    confirmed: 0,
    false_positive: 0,
    mitigated: 0,
  };
  const counts_by_severity: Record<SecuritySeverity, number> = {
    low: 0,
    medium: 0,
    high: 0,
    critical: 0,
  };
  for (const it of mergedAll) {
    counts_by_status[it.status] = (counts_by_status[it.status] ?? 0) + 1;
    counts_by_severity[it.severity] = (counts_by_severity[it.severity] ?? 0) + 1;
  }

  let filtered = mergedAll;
  if (filter.status && filter.status !== 'all') {
    filtered =
      filter.status === 'open'
        ? filtered.filter((i) => i.status === 'open' || i.status === 'investigating' || i.status === 'confirmed')
        : filtered.filter((i) => i.status === filter.status);
  }
  if (filter.severity) {
    filtered = filtered.filter((i) => i.severity === filter.severity);
  }

  const sortBy = filter.sortBy ?? 'last_seen';
  filtered.sort((a, b) => {
    if (sortBy === 'occurrences') return b.occurrences - a.occurrences || b.last_seen_at.localeCompare(a.last_seen_at);
    if (sortBy === 'max_risk_score') {
      return (
        b.max_risk_score - a.max_risk_score ||
        SECURITY_SEVERITY_RANK[b.severity] - SECURITY_SEVERITY_RANK[a.severity] ||
        b.last_seen_at.localeCompare(a.last_seen_at)
      );
    }
    if (sortBy === 'affected_actors') {
      return b.affected_actors - a.affected_actors || b.occurrences - a.occurrences;
    }
    return b.last_seen_at.localeCompare(a.last_seen_at);
  });

  const offset = Math.max(0, filter.offset ?? 0);
  const limit = Math.max(1, Math.min(100, filter.limit ?? 30));
  const items = filtered.slice(offset, offset + limit);

  return {
    project_id: filter.projectId,
    from_ts_ms: filter.fromTsMs,
    to_ts_ms: filter.toTsMs,
    items,
    total: filtered.length,
    counts_by_status,
    counts_by_severity,
    has_more: offset + items.length < filtered.length,
  };
}

function toHourBucketIso(tsMs: number): string {
  const d = new Date(tsMs);
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString();
}

export function computeSecurityPostureFromRows(params: {
  projectId: string;
  fromTsMs: number;
  toTsMs: number;
  rows: SecurityEventRow[];
  allowedDomains?: string[];
}): SecurityPostureReport {
  const { projectId, fromTsMs, toTsMs, rows, allowedDomains = [] } = params;
  let criticalCount = 0;
  let highCount = 0;
  let mediumCount = 0;
  let lowCount = 0;
  let blockedCount = 0;
  let challengedCount = 0;

  const uniqueActors = new Set<string>();
  const uniqueIpHashes = new Set<string>();
  const tsBuckets = new Map<string, { total: number; high: number; actioned: number }>();
  const categoryAcc = new Map<SecurityCategory, { count: number; high: number; actors: Set<string> }>();
  const trustCounts = new Map<string, number>();

  interface HostAcc {
    host: string;
    channels: Set<string>;
    occurrences: number;
    sessions: Set<string>;
    actors: Set<string>;
    lastSeenAt: string;
  }
  const hostMap = new Map<string, HostAcc>();

  interface EntityAcc {
    id: string;
    type: 'actor' | 'ip_hash';
    occurrences: number;
    highCount: number;
    maxRisk: number;
    categories: Set<string>;
    countries: Set<string>;
    lastSeenAt: string;
    sampleSessionId: string;
  }
  const actorMap = new Map<string, EntityAcc>();
  const ipMap = new Map<string, EntityAcc>();

  const updateEntity = (
    map: Map<string, EntityAcc>,
    id: string,
    type: 'actor' | 'ip_hash',
    severity: SecuritySeverity,
    riskScore: number,
    category: string,
    country: string,
    eventTime: string,
    sessionId: string
  ) => {
    if (!id) return;
    let acc = map.get(id);
    if (!acc) {
      acc = {
        id,
        type,
        occurrences: 0,
        highCount: 0,
        maxRisk: 0,
        categories: new Set(),
        countries: new Set(),
        lastSeenAt: eventTime,
        sampleSessionId: sessionId,
      };
      map.set(id, acc);
    }
    acc.occurrences++;
    if (severity === 'high' || severity === 'critical') acc.highCount++;
    if (riskScore > acc.maxRisk) acc.maxRisk = riskScore;
    acc.categories.add(category);
    if (country) acc.countries.add(country);
    if (eventTime >= acc.lastSeenAt) {
      acc.lastSeenAt = eventTime;
      if (sessionId) acc.sampleSessionId = sessionId;
    }
  };

  for (const row of rows) {
    const f = extractSecurityFieldsFromRow(row);
    if (f.severity === 'critical') criticalCount++;
    else if (f.severity === 'high') highCount++;
    else if (f.severity === 'medium') mediumCount++;
    else lowCount++;

    if (f.action === 'block' || f.action === 'rate_limit') blockedCount++;
    else if (f.action === 'challenge' || f.action === 'step_up') challengedCount++;

    if (row.resolved_actor_id) uniqueActors.add(row.resolved_actor_id);
    if (f.ipHash) uniqueIpHashes.add(f.ipHash);

    const bucket = toHourBucketIso(row.event_time_ms);
    const b = tsBuckets.get(bucket) ?? { total: 0, high: 0, actioned: 0 };
    b.total++;
    if (f.severity === 'high' || f.severity === 'critical') b.high++;
    if (
      f.action === 'block' ||
      f.action === 'rate_limit' ||
      f.action === 'challenge' ||
      f.action === 'step_up'
    ) {
      b.actioned++;
    }
    tsBuckets.set(bucket, b);

    const c = categoryAcc.get(f.category) ?? { count: 0, high: 0, actors: new Set<string>() };
    c.count++;
    if (f.severity === 'high' || f.severity === 'critical') c.high++;
    if (row.resolved_actor_id) c.actors.add(row.resolved_actor_id);
    categoryAcc.set(f.category, c);

    trustCounts.set(f.trustTier, (trustCounts.get(f.trustTier) ?? 0) + 1);

    if (f.targetHost) {
      const h = hostMap.get(f.targetHost) ?? {
        host: f.targetHost,
        channels: new Set<string>(),
        occurrences: 0,
        sessions: new Set<string>(),
        actors: new Set<string>(),
        lastSeenAt: row.event_time,
      };
      h.occurrences++;
      h.channels.add(row.props_str.exfil_channel || row.props_str.tamper_kind || row.props_str.effective_directive || row.event_name);
      if (row.session_id) h.sessions.add(row.session_id);
      if (row.resolved_actor_id) h.actors.add(row.resolved_actor_id);
      if (row.event_time > h.lastSeenAt) h.lastSeenAt = row.event_time;
      hostMap.set(f.targetHost, h);
    }

    updateEntity(
      actorMap,
      row.resolved_actor_id,
      'actor',
      f.severity,
      f.riskScore,
      f.category,
      row.country,
      row.event_time,
      row.session_id
    );
    updateEntity(
      ipMap,
      f.ipHash,
      'ip_hash',
      f.severity,
      f.riskScore,
      f.category,
      row.country,
      row.event_time,
      row.session_id
    );
  }

  const mapEntityRows = (map: Map<string, EntityAcc>): SecurityRiskyEntityRow[] =>
    Array.from(map.values())
      .sort(
        (a, b) =>
          b.maxRisk - a.maxRisk ||
          b.highCount - a.highCount ||
          b.occurrences - a.occurrences
      )
      .slice(0, 12)
      .map((e) => ({
        entity_id: e.id,
        entity_type: e.type,
        occurrences: e.occurrences,
        high_severity_count: e.highCount,
        max_risk_score: e.maxRisk,
        categories: Array.from(e.categories).slice(0, 4),
        countries: Array.from(e.countries).slice(0, 4),
        last_seen_at: e.lastSeenAt,
        sample_session_id: e.sampleSessionId,
      }));

  const observed_hosts: SecurityObservedHostRow[] = Array.from(hostMap.values())
    .sort((a, b) => b.occurrences - a.occurrences || b.actors.size - a.actors.size)
    .slice(0, 25)
    .map((h) => ({
      host: h.host,
      channels: Array.from(h.channels).slice(0, 4),
      occurrences: h.occurrences,
      affected_sessions: h.sessions.size,
      affected_actors: h.actors.size,
      is_allowed: isHostAllowed(h.host, allowedDomains),
      last_seen_at: h.lastSeenAt,
    }));

  return {
    project_id: projectId,
    from_ts_ms: fromTsMs,
    to_ts_ms: toTsMs,
    total_events: rows.length,
    critical_count: criticalCount,
    high_count: highCount,
    medium_count: mediumCount,
    low_count: lowCount,
    blocked_count: blockedCount,
    challenged_count: challengedCount,
    unique_actors: uniqueActors.size,
    unique_ip_hashes: uniqueIpHashes.size,
    timeseries: Array.from(tsBuckets.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([bucket, v]) => ({
        bucket,
        total: v.total,
        high_or_critical: v.high,
        blocked_or_challenged: v.actioned,
      })),
    by_category: Array.from(categoryAcc.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .map(([category, v]) => ({
        category,
        count: v.count,
        high_or_critical: v.high,
        affected_actors: v.actors.size,
      })),
    by_trust_tier: buildBreakdownItems(trustCounts, rows.length, 4),
    observed_hosts,
    top_risky_actors: mapEntityRows(actorMap),
    top_risky_ips: mapEntityRows(ipMap),
  };
}

export function computeSecurityIncidentAggregatesFromRows(
  rows: SecurityEventRow[]
): SecurityIncidentAggregateRow[] {
  interface Acc {
    fingerprint: string;
    category: SecurityCategory;
    event_name: string;
    severity: SecuritySeverity;
    trust_tier: SecurityTrustTier;
    max_risk_score: number;
    target_host: string;
    api_route: string;
    occurrences: number;
    actors: Set<string>;
    sessions: Set<string>;
    ipHashes: Set<string>;
    blockedCount: number;
    challengedCount: number;
    firstSeenAt: string;
    lastSeenAt: string;
    sampleTitle: string;
    sampleSessionId: string;
    sampleEventId: string;
    countries: Map<string, number>;
    routes: Map<string, number>;
    sparkline: Map<string, number>;
  }

  const byFp = new Map<string, Acc>();
  for (const row of rows) {
    const f = extractSecurityFieldsFromRow(row);
    let acc = byFp.get(f.fingerprint);
    if (!acc) {
      acc = {
        fingerprint: f.fingerprint,
        category: f.category,
        event_name: row.event_name,
        severity: f.severity,
        trust_tier: f.trustTier,
        max_risk_score: f.riskScore,
        target_host: f.targetHost,
        api_route: f.apiRoute,
        occurrences: 0,
        actors: new Set(),
        sessions: new Set(),
        ipHashes: new Set(),
        blockedCount: 0,
        challengedCount: 0,
        firstSeenAt: row.event_time,
        lastSeenAt: row.event_time,
        sampleTitle: f.title,
        sampleSessionId: row.session_id,
        sampleEventId: row.event_id,
        countries: new Map(),
        routes: new Map(),
        sparkline: new Map(),
      };
      byFp.set(f.fingerprint, acc);
    }

    acc.occurrences++;
    if (SECURITY_SEVERITY_RANK[f.severity] > SECURITY_SEVERITY_RANK[acc.severity]) {
      acc.severity = f.severity;
    }
    if (f.trustTier === 'server_verified') acc.trust_tier = 'server_verified';
    else if (f.trustTier === 'edge_observed' && acc.trust_tier === 'client_advisory') {
      acc.trust_tier = 'edge_observed';
    }
    if (f.riskScore > acc.max_risk_score) acc.max_risk_score = f.riskScore;
    if (row.resolved_actor_id) acc.actors.add(row.resolved_actor_id);
    if (row.session_id) acc.sessions.add(row.session_id);
    if (f.ipHash) acc.ipHashes.add(f.ipHash);
    if (f.action === 'block' || f.action === 'rate_limit') acc.blockedCount++;
    else if (f.action === 'challenge' || f.action === 'step_up') acc.challengedCount++;

    if (row.event_time < acc.firstSeenAt) acc.firstSeenAt = row.event_time;
    if (row.event_time >= acc.lastSeenAt) {
      acc.lastSeenAt = row.event_time;
      acc.sampleSessionId = row.session_id || acc.sampleSessionId;
      acc.sampleEventId = row.event_id || acc.sampleEventId;
      if (f.title) acc.sampleTitle = f.title;
    }
    if (row.country) acc.countries.set(row.country, (acc.countries.get(row.country) ?? 0) + 1);
    const routeKey = f.apiRoute || row.url_path;
    if (routeKey) acc.routes.set(routeKey, (acc.routes.get(routeKey) ?? 0) + 1);

    const bucket = toHourBucketIso(row.event_time_ms);
    acc.sparkline.set(bucket, (acc.sparkline.get(bucket) ?? 0) + 1);
  }

  return Array.from(byFp.values()).map((acc) => {
    const sparkline: ErrorIssueSparklinePoint[] = Array.from(acc.sparkline.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-24)
      .map(([bucket, count]) => ({ bucket, count }));
    return {
      fingerprint: acc.fingerprint,
      category: acc.category,
      event_name: acc.event_name,
      severity: acc.severity,
      trust_tier: acc.trust_tier,
      max_risk_score: acc.max_risk_score,
      target_host: acc.target_host,
      api_route: acc.api_route,
      occurrences: acc.occurrences,
      affected_actors: acc.actors.size,
      affected_sessions: acc.sessions.size,
      unique_ip_hashes: acc.ipHashes.size,
      blocked_count: acc.blockedCount,
      challenged_count: acc.challengedCount,
      first_seen_at: acc.firstSeenAt,
      last_seen_at: acc.lastSeenAt,
      sample_title: acc.sampleTitle,
      sample_session_id: acc.sampleSessionId,
      sample_event_id: acc.sampleEventId,
      top_countries: Array.from(acc.countries.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([k]) => k),
      top_routes: Array.from(acc.routes.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([k]) => k),
      sparkline,
    };
  });
}

export function buildSecuritySampleEvent(
  row: SecurityEventRow,
  replayStartTs: number
): SecurityIncidentSampleEvent {
  const f = extractSecurityFieldsFromRow(row);
  const seekOffsetMs = computeReplaySeekOffsetMs({
    targetEventClientTs: row.client_ts,
    replayStartClientTs: replayStartTs,
  });
  return {
    event_id: row.event_id,
    event_time: row.event_time,
    event_name: row.event_name,
    category: f.category,
    severity: f.severity,
    trust_tier: f.trustTier,
    risk_score: f.riskScore,
    action: f.action,
    session_id: row.session_id,
    tab_id: row.tab_id,
    resolved_actor_id: row.resolved_actor_id,
    url: row.url,
    url_path: row.url_path,
    target_host: f.targetHost,
    api_route: f.apiRoute,
    country: row.country,
    ip_hash: f.ipHash,
    ip_prefix: f.ipPrefix,
    asn: f.asn,
    device_type: row.device_type,
    browser_name: row.browser_name,
    release_version: row.release_version,
    detail_props: row.props_str,
    seek_replay_offset_ms: seekOffsetMs,
    has_replay: seekOffsetMs >= 0,
  };
}

export function computeSecurityIncidentDetailFromRows(params: {
  rows: SecurityEventRow[];
  replayStartMap: Map<string, number>;
  sampleLimit: number;
}): {
  aggregate: SecurityIncidentAggregateRow | null;
  timeseries: SecurityIncidentDetail['timeseries'];
  breakdowns: SecurityIncidentDetail['breakdowns'];
  samples: SecurityIncidentSampleEvent[];
} {
  const { rows, replayStartMap, sampleLimit } = params;
  if (rows.length === 0) {
    return {
      aggregate: null,
      timeseries: [],
      breakdowns: { country: [], trust_tier: [], target_host: [], api_route: [], action: [] },
      samples: [],
    };
  }
  const aggs = computeSecurityIncidentAggregatesFromRows(rows);
  const aggregate = aggs[0] ?? null;

  const tsMap = new Map<string, { count: number; actors: Set<string>; maxRisk: number }>();
  const countries = new Map<string, number>();
  const trustTiers = new Map<string, number>();
  const targetHosts = new Map<string, number>();
  const apiRoutes = new Map<string, number>();
  const actions = new Map<string, number>();

  for (const r of rows) {
    const f = extractSecurityFieldsFromRow(r);
    const bKey = toHourBucketIso(r.event_time_ms);
    const b = tsMap.get(bKey) ?? { count: 0, actors: new Set(), maxRisk: 0 };
    b.count++;
    if (r.resolved_actor_id) b.actors.add(r.resolved_actor_id);
    if (f.riskScore > b.maxRisk) b.maxRisk = f.riskScore;
    tsMap.set(bKey, b);

    countries.set(r.country || 'UNKNOWN', (countries.get(r.country || 'UNKNOWN') ?? 0) + 1);
    trustTiers.set(f.trustTier, (trustTiers.get(f.trustTier) ?? 0) + 1);
    if (f.targetHost) targetHosts.set(f.targetHost, (targetHosts.get(f.targetHost) ?? 0) + 1);
    const route = f.apiRoute || r.url_path;
    if (route) apiRoutes.set(route, (apiRoutes.get(route) ?? 0) + 1);
    actions.set(f.action, (actions.get(f.action) ?? 0) + 1);
  }

  const sortedRecent = [...rows]
    .sort((a, b) => b.event_time_ms - a.event_time_ms)
    .slice(0, Math.max(1, Math.min(50, sampleLimit)));

  const samples = sortedRecent.map((r) => {
    const startTs = replayStartMap.get(`${r.session_id}\0${r.tab_id}`) ?? 0;
    return buildSecuritySampleEvent(r, startTs);
  });

  return {
    aggregate,
    timeseries: Array.from(tsMap.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([bucket, v]) => ({
        bucket,
        count: v.count,
        affected_actors: v.actors.size,
        max_risk_score: v.maxRisk,
      })),
    breakdowns: {
      country: buildBreakdownItems(countries, rows.length, 8),
      trust_tier: buildBreakdownItems(trustTiers, rows.length, 4),
      target_host: buildBreakdownItems(targetHosts, rows.length, 8),
      api_route: buildBreakdownItems(apiRoutes, rows.length, 8),
      action: buildBreakdownItems(actions, rows.length, 6),
    },
    samples,
  };
}

export function computeActorRiskProfileFromRows(params: {
  projectId: string;
  actorId: string;
  fromTsMs: number;
  toTsMs: number;
  securityRows: SecurityEventRow[];
  api4xx401403Count: number;
  replayStartMap: Map<string, number>;
  policyMatches: SecurityPolicyListEntry[];
}): SecurityActorRiskProfile {
  const {
    projectId,
    actorId,
    fromTsMs,
    toTsMs,
    securityRows,
    api4xx401403Count,
    replayStartMap,
    policyMatches,
  } = params;

  const ipHashes = new Set<string>();
  const countries = new Set<string>();
  const categories = new Set<string>();
  const replaySessions = new Set<string>();
  let authFailures = 0;
  let maxScore = 0;

  for (const r of securityRows) {
    const f = extractSecurityFieldsFromRow(r);
    if (f.ipHash) ipHashes.add(f.ipHash);
    if (r.country) countries.add(r.country);
    categories.add(f.category);
    if (r.event_name === '$sec_auth_event' && r.props_str.outcome === 'fail') {
      authFailures++;
    }
    if (f.riskScore > maxScore) maxScore = f.riskScore;
    if ((replayStartMap.get(`${r.session_id}\0${r.tab_id}`) ?? 0) > 0) {
      replaySessions.add(r.session_id);
    }
  }

  // Synthesize baseline actor score from observed anomalies & policy lists
  let score = maxScore;
  if (policyMatches.some((p) => p.list_type === 'block')) score = Math.max(score, 95);
  else if (policyMatches.some((p) => p.list_type === 'challenge')) score = Math.max(score, 70);
  else if (policyMatches.some((p) => p.list_type === 'watch')) score = Math.max(score, 45);
  if (authFailures >= 5) score = Math.max(score, Math.min(90, 40 + authFailures * 5));
  if (api4xx401403Count >= 20) score = Math.max(score, 65);
  if (countries.size >= 3) score = Math.max(score, 60);

  const riskLevel: SecuritySeverity =
    score >= 80 ? 'critical' : score >= 60 ? 'high' : score >= 30 ? 'medium' : 'low';

  const recentEvents = [...securityRows]
    .sort((a, b) => b.event_time_ms - a.event_time_ms)
    .slice(0, 20)
    .map((r) => buildSecuritySampleEvent(r, replayStartMap.get(`${r.session_id}\0${r.tab_id}`) ?? 0));

  return {
    project_id: projectId,
    actor_id: actorId,
    from_ts_ms: fromTsMs,
    to_ts_ms: toTsMs,
    current_risk_score: Math.min(100, Math.round(score)),
    risk_level: riskLevel,
    total_security_events: securityRows.length,
    auth_failures: authFailures,
    api_4xx_401_403_count: api4xx401403Count,
    distinct_ip_hashes: ipHashes.size,
    countries: Array.from(countries),
    categories: Array.from(categories),
    policy_matches: policyMatches,
    recent_events: recentEvents,
    replay_sessions: Array.from(replaySessions).slice(0, 15),
  };
}

export interface SensitiveEndpointSessionRow {
  session_id: string;
  anonymous_id: string;
  entry_path: string;
  target_api_route: string;
  browser_name: string;
  os_name: string;
  uniq_paths: number;
  submitted: boolean;
  pv_to_action_s: number | null;
  post_action_exit_s: number | null;
  co_occurring_error: string;
  first_seen_ms: number;
  last_seen_ms: number;
}

export interface BotSignalSessionRow {
  session_id: string;
  anonymous_id: string;
  url_path: string;
  api_route: string;
  anomaly_kind: string;
  browser_name: string;
  os_name: string;
  signal_flags: string[];
  kinematics_score: number;
  som_overlay_detected: boolean;
  page_depth: number;
  event_time_ms: number;
}

function medianOf(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Number(val.toFixed(2));
}

/**
 * Synthesizes actionable automation / browser-use script clusters with plain-language intent
 * classification from both sensitive-endpoint behavioral drop-off rows (works even on legacy SDKs)
 * and `$sec_bot_signal` telemetry rows (SoM overlays, interaction kinematics, webdriver signals).
 */
export function computeAutomationClustersFromData(params: {
  projectId: string;
  fromTsMs: number;
  toTsMs: number;
  endpointSessions: SensitiveEndpointSessionRow[];
  botSignalRows: BotSignalSessionRow[];
  limit?: number;
}): SecurityAutomationClustersReport {
  const { projectId, fromTsMs, toTsMs, endpointSessions, botSignalRows, limit = 20 } = params;
  const clusters: SecurityAutomationCluster[] = [];
  const suspectSessionSet = new Set<string>();

  // 1. Group sensitive-endpoint (SMS / OTP / auth-code) sessions to catch stealth hit-and-run scripts
  const epGroups = new Map<
    string,
    {
      entryPath: string;
      apiRoute: string;
      browserOs: string;
      coError: string;
      sessions: SensitiveEndpointSessionRow[];
    }
  >();

  for (const row of endpointSessions) {
    const browserOs = `${row.browser_name || 'Unknown'} / ${row.os_name || 'Unknown'}`;
    const coError = (row.co_occurring_error || '').trim();
    const key = `${row.entry_path}|${row.target_api_route}|${browserOs}|${coError}`;
    let g = epGroups.get(key);
    if (!g) {
      g = {
        entryPath: row.entry_path || '/',
        apiRoute: row.target_api_route || '',
        browserOs,
        coError,
        sessions: [],
      };
      epGroups.set(key, g);
    }
    g.sessions.push(row);
  }

  for (const [key, g] of epGroups.entries()) {
    const total = g.sessions.length;
    if (total < 3) continue;

    const anons = new Set(g.sessions.map((s) => s.anonymous_id).filter(Boolean));
    const singlePageCount = g.sessions.filter((s) => s.uniq_paths <= 1).length;
    const submittedCount = g.sessions.filter((s) => s.submitted).length;
    const singlePageRatio = singlePageCount / total;
    const conversionRate = submittedCount / total;

    const exitVals = g.sessions
      .map((s) => s.post_action_exit_s)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
    const toActionVals = g.sessions
      .map((s) => s.pv_to_action_s)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
    const p50Exit = medianOf(exitVals);
    const p50ToAction = medianOf(toActionVals);

    const isFastExit = p50Exit !== null && p50Exit <= 10;
    const isLowConv = conversionRate <= 0.25;
    const isHomogeneousSinglePage = singlePageRatio >= 0.75;

    // Require strong behavioral corroboration to avoid flagging normal user drop-offs
    const isSmsRoute = /(?:sms|otp|send[-_]?code|verify[-_]?code)/i.test(g.apiRoute);
    if (!isLowConv || (!isFastExit && !isHomogeneousSinglePage)) continue;
    if (total < 5 && !(isFastExit && isHomogeneousSinglePage && conversionRate === 0)) continue;

    let confidence = 60;
    if (isFastExit) confidence += p50Exit! <= 3 ? 20 : 12;
    if (isHomogeneousSinglePage) confidence += 10;
    if (conversionRate === 0) confidence += 6;
    if (g.coError) confidence += 4;
    if (total >= 20) confidence += 4;
    confidence = Math.min(99, confidence);

    const intent: AutomationClusterIntent = isSmsRoute
      ? 'sms_bombing_suspect'
      : 'credential_abuse_script';
    const intentLabel = isSmsRoute ? '疑似短信轰炸 / 呼死你脚本' : '疑似自动化接口滥用脚本';
    const severity: SecuritySeverity =
      total >= 20 && confidence >= 85 ? 'critical' : confidence >= 75 ? 'high' : 'medium';

    const firstMs = Math.min(...g.sessions.map((s) => s.first_seen_ms));
    const lastMs = Math.max(...g.sessions.map((s) => s.last_seen_ms));
    const samples = [...g.sessions]
      .sort((a, b) => b.last_seen_ms - a.last_seen_ms)
      .slice(0, 6)
      .map((s) => s.session_id);
    for (const s of g.sessions) suspectSessionSet.add(s.session_id);

    const flags: string[] = [];
    if (isHomogeneousSinglePage) flags.push('single_page_direct');
    if (isFastExit) flags.push(`fast_exit_${p50Exit}s`);
    if (conversionRate === 0) flags.push('zero_submit_conversion');
    if (g.coError) flags.push('shared_js_error');

    const exitDesc = p50Exit !== null ? `触发后中位数 ${p50Exit}s 即离页` : '触发后迅速离页';
    const errDesc = g.coError ? `，共生异常 ${truncateString(g.coError, 80)}` : '';
    const summary =
      `${total} 个独立会话（${g.browserOs}）${Math.round(singlePageRatio * 100)}% 单页直达 ${g.entryPath} ` +
      `调用 ${g.apiRoute}，${exitDesc}且后续提交转化率仅 ${Math.round(conversionRate * 100)}%${errDesc}。`;
    const recommendedAction = isSmsRoute
      ? '建议在发码后端校验 Turnstile hostname/action/cdata 单次消费，收紧单号与 /24 网段限频，对高危流量降级为上行短信/微信扫码或返回假 200 静默吞噬。'
      : '建议对该接口接入 POST /v1/risk/evaluate 前置风控，并收紧 IP / 设备指纹频控与人机挑战。';

    clusters.push({
      cluster_id: `cls_ep_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 12)}`,
      intent,
      intent_label: intentLabel,
      severity,
      confidence,
      summary,
      recommended_action: recommendedAction,
      entry_path: g.entryPath,
      target_api_route: g.apiRoute,
      browser_os: g.browserOs,
      session_count: total,
      unique_anons: anons.size,
      single_page_ratio: Number(singlePageRatio.toFixed(3)),
      submit_conversion_rate: Number(conversionRate.toFixed(3)),
      p50_post_action_exit_s: p50Exit,
      p50_time_to_action_s: p50ToAction,
      avg_kinematics_score: null,
      som_overlay_sessions: 0,
      co_occurring_error: g.coError,
      signal_flags: flags,
      first_seen_at: new Date(firstMs).toISOString(),
      last_seen_at: new Date(lastMs).toISOString(),
      sample_session_ids: samples,
    });
  }

  // 2. Group explicit `$sec_bot_signal` sessions (AI browser-use SoM overlays, kinematics, webdriver)
  const botGroups = new Map<
    string,
    {
      urlPath: string;
      anomalyKind: string;
      browserOs: string;
      rows: BotSignalSessionRow[];
    }
  >();

  for (const row of botSignalRows) {
    const browserOs = `${row.browser_name || 'Unknown'} / ${row.os_name || 'Unknown'}`;
    const kind = row.som_overlay_detected ? 'browser_use_som_overlay' : row.anomaly_kind || 'bot_signal';
    const key = `${row.url_path || '/'}|${kind}|${browserOs}`;
    let g = botGroups.get(key);
    if (!g) {
      g = { urlPath: row.url_path || '/', anomalyKind: kind, browserOs, rows: [] };
      botGroups.set(key, g);
    }
    g.rows.push(row);
  }

  for (const [key, g] of botGroups.entries()) {
    const bySession = new Map<string, BotSignalSessionRow>();
    const flagSet = new Set<string>();
    const apiCounts = new Map<string, number>();
    let somSessions = 0;

    for (const r of g.rows) {
      for (const f of r.signal_flags) if (f) flagSet.add(f);
      if (r.api_route) apiCounts.set(r.api_route, (apiCounts.get(r.api_route) ?? 0) + 1);
      const prev = bySession.get(r.session_id);
      if (!prev || r.kinematics_score > prev.kinematics_score || r.som_overlay_detected) {
        bySession.set(r.session_id, r);
      }
    }

    const sessions = Array.from(bySession.values());
    for (const s of sessions) {
      if (s.som_overlay_detected) somSessions += 1;
    }

    const total = sessions.length;
    const scores = sessions.map((s) => s.kinematics_score).filter((n) => n > 0);
    const avgScore =
      scores.length > 0 ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1)) : null;

    // Emit cluster for any SoM overlay detection (even 1 session!) or >= 2 corroborated bot sessions
    if (somSessions === 0 && total < 2 && (avgScore === null || avgScore < 65)) continue;

    const anons = new Set(sessions.map((s) => s.anonymous_id).filter(Boolean));
    const singlePageRatio = sessions.filter((s) => s.page_depth <= 1).length / Math.max(1, total);
    const topApi =
      Array.from(apiCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    const isBrowserUse =
      somSessions > 0 ||
      flagSet.has('browser_use_som_overlay') ||
      flagSet.has('playwright') ||
      flagSet.has('bot_kinematics');
    const intent: AutomationClusterIntent = isBrowserUse
      ? 'browser_use_agent'
      : 'automated_scraping_or_probe';
    const intentLabel =
      somSessions > 0
        ? 'AI Browser-Use / 视觉代理脚本（命中 SoM 覆盖层）'
        : isBrowserUse
          ? '疑似自动化浏览器 / RPA 脚本'
          : '疑似自动化采集 / 探测脚本';

    let confidence = somSessions > 0 ? 92 : 70;
    if (avgScore !== null && avgScore >= 70) confidence = Math.max(confidence, 85);
    if (total >= 10) confidence += 5;
    confidence = Math.min(99, confidence);

    const severity: SecuritySeverity =
      somSessions > 0 || (avgScore !== null && avgScore >= 70 && total >= 3)
        ? 'high'
        : 'medium';

    const firstMs = Math.min(...sessions.map((s) => s.event_time_ms));
    const lastMs = Math.max(...sessions.map((s) => s.event_time_ms));
    const samples = [...sessions]
      .sort((a, b) => b.event_time_ms - a.event_time_ms)
      .slice(0, 6)
      .map((s) => s.session_id);
    for (const s of sessions) suspectSessionSet.add(s.session_id);

    const flagList = Array.from(flagSet).slice(0, 8);
    const summary =
      somSessions > 0
        ? `在 ${g.urlPath} 检测到 ${somSessions} 个会话注入了 AI 代理编号高亮覆盖层（SoM）` +
          `${topApi ? `，主要调用接口 ${topApi}` : ''}（${g.browserOs}）。`
        : `在 ${g.urlPath} 检测到 ${total} 个会话触发自动化交互/环境指纹（${flagList.join(', ') || g.anomalyKind}）` +
          `${avgScore !== null ? `，平均运动学异常分 ${avgScore}` : ''}${topApi ? `，涉及接口 ${topApi}` : ''}。`;
    const recommendedAction =
      '建议点击代表会话查看 rrweb 录屏确认脚本操作意图，并在 Console 启用 browser_use_automation 规则或对相关路径提升人机验证强度。';

    clusters.push({
      cluster_id: `cls_bot_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 12)}`,
      intent,
      intent_label: intentLabel,
      severity,
      confidence,
      summary,
      recommended_action: recommendedAction,
      entry_path: g.urlPath,
      target_api_route: topApi,
      browser_os: g.browserOs,
      session_count: total,
      unique_anons: anons.size,
      single_page_ratio: Number(singlePageRatio.toFixed(3)),
      submit_conversion_rate: null,
      p50_post_action_exit_s: null,
      p50_time_to_action_s: null,
      avg_kinematics_score: avgScore,
      som_overlay_sessions: somSessions,
      co_occurring_error: '',
      signal_flags: flagList,
      first_seen_at: new Date(firstMs).toISOString(),
      last_seen_at: new Date(lastMs).toISOString(),
      sample_session_ids: samples,
    });
  }

  clusters.sort(
    (a, b) =>
      SECURITY_SEVERITY_RANK[b.severity] - SECURITY_SEVERITY_RANK[a.severity] ||
      b.session_count - a.session_count ||
      b.confidence - a.confidence
  );

  return {
    project_id: projectId,
    from_ts_ms: fromTsMs,
    to_ts_ms: toTsMs,
    total_suspect_sessions: suspectSessionSet.size,
    clusters: clusters.slice(0, Math.max(1, Math.min(50, limit))),
  };
}
