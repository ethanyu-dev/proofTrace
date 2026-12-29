import type { TimelineEvent } from '@prooftrace/protocol';

export type ProjectTabKey =
  | 'overview'
  | 'analytics'
  | 'stability'
  | 'security'
  | 'sessions'
  | 'behavior'
  | 'agent'
  | 'settings';

export type WorkspaceTabKey = 'projects' | 'members' | 'tokens' | 'audit' | 'guide';
export type TabKey = ProjectTabKey | WorkspaceTabKey | 'login';
export type BehaviorMode = 'funnel' | 'user';
export type StabilityMode = 'vitals' | 'issues' | 'api';
export type SecurityMode = 'posture' | 'incidents' | 'policies' | 'audit';

export const ROUTES = {
  login: '/login',
  projects: '/projects',
  members: '/members',
  tokens: '/tokens',
  audit: '/audit',
  guide: '/guide',
  projectBase: '/projects/:projectId',
  projectOverview: '/projects/:projectId/overview',
  projectAnalytics: '/projects/:projectId/analytics',
  projectStability: '/projects/:projectId/stability',
  projectStabilityIssues: '/projects/:projectId/stability/issues',
  projectStabilityIssueDetail: '/projects/:projectId/stability/issues/:fingerprint',
  projectStabilityApi: '/projects/:projectId/stability/api',
  projectStabilityVitals: '/projects/:projectId/stability/vitals',
  projectSecurity: '/projects/:projectId/security',
  projectSecurityPosture: '/projects/:projectId/security/posture',
  projectSecurityIncidents: '/projects/:projectId/security/incidents',
  projectSecurityIncidentDetail: '/projects/:projectId/security/incidents/:fingerprint',
  projectSecurityPolicies: '/projects/:projectId/security/policies',
  projectSecurityAudit: '/projects/:projectId/security/audit',
  projectSessions: '/projects/:projectId/sessions',
  projectSessionDetail: '/projects/:projectId/sessions/:sessionId',
  projectBehavior: '/projects/:projectId/behavior',
  projectBehaviorFunnel: '/projects/:projectId/behavior/funnel',
  projectBehaviorJourney: '/projects/:projectId/behavior/journey',
  projectAgent: '/projects/:projectId/agent',
  projectSettings: '/projects/:projectId/settings',
} as const;

export const LEGACY_ROUTES = {
  overview: '/overview',
  analytics: '/analytics',
  sessions: '/sessions',
  sessionDetail: '/sessions/:sessionId',
  behavior: '/behavior',
  behaviorFunnel: '/behavior/funnel',
  behaviorJourney: '/behavior/journey',
  agent: '/agent',
} as const;

export interface ProjectRouteTab {
  key: ProjectTabKey;
  label: string;
  buildPath: (projectId: string) => string;
  testId?: string;
}

export interface WorkspaceRouteTab {
  key: WorkspaceTabKey;
  label: string;
  to: string;
  testId?: string;
}

export interface BehaviorRouteTab {
  mode: BehaviorMode;
  label: string;
  buildPath: (projectId: string) => string;
}

export interface StabilityRouteTab {
  mode: StabilityMode;
  label: string;
  buildPath: (projectId: string) => string;
}

export interface SecurityRouteTab {
  mode: SecurityMode;
  label: string;
  buildPath: (projectId: string) => string;
}

export interface SessionRouteState {
  fromAnalysis?: BehaviorMode;
  fromActorId?: string;
  resolvedActorId?: string;
  targetEvent?: TimelineEvent;
}

export interface ParsedConsoleRoute {
  scope: 'auth' | 'workspace' | 'project';
  projectId: string | null;
  tab: TabKey;
  behaviorMode: BehaviorMode | null;
  stabilityMode: StabilityMode | null;
  securityMode?: SecurityMode | null;
  issueFingerprint: string | null;
  securityFingerprint?: string | null;
  sessionId: string | null;
}

const SAFE_INTERNAL_PATH = /^\/[A-Za-z0-9_./?=&%+@:-]{0,1024}$/;

export function sanitizeLoginNext(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    !SAFE_INTERNAL_PATH.test(trimmed)
  ) {
    return null;
  }
  const pathname = normalizePathname(trimmed.split('?')[0] ?? '/');
  if (pathname === ROUTES.login || pathname.startsWith(`${ROUTES.login}/`)) {
    return null;
  }
  return trimmed;
}

export function buildLoginPath(opts?: { next?: string | null; authError?: string | null }): string {
  const sp = new URLSearchParams();
  const safeNext = sanitizeLoginNext(opts?.next);
  if (safeNext && safeNext !== '/' && safeNext !== ROUTES.projects) {
    sp.set('next', safeNext);
  }
  if (opts?.authError?.trim()) {
    sp.set('auth_error', opts.authError.trim());
  }
  const qs = sp.toString();
  return qs ? `${ROUTES.login}?${qs}` : ROUTES.login;
}

export function extractInviteTokenFromPath(pathOrSearch: string | null | undefined): string | null {
  if (!pathOrSearch) return null;
  const qIdx = pathOrSearch.indexOf('?');
  const rawQuery = qIdx >= 0 ? pathOrSearch.slice(qIdx + 1) : pathOrSearch;
  const token = new URLSearchParams(rawQuery).get('invite')?.trim();
  return token || null;
}

export function extractWorkspaceInviteTokenFromPath(
  pathOrSearch: string | null | undefined
): string | null {
  if (!pathOrSearch) return null;
  const qIdx = pathOrSearch.indexOf('?');
  const rawQuery = qIdx >= 0 ? pathOrSearch.slice(qIdx + 1) : pathOrSearch;
  const token = new URLSearchParams(rawQuery).get('ws_invite')?.trim();
  return token || null;
}

export function buildAdminAuditPath(opts?: {
  projectId?: string;
  tab?: 'access' | 'tokens' | 'control_plane' | 'ops';
}): string {
  const sp = new URLSearchParams();
  if (opts?.projectId?.trim()) sp.set('project', opts.projectId.trim());
  if (opts?.tab && opts.tab !== 'access') sp.set('tab', opts.tab);
  const qs = sp.toString();
  return qs ? `${ROUTES.audit}?${qs}` : ROUTES.audit;
}

function normalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed || '/';
}

function safeDecodeURIComponent(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function buildProjectBasePath(projectId: string): string {
  return `${ROUTES.projects}/${encodeURIComponent(projectId)}`;
}

export function buildProjectOverviewPath(projectId: string): string {
  return `${buildProjectBasePath(projectId)}/overview`;
}

export function buildProjectAnalyticsPath(projectId: string): string {
  return `${buildProjectBasePath(projectId)}/analytics`;
}

export function buildProjectStabilityIssuesPath(projectId: string): string {
  return `${buildProjectBasePath(projectId)}/stability/issues`;
}

export function buildProjectStabilityIssueDetailPath(
  projectId: string,
  fingerprint: string
): string {
  return `${buildProjectBasePath(projectId)}/stability/issues/${encodeURIComponent(fingerprint)}`;
}

export function buildProjectStabilityApiPath(
  projectId: string,
  opts?: { method?: string; route?: string }
): string {
  const base = `${buildProjectBasePath(projectId)}/stability/api`;
  const sp = new URLSearchParams();
  if (opts?.method) sp.set('method', opts.method.toUpperCase());
  if (opts?.route) sp.set('route', opts.route);
  const qs = sp.toString();
  return qs ? `${base}?${qs}` : base;
}

export function buildProjectStabilityVitalsPath(projectId: string): string {
  return `${buildProjectBasePath(projectId)}/stability/vitals`;
}

export function buildProjectSecurityPosturePath(projectId: string): string {
  return `${buildProjectBasePath(projectId)}/security/posture`;
}

export function buildProjectSecurityIncidentsPath(projectId: string): string {
  return `${buildProjectBasePath(projectId)}/security/incidents`;
}

export function buildProjectSecurityIncidentDetailPath(
  projectId: string,
  fingerprint: string
): string {
  return `${buildProjectBasePath(projectId)}/security/incidents/${encodeURIComponent(fingerprint)}`;
}

export function buildProjectSecurityPoliciesPath(projectId: string): string {
  return `${buildProjectBasePath(projectId)}/security/policies`;
}

export function buildProjectSecurityAuditPath(projectId: string): string {
  return `${buildProjectBasePath(projectId)}/security/audit`;
}

export function buildProjectSessionsPath(
  projectId: string,
  filters?: {
    eventName?: string;
    urlPath?: string;
    brand?: string;
    runtimeMode?: string;
    hours?: number;
    sortBy?: 'recent' | 'active_ms' | 'errors';
    hasErrors?: boolean;
    hasReplay?: boolean;
    meaningfulReplay?: boolean;
    q?: string;
  }
): string {
  const sp = new URLSearchParams();
  if (filters?.q?.trim()) sp.set('q', filters.q.trim());
  if (filters?.eventName) sp.set('event', filters.eventName);
  if (filters?.urlPath?.trim()) sp.set('path', filters.urlPath.trim());
  if (filters?.brand?.trim()) sp.set('brand', filters.brand.trim());
  if (filters?.runtimeMode?.trim()) sp.set('runtime', filters.runtimeMode.trim());
  if (filters?.hours && filters.hours !== 168) sp.set('hours', String(filters.hours));
  if (filters?.sortBy && filters.sortBy !== 'recent') sp.set('sort', filters.sortBy);
  if (filters?.hasErrors) sp.set('errors', '1');
  if (filters?.hasReplay === true) sp.set('replay', '1');
  else if (filters?.hasReplay === false) sp.set('replay', '0');
  if (filters?.meaningfulReplay === true) sp.set('meaningful', '1');
  else if (filters?.meaningfulReplay === false) sp.set('meaningful', '0');
  const qs = sp.toString();
  const base = `${buildProjectBasePath(projectId)}/sessions`;
  return qs ? `${base}?${qs}` : base;
}

export function buildProjectSessionDetailPath(
  projectId: string,
  sessionId: string,
  opts?: { tabId?: string; eventId?: string; offsetMs?: number }
): string {
  const sp = new URLSearchParams();
  if (opts?.tabId) sp.set('tab', opts.tabId);
  if (opts?.eventId) sp.set('event', opts.eventId);
  if (opts?.offsetMs !== undefined && Number.isFinite(opts.offsetMs) && opts.offsetMs >= 0) {
    sp.set('t', String(Math.round(opts.offsetMs)));
  }
  const base = `${buildProjectBasePath(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
  const qs = sp.toString();
  return qs ? `${base}?${qs}` : base;
}

export function buildProjectFunnelPath(projectId: string, draftParam?: string): string {
  const base = `${buildProjectBasePath(projectId)}/behavior/funnel`;
  const trimmed = draftParam?.trim();
  if (!trimmed) return base;
  return `${base}?f=${encodeURIComponent(trimmed)}`;
}

export function buildProjectJourneyPath(projectId: string, actorId?: string): string {
  const base = `${buildProjectBasePath(projectId)}/behavior/journey`;
  const trimmed = actorId?.trim();
  if (!trimmed) return base;
  return `${base}?actor=${encodeURIComponent(trimmed)}`;
}

export function buildProjectAgentPath(
  projectId: string,
  opts?: string | { actorId?: string; threadId?: string; subtab?: 'chat' | 'saved' | 'dev' }
): string {
  const base = `${buildProjectBasePath(projectId)}/agent`;
  if (!opts) return base;
  const sp = new URLSearchParams();
  if (typeof opts === 'string') {
    if (opts.trim()) {
      sp.set('actor', opts.trim());
    }
  } else {
    if (opts.actorId?.trim()) sp.set('actor', opts.actorId.trim());
    if (opts.threadId?.trim()) sp.set('thread', opts.threadId.trim());
    if (opts.subtab && opts.subtab !== 'chat') sp.set('subtab', opts.subtab);
  }
  const qs = sp.toString();
  return qs ? `${base}?${qs}` : base;
}

export function buildProjectSettingsPath(projectId: string, section?: string): string {
  const base = `${buildProjectBasePath(projectId)}/settings`;
  const trimmed = section?.trim();
  if (!trimmed) return base;
  return `${base}?section=${encodeURIComponent(trimmed)}`;
}

export const PROJECT_ROUTE_TABS: readonly ProjectRouteTab[] = [
  {
    key: 'overview',
    label: '总览',
    buildPath: buildProjectOverviewPath,
    testId: 'tab-overview',
  },
  {
    key: 'analytics',
    label: '停留与耗时',
    buildPath: buildProjectAnalyticsPath,
    testId: 'tab-analytics',
  },
  {
    key: 'stability',
    label: '稳定性与性能',
    buildPath: buildProjectStabilityVitalsPath,
    testId: 'tab-stability',
  },
  {
    key: 'security',
    label: '安全风控',
    buildPath: buildProjectSecurityPosturePath,
    testId: 'tab-security',
  },
  {
    key: 'sessions',
    label: '会话回放',
    buildPath: (pid) => buildProjectSessionsPath(pid),
    testId: 'tab-sessions',
  },
  {
    key: 'behavior',
    label: '漏斗与旅程',
    buildPath: buildProjectFunnelPath,
    testId: 'tab-behavior',
  },
  {
    key: 'agent',
    label: 'AI 分析',
    buildPath: (pid) => buildProjectAgentPath(pid),
    testId: 'tab-agent',
  },
  {
    key: 'settings',
    label: '项目设置',
    buildPath: (pid) => buildProjectSettingsPath(pid),
    testId: 'tab-settings',
  },
];

export const WORKSPACE_ROUTE_TABS: readonly WorkspaceRouteTab[] = [
  {
    key: 'projects',
    label: '全部项目',
    to: ROUTES.projects,
    testId: 'tab-projects',
  },
  {
    key: 'members',
    label: '成员',
    to: ROUTES.members,
    testId: 'tab-members',
  },
  {
    key: 'tokens',
    label: '个人 MCP 令牌',
    to: ROUTES.tokens,
    testId: 'tab-tokens',
  },
  {
    key: 'audit',
    label: '审计中心',
    to: ROUTES.audit,
    testId: 'tab-audit',
  },
  {
    key: 'guide',
    label: '接入说明',
    to: ROUTES.guide,
    testId: 'tab-guide',
  },
];

export const BEHAVIOR_ROUTE_TABS: readonly BehaviorRouteTab[] = [
  {
    mode: 'funnel',
    label: '转化漏斗',
    buildPath: buildProjectFunnelPath,
  },
  {
    mode: 'user',
    label: '用户旅程',
    buildPath: (pid) => buildProjectJourneyPath(pid),
  },
];

export const STABILITY_ROUTE_TABS: readonly StabilityRouteTab[] = [
  {
    mode: 'vitals',
    label: '性能与体验',
    buildPath: buildProjectStabilityVitalsPath,
  },
  {
    mode: 'issues',
    label: '错误追踪',
    buildPath: buildProjectStabilityIssuesPath,
  },
  {
    mode: 'api',
    label: 'API 健康',
    buildPath: (pid) => buildProjectStabilityApiPath(pid),
  },
];

export const SECURITY_ROUTE_TABS: readonly SecurityRouteTab[] = [
  {
    mode: 'posture',
    label: '安全态势',
    buildPath: buildProjectSecurityPosturePath,
  },
  {
    mode: 'incidents',
    label: '事件分诊',
    buildPath: buildProjectSecurityIncidentsPath,
  },
  {
    mode: 'policies',
    label: '风控策略与名单',
    buildPath: buildProjectSecurityPoliciesPath,
  },
  {
    mode: 'audit',
    label: '处置与审计',
    buildPath: buildProjectSecurityAuditPath,
  },
];

export function parseConsolePathname(pathname: string): ParsedConsoleRoute {
  const normalized = normalizePathname(pathname);

  if (normalized === ROUTES.login || normalized.startsWith(`${ROUTES.login}/`)) {
    return {
      scope: 'auth',
      projectId: null,
      tab: 'login',
      behaviorMode: null,
      stabilityMode: null,
      issueFingerprint: null,
      sessionId: null,
    };
  }

  if (normalized === ROUTES.members || normalized.startsWith(`${ROUTES.members}/`)) {
    return {
      scope: 'workspace',
      projectId: null,
      tab: 'members',
      behaviorMode: null,
      stabilityMode: null,
      issueFingerprint: null,
      sessionId: null,
    };
  }

  if (normalized === ROUTES.tokens || normalized.startsWith(`${ROUTES.tokens}/`)) {
    return {
      scope: 'workspace',
      projectId: null,
      tab: 'tokens',
      behaviorMode: null,
      stabilityMode: null,
      issueFingerprint: null,
      sessionId: null,
    };
  }

  if (normalized === ROUTES.audit || normalized.startsWith(`${ROUTES.audit}/`)) {
    return {
      scope: 'workspace',
      projectId: null,
      tab: 'audit',
      behaviorMode: null,
      stabilityMode: null,
      issueFingerprint: null,
      sessionId: null,
    };
  }

  if (normalized === ROUTES.guide || normalized.startsWith(`${ROUTES.guide}/`)) {
    return {
      scope: 'workspace',
      projectId: null,
      tab: 'guide',
      behaviorMode: null,
      stabilityMode: null,
      issueFingerprint: null,
      sessionId: null,
    };
  }

  if (normalized === '/' || normalized === ROUTES.projects) {
    return {
      scope: 'workspace',
      projectId: null,
      tab: 'projects',
      behaviorMode: null,
      stabilityMode: null,
      issueFingerprint: null,
      sessionId: null,
    };
  }

  const projectMatch = normalized.match(/^\/projects\/([^/]+)(?:\/(.*))?$/);
  if (projectMatch) {
    const projectId = safeDecodeURIComponent(projectMatch[1]);
    const rest = projectMatch[2] ?? '';
    const segments = rest ? rest.split('/') : [];
    const head = segments[0] ?? 'overview';

    if (head === 'analytics') {
      return {
        scope: 'project',
        projectId,
        tab: 'analytics',
        behaviorMode: null,
        stabilityMode: null,
        issueFingerprint: null,
        sessionId: null,
      };
    }
    if (head === 'stability') {
      const sub = segments[1] ?? 'vitals';
      if (sub === 'api') {
        return {
          scope: 'project',
          projectId,
          tab: 'stability',
          behaviorMode: null,
          stabilityMode: 'api',
          issueFingerprint: null,
          sessionId: null,
        };
      }
      if (sub === 'issues') {
        const fp = segments[2] ? safeDecodeURIComponent(segments[2]) : null;
        return {
          scope: 'project',
          projectId,
          tab: 'stability',
          behaviorMode: null,
          stabilityMode: 'issues',
          issueFingerprint: fp,
          sessionId: null,
        };
      }
      return {
        scope: 'project',
        projectId,
        tab: 'stability',
        behaviorMode: null,
        stabilityMode: 'vitals',
        issueFingerprint: null,
        sessionId: null,
      };
    }
    if (head === 'security') {
      const sub = segments[1] ?? 'posture';
      if (sub === 'incidents') {
        const fp = segments[2] ? safeDecodeURIComponent(segments[2]) : null;
        return {
          scope: 'project',
          projectId,
          tab: 'security',
          behaviorMode: null,
          stabilityMode: null,
          securityMode: 'incidents',
          issueFingerprint: null,
          securityFingerprint: fp,
          sessionId: null,
        };
      }
      if (sub === 'policies') {
        return {
          scope: 'project',
          projectId,
          tab: 'security',
          behaviorMode: null,
          stabilityMode: null,
          securityMode: 'policies',
          issueFingerprint: null,
          securityFingerprint: null,
          sessionId: null,
        };
      }
      if (sub === 'audit') {
        return {
          scope: 'project',
          projectId,
          tab: 'security',
          behaviorMode: null,
          stabilityMode: null,
          securityMode: 'audit',
          issueFingerprint: null,
          securityFingerprint: null,
          sessionId: null,
        };
      }
      return {
        scope: 'project',
        projectId,
        tab: 'security',
        behaviorMode: null,
        stabilityMode: null,
        securityMode: 'posture',
        issueFingerprint: null,
        securityFingerprint: null,
        sessionId: null,
      };
    }
    if (head === 'sessions') {
      const sessionId = segments[1] ? safeDecodeURIComponent(segments[1]) : null;
      return {
        scope: 'project',
        projectId,
        tab: 'sessions',
        behaviorMode: null,
        stabilityMode: null,
        issueFingerprint: null,
        sessionId,
      };
    }
    if (head === 'behavior') {
      const mode: BehaviorMode = segments[1] === 'journey' ? 'user' : 'funnel';
      return {
        scope: 'project',
        projectId,
        tab: 'behavior',
        behaviorMode: mode,
        stabilityMode: null,
        issueFingerprint: null,
        sessionId: null,
      };
    }
    if (head === 'agent') {
      return {
        scope: 'project',
        projectId,
        tab: 'agent',
        behaviorMode: null,
        stabilityMode: null,
        issueFingerprint: null,
        sessionId: null,
      };
    }
    if (head === 'settings') {
      return {
        scope: 'project',
        projectId,
        tab: 'settings',
        behaviorMode: null,
        stabilityMode: null,
        issueFingerprint: null,
        sessionId: null,
      };
    }
    return {
      scope: 'project',
      projectId,
      tab: 'overview',
      behaviorMode: null,
      stabilityMode: null,
      issueFingerprint: null,
      sessionId: null,
    };
  }

  return {
    scope: 'workspace',
    projectId: null,
    tab: 'projects',
    behaviorMode: null,
    stabilityMode: null,
    issueFingerprint: null,
    sessionId: null,
  };
}

export function resolveTabFromPathname(pathname: string): TabKey {
  return parseConsolePathname(pathname).tab;
}

export function resolveBehaviorModeFromPathname(pathname: string): BehaviorMode | null {
  return parseConsolePathname(pathname).behaviorMode;
}

export function resolveProjectIdFromPathname(pathname: string): string | null {
  return parseConsolePathname(pathname).projectId;
}

/**
 * When switching from one project to another, keep the user on the equivalent
 * feature module while cleanly dropping project-specific deep links (sessionId, actor, filters).
 */
export function buildSwitchProjectPath(currentPathname: string, targetProjectId: string): string {
  const parsed = parseConsolePathname(currentPathname);
  if (parsed.scope !== 'project') {
    return buildProjectOverviewPath(targetProjectId);
  }
  switch (parsed.tab) {
    case 'analytics':
      return buildProjectAnalyticsPath(targetProjectId);
    case 'stability':
      if (parsed.stabilityMode === 'api') return buildProjectStabilityApiPath(targetProjectId);
      if (parsed.stabilityMode === 'issues') return buildProjectStabilityIssuesPath(targetProjectId);
      return buildProjectStabilityVitalsPath(targetProjectId);
    case 'security':
      if (parsed.securityMode === 'incidents') return buildProjectSecurityIncidentsPath(targetProjectId);
      if (parsed.securityMode === 'policies') return buildProjectSecurityPoliciesPath(targetProjectId);
      if (parsed.securityMode === 'audit') return buildProjectSecurityAuditPath(targetProjectId);
      return buildProjectSecurityPosturePath(targetProjectId);
    case 'sessions':
      return buildProjectSessionsPath(targetProjectId);
    case 'behavior':
      return parsed.behaviorMode === 'user'
        ? buildProjectJourneyPath(targetProjectId)
        : buildProjectFunnelPath(targetProjectId);
    case 'agent':
      return buildProjectAgentPath(targetProjectId);
    case 'settings':
      return buildProjectSettingsPath(targetProjectId);
    case 'overview':
    default:
      return buildProjectOverviewPath(targetProjectId);
  }
}

/**
 * Map legacy flat paths (e.g. /overview, /sessions/sess_1?tab=1, /behavior/journey?actor=u1)
 * onto their project-scoped equivalents for backwards compatibility.
 */
export function buildLegacyRedirectPath(
  legacyPathname: string,
  search: string,
  targetProjectId: string
): string {
  const normalized = normalizePathname(legacyPathname);
  const suffix = search || '';
  if (normalized === LEGACY_ROUTES.overview) {
    return `${buildProjectOverviewPath(targetProjectId)}${suffix}`;
  }
  if (normalized === LEGACY_ROUTES.analytics) {
    return `${buildProjectAnalyticsPath(targetProjectId)}${suffix}`;
  }
  if (normalized === LEGACY_ROUTES.sessions) {
    return `${buildProjectSessionsPath(targetProjectId)}${suffix}`;
  }
  if (normalized.startsWith(`${LEGACY_ROUTES.sessions}/`)) {
    const rawSessionId = normalized.slice(`${LEGACY_ROUTES.sessions}/`.length);
    const sessionId = safeDecodeURIComponent(rawSessionId);
    return `${buildProjectBasePath(targetProjectId)}/sessions/${encodeURIComponent(sessionId)}${suffix}`;
  }
  if (normalized === LEGACY_ROUTES.behavior || normalized === LEGACY_ROUTES.behaviorFunnel) {
    return `${buildProjectFunnelPath(targetProjectId)}${suffix}`;
  }
  if (normalized === LEGACY_ROUTES.behaviorJourney) {
    return `${buildProjectJourneyPath(targetProjectId)}${suffix}`;
  }
  if (normalized === LEGACY_ROUTES.agent) {
    return `${buildProjectAgentPath(targetProjectId)}${suffix}`;
  }
  return ROUTES.projects;
}

export function getPageTitleForPathname(pathname: string, projectName?: string): string {
  const parsed = parseConsolePathname(pathname);
  if (parsed.scope === 'auth') {
    return '登录 · ProofTrace';
  }
  if (parsed.scope === 'workspace') {
    if (parsed.tab === 'members') return '成员管理 · ProofTrace';
    if (parsed.tab === 'tokens') return '个人 MCP 令牌 · ProofTrace';
    if (parsed.tab === 'audit') return '审计中心 · ProofTrace';
    if (parsed.tab === 'guide') return '接入说明 · ProofTrace';
    return '项目工作台 · ProofTrace';
  }

  let sectionTitle = '总览';
  if (parsed.tab === 'sessions' && parsed.sessionId) {
    sectionTitle = '会话回放详情';
  } else if (parsed.tab === 'stability') {
    sectionTitle =
      parsed.stabilityMode === 'api'
        ? 'API 健康'
        : parsed.stabilityMode === 'vitals'
          ? '性能与体验'
          : parsed.issueFingerprint
            ? '错误详情'
            : '错误追踪';
  } else if (parsed.tab === 'security') {
    sectionTitle =
      parsed.securityMode === 'incidents'
        ? parsed.securityFingerprint
          ? '安全事件详情'
          : '安全事件分诊'
        : parsed.securityMode === 'policies'
          ? '风控策略与名单'
          : parsed.securityMode === 'audit'
            ? '安全审计日志'
            : '安全态势';
  } else if (parsed.tab === 'behavior') {
    sectionTitle = parsed.behaviorMode === 'user' ? '用户旅程' : '转化漏斗';
  } else {
    const matched = PROJECT_ROUTE_TABS.find((t) => t.key === parsed.tab);
    if (matched) sectionTitle = matched.label;
  }

  return projectName
    ? `${sectionTitle} · ${projectName} · ProofTrace`
    : `${sectionTitle} · ProofTrace`;
}
