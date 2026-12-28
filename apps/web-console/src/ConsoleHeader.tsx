import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import {
  Activity,
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  ClipboardList,
  Clock,
  FolderKanban,
  GitBranch,
  KeyRound,
  LayoutGrid,
  LogOut,
  MoreHorizontal,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Users,
  Video,
} from 'lucide-react';
import type { CurrentUser, ProjectConfig } from '@prooftrace/protocol';
import { BrandLogo } from './BrandLogo';
import { ProjectSwitcher } from './ProjectSwitcher';
import { ThemeSwitcher, type useTheme } from './ThemeSwitcher';
import {
  PROJECT_ROUTE_TABS,
  ROUTES,
  WORKSPACE_ROUTE_TABS,
  type ProjectTabKey,
  type TabKey,
  type WorkspaceTabKey,
} from './routes';

const PROJECT_TAB_ICONS: Record<ProjectTabKey, React.ComponentType<{ size?: number }>> = {
  overview: Activity,
  analytics: Clock,
  stability: ShieldAlert,
  security: ShieldCheck,
  sessions: Video,
  behavior: GitBranch,
  agent: Sparkles,
  settings: Settings,
};

const WORKSPACE_TAB_ICONS: Record<WorkspaceTabKey, React.ComponentType<{ size?: number }>> = {
  projects: FolderKanban,
  members: Users,
  tokens: KeyRound,
  audit: ClipboardList,
  guide: BookOpen,
};

interface ConsoleHeaderProps {
  scope: 'workspace' | 'project';
  activeTab: TabKey;
  projects: ProjectConfig[];
  activeProject: ProjectConfig | null;
  sessionsCount: number;
  currentUser: CurrentUser | null;
  authRequired: boolean;
  canCreateProject?: boolean;
  demoSiteUrl?: string;
  themeState: ReturnType<typeof useTheme>;
  onSelectProject: (projectId: string) => void;
  onOpenProjectsPanel: () => void;
  onCreateProject: () => void;
  onPreloadProjectTab: (tabKey: ProjectTabKey) => void;
  onPreloadWorkspaceTab?: (tabKey: WorkspaceTabKey) => void;
  onStartIntro?: () => void;
  onLogout: () => void;
}

export const ConsoleHeader: React.FC<ConsoleHeaderProps> = ({
  scope,
  activeTab,
  projects,
  activeProject,
  sessionsCount,
  currentUser,
  authRequired,
  canCreateProject = true,
  demoSiteUrl,
  themeState,
  onSelectProject,
  onOpenProjectsPanel,
  onCreateProject,
  onPreloadProjectTab,
  onPreloadWorkspaceTab,
  onStartIntro,
  onLogout,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const showProjectSubnav = scope === 'project' && Boolean(activeProject);
  const showWorkspaceSubnav = scope === 'workspace';
  const isAdmin = !authRequired || currentUser?.role === 'admin';
  const visibleWorkspaceTabs = WORKSPACE_ROUTE_TABS.filter((tabItem) => {
    if (tabItem.key === 'tokens') return authRequired && Boolean(currentUser);
    if (tabItem.key === 'members') return authRequired && currentUser?.role === 'admin';
    if (tabItem.key === 'audit') return isAdmin;
    return true;
  });
  const showUtilityMenu = Boolean(currentUser || demoSiteUrl || onStartIntro);

  return (
    <header className="v-header">
      <div className="v-header-top">
        {/* Left: Clean Breadcrumb Scope */}
        <div className="v-scope">
          <Link
            to={ROUTES.projects}
            className="v-brand-link"
            title="返回项目工作台"
            data-testid="brand-home-link"
          >
            <span className="v-logo-mark" data-testid="brand-logo">
              <BrandLogo size={24} />
            </span>
            <span className="v-brand-name">ProofTrace</span>
          </Link>

          <span className="v-slash" aria-hidden="true">
            /
          </span>

          {scope === 'project' ? (
            <ProjectSwitcher
              projects={projects}
              activeProject={activeProject}
              canCreateProject={canCreateProject}
              onSelectProject={onSelectProject}
              onOpenProjectsPanel={onOpenProjectsPanel}
              onCreateProject={onCreateProject}
            />
          ) : activeTab === 'members' ? (
            <div className="v-crumb-trail">
              <Link to={ROUTES.projects} className="v-crumb-link">
                项目工作台
              </Link>
              <span className="v-slash" aria-hidden="true">
                /
              </span>
              <span className="v-crumb-current">成员管理</span>
            </div>
          ) : activeTab === 'tokens' ? (
            <div className="v-crumb-trail">
              <Link to={ROUTES.projects} className="v-crumb-link">
                项目工作台
              </Link>
              <span className="v-slash" aria-hidden="true">
                /
              </span>
              <span className="v-crumb-current">个人 MCP 令牌</span>
            </div>
          ) : activeTab === 'audit' ? (
            <div className="v-crumb-trail">
              <Link to={ROUTES.projects} className="v-crumb-link">
                项目工作台
              </Link>
              <span className="v-slash" aria-hidden="true">
                /
              </span>
              <span className="v-crumb-current">审计中心</span>
            </div>
          ) : activeTab === 'guide' ? (
            <div className="v-crumb-trail">
              <Link to={ROUTES.projects} className="v-crumb-link">
                项目工作台
              </Link>
              <span className="v-slash" aria-hidden="true">
                /
              </span>
              <span className="v-crumb-current">接入说明</span>
            </div>
          ) : (
            <span className="v-crumb-current">项目工作台</span>
          )}
        </div>

        {/* Right: Minimal Global Controls */}
        <div className="v-header-actions">
          {scope === 'project' && (
            <Link
              to={ROUTES.projects}
              className="g-btn g-btn-ghost g-btn-sm v-all-projects-link"
              title="打开项目选择面板"
              data-testid="header-projects-panel-link"
            >
              <LayoutGrid size={13} />
              <span>所有项目</span>
            </Link>
          )}

          <ThemeSwitcher theme={themeState.theme} setTheme={themeState.setTheme} />

          {showUtilityMenu && (
            <div className="v-menu-wrap" ref={menuRef}>
              {currentUser ? (
                <button
                  type="button"
                  className={`v-account-trigger ${menuOpen ? 'open' : ''}`}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen((v) => !v)}
                  title={`${currentUser.name} (${currentUser.role})`}
                  data-testid="account-menu-trigger"
                >
                  {currentUser.avatar_url ? (
                    <img
                      src={currentUser.avatar_url}
                      alt={currentUser.name}
                      className="v-avatar-img"
                    />
                  ) : (
                    <span className="v-avatar-fallback">
                      {(currentUser.name || 'U').slice(0, 1).toUpperCase()}
                    </span>
                  )}
                  <span className="v-account-name">{currentUser.name}</span>
                  <ChevronDown size={12} className="v-switcher-chevron" />
                </button>
              ) : (
                <button
                  type="button"
                  className={`g-btn g-btn-ghost v-icon-btn ${menuOpen ? 'active' : ''}`}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-label="更多选项"
                  title="更多选项"
                  onClick={() => setMenuOpen((v) => !v)}
                  data-testid="utility-menu-trigger"
                >
                  <MoreHorizontal size={15} />
                </button>
              )}

              {menuOpen && (
                <div className="v-dropdown-menu" role="menu">
                  {currentUser && (
                    <div className="v-dropdown-header">
                      <div className="v-dropdown-user-name">{currentUser.name}</div>
                      <div className="v-dropdown-user-meta geist-mono">{currentUser.role}</div>
                    </div>
                  )}

                  <Link
                    to={ROUTES.projects}
                    className="v-dropdown-item"
                    role="menuitem"
                    onClick={() => setMenuOpen(false)}
                  >
                    <LayoutGrid size={13} />
                    <span>项目工作台</span>
                  </Link>

                  {authRequired && currentUser?.role === 'admin' && (
                    <Link
                      to={ROUTES.members}
                      className="v-dropdown-item"
                      role="menuitem"
                      onClick={() => setMenuOpen(false)}
                    >
                      <Users size={13} />
                      <span>成员管理</span>
                    </Link>
                  )}

                  {authRequired && currentUser && (
                    <Link
                      to={ROUTES.tokens}
                      className="v-dropdown-item"
                      role="menuitem"
                      onClick={() => setMenuOpen(false)}
                    >
                      <KeyRound size={13} />
                      <span>个人 MCP 令牌</span>
                    </Link>
                  )}

                  {isAdmin && (
                    <Link
                      to={ROUTES.audit}
                      className="v-dropdown-item"
                      role="menuitem"
                      onClick={() => setMenuOpen(false)}
                    >
                      <ClipboardList size={13} />
                      <span>审计中心</span>
                    </Link>
                  )}

                  <Link
                    to={ROUTES.guide}
                    className="v-dropdown-item"
                    role="menuitem"
                    onClick={() => setMenuOpen(false)}
                  >
                    <BookOpen size={13} />
                    <span>接入说明</span>
                  </Link>

                  {onStartIntro && activeProject && (
                    <button
                      type="button"
                      className="v-dropdown-item"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onStartIntro();
                      }}
                    >
                      <BookOpen size={13} />
                      <span>行为分析引导</span>
                    </button>
                  )}

                  {demoSiteUrl && (
                    <>
                      <div className="v-dropdown-divider" />
                      <a
                        href={demoSiteUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="v-dropdown-item v-dropdown-item-muted"
                        role="menuitem"
                        onClick={() => setMenuOpen(false)}
                      >
                        <ArrowUpRight size={13} />
                        <span>Demo 演示站</span>
                      </a>
                    </>
                  )}

                  {currentUser && (
                    <>
                      <div className="v-dropdown-divider" />
                      <button
                        type="button"
                        className="v-dropdown-item v-dropdown-item-danger"
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          onLogout();
                        }}
                      >
                        <LogOut size={13} />
                        <span>退出登录</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Row 2: Context-Aware Sub-Navigation */}
      {showProjectSubnav && activeProject && (
        <nav className="v-subnav-wrap" aria-label="项目模块导航">
          {PROJECT_ROUTE_TABS.map((tabItem) => {
            const Icon = PROJECT_TAB_ICONS[tabItem.key];
            const isActive = activeTab === tabItem.key;
            return (
              <Link
                key={tabItem.key}
                to={tabItem.buildPath(activeProject.id)}
                className={`v-tab ${isActive ? 'active' : ''}`}
                aria-current={isActive ? 'page' : undefined}
                data-testid={tabItem.testId}
                onMouseEnter={() => onPreloadProjectTab(tabItem.key)}
                onFocus={() => onPreloadProjectTab(tabItem.key)}
              >
                <Icon size={14} />
                <span>{tabItem.label}</span>
                {tabItem.key === 'sessions' && sessionsCount > 0 && (
                  <span className="g-badge g-badge-gray geist-mono">{sessionsCount}</span>
                )}
              </Link>
            );
          })}
        </nav>
      )}

      {showWorkspaceSubnav && (
        <nav className="v-subnav-wrap" aria-label="工作台导航">
          {visibleWorkspaceTabs.map((tabItem) => {
            const Icon = WORKSPACE_TAB_ICONS[tabItem.key];
            const isActive = activeTab === tabItem.key;
            return (
              <Link
                key={tabItem.key}
                to={tabItem.to}
                className={`v-tab ${isActive ? 'active' : ''}`}
                aria-current={isActive ? 'page' : undefined}
                data-testid={tabItem.testId}
                onMouseEnter={() => onPreloadWorkspaceTab?.(tabItem.key)}
                onFocus={() => onPreloadWorkspaceTab?.(tabItem.key)}
              >
                <Icon size={14} />
                <span>{tabItem.label}</span>
                {tabItem.key === 'projects' && (
                  <span className="g-badge g-badge-gray geist-mono">{projects.length}</span>
                )}
              </Link>
            );
          })}
        </nav>
      )}
    </header>
  );
};
