import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  AlertTriangle,
  ArrowUpRight,
  BellRing,
  BookOpen,
  Check,
  Code2,
  Copy,
  FileCode2,
  Link2,
  Lock,
  RefreshCw,
  Settings,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import type {
  DirectoryUser,
  ProjectConfig,
  ProjectEnvironment,
  ProjectInviteRecord,
  ProjectMemberRecord,
  ProjectMemberRole,
  ReleaseSourceMapSummary,
  ReplayMode,
} from '@prooftrace/protocol';
import { consoleApi } from './api';
import { HighlightedCode } from './codeHighlight';
import { ProjectAlertsSection } from './ProjectAlertsSection';
import {
  ENV_META,
  percentToSampleRate,
  SAMPLE_RATE_PRESETS,
  sampleRateToPercent,
} from './projectMeta';
import { ROUTES } from './routes';

type SettingsSection = 'general' | 'sdk' | 'sourcemaps' | 'alerts' | 'members' | 'danger';

interface ProjectSettingsViewProps {
  project: ProjectConfig;
  authRequired: boolean;
  isGlobalAdmin?: boolean;
  adminAuditPath?: string;
  demoSiteUrl?: string;
  onProjectsChanged: () => Promise<void>;
  onProjectDeleted: (deletedProjectId: string) => Promise<void>;
}

function parseOrigins(raw: string): string[] {
  const list = raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : ['*'];
}

export const ProjectSettingsView: React.FC<ProjectSettingsViewProps> = ({
  project,
  authRequired,
  isGlobalAdmin = false,
  adminAuditPath,
  demoSiteUrl,
  onProjectsChanged,
  onProjectDeleted,
}) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const canEdit =
    !project.effective_role || ['owner', 'admin', 'editor'].includes(project.effective_role);
  const canDelete = !project.effective_role || ['owner', 'admin'].includes(project.effective_role);

  const rawSection = searchParams.get('section') as SettingsSection | null;
  const activeSection: SettingsSection =
    rawSection === 'sdk' ||
    rawSection === 'sourcemaps' ||
    rawSection === 'alerts' ||
    rawSection === 'members' ||
    (rawSection === 'danger' && canDelete)
      ? rawSection
      : 'general';

  const setSection = (section: SettingsSection) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (section === 'general') next.delete('section');
        else next.set('section', section);
        return next;
      },
      { replace: true }
    );
  };

  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [copiedId, setCopiedId] = useState('');
  const navRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const activeBtn = navRef.current?.querySelector('.v-settings-nav-item.active');
    if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
      activeBtn.scrollIntoView({ block: 'nearest', inline: 'center' });
    }
  }, [activeSection]);

  // Edit Project Form
  const [editName, setEditName] = useState(project.name);
  const [editEnv, setEditEnv] = useState<ProjectEnvironment>(project.environment);
  const [editOrigins, setEditOrigins] = useState(project.allowed_origins.join('\n'));
  const [editReplay, setEditReplay] = useState<ReplayMode>(project.replay_mode);
  const [editSamplePct, setEditSamplePct] = useState<number>(() =>
    project.replay_mode === 'always' ? 100 : sampleRateToPercent(project.replay_sample_rate)
  );
  const [editRetention, setEditRetention] = useState(project.retention_days);
  const [editTraceUrl, setEditTraceUrl] = useState(project.trace_url_template ?? '');
  const [saving, setSaving] = useState(false);

  // Members & Invites
  const [members, setMembers] = useState<ProjectMemberRecord[]>([]);
  const [invites, setInvites] = useState<ProjectInviteRecord[]>([]);
  const [dirQuery, setDirQuery] = useState('');
  const [dirUsers, setDirUsers] = useState<DirectoryUser[]>([]);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [memberRole, setMemberRole] = useState<ProjectMemberRole>('viewer');
  const [inviteRole, setInviteRole] = useState<ProjectMemberRole>('viewer');
  const [inviteHours, setInviteHours] = useState(72);
  const [inviteMaxUses, setInviteMaxUses] = useState(10);
  const [freshInviteUrl, setFreshInviteUrl] = useState('');

  // SourceMaps (Route B2)
  const [smReleases, setSmReleases] = useState<ReleaseSourceMapSummary[]>([]);
  const [smLoading, setSmLoading] = useState(false);

  const copyText = (id: string, value: string) => {
    void navigator.clipboard?.writeText(value);
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((prev) => (prev === id ? '' : prev));
    }, 1500);
  };

  useEffect(() => {
    setEditName(project.name);
    setEditEnv(project.environment);
    setEditOrigins(project.allowed_origins.join('\n'));
    setEditReplay(project.replay_mode);
    setEditSamplePct(
      project.replay_mode === 'always' ? 100 : sampleRateToPercent(project.replay_sample_rate)
    );
    setEditRetention(project.retention_days);
    setEditTraceUrl(project.trace_url_template ?? '');
    setFreshInviteUrl('');
    setNotice(null);
  }, [project]);

  const loadCollab = useCallback(async () => {
    try {
      const memRes = await consoleApi.listProjectMembers(project.id);
      setMembers(memRes.members);
      if (canEdit) {
        const invRes = await consoleApi.listProjectInvites(project.id);
        setInvites(invRes.invites);
      } else {
        setInvites([]);
      }
    } catch {
      // Ignore if viewer lacks invite access
    }
  }, [project.id, canEdit]);

  const loadDir = useCallback(async () => {
    if (!authRequired || !canEdit) return;
    try {
      const dirRes = await consoleApi.searchDirectory(dirQuery);
      setDirUsers(dirRes.users);
    } catch {
      // Ignore
    }
  }, [authRequired, canEdit, dirQuery]);

  const loadSourceMaps = useCallback(async () => {
    setSmLoading(true);
    try {
      const res = await consoleApi.listReleaseSourceMaps(project.id);
      setSmReleases(res.releases);
    } catch {
      // Ignore
    } finally {
      setSmLoading(false);
    }
  }, [project.id]);

  useEffect(() => {
    if (activeSection === 'members') {
      void loadCollab();
    } else if (activeSection === 'sourcemaps') {
      void loadSourceMaps();
    }
  }, [activeSection, loadCollab, loadSourceMaps]);

  useEffect(() => {
    if (activeSection === 'members') {
      void loadDir();
    }
  }, [activeSection, loadDir]);

  const handleReplayModeChange = (nextMode: ReplayMode) => {
    setEditReplay(nextMode);
    if (nextMode === 'always') {
      setEditSamplePct(100);
    } else if (nextMode === 'sample' && editSamplePct <= 0) {
      setEditSamplePct(20);
    }
  };

  const handleSelectSamplePreset = (pct: number) => {
    if (!canEdit) return;
    if (pct >= 100) {
      setEditReplay('always');
      setEditSamplePct(100);
    } else {
      setEditReplay('sample');
      setEditSamplePct(pct);
    }
  };

  const handleUpdateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    setSaving(true);
    setNotice(null);
    const effectiveSampleRate =
      editReplay === 'always'
        ? 1
        : editReplay === 'off'
          ? 0
          : percentToSampleRate(editSamplePct);
    try {
      await consoleApi.updateProject(project.id, {
        name: editName.trim(),
        environment: editEnv,
        visibility: 'private',
        allowed_origins: parseOrigins(editOrigins),
        replay_mode: editReplay,
        replay_sample_rate: effectiveSampleRate,
        retention_days: editRetention,
        trace_url_template: editTraceUrl.trim(),
      });
      await onProjectsChanged();
      setNotice({
        kind: 'ok',
        text: '项目配置已保存并立即生效，接入的 SDK 将自动同步最新录屏采样策略。',
      });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  const handleRotateKey = async () => {
    if (!canEdit) return;
    if (!window.confirm(`确认轮换「${project.name}」的上报 Key？旧 Key 将立即失效。`)) {
      return;
    }
    try {
      const { project: updated } = await consoleApi.rotateProjectKey(project.id);
      await onProjectsChanged();
      setNotice({ kind: 'ok', text: `已生成新上报 Key：${updated.public_api_key}` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '轮换失败' });
    }
  };

  const handleDeleteProject = async () => {
    if (!canDelete) return;
    if (
      !window.confirm(
        `确认永久删除项目「${project.name}」及其所有行为事件和回放数据？此操作不可恢复。`
      )
    ) {
      return;
    }
    try {
      await consoleApi.deleteProject(project.id);
      await onProjectDeleted(project.id);
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '删除失败' });
    }
  };

  const handleAddMember = async () => {
    if (!selectedUserId) return;
    try {
      await consoleApi.addProjectMember(project.id, {
        user_id: selectedUserId,
        role: memberRole,
      });
      setSelectedUserId('');
      await loadCollab();
      setNotice({ kind: 'ok', text: '协作成员已添加。' });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '添加失败' });
    }
  };

  const handleRemoveMember = async (userId: string) => {
    await consoleApi.removeProjectMember(project.id, userId);
    await loadCollab();
  };

  const handleCreateInvite = async () => {
    try {
      const res = await consoleApi.createProjectInvite(project.id, {
        role: inviteRole,
        expires_in_hours: inviteHours,
        max_uses: inviteMaxUses,
      });
      setFreshInviteUrl(res.invite_url);
      await loadCollab();
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '生成邀请链接失败' });
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    await consoleApi.revokeProjectInvite(project.id, inviteId);
    await loadCollab();
  };

  const ingestEndpoint =
    (window as { __PROOFTRACE_CONFIG__?: { ingestEndpoint?: string } }).__PROOFTRACE_CONFIG__
      ?.ingestEndpoint || 'https://ingest.prooftrace.dev';

  const isMaskedKey = project.public_api_key.includes('••••');

  const replaySampleLine =
    project.replay_mode === 'sample'
      ? `\n    sampleRate: ${project.replay_sample_rate},`
      : '';

  const sdkSnippet = `import { createTracker } from '@prooftrace/sdk-web';

export const tracker = createTracker({
  apiKey: '${project.public_api_key}',
  endpoint: '${ingestEndpoint}',
  release: '${project.name}@1.0.0',
  lifecycle: {
    heartbeatIntervalMs: 30_000,
    idleTimeoutMs: 60_000,
  },
  network: {
    enabled: true,
    slowThresholdMs: 2_000,
    // 10% 无偏采样健康请求，点亮「API 健康度」错误率与 P50/P95/P99
    healthSampleRate: 0.1,
    // 默认已忽略常见第三方运营/埋点平台（GA4/Meta/TikTok/百度/巨量/腾讯/Amplitude/Brevo 等），可按需追加白名单
    ignoreUrls: ['/health'],
  },
  vitals: { enabled: true },
  frustration: { enabled: true },
  // SDK 默认会自动从项目设置同步最新的 replay_mode 与 sampleRate
  replay: {
    mode: '${project.replay_mode}',${replaySampleLine}
    triggerOnFrustration: true,
    maskAllInputs: true,
  },
});`;

  const envMeta = ENV_META[project.environment];

  const navItems: Array<{
    key: SettingsSection;
    label: string;
    icon: React.ComponentType<{ size?: number }>;
    danger?: boolean;
  }> = [
    { key: 'general', label: '常规配置与密钥', icon: Settings },
    { key: 'sdk', label: 'SDK 快速接入', icon: Code2 },
    { key: 'sourcemaps', label: 'SourceMap 制品', icon: FileCode2 },
    { key: 'alerts', label: '稳定性告警', icon: BellRing },
    { key: 'members', label: '成员与协作邀请', icon: Users },
    ...(canDelete ? [{ key: 'danger' as const, label: '危险操作', icon: AlertTriangle, danger: true }] : []),
  ];

  return (
    <>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">项目设置</h1>
          <p className="v-page-subtitle v-settings-subtitle">
            <span className="geist-mono">{project.id}</span>
            <span className={`g-badge ${envMeta.badgeClass} geist-mono`}>{envMeta.label}</span>
            <span className="g-badge g-badge-purple">Private</span>
            {!canEdit && (
              <span className="g-badge g-badge-gray">
                <Lock size={11} /> 只读权限
              </span>
            )}
          </p>
        </div>
        {isGlobalAdmin && adminAuditPath && (
          <Link to={adminAuditPath} className="g-btn g-btn-sm">
            本项目访问 IP 与 MCP 审计 <ArrowUpRight size={12} />
          </Link>
        )}
      </div>

      {notice && (
        <div
          className={`v-callout ${notice.kind === 'ok' ? 'v-callout-success' : 'v-callout-error'}`}
          role="status"
        >
          <span>{notice.text}</span>
        </div>
      )}

      <div className="v-settings-layout">
        <aside ref={navRef} className="v-settings-nav" aria-label="项目设置分组">
          {navItems.map(({ key, label, icon: Icon, danger }) => (
            <button
              key={key}
              type="button"
              className={`v-settings-nav-item ${activeSection === key ? 'active' : ''} ${
                danger ? 'danger' : ''
              }`}
              aria-current={activeSection === key ? 'true' : undefined}
              onClick={() => setSection(key)}
            >
              <Icon size={14} />
              <span>{label}</span>
            </button>
          ))}
        </aside>

        <div className="v-settings-content">
          {/* General & Keys */}
          {activeSection === 'general' && (
            <>
              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">上报 API Key (Public Ingest Key)</span>
                  {isMaskedKey && (
                    <span className="g-badge g-badge-gray">
                      <Lock size={11} /> 仅编辑者可见完整密钥
                    </span>
                  )}
                </div>
                <div className="v-card-body">
                  <div className="v-key-box">
                    <div className="geist-mono v-key-box-value">{project.public_api_key}</div>
                    {canEdit && !isMaskedKey && (
                      <div className="v-key-box-actions">
                        <button
                          type="button"
                          className="g-btn g-btn-sm"
                          onClick={() => copyText('active-key', project.public_api_key)}
                        >
                          {copiedId === 'active-key' ? <Check size={12} /> : <Copy size={12} />}
                          {copiedId === 'active-key' ? '已复制' : '复制 Key'}
                        </button>
                        <button
                          type="button"
                          className="g-btn g-btn-sm"
                          onClick={() => void handleRotateKey()}
                        >
                          <RefreshCw size={12} /> 轮换 Key
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">基础与采样策略</span>
                </div>
                <form
                  className="v-card-body v-modal-form"
                  onSubmit={(e) => void handleUpdateProject(e)}
                >
                  <div className="v-form-grid">
                    <div className="v-form-field">
                      <label htmlFor="edit-project-name">项目名称</label>
                      <input
                        id="edit-project-name"
                        className="g-input"
                        value={editName}
                        disabled={!canEdit}
                        onChange={(e) => setEditName(e.target.value)}
                      />
                    </div>
                    <div className="v-form-field">
                      <label htmlFor="edit-project-env">环境</label>
                      <select
                        id="edit-project-env"
                        className="g-select"
                        value={editEnv}
                        disabled={!canEdit}
                        onChange={(e) => setEditEnv(e.target.value as ProjectEnvironment)}
                      >
                        <option value="dev">dev</option>
                        <option value="test">test</option>
                        <option value="staging">staging</option>
                        <option value="prod">prod</option>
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
                        <Lock size={12} /> 私有（仅创建者、受邀成员与 Admin 可见）
                      </div>
                    </div>
                    <div className="v-form-field">
                      <label htmlFor="edit-project-replay">录屏采集策略</label>
                      <select
                        id="edit-project-replay"
                        className="g-select"
                        value={editReplay}
                        disabled={!canEdit}
                        onChange={(e) => handleReplayModeChange(e.target.value as ReplayMode)}
                      >
                        <option value="always">always（全量采样 · 100% 录制）</option>
                        <option value="sample">sample（按比例采样 · 自定义比例）</option>
                        <option value="on_error">on_error（仅异常触发 · 报错回溯 60s）</option>
                        <option value="off">off（关闭录屏）</option>
                      </select>
                    </div>
                    <div className="v-form-field">
                      <label htmlFor="edit-project-retention">留存天数</label>
                      <input
                        id="edit-project-retention"
                        type="number"
                        className="g-input geist-mono"
                        min={1}
                        max={3650}
                        disabled={!canEdit}
                        value={editRetention}
                        onChange={(e) => setEditRetention(Number(e.target.value) || 90)}
                      />
                    </div>
                    <div className="v-form-field v-form-field-full">
                      <div className="v-replay-policy-box" data-testid="replay-sample-rate-panel">
                        <div className="v-replay-policy-head">
                          {editReplay === 'sample' ? (
                            <label htmlFor="edit-project-sample-rate">会话录屏采样比例</label>
                          ) : (
                            <span className="v-replay-policy-title">会话录屏采样比例</span>
                          )}
                          <span className="g-badge g-badge-blue geist-mono">
                            {editReplay === 'always'
                              ? '100% 全量'
                              : editReplay === 'sample'
                                ? `${editSamplePct}% 按比例`
                                : editReplay === 'on_error'
                                  ? '仅异常触发'
                                  : '已关闭'}
                          </span>
                        </div>

                        {editReplay === 'sample' && (
                          <div className="v-sample-rate-row">
                            <input
                              type="range"
                              aria-label="采样比例滑块"
                              className="v-sample-slider"
                              min={0}
                              max={100}
                              step={1}
                              disabled={!canEdit}
                              value={Math.max(0, Math.min(100, editSamplePct))}
                              onChange={(e) => setEditSamplePct(Number(e.target.value))}
                            />
                            <div className="v-sample-input-wrap">
                              <input
                                id="edit-project-sample-rate"
                                type="number"
                                className="g-input geist-mono"
                                min={0}
                                max={100}
                                step={0.1}
                                disabled={!canEdit}
                                value={editSamplePct}
                                onChange={(e) => {
                                  const raw = Number(e.target.value);
                                  setEditSamplePct(
                                    Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : 0
                                  );
                                }}
                              />
                              <span className="v-sample-unit geist-mono">%</span>
                            </div>
                          </div>
                        )}

                        <div className="v-sample-presets" role="group" aria-label="快捷采样比例">
                          {SAMPLE_RATE_PRESETS.map((pct) => {
                            const isActive =
                              pct === 100
                                ? editReplay === 'always' ||
                                  (editReplay === 'sample' && editSamplePct === 100)
                                : editReplay === 'sample' && editSamplePct === pct;
                            return (
                              <button
                                key={pct}
                                type="button"
                                className={`v-sample-preset-btn geist-mono ${isActive ? 'active' : ''}`}
                                disabled={!canEdit}
                                onClick={() => handleSelectSamplePreset(pct)}
                              >
                                {pct === 100 ? '100% 全采样' : `${pct}%`}
                              </button>
                            );
                          })}
                        </div>

                        <p className="v-field-hint">
                          {editReplay === 'always' &&
                            '所有会话 100% 全量采集录屏，不依赖报错触发；保存后前端 SDK 将自动同步生效。'}
                          {editReplay === 'sample' &&
                            `按 session_id 稳定哈希抽样采集 ${editSamplePct}% 的完整会话（无论是否报错）；保存后前端 SDK 将自动同步生效。`}
                          {editReplay === 'on_error' &&
                            '仅当发生 JS 报错、API 异常或命中自定义 triggerEvents 时回溯上传 60 秒；点击上方比例按钮可一键改为按比例或全量采样。'}
                          {editReplay === 'off' &&
                            '已关闭会话录屏，仅采集埋点与性能事件；点击上方比例按钮或切换策略即可重新开启。'}
                        </p>
                      </div>
                    </div>
                    <div className="v-form-field v-form-field-full">
                      <label htmlFor="edit-project-trace-url">
                        后端链路追踪外链模板 trace_url_template（可选）
                      </label>
                      <input
                        id="edit-project-trace-url"
                        className="g-input geist-mono"
                        disabled={!canEdit}
                        placeholder="https://grafana.internal/explore?traceId={{trace_id}}"
                        value={editTraceUrl}
                        onChange={(e) => setEditTraceUrl(e.target.value)}
                      />
                      <p className="v-field-hint">
                        配置后，在「API 健康」和会话详情中点击样本 <code>trace_id</code>{' '}
                        可直接跳转至内部 Jaeger / Tempo / SkyWalking。需使用 <code>http://</code>{' '}
                        或 <code>https://</code>，支持 <code>{'{{trace_id}}'}</code> 占位符。
                      </p>
                    </div>
                    <div className="v-form-field v-form-field-full">
                      <label htmlFor="edit-project-origins">
                        允许来源域名 allowed_origins（每行一个）
                      </label>
                      <textarea
                        id="edit-project-origins"
                        className="g-input geist-mono v-textarea"
                        rows={3}
                        disabled={!canEdit}
                        value={editOrigins}
                        onChange={(e) => setEditOrigins(e.target.value)}
                      />
                    </div>
                  </div>

                  {canEdit && (
                    <div className="v-modal-footer">
                      <button type="submit" className="g-btn g-btn-primary" disabled={saving}>
                        {saving ? '保存中...' : '保存设置'}
                      </button>
                    </div>
                  )}
                </form>
              </section>
            </>
          )}

          {/* SDK Integration */}
          {activeSection === 'sdk' && (
            <section className="g-card">
              <div className="v-card-head">
                <span className="v-card-title">快速接入 @prooftrace/sdk-web</span>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <Link
                    to={`${ROUTES.guide}?project=${encodeURIComponent(project.id)}`}
                    className="g-btn g-btn-sm"
                  >
                    <BookOpen size={12} /> 完整接入说明
                  </Link>
                  {!isMaskedKey && (
                    <button
                      type="button"
                      className="g-btn g-btn-sm"
                      onClick={() => copyText('sdk-snippet', sdkSnippet)}
                    >
                      {copiedId === 'sdk-snippet' ? <Check size={12} /> : <Copy size={12} />}
                      {copiedId === 'sdk-snippet' ? '已复制' : '复制代码'}
                    </button>
                  )}
                </div>
              </div>
              <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ fontSize: 13, color: 'var(--ds-gray-900)' }}>
                  在宿主应用入口初始化 Tracker 后，页面浏览、自定义事件、异常、API 健康度、Web Vitals、挫败点击与会话回放会自动上报至当前项目{' '}
                  <code className="geist-mono">{project.id}</code>。
                </div>
                {isMaskedKey && (
                  <div className="v-callout">
                    当前账号为只读权限，代码片段中的 API Key 已脱敏，请联系项目所有者或编辑者获取完整密钥。
                  </div>
                )}
                <div className="v-code-block">
                  <HighlightedCode code={sdkSnippet} lang="ts" />
                </div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    flexWrap: 'wrap',
                    paddingTop: 12,
                    borderTop: '1px solid var(--ds-gray-alpha-200)',
                    fontSize: 12.5,
                    color: 'var(--ds-gray-900)',
                  }}
                >
                  <span>生产环境建议配合 <code className="geist-mono">@prooftrace/cli</code> 上传隐藏 SourceMap 并配置飞书稳定性告警。</span>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <Link
                      to={`${ROUTES.guide}?section=stability&project=${encodeURIComponent(project.id)}`}
                      className="g-btn g-btn-sm"
                    >
                      <BookOpen size={12} /> SourceMap 与稳定性接入
                    </Link>
                    <button
                      type="button"
                      className="g-btn g-btn-sm"
                      onClick={() => setSection('sourcemaps')}
                    >
                      <FileCode2 size={12} /> SourceMap 制品
                    </button>
                    <button
                      type="button"
                      className="g-btn g-btn-sm"
                      onClick={() => setSection('alerts')}
                    >
                      <BellRing size={12} /> 稳定性告警
                    </button>
                  </div>
                </div>
                {demoSiteUrl && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      paddingTop: 12,
                      borderTop: '1px solid var(--ds-gray-alpha-200)',
                      fontSize: 12.5,
                      color: 'var(--ds-gray-900)',
                    }}
                  >
                    <span>需要快速体验端到端上报与录屏效果？可打开内置演示站点触发事件。</span>
                    <a
                      href={demoSiteUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="g-btn g-btn-sm"
                    >
                      打开 Demo 演示站 <ArrowUpRight size={12} />
                    </a>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Members & Invites */}
          {activeSection === 'members' && (
            <section className="g-card">
              <div className="v-card-head">
                <span className="v-card-title">
                  项目成员 ({members.length}) · 创建者：{project.owner_name || 'System'}
                </span>
              </div>
              <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                {members.length === 0 ? (
                  <div style={{ fontSize: 13, color: 'var(--ds-gray-800)' }}>
                    暂无额外协作成员。当前项目仅创建者、受邀成员与管理员可见。
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {members.map((m) => (
                      <div key={m.user_id} className="v-list-row-item">
                        <div>
                          <strong>{m.user_name}</strong>{' '}
                          <span className="g-badge g-badge-blue geist-mono">{m.role}</span>
                        </div>
                        {canEdit && (
                          <button
                            type="button"
                            className="g-btn g-btn-sm"
                            onClick={() => void handleRemoveMember(m.user_id)}
                          >
                            移除
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {canEdit && authRequired && (
                  <div className="v-settings-subblock">
                    <div className="v-settings-subblock-title">
                      <UserPlus size={13} /> 直接添加已登录飞书同事
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <input
                        className="g-input"
                        style={{ width: 150 }}
                        placeholder="搜同事姓名..."
                        value={dirQuery}
                        onChange={(e) => setDirQuery(e.target.value)}
                      />
                      <select
                        className="g-select"
                        style={{ flex: 1, minWidth: 160 }}
                        value={selectedUserId}
                        onChange={(e) => setSelectedUserId(e.target.value)}
                      >
                        <option value="">选择同事...</option>
                        {dirUsers
                          .filter((u) => u.id !== project.owner_user_id)
                          .map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.name} ({u.role})
                            </option>
                          ))}
                      </select>
                      <select
                        className="g-select"
                        style={{ width: 110 }}
                        value={memberRole}
                        onChange={(e) => setMemberRole(e.target.value as ProjectMemberRole)}
                      >
                        <option value="viewer">viewer</option>
                        <option value="editor">editor</option>
                      </select>
                      <button
                        type="button"
                        className="g-btn g-btn-primary"
                        disabled={!selectedUserId}
                        onClick={() => void handleAddMember()}
                      >
                        添加
                      </button>
                    </div>
                  </div>
                )}

                {canEdit && (
                  <div className="v-settings-subblock">
                    <div className="v-settings-subblock-title">
                      <Link2 size={13} /> 生成协作邀请链接（同事未登录过也能一键加入）
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                      <select
                        className="g-select"
                        value={inviteRole}
                        onChange={(e) => setInviteRole(e.target.value as ProjectMemberRole)}
                      >
                        <option value="viewer">角色: viewer (只读)</option>
                        <option value="editor">角色: editor (可改配置/Key)</option>
                      </select>
                      <input
                        type="number"
                        className="g-input geist-mono"
                        style={{ width: 84 }}
                        value={inviteHours}
                        min={1}
                        max={720}
                        onChange={(e) => setInviteHours(Number(e.target.value) || 72)}
                        title="有效小时数"
                      />
                      <span style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>小时</span>
                      <input
                        type="number"
                        className="g-input geist-mono"
                        style={{ width: 72 }}
                        value={inviteMaxUses}
                        min={1}
                        max={100}
                        onChange={(e) => setInviteMaxUses(Number(e.target.value) || 10)}
                        title="最多可用次数"
                      />
                      <span style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>次</span>
                      <button
                        type="button"
                        className="g-btn g-btn-primary"
                        onClick={() => void handleCreateInvite()}
                      >
                        生成邀请链接
                      </button>
                    </div>

                    {freshInviteUrl && (
                      <div className="v-callout v-callout-success" style={{ marginTop: 10 }}>
                        <div className="v-callout-content">
                          <div className="v-callout-title">
                            邀请链接已生成（仅展示一次，发到飞书群即可）：
                          </div>
                          <code className="geist-mono" style={{ wordBreak: 'break-all', fontSize: 12 }}>
                            {freshInviteUrl}
                          </code>
                        </div>
                        <button
                          type="button"
                          className="g-btn g-btn-sm"
                          onClick={() => copyText('invite-url', freshInviteUrl)}
                        >
                          {copiedId === 'invite-url' ? <Check size={11} /> : <Copy size={11} />}
                          复制
                        </button>
                      </div>
                    )}

                    {invites.length > 0 && (
                      <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {invites.map((inv) => (
                          <div key={inv.id} className="v-list-row-item">
                            <div className="geist-mono" style={{ fontSize: 12 }}>
                              <span className="g-badge g-badge-gray">{inv.role}</span> 已用{' '}
                              {inv.use_count}/{inv.max_uses} · 截止{' '}
                              {inv.expires_at.slice(0, 16).replace('T', ' ')}
                              {inv.revoked_at && (
                                <span className="g-badge g-badge-red" style={{ marginLeft: 6 }}>
                                  已撤销
                                </span>
                              )}
                            </div>
                            {!inv.revoked_at && (
                              <button
                                type="button"
                                className="g-btn g-btn-sm"
                                onClick={() => void handleRevokeInvite(inv.id)}
                              >
                                撤销
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}

          {/* SourceMap Artifacts (Route B2) */}
          {activeSection === 'sourcemaps' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">CI/CD 自动上传 Hidden SourceMap</span>
                  <button
                    type="button"
                    className="g-btn g-btn-sm"
                    onClick={() =>
                      copyText(
                        'sm-cli',
                        `npx @prooftrace/cli sourcemaps upload \\\n  --dir ./dist \\\n  --release "$VITE_APP_RELEASE" \\\n  --project ${project.id} \\\n  --api ${window.location.origin} \\\n  --token "$PROOFTRACE_TOKEN" \\\n  --delete-after-upload`
                      )
                    }
                  >
                    {copiedId === 'sm-cli' ? <Check size={12} /> : <Copy size={12} />}
                    {copiedId === 'sm-cli' ? '已复制命令' : '复制 CLI 命令'}
                  </button>
                </div>
                <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <p style={{ fontSize: 12.5, color: 'var(--ds-gray-900)', margin: 0 }}>
                    原始 <code className="geist-mono">.map</code> 文件仅加密压缩存储于私有对象存储，不提供公开下载。错误详情与 MCP 排查会在读取时自动按需还原原始 TS/TSX 行号与 ±5 行源码上下文。
                  </p>
                  <HighlightedCode
                    lang="bash"
                    code={`npx @prooftrace/cli sourcemaps upload \\
  --dir ./dist \\
  --release "$VITE_APP_RELEASE" \\
  --project ${project.id} \\
  --api ${window.location.origin} \\
  --token "$PROOFTRACE_TOKEN" \\
  --delete-after-upload`}
                  />
                </div>
              </section>

              <section className="g-card" style={{ overflow: 'hidden' }}>
                <div className="v-card-head">
                  <span className="v-card-title">
                    已上传版本制品 ({smReleases.length} 个 Release)
                  </span>
                  <button
                    type="button"
                    className="g-btn g-btn-sm"
                    disabled={smLoading}
                    onClick={() => void loadSourceMaps()}
                  >
                    <RefreshCw size={12} /> 刷新
                  </button>
                </div>
                <div className="v-card-body" style={{ padding: 0 }}>
                  {smReleases.length === 0 ? (
                    <div className="v-empty">
                      {smLoading ? '正在加载 SourceMap 制品...' : '尚未上传任何版本的 SourceMap 文件。'}
                    </div>
                  ) : (
                    <div className="v-table-scroll">
                      <table className="v-table">
                        <thead>
                          <tr>
                            <th>发布版本 (Release)</th>
                            <th style={{ textAlign: 'right' }}>文件数</th>
                            <th style={{ textAlign: 'right' }}>压缩体积</th>
                            <th>最近上传</th>
                            {canEdit && <th style={{ textAlign: 'right' }}>操作</th>}
                          </tr>
                        </thead>
                        <tbody>
                          {smReleases.map((rel) => (
                            <tr key={rel.release_version}>
                              <td>
                                <div className="geist-mono" style={{ fontWeight: 600 }}>
                                  v{rel.release_version}
                                </div>
                                <div
                                  className="geist-mono"
                                  style={{ fontSize: 11, color: 'var(--ds-gray-700)', marginTop: 2 }}
                                >
                                  {rel.files
                                    .slice(0, 3)
                                    .map((f) => f.url_path)
                                    .join(' · ')}
                                  {rel.files.length > 3 ? ` 等 ${rel.files.length} 个文件` : ''}
                                </div>
                              </td>
                              <td className="geist-mono" style={{ textAlign: 'right' }}>
                                {rel.file_count}
                              </td>
                              <td className="geist-mono" style={{ textAlign: 'right' }}>
                                {(rel.total_bytes / 1024).toFixed(1)} KB
                              </td>
                              <td className="geist-mono" style={{ fontSize: 11.5 }}>
                                {rel.latest_uploaded_at.slice(0, 19).replace('T', ' ')}
                              </td>
                              {canEdit && (
                                <td style={{ textAlign: 'right' }}>
                                  <button
                                    type="button"
                                    className="g-btn g-btn-sm"
                                    onClick={async () => {
                                      if (
                                        !window.confirm(
                                          `确认删除版本 v${rel.release_version} 的全部 ${rel.file_count} 个 SourceMap 文件？`
                                        )
                                      ) {
                                        return;
                                      }
                                      try {
                                        await consoleApi.deleteReleaseSourceMaps(
                                          project.id,
                                          rel.release_version
                                        );
                                        setNotice({
                                          kind: 'ok',
                                          text: `已清理版本 v${rel.release_version} 的 SourceMap 制品`,
                                        });
                                        await loadSourceMaps();
                                      } catch (err) {
                                        setNotice({
                                          kind: 'err',
                                          text: err instanceof Error ? err.message : '删除失败',
                                        });
                                      }
                                    }}
                                  >
                                    <Trash2 size={12} /> 删除
                                  </button>
                                </td>
                              )}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </section>
            </div>
          )}

          {/* Project Stability Alert Rules (Route B2) */}
          {activeSection === 'alerts' && (
            <ProjectAlertsSection project={project} canEdit={canEdit} onNotice={setNotice} />
          )}

          {/* Danger Zone */}
          {activeSection === 'danger' && canDelete && (
            <section className="g-card v-danger-card">
              <div className="v-card-head">
                <span className="v-card-title" style={{ color: 'var(--ds-red-900)' }}>
                  删除项目
                </span>
              </div>
              <div className="v-card-body" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                    永久删除「{project.name}」
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--ds-gray-900)', marginTop: 4 }}>
                    将同时清除该项目的所有事件数据、会话回放片段、成员权限与邀请链接，操作不可撤销。
                  </div>
                </div>
                <button
                  type="button"
                  className="g-btn g-btn-danger"
                  onClick={() => void handleDeleteProject()}
                >
                  <Trash2 size={13} /> 永久删除项目
                </button>
              </div>
            </section>
          )}
        </div>
      </div>
    </>
  );
};

export default ProjectSettingsView;
