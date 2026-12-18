import type { TimelineEvent } from '@prooftrace/protocol';

export type TabKey = 'overview' | 'analytics' | 'sessions' | 'behavior' | 'agent' | 'projects';
export type BehaviorMode = 'funnel' | 'user';

export const ROUTES = {
  overview: '/overview',
  analytics: '/analytics',
  sessions: '/sessions',
  sessionDetail: '/sessions/:sessionId',
  behavior: '/behavior',
  behaviorFunnel: '/behavior/funnel',
  behaviorJourney: '/behavior/journey',
  agent: '/agent',
  projects: '/projects',
} as const;

export interface ConsoleRouteTab {
  key: TabKey;
  to: string;
  matchPrefix: string;
  label: string;
  testId?: string;
}

export const CONSOLE_ROUTE_TABS: readonly ConsoleRouteTab[] = [
  {
    key: 'overview',
    to: ROUTES.overview,
    matchPrefix: ROUTES.overview,
    label: '总览看板',
  },
  {
    key: 'analytics',
    to: ROUTES.analytics,
    matchPrefix: ROUTES.analytics,
    label: '停留与模块耗时',
  },
  {
    key: 'sessions',
    to: ROUTES.sessions,
    matchPrefix: ROUTES.sessions,
    label: '会话与画面回放',
  },
  {
    key: 'behavior',
    to: ROUTES.behaviorFunnel,
    matchPrefix: ROUTES.behavior,
    label: '漏斗与用户旅程',
  },
  {
    key: 'agent',
    to: ROUTES.agent,
    matchPrefix: ROUTES.agent,
    label: 'Agent 分析台 / MCP',
  },
  {
    key: 'projects',
    to: ROUTES.projects,
    matchPrefix: ROUTES.projects,
    label: '项目管理与密钥',
    testId: 'tab-projects',
  },
];

export interface BehaviorRouteTab {
  mode: BehaviorMode;
  to: string;
  label: string;
}

export const BEHAVIOR_ROUTE_TABS: readonly BehaviorRouteTab[] = [
  { mode: 'funnel', to: ROUTES.behaviorFunnel, label: '转化漏斗' },
  { mode: 'user', to: ROUTES.behaviorJourney, label: '用户旅程' },
];

export interface SessionRouteState {
  fromAnalysis?: BehaviorMode;
  fromActorId?: string;
  resolvedActorId?: string;
  targetEvent?: TimelineEvent;
}

function normalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed || '/';
}

export function isRouteTabActive(pathname: string, matchPrefix: string): boolean {
  const normalized = normalizePathname(pathname);
  return normalized === matchPrefix || normalized.startsWith(`${matchPrefix}/`);
}

export function resolveTabFromPathname(pathname: string): TabKey {
  const normalized = normalizePathname(pathname);
  for (const tab of CONSOLE_ROUTE_TABS) {
    if (isRouteTabActive(normalized, tab.matchPrefix)) {
      return tab.key;
    }
  }
  return 'overview';
}

export function resolveBehaviorModeFromPathname(pathname: string): BehaviorMode | null {
  const normalized = normalizePathname(pathname);
  if (normalized === ROUTES.behaviorJourney || normalized.startsWith(`${ROUTES.behaviorJourney}/`)) {
    return 'user';
  }
  if (normalized === ROUTES.behavior || normalized === ROUTES.behaviorFunnel || normalized.startsWith(`${ROUTES.behaviorFunnel}/`)) {
    return 'funnel';
  }
  return null;
}

export function getPageTitleForPathname(pathname: string): string {
  const normalized = normalizePathname(pathname);
  if (normalized.startsWith(`${ROUTES.sessions}/`)) {
    return '会话回放 · ProofTrace';
  }
  const behaviorMode = resolveBehaviorModeFromPathname(normalized);
  if (behaviorMode === 'funnel') return '转化漏斗 · ProofTrace';
  if (behaviorMode === 'user') return '用户旅程 · ProofTrace';
  const activeTab = CONSOLE_ROUTE_TABS.find((t) => isRouteTabActive(normalized, t.matchPrefix));
  return activeTab ? `${activeTab.label} · ProofTrace` : 'ProofTrace — Behavior & Session Replay';
}

export function buildSessionsPath(filters?: {
  eventName?: string;
  hasErrors?: boolean;
  hasReplay?: boolean;
  q?: string;
}): string {
  const sp = new URLSearchParams();
  if (filters?.q?.trim()) sp.set('q', filters.q.trim());
  if (filters?.eventName) sp.set('event', filters.eventName);
  if (filters?.hasErrors) sp.set('errors', '1');
  if (filters?.hasReplay) sp.set('replay', '1');
  const qs = sp.toString();
  return qs ? `${ROUTES.sessions}?${qs}` : ROUTES.sessions;
}

export function buildSessionDetailPath(
  sessionId: string,
  opts?: { tabId?: string; eventId?: string }
): string {
  const sp = new URLSearchParams();
  if (opts?.tabId) sp.set('tab', opts.tabId);
  if (opts?.eventId) sp.set('event', opts.eventId);
  const base = `${ROUTES.sessions}/${encodeURIComponent(sessionId)}`;
  const qs = sp.toString();
  return qs ? `${base}?${qs}` : base;
}

export function buildJourneyPath(actorId?: string): string {
  const trimmed = actorId?.trim();
  if (!trimmed) return ROUTES.behaviorJourney;
  return `${ROUTES.behaviorJourney}?actor=${encodeURIComponent(trimmed)}`;
}

export function buildAgentPath(actorId?: string): string {
  const trimmed = actorId?.trim();
  if (!trimmed) return ROUTES.agent;
  return `${ROUTES.agent}?actor=${encodeURIComponent(trimmed)}`;
}
