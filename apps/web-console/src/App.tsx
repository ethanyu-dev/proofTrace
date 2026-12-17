import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  Check,
  Clock,
  Copy,
  FolderKanban,
  GitBranch,
  Lock,
  LogOut,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  UserCheck,
  Video,
  X,
} from 'lucide-react';
import type {
  AuthConfig,
  CurrentUser,
  OverviewMetrics,
  ProjectConfig,
  SessionSummary,
  TimelineEvent,
} from '@prooftrace/protocol';
import {
  ApiError,
  consoleApi,
  setApiCsrfToken,
  type ReplayStreamResponse,
  type SchemaResponse,
} from './api';
import { ReplayViewer } from './ReplayViewer';
import { eventColor, isFailure } from './timeline';
import { BrandLogo } from './BrandLogo';
import { ThemeSwitcher, useTheme } from './ThemeSwitcher';
import { AnalysisIntro, useAnalysisIntro, type IntroNavigation } from './AnalysisIntro';
import { FunnelView } from './FunnelView';
import { UserJourneyView } from './UserJourneyView';
import { ModuleAnalyticsView } from './ModuleAnalyticsView';
import { AgentWorkbenchView } from './AgentWorkbenchView';
import { LoginGate } from './LoginGate';
import { ProjectsWorkspaceView } from './ProjectsWorkspaceView';

type TabKey = 'overview' | 'analytics' | 'sessions' | 'behavior' | 'agent' | 'projects';
type TimelineFilter = 'all' | 'custom' | 'errors' | 'nav';

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

type AnalysisMode = 'user' | 'funnel';
type SessionTarget = Pick<SessionSummary, 'project_id' | 'session_id' | 'resolved_actor_id'>;

// Delay the first query until the panel is opened. Keep the draft and selection
// while inspecting a session, and discard them when the project changes.
function AnalysisPanel({ active, children }: { active: boolean; children: React.ReactNode }) {
  const [visited, setVisited] = useState(false);
  useEffect(() => { if (active) setVisited(true); }, [active]);
  return active || visited ? <div hidden={!active}>{children}</div> : null;
}

export const App: React.FC = () => {
  const { theme, setTheme } = useTheme();
  const [tab, setTab] = useState<TabKey>('overview');
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [authError] = useState<string | null>(() =>
    new URLSearchParams(window.location.search).get('auth_error')
  );
  const [pendingInviteToken, setPendingInviteToken] = useState<string | null>(() =>
    new URLSearchParams(window.location.search).get('invite')
  );
  const [inviteBanner, setInviteBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null
  );
  const redeemingInviteRef = useRef(false);

  const [projects, setProjects] = useState<ProjectConfig[]>([]);
  const [projectId, setProjectId] = useState<string>('');
  const [overview, setOverview] = useState<OverviewMetrics | null>(null);
  const [schema, setSchema] = useState<SchemaResponse | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);

  // Session Filters
  const [filterProject, setFilterProject] = useState(projectId);
  const [filterEventName, setFilterEventName] = useState('');
  const [filterHasErrors, setFilterHasErrors] = useState(false);
  const [filterHasReplay, setFilterHasReplay] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');

  // Selected Session Inspector + rrweb Replay
  const [selectedSession, setSelectedSession] = useState<SessionTarget | null>(null);
  const [sessionEvents, setSessionEvents] = useState<TimelineEvent[]>([]);
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>('all');
  const [replayStream, setReplayStream] = useState<ReplayStreamResponse | null>(null);
  const [replayLoading, setReplayLoading] = useState(false);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [seekTarget, setSeekTarget] = useState<{ offsetMs: number; nonce: number } | null>(null);

  const sessionRequest = useRef(0);
  const [fromAnalysis, setFromAnalysis] = useState<AnalysisMode | null>(null);
  const [analysisMode, setAnalysisMode] = useState<AnalysisMode>('funnel');
  const [refreshVersions, setRefreshVersions] = useState({ user: 0, funnel: 0 });
  const [showGuide, setShowGuide] = useState(false);
  const intro = useAnalysisIntro(currentUser?.id);
  const introNav: IntroNavigation | undefined = intro.active && !showGuide ? {
    onNavigate(step) {
      setAnalysisMode(step === 3 ? 'user' : 'funnel');
      if (step !== 3) intro.setStep(step);
    },
    onDismiss: intro.dismiss,
  } : undefined;
  function startIntro() {
    setTab('behavior');
    setAnalysisMode('funnel');
    setShowGuide(false);
    intro.start();
  }
  const [actorRequest, setActorRequest] = useState<{ projectId: string; actorId: string } | null>(null);
  const [agentNarrativeActor, setAgentNarrativeActor] = useState('');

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
          setTab('projects');
        }
      } catch (err) {
        handleAuthExpired(err);
      }
    },
    [isAuthenticated, handleAuthExpired]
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

    const url = new URL(window.location.href);
    url.searchParams.delete('invite');
    url.searchParams.delete('auth_error');
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);

    void (async () => {
      try {
        const res = await consoleApi.redeemInvite(token);
        setInviteBanner({
          kind: 'ok',
          text: `已通过邀请链接加入项目「${res.project_name}」（权限：${res.role}）`,
        });
        await loadProjects(res.project_id);
        setTab('overview');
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
  }, [isAuthenticated, pendingInviteToken, loadProjects, handleAuthExpired]);

  const [debouncedFilterQuery, setDebouncedFilterQuery] = useState(filterQuery);
  const sessionsReqSeqRef = useRef(0);
  const overviewReqSeqRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedFilterQuery(filterQuery);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [filterQuery]);

  // Reset per-project views when active project changes
  useEffect(() => {
    sessionsReqSeqRef.current++;
    overviewReqSeqRef.current++;
    setOverview(null);
    setSchema(null);
    setSessions([]);
    setFilterProject(projectId);
    setFilterEventName('');
    setFilterHasErrors(false);
    setFilterHasReplay(false);
    setFilterQuery('');
    setDebouncedFilterQuery('');
    setSelectedSession(null);
    setSessionEvents([]);
    setReplayStream(null);
    sessionRequest.current++;
    setActorRequest(null);
    setAgentNarrativeActor('');
    setFromAnalysis(null);
    setShowGuide(false);
  }, [projectId]);

  const refreshOverviewAndSchema = useCallback(async () => {
    if (!isAuthenticated || !projectId) {
      setOverview(null);
      setSchema(null);
      return;
    }
    const seq = ++overviewReqSeqRef.current;
    try {
      const [ov, sc] = await Promise.all([
        consoleApi.getOverview(projectId, 24),
        consoleApi.getSchema(projectId),
      ]);
      if (seq !== overviewReqSeqRef.current) return;
      setOverview(ov);
      setSchema(sc);
    } catch (err) {
      handleAuthExpired(err);
    }
  }, [isAuthenticated, projectId, handleAuthExpired]);

  const refreshSessions = useCallback(async () => {
    if (!isAuthenticated || !projectId) {
      setSessions([]);
      return;
    }
    if (filterProject !== projectId) return;
    const seq = ++sessionsReqSeqRef.current;
    try {
      const sess = await consoleApi.listSessions({
        projectId,
        eventName: filterEventName || undefined,
        hasErrors: filterHasErrors,
        hasReplay: filterHasReplay,
        q: debouncedFilterQuery || undefined,
      });
      if (seq !== sessionsReqSeqRef.current) return;
      setSessions(sess.sessions);
    } catch (err) {
      handleAuthExpired(err);
    }
  }, [
    isAuthenticated,
    projectId,
    filterProject,
    filterEventName,
    filterHasErrors,
    filterHasReplay,
    debouncedFilterQuery,
    handleAuthExpired,
  ]);

  const refreshData = useCallback(async () => {
    if (!isAuthenticated || !projectId) {
      setOverview(null);
      setSchema(null);
      setSessions([]);
      return;
    }
    setLoading(true);
    try {
      await Promise.all([refreshOverviewAndSchema(), refreshSessions()]);
    } finally {
      setLoading(false);
    }
  }, [isAuthenticated, projectId, refreshOverviewAndSchema, refreshSessions]);

  useEffect(() => {
    void refreshOverviewAndSchema();
  }, [refreshOverviewAndSchema]);

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  const openSessionDetail = async (session: SessionTarget, event?: TimelineEvent) => {
    if (session.project_id !== projectId) return;
    const id = ++sessionRequest.current;
    setFromAnalysis(tab === 'behavior' ? analysisMode : null);
    setSessionEvents([]);
    setSelectedSession({ project_id: projectId, session_id: session.session_id, resolved_actor_id: session.resolved_actor_id });
    setSelectedEventId(event?.event_id ?? null);
    setTimelineFilter('all');
    setSeekTarget(null);
    setReplayStream(null);
    setReplayLoading(true);
    setTab('sessions');

    const [tlRes, rpRes] = await Promise.allSettled([
      consoleApi.getSessionTimeline(projectId, session.session_id),
      consoleApi.getReplayStream(projectId, session.session_id, event?.tab_id),
    ]);
    if (id !== sessionRequest.current) return;

    if (tlRes.status === 'fulfilled') {
      setSessionEvents(tlRes.value.events);
    } else {
      handleAuthExpired(tlRes.reason);
    }
    if (rpRes.status === 'fulfilled') {
      const stream = rpRes.value;
      setReplayStream(stream);
      if (event && stream.tab_id === event.tab_id && stream.events.length >= 2 &&
          event.client_ts >= stream.start_client_ts && event.client_ts <= stream.end_client_ts) {
        setSeekTarget({ offsetMs: Math.max(0, event.client_ts - stream.start_client_ts - 2000), nonce: Date.now() });
      }
    } else {
      handleAuthExpired(rpRes.reason);
      setReplayStream(null);
    }
    setReplayLoading(false);
  };

  const eventRow = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tab === 'sessions' && !replayLoading && selectedEventId) {
      eventRow.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [tab, replayLoading, selectedEventId]);

  const handleSwitchReplayTab = async (tabId: string) => {
    if (!selectedSession) return;
    const id = ++sessionRequest.current;
    setReplayLoading(true);
    setSeekTarget(null);
    try {
      const stream = await consoleApi.getReplayStream(projectId, selectedSession.session_id, tabId);
      if (id === sessionRequest.current) setReplayStream(stream);
    } catch (err) {
      if (id === sessionRequest.current) handleAuthExpired(err);
    } finally {
      if (id === sessionRequest.current) setReplayLoading(false);
    }
  };

  const handleSelectTimelineEvent = (ev: TimelineEvent) => {
    setSelectedEventId(ev.event_id);
    if (replayStream && ev.tab_id === replayStream.tab_id) {
      const offsetMs = Math.max(0, ev.client_ts - replayStream.start_client_ts - 2000);
      setSeekTarget({ offsetMs, nonce: Date.now() });
    } else if (ev.seek_replay_offset_ms >= 0) {
      setSeekTarget({ offsetMs: ev.seek_replay_offset_ms, nonce: Date.now() });
    }
  };

  const openActorProfile = (actorId: string) => {
    if (!actorId.trim()) return;
    setActorRequest({ projectId, actorId: actorId.trim() });
    setAnalysisMode('user');
    setTab('behavior');
  };

  const openAgentNarrative = (actorId: string) => {
    setAgentNarrativeActor(actorId);
    setTab('agent');
  };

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
    setOverview(null);
    setSessions([]);
  };

  const activeProject = projects.find((p) => p.id === projectId);
  const isMaskedKey = Boolean(activeProject?.public_api_key.includes('••••'));

  const handleCopyKey = () => {
    if (!activeProject || isMaskedKey) return;
    void navigator.clipboard?.writeText(activeProject.public_api_key);
    setCopiedKey(true);
    setTimeout(() => setCopiedKey(false), 1500);
  };

  const filteredSessionEvents = sessionEvents.filter((ev) => {
    if (timelineFilter === 'custom') return ev.event_type === 'custom';
    if (timelineFilter === 'errors') {
      return isFailure(ev);
    }
    if (timelineFilter === 'nav') {
      return (
        ev.event_type === '$pageview' ||
        ev.event_type === '$pageleave' ||
        ev.event_type === '$subview' ||
        ev.event_type === '$heartbeat' ||
        ev.event_type === '$identify'
      );
    }
    return true;
  });

  const maxCustomCount = Math.max(1, ...(overview?.top_custom_events.map((e) => e.count) ?? [1]));
  const maxSeriesTotal = Math.max(
    1,
    ...(overview?.timeseries.map((b) => b.pageviews + b.custom_events + b.errors) ?? [1])
  );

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
      <LoginGate
        authConfig={authConfig}
        authError={authError}
        pendingInvite={Boolean(pendingInviteToken)}
        onAuthenticated={(user) => {
          setCurrentUser(user);
          if (authError) {
            const url = new URL(window.location.href);
            url.searchParams.delete('auth_error');
            window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
          }
        }}
      />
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
              onClick={() => setTab('projects')}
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
            <a
              href={demoSiteUrl}
              target="_blank"
              rel="noreferrer"
              className="g-btn"
            >
              Demo 站点
              <ArrowUpRight size={14} />
            </a>
            <button
              type="button"
              className="g-btn"
              onClick={() => {
                if (tab === 'behavior') {
                  setRefreshVersions(v => ({ ...v, [analysisMode]: v[analysisMode] + 1 }));
                }
                void refreshData();
              }}
              disabled={loading || !projectId}
            >
              <RefreshCw size={13} />
              {loading ? '刷新中' : '刷新数据'}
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
          <button
            type="button"
            className={`v-tab ${tab === 'overview' ? 'active' : ''}`}
            onClick={() => {
              setSelectedSession(null);
              setTab('overview');
            }}
          >
            <Activity size={14} />
            <span>总览看板</span>
          </button>
          <button
            type="button"
            className={`v-tab ${tab === 'analytics' ? 'active' : ''}`}
            onClick={() => setTab('analytics')}
          >
            <Clock size={14} />
            <span>停留与模块耗时</span>
          </button>
          <button
            type="button"
            className={`v-tab ${tab === 'sessions' ? 'active' : ''}`}
            onClick={() => {
              if (fromAnalysis) setSelectedSession(null);
              setTab('sessions');
            }}
          >
            <Video size={14} />
            <span>会话与画面回放</span>
            {sessions.length > 0 && (
              <span className="g-badge g-badge-gray geist-mono">{sessions.length}</span>
            )}
          </button>
          <button
            type="button"
            className={`v-tab ${tab === 'behavior' ? 'active' : ''}`}
            onClick={() => setTab('behavior')}
          >
            <GitBranch size={14} />
            <span>漏斗与用户旅程</span>
          </button>
          <button
            type="button"
            className={`v-tab ${tab === 'agent' ? 'active' : ''}`}
            onClick={() => setTab('agent')}
          >
            <Sparkles size={14} />
            <span>Agent 分析台 / MCP</span>
          </button>
          <button
            type="button"
            className={`v-tab ${tab === 'projects' ? 'active' : ''}`}
            onClick={() => setTab('projects')}
            data-testid="tab-projects"
          >
            <FolderKanban size={14} />
            <span>项目管理与密钥</span>
            <span className="g-badge g-badge-gray geist-mono">{projects.length}</span>
          </button>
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

        {!projectId && tab !== 'projects' && (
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
              onClick={() => setTab('projects')}
            >
              <Plus size={14} /> 前往项目管理并新建 Project
            </button>
          </section>
        )}
        {/* ==================== OVERVIEW TAB ==================== */}
        {tab === 'overview' && overview && (
          <>
            <div className="v-page-head">
              <div>
                <h1 className="v-page-title">Observability Overview</h1>
                <p className="v-page-subtitle">
                  实时行为遥测、自定义业务事件、异常链路与 rrweb 会话回放健康度
                </p>
              </div>
              <div className="v-overview-actions">
                <span className="g-badge g-badge-green">
                  <span className="g-dot g-dot-green" />
                  Live · Last 24h
                </span>
                <button type="button" className="g-btn" onClick={startIntro}>
                  <BookOpen size={14} />分析入门
                </button>
              </div>
            </div>

            {/* Connected Vercel-style 6-cell Metric Strip */}
            <section className="v-kpi-strip">
              <div className="v-kpi-cell">
                <div className="v-kpi-label">
                  <span>独立用户 (归并)</span>
                  <span className="g-dot g-dot-purple" />
                </div>
                <div className="v-kpi-value" data-testid="kpi-unique-actors">
                  {overview.unique_actors}
                </div>
                <div className="v-kpi-sub">Identity stitched</div>
              </div>

              <div className="v-kpi-cell">
                <div className="v-kpi-label">
                  <span>会话 / 含录像</span>
                  <span className="g-dot g-dot-green" />
                </div>
                <div className="v-kpi-value" data-testid="kpi-sessions">
                  {overview.total_sessions}{' '}
                  <span style={{ fontSize: 14, fontWeight: 500, color: 'var(--ds-green-900)' }}>
                    / {overview.sessions_with_replay} 录像
                  </span>
                </div>
                <div className="v-kpi-sub">Session replay coverage</div>
              </div>

              <div className="v-kpi-cell">
                <div className="v-kpi-label">
                  <span>页面浏览 (PV)</span>
                  <span className="g-dot g-dot-gray" />
                </div>
                <div className="v-kpi-value" data-testid="kpi-pageviews">
                  {overview.total_pageviews}
                </div>
                <div className="v-kpi-sub">SPA + full page loads</div>
              </div>

              <div className="v-kpi-cell">
                <div className="v-kpi-label">
                  <span>自定义事件</span>
                  <span className="g-dot g-dot-blue" />
                </div>
                <div className="v-kpi-value" data-testid="kpi-custom-events">
                  {overview.total_custom_events}
                </div>
                <div className="v-kpi-sub">tracker.track() calls</div>
              </div>

              <div className="v-kpi-cell">
                <div className="v-kpi-label">
                  <span>JS / API 异常</span>
                  <span className="g-dot g-dot-red" />
                </div>
                <div className="v-kpi-value" data-testid="kpi-errors">
                  <span style={{ color: overview.total_errors > 0 ? 'var(--ds-red-900)' : undefined }}>
                    {overview.total_errors}
                  </span>
                  <span style={{ color: 'var(--ds-gray-600)', fontWeight: 400, margin: '0 4px' }}>/</span>
                  <span style={{ color: overview.total_api_errors > 0 ? 'var(--ds-amber-900)' : undefined }}>
                    {overview.total_api_errors}
                  </span>
                </div>
                <div className="v-kpi-sub">Errors &amp; 4xx/5xx API</div>
              </div>

              <div className="v-kpi-cell">
                <div className="v-kpi-label">
                  <span>平均活跃停留</span>
                  <span className="g-dot g-dot-gray" />
                </div>
                <div className="v-kpi-value">
                  {(overview.avg_active_duration_ms / 1000).toFixed(1)}s
                </div>
                <div className="v-kpi-sub">Active visible dwell</div>
              </div>
            </section>

            {/* Timeseries Activity Card */}
            {overview.timeseries.length > 0 && (
              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">事件吞吐分布 (Hourly Buckets)</span>
                  <div style={{ display: 'flex', gap: 14, fontSize: 12, color: 'var(--ds-gray-900)' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span className="g-dot g-dot-gray" /> PV
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span className="g-dot g-dot-blue" /> Custom
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span className="g-dot g-dot-red" /> Errors
                    </span>
                  </div>
                </div>
                <div className="v-card-body">
                  <div className="v-chart-bars">
                    {overview.timeseries.map((b) => {
                      const total = b.pageviews + b.custom_events + b.errors;
                      const heightPct = Math.max(8, Math.round((total / maxSeriesTotal) * 100));
                      const pvPct = total > 0 ? (b.pageviews / total) * 100 : 0;
                      const customPct = total > 0 ? (b.custom_events / total) * 100 : 0;
                      const errPct = total > 0 ? (b.errors / total) * 100 : 0;
                      return (
                        <div
                          key={b.bucket}
                          className="v-chart-col"
                          title={`${b.bucket}\nPV: ${b.pageviews} · Custom: ${b.custom_events} · Errors: ${b.errors}`}
                        >
                          <div className="v-chart-stack" style={{ height: `${heightPct}%` }}>
                            {pvPct > 0 && (
                              <div style={{ height: `${pvPct}%`, background: 'var(--ds-gray-600)' }} />
                            )}
                            {customPct > 0 && (
                              <div style={{ height: `${customPct}%`, background: 'var(--ds-blue-700)' }} />
                            )}
                            {errPct > 0 && (
                              <div style={{ height: `${errPct}%`, background: 'var(--ds-red-700)' }} />
                            )}
                          </div>
                          <span className="v-chart-label">{b.bucket.slice(11, 16)}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </section>
            )}

            {/* Two-Column Breakdown */}
            <div className="v-grid-2">
              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">热门自定义事件</span>
                  <span style={{ fontSize: 12, color: 'var(--ds-gray-700)' }}>点击查看关联会话</span>
                </div>
                <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {overview.top_custom_events.length === 0 ? (
                    <div className="v-empty">暂无自定义事件，前往 Demo 站点点击交互后自动出现。</div>
                  ) : (
                    overview.top_custom_events.map((ev) => (
                      <div
                        key={ev.event_name}
                        className="v-bar-row"
                        onClick={() => {
                          setFilterEventName(ev.event_name);
                          setSelectedSession(null);
                          setTab('sessions');
                        }}
                      >
                        <div
                          className="v-bar-bg"
                          style={{ width: `${Math.max(6, (ev.count / maxCustomCount) * 100)}%` }}
                        />
                        <span className="geist-mono" style={{ fontSize: 13, fontWeight: 500 }}>
                          {ev.event_name}
                        </span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 14, fontSize: 12.5, whiteSpace: 'nowrap', flexShrink: 0 }}>
                          <span style={{ color: 'var(--ds-gray-900)' }}>{ev.unique_actors} 用户</span>
                          <span className="geist-mono" style={{ fontWeight: 600, minWidth: 28, textAlign: 'right' }}>
                            {ev.count}
                          </span>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">高频 JS 与 API 异常指纹</span>
                  <span style={{ fontSize: 12, color: 'var(--ds-gray-700)' }}>按影响频次排序</span>
                </div>
                <div className="v-card-body" style={{ padding: 0 }}>
                  {overview.top_errors.length === 0 ? (
                    <div className="v-empty">当前时间窗口无异常报错。</div>
                  ) : (
                    <table className="v-table">
                      <thead>
                        <tr>
                          <th>异常信息</th>
                          <th style={{ textAlign: 'right' }}>次数</th>
                          <th style={{ textAlign: 'right' }}>会话</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overview.top_errors.map((err) => (
                          <tr
                            key={err.error_fingerprint}
                            className="clickable"
                            onClick={() => {
                              setFilterHasErrors(true);
                              setSelectedSession(null);
                              setTab('sessions');
                            }}
                          >
                            <td>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <AlertCircle size={14} color="var(--ds-red-900)" style={{ flexShrink: 0 }} />
                                <span style={{ fontWeight: 500 }}>
                                  {err.error_message.slice(0, 68)}
                                </span>
                              </div>
                              <div
                                className="geist-mono"
                                style={{ fontSize: 11, color: 'var(--ds-gray-700)', marginTop: 2, paddingLeft: 22 }}
                              >
                                {err.error_fingerprint}
                              </div>
                            </td>
                            <td className="geist-mono" style={{ textAlign: 'right', fontWeight: 600 }}>
                              {err.count}
                            </td>
                            <td className="geist-mono" style={{ textAlign: 'right', color: 'var(--ds-gray-900)' }}>
                              {err.affected_sessions}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </section>
            </div>
          </>
        )}

        {/* ==================== SESSIONS LIST ==================== */}
        {projectId && tab === 'sessions' && !selectedSession && (
          <>
            <div className="v-page-head">
              <div>
                <h1 className="v-page-title">Sessions &amp; Visual Replay</h1>
                <p className="v-page-subtitle">
                  按自定义事件、报错状态与录像状态多维检索会话，点击行进入时间轴与画面级回放
                </p>
              </div>
            </div>

            <div className="v-filter-bar">
              <div className="v-search-wrap">
                <Search size={14} />
                <input
                  className="g-input"
                  placeholder="搜索 user_id / anonymous_id / session_id..."
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                />
              </div>

              <select
                className="g-select"
                value={filterEventName}
                onChange={(e) => setFilterEventName(e.target.value)}
                aria-label="Filter by custom event"
              >
                <option value="">全部自定义事件</option>
                {(schema?.events ?? []).map((e) => (
                  <option key={e.event_name} value={e.event_name}>
                    {e.event_name}
                  </option>
                ))}
              </select>

              <button
                type="button"
                className={`v-toggle-pill ${filterHasErrors ? 'active' : ''}`}
                onClick={() => setFilterHasErrors((v) => !v)}
              >
                <span className={`g-dot ${filterHasErrors ? 'g-dot-red' : 'g-dot-gray'}`} />
                仅含 JS/API 报错
              </button>

              <button
                type="button"
                className={`v-toggle-pill ${filterHasReplay ? 'active' : ''}`}
                onClick={() => setFilterHasReplay((v) => !v)}
              >
                <span className={`g-dot ${filterHasReplay ? 'g-dot-green' : 'g-dot-gray'}`} />
                仅有 rrweb 录像
              </button>

              {(filterEventName || filterHasErrors || filterHasReplay || filterQuery) && (
                <button
                  type="button"
                  className="g-btn g-btn-ghost"
                  onClick={() => {
                    setFilterEventName('');
                    setFilterHasErrors(false);
                    setFilterHasReplay(false);
                    setFilterQuery('');
                  }}
                >
                  <X size={13} /> 重置筛选
                </button>
              )}
            </div>

            <section className="g-card" style={{ overflow: 'hidden' }}>
              {sessions.length === 0 ? (
                <div className="v-empty">暂无匹配条件的会话记录。</div>
              ) : (
                <table className="v-table" data-testid="sessions-table">
                  <thead>
                    <tr>
                      <th>用户身份 (Stitched Actor)</th>
                      <th>路径轨迹</th>
                      <th>事件量</th>
                      <th>健康状态</th>
                      <th style={{ textAlign: 'right' }}>活跃停留</th>
                      <th>触发的自定义事件</th>
                      <th style={{ textAlign: 'right' }}>录像</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.map((s) => (
                      <tr
                        key={s.session_id}
                        className="clickable"
                        onClick={() => void openSessionDetail(s)}
                      >
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span
                              className={`g-badge ${
                                s.resolved_actor_id !== s.anonymous_id
                                  ? 'g-badge-purple'
                                  : 'g-badge-gray'
                              }`}
                            >
                              <span
                                className={`g-dot ${
                                  s.resolved_actor_id !== s.anonymous_id
                                    ? 'g-dot-purple'
                                    : 'g-dot-gray'
                                }`}
                              />
                              {s.resolved_actor_id !== s.anonymous_id ? '已实名打通' : '匿名'}
                            </span>
                            <span className="geist-mono" style={{ fontSize: 12.5, fontWeight: 500 }}>
                              {s.resolved_actor_id.slice(0, 24)}
                            </span>
                          </div>
                          <div
                            className="geist-mono"
                            style={{ fontSize: 11, color: 'var(--ds-gray-700)', marginTop: 3 }}
                          >
                            {formatTime(s.start_time)} · {s.browser_name} · {s.device_type}
                          </div>
                        </td>
                        <td className="geist-mono" style={{ fontSize: 12.5 }}>
                          {s.entry_path}{' '}
                          <span style={{ color: 'var(--ds-gray-600)' }}>→</span>{' '}
                          {s.exit_path}
                        </td>
                        <td className="tabular-nums" style={{ color: 'var(--ds-gray-900)' }}>
                          <span>{s.pv_count} PV</span>
                          <span style={{ margin: '0 6px', color: 'var(--ds-gray-500)' }}>·</span>
                          <span style={{ color: 'var(--ds-gray-1000)', fontWeight: 500 }}>
                            {s.custom_event_count} 自定义
                          </span>
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            {s.js_error_count > 0 && (
                              <span className="g-badge g-badge-red">
                                <span className="g-dot g-dot-red" />
                                {s.js_error_count} JS Err
                              </span>
                            )}
                            {s.api_error_count > 0 && (
                              <span className="g-badge g-badge-amber">
                                <span className="g-dot g-dot-amber" />
                                {s.api_error_count} API Err
                              </span>
                            )}
                            {s.js_error_count === 0 && s.api_error_count === 0 && (
                              <span className="g-badge g-badge-gray">正常</span>
                            )}
                          </div>
                        </td>
                        <td className="geist-mono" style={{ textAlign: 'right', color: 'var(--ds-gray-900)' }}>
                          {(s.total_active_ms / 1000).toFixed(1)}s
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', maxWidth: 260 }}>
                            {s.triggered_events
                              .filter((n) => !n.startsWith('$'))
                              .slice(0, 4)
                              .map((evName) => (
                                <span key={evName} className="g-badge g-badge-blue geist-mono">
                                  {evName}
                                </span>
                              ))}
                          </div>
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {s.has_replay ? (
                            <span className="g-badge g-badge-green geist-mono">
                              <Play size={10} /> {s.replay_chunk_count} 片
                            </span>
                          ) : (
                            <span className="g-badge g-badge-gray">无录像</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          </>
        )}

        {/* ==================== SESSION DETAIL + REPLAY INSPECTOR ==================== */}
        {projectId && tab === 'sessions' && selectedSession && (
          <>
            <div className="v-page-head">
              <div className="v-session-identity">
                <button type="button" className="g-btn" onClick={() => {
                  setSelectedSession(null);
                  if (fromAnalysis) {
                    setAnalysisMode(fromAnalysis);
                    setTab('behavior');
                  }
                }}>
                  <ArrowLeft size={14} /> {fromAnalysis === 'user' ? '返回用户旅程' : fromAnalysis === 'funnel' ? '返回漏斗' : '返回列表'}
                </button>
                <span className="v-slash">/</span>
                <span className="geist-mono" style={{ fontSize: 13, color: 'var(--ds-gray-900)' }}>
                  {selectedSession.session_id}
                </span>
                <span className="g-badge g-badge-purple geist-mono">
                  <span className="g-dot g-dot-purple" />
                  Actor: {selectedSession.resolved_actor_id}
                </span>
              </div>

              {fromAnalysis !== 'user' && selectedSession.resolved_actor_id && (
                <button type="button" className="g-btn g-btn-primary"
                  onClick={() => openActorProfile(selectedSession.resolved_actor_id)}>
                  <UserCheck size={14} /> 查看用户旅程
                </button>
              )}
            </div>

            <div className="v-replay-split">
              <ReplayViewer
                stream={replayStream}
                loading={replayLoading}
                timelineEvents={sessionEvents}
                seekTarget={seekTarget}
                onSelectTab={(tid) => void handleSwitchReplayTab(tid)}
                onSelectEvent={handleSelectTimelineEvent}
              />

              <section className="g-card" style={{ overflow: 'hidden' }}>
                <div className="v-card-head">
                  <span className="v-card-title">
                    行为时间轴 <span className="geist-mono" style={{ color: 'var(--ds-gray-700)', fontWeight: 400 }}>({filteredSessionEvents.length})</span>
                  </span>
                  <div className="g-segmented">
                    {(
                      [
                        ['all', '全部'],
                        ['custom', '自定义'],
                        ['errors', '异常'],
                        ['nav', '导航'],
                      ] as Array<[TimelineFilter, string]>
                    ).map(([k, label]) => (
                      <button
                        key={k}
                        type="button"
                        className={timelineFilter === k ? 'active' : ''}
                        onClick={() => setTimelineFilter(k)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="v-log-list" data-testid="session-timeline">
                  {!replayLoading && !sessionEvents.length && (
                    <div className="v-empty">未加载到会话事件，请返回后重试。</div>
                  )}
                  {filteredSessionEvents.map((ev) => {
                    const isSelected = selectedEventId === ev.event_id;
                    const hasProps =
                      Object.keys(ev.props_str).length > 0 || Object.keys(ev.props_num).length > 0;
                    return (
                      <div
                        key={ev.event_id}
                        ref={isSelected ? eventRow : undefined}
                        className={`v-log-row ${isSelected ? 'selected' : ''}`}
                        onClick={() => handleSelectTimelineEvent(ev)}
                      >
                        <div className="v-log-top">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                            <span className={`g-dot g-dot-${eventColor(ev)}`} />
                            <span className={`g-badge g-badge-${eventColor(ev)} geist-mono`}>
                              {ev.event_name}
                            </span>
                            <span
                              className="geist-mono"
                              style={{
                                fontSize: 11.5,
                                color: 'var(--ds-gray-900)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              #{ev.seq_id} {ev.url_path}
                            </span>
                          </div>
                          <span
                            className="geist-mono"
                            style={{ fontSize: 11, color: 'var(--ds-gray-700)', flexShrink: 0 }}
                          >
                            {formatTime(ev.event_time)}
                          </span>
                        </div>

                        {(ev.event_type === '$pageleave' || ev.event_type === '$heartbeat') && (
                          <div
                            className="tabular-nums"
                            style={{ fontSize: 12, color: 'var(--ds-gray-900)', marginTop: 5, paddingLeft: 13 }}
                          >
                            {ev.event_type === '$heartbeat' ? '活跃切片' : '活跃停留'}{' '}
                            <strong style={{ color: 'var(--ds-gray-1000)' }}>{(ev.active_duration_ms / 1000).toFixed(1)}s</strong>
                            {' · '}最大滚动 <strong style={{ color: 'var(--ds-gray-1000)' }}>{ev.max_scroll_pct}%</strong>
                          </div>
                        )}

                        {ev.event_type === '$network' && (
                          <div style={{ marginTop: 6, paddingLeft: 13 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <span className="g-badge g-badge-amber geist-mono">HTTP {ev.http_status}</span>
                              <span className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-900)' }}>
                                {ev.net_duration_ms}ms
                              </span>
                              {ev.trace_id && (
                                <span className="g-badge g-badge-blue geist-mono">
                                  trace: {ev.trace_id.slice(0, 12)}
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: 12, color: 'var(--ds-amber-900)', marginTop: 4 }}>
                              {ev.error_message}
                            </div>
                          </div>
                        )}

                        {ev.event_type === '$error' && (
                          <div style={{ fontSize: 12, color: 'var(--ds-red-900)', marginTop: 5, paddingLeft: 13 }}>
                            {ev.error_message}
                          </div>
                        )}

                        {hasProps && (
                          <pre className="v-log-json geist-mono">
                            {JSON.stringify(
                              { ...ev.props_str, ...ev.props_num },
                              (k, v) =>
                                k === 'breadcrumbs' || k === 'stack'
                                  ? `${String(v).slice(0, 120)}...`
                                  : v,
                              2
                            )}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            </div>
          </>
        )}

        {projectId && (
          <div key={projectId} className="v-behavior" hidden={tab !== 'behavior'}>
            <div className="v-analysis-head">
              <h1 className="v-page-title">行为分析</h1>
              <div className="g-segmented" role="group" aria-label="分析视图">
                <button type="button" className={analysisMode === 'funnel' ? 'active' : ''}
                  aria-pressed={analysisMode === 'funnel'} onClick={() => setAnalysisMode('funnel')}>
                  <GitBranch size={14} />转化漏斗
                </button>
                <button type="button" className={analysisMode === 'user' ? 'active' : ''}
                  aria-pressed={analysisMode === 'user'} onClick={() => setAnalysisMode('user')}>
                  <UserCheck size={14} />用户旅程
                </button>
              </div>
              <button type="button" className="g-btn" aria-expanded={showGuide} aria-controls="analysis-guide"
                onClick={() => setShowGuide(!showGuide)}><BookOpen size={14} />使用说明</button>
            </div>
            <section id="analysis-guide" className="g-card v-guide" hidden={!showGuide}>
              {analysisMode === 'funnel' ? (
                <>
                  <div><strong>01　选一条路径</strong><p>选择模板，展开步骤编辑。页面路径精确匹配，留空表示任意页面。自定义事件名要与 <code>tracker.track()</code> 一致。</p></div>
                  <div><strong>02　运行分析</strong><p>统计范围决定取哪些事件。转化窗口从首步算起，同一用户须在窗口内按顺序完成，允许中间出现其他事件。</p></div>
                  <div><strong>03　查找流失线索</strong><p>点击柱形查看相邻两步的人数差。上一步为自定义事件时，可查触发过它的会话，再点击用户 ID 查看旅程。相关会话可能包含已转化用户。</p></div>
                </>
              ) : (
                <>
                  <div><strong>01　找到用户</strong><p>在近 30 天的活跃用户中搜索 ID 或姓名。已绑定账号的匿名 ID 请先搜索再选人。已知归并后的完整 ID 可直接打开。</p></div>
                  <div><strong>02　核对身份归并</strong><p>展开关联匿名 ID，筛选「身份」查看 <code>$identify</code>。每条事件保留上报时的身份状态，一个用户可以跨多个会话。</p></div>
                  <div><strong>03　还原现场</strong><p>筛选「业务」或「异常」，展开事件查看属性。选择「会话」查看时间轴，有录制时可点「回放」定位到对应画面。</p></div>
                </>
              )}
              <button type="button" className="g-btn g-btn-sm" onClick={startIntro}>
                <Play size={12} />重新开始引导
              </button>
            </section>
            {introNav && analysisMode === 'user' && <AnalysisIntro step={3} {...introNav} />}
            <AnalysisPanel active={tab === 'behavior' && analysisMode === 'funnel'}>
              <FunnelView projectId={projectId} schema={schema} refreshVersion={refreshVersions.funnel}
                intro={introNav && analysisMode === 'funnel' ? { ...introNav, step: intro.step } : undefined}
                onInspectActor={openActorProfile}
                onInspectSession={s => void openSessionDetail(s)} onAuthExpired={handleAuthExpired} />
            </AnalysisPanel>
            <AnalysisPanel active={tab === 'behavior' && analysisMode === 'user'}>
              <UserJourneyView
                projectId={projectId}
                refreshVersion={refreshVersions.user}
                projectName={activeProject?.name ?? projectId}
                canDelete={activeProject?.effective_role === 'owner' || activeProject?.effective_role === 'admin'}
                request={actorRequest?.projectId === projectId ? actorRequest : null}
                onInspectEvent={ev => void openSessionDetail(ev, ev)}
                onNarrative={openAgentNarrative}
                onAuthExpired={handleAuthExpired}
                onDeleted={() => {
                  sessionRequest.current++;
                  setRefreshVersions(v => ({ ...v, funnel: v.funnel + 1 }));
                  setAgentNarrativeActor('');
                  setActorRequest(null);
                  setSessions([]);
                  setSelectedSession(null);
                  setSessionEvents([]);
                  setReplayStream(null);
                  void refreshData();
                }}
                onExploreSessions={() => { setSelectedSession(null); setTab('sessions'); }}
              />
            </AnalysisPanel>
          </div>
        )}

        {/* ==================== MODULE & DWELL ANALYTICS VIEW ==================== */}
        {projectId && tab === 'analytics' && (
          <ModuleAnalyticsView
            key={projectId}
            projectId={projectId}
            onInspectActor={openActorProfile}
            onInspectNarrative={(aid) => openAgentNarrative(aid)}
          />
        )}

        {/* ==================== AGENT WORKBENCH & MCP VIEW ==================== */}
        {projectId && tab === 'agent' && (
          <AgentWorkbenchView
            projectId={projectId}
            initialNarrativeActorId={agentNarrativeActor}
            onNavigateProjects={() => setTab('projects')}
          />
        )}

        {/* ==================== PROJECTS, KEYS, MEMBERS & TOKENS VIEW ==================== */}
        {tab === 'projects' && (
          <ProjectsWorkspaceView
            projects={projects}
            activeProjectId={projectId}
            currentUser={currentUser}
            authRequired={Boolean(authConfig?.auth_required)}
            onSelectProject={(pid) => setProjectId(pid)}
            onProjectsChanged={loadProjects}
          />
        )}
      </main>
    </div>
  );
};
