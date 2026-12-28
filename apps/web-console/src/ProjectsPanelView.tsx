import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import {
  Activity,
  ArrowRight,
  Check,
  Clock,
  Copy,
  FolderPlus,
  GitBranch,
  Globe,
  Lock,
  Plus,
  Search,
  Settings,
  Sparkles,
  Video,
  X,
} from 'lucide-react';
import type {
  CurrentUser,
  ProjectConfig,
  ProjectEnvironment,
  ReplayMode,
} from '@prooftrace/protocol';
import { consoleApi } from './api';
import {
  ENV_META,
  ENV_ORDER,
  formatReplaySummary,
  percentToSampleRate,
  SAMPLE_RATE_PRESETS,
} from './projectMeta';
import {
  buildProjectAgentPath,
  buildProjectAnalyticsPath,
  buildProjectFunnelPath,
  buildProjectOverviewPath,
  buildProjectSessionsPath,
  buildProjectSettingsPath,
} from './routes';

interface ProjectsPanelViewProps {
  projects: ProjectConfig[];
  lastProjectId: string;
  projectsLoaded: boolean;
  canCreateProject?: boolean;
  currentUser?: CurrentUser | null;
  onProjectsChanged: () => Promise<void>;
}

function parseOrigins(raw: string): string[] {
  const list = raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : ['*'];
}

export const ProjectsPanelView: React.FC<ProjectsPanelViewProps> = ({
  projects,
  lastProjectId,
  projectsLoaded,
  canCreateProject = true,
  currentUser,
  onProjectsChanged,
}) => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState('');
  const [envFilter, setEnvFilter] = useState<'all' | ProjectEnvironment>('all');
  const [copiedKeyId, setCopiedKeyId] = useState('');

  // Create modal state
  const [createOpen, setCreateOpen] = useState(
    () => canCreateProject && searchParams.get('create') === '1'
  );
  const [newName, setNewName] = useState('');
  const [newEnv, setNewEnv] = useState<ProjectEnvironment>('test');
  const [newOrigins, setNewOrigins] = useState('*');
  const [newReplay, setNewReplay] = useState<ReplayMode>('sample');
  const [newSamplePct, setNewSamplePct] = useState(20);
  const [newRetention, setNewRetention] = useState(90);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState('');
  const [createdProject, setCreatedProject] = useState<ProjectConfig | null>(null);

  useEffect(() => {
    if (searchParams.get('create') === '1') {
      if (canCreateProject) {
        setCreateOpen(true);
      }
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete('create');
          return next;
        },
        { replace: true }
      );
    }
  }, [canCreateProject, searchParams, setSearchParams]);

  useEffect(() => {
    if (!createOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCreateOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [createOpen]);

  const envCounts = useMemo(() => {
    const counts: Record<ProjectEnvironment, number> = {
      prod: 0,
      staging: 0,
      test: 0,
      dev: 0,
    };
    for (const p of projects) {
      counts[p.environment] = (counts[p.environment] ?? 0) + 1;
    }
    return counts;
  }, [projects]);

  const filteredProjects = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return projects.filter((p) => {
      if (envFilter !== 'all' && p.environment !== envFilter) return false;
      if (!needle) return true;
      return (
        p.name.toLowerCase().includes(needle) ||
        p.id.toLowerCase().includes(needle) ||
        p.environment.toLowerCase().includes(needle) ||
        p.allowed_origins.some((o) => o.toLowerCase().includes(needle))
      );
    });
  }, [projects, query, envFilter]);

  const handleCopyKey = (id: string, key: string) => {
    void navigator.clipboard?.writeText(key);
    setCopiedKeyId(id);
    window.setTimeout(() => {
      setCopiedKeyId((prev) => (prev === id ? '' : prev));
    }, 1500);
  };

  const handleNewReplayChange = (nextMode: ReplayMode) => {
    setNewReplay(nextMode);
    if (nextMode === 'always') {
      setNewSamplePct(100);
    } else if (nextMode === 'sample' && newSamplePct <= 0) {
      setNewSamplePct(20);
    }
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setCreating(true);
    setFormError('');
    const effectiveSampleRate =
      newReplay === 'always'
        ? 1
        : newReplay === 'off'
          ? 0
          : percentToSampleRate(newSamplePct);
    try {
      const { project } = await consoleApi.createProject({
        name: newName.trim(),
        environment: newEnv,
        visibility: 'private',
        allowed_origins: parseOrigins(newOrigins),
        replay_mode: newReplay,
        replay_sample_rate: effectiveSampleRate,
        retention_days: newRetention,
      });
      setNewName('');
      setNewOrigins('*');
      setNewReplay('sample');
      setNewSamplePct(20);
      setCreateOpen(false);
      setCreatedProject(project);
      await onProjectsChanged();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '创建项目失败');
    } finally {
      setCreating(false);
    }
  };

  const hasFilters = Boolean(query.trim() || envFilter !== 'all');

  return (
    <>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">项目工作台</h1>
          <p className="v-page-subtitle">
            选择一个项目进入独立监控空间，所有项目均按成员隔离（仅创建者、受邀成员与管理员可见）
          </p>
        </div>
        {canCreateProject ? (
          <button
            type="button"
            className="g-btn g-btn-primary"
            onClick={() => {
              setFormError('');
              setCreateOpen(true);
            }}
            data-testid="open-create-project-btn"
          >
            <Plus size={14} />
            新建项目
          </button>
        ) : (
          <span
            className="g-badge g-badge-gray"
            title="仅 member 与 admin 可创建项目，请联系管理员调整角色"
            data-testid="viewer-no-create-badge"
          >
            <Lock size={11} /> {currentUser?.role ?? 'viewer'} 只读角色（不可新建项目）
          </span>
        )}
      </div>

      {createdProject && (
        <div className="v-callout v-callout-success" role="status">
          <div className="v-callout-content">
            <div className="v-callout-title">
              已创建项目「{createdProject.name}」并签发独立上报 Key
            </div>
            <div className="v-callout-sub geist-mono">
              Key: {createdProject.public_api_key}
            </div>
          </div>
          <div className="v-callout-actions">
            <button
              type="button"
              className="g-btn g-btn-sm"
              onClick={() => handleCopyKey(`created-${createdProject.id}`, createdProject.public_api_key)}
            >
              {copiedKeyId === `created-${createdProject.id}` ? (
                <Check size={12} />
              ) : (
                <Copy size={12} />
              )}
              复制 Key
            </button>
            <Link
              to={buildProjectSettingsPath(createdProject.id, 'sdk')}
              className="g-btn g-btn-sm"
            >
              SDK 接入代码
            </Link>
            <Link
              to={buildProjectOverviewPath(createdProject.id)}
              className="g-btn g-btn-primary g-btn-sm"
            >
              进入项目 <ArrowRight size={12} />
            </Link>
            <button
              type="button"
              className="g-btn g-btn-ghost g-btn-sm"
              aria-label="关闭提示"
              onClick={() => setCreatedProject(null)}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {/* Search & Environment Filter Toolbar */}
      <div className="v-projects-toolbar">
        <div className="v-search-wrap">
          <Search size={14} />
          <input
            className="g-input"
            placeholder="搜索项目名称、ID 或允许域名..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索项目"
          />
        </div>

        <div className="g-segmented" role="group" aria-label="按环境筛选">
          <button
            type="button"
            className={envFilter === 'all' ? 'active' : ''}
            onClick={() => setEnvFilter('all')}
          >
            全部
            <span className="v-seg-count geist-mono">{projects.length}</span>
          </button>
          {ENV_ORDER.map((env) => (
            <button
              key={env}
              type="button"
              className={envFilter === env ? 'active' : ''}
              onClick={() => setEnvFilter(env)}
            >
              <span className={`g-dot ${ENV_META[env].dotClass}`} />
              <span className="geist-mono">{ENV_META[env].label}</span>
              {envCounts[env] > 0 && (
                <span className="v-seg-count geist-mono">{envCounts[env]}</span>
              )}
            </button>
          ))}
        </div>

        {hasFilters && (
          <button
            type="button"
            className="g-btn g-btn-ghost g-btn-sm"
            onClick={() => {
              setQuery('');
              setEnvFilter('all');
            }}
          >
            <X size={13} /> 重置筛选
          </button>
        )}
      </div>

      {/* Projects Grid */}
      {!projectsLoaded ? (
        <section className="g-card">
          <div className="v-empty" role="status">
            正在加载项目列表...
          </div>
        </section>
      ) : projects.length === 0 ? (
        <section className="g-card v-empty-panel">
          <FolderPlus size={28} className="v-empty-panel-icon" />
          <div className="v-empty-panel-title">还没有可访问的项目</div>
          <p className="v-empty-panel-desc">
            {canCreateProject
              ? '创建你的第一个监控项目（如 test / prod 环境），系统将自动分配独立的模块路径与上报 API Key；或通过同事分享的邀请链接加入已有项目。'
              : '当前账号角色为 viewer（无法创建项目），请通过同事分享的项目邀请链接加入已有项目，或联系管理员升级为 member 权限。'}
          </p>
          {canCreateProject && (
            <button
              type="button"
              className="g-btn g-btn-primary"
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={14} /> 创建第一个项目
            </button>
          )}
        </section>
      ) : filteredProjects.length === 0 ? (
        <section className="g-card v-empty-panel">
          <div className="v-empty-panel-title">没有匹配当前筛选条件的项目</div>
          <p className="v-empty-panel-desc">尝试清空关键词或切换到其他环境筛选。</p>
          <button
            type="button"
            className="g-btn"
            onClick={() => {
              setQuery('');
              setEnvFilter('all');
            }}
          >
            清除筛选条件
          </button>
        </section>
      ) : (
        <div className="v-projects-grid" data-testid="projects-grid">
          {filteredProjects.map((project) => {
            const envMeta = ENV_META[project.environment];
            const isMaskedKey = project.public_api_key.includes('••••');
            const isRecent = project.id === lastProjectId;
            const originsPreview =
              project.allowed_origins.length > 0
                ? `${project.allowed_origins.slice(0, 2).join(', ')}${
                    project.allowed_origins.length > 2
                      ? ` +${project.allowed_origins.length - 2}`
                      : ''
                  }`
                : '*';

            return (
              <article
                key={project.id}
                className={`g-card v-project-card ${isRecent ? 'recent' : ''}`}
                data-testid={`project-card-${project.id}`}
                onClick={(e) => {
                  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
                    return;
                  }
                  const target = e.target as HTMLElement | null;
                  if (target?.closest('a, button, input, select, textarea')) return;
                  if (window.getSelection?.()?.toString()) return;
                  navigate(buildProjectOverviewPath(project.id));
                }}
              >
                <div className="v-project-card-body">
                  <div className="v-project-card-head">
                    <Link
                      to={buildProjectOverviewPath(project.id)}
                      className="v-project-card-title-link"
                      data-testid={`enter-project-${project.id}`}
                    >
                      <span className={`g-dot ${envMeta.dotClass}`} />
                      <span className="v-project-card-title">{project.name}</span>
                      <ArrowRight size={14} className="v-project-card-arrow" />
                    </Link>

                    <div className="v-project-card-badges">
                      <span className={`g-badge ${envMeta.badgeClass} geist-mono`}>
                        {envMeta.label}
                      </span>
                      <span className="g-badge g-badge-purple">
                        Private
                      </span>
                    </div>
                  </div>

                  <div className="v-project-card-id-row">
                    <span className="geist-mono v-project-card-id">{project.id}</span>
                    {isRecent && <span className="g-badge g-badge-blue">最近访问</span>}
                    {project.effective_role && (
                      <span className="g-badge g-badge-gray geist-mono">
                        {project.effective_role}
                      </span>
                    )}
                  </div>

                  <div className="v-project-card-meta">
                    <div className="v-project-meta-row">
                      <span className="v-project-meta-label">上报 Key</span>
                      {isMaskedKey ? (
                        <span
                          className="v-project-key-chip geist-mono"
                          title="仅项目所有者或编辑者可复制完整 Key"
                        >
                          <Lock size={11} />
                          <span>{project.public_api_key}</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="v-project-key-chip v-project-key-copy geist-mono"
                          onClick={() => handleCopyKey(project.id, project.public_api_key)}
                          title="点击复制 SDK Public API Key"
                        >
                          <span>
                            {project.public_api_key.length > 26
                              ? `${project.public_api_key.slice(0, 24)}...`
                              : project.public_api_key}
                          </span>
                          {copiedKeyId === project.id ? (
                            <Check size={11} />
                          ) : (
                            <Copy size={11} />
                          )}
                        </button>
                      )}
                    </div>

                    <div className="v-project-meta-row">
                      <span className="v-project-meta-label">配置摘要</span>
                      <span className="v-project-meta-summary">
                        <span>录屏：{formatReplaySummary(project.replay_mode, project.replay_sample_rate)}</span>
                        <span className="v-meta-sep">·</span>
                        <span className="tabular-nums">留存 {project.retention_days} 天</span>
                      </span>
                    </div>

                    <div className="v-project-meta-row">
                      <span className="v-project-meta-label">允许来源</span>
                      <span className="v-project-meta-origin geist-mono" title={project.allowed_origins.join(', ')}>
                        <Globe size={11} />
                        <span>{originsPreview}</span>
                      </span>
                    </div>
                  </div>
                </div>

                {/* Direct Project-Scoped Module Shortcuts */}
                <div className="v-project-card-links" aria-label={`${project.name} 功能模块快捷入口`}>
                  <Link to={buildProjectOverviewPath(project.id)} className="v-project-module-link">
                    <Activity size={12} />
                    <span>总览</span>
                  </Link>
                  <Link to={buildProjectAnalyticsPath(project.id)} className="v-project-module-link">
                    <Clock size={12} />
                    <span>耗时</span>
                  </Link>
                  <Link to={buildProjectSessionsPath(project.id)} className="v-project-module-link">
                    <Video size={12} />
                    <span>会话</span>
                  </Link>
                  <Link to={buildProjectFunnelPath(project.id)} className="v-project-module-link">
                    <GitBranch size={12} />
                    <span>漏斗</span>
                  </Link>
                  <Link to={buildProjectAgentPath(project.id)} className="v-project-module-link">
                    <Sparkles size={12} />
                    <span>Agent</span>
                  </Link>
                  <Link
                    to={buildProjectSettingsPath(project.id)}
                    className="v-project-module-link v-project-module-settings"
                    title="项目设置与密钥管理"
                  >
                    <Settings size={12} />
                    <span>设置</span>
                  </Link>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Create Project Modal */}
      {createOpen && (
        <div
          className="v-modal-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setCreateOpen(false);
          }}
        >
          <section
            className="g-card v-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-project-modal-title"
            data-testid="create-project-modal"
          >
            <div className="v-card-head">
              <span id="create-project-modal-title" className="v-card-title">
                新建监控项目
              </span>
              <button
                type="button"
                className="g-btn g-btn-ghost g-btn-sm"
                aria-label="关闭弹窗"
                onClick={() => setCreateOpen(false)}
              >
                <X size={14} />
              </button>
            </div>

            <form
              className="v-card-body v-modal-form"
              onSubmit={(e) => void handleCreateProject(e)}
            >
              {formError && (
                <div className="v-callout v-callout-error" role="alert">
                  {formError}
                </div>
              )}

              <div className="v-form-grid">
                <div className="v-form-field v-form-field-full">
                  <label htmlFor="new-project-name">项目名称 *</label>
                  <input
                    id="new-project-name"
                    className="g-input"
                    placeholder="例如 admin-cloudplatform (prod)"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    autoFocus
                    required
                  />
                </div>

                <div className="v-form-field">
                  <label htmlFor="new-project-env">环境（决定 Key 前缀）</label>
                  <select
                    id="new-project-env"
                    className="g-select"
                    value={newEnv}
                    onChange={(e) => setNewEnv(e.target.value as ProjectEnvironment)}
                  >
                    <option value="dev">dev (pk_test_*)</option>
                    <option value="test">test (pk_test_*)</option>
                    <option value="staging">staging (pk_test_*)</option>
                    <option value="prod">prod (pk_live_*)</option>
                  </select>
                </div>

                <div className="v-form-field">
                  <label>可见范围</label>
                  <div
                    className="g-input"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      color: 'var(--ds-gray-900)',
                      background: 'var(--ds-gray-alpha-100)',
                    }}
                  >
                    <Lock size={12} /> 私有（仅自己、受邀成员与 Admin 可见）
                  </div>
                </div>

                <div className="v-form-field">
                  <label htmlFor="new-project-replay">录屏采集策略 (rrweb)</label>
                  <select
                    id="new-project-replay"
                    className="g-select"
                    value={newReplay}
                    onChange={(e) => handleNewReplayChange(e.target.value as ReplayMode)}
                  >
                    <option value="always">always（全量采样 · 100% 录制）</option>
                    <option value="sample">sample（按比例采样 · 自定义比例）</option>
                    <option value="on_error">on_error（仅异常触发 · 报错回溯 60s）</option>
                    <option value="off">off（关闭录屏）</option>
                  </select>
                </div>

                <div className="v-form-field">
                  <label htmlFor="new-project-retention">留存天数</label>
                  <input
                    id="new-project-retention"
                    type="number"
                    className="g-input geist-mono"
                    min={1}
                    max={3650}
                    value={newRetention}
                    onChange={(e) => setNewRetention(Number(e.target.value) || 90)}
                  />
                </div>

                <div className="v-form-field v-form-field-full">
                  <div className="v-replay-policy-box">
                    <div className="v-replay-policy-head">
                      {newReplay === 'sample' ? (
                        <label htmlFor="new-project-sample-rate">会话录屏采样比例</label>
                      ) : (
                        <span className="v-replay-policy-title">会话录屏采样比例</span>
                      )}
                      <span className="g-badge g-badge-blue geist-mono">
                        {newReplay === 'always'
                          ? '100% 全量'
                          : newReplay === 'sample'
                            ? `${newSamplePct}% 按比例`
                            : newReplay === 'on_error'
                              ? '仅异常触发'
                              : '已关闭'}
                      </span>
                    </div>

                    {newReplay === 'sample' && (
                      <div className="v-sample-rate-row">
                        <input
                          type="range"
                          aria-label="新建项目采样比例滑块"
                          className="v-sample-slider"
                          min={0}
                          max={100}
                          step={1}
                          value={Math.max(0, Math.min(100, newSamplePct))}
                          onChange={(e) => setNewSamplePct(Number(e.target.value))}
                        />
                        <div className="v-sample-input-wrap">
                          <input
                            id="new-project-sample-rate"
                            type="number"
                            className="g-input geist-mono"
                            min={0}
                            max={100}
                            step={0.1}
                            value={newSamplePct}
                            onChange={(e) => {
                              const raw = Number(e.target.value);
                              setNewSamplePct(
                                Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : 0
                              );
                            }}
                          />
                          <span className="v-sample-unit geist-mono">%</span>
                        </div>
                      </div>
                    )}

                    <div className="v-sample-presets" role="group" aria-label="新建项目快捷采样比例">
                      {SAMPLE_RATE_PRESETS.map((pct) => {
                        const isActive =
                          pct === 100
                            ? newReplay === 'always' ||
                              (newReplay === 'sample' && newSamplePct === 100)
                            : newReplay === 'sample' && newSamplePct === pct;
                        return (
                          <button
                            key={pct}
                            type="button"
                            className={`v-sample-preset-btn geist-mono ${isActive ? 'active' : ''}`}
                            onClick={() => {
                              if (pct >= 100) {
                                setNewReplay('always');
                                setNewSamplePct(100);
                              } else {
                                setNewReplay('sample');
                                setNewSamplePct(pct);
                              }
                            }}
                          >
                            {pct === 100 ? '100% 全采样' : `${pct}%`}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="v-form-field v-form-field-full">
                  <label htmlFor="new-project-origins">
                    允许上报来源域名 allowed_origins（每行一个，支持 *.domain.com 或 *）
                  </label>
                  <textarea
                    id="new-project-origins"
                    className="g-input geist-mono v-textarea"
                    rows={2}
                    value={newOrigins}
                    onChange={(e) => setNewOrigins(e.target.value)}
                  />
                </div>
              </div>

              <div className="v-modal-footer">
                <button
                  type="button"
                  className="g-btn"
                  onClick={() => setCreateOpen(false)}
                >
                  取消
                </button>
                <button type="submit" className="g-btn g-btn-primary" disabled={creating}>
                  {creating ? '创建中...' : '确认创建并签发 Key'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </>
  );
};

export default ProjectsPanelView;
