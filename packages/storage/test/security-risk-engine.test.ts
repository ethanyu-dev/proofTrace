import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_DEMO_PROJECT_ID,
  SecurityRiskEngine,
  SqliteUnifiedStore,
  SqlGuardError,
  evaluateProjectAlertRules,
  prepareSafeReadonlySql,
  verifyEdgeSecuritySignature,
} from '../src/index.js';
import crypto from 'node:crypto';
import type { NormalizedEvent } from '@prooftrace/protocol';

function makeSecEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  const now = Date.now();
  return {
    project_id: DEFAULT_DEMO_PROJECT_ID,
    event_time: new Date(now).toISOString(),
    event_time_ms: now,
    client_ts: now,
    ingested_at: new Date(now).toISOString(),
    event_id: crypto.randomUUID(),
    seq_id: 1,
    event_type: '$security',
    event_name: '$sec_csp_violation',
    session_id: 'sess_sec_1',
    tab_id: 'tab_1',
    anonymous_id: 'anon_1',
    user_id: '',
    url: 'https://app.example.com/checkout',
    url_path: '/checkout',
    referrer_domain: '',
    utm_source: '',
    utm_medium: '',
    utm_campaign: '',
    country: 'US',
    region: '',
    device_type: 'desktop',
    os_name: 'macOS',
    browser_name: 'Chrome',
    release_version: '1.0.0',
    active_duration_ms: 0,
    max_scroll_pct: 0,
    http_status: 0,
    net_duration_ms: 0,
    trace_id: '',
    error_fingerprint: '',
    error_message: '',
    props_str: {
      sec_category: 'xss_csp',
      sec_severity: 'high',
      sec_trust_tier: 'client_advisory',
      sec_fingerprint: 'sec_deadbeef',
      sec_target_host: 'evil.cdn.tld',
      sec_action: 'observe',
      ip_hash: 'iphash_001',
    },
    props_num: { risk_score: 40 },
    ...overrides,
  };
}

describe('@prooftrace/storage cybersecurity risk engine, store & SafeSQL', () => {
  let store: SqliteUnifiedStore;
  let engine: SecurityRiskEngine;

  beforeEach(async () => {
    store = new SqliteUnifiedStore({ dbPath: ':memory:', seedDemoProject: true });
    await store.init();
    engine = new SecurityRiskEngine({ controlPlane: store, ipHashSaltSecret: 'unit-test-salt' });
  });

  afterEach(async () => {
    await store.close();
  });

  it('persists security configs, rotates & verifies sk_* secret keys, and records audit logs', async () => {
    const saved = await store.upsertProjectSecurityConfig(DEFAULT_DEMO_PROJECT_ID, {
      allowed_hosts: ['app.example.com'],
      allowed_script_domains: ['cdn.example.com'],
      replay_on_security: true,
    });
    expect(saved.allowed_hosts).toEqual(['app.example.com']);
    expect(saved.has_server_secret_key).toBe(false);

    const rotated = await store.rotateProjectSecretKey(DEFAULT_DEMO_PROJECT_ID);
    expect(rotated?.secret_key).toMatch(/^sk_test_[0-9a-f]{48}$/);
    expect(rotated?.config.has_server_secret_key).toBe(true);

    const verified = await store.verifyProjectSecretKey(rotated!.secret_key);
    expect(verified?.id).toBe(DEFAULT_DEMO_PROJECT_ID);
    expect(await store.verifyProjectSecretKey('sk_test_wrong')).toBeNull();

    await store.recordControlPlaneAuditLog({
      project_id: DEFAULT_DEMO_PROJECT_ID,
      actor_user_id: 'u_1',
      actor_name: 'Alice',
      action: 'security.secret_key.rotated',
      resource_type: 'security_secret',
      resource_id: DEFAULT_DEMO_PROJECT_ID,
    });
    const logs = await store.listControlPlaneAuditLogs(DEFAULT_DEMO_PROJECT_ID);
    expect(logs).toHaveLength(1);
    expect(logs[0].action).toBe('security.secret_key.rotated');
  });

  it('detects credential stuffing, impossible travel, UI bypass, and honors dry_run vs enforce + policy lists', async () => {
    // 1. Credential stuffing rule in dry_run first
    const stuffRule = await store.createSecurityRiskRule(DEFAULT_DEMO_PROJECT_ID, {
      name: 'Credential Stuffing',
      rule_type: 'credential_stuffing',
      enabled: true,
      mode: 'dry_run',
      window_seconds: 300,
      threshold_count: 3,
      distinct_threshold: 2,
      score_weight: 85,
      action: 'block',
    });
    await store.createSecurityRiskRule(DEFAULT_DEMO_PROJECT_ID, {
      name: 'Impossible Travel',
      rule_type: 'impossible_travel',
      enabled: true,
      mode: 'enforce',
      window_seconds: 1800,
      threshold_count: 1,
      distinct_threshold: 2,
      score_weight: 70,
      action: 'step_up',
    });
    engine.invalidateProject(DEFAULT_DEMO_PROJECT_ID);

    const baseNow = Date.now();
    await engine.evaluateRiskDecision({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      req: { action_type: 'login', outcome: 'fail', target_account: 'a@x.com', ip: '203.0.113.5' },
      nowMs: baseNow,
    });
    await engine.evaluateRiskDecision({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      req: { action_type: 'login', outcome: 'fail', target_account: 'b@x.com', ip: '203.0.113.5' },
      nowMs: baseNow + 1000,
    });
    const dryRes = await engine.evaluateRiskDecision({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      req: { action_type: 'login', outcome: 'fail', target_account: 'c@x.com', ip: '203.0.113.5' },
      nowMs: baseNow + 2000,
    });
    // In dry_run mode, effective action is observe (not block), while dry_run_actions records 'block'
    expect(dryRes.matched_rules.some((r) => r.rule_type === 'credential_stuffing')).toBe(true);
    expect(dryRes.action).toBe('observe');
    expect(dryRes.dry_run_actions).toContain('block');

    // Promote rule to enforce -> next hit actually blocks!
    await store.updateSecurityRiskRule(DEFAULT_DEMO_PROJECT_ID, stuffRule.id, { mode: 'enforce' });
    engine.invalidateProject(DEFAULT_DEMO_PROJECT_ID);
    const enforcedRes = await engine.evaluateRiskDecision({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      req: { action_type: 'login', outcome: 'fail', target_account: 'd@x.com', ip: '203.0.113.5' },
      nowMs: baseNow + 3000,
    });
    expect(enforcedRes.action).toBe('block');
    expect(enforcedRes.risk_score).toBeGreaterThanOrEqual(85);

    // Impossible travel: US -> DE within 60s triggers enforce step_up
    await engine.evaluateRiskDecision({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      req: { action_type: 'login', outcome: 'success', actor_id: 'user_travel', country: 'US', ip: '198.51.100.1' },
      nowMs: baseNow,
    });
    const travelRes = await engine.evaluateRiskDecision({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      req: { action_type: 'login', outcome: 'success', actor_id: 'user_travel', country: 'DE', ip: '198.51.100.2' },
      nowMs: baseNow + 60_000,
    });
    expect(travelRes.action).toBe('step_up');

    // Explicit allowlist overrides block rules
    await store.addSecurityPolicyEntry(
      DEFAULT_DEMO_PROJECT_ID,
      { list_type: 'allow', entity_type: 'ip_hash', entity_value: enforcedRes.ip_hash, reason: 'Corporate NAT' },
      'admin'
    );
    engine.invalidateProject(DEFAULT_DEMO_PROJECT_ID);
    const allowedRes = await engine.evaluateRiskDecision({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      req: { action_type: 'login', outcome: 'fail', target_account: 'e@x.com', ip: '203.0.113.5' },
      nowMs: baseNow + 4000,
    });
    expect(allowedRes.action).toBe('allow');
    expect(allowedRes.policy_match?.list_type).toBe('allow');
  });

  it('requires crowd consensus across distinct actors before escalating client supply-chain alerts', async () => {
    await store.createSecurityRiskRule(DEFAULT_DEMO_PROJECT_ID, {
      name: 'Supply Chain Crowd Consensus',
      rule_type: 'supply_chain_tamper',
      enabled: true,
      mode: 'enforce',
      window_seconds: 300,
      threshold_count: 3,
      distinct_threshold: 3,
      score_weight: 85,
      action: 'observe',
    });
    engine.invalidateProject(DEFAULT_DEMO_PROJECT_ID);

    // Single user firing 3 times (e.g. local browser extension) should NOT trigger crowd verification
    for (let i = 0; i < 3; i++) {
      const ev = makeSecEvent();
      const obs = await engine.observeIngestedBatch({
        projectId: DEFAULT_DEMO_PROJECT_ID,
        events: [ev],
        ipHash: 'same_user_ip',
        ipPrefix: '1.2.3.0',
        asn: '',
        country: 'US',
        trustTier: 'client_advisory',
      });
      expect(obs.highRiskTriggerEvents).toHaveLength(0);
    }

    // Two additional distinct sources -> now 3 distinct sources -> crowd verified!
    await engine.observeIngestedBatch({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      events: [makeSecEvent()],
      ipHash: 'second_user_ip',
      ipPrefix: '1.2.4.0',
      asn: '',
      country: 'US',
      trustTier: 'client_advisory',
    });
    const ev3 = makeSecEvent();
    const obs3 = await engine.observeIngestedBatch({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      events: [ev3],
      ipHash: 'third_user_ip',
      ipPrefix: '1.2.5.0',
      asn: '',
      country: 'US',
      trustTier: 'client_advisory',
    });
    expect(obs3.highRiskTriggerEvents).toHaveLength(1);
    expect(ev3.props_str.sec_crowd_verified).toBe('true');
    expect(ev3.props_num.risk_score).toBe(85);
  });

  it('blocks unsafe SSRF SOAR webhook URLs and verifies signed edge security headers', async () => {
    const ssrfRes = await engine.deliverSoarWebhook('http://169.254.169.254/latest/meta-data', {
      test: true,
    });
    expect(ssrfRes.delivered).toBe(false);
    expect(ssrfRes.error).toContain('unsafe');

    const secret = 'edge-shared-secret-test';
    const ts = String(Math.floor(Date.now() / 1000));
    const payload = [ts, '203.0.113.9', '13335', 'Cloudflare', '25', '10', 't13d1516h2', 'SIN'].join('|');
    const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    const headers: Record<string, string> = {
      'x-prooftrace-edge-ts': ts,
      'x-prooftrace-edge-sig': sig,
      'x-real-ip': '203.0.113.9',
      'x-pt-edge-asn': '13335',
      'x-pt-edge-as-org': 'Cloudflare',
      'x-pt-edge-bot-score': '25',
      'x-pt-edge-threat-score': '10',
      'x-pt-edge-ja4': 't13d1516h2',
      'x-prooftrace-edge-colo': 'SIN',
    };
    const verified = verifyEdgeSecuritySignature({ getHeader: (k) => headers[k], secret });
    expect(verified.verified).toBe(true);
    expect(verified.asn).toBe('13335');
    expect(verified.botScore).toBe(25);

    // Tampered ASN invalidates HMAC
    headers['x-pt-edge-asn'] = '99999';
    const tampered = verifyEdgeSecuritySignature({ getHeader: (k) => headers[k], secret });
    expect(tampered.verified).toBe(false);
  });

  it('enforces SafeSQL table guards on new security control-plane tables and evaluates security alerts', async () => {
    expect(() =>
      prepareSafeReadonlySql({
        sql: 'SELECT * FROM project_security_configs',
        projectId: DEFAULT_DEMO_PROJECT_ID,
        dialect: 'sqlite',
      })
    ).toThrow(SqlGuardError);
    expect(() =>
      prepareSafeReadonlySql({
        sql: 'WITH security_policy_lists AS (SELECT 1) SELECT * FROM security_policy_lists',
        projectId: DEFAULT_DEMO_PROJECT_ID,
        dialect: 'clickhouse',
      })
    ).toThrow(SqlGuardError);

    const chSafe = prepareSafeReadonlySql({
      sql: 'SELECT sec_category, count() FROM security_hourly_agg GROUP BY sec_category',
      projectId: DEFAULT_DEMO_PROJECT_ID,
      dialect: 'clickhouse',
    });
    expect(chSafe.wrappedSql).toContain('security_hourly_agg');

    // Insert critical security event and verify security alert rule triggers
    await store.insertEvents([
      makeSecEvent({
        event_name: '$sec_sri_failure',
        props_str: {
          sec_category: 'supply_chain',
          sec_severity: 'critical',
          sec_trust_tier: 'client_advisory',
          sec_fingerprint: 'sec_sri_1',
          sec_target_host: 'cdn.evil.tld',
          sec_action: 'observe',
          ip_hash: 'ip_a',
        },
        props_num: { risk_score: 90 },
      }),
    ]);

    const project = (await store.getProjectById(DEFAULT_DEMO_PROJECT_ID))!;
    await store.createProjectAlertRule(project.id, {
      name: 'Critical Security Alert',
      rule_type: 'security_incident_critical',
      channel: 'webhook',
      webhook_url: 'https://hooks.example.com/sec',
      window_minutes: 15,
      cooldown_minutes: 10,
      threshold_count: 1,
    });

    const deliveredPayloads: unknown[] = [];
    const outcome = await evaluateProjectAlertRules({
      project,
      analytics: store,
      controlPlane: store,
      fetchFn: async (_url, init) => {
        deliveredPayloads.push(JSON.parse(String(init?.body)));
        return new Response('ok', { status: 200 });
      },
    });
    expect(outcome.triggered_events).toHaveLength(1);
    expect(outcome.triggered_events[0].rule_type).toBe('security_incident_critical');
    expect(deliveredPayloads).toHaveLength(1);
  });

  it('deduplicates concurrent state loads (singleflight), fails open on DB outage, and enforces client_advisory cap under edge_observed transport', async () => {
    let configCalls = 0;
    let shouldFail = false;
    const errors: string[] = [];

    const wrappedControlPlane = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'getProjectSecurityConfig') {
          return async (pid: string) => {
            configCalls += 1;
            if (shouldFail) throw new Error('simulated PG connection blip');
            await new Promise((r) => setTimeout(r, 15));
            return target.getProjectSecurityConfig(pid);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    const resilientEngine = new SecurityRiskEngine({
      controlPlane: wrappedControlPlane,
      configCacheTtlMs: 50,
      onError: (_err, ctx) => errors.push(ctx),
    });

    // 1. 10 concurrent lookups collapse into 1 DB call (singleflight)
    const results = await Promise.all(
      Array.from({ length: 10 }, () => resilientEngine.getProjectSecurityState(DEFAULT_DEMO_PROJECT_ID))
    );
    expect(configCalls).toBe(1);
    expect(results.every((r) => r.hasPersistedConfig === false)).toBe(true);

    // 2. When DB fails after cache expiry, fail-open serves fallback state instead of throwing
    await new Promise((r) => setTimeout(r, 60));
    shouldFail = true;
    const degraded = await resilientEngine.getProjectSecurityState(DEFAULT_DEMO_PROJECT_ID);
    expect(degraded.config.project_id).toBe(DEFAULT_DEMO_PROJECT_ID);
    expect(errors).toContain('getProjectSecurityState');

    // 3. Single browser client_advisory event arriving over edge_observed transport can never trigger auto-block
    await store.upsertProjectSecurityConfig(DEFAULT_DEMO_PROJECT_ID, {
      risk_thresholds: { observe: 20, challenge: 30, block: 38 },
    });
    engine.invalidateProject(DEFAULT_DEMO_PROJECT_ID);
    const obs = await engine.observeIngestedBatch({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      events: [
        makeSecEvent({
          props_str: {
            sec_category: 'xss_csp',
            sec_severity: 'critical',
            sec_trust_tier: 'client_advisory',
            sec_fingerprint: 'sec_spoof_test',
            sec_target_host: 'spoof.tld',
            sec_action: 'observe',
          },
          props_num: { risk_score: 0 },
        }),
      ],
      ipHash: 'ip_spoof',
      ipPrefix: '1.2.3.0',
      asn: '13335',
      country: 'US',
      trustTier: 'edge_observed',
    });
    // Score is round(90 * 0.45) = 41 >= block threshold 38, yet stays capped at challenge (never block)
    expect(obs.directive?.risk_score).toBe(41);
    expect(obs.directive?.action).toBe('challenge');
    expect(obs.directive?.action).not.toBe('block');
  });
});
