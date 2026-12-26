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
      agent_status: {
        configured: true,
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        auto_investigate_enabled: true,
      },
      clusters: [
        {
          cluster_id: 'cls_ep_demo',
          cluster_kind: 'low_entropy_clone',
          cluster_label: '低熵克隆写操作簇',
          severity: 'critical',
          anomaly_score: 96,
          objective_summary:
            '42 个独立会话（Chrome / Windows）100% 单页进入 /user/register 并调用 POST /v1/user/sms/*，操作后中位数 0.83s 离页，实名/登录率 0%。',
          entry_path: '/user/register',
          target_api_route: '/v1/user/sms/*',
          browser_os: 'Chrome / Windows',
          session_count: 42,
          unique_anons: 42,
          single_page_ratio: 1,
          identify_rate: 0,
          p50_post_action_exit_s: 0.83,
          p50_time_to_action_s: 16,
          avg_kinematics_score: null,
          som_overlay_sessions: 0,
          co_occurring_error: 'ScriptError at script:0:0',
          signal_flags: ['single_page_direct', 'fast_exit_0.83s', 'zero_identify_rate'],
          baseline_comparison: {
            peer_sessions: 88,
            peer_single_page_ratio: 0.25,
            peer_identify_rate: 0.48,
            peer_p50_exit_s: 94.5,
            peer_error_rate: 0.02,
          },
          first_seen_at: '2026-12-25T00:00:00.000Z',
          last_seen_at: '2026-12-25T10:38:00.000Z',
          sample_session_ids: ['sess_bomber_001'],
          latest_investigation: null,
        },
      ],
    });
    const investigateSpy = vi
      .spyOn(consoleApi, 'investigateSecurityAutomationCluster')
      .mockResolvedValue({
        cached: false,
        agent_status: {
          configured: true,
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          auto_investigate_enabled: true,
        },
        investigation: {
          id: 'sinv_demo_1',
          project_id: 'proj_sec',
          cluster_id: 'cls_ep_demo',
          cluster_fingerprint: 'fp_demo',
          trigger_source: 'manual',
          status: 'completed',
          verdict: 'malicious_automation',
          threat_label: '黑产短信轰炸 / 呼死你脚本',
          confidence: 95,
          what_script_is_doing: '脚本单页打开注册页触发短信发送后 0.83s 立即关闭页面，未做注册提交。',
          evidence_chain: ['42 个匿名访客 0% 实名转化，同入口基线实名率 48%'],
          ruled_out_hypotheses: ['排除前端全站故障，因同页非异常会话报错率仅 2%'],
          recommended_actions: ['在发码后端校验 Turnstile action/cdata 单次消费并收紧 /24 限频'],
          tool_trace: [
            {
              tool: 'get_session_narrative',
              args_summary: '{"session_id":"sess_bomber_001"}',
              duration_ms: 42,
              ok: true,
              result_summary: '4 steps',
            },
          ],
          model_name: 'gemini:gemini-2.5-flash',
          prompt_tokens: 1100,
          completion_tokens: 280,
          error_message: '',
          created_by: 'Tester',
          created_at: '2026-12-25T10:40:00.000Z',
          updated_at: '2026-12-25T10:40:00.000Z',
        },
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
    expect(host.textContent).toContain('低熵克隆写操作簇');
    expect(host.textContent).toContain('同入口对照基线');
    expect(host.textContent).toContain('机械偏离度 96');
    // Before Agent verdict completes, header badge shows neutral "待研判" instead of scary "严重/高危"
    expect(host.querySelector('[data-testid="cluster-badge-cls_ep_demo"]')?.textContent).toBe('待研判');
    expect(host.textContent).toContain('ScriptError at script:0:0');
    expect(host.textContent).toContain('unknown-widget.tld');
    expect(host.textContent).toContain('一键纳管基线');

    // Trigger Agent deep investigation and verify header badge upgrades to Agent-driven verdict
    const invBtn = host.querySelector<HTMLButtonElement>('[data-testid="investigate-cluster-cls_ep_demo"]')!;
    expect(invBtn).not.toBeNull();
    await act(async () => {
      invBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(investigateSpy).toHaveBeenCalledWith('proj_sec', 'cls_ep_demo', {
      force: false,
      hours: 24 * 7,
    });
    expect(host.querySelector('[data-testid="cluster-badge-cls_ep_demo"]')?.textContent).toBe(
      '严重 · 恶意自动化'
    );
    expect(host.querySelector('[data-testid="agent-verdict-cls_ep_demo"]')).not.toBeNull();
    expect(host.textContent).toContain('黑产短信轰炸 / 呼死你脚本');
    expect(host.textContent).toContain('gemini:gemini-2.5-flash');
    expect(host.textContent).toContain('get_session_narrative');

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
