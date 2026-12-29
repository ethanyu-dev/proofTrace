// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectConfig } from '@prooftrace/protocol';
import { IntegrationGuideView } from '../src/IntegrationGuideView';

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('IntegrationGuideView network ignore allowlist configurator', () => {
  let container: HTMLDivElement;
  let root: Root;

  const project: ProjectConfig = {
    id: 'proj_guide',
    name: 'Marketing Site',
    environment: 'prod',
    visibility: 'private',
    owner_user_id: 'u_owner',
    owner_name: 'Owner',
    public_api_key: 'pk_live_guide_123456',
    allowed_origins: ['https://example.com'],
    replay_mode: 'on_error',
    replay_sample_rate: 0,
    rate_limit_qps: 100,
    retention_days: 90,
    created_at: '2026-01-01T00:00:00.000Z',
    effective_role: 'owner',
  };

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

  it('lets users toggle third-party platform presets and edit custom ignoreUrls live across snippets', async () => {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/guide?section=stability'] },
          createElement(IntegrationGuideView, {
            projects: [project],
            lastProjectId: project.id,
            authRequired: false,
          })
        )
      );
    });

    // Initially all 5 presets are active -> snippet shows default comment and default /health ignoreUrls
    expect(container.textContent).toContain('ignoreUrls: [\'/health\']');
    expect(container.textContent).not.toContain('ignoreDefaultAnalytics:');

    // Open interactive network allowlist panel
    const toggleBtn = container.querySelector(
      '[data-testid="guide-toggle-ignore-config"]'
    ) as HTMLButtonElement;
    await act(async () => {
      toggleBtn.click();
    });

    expect(
      container.querySelector('[data-testid="guide-ignore-config-panel"]')
    ).not.toBeNull();

    // Disable global_ads preset -> snippet should emit explicit subset array
    const globalAdsBtn = container.querySelector(
      '[data-testid="guide-ignore-preset-global_ads"]'
    ) as HTMLButtonElement;
    await act(async () => {
      globalAdsBtn.click();
    });

    expect(container.textContent).toContain(
      "ignoreDefaultAnalytics: ['google', 'cn_platforms', 'product_analytics', 'marketing_crm']"
    );

    // Update custom ignore allowlist -> reflected in snippets
    const customInput = container.querySelector(
      '[data-testid="guide-custom-ignore-input"]'
    ) as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(customInput, '/health, *.custom-vendor.cn, metrics.internal.io');
    });

    expect(container.textContent).toContain(
      "ignoreUrls: ['/health', '*.custom-vendor.cn', 'metrics.internal.io']"
    );

    // Clear all presets -> emits ignoreDefaultAnalytics: false
    const clearBtn = container.querySelector(
      '[data-testid="guide-ignore-clear-presets"]'
    ) as HTMLButtonElement;
    await act(async () => {
      clearBtn.click();
    });

    expect(container.textContent).toContain('ignoreDefaultAnalytics: false,');
  });
});
