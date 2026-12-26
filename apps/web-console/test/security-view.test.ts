// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectConfig } from '@prooftrace/protocol';
import { SecurityView } from '../src/SecurityView';
import { consoleApi } from '../src/api';
import {
  buildProjectSecurityIncidentDetailPath,
  buildSwitchProjectPath,
  getPageTitleForPathname,
  parseConsolePathname,
} from '../src/routes';

const DEMO_PROJECT: ProjectConfig = {
  id: 'proj_sec',
  name: 'SecApp',
  environment: 'prod',
  visibility: 'private',
  owner_user_id: 'u1',
  owner_name: 'Owner',
  public_api_key: 'pk_live_sec_test',
  allowed_origins: ['*'],
  replay_mode: 'on_error',
  replay_sample_rate: 0,
  rate_limit_qps: 100,
  retention_days: 90,
  created_at: '2026-01-01T00:00:00.000Z',
  effective_role: 'owner',
};

describe('Web Console Security Center routes & view', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('parses security routes, switches projects cleanly, and formats page titles', () => {
    const parsed = parseConsolePathname('/projects/proj_sec/security/incidents/sec_a1b2c3d4');
    expect(parsed.tab).toBe('security');
    expect(parsed.securityMode).toBe('incidents');
    expect(parsed.securityFingerprint).toBe('sec_a1b2c3d4');

    expect(buildProjectSecurityIncidentDetailPath('proj_sec', 'sec_a1b2c3d4')).toBe(
      '/projects/proj_sec/security/incidents/sec_a1b2c3d4'
    );
    expect(buildSwitchProjectPath('/projects/proj_sec/security/policies', 'proj_b')).toBe(
      '/projects/proj_b/security/policies'
    );
    expect(getPageTitleForPathname('/projects/proj_sec/security/posture', 'SecApp')).toBe(
      '安全态势 · SecApp · ProofTrace'
    );
  });

  it('renders security posture KPIs and observed third-party domains with allowlist onboarding', async () => {
    vi.spyOn(consoleApi, 'getSecurityPosture').mockResolvedValue({
      project_id: 'proj_sec',
      from_ts_ms: 0,
      to_ts_ms: 1,
      total_events: 12,
      critical_count: 2,
      high_count: 4,
      medium_count: 5,
      low_count: 1,
      blocked_count: 3,
      challenged_count: 2,
      unique_actors: 7,
      unique_ip_hashes: 5,
      timeseries: [],
      by_category: [{ category: 'supply_chain', count: 6, high_or_critical: 4, affected_actors: 4 }],
      by_trust_tier: [{ value: 'client_advisory', count: 12, pct: 100 }],
      observed_hosts: [
        {
          host: 'unknown-widget.tld',
          channels: ['script_inject'],
          occurrences: 5,
          affected_sessions: 4,
          affected_actors: 3,
          is_allowed: false,
          last_seen_at: '2026-12-25T00:00:00.000Z',
        },
      ],
      top_risky_actors: [],
      top_risky_ips: [],
    });
    vi.spyOn(consoleApi, 'getSecurityAutomationClusters').mockResolvedValue({
      project_id: 'proj_sec',
      from_ts_ms: 0,
      to_ts_ms: 1,
      total_suspect_sessions: 42,
      clusters: [
        {
          cluster_id: 'cls_ep_demo',
          intent: 'sms_bombing_suspect',
          intent_label: '疑似短信轰炸 / 呼死你脚本',
          severity: 'critical',
          confidence: 96,
          summary: '42 个独立会话（Chrome / Windows）100% 单页直达 /user/register 调用 /v1/user/sms/*，触发后中位数 0.83s 即离页且后续提交转化率仅 0%。',
          recommended_action: '建议校验 Turnstile action/cdata 并在发码前接入风控。',
          entry_path: '/user/register',
          target_api_route: '/v1/user/sms/*',
          browser_os: 'Chrome / Windows',
          session_count: 42,
          unique_anons: 42,
          single_page_ratio: 1,
          submit_conversion_rate: 0,
          p50_post_action_exit_s: 0.83,
          p50_time_to_action_s: 16,
          avg_kinematics_score: null,
          som_overlay_sessions: 0,
          co_occurring_error: 'ScriptError at script:0:0',
          signal_flags: ['single_page_direct', 'fast_exit_0.83s', 'zero_submit_conversion'],
          first_seen_at: '2026-12-25T00:00:00.000Z',
          last_seen_at: '2026-12-25T10:38:00.000Z',
          sample_session_ids: ['sess_bomber_001'],
        },
      ],
    });
    vi.spyOn(consoleApi, 'getSecurityConfig').mockResolvedValue({
      config: {
        project_id: 'proj_sec',
        enabled: true,
        collect_csp: true,
        collect_dom_tamper: true,
        collect_sri: true,
        collect_phishing: true,
        collect_exfil: true,
        collect_bot_signals: true,
        replay_on_security: true,
        replay_min_severity: 'high',
        allowed_hosts: ['app.example.com'],
        allowed_script_domains: [],
        allowed_connect_domains: [],
        allowed_frame_ancestors: [],
        sensitive_routes: ['/checkout'],
        risk_thresholds: { observe: 30, challenge: 60, block: 80 },
        soar_webhook_url: '',
        ip_hash_salt_version: 1,
        has_server_secret_key: false,
        server_secret_key_prefix: '',
        updated_at: '2026-12-25T00:00:00.000Z',
      },
    });
    const updateSpy = vi.spyOn(consoleApi, 'updateSecurityConfig').mockResolvedValue({
      config: {
        project_id: 'proj_sec',
        enabled: true,
        collect_csp: true,
        collect_dom_tamper: true,
        collect_sri: true,
        collect_phishing: true,
        collect_exfil: true,
        collect_bot_signals: true,
        replay_on_security: true,
        replay_min_severity: 'high',
        allowed_hosts: ['app.example.com'],
        allowed_script_domains: ['unknown-widget.tld'],
        allowed_connect_domains: ['unknown-widget.tld'],
        allowed_frame_ancestors: [],
        sensitive_routes: ['/checkout'],
        risk_thresholds: { observe: 30, challenge: 60, block: 80 },
        soar_webhook_url: '',
        ip_hash_salt_version: 1,
        has_server_secret_key: false,
        server_secret_key_prefix: '',
        updated_at: '2026-12-25T00:00:00.000Z',
      },
    });

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/projects/proj_sec/security/posture'] },
          createElement(SecurityView, {
            project: DEMO_PROJECT,
            mode: 'posture',
            incidentFingerprint: null,
            onAuthExpired: vi.fn(),
          })
        )
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.querySelector('[data-testid="security-view"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="security-automation-clusters"]')).not.toBeNull();
    expect(host.textContent).toContain('疑似短信轰炸 / 呼死你脚本');
    expect(host.textContent).toContain('ScriptError at script:0:0');
    expect(host.textContent).toContain('unknown-widget.tld');
    expect(host.textContent).toContain('一键纳管基线');

    const allowBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('一键纳管基线')
    )!;
    await act(async () => allowBtn.click());
    expect(updateSpy).toHaveBeenCalledWith(
      'proj_sec',
      expect.objectContaining({
        allowed_script_domains: ['unknown-widget.tld'],
        allowed_connect_domains: ['unknown-widget.tld'],
      })
    );
  });
});
