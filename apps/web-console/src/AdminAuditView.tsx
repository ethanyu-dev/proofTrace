import React, { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  Activity,
  AlertTriangle,
  Globe,
  KeyRound,
  Lock,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  AccessAuditChannel,
  AccessAuditOutcome,
  AdminAuditOverviewResponse,
  AdminUserApiTokenRecord,
  ControlPlaneAuditLogRecord,
  CurrentUser,
  ProjectConfig,
} from '@prooftrace/protocol';
import { consoleApi } from './api';

type AuditSubTab = 'access' | 'tokens' | 'control_plane' | 'ops';

interface AdminAuditViewProps {
  currentUser: CurrentUser | null;
  authRequired: boolean;
  projects: ProjectConfig[];
  onAuthExpired?: (err: unknown) => void;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return iso.slice(0, 19).replace('T', ' ');
}

function channelBadgeClass(channel: string): string {
  if (channel === 'mcp') return 'g-badge-purple';
  if (channel === 'admin') return 'g-badge-blue';
  if (channel === 'auth') return 'g-badge-green';
  return 'g-badge-gray';
}

function outcomeBadgeClass(outcome: string): string {
  if (outcome === 'denied') return 'g-badge-red';
  if (outcome === 'error') return 'g-badge-amber';
  return 'g-badge-green';
}

export const AdminAuditView: React.FC<AdminAuditViewProps> = ({
  currentUser,
  authRequired,
  projects,
  onAuthExpired,
}) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const isAdmin = !authRequired || currentUser?.role === 'admin';

  const rawTab = searchParams.get('tab') as AuditSubTab | null;
  const activeSubTab: AuditSubTab =
    rawTab === 'tokens' || rawTab === 'control_plane' || rawTab === 'ops' ? rawTab : 'access';

  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    () => searchParams.get('project') || ''
  );
  const [hours, setHours] = useState<number>(168);
  const [channelFilter, setChannelFilter] = useState<'' | AccessAuditChannel>('');
  const [outcomeFilter, setOutcomeFilter] = useState<'' | AccessAuditOutcome>('');
  const [ipSearch, setIpSearch] = useState('');
  const [tokenFilter, setTokenFilter] = useState('');

  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Data per sub-tab
  const [overview, setOverview] = useState<AdminAuditOverviewResponse | null>(null);
  const [adminTokens, setAdminTokens] = useState<AdminUserApiTokenRecord[]>([]);
  const [cpLogs, setCpLogs] = useState<ControlPlaneAuditLogRecord[]>([]);
  const [cpActionFilter, setCpActionFilter] = useState('');
  const [opsHealth, setOpsHealth] = useState<Awaited<
    ReturnType<typeof consoleApi.getAdminOpsHealth>
  > | null>(null);
  const [checkingAlerts, setCheckingAlerts] = useState(false);

  // Sync ?project=... param changes
  useEffect(() => {
    const paramProj = searchParams.get('project') || '';
    if (paramProj !== selectedProjectId) {
      setSelectedProjectId(paramProj);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  const setSubTab = (tab: AuditSubTab) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (tab === 'access') next.delete('tab');
        else next.set('tab', tab);
        return next;
      },
      { replace: true }
    );
  };

  const handleProjectChange = (pid: string) => {
    setSelectedProjectId(pid);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (!pid) next.delete('project');
        else next.set('project', pid);
        return next;
      },
      { replace: true }
    );
  };

  const loadData = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setNotice(null);
    try {
      if (activeSubTab === 'access') {
        const res = await consoleApi.getAdminAuditOverview({
          projectId: selectedProjectId || undefined,
          hours,
          channel: channelFilter || undefined,
          outcome: outcomeFilter || undefined,
          ip: ipSearch.trim() || undefined,
          tokenId: tokenFilter || undefined,
          limit: 150,
        });
        setOverview(res);
      } else if (activeSubTab === 'tokens') {
        const res = await consoleApi.listAdminTokens(300);
        setAdminTokens(res.tokens);
      } else if (activeSubTab === 'control_plane') {
        const res = await consoleApi.listAdminControlPlaneAuditLogs(
          selectedProjectId || undefined,
          200
        );
        setCpLogs(res.logs);
      } else if (activeSubTab === 'ops') {
        const res = await consoleApi.getAdminOpsHealth();
        setOpsHealth(res);
      }
    } catch (err) {
      onAuthExpired?.(err);
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '加载审计数据失败',
      });
    } finally {
      setLoading(false);
    }
  }, [
    isAdmin,
    activeSubTab,
    selectedProjectId,
    hours,
    channelFilter,
    outcomeFilter,
    ipSearch,
    tokenFilter,
    onAuthExpired,
  ]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleAdminRevokeToken = async (tok: AdminUserApiTokenRecord) => {
    if (!window.confirm(`确认强制撤销 ${tok.user_name} 的令牌「${tok.name}」(${tok.prefix}...)?`)) {
      return;
    }
    try {
      await consoleApi.revokeToken(tok.id);
      setNotice({ kind: 'ok', text: `已强制撤销令牌「${tok.name}」` });
      await loadData();
    } catch (err) {
      onAuthExpired?.(err);
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '撤销令牌失败' });
    }
  };

  const handleCheckOpsAlerts = async () => {
    setCheckingAlerts(true);
    setNotice(null);
    try {
      const res = await consoleApi.triggerAdminOpsAlertsCheck();
      setNotice({
        kind: 'ok',
        text: `巡检完成：状态 ${res.status}，活跃告警 ${res.alert_count} 条，推送 ${res.dispatched.sent} 条，恢复 ${res.dispatched.resolved} 条。`,
      });
      await loadData();
    } catch (err) {
      onAuthExpired?.(err);
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '巡检失败' });
    } finally {
      setCheckingAlerts(false);
    }
  };

  if (!isAdmin) {
    return (
      <section className="g-card v-empty-panel" role="alert" data-testid="audit-forbidden">
        <Lock size={28} className="v-empty-panel-icon" />
        <div className="v-empty-panel-title">仅管理员（Admin）可访问审计中心</div>
        <p className="v-empty-panel-desc">
          当前账号角色为 <code className="geist-mono">{currentUser?.role ?? 'unknown'}</code>，访问 IP 审计、全员 MCP 令牌治理与控制面变更记录仅对管理员开放。
        </p>
      </section>
    );
  }

  const projectNameMap = new Map(projects.map((p) => [p.id, p.name]));
  const filteredCpLogs = cpActionFilter.trim()
    ? cpLogs.filter((l) => l.action.toLowerCase().includes(cpActionFilter.trim().toLowerCase()))
    : cpLogs;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">管理员审计中心</h1>
          <p className="v-page-subtitle">
            全平台项目请求 IP 审计、MCP 令牌治理与白名单拦截追踪、控制面敏感操作变更与系统运行健康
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

      {/* Sub-module Tabs */}
      <div className="g-segmented" role="tablist" aria-label="审计中心模块" style={{ alignSelf: 'flex-start' }}>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'access'}
          className={activeSubTab === 'access' ? 'active' : ''}
          data-testid="audit-subtab-access"
          onClick={() => setSubTab('access')}
        >
          <Globe size={13} /> 请求与 IP 审计
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'tokens'}
          className={activeSubTab === 'tokens' ? 'active' : ''}
          data-testid="audit-subtab-tokens"
          onClick={() => setSubTab('tokens')}
        >
          <KeyRound size={13} /> 全员 MCP 令牌治理
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'control_plane'}
          className={activeSubTab === 'control_plane' ? 'active' : ''}
          data-testid="audit-subtab-control-plane"
          onClick={() => setSubTab('control_plane')}
        >
          <ShieldCheck size={13} /> 控制面变更日志
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'ops'}
          className={activeSubTab === 'ops' ? 'active' : ''}
          data-testid="audit-subtab-ops"
          onClick={() => setSubTab('ops')}
        >
          <Server size={13} /> 系统运行健康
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

      {/* ==================== 1. Access & Request IP Audit ==================== */}
      {activeSubTab === 'access' && (
        <>
          <div className="v-admin-filter-bar">
            <select
              className="g-select"
              value={selectedProjectId}
              onChange={(e) => handleProjectChange(e.target.value)}
              aria-label="按项目筛选"
              data-testid="audit-project-select"
            >
              <option value="">全部项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.id})
                </option>
              ))}
            </select>

            <select
              className="g-select"
              value={hours}
              onChange={(e) => setHours(Number(e.target.value))}
              aria-label="时间范围"
            >
              <option value={24}>最近 24 小时</option>
              <option value={168}>最近 7 天</option>
              <option value={720}>最近 30 天</option>
              <option value={2160}>最近 90 天</option>
            </select>

            <select
              className="g-select"
              value={channelFilter}
              onChange={(e) => setChannelFilter(e.target.value as '' | AccessAuditChannel)}
              aria-label="按通道筛选"
            >
              <option value="">全部通道</option>
              <option value="mcp">MCP 调用</option>
              <option value="api">控制台 API</option>
              <option value="auth">登录与鉴权</option>
              <option value="admin">管理操作</option>
            </select>

            <select
              className="g-select"
              value={outcomeFilter}
              onChange={(e) => setOutcomeFilter(e.target.value as '' | AccessAuditOutcome)}
              aria-label="按结果筛选"
            >
              <option value="">全部结果</option>
              <option value="allowed">放行 (allowed)</option>
              <option value="denied">拦截拒绝 (denied)</option>
              <option value="error">服务异常 (error)</option>
            </select>

            <div className="v-search-wrap" style={{ minWidth: 180 }}>
              <Search size={13} />
              <input
                className="g-input geist-mono"
                placeholder="筛选来源 IP..."
                value={ipSearch}
                onChange={(e) => setIpSearch(e.target.value)}
                aria-label="筛选来源 IP"
              />
            </div>

            {(selectedProjectId || channelFilter || outcomeFilter || ipSearch || tokenFilter) && (
              <button
                type="button"
                className="g-btn g-btn-ghost g-btn-sm"
                onClick={() => {
                  handleProjectChange('');
                  setChannelFilter('');
                  setOutcomeFilter('');
                  setIpSearch('');
                  setTokenFilter('');
                }}
              >
                <X size={12} /> 清空筛选
              </button>
            )}
          </div>

          {overview && (
            <>
              <div className="v-admin-kpi-grid" data-testid="audit-kpi-strip">
                <div className="g-card v-admin-kpi-card">
                  <div className="v-admin-kpi-label">总请求数</div>
                  <div className="v-admin-kpi-value geist-mono">{overview.summary.total_requests}</div>
                  <div className="v-admin-kpi-hint">
                    MCP {overview.summary.mcp_requests} · API {overview.summary.api_requests} · 鉴权 {overview.summary.auth_requests}
                  </div>
                </div>
                <div className="g-card v-admin-kpi-card">
                  <div className="v-admin-kpi-label">活跃来源 IP 数</div>
                  <div className="v-admin-kpi-value geist-mono">{overview.summary.unique_ips}</div>
                  <div className="v-admin-kpi-hint">涉及 {overview.summary.unique_projects} 个项目</div>
                </div>
                <div className="g-card v-admin-kpi-card">
                  <div className="v-admin-kpi-label">拦截 / 拒绝次数</div>
                  <div
                    className="v-admin-kpi-value geist-mono"
                    style={{ color: overview.summary.denied_requests > 0 ? 'var(--ds-red-900)' : undefined }}
                  >
                    {overview.summary.denied_requests}
                  </div>
                  <div className="v-admin-kpi-hint">含 IP 白名单拒绝、越权与无效 Token</div>
                </div>
                <div className="g-card v-admin-kpi-card">
                  <div className="v-admin-kpi-label">活跃用户 / MCP 令牌</div>
                  <div className="v-admin-kpi-value geist-mono">
                    {overview.summary.unique_actors} / {overview.summary.unique_tokens}
                  </div>
                  <div className="v-admin-kpi-hint">独立调用身份与令牌数</div>
                </div>
              </div>

              {/* Top Requesting IPs Table ("哪些 IP 在请求本项目") */}
              <section className="g-card" style={{ overflow: 'hidden' }} data-testid="audit-by-ip-card">
                <div className="v-card-head">
                  <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Globe size={14} />
                    请求来源 IP 排行 ({overview.by_ip.length})
                    {selectedProjectId && (
                      <span className="g-badge g-badge-blue geist-mono">
                        {projectNameMap.get(selectedProjectId) ?? selectedProjectId}
                      </span>
                    )}
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                    点击任意 IP 可聚焦该 IP 的全部请求明细
                  </span>
                </div>
                {overview.by_ip.length === 0 ? (
                  <div className="v-empty">当前时间窗口内暂无请求 IP 记录。</div>
                ) : (
                  <div style={{ overflowX: 'auto' }}>
                    <table className="v-table">
                      <thead>
                        <tr>
                          <th>来源 IP</th>
                          <th style={{ textAlign: 'right' }}>总请求</th>
                          <th style={{ textAlign: 'right' }}>MCP 调用</th>
                          <th style={{ textAlign: 'right' }}>拒绝次数</th>
                          <th>访问项目</th>
                          <th>关联用户 / 令牌</th>
                          <th>最近活跃</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overview.by_ip.map((row) => (
                          <tr key={row.client_ip}>
                            <td>
                              <button
                                type="button"
                                className="g-btn g-btn-ghost g-btn-sm geist-mono"
                                style={{ padding: '2px 6px', fontWeight: 600 }}
                                onClick={() => setIpSearch(row.client_ip === 'unknown' ? '' : row.client_ip)}
                              >
                                {row.client_ip}
                              </button>
                            </td>
                            <td className="geist-mono" style={{ textAlign: 'right' }}>
                              {row.request_count}
                            </td>
                            <td className="geist-mono" style={{ textAlign: 'right' }}>
                              {row.mcp_count}
                            </td>
                            <td className="geist-mono" style={{ textAlign: 'right' }}>
                              {row.denied_count > 0 ? (
                                <span className="g-badge g-badge-red">{row.denied_count}</span>
                              ) : (
                                '0'
                              )}
                            </td>
                            <td>
                              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                                {row.projects.length === 0 ? (
                                  <span style={{ color: 'var(--ds-gray-700)', fontSize: 12 }}>—</span>
                                ) : (
                                  row.projects.slice(0, 4).map((pid) => (
                                    <button
                                      key={pid}
                                      type="button"
                                      className="g-badge g-badge-gray geist-mono"
                                      style={{ cursor: 'pointer', border: 0 }}
                                      onClick={() => handleProjectChange(pid)}
                                    >
                                      {projectNameMap.get(pid) ?? pid}
                                    </button>
                                  ))
                                )}
                                {row.projects.length > 4 && (
                                  <span className="g-badge g-badge-gray">+{row.projects.length - 4}</span>
                                )}
                              </div>
                            </td>
                            <td style={{ fontSize: 12 }}>
                              <div>{row.actors.join(', ') || '匿名 / 未鉴权'}</div>
                              {row.token_names.length > 0 && (
                                <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                                  Token: {row.token_names.join(', ')}
                                </div>
                              )}
                            </td>
                            <td className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                              {formatDateTime(row.last_seen_at)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* Project & Token Breakdown Grid */}
              {(overview.by_project.length > 0 || overview.by_token.length > 0) && (
                <div className="v-admin-two-col">
                  <section className="g-card" style={{ overflow: 'hidden' }}>
                    <div className="v-card-head">
                      <span className="v-card-title">按项目访问分布 ({overview.by_project.length})</span>
                    </div>
                    {overview.by_project.length === 0 ? (
                      <div className="v-empty">暂无项目维度记录。</div>
                    ) : (
                      <table className="v-table">
                        <thead>
                          <tr>
                            <th>项目</th>
                            <th style={{ textAlign: 'right' }}>请求</th>
                            <th style={{ textAlign: 'right' }}>MCP</th>
                            <th style={{ textAlign: 'right' }}>独立 IP</th>
                            <th style={{ textAlign: 'right' }}>拒绝</th>
                          </tr>
                        </thead>
                        <tbody>
                          {overview.by_project.map((p) => (
                            <tr key={p.project_id}>
                              <td>
                                <button
                                  type="button"
                                  className="g-btn g-btn-ghost g-btn-sm"
                                  style={{ padding: '2px 6px' }}
                                  onClick={() => handleProjectChange(p.project_id)}
                                >
                                  {p.project_name}
                                </button>
                              </td>
                              <td className="geist-mono" style={{ textAlign: 'right' }}>
                                {p.request_count}
                              </td>
                              <td className="geist-mono" style={{ textAlign: 'right' }}>
                                {p.mcp_count}
                              </td>
                              <td className="geist-mono" style={{ textAlign: 'right' }}>
                                {p.unique_ips}
                              </td>
                              <td className="geist-mono" style={{ textAlign: 'right' }}>
                                {p.denied_count > 0 ? (
                                  <span className="g-badge g-badge-red">{p.denied_count}</span>
                                ) : (
                                  '0'
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </section>

                  <section className="g-card" style={{ overflow: 'hidden' }}>
                    <div className="v-card-head">
                      <span className="v-card-title">活跃 MCP / API 令牌排行 ({overview.by_token.length})</span>
                    </div>
                    {overview.by_token.length === 0 ? (
                      <div className="v-empty">暂无令牌调用记录。</div>
                    ) : (
                      <table className="v-table">
                        <thead>
                          <tr>
                            <th>令牌 / 所属人</th>
                            <th style={{ textAlign: 'right' }}>调用</th>
                            <th style={{ textAlign: 'right' }}>来源 IP 数</th>
                            <th>最近 IP</th>
                          </tr>
                        </thead>
                        <tbody>
                          {overview.by_token.map((t) => (
                            <tr key={t.token_id}>
                              <td>
                                <button
                                  type="button"
                                  className="g-btn g-btn-ghost g-btn-sm"
                                  style={{ padding: '2px 6px' }}
                                  onClick={() => setTokenFilter(t.token_id)}
                                >
                                  {t.token_name}
                                </button>
                                <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-700)', paddingLeft: 6 }}>
                                  {t.actor_name} · {t.token_prefix}...
                                </div>
                              </td>
                              <td className="geist-mono" style={{ textAlign: 'right' }}>
                                {t.request_count}
                                {t.denied_count > 0 && (
                                  <span className="g-badge g-badge-red" style={{ marginLeft: 4 }}>
                                    拒 {t.denied_count}
                                  </span>
                                )}
                              </td>
                              <td className="geist-mono" style={{ textAlign: 'right' }}>
                                {t.unique_ips}
                              </td>
                              <td className="geist-mono" style={{ fontSize: 12 }}>
                                {t.last_seen_ip || '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </section>
                </div>
              )}

              {/* Detailed Access Audit Logs */}
              <section className="g-card" style={{ overflow: 'hidden' }} data-testid="audit-logs-card">
                <div className="v-card-head">
                  <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Activity size={14} /> 最近请求审计明细 ({overview.logs.length})
                  </span>
                </div>
                {overview.logs.length === 0 ? (
                  <div className="v-empty">暂无匹配的请求明细。</div>
                ) : (
                  <div style={{ overflowX: 'auto' }}>
                    <table className="v-table">
                      <thead>
                        <tr>
                          <th>时间</th>
                          <th>来源 IP</th>
                          <th>通道</th>
                          <th>动作 / 路由</th>
                          <th>项目</th>
                          <th>调用身份 / 令牌</th>
                          <th>结果</th>
                          <th style={{ textAlign: 'right' }}>耗时</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overview.logs.map((log) => (
                          <tr key={log.id}>
                            <td className="geist-mono" style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>
                              {formatDateTime(log.created_at)}
                            </td>
                            <td className="geist-mono" style={{ fontSize: 12, fontWeight: 500 }}>
                              {log.client_ip || '—'}
                            </td>
                            <td>
                              <span className={`g-badge ${channelBadgeClass(log.channel)} geist-mono`}>
                                {log.channel}
                              </span>
                            </td>
                            <td className="geist-mono" style={{ fontSize: 12 }}>
                              {log.action}
                            </td>
                            <td className="geist-mono" style={{ fontSize: 12 }}>
                              {log.project_id ? projectNameMap.get(log.project_id) ?? log.project_id : '—'}
                            </td>
                            <td style={{ fontSize: 12 }}>
                              <div>
                                {log.actor_name || log.actor_user_id || '未鉴权'}
                                {log.actor_role && (
                                  <span className="g-badge g-badge-gray geist-mono" style={{ marginLeft: 5 }}>
                                    {log.actor_role}
                                  </span>
                                )}
                              </div>
                              {log.token_name && (
                                <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                                  {log.token_name} ({log.token_prefix}...)
                                </div>
                              )}
                            </td>
                            <td>
                              <span className={`g-badge ${outcomeBadgeClass(log.outcome)} geist-mono`}>
                                {log.status_code} {log.outcome}
                              </span>
                              {log.deny_reason && (
                                <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-red-900)', marginTop: 2 }}>
                                  {log.deny_reason}
                                </div>
                              )}
                            </td>
                            <td className="geist-mono" style={{ textAlign: 'right', fontSize: 12 }}>
                              {log.duration_ms}ms
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}
        </>
      )}

      {/* ==================== 2. Global MCP / API Token Governance ==================== */}
      {activeSubTab === 'tokens' && (
        <section className="g-card" style={{ overflow: 'hidden' }} data-testid="audit-tokens-card">
          <div className="v-card-head">
            <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <KeyRound size={14} /> 全员 MCP / API 令牌治理 ({adminTokens.length})
            </span>
          </div>
          {loading ? (
            <div className="v-empty">正在加载令牌清单...</div>
          ) : adminTokens.length === 0 ? (
            <div className="v-empty">工作区暂未签发任何个人 API / MCP 令牌。</div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="v-table">
                <thead>
                  <tr>
                    <th>所属成员</th>
                    <th>令牌名称 / 前缀</th>
                    <th>权限</th>
                    <th>IP 白名单</th>
                    <th>项目范围</th>
                    <th>最近使用 / IP</th>
                    <th>状态 / 操作</th>
                  </tr>
                </thead>
                <tbody>
                  {adminTokens.map((t) => {
                    const ips = t.allowed_ips ?? [];
                    const projs = t.allowed_project_ids ?? [];
                    const expired = Boolean(t.expires_at && new Date(t.expires_at).getTime() <= Date.now());
                    return (
                      <tr key={t.id}>
                        <td>
                          <div style={{ fontWeight: 500 }}>{t.user_name}</div>
                          <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                            {t.user_role}{!t.user_enabled ? ' · 已禁用' : ''}
                          </div>
                        </td>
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
                            <span className="g-badge g-badge-amber">不限 IP</span>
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
                          {projs.length === 0 ? '全部可访问项目' : `仅限 ${projs.length} 个项目`}
                        </td>
                        <td className="geist-mono" style={{ fontSize: 11.5 }}>
                          <div>{t.last_used_at ? formatDateTime(t.last_used_at) : '尚未使用'}</div>
                          {t.last_used_ip && (
                            <div style={{ color: 'var(--ds-gray-700)' }}>IP: {t.last_used_ip}</div>
                          )}
                        </td>
                        <td>
                          {t.revoked_at ? (
                            <span className="g-badge g-badge-red">已撤销</span>
                          ) : expired ? (
                            <span className="g-badge g-badge-gray">已过期</span>
                          ) : (
                            <button
                              type="button"
                              className="g-btn g-btn-sm"
                              onClick={() => void handleAdminRevokeToken(t)}
                            >
                              强制撤销
                            </button>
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
      )}

      {/* ==================== 3. Control-Plane Change Audit ==================== */}
      {activeSubTab === 'control_plane' && (
        <section className="g-card" style={{ overflow: 'hidden' }} data-testid="audit-cp-card">
          <div className="v-card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
            <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <ShieldCheck size={14} /> 控制面敏感操作变更日志 ({filteredCpLogs.length})
            </span>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <select
                className="g-select"
                value={selectedProjectId}
                onChange={(e) => handleProjectChange(e.target.value)}
                aria-label="按项目筛选变更日志"
              >
                <option value="">全部范围（含工作区级）</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <input
                className="g-input geist-mono"
                style={{ width: 200 }}
                placeholder="筛选动作如 admin.user / token..."
                value={cpActionFilter}
                onChange={(e) => setCpActionFilter(e.target.value)}
              />
            </div>
          </div>
          {loading ? (
            <div className="v-empty">正在加载变更日志...</div>
          ) : filteredCpLogs.length === 0 ? (
            <div className="v-empty">暂无控制面变更记录。</div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="v-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>操作人</th>
                    <th>来源 IP</th>
                    <th>动作</th>
                    <th>项目 / 资源</th>
                    <th>详情</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredCpLogs.map((log) => {
                    const ip =
                      typeof log.detail_json?.client_ip === 'string' ? log.detail_json.client_ip : '';
                    const restDetail = { ...(log.detail_json ?? {}) };
                    delete restDetail.client_ip;
                    const detailStr =
                      Object.keys(restDetail).length > 0 ? JSON.stringify(restDetail) : '—';
                    return (
                      <tr key={log.id}>
                        <td className="geist-mono" style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>
                          {formatDateTime(log.created_at)}
                        </td>
                        <td>{log.actor_name || log.actor_user_id}</td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>
                          {ip || '—'}
                        </td>
                        <td className="geist-mono" style={{ fontSize: 12, fontWeight: 500 }}>
                          {log.action}
                        </td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>
                          {log.project_id ? `${projectNameMap.get(log.project_id) ?? log.project_id} / ` : ''}
                          {log.resource_type}
                          {log.resource_id ? `:${log.resource_id.slice(0, 20)}` : ''}
                        </td>
                        <td
                          className="geist-mono"
                          style={{
                            fontSize: 11.5,
                            color: 'var(--ds-gray-800)',
                            maxWidth: 320,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={detailStr}
                        >
                          {detailStr}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* ==================== 4. System Operational Health ==================== */}
      {activeSubTab === 'ops' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-testid="audit-ops-card">
          {opsHealth ? (
            <>
              <div className="v-admin-kpi-grid">
                <div className="g-card v-admin-kpi-card">
                  <div className="v-admin-kpi-label">系统总体状态</div>
                  <div className="v-admin-kpi-value geist-mono" style={{ textTransform: 'uppercase' }}>
                    {opsHealth.status}
                  </div>
                  <div className="v-admin-kpi-hint">
                    活跃运维告警 {opsHealth.alert_count} 条
                  </div>
                </div>
                <div className="g-card v-admin-kpi-card">
                  <div className="v-admin-kpi-label">运行内存 (RSS / Heap)</div>
                  <div className="v-admin-kpi-value geist-mono">
                    {Math.round((opsHealth.runtime.rssBytes ?? 0) / (1024 * 1024))} MB
                  </div>
                  <div className="v-admin-kpi-hint">
                    Heap {Math.round((opsHealth.runtime.heapUsedBytes ?? 0) / (1024 * 1024))} /{' '}
                    {Math.round((opsHealth.runtime.heapTotalBytes ?? 0) / (1024 * 1024))} MB
                  </div>
                </div>
                <div className="g-card v-admin-kpi-card">
                  <div className="v-admin-kpi-label">进程已运行</div>
                  <div className="v-admin-kpi-value geist-mono">
                    {Math.floor((opsHealth.runtime.uptimeSeconds ?? 0) / 3600)}h{' '}
                    {Math.floor(((opsHealth.runtime.uptimeSeconds ?? 0) % 3600) / 60)}m
                  </div>
                  <div className="v-admin-kpi-hint">
                    EventLoop P99: {(opsHealth.runtime.eventLoopLagP99Ms ?? 0).toFixed(1)}ms
                  </div>
                </div>
                <div className="g-card v-admin-kpi-card">
                  <div className="v-admin-kpi-label">飞书告警 Webhook</div>
                  <div className="v-admin-kpi-value" style={{ fontSize: 16 }}>
                    {opsHealth.webhook_configured ? '已配置' : '未配置'}
                  </div>
                  <button
                    type="button"
                    className="g-btn g-btn-sm"
                    style={{ marginTop: 6, alignSelf: 'flex-start' }}
                    disabled={checkingAlerts}
                    onClick={() => void handleCheckOpsAlerts()}
                  >
                    <ShieldAlert size={12} /> {checkingAlerts ? '巡检中...' : '立即巡检'}
                  </button>
                </div>
              </div>

              <section className="g-card" style={{ overflow: 'hidden' }}>
                <div className="v-card-head">
                  <span className="v-card-title">核心依赖组件探活</span>
                </div>
                <table className="v-table">
                  <thead>
                    <tr>
                      <th>组件</th>
                      <th>状态</th>
                      <th style={{ textAlign: 'right' }}>延迟</th>
                      <th>详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(opsHealth.dependencies).map(([name, dep]) => (
                      <tr key={name}>
                        <td className="geist-mono" style={{ fontWeight: 500 }}>
                          {name}
                        </td>
                        <td>
                          <span className={`g-badge ${dep.ok ? 'g-badge-green' : 'g-badge-red'}`}>
                            {dep.ok ? '健康' : '异常'}
                          </span>
                        </td>
                        <td className="geist-mono" style={{ textAlign: 'right' }}>
                          {dep.latency_ms !== undefined ? `${dep.latency_ms}ms` : '—'}
                        </td>
                        <td className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                          {dep.error || 'OK'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>

              {opsHealth.alerts.length > 0 && (
                <section className="g-card" style={{ overflow: 'hidden' }}>
                  <div className="v-card-head">
                    <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <AlertTriangle size={14} /> 活跃运维告警 ({opsHealth.alerts.length})
                    </span>
                  </div>
                  <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {opsHealth.alerts.map((al) => (
                      <div
                        key={al.fingerprint}
                        className={`v-callout ${al.severity === 'critical' ? 'v-callout-error' : ''}`}
                      >
                        <div>
                          <strong>
                            [{al.severity.toUpperCase()}] {al.title}
                          </strong>
                          <div style={{ fontSize: 12.5, marginTop: 2 }}>{al.message}</div>
                          {al.hint && (
                            <div style={{ fontSize: 12, marginTop: 2, color: 'var(--ds-gray-800)' }}>
                              建议：{al.hint}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          ) : (
            <section className="g-card">
              <div className="v-empty">{loading ? '正在获取系统健康状态...' : '暂无健康数据'}</div>
            </section>
          )}
        </div>
      )}
    </div>
  );
};

export default AdminAuditView;
