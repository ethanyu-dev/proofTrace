import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  KeyRound,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import type {
  ApiTokenScope,
  CurrentUser,
  DirectoryUser,
  ProjectConfig,
  ProjectEnvironment,
  ProjectInviteRecord,
  ProjectMemberRecord,
  ProjectMemberRole,
  ProjectVisibility,
  ReplayMode,
  UserApiTokenRecord,
} from '@prooftrace/protocol';
import { consoleApi } from './api';

interface ProjectsWorkspaceViewProps {
  projects: ProjectConfig[];
  activeProjectId: string;
  currentUser: CurrentUser | null;
  authRequired: boolean;
  onSelectProject: (projectId: string) => void;
  onProjectsChanged: (selectProjectId?: string) => Promise<void>;
}

const ENV_BADGE: Record<ProjectEnvironment, string> = {
  prod: 'g-badge-red',
  staging: 'g-badge-amber',
  test: 'g-badge-blue',
  dev: 'g-badge-gray',
};

export const ProjectsWorkspaceView: React.FC<ProjectsWorkspaceViewProps> = ({
  projects,
  activeProjectId,
  currentUser,
  authRequired,
  onSelectProject,
  onProjectsChanged,
}) => {
  const activeProject = projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;
  const canEditActive =
    !activeProject?.effective_role ||
    ['owner', 'admin', 'editor'].includes(activeProject.effective_role);
  const canDeleteActive =
    !activeProject?.effective_role || ['owner', 'admin'].includes(activeProject.effective_role);

  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [copiedId, setCopiedId] = useState<string>('');

  // Create Project Form
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newEnv, setNewEnv] = useState<ProjectEnvironment>('test');
  const [newVis, setNewVis] = useState<ProjectVisibility>('private');
  const [newOrigins, setNewOrigins] = useState('*');
  const [newReplay, setNewReplay] = useState<ReplayMode>('on_error');
  const [newRetention, setNewRetention] = useState(90);
  const [creating, setCreating] = useState(false);

  // Edit Active Project Form
  const [editName, setEditName] = useState('');
  const [editEnv, setEditEnv] = useState<ProjectEnvironment>('prod');
  const [editVis, setEditVis] = useState<ProjectVisibility>('private');
  const [editOrigins, setEditOrigins] = useState('');
  const [editReplay, setEditReplay] = useState<ReplayMode>('on_error');
  const [editRetention, setEditRetention] = useState(180);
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

  // Personal MCP / API Tokens
  const [tokens, setTokens] = useState<UserApiTokenRecord[]>([]);
  const [tokenName, setTokenName] = useState('');
  const [tokenWriteScope, setTokenWriteScope] = useState(false);
  const [freshPat, setFreshPat] = useState('');

  const copyText = (id: string, value: string) => {
    void navigator.clipboard?.writeText(value);
    setCopiedId(id);
    setTimeout(() => setCopiedId(''), 1500);
  };

  useEffect(() => {
    if (!activeProject) return;
    setEditName(activeProject.name);
    setEditEnv(activeProject.environment);
    setEditVis(activeProject.visibility);
    setEditOrigins(activeProject.allowed_origins.join('\n'));
    setEditReplay(activeProject.replay_mode);
    setEditRetention(activeProject.retention_days);
    setFreshInviteUrl('');
  }, [activeProject]);

  const loadCollab = useCallback(async () => {
    if (!activeProject) return;
    try {
      const memRes = await consoleApi.listProjectMembers(activeProject.id);
      setMembers(memRes.members);
      if (canEditActive) {
        const invRes = await consoleApi.listProjectInvites(activeProject.id);
        setInvites(invRes.invites);
      } else {
        setInvites([]);
      }
    } catch {
      // Ignore if viewer lacks invite access
    }
  }, [activeProject, canEditActive]);

  const loadTokensAndDir = useCallback(async () => {
    if (!authRequired) return;
    try {
      const [tokRes, dirRes] = await Promise.all([
        consoleApi.listTokens(),
        consoleApi.searchDirectory(dirQuery),
      ]);
      setTokens(tokRes.tokens);
      setDirUsers(dirRes.users);
    } catch {
      // Ignore
    }
  }, [authRequired, dirQuery]);

  useEffect(() => {
    void loadCollab();
  }, [loadCollab]);

  useEffect(() => {
    void loadTokensAndDir();
  }, [loadTokensAndDir]);

  const parseOrigins = (raw: string): string[] => {
    const list = raw
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    return list.length > 0 ? list : ['*'];
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setCreating(true);
    setNotice(null);
    try {
      const { project } = await consoleApi.createProject({
        name: newName.trim(),
        environment: newEnv,
        visibility: newVis,
        allowed_origins: parseOrigins(newOrigins),
        replay_mode: newReplay,
        retention_days: newRetention,
      });
      setNewName('');
      setCreateOpen(false);
      await onProjectsChanged(project.id);
      setNotice({
        kind: 'ok',
        text: `已创建项目「${project.name}」（Key: ${project.public_api_key}），可直接复制下方 SDK 接入代码。`,
      });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '创建项目失败' });
    } finally {
      setCreating(false);
    }
  };

  const handleUpdateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProject || !canEditActive) return;
    setSaving(true);
    setNotice(null);
    try {
      await consoleApi.updateProject(activeProject.id, {
        name: editName.trim(),
        environment: editEnv,
        visibility: editVis,
        allowed_origins: parseOrigins(editOrigins),
        replay_mode: editReplay,
        retention_days: editRetention,
      });
      await onProjectsChanged(activeProject.id);
      setNotice({ kind: 'ok', text: '项目配置已保存并立即生效。' });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  const handleRotateKey = async () => {
    if (!activeProject || !canEditActive) return;
    if (!window.confirm(`确认轮换「${activeProject.name}」的上报 Key？旧 Key 将立即失效。`)) {
      return;
    }
    try {
      const { project } = await consoleApi.rotateProjectKey(activeProject.id);
      await onProjectsChanged(project.id);
      setNotice({ kind: 'ok', text: `已生成新上报 Key：${project.public_api_key}` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '轮换失败' });
    }
  };

  const handleDeleteProject = async () => {
    if (!activeProject || !canDeleteActive) return;
    if (
      !window.confirm(
        `确认永久删除项目「${activeProject.name}」及其所有行为事件和回放数据？此操作不可恢复。`
      )
    ) {
      return;
    }
    try {
      await consoleApi.deleteProject(activeProject.id);
      await onProjectsChanged();
      setNotice({ kind: 'ok', text: `项目「${activeProject.name}」已删除。` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '删除失败' });
    }
  };

  const handleAddMember = async () => {
    if (!activeProject || !selectedUserId) return;
    try {
      await consoleApi.addProjectMember(activeProject.id, {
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
    if (!activeProject) return;
    await consoleApi.removeProjectMember(activeProject.id, userId);
    await loadCollab();
  };

  const handleCreateInvite = async () => {
    if (!activeProject) return;
    try {
      const res = await consoleApi.createProjectInvite(activeProject.id, {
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
    if (!activeProject) return;
    await consoleApi.revokeProjectInvite(activeProject.id, inviteId);
    await loadCollab();
  };

  const handleCreatePat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenName.trim()) return;
    try {
      const scopes: ApiTokenScope[] = tokenWriteScope ? ['read', 'write'] : ['read'];
      const res = await consoleApi.createToken({
        name: tokenName.trim(),
        scopes,
        expires_in_days: 90,
      });
      setFreshPat(res.plaintext_token);
      setTokenName('');
      await loadTokensAndDir();
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '创建 Token 失败' });
    }
  };

  const handleRevokePat = async (tokenId: string) => {
    await consoleApi.revokeToken(tokenId);
    await loadTokensAndDir();
  };

  const ingestEndpoint =
    (window as { __PROOFTRACE_CONFIG__?: { ingestEndpoint?: string } }).__PROOFTRACE_CONFIG__
      ?.ingestEndpoint || window.location.origin;

  const sdkSnippet = activeProject
    ? `import { createTracker } from '@prooftrace/sdk-web';

export const tracker = createTracker({
  apiKey: '${activeProject.public_api_key}',
  endpoint: '${ingestEndpoint}',
  release: '${activeProject.name}@1.0.0',
  lifecycle: {
    heartbeatIntervalMs: 30_000,
    idleTimeoutMs: 60_000,
  },
  replay: {
    mode: '${activeProject.replay_mode}',
    maskAllInputs: true,
  },
});`
    : '';

  const consoleOrigin =
    (window as { __PROOFTRACE_CONFIG__?: { consoleUrl?: string } }).__PROOFTRACE_CONFIG__
      ?.consoleUrl || window.location.origin;

  const mcpPatSnippet = freshPat
    ? JSON.stringify(
        {
          mcpServers: {
            prooftrace: {
              url: `${consoleOrigin.replace(/\/$/, '')}/mcp`,
              headers: {
                Authorization: `Bearer ${freshPat}`,
              },
            },
          },
        },
        null,
        2
      )
    : '';

  return (
    <>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">Projects, Keys &amp; Collaboration</h1>
          <p className="v-page-subtitle">
            按环境创建独立 Project（test / prod）、签发与轮换上报 Key、管理协作成员与飞书邀请链接
          </p>
        </div>
        <button
          type="button"
          className="g-btn g-btn-primary"
          onClick={() => setCreateOpen((v) => !v)}
          data-testid="toggle-create-project-btn"
        >
          <Plus size={14} />
          {createOpen ? '收起表单' : '新建 Project'}
        </button>
      </div>

      {notice && (
        <div
          style={{
            marginBottom: 16,
            padding: '10px 14px',
            borderRadius: 'var(--ds-radius-sm)',
            background: notice.kind === 'ok' ? 'var(--ds-green-100)' : 'var(--ds-red-100)',
            color: notice.kind === 'ok' ? 'var(--ds-green-900)' : 'var(--ds-red-900)',
            fontSize: 13,
          }}
        >
          {notice.text}
        </div>
      )}

      {/* Create Project Panel */}
      {createOpen && (
        <section className="g-card" style={{ marginBottom: 18 }}>
          <div className="v-card-head">
            <span className="v-card-title">新建 Project（自动分配独立上报 Key）</span>
          </div>
          <form
            className="v-card-body"
            onSubmit={(e) => void handleCreateProject(e)}
            style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}
          >
            <div>
              <label style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'block', marginBottom: 4 }}>
                项目名称 *
              </label>
              <input
                className="g-input"
                placeholder="例如 admin-cloudplatform (prod)"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                required
              />
            </div>
            <div>
              <label style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'block', marginBottom: 4 }}>
                环境 (决定 Key 前缀 pk_test_ / pk_live_)
              </label>
              <select
                className="v-project-select"
                style={{ width: '100%', height: 34 }}
                value={newEnv}
                onChange={(e) => setNewEnv(e.target.value as ProjectEnvironment)}
              >
                <option value="dev">dev (pk_test_*)</option>
                <option value="test">test (pk_test_*)</option>
                <option value="staging">staging (pk_test_*)</option>
                <option value="prod">prod (pk_live_*)</option>
              </select>
            </div>
            <div>
              <label style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'block', marginBottom: 4 }}>
                默认可见性
              </label>
              <select
                className="v-project-select"
                style={{ width: '100%', height: 34 }}
                value={newVis}
                onChange={(e) => setNewVis(e.target.value as ProjectVisibility)}
              >
                <option value="private">private（仅自己与受邀成员可见）</option>
                <option value="team">team（同企业飞书同事只读可见）</option>
              </select>
            </div>
            <div>
              <label style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'block', marginBottom: 4 }}>
                录屏策略 (rrweb)
              </label>
              <select
                className="v-project-select"
                style={{ width: '100%', height: 34 }}
                value={newReplay}
                onChange={(e) => setNewReplay(e.target.value as ReplayMode)}
              >
                <option value="on_error">on_error（报错回溯 60s · 推荐生产）</option>
                <option value="always">always（全量录制 · 推荐测试）</option>
                <option value="sample">sample（按比例采样）</option>
                <option value="off">off（关闭录屏）</option>
              </select>
            </div>
            <div>
              <label style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'block', marginBottom: 4 }}>
                留存天数
              </label>
              <input
                type="number"
                className="g-input geist-mono"
                min={1}
                max={3650}
                value={newRetention}
                onChange={(e) => setNewRetention(Number(e.target.value) || 90)}
              />
            </div>
            <div style={{ gridColumn: '1 / -1' }}>
              <label style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'block', marginBottom: 4 }}>
                允许上报来源域名 allowed_origins（每行一个，支持 *.domain.com 或 *）
              </label>
              <textarea
                className="g-input geist-mono"
                rows={2}
                style={{ height: 'auto', padding: 8 }}
                value={newOrigins}
                onChange={(e) => setNewOrigins(e.target.value)}
              />
            </div>
            <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="g-btn" onClick={() => setCreateOpen(false)}>
                取消
              </button>
              <button type="submit" className="g-btn g-btn-primary" disabled={creating}>
                {creating ? '创建中...' : '确认创建并签发 Key'}
              </button>
            </div>
          </form>
        </section>
      )}

      {/* Accessible Projects List */}
      <section className="g-card" style={{ overflow: 'hidden', marginBottom: 18 }}>
        <div className="v-card-head">
          <span className="v-card-title">我的可访问项目 ({projects.length})</span>
        </div>
        <table className="v-table">
          <thead>
            <tr>
              <th>项目名称</th>
              <th>环境</th>
              <th>可见性</th>
              <th>创建者 / 我的角色</th>
              <th>上报 API Key</th>
              <th>允许来源</th>
            </tr>
          </thead>
          <tbody>
            {projects.map((p) => {
              const selected = p.id === activeProject?.id;
              return (
                <tr
                  key={p.id}
                  onClick={() => onSelectProject(p.id)}
                  style={{
                    cursor: 'pointer',
                    background: selected ? 'var(--ds-gray-alpha-100)' : undefined,
                  }}
                >
                  <td>
                    <div style={{ fontWeight: 600 }}>{p.name}</div>
                    <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                      {p.id}
                    </div>
                  </td>
                  <td>
                    <span className={`g-badge ${ENV_BADGE[p.environment]} geist-mono`}>
                      {p.environment.toUpperCase()}
                    </span>
                  </td>
                  <td>
                    <span className={`g-badge ${p.visibility === 'private' ? 'g-badge-purple' : 'g-badge-green'}`}>
                      {p.visibility === 'private' ? 'Private' : 'Team'}
                    </span>
                  </td>
                  <td style={{ fontSize: 12.5 }}>
                    {p.owner_name || 'System'}{' '}
                    {p.effective_role && (
                      <span className="g-badge g-badge-gray geist-mono">{p.effective_role}</span>
                    )}
                  </td>
                  <td className="geist-mono" style={{ fontSize: 12 }}>
                    {p.public_api_key}
                  </td>
                  <td className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>
                    {p.allowed_origins.slice(0, 2).join(', ')}
                    {p.allowed_origins.length > 2 ? ` +${p.allowed_origins.length - 2}` : ''}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      {activeProject && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: 18 }}>
          {/* Active Project Settings & SDK Key */}
          <section className="g-card">
            <div className="v-card-head">
              <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Settings size={14} /> 项目设置与上报 Key：{activeProject.name}
              </span>
              {!canEditActive && (
                <span className="g-badge g-badge-gray">
                  <Lock size={11} /> 只读
                </span>
              )}
            </div>
            <form className="v-card-body" onSubmit={(e) => void handleUpdateProject(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div
                style={{
                  padding: 12,
                  borderRadius: 'var(--ds-radius-sm)',
                  background: 'var(--ds-gray-alpha-100)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <div>
                  <div style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>Public Ingest API Key</div>
                  <div className="geist-mono" style={{ fontSize: 13, fontWeight: 600 }}>
                    {activeProject.public_api_key}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  {canEditActive && (
                    <>
                      <button
                        type="button"
                        className="g-btn"
                        style={{ height: 28, fontSize: 12 }}
                        onClick={() => copyText('active-key', activeProject.public_api_key)}
                      >
                        {copiedId === 'active-key' ? <Check size={12} /> : <Copy size={12} />}
                        复制 Key
                      </button>
                      <button
                        type="button"
                        className="g-btn"
                        style={{ height: 28, fontSize: 12 }}
                        onClick={() => void handleRotateKey()}
                      >
                        <RefreshCw size={12} /> 轮换 Key
                      </button>
                    </>
                  )}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <label style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'block', marginBottom: 4 }}>
                    名称
                  </label>
                  <input
                    className="g-input"
                    value={editName}
                    disabled={!canEditActive}
                    onChange={(e) => setEditName(e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'block', marginBottom: 4 }}>
                    环境
                  </label>
                  <select
                    className="v-project-select"
                    style={{ width: '100%', height: 34 }}
                    value={editEnv}
                    disabled={!canEditActive}
                    onChange={(e) => setEditEnv(e.target.value as ProjectEnvironment)}
                  >
                    <option value="dev">dev</option>
                    <option value="test">test</option>
                    <option value="staging">staging</option>
                    <option value="prod">prod</option>
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'block', marginBottom: 4 }}>
                    可见性
                  </label>
                  <select
                    className="v-project-select"
                    style={{ width: '100%', height: 34 }}
                    value={editVis}
                    disabled={!canEditActive}
                    onChange={(e) => setEditVis(e.target.value as ProjectVisibility)}
                  >
                    <option value="private">private（仅自己与成员）</option>
                    <option value="team">team（全企业只读）</option>
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'block', marginBottom: 4 }}>
                    录屏模式
                  </label>
                  <select
                    className="v-project-select"
                    style={{ width: '100%', height: 34 }}
                    value={editReplay}
                    disabled={!canEditActive}
                    onChange={(e) => setEditReplay(e.target.value as ReplayMode)}
                  >
                    <option value="on_error">on_error</option>
                    <option value="always">always</option>
                    <option value="sample">sample</option>
                    <option value="off">off</option>
                  </select>
                </div>
              </div>

              <div>
                <label style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'block', marginBottom: 4 }}>
                  允许来源域名 (allowed_origins，每行一个)
                </label>
                <textarea
                  className="g-input geist-mono"
                  rows={3}
                  style={{ height: 'auto', padding: 8 }}
                  disabled={!canEditActive}
                  value={editOrigins}
                  onChange={(e) => setEditOrigins(e.target.value)}
                />
              </div>

              {canEditActive && (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  {canDeleteActive ? (
                    <button
                      type="button"
                      className="g-btn g-btn-danger"
                      onClick={() => void handleDeleteProject()}
                    >
                      <Trash2 size={13} /> 删除项目
                    </button>
                  ) : (
                    <span />
                  )}
                  <button type="submit" className="g-btn g-btn-primary" disabled={saving}>
                    {saving ? '保存中...' : '保存设置'}
                  </button>
                </div>
              )}

              {canEditActive && (
                <div style={{ borderTop: '1px solid var(--ds-gray-alpha-200)', paddingTop: 12 }}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 6,
                    }}
                  >
                    <span style={{ fontSize: 12, fontWeight: 600 }}>快速接入代码 (@prooftrace/sdk-web)</span>
                    <button
                      type="button"
                      className="g-btn"
                      style={{ height: 24, fontSize: 11.5 }}
                      onClick={() => copyText('sdk-snippet', sdkSnippet)}
                    >
                      {copiedId === 'sdk-snippet' ? <Check size={11} /> : <Copy size={11} />}
                      复制代码
                    </button>
                  </div>
                  <pre className="v-log-json geist-mono" style={{ margin: 0, fontSize: 11.5 }}>
                    {sdkSnippet}
                  </pre>
                </div>
              )}
            </form>
          </section>

          {/* Project Members & Shareable Feishu Invite Links */}
          <section className="g-card">
            <div className="v-card-head">
              <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Users size={14} /> 协作成员与飞书邀请链接
              </span>
            </div>
            <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {/* Member List */}
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                  项目成员 ({members.length}) · 创建者：{activeProject.owner_name || 'System'}
                </div>
                {members.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                    暂无额外协作成员。{activeProject.visibility === 'private' ? '当前为 Private，仅创建者与管理员可见。' : '当前为 Team，企业内同事默认只读可见。'}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {members.map((m) => (
                      <div
                        key={m.user_id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '6px 10px',
                          borderRadius: 'var(--ds-radius-sm)',
                          background: 'var(--ds-gray-alpha-100)',
                          fontSize: 12.5,
                        }}
                      >
                        <div>
                          <strong>{m.user_name}</strong>{' '}
                          <span className="g-badge g-badge-blue geist-mono">{m.role}</span>
                        </div>
                        {canEditActive && (
                          <button
                            type="button"
                            className="g-btn"
                            style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                            onClick={() => void handleRemoveMember(m.user_id)}
                          >
                            移除
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Add Existing Enterprise Teammate */}
              {canEditActive && authRequired && (
                <div style={{ borderTop: '1px solid var(--ds-gray-alpha-200)', paddingTop: 12 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 5 }}>
                    <UserPlus size={13} /> 直接添加已登录飞书同事
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <input
                      className="g-input"
                      style={{ width: 130 }}
                      placeholder="搜同事姓名..."
                      value={dirQuery}
                      onChange={(e) => setDirQuery(e.target.value)}
                    />
                    <select
                      className="v-project-select"
                      style={{ flex: 1, minWidth: 150, height: 34 }}
                      value={selectedUserId}
                      onChange={(e) => setSelectedUserId(e.target.value)}
                    >
                      <option value="">选择同事...</option>
                      {dirUsers
                        .filter((u) => u.id !== activeProject.owner_user_id)
                        .map((u) => (
                          <option key={u.id} value={u.id}>
                            {u.name} ({u.role})
                          </option>
                        ))}
                    </select>
                    <select
                      className="v-project-select"
                      style={{ width: 100, height: 34 }}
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

              {/* Shareable Invite Links */}
              {canEditActive && (
                <div style={{ borderTop: '1px solid var(--ds-gray-alpha-200)', paddingTop: 12 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 5 }}>
                    <Link2 size={13} /> 生成飞书协作邀请链接（同事未登录过也能点开一键加入）
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <select
                      className="v-project-select"
                      style={{ height: 32 }}
                      value={inviteRole}
                      onChange={(e) => setInviteRole(e.target.value as ProjectMemberRole)}
                    >
                      <option value="viewer">角色: viewer (只读)</option>
                      <option value="editor">角色: editor (可改配置/Key)</option>
                    </select>
                    <input
                      type="number"
                      className="g-input geist-mono"
                      style={{ width: 88 }}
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
                    <div
                      style={{
                        marginTop: 10,
                        padding: 10,
                        borderRadius: 'var(--ds-radius-sm)',
                        background: 'var(--ds-green-100)',
                        color: 'var(--ds-green-900)',
                        fontSize: 12,
                      }}
                    >
                      <div style={{ fontWeight: 600, marginBottom: 4 }}>
                        邀请链接已生成（仅展示一次，发到飞书群即可）：
                      </div>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <code className="geist-mono" style={{ wordBreak: 'break-all', flex: 1 }}>
                          {freshInviteUrl}
                        </code>
                        <button
                          type="button"
                          className="g-btn"
                          style={{ height: 26, fontSize: 11.5 }}
                          onClick={() => copyText('invite-url', freshInviteUrl)}
                        >
                          {copiedId === 'invite-url' ? <Check size={11} /> : <Copy size={11} />}
                          复制
                        </button>
                      </div>
                    </div>
                  )}

                  {invites.length > 0 && (
                    <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {invites.map((inv) => (
                        <div
                          key={inv.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '6px 10px',
                            borderRadius: 'var(--ds-radius-sm)',
                            border: '1px solid var(--ds-gray-alpha-200)',
                            fontSize: 12,
                          }}
                        >
                          <div className="geist-mono">
                            <span className="g-badge g-badge-gray">{inv.role}</span>{' '}
                            已用 {inv.use_count}/{inv.max_uses} · 截止 {inv.expires_at.slice(0, 16).replace('T', ' ')}
                            {inv.revoked_at && (
                              <span className="g-badge g-badge-red" style={{ marginLeft: 6 }}>
                                已撤销
                              </span>
                            )}
                          </div>
                          {!inv.revoked_at && (
                            <button
                              type="button"
                              className="g-btn"
                              style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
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
        </div>
      )}

      {/* Personal MCP / Agent Bearer Tokens */}
      {authRequired && currentUser && (
        <section className="g-card" style={{ marginTop: 18 }}>
          <div className="v-card-head">
            <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <KeyRound size={14} /> 个人 MCP / Agent 访问令牌（自动继承你的项目权限）
            </span>
          </div>
          <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <form onSubmit={(e) => void handleCreatePat(e)} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                className="g-input"
                style={{ width: 240 }}
                placeholder="令牌备注（如 Cursor MCP / 效能分析 Agent）"
                value={tokenName}
                onChange={(e) => setTokenName(e.target.value)}
              />
              <label style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={tokenWriteScope}
                  onChange={(e) => setTokenWriteScope(e.target.checked)}
                />
                授予写权限 (write，用于 CI 同步 Semantic Catalog)
              </label>
              <button type="submit" className="g-btn g-btn-primary">
                签发个人 Token
              </button>
            </form>

            {freshPat && (
              <div
                style={{
                  padding: 12,
                  borderRadius: 'var(--ds-radius-sm)',
                  background: 'var(--ds-green-100)',
                  color: 'var(--ds-green-900)',
                  fontSize: 12,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <strong>新个人令牌已签发（明文仅显示一次，请立即保存）：</strong>
                  <button
                    type="button"
                    className="g-btn"
                    style={{ height: 24, fontSize: 11.5 }}
                    onClick={() => copyText('pat-mcp', mcpPatSnippet)}
                  >
                    {copiedId === 'pat-mcp' ? <Check size={11} /> : <Copy size={11} />}
                    复制带鉴权的 MCP 配置
                  </button>
                </div>
                <pre className="v-log-json geist-mono" style={{ margin: 0, fontSize: 11.5 }}>
                  {mcpPatSnippet}
                </pre>
              </div>
            )}

            {tokens.length > 0 && (
              <table className="v-table">
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>前缀</th>
                    <th>权限范围</th>
                    <th>最近使用</th>
                    <th>状态 / 操作</th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((t) => (
                    <tr key={t.id}>
                      <td>{t.name}</td>
                      <td className="geist-mono" style={{ fontSize: 12 }}>
                        {t.prefix}...
                      </td>
                      <td className="geist-mono" style={{ fontSize: 12 }}>
                        {t.scopes.join(', ')}
                      </td>
                      <td className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                        {t.last_used_at ? t.last_used_at.slice(0, 16).replace('T', ' ') : '尚未使用'}
                      </td>
                      <td>
                        {t.revoked_at ? (
                          <span className="g-badge g-badge-red">已撤销</span>
                        ) : (
                          <button
                            type="button"
                            className="g-btn"
                            style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                            onClick={() => void handleRevokePat(t.id)}
                          >
                            撤销
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}
    </>
  );
};
