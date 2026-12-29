import React, { Component, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  BrowserRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useInRouterContext,
  useLocation,
  useNavigate,
  useSearchParams,
} from 'react-router';
import { FolderKanban, X } from 'lucide-react';
import type {
  AuthConfig,
  CurrentUser,
  ProjectConfig,
  SessionSummary,
  TimelineEvent,
} from '@prooftrace/protocol';
import { ApiError, consoleApi, setApiCsrfToken, type SchemaResponse } from './api';
import { AmbientBackdrop } from './AmbientBackdrop';
import { ConsoleHeader } from './ConsoleHeader';
import { readLastProjectId, writeLastProjectId } from './projectMeta';
import { useTheme } from './ThemeSwitcher';
import {
  buildAdminAuditPath,
  buildLegacyRedirectPath,
  buildLoginPath,
  buildProjectAgentPath,
  buildProjectOverviewPath,
  buildProjectSecurityPosturePath,
  buildProjectSessionDetailPath,
  buildProjectSessionsPath,
  buildProjectStabilityApiPath,
  buildProjectStabilityIssueDetailPath,
  buildProjectStabilityIssuesPath,
  buildProjectStabilityVitalsPath,
  buildSwitchProjectPath,
  getPageTitleForPathname,
  LEGACY_ROUTES,
  parseConsolePathname,
  ROUTES,
  sanitizeLoginNext,
  type ProjectTabKey,
  type SessionRouteState,
  type WorkspaceTabKey,
} from './routes';

const loadLoginGate = () => import('./LoginGate').then((m) => ({ default: m.LoginGate }));
const loadProjectsPanelView = () =>
  import('./ProjectsPanelView').then((m) => ({ default: m.ProjectsPanelView }));
const loadMembersView = () =>
  import('./MembersView').then((m) => ({ default: m.MembersView }));
const loadPersonalTokensView = () =>
  import('./PersonalTokensView').then((m) => ({ default: m.PersonalTokensView }));
const loadAdminAuditView = () =>
  import('./AdminAuditView').then((m) => ({ default: m.AdminAuditView }));
const loadIntegrationGuideView = () =>
  import('./IntegrationGuideView').then((m) => ({ default: m.IntegrationGuideView }));
const loadOverviewView = () => import('./OverviewView').then((m) => ({ default: m.OverviewView }));
const loadModuleAnalyticsView = () =>
  import('./ModuleAnalyticsView').then((m) => ({ default: m.ModuleAnalyticsView }));
const loadStabilityView = () =>
  import('./StabilityView').then((m) => ({ default: m.StabilityView }));
const loadSecurityView = () =>
  import('./SecurityView').then((m) => ({ default: m.SecurityView }));
const loadSessionsListView = () =>
  import('./SessionsListView').then((m) => ({ default: m.SessionsListView }));
const loadSessionDetailView = () =>
  import('./SessionDetailView').then((m) => ({ default: m.SessionDetailView }));
const loadAgentWorkbenchView = () =>
  import('./AgentWorkbenchView').then((m) => ({ default: m.AgentWorkbenchView }));
const loadProjectSettingsView = () =>
  import('./ProjectSettingsView').then((m) => ({ default: m.ProjectSettingsView }));

const LazyLoginGate = lazy(loadLoginGate);
const LazyProjectsPanelView = lazy(loadProjectsPanelView);
const LazyMembersView = lazy(loadMembersView);
const LazyPersonalTokensView = lazy(loadPersonalTokensView);
const LazyAdminAuditView = lazy(loadAdminAuditView);
const LazyIntegrationGuideView = lazy(loadIntegrationGuideView);
const LazyOverviewView = lazy(loadOverviewView);
const LazyModuleAnalyticsView = lazy(loadModuleAnalyticsView);
const LazyStabilityView = lazy(loadStabilityView);
const LazySecurityView = lazy(loadSecurityView);
const LazySessionsListView = lazy(loadSessionsListView);
const LazySessionDetailView = lazy(loadSessionDetailView);
const LazyAgentWorkbenchView = lazy(loadAgentWorkbenchView);
const LazyProjectSettingsView = lazy(loadProjectSettingsView);

function preloadProjectTab(tabKey: ProjectTabKey): void {
  switch (tabKey) {
    case 'overview':
      void loadOverviewView();
      break;
    case 'analytics':
      void loadModuleAnalyticsView();
      break;
    case 'stability':
      void loadStabilityView();
      void import('./VitalsFrustrationView');
      break;
    case 'security':
      void loadSecurityView();
      break;
    case 'sessions':
      void loadSessionsListView();
      break;
    case 'agent':
      void loadAgentWorkbenchView();
      break;
    case 'settings':
      void loadProjectSettingsView();
      break;
  }
}

function preloadWorkspaceTab(tabKey: WorkspaceTabKey): void {
  switch (tabKey) {
    case 'projects':
      void loadProjectsPanelView();
      break;
    case 'members':
      void loadMembersView();
      break;
    case 'tokens':
      void loadPersonalTokensView();
      break;
    case 'audit':
      void loadAdminAuditView();
      break;
    case 'guide':
      void loadIntegrationGuideView();
      break;
  }
}

function RouteFallback({ label = '正在加载页面模块...' }: { label?: string }) {
  return (
    <section className="g-card" aria-busy="true">
      <div className="v-empty" role="status">
        {label}
      </div>
    </section>
  );
}

class RouteErrorBoundary extends Component<
  { resetKey: string; children: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <section className="g-card" role="alert" style={{ padding: 32, textAlign: 'center' }}>
          <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>页面模块加载失败</div>
          <div style={{ fontSize: 13, color: 'var(--ds-gray-800)', marginBottom: 16 }}>
            可能是网络波动或控制台已发布新版本，请重试或刷新页面。
          </div>
          <div style={{ display: 'inline-flex', gap: 8 }}>
            <button
              type="button"
              className="g-btn"
              onClick={() => this.setState({ hasError: false })}
            >
              重试渲染
            </button>
            <button
              type="button"
              className="g-btn g-btn-primary"
              onClick={() => window.location.reload()}
            >
              刷新页面
            </button>
          </div>
        </section>
      );
    }
    return this.props.children;
  }
}

function AgentRouteView({
  projectId,
  projectName,
  onNavigateTokens,
  onInspectActor,
  onInspectSession,
  onAuthExpired,
}: {
  projectId: string;
  projectName: string;
  onNavigateTokens: () => void;
  onInspectActor: (actorId: string) => void;
  onInspectSession: (session: Pick<SessionSummary, 'project_id' | 'session_id' | 'resolved_actor_id'>) => void;
  onAuthExpired: (err: unknown) => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const actor = searchParams.get('actor') ?? '';
  const threadId = searchParams.get('thread') ?? '';
  const rawSubtab = searchParams.get('subtab');
  const initialSubtab =
    rawSubtab === 'saved' || rawSubtab === 'dev'
      ? rawSubtab
      : actor
        ? 'dev'
        : 'chat';

  const handleRouteStateChange = useCallback(
    (next: { subtab: 'chat' | 'saved' | 'dev'; threadId: string }) => {
      setSearchParams(
        (prev) => {
          const sp = new URLSearchParams();
          if (next.subtab !== 'chat') {
            sp.set('subtab', next.subtab);
          } else if (next.threadId) {
            sp.set('thread', next.threadId);
          }
          if (next.subtab === 'dev') {
            const prevActor = prev.get('actor');
            if (prevActor) sp.set('actor', prevActor);
          }
          return sp;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  return (
    <LazyAgentWorkbenchView
      key={projectId}
      projectId={projectId}
      projectName={projectName}
      initialThreadId={threadId}
      initialSubtab={initialSubtab}
      initialNarrativeActorId={actor}
      onRouteStateChange={handleRouteStateChange}
      onNavigateTokens={onNavigateTokens}
      onInspectActor={onInspectActor}
      onInspectSession={onInspectSession}
      onAuthExpired={onAuthExpired}
    />
  );
}

function LegacyProjectRedirect({
  projects,
  projectsLoaded,
  lastProjectId,
}: {
  projects: ProjectConfig[];
  projectsLoaded: boolean;
  lastProjectId: string;
}) {
  const location = useLocation();
  if (!projectsLoaded) {
    return <RouteFallback label="正在定位项目路径..." />;
  }
  const preferredId =
    projects.find((p) => p.id === lastProjectId)?.id ?? projects[0]?.id ?? '';
  if (!preferredId) {
    return <Navigate to={ROUTES.projects} replace />;
  }
  const target = buildLegacyRedirectPath(location.pathname, location.search, preferredId);
  return <Navigate to={target} replace />;
}

function ProjectNotFoundCard({ projectId }: { projectId: string }) {
  return (
    <section className="g-card v-empty-panel" role="alert">
      <FolderKanban size={28} className="v-empty-panel-icon" />
      <div className="v-empty-panel-title">找不到该项目或暂无访问权限</div>
      <p className="v-empty-panel-desc">
        项目 <code className="geist-mono">{projectId}</code> 不存在、已被删除，或当前账号未被授予访问权限。
      </p>
      <Link to={ROUTES.projects} className="g-btn g-btn-primary">
        返回项目工作台
      </Link>
    </section>
  );
}

const ConsoleApp: React.FC = () => {
  const themeState = useTheme();
  const location = useLocation();
  const navigate = useNavigate();

  const parsedRoute = parseConsolePathname(location.pathname);
  const routeProjectId = parsedRoute.projectId;
  const activeTab = parsedRoute.tab;

  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [pendingInviteToken, setPendingInviteToken] = useState<string | null>(() =>
    new URLSearchParams(location.search).get('invite')
  );
  const [pendingWorkspaceInviteToken, setPendingWorkspaceInviteToken] = useState<string | null>(
    () => new URLSearchParams(location.search).get('ws_invite')
  );
  const [banner, setBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const redeemingInviteRef = useRef(false);
  const redeemingWsInviteRef = useRef(false);
  const manualLogoutRef = useRef(false);

  // Pick up ?invite=... or ?ws_invite=... whenever the user lands on an authenticated route
  useEffect(() => {
    const sp = new URLSearchParams(location.search);
    const token = sp.get('invite')?.trim();
    if (token && !redeemingInviteRef.current) {
      setPendingInviteToken(token);
    }
    const wsToken = sp.get('ws_invite')?.trim();
    if (wsToken && !redeemingWsInviteRef.current) {
      setPendingWorkspaceInviteToken(wsToken);
    }
  }, [location.search]);

  const [projects, setProjects] = useState<ProjectConfig[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [lastProjectId, setLastProjectId] = useState<string>(() => readLastProjectId());
  const [schema, setSchema] = useState<SchemaResponse | null>(null);
  const [sessionsBadge, setSessionsBadge] = useState<{ count: number; hasMore: boolean }>({
    count: 0,
    hasMore: false,
  });

  const activeProject = routeProjectId
    ? projects.find((p) => p.id === routeProjectId) ?? null
    : null;
  const activeProjectId = activeProject?.id ?? '';

  useEffect(() => {
    document.title = getPageTitleForPathname(location.pathname, activeProject?.name);
  }, [location.pathname, activeProject?.name]);

  // Remember last visited valid project for subtle highlighting and legacy URL redirects
  useEffect(() => {
    if (activeProjectId) {
      setLastProjectId(activeProjectId);
      writeLastProjectId(activeProjectId);
    }
  }, [activeProjectId]);

  const isAuthenticated = !authChecking && (!authConfig?.auth_required || Boolean(currentUser));

  const handleAuthExpired = useCallback((err: unknown) => {
    if (err instanceof ApiError && err.status === 401) {
      setApiCsrfToken('');
      setCurrentUser(null);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [cfg, meRes] = await Promise.all([
          consoleApi.getAuthConfig().catch(
            (): AuthConfig => ({
              feishu: false,
              local: false,
              auth_required: false,
            })
          ),
          consoleApi.getMe().catch(() => ({ user: null })),
        ]);
        if (!active) return;
        setAuthConfig(cfg);
        if (meRes.user) {
          setApiCsrfToken(meRes.user.csrf);
          setCurrentUser(meRes.user);
        } else {
          setApiCsrfToken('');
          setCurrentUser(null);
        }
      } finally {
        if (active) setAuthChecking(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const loadProjects = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const { projects: list } = await consoleApi.listProjects();
      setProjects(list);
      setProjectsLoaded(true);
    } catch (err) {
      handleAuthExpired(err);
      setProjectsLoaded(true);
    }
  }, [isAuthenticated, handleAuthExpired]);

  useEffect(() => {
    if (!isAuthenticated) return;
    void loadProjects();
  }, [isAuthenticated, loadProjects]);

  // Auto-redeem shareable invite link (?invite=inv_...) once authenticated
  useEffect(() => {
    if (!isAuthenticated || !pendingInviteToken || redeemingInviteRef.current) return;
    redeemingInviteRef.current = true;
    const token = pendingInviteToken;
    setPendingInviteToken(null);

    const nextSearch = new URLSearchParams(location.search);
    nextSearch.delete('invite');
    nextSearch.delete('auth_error');
    const qs = nextSearch.toString();
    navigate(`${location.pathname}${qs ? `?${qs}` : ''}`, { replace: true });

    void (async () => {
      try {
        const res = await consoleApi.redeemInvite(token);
        setBanner({
          kind: 'ok',
          text: `已通过邀请链接加入项目「${res.project_name}」（权限：${res.role}）`,
        });
        await loadProjects();
        navigate(buildProjectOverviewPath(res.project_id), { replace: true });
      } catch (err) {
        handleAuthExpired(err);
        setBanner({
          kind: 'err',
          text: `邀请链接兑换失败：${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        redeemingInviteRef.current = false;
      }
    })();
  }, [
    isAuthenticated,
    pendingInviteToken,
    location.pathname,
    location.search,
    loadProjects,
    handleAuthExpired,
    navigate,
  ]);

  // Auto-redeem workspace role invite link (?ws_invite=winv_...) once authenticated
  useEffect(() => {
    if (!isAuthenticated || !pendingWorkspaceInviteToken || redeemingWsInviteRef.current) return;
    redeemingWsInviteRef.current = true;
    const token = pendingWorkspaceInviteToken;
    setPendingWorkspaceInviteToken(null);

    const nextSearch = new URLSearchParams(location.search);
    nextSearch.delete('ws_invite');
    nextSearch.delete('auth_error');
    const qs = nextSearch.toString();
    navigate(`${location.pathname}${qs ? `?${qs}` : ''}`, { replace: true });

    void (async () => {
      try {
        const res = await consoleApi.redeemWorkspaceInvite(token);
        const meRes = await consoleApi.getMe().catch(() => ({ user: null }));
        if (meRes.user) {
          setApiCsrfToken(meRes.user.csrf);
          setCurrentUser(meRes.user);
        }
        await loadProjects();
        setBanner({
          kind: 'ok',
          text: res.upgraded
            ? `已接受工作区邀请，全局权限已更新为 ${res.role}。`
            : `邀请链接已确认，当前已拥有 ${res.role} 权限。`,
        });
      } catch (err) {
        handleAuthExpired(err);
        setBanner({
          kind: 'err',
          text: `工作区邀请兑换失败：${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        redeemingWsInviteRef.current = false;
      }
    })();
  }, [
    isAuthenticated,
    pendingWorkspaceInviteToken,
    location.pathname,
    location.search,
    loadProjects,
    handleAuthExpired,
    navigate,
  ]);

  // Load schema lazily only for project routes that consume custom event catalog (/sessions)
  const schemaReqSeqRef = useRef(0);
  const needsSchema = activeTab === 'sessions';
  const hasCurrentSchema = schema?.project_id === activeProjectId;

  useEffect(() => {
    if (!isAuthenticated || !activeProjectId || !needsSchema) return;
    if (hasCurrentSchema) return;

    const seq = ++schemaReqSeqRef.current;
    void consoleApi
      .getSchema(activeProjectId)
      .then((sc) => {
        if (seq !== schemaReqSeqRef.current) return;
        setSchema(sc);
      })
      .catch((err) => {
        if (seq !== schemaReqSeqRef.current) return;
        handleAuthExpired(err);
      });
  }, [
    isAuthenticated,
    activeProjectId,
    needsSchema,
    hasCurrentSchema,
    handleAuthExpired,
  ]);

  // Reset project-scoped transient state when switching projects or returning to workspace panel
  const prevProjectIdRef = useRef(activeProjectId);
  useEffect(() => {
    if (prevProjectIdRef.current === activeProjectId) return;
    prevProjectIdRef.current = activeProjectId;
    schemaReqSeqRef.current++;
    setSchema(null);
    setSessionsBadge({ count: 0, hasMore: false });
  }, [activeProjectId]);

  const handleSelectProject = useCallback(
    (nextProjectId: string) => {
      navigate(buildSwitchProjectPath(location.pathname, nextProjectId));
    },
    [location.pathname, navigate]
  );

  const handleProjectDeleted = useCallback(
    async (deletedProjectId: string) => {
      if (lastProjectId === deletedProjectId) {
        setLastProjectId('');
        writeLastProjectId('');
      }
      await loadProjects();
      setBanner({ kind: 'ok', text: '项目及其关联数据已永久删除。' });
      navigate(ROUTES.projects, { replace: true });
    },
    [lastProjectId, loadProjects, navigate]
  );

  const openSessionDetail = useCallback(
    (
      session: Pick<SessionSummary, 'project_id' | 'session_id' | 'resolved_actor_id'>,
      opts?: {
        event?: TimelineEvent;
      }
    ) => {
      if (!activeProjectId || session.project_id !== activeProjectId) return;
      const state: SessionRouteState = {
        resolvedActorId: session.resolved_actor_id,
        targetEvent: opts?.event,
      };
      navigate(
        buildProjectSessionDetailPath(activeProjectId, session.session_id, {
          tabId: opts?.event?.tab_id,
          eventId: opts?.event?.event_id,
        }),
        { state }
      );
    },
    [activeProjectId, navigate]
  );

  const openActorProfile = useCallback(
    (actorId: string) => {
      if (!activeProjectId || !actorId.trim()) return;
      navigate(buildProjectSessionsPath(activeProjectId, { q: actorId.trim() }));
    },
    [activeProjectId, navigate]
  );

  const openAgentNarrative = useCallback(
    (actorId: string) => {
      if (!activeProjectId) return;
      navigate(buildProjectAgentPath(activeProjectId, { actorId, subtab: 'dev' }));
    },
    [activeProjectId, navigate]
  );

  const openAgentChat = useCallback(() => {
    if (!activeProjectId) return;
    navigate(buildProjectAgentPath(activeProjectId));
  }, [activeProjectId, navigate]);

  const handleLogout = async () => {
    try {
      await consoleApi.logout();
    } catch {
      // ignore network errors on logout
    }
    manualLogoutRef.current = true;
    setApiCsrfToken('');
    setCurrentUser(null);
    setProjects([]);
    setProjectsLoaded(false);
    setSchema(null);
    setSessionsBadge({ count: 0, hasMore: false });
    navigate(ROUTES.login, { replace: true });
  };

  const configuredDemoUrl = (
    window as { __PROOFTRACE_CONFIG__?: { demoSiteUrl?: string } }
  ).__PROOFTRACE_CONFIG__?.demoSiteUrl;
  const demoSiteUrl = configuredDemoUrl || (import.meta.env.DEV ? 'http://localhost:5174' : '');

  if (authChecking) {
    return (
      <div className="v-shell" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ fontSize: 13, color: 'var(--ds-gray-800)' }}>正在校验登录会话...</div>
      </div>
    );
  }

  // Unauthenticated when auth is required -> dedicated /login route
  if (authConfig?.auth_required && !currentUser) {
    if (parsedRoute.scope !== 'auth') {
      if (manualLogoutRef.current) {
        return <Navigate to={ROUTES.login} replace />;
      }
      const searchParams = new URLSearchParams(location.search);
      const authError = searchParams.get('auth_error');
      searchParams.delete('auth_error');
      const cleanedQs = searchParams.toString();
      const nextTarget = `${location.pathname}${cleanedQs ? `?${cleanedQs}` : ''}`;
      return (
        <Navigate
          to={buildLoginPath({ next: nextTarget, authError })}
          replace
        />
      );
    }

    manualLogoutRef.current = false;
    return (
      <Suspense
        fallback={
          <div className="v-shell" style={{ alignItems: 'center', justifyContent: 'center' }}>
            <div style={{ fontSize: 13, color: 'var(--ds-gray-800)' }}>正在加载登录页面...</div>
          </div>
        }
      >
        <LazyLoginGate
          authConfig={authConfig}
          themeState={themeState}
          onAuthenticated={(user, nextPath) => {
            setCurrentUser(user);
            navigate(nextPath, { replace: true });
          }}
        />
      </Suspense>
    );
  }

  // Already authenticated (or open local mode without auth) visiting /login -> redirect out
  if (parsedRoute.scope === 'auth') {
    const safeNext = sanitizeLoginNext(new URLSearchParams(location.search).get('next'));
    return <Navigate to={safeNext || ROUTES.projects} replace />;
  }

  const renderProjectView = (render: (project: ProjectConfig) => React.ReactNode) => {
    if (!projectsLoaded) {
      return <RouteFallback label="正在加载项目信息..." />;
    }
    if (!activeProject) {
      return <ProjectNotFoundCard projectId={routeProjectId ?? ''} />;
    }
    return render(activeProject);
  };

  const authRequired = Boolean(authConfig?.auth_required);
  const isGlobalAdmin = !authRequired || currentUser?.role === 'admin';
  const canCreateProject =
    !authRequired ||
    !currentUser ||
    currentUser.role === 'admin' ||
    currentUser.role === 'member';

  return (
    <div className="v-shell">
      <AmbientBackdrop variant="console" />
      <ConsoleHeader
        scope={parsedRoute.scope}
        activeTab={activeTab}
        projects={projects}
        activeProject={activeProject}
        sessionsCount={sessionsBadge.count}
        sessionsCountHasMore={sessionsBadge.hasMore}
        currentUser={currentUser}
        authRequired={authRequired}
        canCreateProject={canCreateProject}
        demoSiteUrl={demoSiteUrl || undefined}
        themeState={themeState}
        onSelectProject={handleSelectProject}
        onOpenProjectsPanel={() => navigate(ROUTES.projects)}
        onCreateProject={() => {
          if (canCreateProject) navigate(`${ROUTES.projects}?create=1`);
        }}
        onPreloadProjectTab={preloadProjectTab}
        onPreloadWorkspaceTab={preloadWorkspaceTab}
        onLogout={() => void handleLogout()}
      />

      <main className="v-main">
        {banner && (
          <div
            className={`v-callout ${
              banner.kind === 'ok' ? 'v-callout-success' : 'v-callout-error'
            }`}
            role="status"
          >
            <span>{banner.text}</span>
            <button
              type="button"
              className="g-btn g-btn-ghost g-btn-sm"
              aria-label="关闭通知"
              onClick={() => setBanner(null)}
            >
              <X size={13} />
            </button>
          </div>
        )}

        <RouteErrorBoundary resetKey={`${location.pathname}:${activeProjectId}`}>
          <Suspense fallback={<RouteFallback />}>
            <Routes>
              {/* Workspace Root & Dedicated Project Selection Panel */}
              <Route
                index
                element={<Navigate to={`${ROUTES.projects}${location.search}`} replace />}
              />
              <Route
                path={ROUTES.projects}
                element={
                  <LazyProjectsPanelView
                    projects={projects}
                    lastProjectId={lastProjectId}
                    projectsLoaded={projectsLoaded}
                    canCreateProject={canCreateProject}
                    currentUser={currentUser}
                    onProjectsChanged={loadProjects}
                  />
                }
              />
              <Route
                path={ROUTES.members}
                element={
                  <LazyMembersView
                    currentUser={currentUser}
                    authRequired={authRequired}
                    onAuthExpired={handleAuthExpired}
                  />
                }
              />
              <Route
                path={ROUTES.tokens}
                element={
                  <LazyPersonalTokensView
                    currentUser={currentUser}
                    authRequired={authRequired}
                    projects={projects}
                  />
                }
              />
              <Route
                path={ROUTES.audit}
                element={
                  <LazyAdminAuditView
                    currentUser={currentUser}
                    authRequired={authRequired}
                    projects={projects}
                    onAuthExpired={handleAuthExpired}
                  />
                }
              />
              <Route
                path={ROUTES.guide}
                element={
                  <LazyIntegrationGuideView
                    projects={projects}
                    lastProjectId={lastProjectId}
                    authRequired={authRequired}
                    demoSiteUrl={demoSiteUrl || undefined}
                  />
                }
              />

              {/* Project-Scoped Module Routes (/projects/:projectId/*) */}
              <Route
                path={ROUTES.projectBase}
                element={renderProjectView((proj) => (
                  <Navigate to={buildProjectOverviewPath(proj.id)} replace />
                ))}
              />
              <Route
                path={ROUTES.projectOverview}
                element={renderProjectView((proj) => (
                  <LazyOverviewView
                    projectId={proj.id}
                    onOpenAgent={openAgentChat}
                    onSelectEvent={(eventName) =>
                      navigate(buildProjectSessionsPath(proj.id, { eventName }))
                    }
                    onSelectErrors={() =>
                      navigate(buildProjectStabilityIssuesPath(proj.id))
                    }
                    onSelectIssue={(fingerprint) =>
                      navigate(buildProjectStabilityIssueDetailPath(proj.id, fingerprint))
                    }
                    onSelectApiHealth={() =>
                      navigate(buildProjectStabilityApiPath(proj.id))
                    }
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectAnalytics}
                element={renderProjectView((proj) => (
                  <LazyModuleAnalyticsView
                    key={proj.id}
                    projectId={proj.id}
                    onInspectActor={openActorProfile}
                    onInspectNarrative={openAgentNarrative}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectStability}
                element={renderProjectView((proj) => (
                  <Navigate to={buildProjectStabilityVitalsPath(proj.id)} replace />
                ))}
              />
              <Route
                path={ROUTES.projectStabilityIssues}
                element={renderProjectView((proj) => (
                  <LazyStabilityView
                    key={proj.id}
                    project={proj}
                    mode="issues"
                    issueFingerprint={null}
                    authRequired={Boolean(authConfig?.auth_required)}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectStabilityIssueDetail}
                element={renderProjectView((proj) => (
                  <LazyStabilityView
                    key={proj.id}
                    project={proj}
                    mode="issues"
                    issueFingerprint={parsedRoute.issueFingerprint}
                    authRequired={Boolean(authConfig?.auth_required)}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectStabilityApi}
                element={renderProjectView((proj) => (
                  <LazyStabilityView
                    key={proj.id}
                    project={proj}
                    mode="api"
                    issueFingerprint={null}
                    authRequired={Boolean(authConfig?.auth_required)}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectStabilityVitals}
                element={renderProjectView((proj) => (
                  <LazyStabilityView
                    key={proj.id}
                    project={proj}
                    mode="vitals"
                    issueFingerprint={null}
                    authRequired={Boolean(authConfig?.auth_required)}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectSecurity}
                element={renderProjectView((proj) => (
                  <Navigate to={buildProjectSecurityPosturePath(proj.id)} replace />
                ))}
              />
              <Route
                path={ROUTES.projectSecurityPosture}
                element={renderProjectView((proj) => (
                  <LazySecurityView
                    key={proj.id}
                    project={proj}
                    mode="posture"
                    incidentFingerprint={null}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectSecurityIncidents}
                element={renderProjectView((proj) => (
                  <LazySecurityView
                    key={proj.id}
                    project={proj}
                    mode="incidents"
                    incidentFingerprint={null}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectSecurityIncidentDetail}
                element={renderProjectView((proj) => (
                  <LazySecurityView
                    key={proj.id}
                    project={proj}
                    mode="incidents"
                    incidentFingerprint={parsedRoute.securityFingerprint ?? null}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectSecurityPolicies}
                element={renderProjectView((proj) => (
                  <LazySecurityView
                    key={proj.id}
                    project={proj}
                    mode="policies"
                    incidentFingerprint={null}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectSecurityAudit}
                element={renderProjectView((proj) => (
                  <LazySecurityView
                    key={proj.id}
                    project={proj}
                    mode="audit"
                    incidentFingerprint={null}
                    isGlobalAdmin={isGlobalAdmin}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectSessions}
                element={renderProjectView((proj) => (
                  <LazySessionsListView
                    projectId={proj.id}
                    schema={schema}
                    onOpenSession={(s) => openSessionDetail(s)}
                    onSessionsCountChange={setSessionsBadge}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectSessionDetail}
                element={renderProjectView((proj) => (
                  <LazySessionDetailView
                    projectId={proj.id}
                    onOpenActor={openActorProfile}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectBehavior}
                element={renderProjectView((proj) => (
                  <Navigate to={buildProjectAgentPath(proj.id)} replace />
                ))}
              />
              <Route
                path={ROUTES.projectBehaviorFunnel}
                element={renderProjectView((proj) => (
                  <Navigate to={buildProjectAgentPath(proj.id)} replace />
                ))}
              />
              <Route
                path={ROUTES.projectBehaviorJourney}
                element={renderProjectView((proj) => (
                  <Navigate to={buildProjectAgentPath(proj.id)} replace />
                ))}
              />
              <Route
                path={ROUTES.projectAgent}
                element={renderProjectView((proj) => (
                  <AgentRouteView
                    key={proj.id}
                    projectId={proj.id}
                    projectName={proj.name}
                    onNavigateTokens={() => navigate(ROUTES.tokens)}
                    onInspectActor={openActorProfile}
                    onInspectSession={(s) => openSessionDetail(s)}
                    onAuthExpired={handleAuthExpired}
                  />
                ))}
              />
              <Route
                path={ROUTES.projectSettings}
                element={renderProjectView((proj) => (
                  <LazyProjectSettingsView
                    key={proj.id}
                    project={proj}
                    authRequired={authRequired}
                    isGlobalAdmin={isGlobalAdmin}
                    adminAuditPath={buildAdminAuditPath({ projectId: proj.id })}
                    demoSiteUrl={demoSiteUrl || undefined}
                    onProjectsChanged={loadProjects}
                    onProjectDeleted={handleProjectDeleted}
                  />
                ))}
              />

              {/* Legacy Flat Route Backwards-Compatible Redirects */}
              {[
                LEGACY_ROUTES.overview,
                LEGACY_ROUTES.analytics,
                LEGACY_ROUTES.sessions,
                LEGACY_ROUTES.sessionDetail,
                LEGACY_ROUTES.behavior,
                LEGACY_ROUTES.behaviorFunnel,
                LEGACY_ROUTES.behaviorJourney,
                LEGACY_ROUTES.agent,
              ].map((legacyPath) => (
                <Route
                  key={legacyPath}
                  path={legacyPath}
                  element={
                    <LegacyProjectRedirect
                      projects={projects}
                      projectsLoaded={projectsLoaded}
                      lastProjectId={lastProjectId}
                    />
                  }
                />
              ))}

              <Route path="*" element={<Navigate to={ROUTES.projects} replace />} />
            </Routes>
          </Suspense>
        </RouteErrorBoundary>
      </main>
    </div>
  );
};

export const App: React.FC = () => {
  const inRouter = useInRouterContext();
  return inRouter ? (
    <ConsoleApp />
  ) : (
    <BrowserRouter>
      <ConsoleApp />
    </BrowserRouter>
  );
};
