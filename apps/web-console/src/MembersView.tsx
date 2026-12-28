import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Link2,
  Lock,
  RefreshCw,
  Search,
  Shield,
  UserCheck,
  UserPlus,
  Users,
  UserX,
} from 'lucide-react';
import type {
  AdminUserSummary,
  CurrentUser,
  UserRole,
  WorkspaceInviteRecord,
} from '@prooftrace/protocol';
import { consoleApi } from './api';

interface MembersViewProps {
  currentUser: CurrentUser | null;
  authRequired: boolean;
  onAuthExpired?: (err: unknown) => void;
}

const ROLE_LABELS: Record<UserRole, { label: string; desc: string; badgeClass: string }> = {
  admin: {
    label: 'Admin · 管理员',
    desc: '查看全部项目、管理成员与邀请、查看审计中心',
    badgeClass: 'g-badge-purple',
  },
  member: {
    label: 'Member · 成员',
    desc: '可创建私有项目，仅自己与受邀协作者可见',
    badgeClass: 'g-badge-blue',
  },
  viewer: {
    label: 'Viewer · 只读成员',
    desc: '无法创建项目，仅可访问受邀加入的项目',
    badgeClass: 'g-badge-gray',
  },
};

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return iso.slice(0, 16).replace('T', ' ');
}

export const MembersView: React.FC<MembersViewProps> = ({
  currentUser,
  authRequired,
  onAuthExpired,
}) => {
  const isAdmin = !authRequired ? false : currentUser?.role === 'admin';

  const [users, setUsers] = useState<AdminUserSummary[]>([]);
  const [invites, setInvites] = useState<WorkspaceInviteRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busyUserId, setBusyUserId] = useState('');

  // Filters
  const [query, setQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState<'all' | UserRole>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'disabled'>('all');

  // Workspace Invite form
  const [inviteRole, setInviteRole] = useState<UserRole>('member');
  const [inviteHours, setInviteHours] = useState(72);
  const [inviteMaxUses, setInviteMaxUses] = useState(5);
  const [inviteNote, setInviteNote] = useState('');
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [freshInviteUrl, setFreshInviteUrl] = useState('');
  const [copied, setCopied] = useState(false);

  const loadData = useCallback(async () => {
    if (!isAdmin) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [usersRes, invitesRes] = await Promise.all([
        consoleApi.listAdminUsers(),
        consoleApi.listAdminInvites(),
      ]);
      setUsers(usersRes.users);
      setInvites(invitesRes.invites);
    } catch (err) {
      onAuthExpired?.(err);
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '加载成员列表失败',
      });
    } finally {
      setLoading(false);
    }
  }, [isAdmin, onAuthExpired]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const roleCounts = useMemo(() => {
    let admin = 0;
    let member = 0;
    let viewer = 0;
    let disabled = 0;
    for (const u of users) {
      if (!u.enabled) disabled++;
      if (u.role === 'admin') admin++;
      else if (u.role === 'member') member++;
      else viewer++;
    }
    return { total: users.length, admin, member, viewer, disabled };
  }, [users]);

  const filteredUsers = useMemo(() => {
    const q = query.trim().toLowerCase();
    return users.filter((u) => {
      if (roleFilter !== 'all' && u.role !== roleFilter) return false;
      if (statusFilter === 'active' && !u.enabled) return false;
      if (statusFilter === 'disabled' && u.enabled) return false;
      if (!q) return true;
      return (
        u.name.toLowerCase().includes(q) ||
        u.subject.toLowerCase().includes(q) ||
        u.id.toLowerCase().includes(q)
      );
    });
  }, [users, query, roleFilter, statusFilter]);

  const handleRoleChange = async (user: AdminUserSummary, nextRole: UserRole) => {
    if (user.role === nextRole) return;
    setNotice(null);
    setBusyUserId(user.id);
    try {
      await consoleApi.updateAdminUserRole(user.id, nextRole);
      setNotice({
        kind: 'ok',
        text: `已将「${user.name}」的全局权限调整为 ${nextRole}`,
      });
      await loadData();
    } catch (err) {
      onAuthExpired?.(err);
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '调整权限失败',
      });
    } finally {
      setBusyUserId('');
    }
  };

  const handleToggleStatus = async (user: AdminUserSummary) => {
    const nextEnabled = !user.enabled;
    const actionLabel = nextEnabled ? '重新启用' : '禁用';
    if (!nextEnabled && !window.confirm(`确认禁用成员「${user.name}」？禁用后其会话和 MCP 令牌将立即失效。`)) {
      return;
    }
    setNotice(null);
    setBusyUserId(user.id);
    try {
      await consoleApi.updateAdminUserStatus(user.id, nextEnabled);
      setNotice({ kind: 'ok', text: `已${actionLabel}成员「${user.name}」` });
      await loadData();
    } catch (err) {
      onAuthExpired?.(err);
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : `${actionLabel}成员失败`,
      });
    } finally {
      setBusyUserId('');
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingInvite) return;
    setCreatingInvite(true);
    setNotice(null);
    try {
      const res = await consoleApi.createAdminInvite({
        role: inviteRole,
        note: inviteNote.trim() || undefined,
        expires_in_hours: inviteHours,
        max_uses: inviteMaxUses,
      });
      setFreshInviteUrl(res.invite_url);
      setInviteNote('');
      await loadData();
    } catch (err) {
      onAuthExpired?.(err);
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '生成邀请链接失败',
      });
    } finally {
      setCreatingInvite(false);
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    setNotice(null);
    try {
      await consoleApi.revokeAdminInvite(inviteId);
      setNotice({ kind: 'ok', text: '邀请链接已撤销。' });
      await loadData();
    } catch (err) {
      onAuthExpired?.(err);
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '撤销邀请链接失败',
      });
    }
  };

  if (!authRequired) {
    return (
      <section className="g-card v-empty-panel" data-testid="members-open-mode">
        <Users size={26} className="v-empty-panel-icon" />
        <div className="v-empty-panel-title">当前处于免鉴权模式</div>
        <p className="v-empty-panel-desc">
          配置企业飞书 SSO（<code className="geist-mono">PROOFTRACE_FEISHU_*</code> 与{' '}
          <code className="geist-mono">PROOFTRACE_ADMIN_OPEN_IDS</code>）后即可启用成员管理与三级权限控制。
        </p>
      </section>
    );
  }

  if (!isAdmin) {
    return (
      <section className="g-card v-empty-panel" role="alert" data-testid="members-forbidden">
        <Lock size={28} className="v-empty-panel-icon" />
        <div className="v-empty-panel-title">仅管理员（Admin）可访问成员管理</div>
        <p className="v-empty-panel-desc">
          当前账号角色为 <code className="geist-mono">{currentUser?.role ?? 'unknown'}</code>，如需邀请成员或调整角色权限，请联系平台管理员。
        </p>
      </section>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">成员与权限管理</h1>
          <p className="v-page-subtitle">
            仅管理员可见：管理工作区全局角色（admin / member / viewer）、邀请新同事加入并授予对应权限
          </p>
        </div>
        <button
          type="button"
          className="g-btn"
          disabled={loading}
          onClick={() => void loadData()}
        >
          <RefreshCw size={13} className={loading ? 'v-spin' : ''} /> 刷新
        </button>
      </div>

      {notice && (
        <div
          className={`v-callout ${notice.kind === 'ok' ? 'v-callout-success' : 'v-callout-error'}`}
          role="status"
        >
          <span>{notice.text}</span>
        </div>
      )}

      {/* Role Summary KPI Strip */}
      <div className="v-admin-kpi-grid" data-testid="members-kpi-strip">
        <div className="g-card v-admin-kpi-card">
          <div className="v-admin-kpi-label">工作区总成员</div>
          <div className="v-admin-kpi-value geist-mono">{roleCounts.total}</div>
          <div className="v-admin-kpi-hint">已禁用 {roleCounts.disabled} 人</div>
        </div>
        <div className="g-card v-admin-kpi-card">
          <div className="v-admin-kpi-label">Admin（管理员）</div>
          <div className="v-admin-kpi-value geist-mono">{roleCounts.admin}</div>
          <div className="v-admin-kpi-hint">全部项目 + 成员管理 + 审计中心</div>
        </div>
        <div className="g-card v-admin-kpi-card">
          <div className="v-admin-kpi-label">Member（成员）</div>
          <div className="v-admin-kpi-value geist-mono">{roleCounts.member}</div>
          <div className="v-admin-kpi-hint">可创建私有项目并邀请协作者</div>
        </div>
        <div className="g-card v-admin-kpi-card">
          <div className="v-admin-kpi-label">Viewer（只读成员）</div>
          <div className="v-admin-kpi-value geist-mono">{roleCounts.viewer}</div>
          <div className="v-admin-kpi-hint">不可创建项目，仅见受邀项目</div>
        </div>
      </div>

      {/* Invite New Members Card */}
      <section className="g-card" data-testid="workspace-invite-card">
        <div className="v-card-head">
          <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <UserPlus size={14} /> 邀请成员加入工作区
          </span>
          <span style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
            新用户首次飞书登录默认为 viewer，通过下方链接登录可自动授予指定角色
          </span>
        </div>
        <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <form
            className="v-admin-inline-form"
            onSubmit={(e) => void handleCreateInvite(e)}
          >
            <div className="v-admin-form-item">
              <label htmlFor="ws-invite-role">授予全局角色</label>
              <select
                id="ws-invite-role"
                className="g-select"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as UserRole)}
              >
                <option value="viewer">viewer（只读，不可建项目）</option>
                <option value="member">member（可建私有项目）</option>
                <option value="admin">admin（全局管理员）</option>
              </select>
            </div>
            <div className="v-admin-form-item" style={{ width: 100 }}>
              <label htmlFor="ws-invite-hours">有效小时</label>
              <input
                id="ws-invite-hours"
                type="number"
                className="g-input geist-mono"
                min={1}
                max={720}
                value={inviteHours}
                onChange={(e) => setInviteHours(Number(e.target.value) || 72)}
              />
            </div>
            <div className="v-admin-form-item" style={{ width: 96 }}>
              <label htmlFor="ws-invite-max-uses">最大人数</label>
              <input
                id="ws-invite-max-uses"
                type="number"
                className="g-input geist-mono"
                min={1}
                max={100}
                value={inviteMaxUses}
                onChange={(e) => setInviteMaxUses(Number(e.target.value) || 1)}
              />
            </div>
            <div className="v-admin-form-item" style={{ flex: 1, minWidth: 180 }}>
              <label htmlFor="ws-invite-note">备注（可选）</label>
              <input
                id="ws-invite-note"
                className="g-input"
                placeholder="例如：前端稳定性小组新成员"
                maxLength={256}
                value={inviteNote}
                onChange={(e) => setInviteNote(e.target.value)}
              />
            </div>
            <div className="v-admin-form-item" style={{ alignSelf: 'flex-end' }}>
              <button
                type="submit"
                className="g-btn g-btn-primary"
                disabled={creatingInvite}
                data-testid="create-workspace-invite-btn"
              >
                <Link2 size={13} />
                {creatingInvite ? '生成中...' : '生成邀请链接'}
              </button>
            </div>
          </form>

          {freshInviteUrl && (
            <div className="v-callout v-callout-success" data-testid="fresh-workspace-invite">
              <div className="v-callout-content">
                <div className="v-callout-title">
                  工作区邀请链接已生成（明文仅展示一次，可直接发到飞书群或私聊）：
                </div>
                <code className="geist-mono" style={{ wordBreak: 'break-all', fontSize: 12 }}>
                  {freshInviteUrl}
                </code>
              </div>
              <button
                type="button"
                className="g-btn g-btn-sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(freshInviteUrl);
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? '已复制' : '复制链接'}
              </button>
            </div>
          )}

          {invites.length > 0 && (
            <div style={{ overflowX: 'auto' }}>
              <table className="v-table">
                <thead>
                  <tr>
                    <th>授予角色</th>
                    <th>备注</th>
                    <th>已用 / 上限</th>
                    <th>创建人</th>
                    <th>过期时间</th>
                    <th>状态 / 操作</th>
                  </tr>
                </thead>
                <tbody>
                  {invites.map((inv) => {
                    const isExpired = new Date(inv.expires_at).getTime() <= Date.now();
                    const isExhausted = inv.use_count >= inv.max_uses;
                    const active = !inv.revoked_at && !isExpired && !isExhausted;
                    return (
                      <tr key={inv.id}>
                        <td>
                          <span className={`g-badge ${ROLE_LABELS[inv.role].badgeClass} geist-mono`}>
                            {inv.role}
                          </span>
                        </td>
                        <td style={{ fontSize: 12.5 }}>{inv.note || '—'}</td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>
                          {inv.use_count} / {inv.max_uses}
                        </td>
                        <td style={{ fontSize: 12.5 }}>{inv.created_by_name || inv.created_by}</td>
                        <td className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                          {formatDateTime(inv.expires_at)}
                        </td>
                        <td>
                          {inv.revoked_at ? (
                            <span className="g-badge g-badge-red">已撤销</span>
                          ) : isExpired ? (
                            <span className="g-badge g-badge-gray">已过期</span>
                          ) : isExhausted ? (
                            <span className="g-badge g-badge-gray">已用完</span>
                          ) : (
                            <button
                              type="button"
                              className="g-btn g-btn-sm"
                              onClick={() => void handleRevokeInvite(inv.id)}
                            >
                              撤销
                            </button>
                          )}
                          {active && null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {/* Members Directory & Role Controls */}
      <section className="g-card" style={{ overflow: 'hidden' }} data-testid="members-table-card">
        <div className="v-card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Shield size={14} /> 工作区成员列表 ({filteredUsers.length})
          </span>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="v-search-wrap" style={{ minWidth: 200 }}>
              <Search size={13} />
              <input
                className="g-input"
                placeholder="搜姓名或飞书 Open ID..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="搜索成员"
              />
            </div>

            <select
              className="g-select"
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value as 'all' | UserRole)}
              aria-label="按角色筛选"
            >
              <option value="all">全部角色</option>
              <option value="admin">admin</option>
              <option value="member">member</option>
              <option value="viewer">viewer</option>
            </select>

            <select
              className="g-select"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | 'active' | 'disabled')}
              aria-label="按状态筛选"
            >
              <option value="all">全部状态</option>
              <option value="active">已启用</option>
              <option value="disabled">已禁用</option>
            </select>
          </div>
        </div>

        {loading ? (
          <div className="v-empty" role="status">
            正在加载工作区成员...
          </div>
        ) : filteredUsers.length === 0 ? (
          <div className="v-empty">没有符合筛选条件的成员。</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="v-table">
              <thead>
                <tr>
                  <th>成员</th>
                  <th>全局角色</th>
                  <th>状态</th>
                  <th>项目 / 令牌</th>
                  <th>最近登录</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredUsers.map((u) => {
                  const isSelf = currentUser?.id === u.id;
                  const isBusy = busyUserId === u.id;
                  return (
                    <tr key={u.id} data-testid={`member-row-${u.id}`}>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          {u.avatar_url ? (
                            <img src={u.avatar_url} alt={u.name} className="v-avatar-img" />
                          ) : (
                            <span className="v-avatar-fallback">
                              {(u.name || 'U').slice(0, 1).toUpperCase()}
                            </span>
                          )}
                          <div>
                            <div style={{ fontWeight: 500, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <span>{u.name}</span>
                              {isSelf && <span className="g-badge g-badge-gray">我</span>}
                            </div>
                            <div className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-700)' }}>
                              {u.subject} · {u.provider}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <select
                          className="g-select geist-mono"
                          style={{ minWidth: 112 }}
                          aria-label={`调整 ${u.name} 的角色`}
                          data-testid={`member-role-select-${u.id}`}
                          value={u.role}
                          disabled={isSelf || isBusy}
                          title={isSelf ? '不能修改自己的全局角色' : '调整用户全局角色'}
                          onChange={(e) => void handleRoleChange(u, e.target.value as UserRole)}
                        >
                          <option value="viewer">viewer</option>
                          <option value="member">member</option>
                          <option value="admin">admin</option>
                        </select>
                      </td>
                      <td>
                        {u.enabled ? (
                          <span className="g-badge g-badge-green">正常</span>
                        ) : (
                          <span className="g-badge g-badge-red">已禁用</span>
                        )}
                      </td>
                      <td className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-900)' }}>
                        创建 {u.owned_project_count} · 参与 {u.member_project_count} · 令牌 {u.active_token_count}
                      </td>
                      <td className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                        {formatDateTime(u.last_login_at)}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="g-btn g-btn-sm"
                          disabled={isSelf || isBusy}
                          onClick={() => void handleToggleStatus(u)}
                          data-testid={`member-status-btn-${u.id}`}
                        >
                          {u.enabled ? <UserX size={12} /> : <UserCheck size={12} />}
                          {u.enabled ? '禁用' : '启用'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};

export default MembersView;
