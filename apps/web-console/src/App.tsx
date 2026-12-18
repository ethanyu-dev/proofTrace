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
import {
  Activity,
  ArrowUpRight,
  Check,
  Clock,
  Copy,
  FolderKanban,
  GitBranch,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Sparkles,
  Video,
  X,
} from 'lucide-react';
import type {
  AuthConfig,
  CurrentUser,
  ProjectConfig,
  SessionSummary,
  TimelineEvent,
} from '@prooftrace/protocol';
import { ApiError, consoleApi, setApiCsrfToken, type SchemaResponse } from './api';
import { BrandLogo } from './BrandLogo';
import { ThemeSwitcher, useTheme } from './ThemeSwitcher';
import { useAnalysisIntro, type IntroNavigation } from './useAnalysisIntro';
import {
  buildAgentPath,
  buildJourneyPath,
  buildSessionDetailPath,
  buildSessionsPath,
  CONSOLE_ROUTE_TABS,
  getPageTitleForPathname,
  resolveBehaviorModeFromPathname,
  resolveTabFromPathname,
  ROUTES,
  type BehaviorMode,
  type SessionRouteState,
  type TabKey,
} from './routes';

const loadLoginGate = () => import('./LoginGate').then((m) => ({ default: m.LoginGate }));
const loadOverviewView = () => import('./OverviewView').then((m) => ({ default: m.OverviewView }));
const loadModuleAnalyticsView = () =>
  import('./ModuleAnalyticsView').then((m) => ({ default: m.ModuleAnalyticsView }));
const loadSessionsListView = () =>
  import('./SessionsListView').then((m) => ({ default: m.SessionsListView }));
const loadSessionDetailView = () =>
  import('./SessionDetailView').then((m) => ({ default: m.SessionDetailView }));
const loadBehaviorAnalysisView = () =>
  import('./BehaviorAnalysisView').then((m) => ({ default: m.BehaviorAnalysisView }));
const loadAgentWorkbenchView = () =>
  import('./AgentWorkbenchView').then((m) => ({ default: m.AgentWorkbenchView }));
const loadProjectsWorkspaceView = () =>
  import('./ProjectsWorkspaceView').then((m) => ({ default: m.ProjectsWorkspaceView }));

const LazyLoginGate = lazy(loadLoginGate);
const LazyOverviewView = lazy(loadOverviewView);
const LazyModuleAnalyticsView = lazy(loadModuleAnalyticsView);
const LazySessionsListView = lazy(loadSessionsListView);
const LazySessionDetailView = lazy(loadSessionDetailView);
const LazyBehaviorAnalysisView = lazy(loadBehaviorAnalysisView);
const LazyAgentWorkbenchView = lazy(loadAgentWorkbenchView);
const LazyProjectsWorkspaceView = lazy(loadProjectsWorkspaceView);

function preloadTab(tabKey: TabKey): void {
  switch (tabKey) {
    case 'overview':
      void loadOverviewView();
      break;
    case 'analytics':
      void loadModuleAnalyticsView();
      break;
    case 'sessions':
      void loadSessionsListView();
      break;
    case 'behavior':
      void loadBehaviorAnalysisView();
      void import('./FunnelView');
      break;
    case 'agent':
      void loadAgentWorkbenchView();
      break;
    case 'projects':
      void loadProjectsWorkspaceView();
      break;
  }
}

const TAB_ICONS: Record<TabKey, React.ComponentType<{ size?: number }>> = {
  overview: Activity,
  analytics: Clock,
  sessions: Video,
  behavior: GitBranch,
  agent: Sparkles,
  projects: FolderKanban,
};

function RouteFallback({ label = '正在加载页面模块...' }: { label?: string }) {
  return (
    <section className="g-card" aria-busy="true">
      <div className="v-empty" role="status">{label}</div>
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
  refreshVersion,
  onNavigateProjects,
}: {
  projectId: string;
  refreshVersion: number;
  onNavigateProjects: () => void;
}) {
  const [searchParams] = useSearchParams();
  const actor = searchParams.get('actor') ?? '';
  return (
    <LazyAgentWorkbenchView
      projectId={projectId}
      refreshVersion={refreshVersion}
      initialNarrativeActorId={actor}
      onNavigateProjects={onNavigateProjects}
    />
  );
}

const ConsoleApp: React.FC = () => {
  const { theme, setTheme } = useTheme();
  const location = useLocation();
  const navigate = useNavigate();

  const activeTab = resolveTabFromPathname(location.pathname);
  const behaviorMode = resolveBehaviorModeFromPathname(location.pathname);
  const isBehaviorRoute = activeTab === 'behavior';
  const [lastBehaviorMode, setLastBehaviorMode] = useState<BehaviorMode>(behaviorMode ?? 'funnel');

  useEffect(() => {
    if (behaviorMode) setLastBehaviorMode(behaviorMode);
  }, [behaviorMode]);

  useEffect(() => {
    document.title = getPageTitleForPathname(location.pathname);
  }, [location.pathname]);

  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [authError, setAuthError] = useState<string | null>(() =>
    new URLSearchParams(location.search).get('auth_error')
  );
  const [pendingInviteToken, setPendingInviteToken] = useState<string | null>(() =>
    new URLSearchParams(location.search).get('invite')
  );
  const [inviteBanner, setInviteBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null
  );
  const redeemingInviteRef = useRef(false);

  const [projects, setProjects] = useState<ProjectConfig[]>([]);
  const [projectId, setProjectId] = useState<string>('');
  const [schema, setSchema] = useState<SchemaResponse | null>(null);
  const [sessionsCount, setSessionsCount] = useState(0);
  const [routeLoading, setRouteLoading] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);

  const [refreshVersions, setRefreshVersions] = useState({
    overview: 0,
    analytics: 0,
    sessions: 0,
    user: 0,
    funnel: 0,
    agent: 0,
    schema: 0,
  });

  // Only load and mount the behavior chunk once the user opens /behavior/*
  const [behaviorMounted, setBehaviorMounted] = useState(isBehaviorRoute);
  useEffect(() => {
    if (isBehaviorRoute) setBehaviorMounted(true);
  }, [isBehaviorRoute]);

  const [showGuide, setShowGuide] = useState(false);
  const intro = useAnalysisIntro(currentUser?.id);
  const introNav: IntroNavigation | undefined =
    intro.active && !showGuide
      ? {
          onNavigate(step) {
            if (step === 3) {
              navigate(ROUTES.behaviorJourney);
            } else {
              intro.setStep(step);
              navigate(ROUTES.behaviorFunnel);
            }
          },
          onDismiss: intro.dismiss,
        }
      : undefined;

  const startIntro = useCallback(() => {
    setShowGuide(false);
    intro.start();
    navigate(ROUTES.behaviorFunnel);
  }, [intro, navigate]);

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

  const loadProjects = useCallback(
    async (preferredProjectId?: string) => {
      if (!isAuthenticated) return;
      try {
        const { projects: list } = await consoleApi.listProjects();
        setProjects(list);
        setProjectId((prev) => {
          if (preferredProjectId && list.some((p) => p.id === preferredProjectId)) {
            return preferredProjectId;
          }
          if (prev && list.some((p) => p.id === prev)) {
            return prev;
          }
          return list[0]?.id ?? '';
        });
        if (list.length === 0) {
          navigate(ROUTES.projects, { replace: true });
        }
      } catch (err) {
        handleAuthExpired(err);
      }
    },
    [isAuthenticated, handleAuthExpired, navigate]
  );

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
        setInviteBanner({
          kind: 'ok',
          text: `已通过邀请链接加入项目「${res.project_name}」（权限：${res.role}）`,
        });
        await loadProjects(res.project_id);
        navigate(ROUTES.overview, { replace: true });
      } catch (err) {
        handleAuthExpired(err);
        setInviteBanner({
          kind: 'err',
          text: `邀请链接兑换失败：${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        redeemingInviteRef.current = false;
      }
    })();
  }, [isAuthenticated, pendingInviteToken, location.pathname, location.search, loadProjects, handleAuthExpired, navigate]);

  // Load schema lazily only for routes that consume custom event catalog (/sessions & /behavior/*)
  const schemaReqSeqRef = useRef(0);
  const needsSchema = activeTab === 'sessions' || activeTab === 'behavior';
  const hasCurrentSchema = schema?.project_id === projectId;

  useEffect(() => {
    if (!isAuthenticated || !projectId || !needsSchema) return;
    if (hasCurrentSchema && refreshVersions.schema === 0) return;

    const seq = ++schemaReqSeqRef.current;
    void consoleApi
      .getSchema(projectId)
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
    projectId,
    needsSchema,
    hasCurrentSchema,
    refreshVersions.schema,
    handleAuthExpired,
  ]);

  // Reset project-scoped state when switching projects
  const prevProjectIdRef = useRef(projectId);
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return;
    const hadPrevious = Boolean(prevProjectIdRef.current);
    prevProjectIdRef.current = projectId;

    schemaReqSeqRef.current++;
    setSchema(null);
    setSessionsCount(0);
    setShowGuide(false);
    setBehaviorMounted(isBehaviorRoute);

    if (!hadPrevious) return;

    // Leave project-specific deep links cleanly when switching to a different project
    if (location.pathname.startsWith(`${ROUTES.sessions}/`)) {
      navigate(ROUTES.sessions, { replace: true });
    } else if (location.pathname === ROUTES.sessions && location.search) {
      navigate(ROUTES.sessions, { replace: true });
    } else if (
      (location.pathname === ROUTES.behaviorJourney || location.pathname === ROUTES.agent) &&
      new URLSearchParams(location.search).has('actor')
    ) {
      navigate(location.pathname, { replace: true });
    }
  }, [projectId, isBehaviorRoute, location.pathname, location.search, navigate]);

  const handleRefreshActiveView = () => {
    if (!projectId) {
      void loadProjects();
      return;
    }
    if (activeTab === 'projects') {
      void loadProjects(projectId);
      return;
    }
    setRefreshVersions((v) => {
      switch (activeTab) {
        case 'overview':
          return { ...v, overview: v.overview + 1 };
        case 'analytics':
          return { ...v, analytics: v.analytics + 1 };
        case 'sessions':
          return { ...v, sessions: v.sessions + 1, schema: v.schema + 1 };
        case 'behavior': {
          const modeKey = behaviorMode ?? lastBehaviorMode;
          return { ...v, [modeKey]: v[modeKey] + 1, schema: v.schema + 1 };
        }
        case 'agent':
          return { ...v, agent: v.agent + 1 };
        default:
          return v;
      }
    });
  };

  const openSessionDetail = useCallback(
    (
      session: Pick<SessionSummary, 'project_id' | 'session_id' | 'resolved_actor_id'>,
      opts?: {
        fromAnalysis?: BehaviorMode;
        fromActorId?: string;
        event?: TimelineEvent;
      }
    ) => {
      if (session.project_id !== projectId) return;
      const state: SessionRouteState = {
        fromAnalysis: opts?.fromAnalysis,
        fromActorId: opts?.fromActorId,
        resolvedActorId: session.resolved_actor_id,
        targetEvent: opts?.event,
      };
      navigate(
        buildSessionDetailPath(session.session_id, {
          tabId: opts?.event?.tab_id,
          eventId: opts?.event?.event_id,
        }),
        { state }
      );
    },
    [projectId, navigate]
  );

  const openActorProfile = useCallback(
    (actorId: string) => {
      if (!actorId.trim()) return;
      navigate(buildJourneyPath(actorId));
    },
    [navigate]
  );

  const openAgentNarrative = useCallback(
    (actorId: string) => {
      navigate(buildAgentPath(actorId));
    },
    [navigate]
  );

  const handleLogout = async () => {
    try {
      await consoleApi.logout();
    } catch {
      // ignore network errors on logout
    }
    setApiCsrfToken('');
    setCurrentUser(null);
    setProjects([]);
    setProjectId('');
    setSchema(null);
    setSessionsCount(0);
    setBehaviorMounted(false);
  };

  const activeProject = projects.find((p) => p.id === projectId);
  const isMaskedKey = Boolean(activeProject?.public_api_key.includes('••••'));

  const handleCopyKey = () => {
    if (!activeProject || isMaskedKey) return;
    void navigator.clipboard?.writeText(activeProject.public_api_key);
    setCopiedKey(true);
    setTimeout(() => setCopiedKey(false), 1500);
  };

  const demoSiteUrl =
    (window as { __PROOFTRACE_CONFIG__?: { demoSiteUrl?: string } }).__PROOFTRACE_CONFIG__
      ?.demoSiteUrl || 'http://localhost:5174';

  if (authChecking) {
    return (
      <div className="v-shell" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ fontSize: 13, color: 'var(--ds-gray-800)' }}>正在校验登录会话...</div>
      </div>
    );
  }

  if (authConfig?.auth_required && !currentUser) {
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
          authError={authError}
          pendingInvite={Boolean(pendingInviteToken)}
          onAuthenticated={(user) => {
            setCurrentUser(user);
            if (authError) {
              setAuthError(null);
              const nextSearch = new URLSearchParams(location.search);
              nextSearch.delete('auth_error');
              const qs = nextSearch.toString();
              navigate(`${location.pathname}${qs ? `?${qs}` : ''}`, { replace: true });
            }
          }}
        />
      </Suspense>
    );
  }

  return (
    <div className="v-shell">
      {/* ==================== Vercel Two-Row Sticky Header ==================== */}
      <header className="v-header">
        <div className="v-header-top">
          <div className="v-scope">
            <span className="v-logo-mark" data-testid="brand-logo">
              <BrandLogo size={24} />
            </span>
            <span className="v-brand-name">ProofTrace</span>
            <span className="v-slash">/</span>
            <select
              className="v-project-select"
              value={projectId}
              aria-label="Project selector"
              disabled={projects.length === 0}
              onChange={(e) => setProjectId(e.target.value)}
            >
              {projects.length === 0 ? (
                <option value="">暂无可见项目</option>
              ) : (
                projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    [{(p.environment || 'prod').toUpperCase()}] {p.name}
                  </option>
                ))
              )}
            </select>
            <button
              type="button"
              className="g-btn"
              style={{ height: 30, padding: '0 8px' }}
              title="新建或管理 Project 与密钥"
              aria-label="Manage projects"
              onClick={() => navigate(ROUTES.projects)}
            >
              <Plus size={13} />
            </button>
            {activeProject &&
              (isMaskedKey ? (
                <span
                  className="v-key-pill geist-mono"
                  style={{ cursor: 'default' }}
                  title="仅项目所有者或编辑者可查看和复制完整上报 Key"
                >
                  <Lock size={11} />
                  <span>{activeProject.public_api_key}</span>
                </span>
              ) : (
                <button
                  type="button"
                  className="v-key-pill geist-mono"
                  onClick={handleCopyKey}
                  title="点击复制 SDK Public API Key"
                  aria-label={copiedKey ? '已复制上报 Key' : '复制上报 Key'}
                >
                  <span>{activeProject.public_api_key.slice(0, 16)}...</span>
                  {copiedKey ? <Check size={11} /> : <Copy size={11} />}
                </button>
              ))}
          </div>

          <div className="v-header-actions">
            <a href={demoSiteUrl} target="_blank" rel="noreferrer" className="g-btn">
              Demo 站点
              <ArrowUpRight size={14} />
            </a>
            <button
              type="button"
              className="g-btn"
              onClick={handleRefreshActiveView}
              disabled={routeLoading || (!projectId && activeTab !== 'projects')}
            >
              <RefreshCw size={13} />
              {routeLoading ? '刷新中' : '刷新数据'}
            </button>
            <ThemeSwitcher theme={theme} setTheme={setTheme} />
            {currentUser && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 4 }}>
                <span
                  className="g-badge g-badge-gray"
                  style={{ height: 28, padding: '0 8px', gap: 6 }}
                  title={`${currentUser.name} (${currentUser.role})`}
                >
                  {currentUser.avatar_url ? (
                    <img
                      src={currentUser.avatar_url}
                      alt={currentUser.name}
                      style={{ width: 16, height: 16, borderRadius: '50%', objectFit: 'cover' }}
                    />
                  ) : (
                    <span
                      style={{
                        width: 16,
                        height: 16,
                        borderRadius: '50%',
                        background: 'var(--ds-blue-700)',
                        color: '#fff',
                        fontSize: 10,
                        fontWeight: 600,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      {(currentUser.name || 'U').slice(0, 1).toUpperCase()}
                    </span>
                  )}
                  <span style={{ maxWidth: 96, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {currentUser.name}
                  </span>
                </span>
                <button
                  type="button"
                  className="g-btn g-btn-ghost"
                  style={{ height: 28, padding: '0 8px' }}
                  onClick={() => void handleLogout()}
                  title="退出登录"
                  aria-label="退出登录"
                >
                  <LogOut size={13} />
                </button>
              </div>
            )}
          </div>
        </div>

        <nav className="v-subnav-wrap" aria-label="Main navigation">
          {CONSOLE_ROUTE_TABS.map((tabItem) => {
            const Icon = TAB_ICONS[tabItem.key];
            const isActive = activeTab === tabItem.key;
            return (
              <Link
                key={tabItem.key}
                to={tabItem.to}
                className={`v-tab ${isActive ? 'active' : ''}`}
                aria-current={isActive ? 'page' : undefined}
                data-testid={tabItem.testId}
                onMouseEnter={() => preloadTab(tabItem.key)}
                onFocus={() => preloadTab(tabItem.key)}
              >
                <Icon size={14} />
                <span>{tabItem.label}</span>
                {tabItem.key === 'sessions' && sessionsCount > 0 && (
                  <span className="g-badge g-badge-gray geist-mono">{sessionsCount}</span>
                )}
                {tabItem.key === 'projects' && (
                  <span className="g-badge g-badge-gray geist-mono">{projects.length}</span>
                )}
              </Link>
            );
          })}
        </nav>
      </header>

      <main className="v-main">
        {inviteBanner && (
          <div
            style={{
              marginBottom: 16,
              padding: '10px 14px',
              borderRadius: 'var(--ds-radius-md)',
              background:
                inviteBanner.kind === 'ok' ? 'var(--ds-green-100)' : 'var(--ds-red-100)',
              color: inviteBanner.kind === 'ok' ? 'var(--ds-green-900)' : 'var(--ds-red-900)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              fontSize: 13,
            }}
          >
            <span>{inviteBanner.text}</span>
            <button
              type="button"
              className="g-btn g-btn-ghost g-btn-sm"
              onClick={() => setInviteBanner(null)}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {!projectId && activeTab !== 'projects' && (
          <section className="g-card" style={{ padding: 32, textAlign: 'center' }}>
            <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>
              你还没有可访问的 Project
            </div>
            <div style={{ fontSize: 13, color: 'var(--ds-gray-800)', marginBottom: 16 }}>
              你可以直接创建属于自己的测试 / 生产环境 Project 并生成上报 API Key，或通过同事分享的邀请链接加入已有项目。
            </div>
            <button
              type="button"
              className="g-btn g-btn-primary"
              onClick={() => navigate(ROUTES.projects)}
            >
              <Plus size={14} /> 前往项目管理并新建 Project
            </button>
          </section>
        )}

        <RouteErrorBoundary resetKey={`${location.pathname}:${projectId}`}>
          <Suspense fallback={<RouteFallback />}>
            <Routes>
              <Route
                index
                element={<Navigate to={`${ROUTES.overview}${location.search}`} replace />}
              />
              <Route
                path={ROUTES.overview}
                element={
                  projectId ? (
                    <LazyOverviewView
                      projectId={projectId}
                      refreshVersion={refreshVersions.overview}
                      onStartIntro={startIntro}
                      onSelectEvent={(eventName) => navigate(buildSessionsPath({ eventName }))}
                      onSelectErrors={() => navigate(buildSessionsPath({ hasErrors: true }))}
                      onAuthExpired={handleAuthExpired}
                      onLoadingChange={setRouteLoading}
                    />
                  ) : null
                }
              />
              <Route
                path={ROUTES.analytics}
                element={
                  projectId ? (
                    <LazyModuleAnalyticsView
                      key={projectId}
                      projectId={projectId}
                      refreshVersion={refreshVersions.analytics}
                      onInspectActor={openActorProfile}
                      onInspectNarrative={openAgentNarrative}
                    />
                  ) : null
                }
              />
              <Route
                path={ROUTES.sessions}
                element={
                  projectId ? (
                    <LazySessionsListView
                      projectId={projectId}
                      schema={schema}
                      refreshVersion={refreshVersions.sessions}
                      onOpenSession={(s) => openSessionDetail(s)}
                      onSessionsCountChange={setSessionsCount}
                      onAuthExpired={handleAuthExpired}
                      onLoadingChange={setRouteLoading}
                    />
                  ) : null
                }
              />
              <Route
                path={ROUTES.sessionDetail}
                element={
                  projectId ? (
                    <LazySessionDetailView
                      projectId={projectId}
                      refreshVersion={refreshVersions.sessions}
                      onOpenActor={openActorProfile}
                      onAuthExpired={handleAuthExpired}
                      onLoadingChange={setRouteLoading}
                    />
                  ) : null
                }
              />
              <Route
                path={ROUTES.behavior}
                element={<Navigate to={ROUTES.behaviorFunnel} replace />}
              />
              <Route path={ROUTES.behaviorFunnel} element={null} />
              <Route path={ROUTES.behaviorJourney} element={null} />
              <Route
                path={ROUTES.agent}
                element={
                  projectId ? (
                    <AgentRouteView
                      projectId={projectId}
                      refreshVersion={refreshVersions.agent}
                      onNavigateProjects={() => navigate(ROUTES.projects)}
                    />
                  ) : null
                }
              />
              <Route
                path={ROUTES.projects}
                element={
                  <LazyProjectsWorkspaceView
                    projects={projects}
                    activeProjectId={projectId}
                    currentUser={currentUser}
                    authRequired={Boolean(authConfig?.auth_required)}
                    onSelectProject={(pid) => setProjectId(pid)}
                    onProjectsChanged={loadProjects}
                  />
                }
              />
              <Route path="*" element={<Navigate to={ROUTES.overview} replace />} />
            </Routes>
          </Suspense>

          {projectId && behaviorMounted && (
            <Suspense
              fallback={
                isBehaviorRoute ? <RouteFallback label="正在加载行为分析模块..." /> : null
              }
            >
              <LazyBehaviorAnalysisView
                key={projectId}
                projectId={projectId}
                projectName={activeProject?.name ?? projectId}
                canDelete={
                  activeProject?.effective_role === 'owner' ||
                  activeProject?.effective_role === 'admin'
                }
                schema={schema}
                active={isBehaviorRoute}
                mode={behaviorMode ?? lastBehaviorMode}
                refreshVersions={{
                  funnel: refreshVersions.funnel,
                  user: refreshVersions.user,
                }}
                showGuide={showGuide}
                onToggleGuide={() => setShowGuide((v) => !v)}
                introStep={intro.step}
                introNav={introNav}
                onStartIntro={startIntro}
                onInspectActor={openActorProfile}
                onInspectSession={(session, from, event, fromActorId) =>
                  openSessionDetail(session, { fromAnalysis: from, fromActorId, event })
                }
                onNarrative={openAgentNarrative}
                onAuthExpired={handleAuthExpired}
                onDeleted={() => {
                  setSessionsCount(0);
                  setRefreshVersions((v) => ({
                    ...v,
                    overview: v.overview + 1,
                    sessions: v.sessions + 1,
                    funnel: v.funnel + 1,
                  }));
                }}
                onExploreSessions={() => navigate(ROUTES.sessions)}
              />
            </Suspense>
          )}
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
