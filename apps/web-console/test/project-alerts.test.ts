// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectAlertEventRecord,
  ProjectAlertRuleRecord,
  ProjectConfig,
} from '@prooftrace/protocol';
import { ProjectSettingsView } from '../src/ProjectSettingsView';
import { formatWebhookHost, summarizeAlertCondition } from '../src/ProjectAlertsSection';
import { consoleApi } from '../src/api';

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('ProjectSettingsView stability alerts module', () => {
  let container: HTMLDivElement;
  let root: Root;

  const baseProject: ProjectConfig = {
    id: 'proj_alerts',
    name: 'Checkout Web',
    environment: 'prod',
    visibility: 'private',
    owner_user_id: 'u_owner',
    owner_name: 'Owner',
    public_api_key: 'pk_live_alerts_123456',
    allowed_origins: ['https://checkout.example.com'],
    replay_mode: 'on_error',
    replay_sample_rate: 0,
    rate_limit_qps: 100,
    retention_days: 90,
    created_at: '2026-01-01T00:00:00.000Z',
    effective_role: 'owner',
  };

  const sampleRule: ProjectAlertRuleRecord = {
    id: 'rule_1',
    project_id: 'proj_alerts',
    name: '核心下单 API 劣化',
    rule_type: 'api_degradation',
    enabled: true,
    channel: 'feishu',
    webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc-123',
    window_minutes: 15,
    cooldown_minutes: 30,
    threshold_count: 25,
    threshold_rate_pct: 5,
    threshold_latency_ms: 2500,
    brand_filter: 'brand_a',
    module_filter: '/checkout',
    api_route_filter: '/api/v1/orders',
    last_triggered_at: '2026-12-21T08:30:00.000Z',
    created_at: '2026-12-20T08:00:00.000Z',
    updated_at: '2026-12-20T08:00:00.000Z',
  };

  const sampleEvents: ProjectAlertEventRecord[] = [
    {
      id: 'ev_ok',
      rule_id: 'rule_1',
      project_id: 'proj_alerts',
      rule_type: 'api_degradation',
      severity: 'warning',
      title: '测试通知 · 核心下单 API 劣化',
      message: '这是一条测试消息',
      fingerprint: 'test:rule_1',
      metric_value: 'test',
      threshold_value: 'ok',
      delivered: true,
      delivery_error: '',
      triggered_at: '2026-12-21T08:35:00.000Z',
    },
    {
      id: 'ev_fail',
      rule_id: 'rule_1',
      project_id: 'proj_alerts',
      rule_type: 'api_degradation',
      severity: 'critical',
      title: 'API 健康劣化：POST /api/v1/orders',
      message: '综合异常率 12.5%，P95 延迟 3200ms',
      fingerprint: 'POST:/api/v1/orders',
      metric_value: 'err 12.5% / P95 3200ms',
      threshold_value: 'err >= 5% or P95 >= 2500ms',
      delivered: false,
      delivery_error: 'Feishu code 19024: Key Words Not Found',
      triggered_at: '2026-12-21T08:30:00.000Z',
    },
  ];

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderAlertsSection(project: ProjectConfig = baseProject): Promise<void> {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/projects/proj_alerts/settings?section=alerts'] },
          createElement(ProjectSettingsView, {
            project,
            authRequired: true,
            onProjectsChanged: async () => {},
            onProjectDeleted: async () => {},
          })
        )
      );
    });
  }

  it('formats alert condition summaries and webhook hosts cleanly', () => {
    expect(
      summarizeAlertCondition({
        rule_type: 'error_regression',
        window_minutes: 15,
        threshold_count: 1,
        threshold_rate_pct: 5,
        threshold_latency_ms: 2500,
      })
    ).toBe('近 15 分钟内出现任意已解决错误复发即触发');

    expect(
      summarizeAlertCondition({
        rule_type: 'error_spike',
        window_minutes: 10,
        threshold_count: 30,
        threshold_rate_pct: 5,
        threshold_latency_ms: 2500,
      })
    ).toBe('近 10 分钟内活跃报错 ≥ 30 次');

    expect(
      summarizeAlertCondition({
        rule_type: 'api_degradation',
        window_minutes: 15,
        threshold_count: 20,
        threshold_rate_pct: 3.5,
        threshold_latency_ms: 1800,
      })
    ).toBe('近 15 分钟内（样本 ≥ 20）错误率 ≥ 3.5% 或 P95 ≥ 1800ms');

    expect(
      summarizeAlertCondition({
        rule_type: 'vitals_regression',
        window_minutes: 30,
        threshold_count: 20,
        threshold_rate_pct: 25,
        threshold_latency_ms: 2500,
      })
    ).toBe('近 30 分钟内（样本 ≥ 20）LCP P75 ≥ 2500ms 或 Poor ≥ 25%');

    expect(formatWebhookHost('https://open.feishu.cn/open-apis/bot/v2/hook/secret')).toBe(
      'open.feishu.cn/open-apis/…'
    );
    expect(formatWebhookHost('https://open.feishu.cn/••••••')).toBe('open.feishu.cn/••••••');
    expect(formatWebhookHost('https://hooks.example.com')).toBe('hooks.example.com');
  });

  it('auto-opens composer when empty, adapts fields per rule type, validates webhook, and creates rule', async () => {
    vi.spyOn(consoleApi, 'listProjectAlertRules').mockResolvedValue({
      project_id: 'proj_alerts',
      rules: [],
      recent_events: [],
    });
    const createSpy = vi
      .spyOn(consoleApi, 'createProjectAlertRule')
      .mockResolvedValue({ rule: sampleRule });

    await renderAlertsSection();

    // Editor opens automatically when no rules exist
    expect(container.querySelector('[data-testid="alert-rule-editor"]')).not.toBeNull();
    // Default type is error_spike -> threshold count visible, rate/latency hidden
    expect(container.querySelector('#alert-rule-count')).not.toBeNull();
    expect(container.querySelector('#alert-rule-rate')).toBeNull();

    // Switch to error_regression -> count field hidden (no misleading count threshold)
    await act(async () => {
      (container.querySelector('[data-testid="alert-type-error_regression"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('#alert-rule-count')).toBeNull();
    expect(
      container.querySelector('[data-testid="alert-condition-preview"]')?.textContent
    ).toContain('任意已解决错误复发即触发');

    // Switch to vitals_regression -> shows min samples, LCP P75, and Poor rate %
    await act(async () => {
      (container.querySelector('[data-testid="alert-type-vitals_regression"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('#alert-rule-count')).not.toBeNull();
    expect(container.querySelector('#alert-rule-latency')).not.toBeNull();
    expect(container.querySelector('#alert-rule-rate')).not.toBeNull();
    expect((container.querySelector('#alert-rule-rate') as HTMLInputElement).value).toBe('25');

    // Switch to api_degradation -> shows API route filter and resets default rate to 5%
    await act(async () => {
      (container.querySelector('[data-testid="alert-type-api_degradation"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('#alert-rule-api-route')).not.toBeNull();
    expect((container.querySelector('#alert-rule-rate') as HTMLInputElement).value).toBe('5');

    // Invalid localhost webhook should be rejected client-side without calling API
    const nameInput = container.querySelector('#alert-rule-name') as HTMLInputElement;
    const webhookInput = container.querySelector('#alert-rule-webhook') as HTMLInputElement;
    const form = container.querySelector('form') as HTMLFormElement;

    await act(async () => {
      setNativeInputValue(nameInput, '核心下单 API 劣化');
      setNativeInputValue(webhookInput, 'http://localhost:8080/hook');
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('禁止 localhost');

    // Clearing window input falls back to default (15m) instead of clamping Number('') -> 0 -> 1m
    const windowInput = container.querySelector('#alert-rule-window') as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(windowInput, '');
    });
    expect(
      container.querySelector('[data-testid="alert-condition-preview"]')?.textContent
    ).toContain('近 15 分钟');

    // Valid webhook + filters -> submits exact payload
    await act(async () => {
      setNativeInputValue(webhookInput, 'https://open.feishu.cn/open-apis/bot/v2/hook/abc-123');
      setNativeInputValue(
        container.querySelector('#alert-rule-api-route') as HTMLInputElement,
        '/api/v1/orders'
      );
      setNativeInputValue(
        container.querySelector('#alert-rule-brand') as HTMLInputElement,
        'brand_a'
      );
      setNativeInputValue(
        container.querySelector('#alert-rule-module') as HTMLInputElement,
        '/checkout'
      );
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith(
      'proj_alerts',
      expect.objectContaining({
        name: '核心下单 API 劣化',
        rule_type: 'api_degradation',
        channel: 'feishu',
        webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc-123',
        window_minutes: 15,
        cooldown_minutes: 30,
        threshold_count: 20,
        threshold_rate_pct: 5,
        threshold_latency_ms: 2500,
        brand_filter: 'brand_a',
        module_filter: '/checkout',
        api_route_filter: '/api/v1/orders',
      })
    );
  });

  it('supports editing, toggling, testing, evaluating, inline delete confirmation, and log filtering', async () => {
    vi.spyOn(consoleApi, 'listProjectAlertRules').mockResolvedValue({
      project_id: 'proj_alerts',
      rules: [sampleRule],
      recent_events: sampleEvents,
    });
    const updateSpy = vi
      .spyOn(consoleApi, 'updateProjectAlertRule')
      .mockResolvedValue({ rule: { ...sampleRule, threshold_rate_pct: 8 } });
    const testSpy = vi.spyOn(consoleApi, 'testProjectAlertRule').mockResolvedValue({
      delivered: true,
      event: sampleEvents[0]!,
    });
    const evalSpy = vi.spyOn(consoleApi, 'evaluateProjectAlertRules').mockResolvedValue({
      evaluated_rules: 1,
      triggered_events: [],
    });
    const deleteSpy = vi
      .spyOn(consoleApi, 'deleteProjectAlertRule')
      .mockResolvedValue({ deleted: true, id: 'rule_1' });

    await renderAlertsSection();

    // Editor stays collapsed by default when rules already exist
    expect(container.querySelector('[data-testid="alert-rule-editor"]')).toBeNull();
    const row = container.querySelector('[data-testid="alert-rule-row-rule_1"]')!;
    expect(row.textContent).toContain('核心下单 API 劣化');
    expect(row.textContent).toContain('品牌: brand_a');
    expect(row.textContent).toContain('模块: /checkout');
    expect(row.textContent).toContain('路由: /api/v1/orders');

    // Failed delivery error reason is rendered visibly in logs
    const logsCard = container.querySelector('[data-testid="alert-delivery-logs-card"]')!;
    expect(logsCard.textContent).toContain('Feishu code 19024: Key Words Not Found');

    // Filter logs to "失败" only
    const failFilterBtn = Array.from(logsCard.querySelectorAll('.g-segmented button')).find((b) =>
      b.textContent?.includes('失败')
    ) as HTMLButtonElement;
    await act(async () => {
      failFilterBtn.click();
    });
    expect(logsCard.querySelectorAll('.v-alert-log-item')).toHaveLength(1);
    expect(logsCard.textContent).not.toContain('测试通知 · 核心下单 API 劣化');

    // Evaluate now
    await act(async () => {
      (container.querySelector('[data-testid="evaluate-alerts-btn"]') as HTMLButtonElement).click();
    });
    expect(evalSpy).toHaveBeenCalledWith('proj_alerts', false);

    // Toggle switch
    await act(async () => {
      (container.querySelector('[data-testid="toggle-rule-rule_1"]') as HTMLButtonElement).click();
    });
    expect(updateSpy).toHaveBeenCalledWith('proj_alerts', 'rule_1', { enabled: false });

    // Test delivery
    await act(async () => {
      (container.querySelector('[data-testid="test-rule-rule_1"]') as HTMLButtonElement).click();
    });
    expect(testSpy).toHaveBeenCalledWith('proj_alerts', 'rule_1');

    // Edit rule -> opens pre-filled editor and submits PATCH
    await act(async () => {
      (container.querySelector('[data-testid="edit-rule-rule_1"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="alert-rule-editor"]')).not.toBeNull();
    const rateInput = container.querySelector('#alert-rule-rate') as HTMLInputElement;
    expect(rateInput.value).toBe('5');
    await act(async () => {
      setNativeInputValue(rateInput, '8');
    });
    const form = container.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(updateSpy).toHaveBeenLastCalledWith(
      'proj_alerts',
      'rule_1',
      expect.objectContaining({
        name: '核心下单 API 劣化',
        threshold_rate_pct: 8,
      })
    );

    // Inline delete requires 2nd click confirmation
    await act(async () => {
      (container.querySelector('[data-testid="delete-rule-rule_1"]') as HTMLButtonElement).click();
    });
    expect(deleteSpy).not.toHaveBeenCalled();
    const confirmBtn = container.querySelector(
      '[data-testid="confirm-delete-rule-rule_1"]'
    ) as HTMLButtonElement;
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn.click();
    });
    expect(deleteSpy).toHaveBeenCalledWith('proj_alerts', 'rule_1');
  });

  it('hides edit and creation actions in viewer read-only mode', async () => {
    vi.spyOn(consoleApi, 'listProjectAlertRules').mockResolvedValue({
      project_id: 'proj_alerts',
      rules: [{ ...sampleRule, webhook_url: 'https://open.feishu.cn/••••••' }],
      recent_events: sampleEvents,
    });

    await renderAlertsSection({ ...baseProject, effective_role: 'viewer' });

    expect(container.querySelector('[data-testid="alert-rule-editor"]')).toBeNull();
    expect(container.querySelector('[data-testid="toggle-create-alert-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="evaluate-alerts-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="toggle-rule-rule_1"]')).toBeNull();
    expect(container.querySelector('[data-testid="edit-rule-rule_1"]')).toBeNull();
    expect(container.querySelector('[data-testid="delete-rule-rule_1"]')).toBeNull();
    expect(container.textContent).toContain('open.feishu.cn/••••••');
  });
});
