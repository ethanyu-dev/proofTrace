// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectConfig } from '@prooftrace/protocol';
import { ProjectSettingsView } from '../src/ProjectSettingsView';
import { consoleApi } from '../src/api';
import {
  formatReplaySummary,
  percentToSampleRate,
  sampleRateToPercent,
} from '../src/projectMeta';

function setNativeInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('ProjectSettingsView replay sampling configuration', () => {
  let container: HTMLDivElement;
  let root: Root;

  const baseProject: ProjectConfig = {
    id: 'proj_sampling',
    name: 'Cloud Console',
    environment: 'prod',
    visibility: 'team',
    owner_user_id: 'u_owner',
    owner_name: 'Owner',
    public_api_key: 'pk_live_sampling_123456',
    allowed_origins: ['https://console.example.com'],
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

  it('converts and formats replay sampling rates accurately', () => {
    expect(sampleRateToPercent(0.2)).toBe(20);
    expect(sampleRateToPercent(0.125)).toBe(12.5);
    expect(sampleRateToPercent(1)).toBe(100);
    expect(percentToSampleRate(35.5)).toBe(0.355);
    expect(percentToSampleRate(150)).toBe(1);
    expect(percentToSampleRate(-5)).toBe(0);
    expect(formatReplaySummary('always', 1)).toBe('全量采样 100%');
    expect(formatReplaySummary('sample', 0.355)).toBe('按比例采样 35.5%');
    expect(formatReplaySummary('on_error', 0)).toBe('仅异常触发');
    expect(formatReplaySummary('off', 0)).toBe('已关闭');
  });

  it('allows setting custom sampling percentage and one-click 100% full sampling', async () => {
    const updateSpy = vi
      .spyOn(consoleApi, 'updateProject')
      .mockResolvedValue({ project: { ...baseProject, replay_mode: 'sample', replay_sample_rate: 0.355 } });
    const onProjectsChanged = vi.fn(async () => {});

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/projects/proj_sampling/settings'] },
          createElement(ProjectSettingsView, {
            project: baseProject,
            authRequired: false,
            onProjectsChanged,
            onProjectDeleted: async () => {},
          })
        )
      );
    });

    // Switch from on_error (rate=0) to sample -> defaults to 20%
    const modeSelect = container.querySelector('#edit-project-replay') as HTMLSelectElement;
    expect(modeSelect.value).toBe('on_error');

    await act(async () => {
      setNativeInputValue(modeSelect, 'sample');
    });

    const pctInput = container.querySelector('#edit-project-sample-rate') as HTMLInputElement;
    expect(pctInput).not.toBeNull();
    expect(pctInput.value).toBe('20');

    // Customize to 35.5% and save
    await act(async () => {
      setNativeInputValue(pctInput, '35.5');
    });

    const form = container.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith(
      'proj_sampling',
      expect.objectContaining({
        replay_mode: 'sample',
        replay_sample_rate: 0.355,
      })
    );

    // Click quick preset "100% 全采样" -> switches to always + rate 1
    const fullPresetBtn = Array.from(container.querySelectorAll('.v-sample-preset-btn')).find((b) =>
      b.textContent?.includes('100%')
    ) as HTMLButtonElement;
    expect(fullPresetBtn).toBeDefined();

    await act(async () => {
      fullPresetBtn.click();
    });
    expect(modeSelect.value).toBe('always');

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(updateSpy).toHaveBeenLastCalledWith(
      'proj_sampling',
      expect.objectContaining({
        replay_mode: 'always',
        replay_sample_rate: 1,
      })
    );
  });

  it('disables sampling controls for read-only viewer role', async () => {
    const viewerProject: ProjectConfig = {
      ...baseProject,
      replay_mode: 'sample',
      replay_sample_rate: 0.5,
      effective_role: 'viewer',
    };

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/projects/proj_sampling/settings'] },
          createElement(ProjectSettingsView, {
            project: viewerProject,
            authRequired: true,
            onProjectsChanged: async () => {},
            onProjectDeleted: async () => {},
          })
        )
      );
    });

    const modeSelect = container.querySelector('#edit-project-replay') as HTMLSelectElement;
    const pctInput = container.querySelector('#edit-project-sample-rate') as HTMLInputElement;
    const presetButtons = Array.from(
      container.querySelectorAll('.v-sample-preset-btn')
    ) as HTMLButtonElement[];

    expect(modeSelect.disabled).toBe(true);
    expect(pctInput.disabled).toBe(true);
    expect(pctInput.value).toBe('50');
    expect(presetButtons.every((b) => b.disabled)).toBe(true);
  });
});
