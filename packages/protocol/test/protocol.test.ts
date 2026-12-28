import { describe, expect, it } from 'vitest';
import {
  BatchEnvelopeSchema,
  calibrateEventTimestamp,
  computePercentile,
  computeReplaySeekOffsetMs,
  deriveDefaultModuleFromPath,
  isIpAllowedByWhitelist,
  isValidIpOrCidr,
  isValidTraceUrlTemplate,
  maskIpAddress,
  MAX_PROPS_KEYS,
  mergeActiveIntervals,
  normalizeApiRoute,
  normalizeIpAddress,
  normalizeIpOrCidr,
  sanitizeProperties,
  sanitizeUrl,
  stripRouterBasename,
} from '../src/index.js';

describe('@prooftrace/protocol', () => {
  it('calibrates skewed client clocks while preserving accurate clocks', () => {
    const serverRecvTs = 1_765_856_215_000;

    // 1. Accurate client clock (within 5s tolerance) -> keeps clientTs
    const accurate = calibrateEventTimestamp({
      clientTs: serverRecvTs - 2000,
      sentAt: serverRecvTs - 100,
      serverRecvTs,
    });
    expect(accurate).toBe(serverRecvTs - 2000);

    // 2. Client clock is 2 hours fast -> reconstructs true UTC using (sentAt - clientTs)
    const twoHours = 2 * 3600 * 1000;
    const skewedFast = calibrateEventTimestamp({
      clientTs: serverRecvTs + twoHours - 3500,
      sentAt: serverRecvTs + twoHours,
      serverRecvTs,
    });
    expect(skewedFast).toBe(serverRecvTs - 3500);
  });

  it('computes rrweb seek offset with 2s preroll and floors at 0', () => {
    expect(
      computeReplaySeekOffsetMs({
        targetEventClientTs: 100_000 + 12_500,
        replayStartClientTs: 100_000,
      })
    ).toBe(10_500);

    expect(
      computeReplaySeekOffsetMs({
        targetEventClientTs: 100_000 + 800,
        replayStartClientTs: 100_000,
      })
    ).toBe(0);

    expect(
      computeReplaySeekOffsetMs({
        targetEventClientTs: 100_000,
        replayStartClientTs: 0,
      })
    ).toBe(-1);
  });

  it('redacts sensitive query parameters and masks IPv4/IPv6 addresses', () => {
    const clean = sanitizeUrl(
      'https://app.example.com/reset?token=secret123&page=2&password=abc&utm_source=x'
    );
    expect(clean.path).toBe('/reset');
    expect(clean.url).toContain('token=%5BREDACTED%5D');
    expect(clean.url).toContain('password=%5BREDACTED%5D');
    expect(clean.url).toContain('page=2');
    expect(clean.url).toContain('utm_source=x');

    expect(maskIpAddress('203.0.113.42, 10.0.0.1')).toBe('203.0.113.0');
    expect(maskIpAddress('2001:0db8:85a3:0000:0000:8a2e:0370:7334')).toBe('2001:0db8:85a3::');

    // Phase 0 privacy regressions: OAuth #hash, userinfo, invite param, compressed IPv6, PII props
    const oauthHash = sanitizeUrl('https://alice:hunter2@app.example.com/cb?invite=inv_abc123#access_token=jwt_xyz&state=ok');
    expect(oauthHash.url).not.toContain('alice');
    expect(oauthHash.url).not.toContain('hunter2');
    expect(oauthHash.url).not.toContain('inv_abc123');
    expect(oauthHash.url).not.toContain('jwt_xyz');
    expect(oauthHash.url).toContain('state=ok');

    const hashRouter = sanitizeUrl('https://app.example.com/#/reset?token=supersecret&step=2');
    expect(hashRouter.url).not.toContain('supersecret');
    expect(hashRouter.url).toContain('step=2');

    expect(maskIpAddress('::1')).toBe('::');
    expect(maskIpAddress('2001:db8::1')).toBe('2001:db8:0::');
    expect(maskIpAddress('[2001:db8::1]:443')).toBe('2001:db8:0::');
    expect(maskIpAddress('203.0.113.42:8080')).toBe('203.0.113.0');

    const scrubbed = sanitizeProperties({
      password: 'plain_password',
      authorization: 'Bearer secret',
      token_count: 150,
      bad_num: Number.NaN,
      __proto__: { polluted: true },
    });
    expect(scrubbed.props_str.password).toBe('[REDACTED]');
    expect(scrubbed.props_str.authorization).toBe('[REDACTED]');
    expect(scrubbed.props_num.token_count).toBe(150);
    expect(scrubbed.props_str.bad_num).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(scrubbed.props_str, '__proto__')).toBe(false);
  });

  it('splits custom properties into props_str/props_num and enforces 64-key guardrail', () => {
    const huge: Record<string, unknown> = {
      price: 199.5,
      is_vip: true,
      note: 'x'.repeat(3000),
    };
    for (let i = 0; i < 80; i++) {
      huge[`k_${i}`] = `v_${i}`;
    }

    const { props_str, props_num, discovered } = sanitizeProperties(huge);
    expect(props_num.price).toBe(199.5);
    expect(props_str.is_vip).toBe('true');
    expect(props_num.is_vip).toBe(1);
    expect(props_str.note.length).toBeLessThanOrEqual(2048);
    expect(discovered.length).toBe(MAX_PROPS_KEYS);
  });

  it('validates BatchEnvelopeSchema strictly', () => {
    const ok = BatchEnvelopeSchema.safeParse({
      api_key: 'pk_demo_123456',
      sent_at: Date.now(),
      context: {
        anonymous_id: 'anon_1234',
        session_id: 'sess_1234',
        tab_id: 'tab_1',
      },
      events: [
        {
          event_id: '0193ce92-0100-7000-a001-000000000001',
          seq_id: 1,
          event_type: 'custom',
          event_name: 'submit_order',
          client_ts: Date.now(),
          url: 'https://shop.example.com/checkout',
        },
      ],
    });
    expect(ok.success).toBe(true);
  });

  it('merges overlapping active intervals cleanly for multi-tab deduplication', () => {
    // Tab A: [1000, 5000] (4s), Tab B overlaps: [3000, 8000] (5s), Tab A later: [10000, 12000] (2s)
    // Merged union = [1000, 8000] (7s) + [10000, 12000] (2s) = 9000ms
    const merged = mergeActiveIntervals([
      { start: 10_000, end: 12_000 },
      { start: 1_000, end: 5_000 },
      { start: 3_000, end: 8_000 },
      { start: 9_000, end: 9_000 }, // zero-length ignored
      { start: 6_000, end: 4_000 }, // inverted ignored
    ]);
    expect(merged).toBe(9_000);
    expect(computePercentile([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000], 50)).toBe(500);
    expect(computePercentile([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000], 90)).toBe(900);
  });

  it('strips micro-frontend router basename and derives default module keys', () => {
    expect(stripRouterBasename('/product-ops/llm/product/', '/product-ops')).toBe('/llm/product');
    expect(stripRouterBasename('/product-ops', '/product-ops')).toBe('/');
    expect(stripRouterBasename('/llm/product', '/product-ops')).toBe('/llm/product');

    const resolved = deriveDefaultModuleFromPath('/product-ops/pricing/discount', '/product-ops');
    expect(resolved.normalized_path).toBe('/pricing/discount');
    expect(resolved.module_group).toBe('pricing');
    expect(resolved.module_key).toBe('pricing-discount');
  });

  it('normalizes dynamic API routes deterministically and validates trace URL templates', () => {
    expect(
      normalizeApiRoute(
        'https://api.novita.ai/api/v1/orders/982341/items/550e8400-e29b-41d4-a716-446655440000?token=xyz'
      )
    ).toBe('/api/v1/orders/:id/items/:uuid');
    expect(normalizeApiRoute('/api/v2/users/507f1f77bcf86cd799439011/profile')).toBe(
      '/api/v2/users/:id/profile'
    );
    expect(normalizeApiRoute('/v1/projects/proj_a1b2c3d4e5f6/members')).toBe(
      '/v1/projects/:id/members'
    );
    expect(normalizeApiRoute('/graphql::UpdatePricingRule')).toBe('/graphql::UpdatePricingRule');
    expect(normalizeApiRoute('/v1/orders/')).toBe('/v1/orders');

    expect(isValidTraceUrlTemplate('')).toBe(true);
    expect(isValidTraceUrlTemplate('https://grafana.internal/explore?traceId={{trace_id}}')).toBe(
      true
    );
    expect(isValidTraceUrlTemplate('javascript:alert(1)')).toBe(false);
    expect(isValidTraceUrlTemplate('data:text/html,<script>alert(1)</script>')).toBe(false);
  });

  it('normalizes IPv4/IPv6 addresses, validates CIDR entries, and matches IP whitelists strictly', () => {
    expect(normalizeIpAddress('203.0.113.10')).toBe('203.0.113.10');
    expect(normalizeIpAddress('203.0.113.10:54321')).toBe('203.0.113.10');
    expect(normalizeIpAddress('::ffff:203.0.113.10')).toBe('203.0.113.10');
    expect(normalizeIpAddress('203.0.113.10, 10.0.0.1')).toBe('203.0.113.10');
    expect(normalizeIpAddress('[2001:db8::1]:443')).toBe('2001:db8::1');
    expect(normalizeIpAddress('not-an-ip')).toBe('');

    expect(isValidIpOrCidr('203.0.113.10')).toBe(true);
    expect(isValidIpOrCidr('10.0.0.0/8')).toBe(true);
    expect(isValidIpOrCidr('2001:db8::/32')).toBe(true);
    expect(isValidIpOrCidr('203.0.113.10/33')).toBe(false);
    expect(isValidIpOrCidr('2001:db8::/129')).toBe(false);
    expect(isValidIpOrCidr('999.1.1.1')).toBe(false);
    expect(normalizeIpOrCidr('::ffff:192.168.1.5')).toBe('192.168.1.5');

    // Empty allowlist allows any IP
    expect(isIpAllowedByWhitelist('198.51.100.7', [])).toBe(true);
    expect(isIpAllowedByWhitelist('', [])).toBe(true);

    // Non-empty allowlist fails closed on empty/invalid IP
    expect(isIpAllowedByWhitelist('', ['203.0.113.10'])).toBe(false);
    expect(isIpAllowedByWhitelist('invalid', ['203.0.113.10'])).toBe(false);

    // IPv4 exact & CIDR matching (including IPv4-mapped IPv6 client sockets)
    const allowlist = ['203.0.113.10', '10.20.0.0/16', '2001:db8:abcd::/48'];
    expect(isIpAllowedByWhitelist('203.0.113.10', allowlist)).toBe(true);
    expect(isIpAllowedByWhitelist('::ffff:203.0.113.10', allowlist)).toBe(true);
    expect(isIpAllowedByWhitelist('10.20.99.42', allowlist)).toBe(true);
    expect(isIpAllowedByWhitelist('10.21.0.1', allowlist)).toBe(false);
    expect(isIpAllowedByWhitelist('2001:db8:abcd:1234::5', allowlist)).toBe(true);
    expect(isIpAllowedByWhitelist('2001:db8:9999::5', allowlist)).toBe(false);

    // ws_invite is redacted by sanitizeUrl just like invite
    const cleanWs = sanitizeUrl('https://prooftrace.dev/?ws_invite=winv_secret123&tab=1');
    expect(cleanWs.url).not.toContain('winv_secret123');
    expect(cleanWs.url).toContain('tab=1');
  });
});
