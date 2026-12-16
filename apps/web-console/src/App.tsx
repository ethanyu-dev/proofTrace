import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  Check,
  Clock,
  Copy,
  FolderKanban,
  GitBranch,
  Lock,
  LogOut,
  Moon,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Sun,
  Trash2,
  UserCheck,
  Video,
  X,
} from 'lucide-react';
import type {
  AuthConfig,
  CurrentUser,
  EventType,
  FunnelResult,
  FunnelStepInput,
  OverviewMetrics,
  ProjectConfig,
  SessionSummary,
  TimelineEvent,
  UserActivitySummary,
} from '@prooftrace/protocol';
import {
  ApiError,
  consoleApi,
  setApiCsrfToken,
  type ActorTimelineResponse,
  type ReplayStreamResponse,
  type SchemaResponse,
} from './api';
import { ReplayViewer } from './ReplayViewer';
import { BrandLogo } from './BrandLogo';
import { formatDuration, ModuleAnalyticsView } from './ModuleAnalyticsView';
import { AgentWorkbenchView } from './AgentWorkbenchView';
import { LoginGate } from './LoginGate';
import { ProjectsWorkspaceView } from './ProjectsWorkspaceView';

type TabKey = 'overview' | 'analytics' | 'sessions' | 'user' | 'funnel' | 'agent' | 'projects';
type TimelineFilter = 'all' | 'custom' | 'errors' | 'nav';
type ThemeMode = 'dark' | 'light';

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

function eventDotClass(ev: TimelineEvent): string {
  if (ev.event_type === '$error') return 'g-dot-red';
  if (ev.event_type === '$network') {
    return ev.http_status >= 400 || ev.http_status === 0 ? 'g-dot-amber' : 'g-dot-gray';
  }
  if (ev.event_type === 'custom') return 'g-dot-blue';
  if (ev.event_type === '$identify') return 'g-dot-purple';
  return 'g-dot-green';
}

function eventBadgeClass(ev: TimelineEvent): string {
  if (ev.event_type === '$error') return 'g-badge-red';
  if (ev.event_type === '$network') {
    return ev.http_status >= 400 || ev.http_status === 0 ? 'g-badge-amber' : 'g-badge-gray';
  }
  if (ev.event_type === 'custom') return 'g-badge-blue';
  if (ev.event_type === '$identify') return 'g-badge-purple';
  return 'g-badge-green';
}

const DEFAULT_FUNNEL_STEPS: FunnelStepInput[] = [
  { label: '访问首页', event_type: '$pageview', url_path: '/' },
  { label: '浏览定价页', event_type: '$pageview', url_path: '/pricing' },
  { label: '选择套餐 (自定义)', event_type: 'custom', event_name: 'select_plan' },
  { label: '提交订单 (自定义)', event_type: 'custom', event_name: 'submit_order' },
  { label: '支付成功 (自定义)', event_type: 'custom', event_name: 'payment_succeeded' },
];

export const App: React.FC = () => {
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = window.localStorage.getItem('prooftrace-theme');
    return saved === 'light' ? 'light' : 'dark';
  });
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
  const [filterEventName, setFilterEventName] = useState('');
  const [filterHasErrors, setFilterHasErrors] = useState(false);
  const [filterHasReplay, setFilterHasReplay] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');

  // Selected Session Inspector + rrweb Replay
  const [selectedSession, setSelectedSession] = useState<SessionSummary | null>(null);
  const [sessionEvents, setSessionEvents] = useState<TimelineEvent[]>([]);
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>('all');
  const [replayStream, setReplayStream] = useState<ReplayStreamResponse | null>(null);
  const [replayLoading, setReplayLoading] = useState(false);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [seekTarget, setSeekTarget] = useState<{ offsetMs: number; nonce: number } | null>(null);

  // User Identity Stitching View
  const [actorInput, setActorInput] = useState('');
  const [actorData, setActorData] = useState<ActorTimelineResponse | null>(null);
  const [actorSummary, setActorSummary] = useState<UserActivitySummary | null>(null);
  const [agentNarrativeActor, setAgentNarrativeActor] = useState('');

  // Funnel Builder
  const [funnelSteps, setFunnelSteps] = useState<FunnelStepInput[]>(DEFAULT_FUNNEL_STEPS);
  const [funnelWindowSec, setFunnelWindowSec] = useState(1800);
  const [funnelResult, setFunnelResult] = useState<FunnelResult | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    window.localStorage.setItem('prooftrace-theme', theme);
  }, [theme]);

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
    setSelectedSession(null);
    setSessionEvents([]);
    setReplayStream(null);
    setActorData(null);
    setActorSummary(null);
    setFunnelResult(null);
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

  const openSessionDetail = async (session: SessionSummary) => {
    setSelectedSession(session);
    setSelectedEventId(null);
    setTimelineFilter('all');
    setSeekTarget(null);
    setReplayStream(null);
    setReplayLoading(true);
    setTab('sessions');

    const [tlRes, rpRes] = await Promise.allSettled([
      consoleApi.getSessionTimeline(projectId, session.session_id),
      consoleApi.getReplayStream(projectId, session.session_id),
    ]);

    if (tlRes.status === 'fulfilled') {
      setSessionEvents(tlRes.value.events);
    }
    if (rpRes.status === 'fulfilled') {
      setReplayStream(rpRes.value);
    } else {
      setReplayStream(null);
    }
    setReplayLoading(false);
  };

  const handleSwitchReplayTab = async (tabId: string) => {
    if (!selectedSession) return;
    setReplayLoading(true);
    try {
      const stream = await consoleApi.getReplayStream(projectId, selectedSession.session_id, tabId);
      setReplayStream(stream);
    } finally {
      setReplayLoading(false);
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

  const openActorProfile = async (actorId: string) => {
    if (!actorId.trim()) return;
    const cleanId = actorId.trim();
    setActorInput(cleanId);
    setTab('user');
    const [tlRes, sumRes] = await Promise.all([
      consoleApi.getActorTimeline(projectId, cleanId),
      consoleApi.getUserActivitySummary(projectId, cleanId, 24 * 30).catch(() => ({ summary: null })),
    ]);
    setActorData(tlRes);
    setActorSummary(sumRes.summary);
  };

  const openAgentNarrative = (actorId: string) => {
    setAgentNarrativeActor(actorId);
    setTab('agent');
  };

  const executeFunnel = useCallback(async () => {
    if (!isAuthenticated || !projectId) return;
    try {
      const res = await consoleApi.runFunnel({
        project_id: projectId,
        window_seconds: funnelWindowSec,
        steps: funnelSteps,
      });
      setFunnelResult(res);
    } catch (err) {
      handleAuthExpired(err);
    }
  }, [isAuthenticated, projectId, funnelWindowSec, funnelSteps, handleAuthExpired]);

  useEffect(() => {
    if (tab === 'funnel' && isAuthenticated && projectId) {
      void executeFunnel();
    }
  }, [tab, isAuthenticated, projectId, executeFunnel]);

  const handlePurgeActor = async () => {
    if (!actorData || !projectId) return;
    await consoleApi.deleteActorData(projectId, actorData.actor_id);
    setActorData(null);
    await refreshData();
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
      return ev.event_type === '$error' || (ev.event_type === '$network' && (ev.http_status >= 400 || ev.http_status === 0));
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
              onClick={() => void refreshData()}
              disabled={loading || !projectId}
            >
              <RefreshCw size={13} />
              {loading ? '刷新中' : '刷新数据'}
            </button>
            <div className="g-segmented" role="group" aria-label="Theme switcher">
              <button
                type="button"
                className={theme === 'dark' ? 'active' : ''}
                onClick={() => setTheme('dark')}
                title="Dark Theme"
                aria-label="Dark Theme"
              >
                <Moon size={13} />
              </button>
              <button
                type="button"
                className={theme === 'light' ? 'active' : ''}
                onClick={() => setTheme('light')}
                title="Light Theme"
                aria-label="Light Theme"
              >
                <Sun size={13} />
              </button>
            </div>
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
            onClick={() => setTab('sessions')}
          >
            <Video size={14} />
            <span>会话与画面回放</span>
            {sessions.length > 0 && (
              <span className="g-badge g-badge-gray geist-mono">{sessions.length}</span>
            )}
          </button>
          <button
            type="button"
            className={`v-tab ${tab === 'user' ? 'active' : ''}`}
            onClick={() => setTab('user')}
          >
            <UserCheck size={14} />
            <span>用户全链路归并</span>
          </button>
          <button
            type="button"
            className={`v-tab ${tab === 'funnel' ? 'active' : ''}`}
            onClick={() => setTab('funnel')}
          >
            <GitBranch size={14} />
            <span>自定义转化漏斗</span>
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
              <span className="g-badge g-badge-green">
                <span className="g-dot g-dot-green" />
                Live · Last 24h
              </span>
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
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <button type="button" className="g-btn" onClick={() => setSelectedSession(null)}>
                  <ArrowLeft size={14} /> 返回列表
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

              <button
                type="button"
                className="g-btn g-btn-primary"
                onClick={() => void openActorProfile(selectedSession.resolved_actor_id)}
              >
                <UserCheck size={14} /> 查看该用户跨会话归并档案
              </button>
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
                  {filteredSessionEvents.map((ev) => {
                    const isSelected = selectedEventId === ev.event_id;
                    const hasProps =
                      Object.keys(ev.props_str).length > 0 || Object.keys(ev.props_num).length > 0;
                    return (
                      <div
                        key={ev.event_id}
                        className={`v-log-row ${isSelected ? 'selected' : ''}`}
                        onClick={() => handleSelectTimelineEvent(ev)}
                      >
                        <div className="v-log-top">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                            <span className={`g-dot ${eventDotClass(ev)}`} />
                            <span className={`g-badge ${eventBadgeClass(ev)} geist-mono`}>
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

        {/* ==================== IDENTITY STITCHING VIEW ==================== */}
        {projectId && tab === 'user' && (
          <>
            <div className="v-page-head">
              <div>
                <h1 className="v-page-title">Identity Stitching</h1>
                <p className="v-page-subtitle">
                  零 UPDATE 动态归并登录前匿名浏览记录与登录后实名操作，还原完整用户跨会话轨迹
                </p>
              </div>
            </div>

            <div className="v-filter-bar">
              <div className="v-search-wrap" style={{ maxWidth: 440 }}>
                <Search size={14} />
                <input
                  className="g-input"
                  placeholder="输入 user_id（如 user_ethan_8848）或 anonymous_id..."
                  value={actorInput}
                  onChange={(e) => setActorInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void openActorProfile(actorInput);
                  }}
                />
              </div>
              <button
                type="button"
                className="g-btn g-btn-primary"
                onClick={() => void openActorProfile(actorInput)}
              >
                查询全链路轨迹
              </button>
              {actorData && (
                <button
                  type="button"
                  className="g-btn g-btn-danger"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => void handlePurgeActor()}
                >
                  <Trash2 size={13} /> GDPR 合规清除数据与录像
                </button>
              )}
            </div>

            {actorData ? (
              <>
                {actorSummary && (
                  <section className="v-kpi-strip" style={{ marginBottom: 16 }}>
                    <div className="v-kpi-cell">
                      <div className="v-kpi-label">
                        <span>去重活跃总时长 (30d)</span>
                        <span className="g-dot g-dot-green" />
                      </div>
                      <div className="v-kpi-value tabular-nums">
                        {formatDuration(actorSummary.deduped_active_ms)}
                      </div>
                      <div className="v-kpi-sub">
                        总会话跨度 {formatDuration(actorSummary.wall_span_ms)}
                      </div>
                    </div>
                    <div className="v-kpi-cell">
                      <div className="v-kpi-label">
                        <span>活跃天数 / 会话数</span>
                        <span className="g-dot g-dot-purple" />
                      </div>
                      <div className="v-kpi-value tabular-nums">
                        {actorSummary.active_days} 天 / {actorSummary.session_count}
                      </div>
                      <div className="v-kpi-sub">{actorSummary.pageview_count} 次模块访问</div>
                    </div>
                    <div className="v-kpi-cell">
                      <div className="v-kpi-label">
                        <span>写操作 / 失败数</span>
                        <span className="g-dot g-dot-blue" />
                      </div>
                      <div className="v-kpi-value tabular-nums">
                        {actorSummary.write_action_count}{' '}
                        <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--ds-amber-900)' }}>
                          / {actorSummary.write_error_count} 败
                        </span>
                      </div>
                      <div className="v-kpi-sub">AI 工具调用 {actorSummary.ai_tool_call_count} 次</div>
                    </div>
                    <div className="v-kpi-cell">
                      <div className="v-kpi-label">
                        <span>Top 耗时模块</span>
                        <span className="g-dot g-dot-gray" />
                      </div>
                      <div className="geist-mono" style={{ fontSize: 12.5, fontWeight: 600, marginTop: 4 }}>
                        {actorSummary.top_modules[0]?.module_key || '—'}
                      </div>
                      <div className="v-kpi-sub">
                        {actorSummary.top_modules[0]
                          ? formatDuration(actorSummary.top_modules[0].active_ms)
                          : '无停留记录'}
                      </div>
                    </div>
                  </section>
                )}
              <section className="g-card" style={{ overflow: 'hidden' }}>
                <div className="v-card-head">
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span className="g-badge g-badge-purple geist-mono">
                      <span className="g-dot g-dot-purple" />
                      Canonical Actor: {actorData.actor_id}
                    </span>
                    <span className="g-badge g-badge-gray tabular-nums">
                      关联会话: {actorData.session_ids.length}
                    </span>
                    <span className="g-badge g-badge-green geist-mono">
                      已归并匿名设备: {actorData.linked_anonymous_ids.join(', ')}
                    </span>
                  </div>
                </div>

                <table className="v-table" data-testid="actor-timeline-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>上报时身份状态</th>
                      <th>事件</th>
                      <th>页面路径</th>
                      <th>属性 / 异常详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {actorData.events.map((ev) => (
                      <tr key={ev.event_id}>
                        <td className="geist-mono" style={{ color: 'var(--ds-gray-900)', fontSize: 12 }}>
                          {formatTime(ev.event_time)}
                        </td>
                        <td>
                          {ev.user_id ? (
                            <span className="g-badge g-badge-green">
                              <span className="g-dot g-dot-green" />
                              已登录 ({ev.user_id})
                            </span>
                          ) : (
                            <span className="g-badge g-badge-amber">
                              <span className="g-dot g-dot-amber" />
                              登录前匿名 · 零UPDATE归并
                            </span>
                          )}
                        </td>
                        <td>
                          <span className={`g-badge ${eventBadgeClass(ev)} geist-mono`}>
                            {ev.event_name}
                          </span>
                        </td>
                        <td className="geist-mono" style={{ fontSize: 12.5 }}>
                          {ev.url_path}
                        </td>
                        <td
                          className="geist-mono"
                          style={{
                            fontSize: 11.5,
                            color: 'var(--ds-gray-900)',
                            maxWidth: 420,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {ev.error_message ||
                            JSON.stringify({ ...ev.props_str, ...ev.props_num }).slice(0, 140)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
              </>
            ) : (
              <section className="g-card">
                <div className="v-empty">
                  请输入 <code className="geist-mono">user_id</code> 或从「会话与画面回放」中点击用户进入归并档案。
                </div>
              </section>
            )}
          </>
        )}

        {/* ==================== CUSTOM FUNNEL VIEW ==================== */}
        {projectId && tab === 'funnel' && (
          <>
            <div className="v-page-head">
              <div>
                <h1 className="v-page-title">Conversion Funnels</h1>
                <p className="v-page-subtitle">
                  基于归并用户去重的多步转化漏斗（windowFunnel），自动关联每步流失遭遇的 JS/API 故障
                </p>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <span style={{ fontSize: 12.5, color: 'var(--ds-gray-900)' }}>转化窗口 (s)</span>
                <input
                  className="g-input geist-mono"
                  type="number"
                  style={{ width: 88 }}
                  value={funnelWindowSec}
                  onChange={(e) => setFunnelWindowSec(Number(e.target.value) || 1800)}
                />
                <button
                  type="button"
                  className="g-btn"
                  onClick={() =>
                    setFunnelSteps([
                      ...funnelSteps,
                      { label: '新步骤', event_type: 'custom', event_name: '' },
                    ])
                  }
                >
                  <Plus size={13} /> 添加步骤
                </button>
                <button
                  type="button"
                  className="g-btn g-btn-primary"
                  onClick={() => void executeFunnel()}
                >
                  计算漏斗转化
                </button>
              </div>
            </div>

            <section className="g-card">
              <div className="v-card-head">
                <span className="v-card-title">步骤定义 (Steps)</span>
              </div>
              <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {funnelSteps.map((s, idx) => (
                  <div
                    key={idx}
                    style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
                  >
                    <span className="g-badge g-badge-gray geist-mono" style={{ minWidth: 56, justifyContent: 'center' }}>
                      Step {idx + 1}
                    </span>
                    <input
                      className="g-input"
                      placeholder="步骤名称"
                      value={s.label ?? ''}
                      onChange={(e) => {
                        const next = [...funnelSteps];
                        next[idx] = { ...s, label: e.target.value };
                        setFunnelSteps(next);
                      }}
                    />
                    <select
                      className="g-select geist-mono"
                      value={s.event_type}
                      onChange={(e) => {
                        const next = [...funnelSteps];
                        next[idx] = { ...s, event_type: e.target.value as EventType };
                        setFunnelSteps(next);
                      }}
                    >
                      <option value="$pageview">$pageview</option>
                      <option value="custom">custom</option>
                      <option value="$identify">$identify</option>
                    </select>
                    {s.event_type === '$pageview' ? (
                      <input
                        className="g-input geist-mono"
                        placeholder="URL 路径如 /pricing"
                        value={s.url_path ?? ''}
                        onChange={(e) => {
                          const next = [...funnelSteps];
                          next[idx] = { ...s, url_path: e.target.value, event_name: undefined };
                          setFunnelSteps(next);
                        }}
                      />
                    ) : (
                      <input
                        className="g-input geist-mono"
                        placeholder="事件名如 submit_order"
                        value={s.event_name ?? ''}
                        onChange={(e) => {
                          const next = [...funnelSteps];
                          next[idx] = { ...s, event_name: e.target.value, url_path: undefined };
                          setFunnelSteps(next);
                        }}
                      />
                    )}
                    {funnelSteps.length > 1 && (
                      <button
                        type="button"
                        className="g-btn g-btn-ghost g-btn-sm"
                        onClick={() => setFunnelSteps(funnelSteps.filter((_, i) => i !== idx))}
                      >
                        移除
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>

            {funnelResult && (
              <section className="g-card" data-testid="funnel-results">
                <div className="v-card-head">
                  <span className="v-card-title">转化结果与流失归因</span>
                  <span className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-900)' }}>
                    Window: {funnelResult.window_seconds}s
                  </span>
                </div>
                <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                  {funnelResult.steps.map((st) => (
                    <div key={st.step}>
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'baseline',
                          marginBottom: 7,
                          gap: 12,
                          flexWrap: 'wrap',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-700)' }}>
                            0{st.step}
                          </span>
                          <span style={{ fontWeight: 500 }}>{st.label}</span>
                        </div>
                        <div className="geist-mono" style={{ fontSize: 12.5, display: 'flex', gap: 12 }}>
                          <span style={{ fontWeight: 600 }}>{st.actors_reached} 用户</span>
                          <span style={{ color: 'var(--ds-gray-900)' }}>
                            总转化 <strong style={{ color: 'var(--ds-gray-1000)' }}>{st.conversion_from_start_pct}%</strong>
                          </span>
                          <span style={{ color: 'var(--ds-green-900)' }}>
                            较上步 {st.conversion_from_prev_pct}%
                          </span>
                        </div>
                      </div>
                      <div className="v-funnel-track">
                        <div
                          className="v-funnel-fill"
                          style={{ width: `${Math.max(1.5, st.conversion_from_start_pct)}%` }}
                        />
                      </div>
                      {st.dropoff_errors.length > 0 && (
                        <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                          <span style={{ fontSize: 12, color: 'var(--ds-red-900)' }}>流失步异常归因:</span>
                          {st.dropoff_errors.map((de, i) => (
                            <span key={i} className="g-badge g-badge-red">
                              <span className="g-dot g-dot-red" />
                              {de.message.slice(0, 56)} ({de.affected_actors} 人受阻)
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        {/* ==================== MODULE & DWELL ANALYTICS VIEW ==================== */}
        {projectId && tab === 'analytics' && (
          <ModuleAnalyticsView
            projectId={projectId}
            onInspectActor={(aid) => void openActorProfile(aid)}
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
