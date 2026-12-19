import type { ProjectEnvironment, ReplayMode } from '@prooftrace/protocol';

export const ENV_META: Record<
  ProjectEnvironment,
  { label: string; badgeClass: string; dotClass: string }
> = {
  prod: { label: 'PROD', badgeClass: 'g-badge-red', dotClass: 'g-dot-red' },
  staging: { label: 'STAGING', badgeClass: 'g-badge-amber', dotClass: 'g-dot-amber' },
  test: { label: 'TEST', badgeClass: 'g-badge-blue', dotClass: 'g-dot-blue' },
  dev: { label: 'DEV', badgeClass: 'g-badge-gray', dotClass: 'g-dot-gray' },
};

export const ENV_ORDER: readonly ProjectEnvironment[] = ['prod', 'staging', 'test', 'dev'];

export const SAMPLE_RATE_PRESETS = [10, 25, 50, 80, 100] as const;

export function sampleRateToPercent(rate: number): number {
  if (!Number.isFinite(rate)) return 20;
  const clamped = Math.max(0, Math.min(1, rate));
  return Math.round(clamped * 1000) / 10;
}

export function percentToSampleRate(pct: number): number {
  if (!Number.isFinite(pct)) return 0;
  const clamped = Math.max(0, Math.min(100, pct));
  return Math.round(clamped * 10) / 1000;
}

export function formatSampleRatePercent(rate: number): string {
  const pct = sampleRateToPercent(rate);
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

export function formatReplaySummary(mode: ReplayMode, sampleRate: number): string {
  if (mode === 'always') return '全量采样 100%';
  if (mode === 'sample') return `按比例采样 ${formatSampleRatePercent(sampleRate)}`;
  if (mode === 'on_error') return '仅异常触发';
  return '已关闭';
}

const LAST_PROJECT_STORAGE_KEY = 'prooftrace-last-project-id';

export function readLastProjectId(): string {
  try {
    return window.localStorage.getItem(LAST_PROJECT_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function writeLastProjectId(projectId: string): void {
  try {
    if (projectId) {
      window.localStorage.setItem(LAST_PROJECT_STORAGE_KEY, projectId);
    } else {
      window.localStorage.removeItem(LAST_PROJECT_STORAGE_KEY);
    }
  } catch {
    // Ignore when browser storage is unavailable.
  }
}
