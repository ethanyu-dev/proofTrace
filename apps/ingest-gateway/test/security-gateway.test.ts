import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_DEMO_API_KEY,
  DEFAULT_DEMO_PROJECT_ID,
  DirectAsyncQueueAdapter,
  LocalFsReplayBlobStore,
  MetricsRegistry,
  SqliteUnifiedStore,
  StructuredLogger,
  AlertDispatcher,
  type StorageRuntime,
} from '@prooftrace/storage';
import { createIngestGatewayApp } from '../src/app.js';
import {
  handleEdgeOneRequest,
  type EdgeOneRequest,
} from '../../../deploy/tencent-edgeone/edge-ingest-function/src/index.js';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

describe('@prooftrace/ingest-gateway cybersecurity trust tiers & risk evaluation', () => {
  let tmpDir: string;
  let storage: StorageRuntime;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pt-sec-gw-'));
    const sqlite = new SqliteUnifiedStore({ dbPath: ':memory:', seedDemoProject: true });
    await sqlite.init();
    const blobs = new LocalFsReplayBlobStore(path.join(tmpDir, 'replays'));
    await blobs.init();
    const queue = new DirectAsyncQueueAdapter(sqlite, sqlite, false);
    const logger = new StructuredLogger({ service: 'test', level: 'error' });
    const metrics = new MetricsRegistry();
    const alerts = new AlertDispatcher({ logger });
    storage = {
      storageDriver: 'sqlite',
      analytics: sqlite,
      controlPlane: sqlite,
      blobs,
      queue,
      metrics,
      logger,
      alerts,
      checkHealth: async () => ({ ok: true, dependencies: {} }),
      close: async () => {
        metrics.close();
        await sqlite.close();
      },
    };
  });

  afterEach(async () => {
    await storage.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('clamps public pk_* trust tier to client_advisory, never stores raw IP, and upgrades sk_* to server_verified', async () => {
    const gw = createIngestGatewayApp({
      storage,
      disableRateLimit: true,
      edgeSigningSecret: 'gw-edge-secret',
    });
    const rotated = await storage.controlPlane.rotateProjectSecretKey(DEFAULT_DEMO_PROJECT_ID);
    const secretKey = rotated!.secret_key;

    // 1. Public browser request attempting to spoof server_verified + fake edge ASN header
    const spoofRes = await gw.app.request('http://localhost/v1/e', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': DEFAULT_DEMO_API_KEY,
        'X-Forwarded-For': '198.51.100.77',
        'x-pt-edge-asn': '99999', // Unsigned -> must be ignored!
      },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: Date.now(),
        context: {
          anonymous_id: 'anon_spoof_1',
          session_id: 'sess_spoof_1',
          tab_id: 't1',
        },
        events: [
          {
            event_id: crypto.randomUUID(),
            seq_id: 1,
            event_type: '$security',
            event_name: '$sec_csp_violation',
            client_ts: Date.now(),
            url: 'https://app.example.com/checkout',
            props: {
              sec_trust_tier: 'server_verified', // Attempted spoof!
              blocked_host: 'evil.tld',
              effective_directive: 'script-src',
            },
          },
        ],
      }),
    });
    expect(spoofRes.status).toBe(202);
    const spoofBody = (await spoofRes.json()) as { security_directive?: { force_replay?: boolean } };
    expect(spoofBody.security_directive).toBeDefined();

    // Verify stored event was clamped to client_advisory, has ip_hash + masked /24, NO raw IP, NO spoofed ASN
    const timeline = await storage.analytics.getSessionTimeline(DEFAULT_DEMO_PROJECT_ID, 'sess_spoof_1');
    expect(timeline).toHaveLength(1);
    expect(timeline[0].props_str.sec_trust_tier).toBe('client_advisory');
    expect(timeline[0].props_str.ip_prefix).toBe('198.51.100.0');
    expect(timeline[0].props_str.ip_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(timeline[0])).not.toContain('198.51.100.77');
    expect(timeline[0].props_str.asn).toBeUndefined();

    // 2. Server-authenticated sk_* request upgrades to server_verified
    const srvRes = await gw.app.request('http://localhost/v1/e', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': DEFAULT_DEMO_API_KEY,
        'X-Secret-Key': secretKey,
      },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: Date.now(),
        context: {
          anonymous_id: 'anon_srv_1',
          user_id: 'user_srv_1',
          session_id: 'sess_srv_1',
          tab_id: 'server',
        },
        events: [
          {
            event_id: crypto.randomUUID(),
            seq_id: 1,
            event_type: '$security',
            event_name: '$sec_auth_event',
            client_ts: Date.now(),
            url: '/api/auth/login',
            props: { auth_action: 'login', outcome: 'fail' },
          },
        ],
      }),
    });
    expect(srvRes.status).toBe(202);
    const srvTimeline = await storage.analytics.getSessionTimeline(DEFAULT_DEMO_PROJECT_ID, 'sess_srv_1');
    expect(srvTimeline[0].props_str.sec_trust_tier).toBe('server_verified');

    // Invalid X-Secret-Key must be rejected with 401
    const badSecretRes = await gw.app.request('http://localhost/v1/e', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': DEFAULT_DEMO_API_KEY,
        'X-Secret-Key': 'sk_test_invalid',
      },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: Date.now(),
        context: { anonymous_id: 'anon_bad', session_id: 'sess_bad', tab_id: 't1' },
        events: [
          {
            event_id: crypto.randomUUID(),
            seq_id: 1,
            event_type: '$security',
            event_name: '$sec_auth_event',
            client_ts: Date.now(),
            url: '/login',
          },
        ],
      }),
    });
    expect(badSecretRes.status).toBe(401);
  });

  it('serves POST /v1/risk/evaluate with X-Secret-Key auth and omits sensitive fields from /v1/config', async () => {
    const gw = createIngestGatewayApp({ storage, disableRateLimit: true });
    await storage.controlPlane.upsertProjectSecurityConfig(DEFAULT_DEMO_PROJECT_ID, {
      allowed_hosts: ['app.example.com'],
      soar_webhook_url: 'https://soar.internal/secret-hook',
    });
    const rotated = await storage.controlPlane.rotateProjectSecretKey(DEFAULT_DEMO_PROJECT_ID);
    const secretKey = rotated!.secret_key;

    await storage.controlPlane.createSecurityRiskRule(DEFAULT_DEMO_PROJECT_ID, {
      name: 'Fast Brute Block',
      rule_type: 'account_brute_force',
      enabled: true,
      mode: 'enforce',
      window_seconds: 300,
      threshold_count: 2,
      distinct_threshold: 1,
      score_weight: 85,
      action: 'block',
    });
    gw.invalidateProjectCache(DEFAULT_DEMO_API_KEY, DEFAULT_DEMO_PROJECT_ID);

    // /v1/config exposes allowed_hosts but NEVER leaks soar_webhook_url or server_secret_key_*
    const cfgRes = await gw.app.request(
      `http://localhost/v1/config?api_key=${DEFAULT_DEMO_API_KEY}`
    );
    const cfgJson = await cfgRes.json();
    expect(cfgJson.config.security.allowed_hosts).toEqual(['app.example.com']);
    expect(JSON.stringify(cfgJson)).not.toContain('soar.internal');
    expect(JSON.stringify(cfgJson)).not.toContain('sk_');

    // Reject missing X-Secret-Key on /v1/risk/evaluate
    const unauthRes = await gw.app.request('http://localhost/v1/risk/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action_type: 'login', outcome: 'fail' }),
    });
    expect(unauthRes.status).toBe(401);

    const evalReq = () =>
      gw.app.request('http://localhost/v1/risk/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Secret-Key': secretKey },
        body: JSON.stringify({
          action_type: 'login',
          outcome: 'fail',
          target_account: 'victim@example.com',
          ip: '198.51.100.88',
        }),
      });

    const firstRes = await evalReq();
    expect(firstRes.status).toBe(200);
    expect((await firstRes.json()).action).toBe('allow');

    const secondRes = await evalReq();
    expect(secondRes.status).toBe(200);
    const secondJson = await secondRes.json();
    expect(secondJson.action).toBe('block');
    expect(secondJson.risk_score).toBe(85);
  });

  it('verifies Tencent Cloud EdgeOne signed edge headers, prefers EO-Connecting-IP over spoofed XFF, and restores CN geo/ASN', async () => {
    const sharedSecret = 'eo-shared-hmac-secret-test';
    const gw = createIngestGatewayApp({
      storage,
      disableRateLimit: true,
      edgeSigningSecret: sharedSecret,
    });

    // 1. Zero-RTT OPTIONS preflight answered directly at EdgeOne PoP
    const preflightReq = new Request('https://ingest-cn.prooftrace.dev/v1/e', {
      method: 'OPTIONS',
      headers: { Origin: 'https://ppio.com', 'Access-Control-Request-Method': 'POST' },
    }) as EdgeOneRequest;
    const preflightRes = await handleEdgeOneRequest(preflightReq, {
      EDGE_SIGNING_SECRET: sharedSecret,
    });
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get('access-control-allow-origin')).toBe('https://ppio.com');

    // 2. Spoofed client headers are stripped and replaced with signed request.eo metadata
    const incoming = new Request('https://ingest-cn.prooftrace.dev/v1/e', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': DEFAULT_DEMO_API_KEY,
        'X-Forwarded-For': '10.0.0.99', // Spoofed by attacker
        'x-geo-country': 'US', // Spoofed by attacker
        'x-pt-edge-asn': '99999', // Spoofed by attacker
        'eo-bot-tag': JSON.stringify({ botScore: 18 }),
        'eo-ja4': 't13d1516h2_8daaf6152771_b186095e22b6',
      },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: Date.now(),
        context: {
          anonymous_id: 'anon_eo_1',
          session_id: 'sess_eo_1',
          tab_id: 't1',
        },
        events: [
          {
            event_id: crypto.randomUUID(),
            seq_id: 1,
            event_type: '$security',
            event_name: '$sec_bot_signal',
            client_ts: Date.now(),
            url: 'https://ppio.com/user/register',
            props: {
              anomaly_kind: 'browser_use_som_overlay',
              signal_flags: 'browser_use_som_overlay',
              som_overlay_detected: true,
              bot_kinematics_score: 75,
            },
          },
        ],
      }),
    }) as EdgeOneRequest;
    incoming.eo = {
      clientIp: '203.0.113.45',
      uuid: 'eo-req-123',
      geo: {
        asn: 4134,
        countryCodeAlpha2: 'CN',
        regionCode: 'SH',
        cityName: 'Shanghai',
        cisp: 'CHINANET',
      },
    };

    const res = await handleEdgeOneRequest(
      incoming,
      { EDGE_SIGNING_SECRET: sharedSecret },
      (url, init) => gw.app.request(String(url), init)
    );
    expect(res.status).toBe(202);

    const timeline = await storage.analytics.getSessionTimeline(DEFAULT_DEMO_PROJECT_ID, 'sess_eo_1');
    expect(timeline).toHaveLength(1);
    expect(timeline[0].country).toBe('CN');
    expect(timeline[0].region).toBe('SH');
    expect(timeline[0].props_str.ip_prefix).toBe('203.0.113.0');
    expect(timeline[0].props_str.asn).toBe('4134');
    expect(timeline[0].props_str.as_org).toBe('CHINANET');
    expect(timeline[0].props_str.tls_ja4).toBe('t13d1516h2_8daaf6152771_b186095e22b6');
    expect(timeline[0].props_str.edge_provider).toBe('tencent-edgeone');
    expect(timeline[0].props_num.edge_bot_score).toBe(18);
    expect(JSON.stringify(timeline[0])).not.toContain('203.0.113.45');
    expect(JSON.stringify(timeline[0])).not.toContain('10.0.0.99');

    // 3. Unsigned EO-Connecting-IP + X-EO-Country fallback still beats spoofed XFF and avoids LOCAL
    const fallbackRes = await gw.app.request('http://localhost/v1/e', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': DEFAULT_DEMO_API_KEY,
        'X-Forwarded-For': '10.0.0.1',
        'EO-Connecting-IP': '198.51.100.22',
        'X-EO-Country': 'CN',
        'X-EO-Region': 'BJ',
      },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: Date.now(),
        context: { anonymous_id: 'anon_eo_2', session_id: 'sess_eo_2', tab_id: 't1' },
        events: [
          {
            event_id: crypto.randomUUID(),
            seq_id: 1,
            event_type: '$security',
            event_name: '$sec_bot_signal',
            client_ts: Date.now(),
            url: 'https://ppio.com/user/register',
          },
        ],
      }),
    });
    expect(fallbackRes.status).toBe(202);
    const fbTimeline = await storage.analytics.getSessionTimeline(DEFAULT_DEMO_PROJECT_ID, 'sess_eo_2');
    expect(fbTimeline[0].country).toBe('CN');
    expect(fbTimeline[0].region).toBe('BJ');
    expect(fbTimeline[0].props_str.ip_prefix).toBe('198.51.100.0');

    // 4. Intermediate origin-pull proxy overwriting x-real-ip & localized Chinese cisp still passes HMAC verification
    const proxyHopReq = new Request('https://ingest-cn.prooftrace.dev/v1/e', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': DEFAULT_DEMO_API_KEY,
      },
      body: JSON.stringify({
        api_key: DEFAULT_DEMO_API_KEY,
        sent_at: Date.now(),
        context: { anonymous_id: 'anon_eo_3', session_id: 'sess_eo_3', tab_id: 't1' },
        events: [
          {
            event_id: crypto.randomUUID(),
            seq_id: 1,
            event_type: '$security',
            event_name: '$sec_bot_signal',
            client_ts: Date.now(),
            url: 'https://ppio.com/user/register',
          },
        ],
      }),
    }) as EdgeOneRequest;
    proxyHopReq.eo = {
      clientIp: '183.192.15.88',
      geo: {
        asn: 9808,
        countryCodeAlpha2: 'CN',
        regionCode: 'CN-SH',
        cisp: '中国移动 China Mobile',
      },
    };
    const proxyHopRes = await handleEdgeOneRequest(
      proxyHopReq,
      { EDGE_SIGNING_SECRET: sharedSecret },
      (url, init) => {
        // Simulate Railway / EdgeOne origin proxy overwriting x-real-ip with hop IP
        const h = new Headers(init?.headers);
        h.set('x-real-ip', '43.174.10.5');
        return gw.app.request(String(url), { ...init, headers: h });
      }
    );
    expect(proxyHopRes.status).toBe(202);
    const hopTimeline = await storage.analytics.getSessionTimeline(DEFAULT_DEMO_PROJECT_ID, 'sess_eo_3');
    expect(hopTimeline).toHaveLength(1);
    expect(hopTimeline[0].country).toBe('CN');
    expect(hopTimeline[0].region).toBe('CN-SH');
    expect(hopTimeline[0].props_str.ip_prefix).toBe('183.192.15.0');
    expect(hopTimeline[0].props_str.asn).toBe('9808');
    expect(hopTimeline[0].props_str.as_org).toBe('China Mobile');
    expect(hopTimeline[0].props_str.edge_provider).toBe('tencent-edgeone');
  });
});
