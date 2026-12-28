import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Edit3,
  Globe,
  KeyRound,
  Plus,
  Shield,
  X,
} from 'lucide-react';
import {
  isValidIpOrCidr,
  type ApiTokenScope,
  type CurrentUser,
  type ProjectConfig,
  type UserApiTokenRecord,
} from '@prooftrace/protocol';
import { consoleApi } from './api';

interface PersonalTokensViewProps {
  currentUser: CurrentUser | null;
  authRequired: boolean;
  projects?: ProjectConfig[];
}

function parseIpAllowlist(raw: string): { entries: string[]; invalid: string[] } {
  const tokens = raw
    .split(/[\n,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const entries: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const item of tokens) {
    if (!isValidIpOrCidr(item)) {
      invalid.push(item);
    } else if (!seen.has(item)) {
      seen.add(item);
      entries.push(item);
    }
  }
  return { entries, invalid };
}

function formatExpiryLabel(iso: string | null): string {
  if (!iso) return '永不过期';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return iso;
  if (ts <= Date.now()) return `已过期 (${iso.slice(0, 10)})`;
  return iso.slice(0, 10);
}

export const PersonalTokensView: React.FC<PersonalTokensViewProps> = ({
  currentUser,
  authRequired,
  projects = [],
}) => {
  const [tokens, setTokens] = useState<UserApiTokenRecord[]>([]);
  const [clientIp, setClientIp] = useState('');

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [tokenName, setTokenName] = useState('');
  const [tokenWriteScope, setTokenWriteScope] = useState(false);
  const [tokenAdminScope, setTokenAdminScope] = useState(false);
  const [expiresInDays, setExpiresInDays] = useState<string>('90');
  const [allowedIpsRaw, setAllowedIpsRaw] = useState('');
  const [projectScopeMode, setProjectScopeMode] = useState<'all' | 'selected'>('all');
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [nameError, setNameError] = useState<string | null>(null);
  const [ipError, setIpError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // Page-level feedback
  const [freshPat, setFreshPat] = useState('');
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Edit existing token modal
  const [editingToken, setEditingToken] = useState<UserApiTokenRecord | null>(null);
  const [editName, setEditName] = useState('');
  const [editIpsRaw, setEditIpsRaw] = useState('');
  const [editProjectMode, setEditProjectMode] = useState<'all' | 'selected'>('all');
  const [editProjectIds, setEditProjectIds] = useState<string[]>([]);
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  const tokenNameInputRef = useRef<HTMLInputElement>(null);

  const loadTokens = useCallback(async () => {
    if (!authRequired || !currentUser) return;
    try {
      const res = await consoleApi.listTokens();
      setTokens(res.tokens);
      if (res.client_ip) setClientIp(res.client_ip);
    } catch {
      // ignore
    }
  }, [authRequired, currentUser]);

  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

  useEffect(() => {
    if (!createOpen && !editingToken) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (editingToken) setEditingToken(null);
        else if (createOpen) setCreateOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [createOpen, editingToken]);

  const openCreateModal = () => {
    setNameError(null);
    setIpError(null);
    setCreateError(null);
    setCreateOpen(true);
  };

  const resetCreateForm = () => {
    setTokenName('');
    setTokenWriteScope(false);
    setTokenAdminScope(false);
    setExpiresInDays('90');
    setAllowedIpsRaw('');
    setProjectScopeMode('all');
    setSelectedProjectIds([]);
    setNameError(null);
    setIpError(null);
    setCreateError(null);
  };

  const appendCurrentIp = (currentRaw: string, setter: (v: string) => void) => {
    if (!clientIp) return;
    const existing = currentRaw
      .split(/[\n,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (existing.includes(clientIp)) return;
    setter([...existing, clientIp].join('\n'));
  };

  const toggleProjectId = (pid: string, list: string[], setter: (next: string[]) => void) => {
    if (list.includes(pid)) {
      setter(list.filter((id) => id !== pid));
    } else {
      setter([...list, pid]);
    }
  };

  const handleCreatePat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;

    const trimmedName = tokenName.trim();
    if (!trimmedName) {
      setCreateError(null);
      setNameError('请输入令牌名称');
      tokenNameInputRef.current?.focus();
      return;
    }
    if (trimmedName.length > 128) {
      setCreateError(null);
      setNameError('令牌名称不能超过 128 个字符');
      tokenNameInputRef.current?.focus();
      return;
    }

    const parsedIps = parseIpAllowlist(allowedIpsRaw);
    if (parsedIps.invalid.length > 0) {
      setCreateError(null);
      setIpError(`以下 IP / CIDR 格式无效：${parsedIps.invalid.join(', ')}`);
      return;
    }
    if (projectScopeMode === 'selected' && selectedProjectIds.length === 0) {
      setCreateError('请选择至少一个允许访问的项目，或切换为「全部我有权限的项目」。');
      return;
    }

    setNameError(null);
    setIpError(null);
    setCreateError(null);
    setNotice(null);
    setCreating(true);
    try {
      const scopes: ApiTokenScope[] = ['read'];
      if (tokenWriteScope) scopes.push('write');
      if (tokenAdminScope && currentUser?.role === 'admin') scopes.push('admin');

      const payload: Parameters<typeof consoleApi.createToken>[0] = {
        name: trimmedName,
        scopes,
        expires_in_days: expiresInDays === 'never' ? null : Number(expiresInDays),
      };
      if (parsedIps.entries.length > 0) {
        payload.allowed_ips = parsedIps.entries;
      }
      if (projectScopeMode === 'selected' && selectedProjectIds.length > 0) {
        payload.allowed_project_ids = selectedProjectIds;
      }

      const res = await consoleApi.createToken(payload);
      setFreshPat(res.plaintext_token);
      resetCreateForm();
      setCreateOpen(false);
      await loadTokens();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '创建 Token 失败';
      setCreateError(msg);
    } finally {
      setCreating(false);
    }
  };

  const openEditModal = (tok: UserApiTokenRecord) => {
    setEditingToken(tok);
    setEditName(tok.name);
    setEditIpsRaw((tok.allowed_ips ?? []).join('\n'));
    const projs = tok.allowed_project_ids ?? [];
    setEditProjectMode(projs.length > 0 ? 'selected' : 'all');
    setEditProjectIds(projs);
    setEditError(null);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingToken || savingEdit) return;
    const trimmedName = editName.trim();
    if (!trimmedName) {
      setEditError('请输入令牌名称');
      return;
    }
    const parsedIps = parseIpAllowlist(editIpsRaw);
    if (parsedIps.invalid.length > 0) {
      setEditError(`以下 IP / CIDR 格式无效：${parsedIps.invalid.join(', ')}`);
      return;
    }
    if (editProjectMode === 'selected' && editProjectIds.length === 0) {
      setEditError('请选择至少一个允许访问的项目，或切换为全部项目');
      return;
    }
    setEditError(null);
    setSavingEdit(true);
    try {
      await consoleApi.updateToken(editingToken.id, {
        name: trimmedName,
        allowed_ips: parsedIps.entries,
        allowed_project_ids: editProjectMode === 'selected' ? editProjectIds : [],
      });
      setEditingToken(null);
      setNotice({ kind: 'ok', text: '令牌白名单与访问范围已更新并立即生效。' });
      await loadTokens();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : '更新令牌失败');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleRevokePat = async (tokenId: string) => {
    setNotice(null);
    try {
      await consoleApi.revokeToken(tokenId);
      await loadTokens();
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '撤销 Token 失败' });
    }
  };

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

  if (!authRequired || !currentUser) {
    return (
      <section className="g-card v-empty-panel">
        <KeyRound size={26} className="v-empty-panel-icon" />
        <div className="v-empty-panel-title">当前处于免鉴权模式</div>
        <p className="v-empty-panel-desc">
          未开启企业鉴权时，MCP Server 与分析 API 无需签发个人 Bearer Token 即可直接访问。
        </p>
      </section>
    );
  }

  const projectNameMap = new Map(projects.map((p) => [p.id, p.name]));

  return (
    <>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">个人 MCP / API 令牌</h1>
          <p className="v-page-subtitle">
            签发个人 Bearer Token，支持 IP / CIDR 白名单与项目范围限定，用于 Cursor / Claude / Antigravity / CI 安全接入 MCP Server
          </p>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          {clientIp && (
            <span className="g-badge g-badge-gray geist-mono" title="当前请求检测到的出口 IP">
              <Globe size={11} /> 当前 IP: {clientIp}
            </span>
          )}
          <button
            type="button"
            className="g-btn g-btn-primary"
            data-testid="open-create-token-btn"
            onClick={openCreateModal}
          >
            <Plus size={14} /> 签发新令牌
          </button>
        </div>
      </div>

      {notice && !createOpen && (
        <div
          className={`v-callout ${notice.kind === 'ok' ? 'v-callout-success' : 'v-callout-error'}`}
          role="alert"
        >
          <span>{notice.text}</span>
          <button
            type="button"
            className="g-btn g-btn-ghost g-btn-sm"
            aria-label="关闭通知"
            onClick={() => setNotice(null)}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {freshPat && (
        <div
          className="v-callout v-callout-success"
          style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}
          data-testid="fresh-token-callout"
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong>新个人令牌已签发（明文仅显示一次，请立即保存）：</strong>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className="g-btn g-btn-sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(mcpPatSnippet);
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? <Check size={11} /> : <Copy size={11} />}
                {copied ? '已复制' : '复制 MCP 配置'}
              </button>
              <button
                type="button"
                className="g-btn g-btn-ghost g-btn-sm"
                aria-label="关闭令牌提示"
                onClick={() => setFreshPat('')}
              >
                <X size={13} />
              </button>
            </div>
          </div>
          <pre className="v-log-json geist-mono" style={{ margin: 0, fontSize: 11.5 }}>
            {mcpPatSnippet}
          </pre>
        </div>
      )}

      <section className="g-card" style={{ overflow: 'hidden' }}>
        <div className="v-card-head">
          <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <KeyRound size={14} /> 已签发令牌 ({tokens.length})
          </span>
        </div>
        {tokens.length === 0 ? (
          <div className="v-empty-panel" style={{ padding: '40px 24px' }}>
            <KeyRound size={24} className="v-empty-panel-icon" />
            <div className="v-empty-panel-title">暂未签发任何个人访问令牌</div>
            <p className="v-empty-panel-desc">
              点击下方按钮签发个人 Bearer Token，可配置 IP / CIDR 白名单与项目范围限定。
            </p>
            <button
              type="button"
              className="g-btn g-btn-primary"
              onClick={openCreateModal}
            >
              <Plus size={14} /> 签发第一个令牌
            </button>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="v-table">
              <thead>
                <tr>
                  <th>名称 / 前缀</th>
                  <th>权限范围</th>
                  <th>IP 白名单</th>
                  <th>项目范围</th>
                  <th>最近使用 / IP</th>
                  <th>有效期</th>
                  <th>状态 / 操作</th>
                </tr>
              </thead>
              <tbody>
                {tokens.map((t) => {
                  const ips = t.allowed_ips ?? [];
                  const projs = t.allowed_project_ids ?? [];
                  return (
                    <tr key={t.id}>
                      <td>
                        <div style={{ fontWeight: 500 }}>{t.name}</div>
                        <div className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-700)' }}>
                          {t.prefix}...
                        </div>
                      </td>
                      <td className="geist-mono" style={{ fontSize: 12 }}>
                        {t.scopes.join(', ')}
                      </td>
                      <td>
                        {ips.length === 0 ? (
                          <span className="g-badge g-badge-gray">不限 IP</span>
                        ) : (
                          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                            {ips.slice(0, 3).map((ip) => (
                              <span key={ip} className="g-badge g-badge-green geist-mono">
                                {ip}
                              </span>
                            ))}
                            {ips.length > 3 && <span className="g-badge g-badge-gray">+{ips.length - 3}</span>}
                          </div>
                        )}
                      </td>
                      <td style={{ fontSize: 12 }}>
                        {projs.length === 0 ? (
                          '全部项目'
                        ) : (
                          <span title={projs.map((id) => projectNameMap.get(id) ?? id).join(', ')}>
                            {projs.length} 个指定项目
                          </span>
                        )}
                      </td>
                      <td className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                        <div>{t.last_used_at ? t.last_used_at.slice(0, 16).replace('T', ' ') : '尚未使用'}</div>
                        {t.last_used_ip && (
                          <div style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                            IP: {t.last_used_ip}
                          </div>
                        )}
                      </td>
                      <td className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                        {formatExpiryLabel(t.expires_at)}
                      </td>
                      <td>
                        {t.revoked_at ? (
                          <span className="g-badge g-badge-red">已撤销</span>
                        ) : (
                          <div style={{ display: 'inline-flex', gap: 6 }}>
                            <button
                              type="button"
                              className="g-btn g-btn-sm"
                              data-testid={`edit-token-btn-${t.id}`}
                              onClick={() => openEditModal(t)}
                            >
                              <Edit3 size={11} /> 配置白名单
                            </button>
                            <button
                              type="button"
                              className="g-btn g-btn-sm"
                              onClick={() => void handleRevokePat(t.id)}
                            >
                              撤销
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Create New Token Modal */}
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
            aria-labelledby="create-token-modal-title"
            data-testid="create-token-modal"
          >
            <div className="v-card-head">
              <span
                id="create-token-modal-title"
                className="v-card-title"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                <KeyRound size={14} /> 签发新令牌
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
              noValidate
              onSubmit={(e) => void handleCreatePat(e)}
            >
              {createError && (
                <div className="v-callout v-callout-error" role="alert">
                  {createError}
                </div>
              )}

              <div className="v-form-grid">
                <div className="v-form-field">
                  <label htmlFor="personal-token-name">
                    令牌名称 <span className="v-field-req" aria-hidden="true">*</span>
                  </label>
                  <input
                    ref={tokenNameInputRef}
                    id="personal-token-name"
                    className={`g-input${nameError ? ' v-input-invalid' : ''}`}
                    placeholder="如 Cursor MCP / 效能分析 Agent"
                    maxLength={128}
                    autoFocus
                    aria-required="true"
                    aria-invalid={Boolean(nameError)}
                    aria-describedby={nameError ? 'personal-token-name-error' : undefined}
                    value={tokenName}
                    onChange={(e) => {
                      setTokenName(e.target.value);
                      if (nameError) setNameError(null);
                    }}
                  />
                  {nameError && (
                    <p id="personal-token-name-error" className="v-field-error" role="alert">
                      <AlertCircle size={12} aria-hidden="true" />
                      {nameError}
                    </p>
                  )}
                </div>

                <div className="v-form-field">
                  <label htmlFor="personal-token-expiry">有效期</label>
                  <select
                    id="personal-token-expiry"
                    className="g-select"
                    value={expiresInDays}
                    onChange={(e) => setExpiresInDays(e.target.value)}
                  >
                    <option value="7">7 天</option>
                    <option value="30">30 天</option>
                    <option value="90">90 天（推荐）</option>
                    <option value="180">180 天</option>
                    <option value="365">365 天</option>
                    <option value="never">永不过期</option>
                  </select>
                </div>

                <div className="v-form-field v-form-field-full">
                  <div className="v-pat-field-head">
                    <label htmlFor="personal-token-allowed-ips">
                      IP 白名单（可选，支持 IPv4 / IPv6 与 CIDR，留空不限制）
                    </label>
                    {clientIp && (
                      <button
                        type="button"
                        className="g-btn g-btn-sm"
                        data-testid="fill-current-ip-btn"
                        onClick={() => {
                          appendCurrentIp(allowedIpsRaw, setAllowedIpsRaw);
                          if (ipError) setIpError(null);
                        }}
                      >
                        <Plus size={11} /> 填入当前 IP ({clientIp})
                      </button>
                    )}
                  </div>
                  <textarea
                    id="personal-token-allowed-ips"
                    className={`g-input geist-mono v-textarea${ipError ? ' v-input-invalid' : ''}`}
                    rows={3}
                    placeholder={'每行或逗号分隔，例如：\n203.0.113.10\n10.0.0.0/8'}
                    value={allowedIpsRaw}
                    onChange={(e) => {
                      setAllowedIpsRaw(e.target.value);
                      if (ipError) setIpError(null);
                    }}
                  />
                  {ipError && (
                    <p className="v-field-error" role="alert" data-testid="personal-token-ip-error">
                      <AlertCircle size={12} aria-hidden="true" />
                      {ipError}
                    </p>
                  )}
                </div>

                {projects.length > 0 && (
                  <div className="v-form-field v-form-field-full">
                    <label>项目访问范围</label>
                    <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
                      <label className="v-pat-scope-toggle">
                        <input
                          type="radio"
                          name="token-project-scope"
                          checked={projectScopeMode === 'all'}
                          onChange={() => setProjectScopeMode('all')}
                        />
                        全部我有权限的项目
                      </label>
                      <label className="v-pat-scope-toggle">
                        <input
                          type="radio"
                          name="token-project-scope"
                          checked={projectScopeMode === 'selected'}
                          onChange={() => setProjectScopeMode('selected')}
                        />
                        仅限指定项目（最小权限）
                      </label>
                    </div>
                    {projectScopeMode === 'selected' && (
                      <div className="v-token-project-chips" data-testid="token-project-picker">
                        {projects.map((p) => {
                          const checked = selectedProjectIds.includes(p.id);
                          return (
                            <label
                              key={p.id}
                              className={`v-token-project-chip ${checked ? 'selected' : ''}`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  toggleProjectId(p.id, selectedProjectIds, setSelectedProjectIds)
                                }
                              />
                              <span>{p.name}</span>
                              <span className="geist-mono" style={{ fontSize: 11, opacity: 0.75 }}>
                                {p.environment}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                <div className="v-form-field v-form-field-full">
                  <label>权限范围</label>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <label className="v-pat-scope-toggle">
                      <input
                        type="checkbox"
                        checked={tokenWriteScope}
                        onChange={(e) => setTokenWriteScope(e.target.checked)}
                      />
                      授予写权限 (write，用于 CI 同步 Semantic Catalog 或保存安全研判)
                    </label>
                    {currentUser.role === 'admin' && (
                      <label className="v-pat-scope-toggle">
                        <input
                          type="checkbox"
                          checked={tokenAdminScope}
                          onChange={(e) => setTokenAdminScope(e.target.checked)}
                        />
                        <Shield size={12} /> 授予管理员权限 (admin，强烈建议配合 IP 白名单使用)
                      </label>
                    )}
                  </div>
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
                  {creating ? '签发中...' : '签发个人 Token'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {/* Edit Token Whitelist & Project Scope Modal */}
      {editingToken && (
        <div
          className="v-modal-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditingToken(null);
          }}
        >
          <section
            className="g-card v-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-token-modal-title"
            data-testid="edit-token-modal"
          >
            <div className="v-card-head">
              <span id="edit-token-modal-title" className="v-card-title">
                配置令牌白名单 · {editingToken.prefix}...
              </span>
              <button
                type="button"
                className="g-btn g-btn-ghost g-btn-sm"
                aria-label="关闭弹窗"
                onClick={() => setEditingToken(null)}
              >
                <X size={14} />
              </button>
            </div>
            <form className="v-card-body v-modal-form" onSubmit={(e) => void handleSaveEdit(e)}>
              {editError && (
                <div className="v-callout v-callout-error" role="alert">
                  {editError}
                </div>
              )}
              <div className="v-form-grid">
                <div className="v-form-field v-form-field-full">
                  <label htmlFor="edit-token-name">令牌名称</label>
                  <input
                    id="edit-token-name"
                    className="g-input"
                    value={editName}
                    maxLength={128}
                    onChange={(e) => setEditName(e.target.value)}
                  />
                </div>
                <div className="v-form-field v-form-field-full">
                  <div className="v-pat-field-head">
                    <label htmlFor="edit-token-ips">IP 白名单（每行或逗号分隔，留空不限制）</label>
                    {clientIp && (
                      <button
                        type="button"
                        className="g-btn g-btn-sm"
                        onClick={() => appendCurrentIp(editIpsRaw, setEditIpsRaw)}
                      >
                        <Plus size={11} /> 填入当前 IP
                      </button>
                    )}
                  </div>
                  <textarea
                    id="edit-token-ips"
                    className="g-input geist-mono v-textarea"
                    rows={3}
                    placeholder={'203.0.113.10\n10.0.0.0/8'}
                    value={editIpsRaw}
                    onChange={(e) => setEditIpsRaw(e.target.value)}
                  />
                </div>
                {projects.length > 0 && (
                  <div className="v-form-field v-form-field-full">
                    <label>项目访问范围</label>
                    <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                      <label className="v-pat-scope-toggle">
                        <input
                          type="radio"
                          name="edit-token-project-scope"
                          checked={editProjectMode === 'all'}
                          onChange={() => setEditProjectMode('all')}
                        />
                        全部有权限的项目
                      </label>
                      <label className="v-pat-scope-toggle">
                        <input
                          type="radio"
                          name="edit-token-project-scope"
                          checked={editProjectMode === 'selected'}
                          onChange={() => setEditProjectMode('selected')}
                        />
                        仅限指定项目
                      </label>
                    </div>
                    {editProjectMode === 'selected' && (
                      <div className="v-token-project-chips">
                        {projects.map((p) => {
                          const checked = editProjectIds.includes(p.id);
                          return (
                            <label
                              key={p.id}
                              className={`v-token-project-chip ${checked ? 'selected' : ''}`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  toggleProjectId(p.id, editProjectIds, setEditProjectIds)
                                }
                              />
                              <span>{p.name}</span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
              <div className="v-modal-footer">
                <button type="button" className="g-btn" onClick={() => setEditingToken(null)}>
                  取消
                </button>
                <button type="submit" className="g-btn g-btn-primary" disabled={savingEdit}>
                  {savingEdit ? '保存中...' : '保存配置'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </>
  );
};

export default PersonalTokensView;
