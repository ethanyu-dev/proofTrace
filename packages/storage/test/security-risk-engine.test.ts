import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AlertDispatcher,
  DEFAULT_DEMO_PROJECT_ID,
  SecurityRiskEngine,
  SqliteUnifiedStore,
  SqlGuardError,
  StructuredLogger,
  evaluateProjectAlertRules,
  hydrateAutomationClustersWithInvestigations,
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

    // Tampered ASN invalidates HMAC and reports failureReason
    headers['x-pt-edge-asn'] = '99999';
    const tampered = verifyEdgeSecuritySignature({ getHeader: (k) => headers[k], secret });
    expect(tampered.verified).toBe(false);
    expect(tampered.failureReason).toBe('sig_mismatch');

    // Tencent EdgeOne verification succeeds even when an intermediate proxy overwrites x-real-ip
    // with a hop IP, as long as eo-connecting-ip (or x-pt-edge-client-ip) preserves the signed IP.
    const eoPayload = [ts, '183.192.15.42', '9808', 'China Mobile', '', '', '', 'eo-cn'].join('|');
    const eoSig = crypto.createHmac('sha256', secret).update(eoPayload).digest('hex');
    const eoHeaders: Record<string, string> = {
      'x-prooftrace-edge-provider': 'tencent-edgeone',
      'x-prooftrace-edge-ts': ts,
      'x-prooftrace-edge-sig': eoSig,
      'x-prooftrace-edge-colo': 'eo-cn',
      'x-pt-edge-asn': '9808',
      'x-pt-edge-as-org': 'China Mobile',
      'x-real-ip': '43.174.12.9', // Overwritten by origin-pull / Railway proxy hop
      'eo-connecting-ip': '183.192.15.42',
    };
    const eoVerified = verifyEdgeSecuritySignature({ getHeader: (k) => eoHeaders[k], secret });
    expect(eoVerified.verified).toBe(true);
    expect(eoVerified.clientIp).toBe('183.192.15.42');
    expect(eoVerified.asn).toBe('9808');
    expect(eoVerified.provider).toBe('tencent-edgeone');

    // UTF-8 ISP names decoded as latin1 by Node HTTP still verify cleanly
    const utf8Org = '中国移动';
    const latin1Org = Buffer.from(utf8Org, 'utf8').toString('latin1');
    const utf8Payload = [ts, '183.192.15.42', '9808', utf8Org, '', '', '', 'eo-cn'].join('|');
    const utf8Sig = crypto.createHmac('sha256', secret).update(utf8Payload).digest('hex');
    const utf8Verified = verifyEdgeSecuritySignature({
      getHeader: (k) =>
        ({
          ...eoHeaders,
          'x-pt-edge-as-org': latin1Org,
          'x-prooftrace-edge-sig': utf8Sig,
        })[k],
      secret,
    });
    expect(utf8Verified.verified).toBe(true);
    expect(utf8Verified.asOrg).toBe(utf8Org);

    // Explicit failure reasons for missing secret / sig / timestamp skew
    expect(
      verifyEdgeSecuritySignature({ getHeader: (k) => eoHeaders[k], secret: '' }).failureReason
    ).toBe('missing_secret');
    expect(
      verifyEdgeSecuritySignature({ getHeader: () => undefined, secret }).failureReason
    ).toBe('missing_sig_or_ts');
    expect(
      verifyEdgeSecuritySignature({
        getHeader: (k) => ({ ...eoHeaders, 'x-prooftrace-edge-ts': '1000' })[k],
        secret,
      }).failureReason
    ).toBe('ts_skew');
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

  it('detects HTTP-200 sensitive SMS endpoint abuse and browser-use automation clusters in engine & analytics', async () => {
    await store.createSecurityRiskRule(DEFAULT_DEMO_PROJECT_ID, {
      name: 'SMS Abuse Guard',
      rule_type: 'sensitive_endpoint_abuse',
      enabled: true,
      mode: 'dry_run',
      window_seconds: 600,
      threshold_count: 3,
      distinct_threshold: 2,
      score_weight: 80,
      action: 'challenge',
    });
    await store.createSecurityRiskRule(DEFAULT_DEMO_PROJECT_ID, {
      name: 'Browser-Use Guard',
      rule_type: 'browser_use_automation',
      enabled: true,
      mode: 'dry_run',
      window_seconds: 600,
      threshold_count: 2,
      distinct_threshold: 2,
      score_weight: 75,
      action: 'challenge',
    });
    engine.invalidateProject(DEFAULT_DEMO_PROJECT_ID);

    // 1. Three HTTP-200 POST /v1/user/sms/* calls from the same ip_hash across distinct anonymous_ids trigger sensitive_endpoint_abuse
    let lastObs;
    for (let i = 0; i < 3; i++) {
      lastObs = await engine.observeIngestedBatch({
        projectId: DEFAULT_DEMO_PROJECT_ID,
        events: [
          makeSecEvent({
            event_type: '$network',
            event_name: '$api_request',
            anonymous_id: `anon_sms_${i}`,
            session_id: `sess_sms_${i}`,
            url: 'https://ppio.com/user/register',
            url_path: '/user/register',
            http_status: 200,
            props_str: { method: 'POST', api_route: '/v1/user/sms/*', api_path: '/v1/user/sms/*' },
          }),
        ],
        ipHash: 'ip_bomber_subnet',
        ipPrefix: '198.51.100.0',
        asn: '4134',
        country: 'CN',
        trustTier: 'edge_observed',
      });
    }
    expect(lastObs?.highRiskTriggerEvents.some((h) => h.rule_type === 'sensitive_endpoint_abuse')).toBe(true);
    expect(lastObs?.directive?.force_replay).toBe(true);

    // 2. Synchronous pre-send evaluateRiskDecision with action_type='sms_send' catches target phone bombing
    for (let i = 0; i < 2; i++) {
      await engine.evaluateRiskDecision({
        projectId: DEFAULT_DEMO_PROJECT_ID,
        req: {
          action_type: 'sms_send',
          api_route: '/v1/user/sms/send',
          target_account: '+8613800138000',
          ip: `203.0.113.${10 + i}`,
        },
      });
    }
    const smsEval = await engine.evaluateRiskDecision({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      req: {
        action_type: 'sms_send',
        api_route: '/v1/user/sms/send',
        target_account: '+8613800138000',
        ip: '203.0.113.12',
      },
    });
    expect(smsEval.matched_rules.some((r) => r.rule_type === 'sensitive_endpoint_abuse')).toBe(true);
    expect(smsEval.dry_run_actions).toContain('challenge');

    // 3. Direct browser-use SoM overlay signal triggers browser_use_automation + force_replay
    const somObs = await engine.observeIngestedBatch({
      projectId: DEFAULT_DEMO_PROJECT_ID,
      events: [
        makeSecEvent({
          event_name: '$sec_bot_signal',
          anonymous_id: 'anon_som_1',
          session_id: 'sess_som_1',
          url_path: '/models-console/library',
          props_str: {
            sec_category: 'bot_automation',
            sec_severity: 'medium',
            sec_trust_tier: 'client_advisory',
            sec_fingerprint: 'sec_som_1',
            anomaly_kind: 'browser_use_som_overlay',
            som_overlay_detected: 'true',
            signal_flags: 'browser_use_som_overlay',
          },
          props_num: { bot_kinematics_score: 75 },
        }),
      ],
      ipHash: 'ip_agent_1',
      ipPrefix: '203.0.113.0',
      asn: '13335',
      country: 'US',
      trustTier: 'edge_observed',
    });
    expect(somObs.highRiskTriggerEvents.some((h) => h.rule_type === 'browser_use_automation')).toBe(true);
    expect(somObs.directive?.force_replay).toBe(true);

    // 4. Analytics getSecurityAutomationClusters discovers site-wide objective clusters (ANY write route) + baseline control group
    const baseMs = Date.now() - 120_000;
    const bulkEvents: NormalizedEvent[] = [];
    // 6 low-entropy sessions on /user/register -> POST /v1/user/sms/* (0.8s exit, 0% identify)
    for (let i = 0; i < 6; i++) {
      const t0 = baseMs + i * 5000;
      const sid = `sess_bomb_${i}`;
      const aid = `anon_bomb_${i}`;
      bulkEvents.push(
        makeSecEvent({
          event_type: '$pageview',
          event_name: '$pageview',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/user/register',
          browser_name: 'Chrome',
          os_name: 'Windows',
          event_time: new Date(t0).toISOString(),
          event_time_ms: t0,
        }),
        makeSecEvent({
          event_type: '$error',
          event_name: '$js_error',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/user/register',
          browser_name: 'Chrome',
          os_name: 'Windows',
          error_message: 'ScriptError at script:0:0',
          event_time: new Date(t0 + 2000).toISOString(),
          event_time_ms: t0 + 2000,
        }),
        makeSecEvent({
          event_type: '$network',
          event_name: '$api_request',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/user/register',
          browser_name: 'Chrome',
          os_name: 'Windows',
          http_status: 200,
          props_str: { method: 'POST', api_route: '/v1/user/sms/*' },
          event_time: new Date(t0 + 15_000).toISOString(),
          event_time_ms: t0 + 15_000,
        }),
        makeSecEvent({
          event_type: '$pageleave',
          event_name: '$pageleave',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/user/register',
          browser_name: 'Chrome',
          os_name: 'Windows',
          event_time: new Date(t0 + 15_800).toISOString(),
          event_time_ms: t0 + 15_800,
        })
      );
    }
    // 3 normal human peer sessions on /user/register (identified + stayed 45s -> clean baseline, NOT flagged)
    for (let i = 0; i < 3; i++) {
      const t0 = baseMs + i * 4000;
      const sid = `sess_human_${i}`;
      const aid = `anon_human_${i}`;
      bulkEvents.push(
        makeSecEvent({
          event_type: '$pageview',
          event_name: '$pageview',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/user/register',
          browser_name: 'Safari',
          os_name: 'macOS',
          event_time: new Date(t0).toISOString(),
          event_time_ms: t0,
        }),
        makeSecEvent({
          event_type: '$network',
          event_name: '$api_request',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/user/register',
          browser_name: 'Safari',
          os_name: 'macOS',
          http_status: 200,
          props_str: { method: 'POST', api_route: '/v1/user/sms/*' },
          event_time: new Date(t0 + 10_000).toISOString(),
          event_time_ms: t0 + 10_000,
        }),
        makeSecEvent({
          event_type: '$identify',
          event_name: '$identify',
          session_id: sid,
          anonymous_id: aid,
          user_id: `u_human_${i}`,
          url_path: '/dashboard',
          browser_name: 'Safari',
          os_name: 'macOS',
          event_time: new Date(t0 + 55_000).toISOString(),
          event_time_ms: t0 + 55_000,
        })
      );
    }
    // 5 non-SMS interactive write sessions on /coupon/claim -> POST /v1/coupon/redeem at pv+4s with confirmed $pageleave (proves zero SMS hardcoding!)
    for (let i = 0; i < 5; i++) {
      const t0 = baseMs + i * 3000;
      const sid = `sess_coupon_${i}`;
      const aid = `anon_coupon_${i}`;
      bulkEvents.push(
        makeSecEvent({
          event_type: '$pageview',
          event_name: '$pageview',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/coupon/claim',
          browser_name: 'Chrome',
          os_name: 'Windows',
          event_time: new Date(t0).toISOString(),
          event_time_ms: t0,
        }),
        makeSecEvent({
          event_type: '$network',
          event_name: '$api_request',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/coupon/claim',
          browser_name: 'Chrome',
          os_name: 'Windows',
          http_status: 200,
          props_str: { method: 'POST', api_route: '/v1/coupon/redeem' },
          event_time: new Date(t0 + 4_000).toISOString(),
          event_time_ms: t0 + 4_000,
        }),
        makeSecEvent({
          event_type: '$pageleave',
          event_name: '$pageleave',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/coupon/claim',
          browser_name: 'Chrome',
          os_name: 'Windows',
          event_time: new Date(t0 + 5_200).toISOString(),
          event_time_ms: t0 + 5_200,
        })
      );
    }
    // 10 routine page-mount POST sessions on /pricing -> POST /v1/product/batch-price at pv+0.5s (must NOT be flagged!)
    for (let i = 0; i < 10; i++) {
      const t0 = baseMs + i * 2000;
      const sid = `sess_mount_price_${i}`;
      const aid = `anon_mount_price_${i}`;
      bulkEvents.push(
        makeSecEvent({
          event_type: '$pageview',
          event_name: '$pageview',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/pricing',
          browser_name: 'Chrome',
          os_name: 'macOS',
          event_time: new Date(t0).toISOString(),
          event_time_ms: t0,
        }),
        makeSecEvent({
          event_type: '$network',
          event_name: '$api_request',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/pricing',
          browser_name: 'Chrome',
          os_name: 'macOS',
          http_status: 200,
          props_str: { method: 'POST', api_route: '/v1/product/batch-price' },
          event_time: new Date(t0 + 500).toISOString(),
          event_time_ms: t0 + 500,
        }),
        makeSecEvent({
          event_type: '$pageleave',
          event_name: '$pageleave',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/pricing',
          browser_name: 'Chrome',
          os_name: 'macOS',
          event_time: new Date(t0 + 2_000).toISOString(),
          event_time_ms: t0 + 2_000,
        })
      );
    }
    // 9 iOS Safari sessions missing $pageleave on /ai-computing/llm-api (fake 0s exit artifact -> must NOT be flagged!)
    for (let i = 0; i < 9; i++) {
      const t0 = baseMs + i * 2500;
      const sid = `sess_ios_noleave_${i}`;
      const aid = `anon_ios_noleave_${i}`;
      bulkEvents.push(
        makeSecEvent({
          event_type: '$pageview',
          event_name: '$pageview',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/ai-computing/llm-api',
          browser_name: 'Safari',
          os_name: 'iOS',
          event_time: new Date(t0).toISOString(),
          event_time_ms: t0,
        }),
        makeSecEvent({
          event_type: '$network',
          event_name: '$api_request',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/ai-computing/llm-api',
          browser_name: 'Safari',
          os_name: 'iOS',
          http_status: 200,
          props_str: { method: 'POST', api_route: '/v1/product/batch-price' },
          event_time: new Date(t0 + 3_000).toISOString(),
          event_time_ms: t0 + 3_000,
        })
      );
    }
    // 10 catch-all third-party beacon sessions on /en -> POST /:other (must NOT be flagged!)
    for (let i = 0; i < 10; i++) {
      const t0 = baseMs + i * 2000;
      const sid = `sess_other_beacon_${i}`;
      const aid = `anon_other_beacon_${i}`;
      bulkEvents.push(
        makeSecEvent({
          event_type: '$pageview',
          event_name: '$pageview',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/en',
          browser_name: 'Chrome',
          os_name: 'Linux',
          event_time: new Date(t0).toISOString(),
          event_time_ms: t0,
        }),
        makeSecEvent({
          event_type: '$network',
          event_name: '$api_request',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/en',
          browser_name: 'Chrome',
          os_name: 'Linux',
          http_status: 204,
          props_str: { method: 'POST', api_route: '/:other' },
          event_time: new Date(t0 + 2_200).toISOString(),
          event_time_ms: t0 + 2_200,
        }),
        makeSecEvent({
          event_type: '$pageleave',
          event_name: '$pageleave',
          session_id: sid,
          anonymous_id: aid,
          url_path: '/en',
          browser_name: 'Chrome',
          os_name: 'Linux',
          event_time: new Date(t0 + 3_100).toISOString(),
          event_time_ms: t0 + 3_100,
        })
      );
    }
    // 1 AI browser-use SoM overlay session
    bulkEvents.push(
      makeSecEvent({
        event_type: '$security',
        event_name: '$sec_bot_signal',
        session_id: 'sess_agent_som',
        anonymous_id: 'anon_agent_som',
        url_path: '/pricing',
        browser_name: 'Chrome',
        os_name: 'Linux',
        props_str: {
          anomaly_kind: 'browser_use_som_overlay',
          som_overlay_detected: 'true',
          signal_flags: 'browser_use_som_overlay',
          api_route: '/v1/pricing/list',
        },
        props_num: { bot_kinematics_score: 75, page_depth: 1 },
        event_time: new Date(baseMs + 30_000).toISOString(),
        event_time_ms: baseMs + 30_000,
      })
    );
    await store.insertEvents(bulkEvents);

    const clustersReport = await store.getSecurityAutomationClusters(
      DEFAULT_DEMO_PROJECT_ID,
      baseMs - 60_000,
      Date.now() + 60_000
    );
    expect(clustersReport.total_suspect_sessions).toBe(12);

    const regCluster = clustersReport.clusters.find(
      (c) => c.cluster_kind === 'low_entropy_clone' && c.entry_path === '/user/register'
    );
    expect(regCluster).toBeDefined();
    expect(regCluster).toMatchObject({
      entry_path: '/user/register',
      target_api_route: '/v1/user/sms/*',
      session_count: 6,
      identify_rate: 0,
      co_occurring_error: 'ScriptError at script:0:0',
    });
    expect(regCluster!.p50_post_action_exit_s).toBeLessThanOrEqual(1);
    // Purely objective — zero hardcoded black-market text in underlying cluster layer
    expect(regCluster!.objective_summary).not.toContain('呼死你');
    expect(regCluster!.objective_summary).not.toContain('短信轰炸');
    // Same-entry-path baseline control group captures the 3 healthy Safari/macOS peer sessions
    expect(regCluster!.baseline_comparison).toMatchObject({
      peer_sessions: 3,
      peer_identify_rate: 1,
    });
    expect(regCluster!.baseline_comparison!.peer_p50_exit_s).toBeGreaterThanOrEqual(40);

    // Non-SMS interactive write API cluster discovered automatically with zero route hardcoding
    const priceCluster = clustersReport.clusters.find(
      (c) => c.cluster_kind === 'low_entropy_clone' && c.entry_path === '/coupon/claim'
    );
    expect(priceCluster).toBeDefined();
    expect(priceCluster).toMatchObject({
      target_api_route: '/v1/coupon/redeem',
      session_count: 5,
      identify_rate: 0,
    });

    // Routine page-mount POST (/pricing), missing-$pageleave iOS bounces, and catch-all /:other beacons are filtered out
    expect(
      clustersReport.clusters.find(
        (c) =>
          c.cluster_kind === 'low_entropy_clone' &&
          (c.target_api_route === '/v1/product/batch-price' || c.target_api_route === '/:other')
      )
    ).toBeUndefined();

    // Hydrating with Agent benign_bot verdict downgrades severity to 'low', sinks cluster to bottom, and subtracts from suspect count
    const hydrated = hydrateAutomationClustersWithInvestigations(clustersReport, [
      {
        id: 'sinv_benign_test',
        project_id: DEFAULT_DEMO_PROJECT_ID,
        cluster_id: priceCluster!.cluster_id,
        cluster_fingerprint: 'fp_benign',
        trigger_source: 'auto_scheduler',
        status: 'completed',
        verdict: 'benign_bot',
        threat_label: '多地域可用性拨测探针',
        confidence: 88,
        what_script_is_doing: '每 15 分钟定时检查站点可用性。',
        evidence_chain: ['每小时固定 4 次拨测'],
        ruled_out_hypotheses: ['非恶意刷接口'],
        recommended_actions: ['无需拦截'],
        tool_trace: [],
        model_name: 'gemini:gemini-helium',
        prompt_tokens: 100,
        completion_tokens: 50,
        error_message: '',
        created_by: 'system:security-agent',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ]);
    const downgraded = hydrated.clusters.find((c) => c.cluster_id === priceCluster!.cluster_id);
    expect(downgraded?.severity).toBe('low');
    expect(hydrated.clusters[hydrated.clusters.length - 1].cluster_id).toBe(priceCluster!.cluster_id);
    expect(hydrated.total_suspect_sessions).toBe(7);

    // 6. AlertDispatcher.sendOneShotAlert dispatches once without spurious ALERT_RESOLVED on periodic notify([])
    const sentPayloads: string[] = [];
    const dispatcher = new AlertDispatcher({
      logger: new StructuredLogger({ service: 'test-alerts', level: 'error' }),
      feishuWebhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-one-shot',
      cooldownMs: 60_000,
      fetcher: (async (_url: string | URL | Request, init?: RequestInit) => {
        sentPayloads.push(String(init?.body || ''));
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      }) as typeof fetch,
    });
    const fired = await dispatcher.sendOneShotAlert({
      code: 'SECURITY_AGENT_MALICIOUS_CLUSTER',
      fingerprint: 'sec_agent_test_1',
      severity: 'critical',
      service: 'security-agent',
      project_id: DEFAULT_DEMO_PROJECT_ID,
      title: 'Test malicious cluster',
      message: 'Detected automated abuse',
      metric_value: '92%',
      threshold: '75%',
      hint: 'Tighten rate limit',
    });
    expect(fired).toBe(true);
    expect(sentPayloads).toHaveLength(1);
    const sweepRes = await dispatcher.notify([]);
    expect(sweepRes.resolved).toBe(0);
    expect(sentPayloads).toHaveLength(1);

    const agentCluster = clustersReport.clusters.find((c) => c.cluster_kind === 'browser_use_som');
    expect(agentCluster).toBeDefined();
    expect(agentCluster?.som_overlay_sessions).toBe(1);

    // 5. Security Agent investigation persistence + SafeSQL isolation
    const savedInv = await store.upsertSecurityAgentInvestigation(
      DEFAULT_DEMO_PROJECT_ID,
      regCluster!.cluster_id,
      {
        trigger_source: 'auto_scheduler',
        status: 'completed',
        verdict: 'malicious_automation',
        threat_label: '疑似黑产短信轰炸脚本',
        confidence: 95,
        what_script_is_doing: '单页进入注册页调用发码接口后 0.8s 内离页，未完成注册。',
        evidence_chain: ['6 个独立访客全部 0% 实名转化', '同入口 Safari 基线实名率 100%'],
        ruled_out_hypotheses: ['排除前端全站故障，因同页面 Safari 正常转化'],
        recommended_actions: ['在发码后端校验 Turnstile action 并对单号限频'],
        model_name: 'gemini:gemini-2.5-flash',
        prompt_tokens: 1200,
        completion_tokens: 340,
        created_by: 'system:security-agent',
      }
    );
    expect(savedInv.id).toMatch(/^sinv_/);
    const fetchedLatest = await store.getLatestSecurityAgentInvestigation(
      DEFAULT_DEMO_PROJECT_ID,
      regCluster!.cluster_id
    );
    expect(fetchedLatest?.verdict).toBe('malicious_automation');
    expect(fetchedLatest?.evidence_chain).toHaveLength(2);
    const batchLatest = await store.listSecurityAgentInvestigations(DEFAULT_DEMO_PROJECT_ID, {
      clusterIds: [regCluster!.cluster_id, priceCluster!.cluster_id],
    });
    expect(batchLatest).toHaveLength(1);
    const autoCount = await store.countRecentAutoInvestigations(
      DEFAULT_DEMO_PROJECT_ID,
      new Date(Date.now() - 3_600_000).toISOString()
    );
    expect(autoCount).toBe(1);

    // SafeSQL must block reading security_agent_investigations control-plane table
    await expect(
      store.runReadonlySql(DEFAULT_DEMO_PROJECT_ID, 'SELECT * FROM security_agent_investigations LIMIT 5')
    ).rejects.toThrow();
  });
});
