import type { ProjectEnvironment } from '@prooftrace/protocol';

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
