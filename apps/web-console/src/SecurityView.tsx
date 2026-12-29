import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, NavLink, useNavigate } from 'react-router';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  Globe,
  KeyRound,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  AdminAuditOverviewResponse,
  BuiltinSecurityRuleTemplate,
  ControlPlaneAuditLogRecord,
  CspSuggestionResult,
  ProjectConfig,
  ProjectSecurityConfig,
  SecurityAgentInvestigationRecord,
  SecurityAgentVerdict,
  SecurityAutomationClustersReport,
  SecurityEnforcementLogRecord,
  SecurityIncidentDetail,
  SecurityIncidentListResult,
  SecurityIncidentStatus,
  SecurityPolicyEntityType,
  SecurityPolicyListEntry,
  SecurityPolicyListType,
  SecurityPostureReport,
  SecurityRiskRuleRecord,
  SecuritySeverity,
  SecurityTrustTier,
} from '@prooftrace/protocol';
import { consoleApi } from './api';
import { formatDateTime, formatDuration } from './format';
import { TOOL_DISPLAY_LABELS } from './ToolTracePanel';
import {
  buildAdminAuditPath,
  buildProjectSecurityIncidentDetailPath,
  buildProjectSecurityIncidentsPath,
  buildProjectSessionDetailPath,
  SECURITY_ROUTE_TABS,
  type SecurityMode,
} from './routes';
import './security.css';

interface SecurityViewProps {
  project: ProjectConfig;
  mode: SecurityMode;
  incidentFingerprint: string | null;
  isGlobalAdmin?: boolean;
  onAuthExpired: (err: unknown) => void;
}

const SEVERITY_LABEL: Record<SecuritySeverity, string> = {
  critical: '严重',
  high: '高危',
  medium: '中危',
  low: '低危',
};

const TRUST_LABEL: Record<SecurityTrustTier, string> = {
  server_verified: '服务端可信',
  edge_observed: '边缘观测',
  client_advisory: '端侧线索',
};

const STATUS_LABEL: Record<SecurityIncidentStatus, string> = {
  open: '待处理',
  investigating: '排查中',
  confirmed: '已确认威胁',
  false_positive: '误报',
  mitigated: '已缓解',
};

const CATEGORY_LABEL: Record<string, string> = {
  supply_chain: '前端供应链 / 注入',
  xss_csp: 'CSP / XSS 违例',
  phishing_clickjack: '钓鱼反代 / 点击劫持',
  data_exfil: '敏感数据外泄',
  bot_automation: '自动化 / Bot',
  auth_account: '认证与账号安全',
  api_abuse: 'API 枚举 / 滥用',
  ingest_abuse: '采集防刷',
};

const AGENT_VERDICT_META: Record<SecurityAgentVerdict, { label: string; badgeClass: string }> = {
  malicious_automation: { label: '恶意自动化 / 黑产', badgeClass: 'v-sec-pill v-sec-verdict-malicious' },
  grey_scraping: { label: '灰产采集 / 爬虫', badgeClass: 'v-sec-pill v-sec-verdict-grey' },
  benign_bot: { label: '正常探针 / 爬虫', badgeClass: 'v-sec-pill v-sec-verdict-benign' },
  product_bug: { label: '产品 / 代码异常', badgeClass: 'v-sec-pill v-sec-verdict-bug' },
  inconclusive: { label: '待进一步确认', badgeClass: 'v-sec-pill v-sec-verdict-inconclusive' },
};

const TRIGGER_SOURCE_LABEL: Record<string, string> = {
  manual: '手动触发',
  auto_scheduler: '自动巡检',
  external_mcp: '外部 MCP Agent',
};

function resolveClusterRiskBadge(inv: SecurityAgentInvestigationRecord | null | undefined): {
  label: string;
  badgeClass: string;
  muted: boolean;
} {
  if (!inv || inv.status !== 'completed') {
    return {
      label: '待研判',
      badgeClass: 'v-sec-pill v-sec-verdict-pending',
      muted: false,
    };
  }
  switch (inv.verdict) {
    case 'malicious_automation':
      return inv.confidence >= 85
        ? { label: '严重 · 恶意自动化', badgeClass: 'v-sec-pill v-sec-badge-critical', muted: false }
        : { label: '高危 · 恶意自动化', badgeClass: 'v-sec-pill v-sec-badge-high', muted: false };
    case 'grey_scraping':
      return { label: '中危 · 灰产采集', badgeClass: 'v-sec-pill v-sec-verdict-grey', muted: false };
    case 'product_bug':
      return { label: '非安全风险 · 产品异常', badgeClass: 'v-sec-pill v-sec-verdict-bug', muted: true };
    case 'benign_bot':
      return { label: '低危 · 已排除（正常探针）', badgeClass: 'v-sec-pill v-sec-verdict-benign', muted: true };
    case 'inconclusive':
    default:
      return { label: '待人工确认', badgeClass: 'v-sec-pill v-sec-verdict-inconclusive', muted: false };
  }
}

function getVerdictPriority(inv: SecurityAgentInvestigationRecord | null | undefined): number {
  if (!inv || inv.status !== 'completed') return 2;
  if (inv.verdict === 'malicious_automation') return 4;
  if (inv.verdict === 'grey_scraping') return 3;
  if (inv.verdict === 'inconclusive') return 2;
  if (inv.verdict === 'product_bug') return 1;
  return 0;
}

function severityBadgeClass(sev: SecuritySeverity): string {
  return `v-sec-pill v-sec-badge-${sev}`;
}

function splitDomainLines(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

export const SecurityView: React.FC<SecurityViewProps> = ({
  project,
  mode,
  incidentFingerprint,
  isGlobalAdmin = false,
  onAuthExpired,
}) => {
  const navigate = useNavigate();
  const canEdit =
    !project.effective_role || ['owner', 'admin', 'editor'].includes(project.effective_role);
  const isOwnerOrAdmin =
    !project.effective_role || ['owner', 'admin'].includes(project.effective_role);

  const [hours, setHours] = useState<number>(24 * 7);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [loading, setLoading] = useState(false);

  // Posture state
  const [posture, setPosture] = useState<SecurityPostureReport | null>(null);
  const [automationReport, setAutomationReport] =
    useState<SecurityAutomationClustersReport | null>(null);
  const [investigatingClusterIds, setInvestigatingClusterIds] = useState<Record<string, boolean>>({});
  const [cspSuggestion, setCspSuggestion] = useState<CspSuggestionResult | null>(null);
  const [showCsp, setShowCsp] = useState(false);

  // Incidents list & detail state
  const [incidentStatus, setIncidentStatus] = useState<SecurityIncidentStatus | 'all'>('open');
  const [incidentSeverity, setIncidentSeverity] = useState<SecuritySeverity | ''>('');
  const [incidentTrust, setIncidentTrust] = useState<SecurityTrustTier | ''>('');
  const [incidentQuery, setIncidentQuery] = useState('');
  const [incidentsRes, setIncidentsRes] = useState<SecurityIncidentListResult | null>(null);
  const [incidentDetail, setIncidentDetail] = useState<SecurityIncidentDetail | null>(null);

  // Policies state
  const [secConfig, setSecConfig] = useState<ProjectSecurityConfig | null>(null);
  const [allowedHostsText, setAllowedHostsText] = useState('');
  const [allowedScriptsText, setAllowedScriptsText] = useState('');
  const [allowedConnectsText, setAllowedConnectsText] = useState('');
  const [sensitiveRoutesText, setSensitiveRoutesText] = useState('');
  const [soarWebhook, setSoarWebhook] = useState('');
  const [newSecretKey, setNewSecretKey] = useState<string | null>(null);
  const [rules, setRules] = useState<SecurityRiskRuleRecord[]>([]);
  const [templates, setTemplates] = useState<BuiltinSecurityRuleTemplate[]>([]);
  const [policyLists, setPolicyLists] = useState<SecurityPolicyListEntry[]>([]);
  const [listType, setListType] = useState<SecurityPolicyListType>('challenge');
  const [listEntityType, setListEntityType] = useState<SecurityPolicyEntityType>('ip_hash');
  const [listEntityValue, setListEntityValue] = useState('');
  const [listReason, setListReason] = useState('');

  // Audit state
  const [enforcements, setEnforcements] = useState<SecurityEnforcementLogRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<ControlPlaneAuditLogRecord[]>([]);
  const [projectAccessAudit, setProjectAccessAudit] = useState<AdminAuditOverviewResponse | null>(
    null
  );

  const hydrateConfigForm = useCallback((cfg: ProjectSecurityConfig) => {
    setSecConfig(cfg);
    setAllowedHostsText(cfg.allowed_hosts.join('\n'));
    setAllowedScriptsText(cfg.allowed_script_domains.join('\n'));
    setAllowedConnectsText(cfg.allowed_connect_domains.join('\n'));
    setSensitiveRoutesText(cfg.sensitive_routes.join('\n'));
    setSoarWebhook(cfg.soar_webhook_url || '');
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      if (mode === 'posture') {
        const [p, cfgRes, autoRes] = await Promise.all([
          consoleApi.getSecurityPosture(project.id, hours),
          consoleApi.getSecurityConfig(project.id),
          consoleApi.getSecurityAutomationClusters(project.id, hours).catch(() => null),
        ]);
        setPosture(p);
        setAutomationReport(autoRes);
        hydrateConfigForm(cfgRes.config);
      } else if (mode === 'incidents') {
        if (incidentFingerprint) {
          const detail = await consoleApi.getSecurityIncidentDetail(
            project.id,
            incidentFingerprint,
            hours
          );
          setIncidentDetail(detail);
        } else {
          const list = await consoleApi.listSecurityIncidents({
            projectId: project.id,
            hours,
            status: incidentStatus,
            severity: incidentSeverity || undefined,
            trustTier: incidentTrust || undefined,
            q: incidentQuery.trim() || undefined,
            sort: 'max_risk_score',
          });
          setIncidentsRes(list);
          setIncidentDetail(null);
        }
      } else if (mode === 'policies') {
        const [cfgRes, rulesRes, listsRes] = await Promise.all([
          consoleApi.getSecurityConfig(project.id),
          consoleApi.listSecurityRiskRules(project.id),
          consoleApi.listSecurityPolicyList(project.id),
        ]);
        hydrateConfigForm(cfgRes.config);
        setRules(rulesRes.rules);
        setTemplates(rulesRes.builtin_templates);
        setPolicyLists(listsRes.entries);
      } else if (mode === 'audit') {
        const enfRes = await consoleApi.listSecurityEnforcementLogs(project.id, 100);
        setEnforcements(enfRes.logs);
        if (isOwnerOrAdmin) {
          const audRes = await consoleApi.listControlPlaneAuditLogs(project.id, 100);
          setAuditLogs(audRes.logs);
        } else {
          setAuditLogs([]);
        }
        if (isGlobalAdmin) {
          const accRes = await consoleApi
            .getAdminAuditOverview({ projectId: project.id, hours: 168, limit: 20 })
            .catch(() => null);
          setProjectAccessAudit(accRes);
        } else {
          setProjectAccessAudit(null);
        }
      }
    } catch (err) {
      onAuthExpired(err);
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '加载安全数据失败' });
    } finally {
      setLoading(false);
    }
  }, [
    mode,
    project.id,
    hours,
    incidentFingerprint,
    incidentStatus,
    incidentSeverity,
    incidentTrust,
    incidentQuery,
    hydrateConfigForm,
    onAuthExpired,
    isOwnerOrAdmin,
    isGlobalAdmin,
  ]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleAllowObservedHost = async (host: string) => {
    if (!canEdit || !secConfig) return;
    try {
      const nextScripts = Array.from(new Set([...secConfig.allowed_script_domains, host]));
      const nextConnects = Array.from(new Set([...secConfig.allowed_connect_domains, host]));
      const res = await consoleApi.updateSecurityConfig(project.id, {
        allowed_script_domains: nextScripts,
        allowed_connect_domains: nextConnects,
      });
      hydrateConfigForm(res.config);
      setNotice({ kind: 'ok', text: `已将域名 ${host} 纳管至脚本与外联合法基线。` });
      await loadData();
    } catch (err) {
      onAuthExpired(err);
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '保存失败' });
    }
  };

  const handleLoadCspSuggestion = async () => {
    try {
      const res = await consoleApi.getSecurityCspSuggestion(project.id);
      setCspSuggestion(res);
      setShowCsp(true);
    } catch (err) {
      onAuthExpired(err);
    }
  };

  const handleInvestigateCluster = async (clusterId: string, force = false) => {
    if (!canEdit) return;
    setInvestigatingClusterIds((prev) => ({ ...prev, [clusterId]: true }));
    setNotice(null);
    try {
      const res = await consoleApi.investigateSecurityAutomationCluster(project.id, clusterId, {
        force,
        hours,
      });
      setAutomationReport((prev) => {
        if (!prev) return prev;
        const nextClusters = prev.clusters
          .map((cls) =>
            cls.cluster_id === clusterId
              ? {
                  ...cls,
                  severity:
                    res.investigation.status === 'completed'
                      ? res.investigation.verdict === 'malicious_automation'
                        ? res.investigation.confidence >= 85
                          ? ('critical' as const)
                          : ('high' as const)
                        : res.investigation.verdict === 'grey_scraping' ||
                            res.investigation.verdict === 'inconclusive'
                          ? ('medium' as const)
                          : ('low' as const)
                      : cls.severity,
                  latest_investigation: res.investigation,
                }
              : cls
          )
          .sort((a, b) => {
            const pDiff =
              getVerdictPriority(b.latest_investigation) -
              getVerdictPriority(a.latest_investigation);
            if (pDiff !== 0) return pDiff;
            return b.session_count - a.session_count || b.anomaly_score - a.anomaly_score;
          });
        const activeSessions = nextClusters.reduce((sum, cls) => {
          const v = cls.latest_investigation;
          if (v && v.status === 'completed' && (v.verdict === 'benign_bot' || v.verdict === 'product_bug')) {
            return sum;
          }
          return sum + cls.session_count;
        }, 0);
        return {
          ...prev,
          total_suspect_sessions: Math.min(prev.total_suspect_sessions, activeSessions),
          agent_status: res.agent_status ?? prev.agent_status,
          clusters: nextClusters,
        };
      });
      if (res.investigation.status === 'failed') {
        setNotice({
          kind: 'err',
          text: `Agent 研判失败：${res.investigation.error_message || '未知错误'}`,
        });
      } else {
        setNotice({
          kind: 'ok',
          text: res.cached
            ? `已复用 24h 内缓存的 Agent 研判结论（${res.investigation.threat_label}）。`
            : `Agent 已完成取证研判：${res.investigation.threat_label}（置信度 ${res.investigation.confidence}%）。`,
        });
      }
    } catch (err) {
      onAuthExpired(err);
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '触发 Agent 研判失败',
      });
    } finally {
      setInvestigatingClusterIds((prev) => {
        const next = { ...prev };
        delete next[clusterId];
        return next;
      });
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!secConfig || !canEdit) return;
    try {
      const res = await consoleApi.updateSecurityConfig(project.id, {
        enabled: secConfig.enabled,
        collect_csp: secConfig.collect_csp,
        collect_dom_tamper: secConfig.collect_dom_tamper,
        collect_sri: secConfig.collect_sri,
        collect_phishing: secConfig.collect_phishing,
        collect_exfil: secConfig.collect_exfil,
        collect_bot_signals: secConfig.collect_bot_signals,
        replay_on_security: secConfig.replay_on_security,
        replay_min_severity: secConfig.replay_min_severity,
        allowed_hosts: splitDomainLines(allowedHostsText),
        allowed_script_domains: splitDomainLines(allowedScriptsText),
        allowed_connect_domains: splitDomainLines(allowedConnectsText),
        sensitive_routes: splitDomainLines(sensitiveRoutesText),
        ...(isOwnerOrAdmin
          ? {
              soar_webhook_url: soarWebhook.trim(),
              risk_thresholds: secConfig.risk_thresholds,
            }
          : {}),
      });
      hydrateConfigForm(res.config);
      setNotice({ kind: 'ok', text: '安全采集与风控基线配置已保存并生效。' });
    } catch (err) {
      onAuthExpired(err);
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '保存配置失败' });
    }
  };

  const handleRotateSecretKey = async () => {
    if (!isOwnerOrAdmin) return;
    try {
      const res = await consoleApi.rotateSecuritySecretKey(project.id);
      setNewSecretKey(res.secret_key);
      hydrateConfigForm(res.config);
      setNotice({ kind: 'ok', text: '服务端密钥 sk_* 已生成，请立即复制保存（仅展示本次）。' });
    } catch (err) {
      onAuthExpired(err);
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '生成密钥失败' });
    }
  };

  const handleInstallTemplate = async (tpl: BuiltinSecurityRuleTemplate) => {
    if (!canEdit) return;
    try {
      await consoleApi.createSecurityRiskRule(project.id, {
        name: tpl.name,
        rule_type: tpl.rule_type,
        enabled: true,
        mode: 'dry_run',
        window_seconds: tpl.window_seconds,
        threshold_count: tpl.threshold_count,
        distinct_threshold: tpl.distinct_threshold,
        score_weight: tpl.score_weight,
        action: tpl.action,
        cooldown_minutes: tpl.cooldown_minutes,
        ...(tpl.filter_json ? { filter_json: tpl.filter_json } : {}),
      });
      setNotice({ kind: 'ok', text: `已以灰度观察模式（dry_run）启用规则「${tpl.name}」。` });
      await loadData();
    } catch (err) {
      onAuthExpired(err);
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '创建规则失败' });
    }
  };

  const handleToggleRuleMode = async (rule: SecurityRiskRuleRecord) => {
    const nextMode = rule.mode === 'dry_run' ? 'enforce' : 'dry_run';
    if (nextMode === 'enforce' && !isOwnerOrAdmin) {
      setNotice({ kind: 'err', text: '仅项目 Owner / 管理员可将风控规则切换为正式拦截（enforce）模式。' });
      return;
    }
    try {
      await consoleApi.updateSecurityRiskRule(project.id, rule.id, { mode: nextMode });
      setNotice({
        kind: 'ok',
        text: `规则「${rule.name}」已切换为 ${nextMode === 'enforce' ? '正式生效 (enforce)' : '灰度观察 (dry_run)'}。`,
      });
      await loadData();
    } catch (err) {
      onAuthExpired(err);
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '切换失败' });
    }
  };

  const handleToggleRuleEnabled = async (rule: SecurityRiskRuleRecord) => {
    try {
      await consoleApi.updateSecurityRiskRule(project.id, rule.id, { enabled: !rule.enabled });
      await loadData();
    } catch (err) {
      onAuthExpired(err);
    }
  };

  const handleDeleteRule = async (ruleId: string) => {
    if (!isOwnerOrAdmin) return;
    try {
      await consoleApi.deleteSecurityRiskRule(project.id, ruleId);
      await loadData();
    } catch (err) {
      onAuthExpired(err);
    }
  };

  const handleAddPolicyEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isOwnerOrAdmin || !listEntityValue.trim()) return;
    try {
      await consoleApi.addSecurityPolicyEntry(project.id, {
        list_type: listType,
        entity_type: listEntityType,
        entity_value: listEntityValue.trim(),
        reason: listReason.trim(),
      });
      setListEntityValue('');
      setListReason('');
      setNotice({ kind: 'ok', text: '策略名单条目已添加。' });
      await loadData();
    } catch (err) {
      onAuthExpired(err);
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '添加失败' });
    }
  };

  const handleQuickAddList = async (
    entityType: SecurityPolicyEntityType,
    entityValue: string,
    targetList: SecurityPolicyListType,
    reason: string
  ) => {
    if (!isOwnerOrAdmin || !entityValue) return;
    try {
      await consoleApi.addSecurityPolicyEntry(project.id, {
        list_type: targetList,
        entity_type: entityType,
        entity_value: entityValue,
        reason,
      });
      setNotice({ kind: 'ok', text: `已将 ${entityType}:${entityValue} 加入 ${targetList} 名单。` });
    } catch (err) {
      onAuthExpired(err);
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '操作失败' });
    }
  };

  const handleUpdateIncidentStatus = async (fp: string, status: SecurityIncidentStatus) => {
    if (!canEdit) return;
    try {
      await consoleApi.updateSecurityIncident(project.id, fp, { status });
      setNotice({ kind: 'ok', text: `安全事件状态已更新为「${STATUS_LABEL[status]}」。` });
      await loadData();
    } catch (err) {
      onAuthExpired(err);
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '更新状态失败' });
    }
  };

  const installedRuleTypes = useMemo(() => new Set(rules.map((r) => r.rule_type)), [rules]);

  return (
    <div className="v-security" data-testid="security-view">
      <div className="v-analysis-head">
        <h1 className="v-page-title">安全风控</h1>
        <nav className="g-segmented" aria-label="安全风控视图">
          {SECURITY_ROUTE_TABS.map((item) => {
            const Icon =
              item.mode === 'posture'
                ? ShieldCheck
                : item.mode === 'incidents'
                  ? ShieldAlert
                  : item.mode === 'policies'
                    ? Sliders
                    : Activity;
            const isTabActive = mode === item.mode;
            return (
              <NavLink
                key={item.mode}
                to={item.buildPath(project.id)}
                className={() => (isTabActive ? 'active' : '')}
              >
                <Icon size={14} />
                {item.label}
              </NavLink>
            );
          })}
        </nav>
      </div>

      {notice && (
        <div
          className={`v-banner ${notice.kind === 'err' ? 'v-banner-err' : 'v-banner-ok'}`}
          role="status"
        >
          <span>{notice.text}</span>
          <button
            type="button"
            className="g-btn g-btn-sm"
            onClick={() => setNotice(null)}
          >
            关闭
          </button>
        </div>
      )}

      {(mode === 'posture' || mode === 'incidents') && (
        <div className="v-sec-toolbar">
          <div className="g-segmented" role="group" aria-label="安全时间范围">
            {[
              { label: '24h', val: 24 },
              { label: '7d', val: 24 * 7 },
              { label: '30d', val: 24 * 30 },
            ].map((opt) => (
              <button
                key={opt.val}
                type="button"
                className={hours === opt.val ? 'active' : ''}
                onClick={() => setHours(opt.val)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="g-btn g-btn-sm"
            disabled={loading}
            onClick={() => void loadData()}
          >
            <RefreshCw size={13} />
            刷新
          </button>
        </div>
      )}

      {/* ==================== 1. 安全态势 ==================== */}
      {mode === 'posture' && (
        <>
          <div className="v-sec-kpi-grid" data-testid="security-posture-kpis">
            <div className="g-card v-kpi-cell">
              <div className="v-kpi-label">安全信号总量</div>
              <div className="v-kpi-value">{posture?.total_events ?? 0}</div>
              <div className="v-kpi-sub">近 {Math.round(hours / 24)} 天捕获</div>
            </div>
            <div className="g-card v-kpi-cell">
              <div className="v-kpi-label">严重 / 高危信号</div>
              <div className="v-kpi-value">
                {(posture?.critical_count ?? 0) + (posture?.high_count ?? 0)}
              </div>
              <div className="v-kpi-sub">
                严重 {posture?.critical_count ?? 0} · 高危 {posture?.high_count ?? 0}
              </div>
            </div>
            <div className="g-card v-kpi-cell">
              <div className="v-kpi-label">风控拦截 / 挑战</div>
              <div className="v-kpi-value">
                {(posture?.blocked_count ?? 0) + (posture?.challenged_count ?? 0)}
              </div>
              <div className="v-kpi-sub">
                拦截 {posture?.blocked_count ?? 0} · 挑战/二次验证 {posture?.challenged_count ?? 0}
              </div>
            </div>
            <div className="g-card v-kpi-cell">
              <div className="v-kpi-label">关联风险源</div>
              <div className="v-kpi-value">{posture?.unique_ip_hashes ?? 0}</div>
              <div className="v-kpi-sub">
                脱敏 IP 哈希 · 涉及 {posture?.unique_actors ?? 0} 个账号/访客
              </div>
            </div>
          </div>

          <section className="g-card" data-testid="security-automation-clusters">
            <div className="v-sec-card-head">
              <div className="v-sec-card-title">
                <Bot size={15} />
                自动化 / Browser-Use 异常聚类与 Agent 研判
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {automationReport?.agent_status && (
                  <span
                    className={
                      automationReport.agent_status.configured
                        ? 'v-sec-pill v-sec-verdict-benign'
                        : 'v-sec-pill v-sec-badge-low'
                    }
                  >
                    <Sparkles size={11} />
                    {automationReport.agent_status.configured
                      ? `Agent 已就绪 (${automationReport.agent_status.model})`
                      : '未配置内置模型（可配 GEMINI_API_KEY 或经 MCP 写回）'}
                  </span>
                )}
                <span style={{ fontSize: 12, color: 'var(--ds-gray-700)' }}>
                  {(() => {
                    if (!automationReport || automationReport.clusters.length === 0) {
                      return '全站无预设规则聚类监测中';
                    }
                    let threats = 0;
                    let pending = 0;
                    let excluded = 0;
                    for (const cls of automationReport.clusters) {
                      const v = cls.latest_investigation;
                      if (!v || v.status !== 'completed' || v.verdict === 'inconclusive') {
                        pending += 1;
                      } else if (v.verdict === 'malicious_automation' || v.verdict === 'grey_scraping') {
                        threats += 1;
                      } else {
                        excluded += 1;
                      }
                    }
                    const parts: string[] = [];
                    if (threats > 0) parts.push(`确认威胁 ${threats}`);
                    if (pending > 0) parts.push(`待研判 ${pending}`);
                    if (excluded > 0) parts.push(`已排除 ${excluded}`);
                    if (automationReport.total_suspect_sessions > 0) {
                      parts.push(`待处理会话 ${automationReport.total_suspect_sessions}`);
                    }
                    return parts.join(' · ');
                  })()}
                </span>
              </div>
            </div>
            <div className="v-sec-card-body">
              {!automationReport || automationReport.clusters.length === 0 ? (
                <div className="v-empty">
                  近 {Math.max(1, Math.round(hours / 24))} 天暂未检测到全站低熵克隆写操作簇、AI Browser-Use 覆盖层或自动化交互信号簇
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  {automationReport.clusters.map((cls) => {
                    const inv = cls.latest_investigation ?? null;
                    const isRunning = Boolean(investigatingClusterIds[cls.cluster_id]);
                    const verdictMeta = inv ? AGENT_VERDICT_META[inv.verdict] : null;
                    const headerBadge = resolveClusterRiskBadge(inv);
                    return (
                      <div
                        key={cls.cluster_id}
                        data-testid={`cluster-card-${cls.cluster_id}`}
                        style={{
                          border: '1px solid var(--ds-gray-200)',
                          borderRadius: 8,
                          padding: 12,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 10,
                          opacity: headerBadge.muted ? 0.78 : 1,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span
                              className={headerBadge.badgeClass}
                              data-testid={`cluster-badge-${cls.cluster_id}`}
                            >
                              {headerBadge.label}
                            </span>
                            <strong style={{ fontSize: 13 }}>{cls.cluster_label}</strong>
                            <span
                              className="v-sec-pill"
                              title="底层统计学行为机械度 / 偏离同页正常基线的程度（非 Agent 恶意评分）"
                            >
                              机械偏离度 {cls.anomaly_score}
                            </span>
                            <span className="v-sec-pill geist-mono">{cls.browser_os}</span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 12, color: 'var(--ds-gray-700)' }}>
                              {cls.session_count} 会话 · {cls.unique_anons} 独立访客 · 最近{' '}
                              {formatDateTime(cls.last_seen_at)}
                            </span>
                            {canEdit && (
                              <button
                                type="button"
                                className="g-btn g-btn-sm"
                                data-testid={`investigate-cluster-${cls.cluster_id}`}
                                disabled={isRunning}
                                onClick={() =>
                                  void handleInvestigateCluster(
                                    cls.cluster_id,
                                    Boolean(inv && inv.status === 'completed')
                                  )
                                }
                              >
                                <Sparkles size={12} />
                                {isRunning
                                  ? 'Agent 取证中…'
                                  : inv && inv.status === 'completed'
                                    ? '重新研判'
                                    : 'Agent 深度研判'}
                              </button>
                            )}
                          </div>
                        </div>

                        <div style={{ fontSize: 13, lineHeight: 1.5 }}>{cls.objective_summary}</div>

                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 12 }}>
                          <span className="v-sec-pill geist-mono">入口 {cls.entry_path}</span>
                          {cls.target_api_route && (
                            <span className="v-sec-pill geist-mono">目标 {cls.target_api_route}</span>
                          )}
                          <span className="v-sec-pill">
                            单页直达 {Math.round(cls.single_page_ratio * 100)}%
                          </span>
                          {cls.identify_rate !== null && (
                            <span className="v-sec-pill">
                              实名/登录率 {Math.round(cls.identify_rate * 100)}%
                            </span>
                          )}
                          {cls.p50_post_action_exit_s !== null && (
                            <span className="v-sec-pill">
                              触发后离页 P50: {cls.p50_post_action_exit_s}s
                            </span>
                          )}
                          {cls.som_overlay_sessions > 0 && (
                            <span className="v-sec-pill v-sec-badge-high">
                              SoM 覆盖层 {cls.som_overlay_sessions} 会话
                            </span>
                          )}
                          {cls.avg_kinematics_score !== null && (
                            <span className="v-sec-pill">
                              运动学异常分 {cls.avg_kinematics_score}
                            </span>
                          )}
                          {cls.co_occurring_error && (
                            <span className="v-sec-pill geist-mono">
                              共生报错 {cls.co_occurring_error}
                            </span>
                          )}
                        </div>

                        {cls.baseline_comparison && cls.baseline_comparison.peer_sessions > 0 && (
                          <div
                            style={{
                              fontSize: 12,
                              color: 'var(--ds-gray-700)',
                              display: 'flex',
                              flexWrap: 'wrap',
                              gap: 8,
                              alignItems: 'center',
                            }}
                          >
                            <strong>同入口对照基线：</strong>
                            <span>{cls.baseline_comparison.peer_sessions} 个非异常会话</span>
                            <span>
                              单页率 {Math.round(cls.baseline_comparison.peer_single_page_ratio * 100)}%
                            </span>
                            <span>
                              实名率 {Math.round(cls.baseline_comparison.peer_identify_rate * 100)}%
                            </span>
                            {cls.baseline_comparison.peer_p50_exit_s !== null && (
                              <span>离页 P50 {cls.baseline_comparison.peer_p50_exit_s}s</span>
                            )}
                            <span>
                              报错率 {Math.round(cls.baseline_comparison.peer_error_rate * 100)}%
                            </span>
                          </div>
                        )}

                        {inv && inv.status === 'completed' && verdictMeta && (
                          <div
                            className="v-sec-agent-panel"
                            data-testid={`agent-verdict-${cls.cluster_id}`}
                          >
                            <div
                              style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 8,
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                <span className={verdictMeta.badgeClass}>{verdictMeta.label}</span>
                                <strong style={{ fontSize: 13 }}>{inv.threat_label}</strong>
                                <span className="v-sec-pill">Agent 置信度 {inv.confidence}%</span>
                                {inv.model_name && (
                                  <span className="v-sec-pill geist-mono">{inv.model_name}</span>
                                )}
                              </div>
                              <span style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                                {TRIGGER_SOURCE_LABEL[inv.trigger_source] ?? inv.trigger_source} ·{' '}
                                {formatDateTime(inv.updated_at)}
                              </span>
                            </div>

                            <div style={{ fontSize: 13, lineHeight: 1.55 }}>
                              <strong>行为还原：</strong>
                              {inv.what_script_is_doing}
                            </div>

                            {inv.evidence_chain.length > 0 && (
                              <div style={{ fontSize: 12, lineHeight: 1.5 }}>
                                <strong>取证证据链：</strong>
                                <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                                  {inv.evidence_chain.map((item, idx) => (
                                    <li key={idx}>{item}</li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {inv.ruled_out_hypotheses.length > 0 && (
                              <div
                                style={{
                                  fontSize: 12,
                                  lineHeight: 1.5,
                                  color: 'var(--ds-gray-800)',
                                }}
                              >
                                <strong>已排除误判假设：</strong>
                                {inv.ruled_out_hypotheses.join('；')}
                              </div>
                            )}

                            {inv.recommended_actions.length > 0 && (
                              <div style={{ fontSize: 12, lineHeight: 1.5 }}>
                                <strong>Agent 治理建议：</strong>
                                <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                                  {inv.recommended_actions.map((act, idx) => (
                                    <li key={idx}>{act}</li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {inv.tool_trace.length > 0 && (
                              <details className="v-sec-trace" data-testid={`sec-tool-trace-${cls.cluster_id}`}>
                                <summary className="v-sec-trace-summary">
                                  <ChevronRight size={13} className="v-sec-trace-chevron" />
                                  <span>
                                    取证工具调用记录（{inv.tool_trace.length} 步
                                    {inv.prompt_tokens > 0
                                      ? ` · ${(inv.prompt_tokens + inv.completion_tokens).toLocaleString()} tokens`
                                      : ''}
                                    ）
                                  </span>
                                </summary>
                                <div className="v-sec-trace-list">
                                  {inv.tool_trace.map((step, idx) => {
                                    const label = TOOL_DISPLAY_LABELS[step.tool] ?? step.tool;
                                    return (
                                      <div key={idx} className="v-sec-trace-step">
                                        <div className="v-sec-trace-step-head">
                                          <span className="v-sec-trace-step-name">
                                            <strong>{label}</strong>
                                            {label !== step.tool && (
                                              <code className="geist-mono">{step.tool}</code>
                                            )}
                                          </span>
                                          <span className="geist-mono">
                                            {step.ok ? 'OK' : 'ERR'} · {formatDuration(step.duration_ms)}
                                          </span>
                                        </div>
                                        <div className="geist-mono v-sec-trace-step-detail">
                                          {step.args_summary} → {step.result_summary}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </details>
                            )}
                          </div>
                        )}

                        {inv && inv.status === 'failed' && (
                          <div
                            className="v-sec-agent-panel"
                            style={{ fontSize: 12, color: 'var(--ds-red-900, #e5484d)' }}
                          >
                            上次 Agent 研判未完成：{inv.error_message || '模型调用失败'}
                          </div>
                        )}

                        {!inv && (
                          <div style={{ fontSize: 12, color: 'var(--ds-gray-700)' }}>
                            底层聚类仅展示客观遥测事实，不做硬编码定性。点击右上角「Agent 深度研判」由模型调取会话回放与基线数据完成取证定性。
                          </div>
                        )}

                        {cls.sample_session_ids.length > 0 && (
                          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                            <span style={{ fontSize: 12, color: 'var(--ds-gray-700)' }}>
                              代表回放样本：
                            </span>
                            {cls.sample_session_ids.slice(0, 4).map((sid) => (
                              <Link
                                key={sid}
                                to={buildProjectSessionDetailPath(project.id, sid)}
                                className="g-btn g-btn-sm geist-mono"
                              >
                                <Play size={11} />
                                {sid.slice(0, 12)}…
                              </Link>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          <section className="g-card">
            <div className="v-sec-card-head">
              <div className="v-sec-card-title">
                <Shield size={15} />
                观测到的第三方脚本 / 外联域名基线
              </div>
              <button
                type="button"
                className="g-btn g-btn-sm"
                onClick={() => void handleLoadCspSuggestion()}
              >
                <FileCode2 size={13} />
                生成建议 CSP Header
              </button>
            </div>
            <div className="v-sec-card-body">
              {showCsp && cspSuggestion && (
                <div style={{ marginBottom: 14 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                    推荐灰度观察头（先使用 Report-Only 验证零阻断）
                  </div>
                  <div className="v-sec-code-block">{cspSuggestion.report_only_header}</div>
                </div>
              )}

              {!posture || posture.observed_hosts.length === 0 ? (
                <div className="v-empty">暂无观测到的第三方域名违例或可疑外联记录</div>
              ) : (
                <div className="v-table-scroll">
                  <table className="g-table">
                    <thead>
                      <tr>
                        <th>目标域名</th>
                        <th>触发通道</th>
                        <th>状态</th>
                        <th>次数</th>
                        <th>影响用户 / 会话</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {posture.observed_hosts.map((h) => (
                        <tr key={h.host}>
                          <td className="geist-mono">{h.host}</td>
                          <td>{h.channels.join(', ')}</td>
                          <td>
                            <span
                              className={
                                h.is_allowed ? 'v-sec-pill v-sec-badge-low' : 'v-sec-pill v-sec-badge-high'
                              }
                            >
                              {h.is_allowed ? '已纳管基线' : '未知域名'}
                            </span>
                          </td>
                          <td>{h.occurrences}</td>
                          <td>
                            {h.affected_actors} 人 / {h.affected_sessions} 会话
                          </td>
                          <td>
                            {!h.is_allowed && canEdit ? (
                              <button
                                type="button"
                                className="g-btn g-btn-sm"
                                onClick={() => void handleAllowObservedHost(h.host)}
                              >
                                <Check size={12} />
                                一键纳管基线
                              </button>
                            ) : (
                              <span style={{ fontSize: 12, color: 'var(--ds-gray-700)' }}>—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>

          <div className="v-sec-two-col">
            <section className="g-card">
              <div className="v-sec-card-head">
                <div className="v-sec-card-title">
                  <AlertTriangle size={15} />
                  威胁类别分布
                </div>
              </div>
              <div className="v-sec-card-body">
                {!posture || posture.by_category.length === 0 ? (
                  <div className="v-empty">暂无安全事件分类数据</div>
                ) : (
                  <table className="g-table">
                    <thead>
                      <tr>
                        <th>威胁类别</th>
                        <th>总量</th>
                        <th>高危/严重</th>
                        <th>影响账号</th>
                      </tr>
                    </thead>
                    <tbody>
                      {posture.by_category.map((row) => (
                        <tr key={row.category}>
                          <td>{CATEGORY_LABEL[row.category] ?? row.category}</td>
                          <td>{row.count}</td>
                          <td>{row.high_or_critical}</td>
                          <td>{row.affected_actors}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>

            <section className="g-card">
              <div className="v-sec-card-head">
                <div className="v-sec-card-title">
                  <Lock size={15} />
                  高风险来源（脱敏 IP 哈希 & 账号）
                </div>
              </div>
              <div className="v-sec-card-body">
                {!posture ||
                (posture.top_risky_ips.length === 0 && posture.top_risky_actors.length === 0) ? (
                  <div className="v-empty">暂无高风险实体</div>
                ) : (
                  <table className="g-table">
                    <thead>
                      <tr>
                        <th>实体</th>
                        <th>最高风险分</th>
                        <th>事件数</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...posture.top_risky_ips.slice(0, 5), ...posture.top_risky_actors.slice(0, 5)].map(
                        (e) => (
                          <tr key={`${e.entity_type}:${e.entity_id}`}>
                            <td className="geist-mono">
                              <span className="v-sec-pill v-sec-badge-low" style={{ marginRight: 6 }}>
                                {e.entity_type === 'ip_hash' ? 'IP哈希' : '账号'}
                              </span>
                              {e.entity_id.slice(0, 20)}
                            </td>
                            <td>
                              <span
                                className={severityBadgeClass(
                                  e.max_risk_score >= 80
                                    ? 'critical'
                                    : e.max_risk_score >= 60
                                      ? 'high'
                                      : e.max_risk_score >= 30
                                        ? 'medium'
                                        : 'low'
                                )}
                              >
                                {e.max_risk_score}
                              </span>
                            </td>
                            <td>{e.occurrences}</td>
                            <td>
                              {isOwnerOrAdmin ? (
                                <button
                                  type="button"
                                  className="g-btn g-btn-sm"
                                  onClick={() =>
                                    void handleQuickAddList(
                                      e.entity_type === 'ip_hash' ? 'ip_hash' : 'actor_id',
                                      e.entity_id,
                                      'challenge',
                                      `高风险实体快速处置 (score ${e.max_risk_score})`
                                    )
                                  }
                                >
                                  加挑战名单
                                </button>
                              ) : (
                                '—'
                              )}
                            </td>
                          </tr>
                        )
                      )}
                    </tbody>
                  </table>
                )}
              </div>
            </section>
          </div>
        </>
      )}

      {/* ==================== 2. 事件分诊（列表 / 详情） ==================== */}
      {mode === 'incidents' && !incidentFingerprint && (
        <section className="g-card">
          <div className="v-sec-card-head">
            <div className="v-sec-filters">
              <select
                className="g-input"
                aria-label="事件状态筛选"
                value={incidentStatus}
                onChange={(e) => setIncidentStatus(e.target.value as SecurityIncidentStatus | 'all')}
              >
                <option value="open">待处置 ({incidentsRes?.counts_by_status.open ?? 0})</option>
                <option value="confirmed">已确认威胁 ({incidentsRes?.counts_by_status.confirmed ?? 0})</option>
                <option value="false_positive">误报 ({incidentsRes?.counts_by_status.false_positive ?? 0})</option>
                <option value="mitigated">已缓解 ({incidentsRes?.counts_by_status.mitigated ?? 0})</option>
                <option value="all">全部状态</option>
              </select>
              <select
                className="g-input"
                aria-label="严重级别筛选"
                value={incidentSeverity}
                onChange={(e) => setIncidentSeverity(e.target.value as SecuritySeverity | '')}
              >
                <option value="">全部级别</option>
                <option value="critical">严重</option>
                <option value="high">高危</option>
                <option value="medium">中危</option>
                <option value="low">低危</option>
              </select>
              <select
                className="g-input"
                aria-label="可信分级筛选"
                value={incidentTrust}
                onChange={(e) => setIncidentTrust(e.target.value as SecurityTrustTier | '')}
              >
                <option value="">全部可信度</option>
                <option value="server_verified">服务端可信</option>
                <option value="edge_observed">边缘观测</option>
                <option value="client_advisory">端侧线索</option>
              </select>
              <input
                type="search"
                className="g-input"
                placeholder="搜索指纹 / 域名 / 路由..."
                value={incidentQuery}
                onChange={(e) => setIncidentQuery(e.target.value)}
              />
            </div>
          </div>
          <div className="v-sec-card-body">
            {!incidentsRes || incidentsRes.items.length === 0 ? (
              <div className="v-empty">当前筛选条件下暂无安全事件</div>
            ) : (
              <div className="v-table-scroll">
                <table className="g-table" data-testid="security-incidents-table">
                  <thead>
                    <tr>
                      <th>安全事件</th>
                      <th>级别 / 风险分</th>
                      <th>可信度</th>
                      <th>触发次数</th>
                      <th>影响账号 / IP</th>
                      <th>状态</th>
                      <th>最近出现</th>
                    </tr>
                  </thead>
                  <tbody>
                    {incidentsRes.items.map((item) => (
                      <tr
                        key={item.fingerprint}
                        style={{ cursor: 'pointer' }}
                        onClick={() =>
                          navigate(buildProjectSecurityIncidentDetailPath(project.id, item.fingerprint))
                        }
                      >
                        <td>
                          <div style={{ fontWeight: 500 }}>{item.title}</div>
                          <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                            {CATEGORY_LABEL[item.category] ?? item.category} · {item.fingerprint}
                            {item.target_host ? ` · ${item.target_host}` : ''}
                          </div>
                        </td>
                        <td>
                          <span className={severityBadgeClass(item.severity)}>
                            {SEVERITY_LABEL[item.severity]} · {item.max_risk_score}
                          </span>
                        </td>
                        <td>
                          <span className="v-sec-pill v-sec-badge-low">{TRUST_LABEL[item.trust_tier]}</span>
                        </td>
                        <td>{item.occurrences}</td>
                        <td>
                          {item.affected_actors} 人 / {item.unique_ip_hashes} IP
                        </td>
                        <td>{STATUS_LABEL[item.status]}</td>
                        <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                          {formatDateTime(item.last_seen_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {mode === 'incidents' && incidentFingerprint && (
        <section className="g-card" data-testid="security-incident-detail">
          <div className="v-sec-card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Link
                to={buildProjectSecurityIncidentsPath(project.id)}
                className="g-btn g-btn-sm"
              >
                <ArrowLeft size={13} />
                返回事件列表
              </Link>
              <span style={{ fontWeight: 600 }}>
                {incidentDetail?.incident.title ?? incidentFingerprint}
              </span>
            </div>
            {canEdit && incidentDetail && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {(['confirmed', 'mitigated', 'false_positive'] as SecurityIncidentStatus[]).map(
                  (st) => (
                    <button
                      key={st}
                      type="button"
                      className={`g-btn g-btn-sm ${incidentDetail.incident.status === st ? 'g-btn-primary' : ''}`}
                      onClick={() => void handleUpdateIncidentStatus(incidentFingerprint, st)}
                    >
                      标为{STATUS_LABEL[st]}
                    </button>
                  )
                )}
              </div>
            )}
          </div>
          <div className="v-sec-card-body">
            {!incidentDetail ? (
              <div className="v-empty">正在加载安全事件详情...</div>
            ) : (
              <>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
                  <span className={severityBadgeClass(incidentDetail.incident.severity)}>
                    {SEVERITY_LABEL[incidentDetail.incident.severity]} · 风险分{' '}
                    {incidentDetail.incident.max_risk_score}
                  </span>
                  <span className="v-sec-pill v-sec-badge-low">
                    可信等级：{TRUST_LABEL[incidentDetail.incident.trust_tier]}
                  </span>
                  <span className="v-sec-pill v-sec-badge-low">
                    触发 {incidentDetail.incident.occurrences} 次 · 影响{' '}
                    {incidentDetail.incident.affected_actors} 人 /{' '}
                    {incidentDetail.incident.unique_ip_hashes} 个脱敏 IP
                  </span>
                </div>

                <h3 style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
                  取证样本与视觉回放联动
                </h3>
                {incidentDetail.samples.length === 0 ? (
                  <div className="v-empty">暂无样本事件</div>
                ) : (
                  <div className="v-table-scroll">
                    <table className="g-table">
                      <thead>
                        <tr>
                          <th>发生时间</th>
                          <th>账号 / 访客</th>
                          <th>脱敏 IP / 地区</th>
                          <th>目标域 / 路由</th>
                          <th>处置动作</th>
                          <th>视觉取证回放</th>
                        </tr>
                      </thead>
                      <tbody>
                        {incidentDetail.samples.map((s) => (
                          <tr key={s.event_id}>
                            <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                              {formatDateTime(s.event_time)}
                            </td>
                            <td className="geist-mono">{s.resolved_actor_id.slice(0, 20)}</td>
                            <td className="geist-mono" style={{ fontSize: 12 }}>
                              {s.ip_hash ? s.ip_hash.slice(0, 12) : '—'} ({s.country || 'LOCAL'})
                            </td>
                            <td className="geist-mono" style={{ fontSize: 12 }}>
                              {s.target_host || s.api_route || s.url_path}
                            </td>
                            <td>
                              <span className="v-sec-pill v-sec-badge-low">
                                {s.action} ({s.risk_score})
                              </span>
                            </td>
                            <td>
                              {s.has_replay ? (
                                <Link
                                  className="g-btn g-btn-sm g-btn-primary"
                                  to={buildProjectSessionDetailPath(project.id, s.session_id, {
                                    tabId: s.tab_id,
                                    eventId: s.event_id,
                                    offsetMs: s.seek_replay_offset_ms,
                                  })}
                                >
                                  <Play size={12} />
                                  回放现场 (-2s)
                                </Link>
                              ) : (
                                <Link
                                  className="g-btn g-btn-sm"
                                  to={buildProjectSessionDetailPath(project.id, s.session_id)}
                                >
                                  查看会话
                                </Link>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      )}

      {/* ==================== 3. 风控策略与名单 ==================== */}
      {mode === 'policies' && secConfig && (
        <>
          <section className="g-card">
            <div className="v-sec-card-head">
              <div className="v-sec-card-title">
                <KeyRound size={15} />
                服务端高可信上报与实时风控密钥（sk_*）
              </div>
              {isOwnerOrAdmin && (
                <button
                  type="button"
                  className="g-btn g-btn-sm g-btn-primary"
                  onClick={() => void handleRotateSecretKey()}
                >
                  {secConfig.has_server_secret_key ? '轮换 sk_* 密钥' : '生成 sk_* 密钥'}
                </button>
              )}
            </div>
            <div className="v-sec-card-body">
              <div style={{ fontSize: 13, color: 'var(--ds-gray-800)', marginBottom: 10 }}>
                仅用于后端服务或 `@prooftrace/sdk-nextjs/server` 发送 `server_verified` 高可信安全事件与调用
                `POST /v1/risk/evaluate` 实时裁决，严禁暴露到浏览器前端代码。
              </div>
              <div style={{ fontSize: 13 }}>
                当前状态：
                {secConfig.has_server_secret_key ? (
                  <code className="geist-mono">{secConfig.server_secret_key_prefix}</code>
                ) : (
                  <span>尚未签发</span>
                )}
              </div>
              {newSecretKey && (
                <div className="v-sec-secret-box" style={{ marginTop: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>
                    新生成的服务端密钥（仅显示这一次，请立即保存至环境变量 PROOFTRACE_SECRET_KEY）
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <code className="v-sec-code-block" style={{ flex: 1 }}>
                      {newSecretKey}
                    </code>
                    <button
                      type="button"
                      className="g-btn g-btn-sm"
                      onClick={() => void navigator.clipboard?.writeText(newSecretKey)}
                    >
                      <Copy size={12} />
                      复制
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>

          <section className="g-card">
            <div className="v-sec-card-head">
              <div className="v-sec-card-title">
                <Sliders size={15} />
                前端安全采集、视觉取证触发与域名基线
              </div>
            </div>
            <form className="v-sec-card-body" onSubmit={(e) => void handleSaveConfig(e)}>
              <div className="v-sec-toggles" style={{ marginBottom: 14 }}>
                {(
                  [
                    ['enabled', '启用安全采集与风控'],
                    ['collect_csp', 'CSP 违例采集'],
                    ['collect_dom_tamper', '脚本/DOM 注入监测'],
                    ['collect_sri', 'SRI 完整性校验失败'],
                    ['collect_phishing', '钓鱼域名 / 点击劫持检测'],
                    ['collect_exfil', '敏感页外联 / 复制突发'],
                    ['collect_bot_signals', '自动化 / Bot 特征'],
                    ['replay_on_security', '高危安全事件触发 60s 录屏留证'],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="v-sec-toggle-item">
                    <input
                      type="checkbox"
                      checked={Boolean(secConfig[key])}
                      disabled={!canEdit}
                      onChange={(e) =>
                        setSecConfig({ ...secConfig, [key]: e.target.checked })
                      }
                    />
                    {label}
                  </label>
                ))}
              </div>

              <div className="v-sec-form-grid">
                <div className="v-sec-field">
                  <label>合法站点宿主域名（allowed_hosts，反钓鱼代理，每行一个）</label>
                  <textarea
                    className="g-input"
                    rows={3}
                    disabled={!canEdit}
                    placeholder="app.example.com&#10;*.example.com"
                    value={allowedHostsText}
                    onChange={(e) => setAllowedHostsText(e.target.value)}
                  />
                </div>
                <div className="v-sec-field">
                  <label>合法第三方脚本/CDN 域名（allowed_script_domains）</label>
                  <textarea
                    className="g-input"
                    rows={3}
                    disabled={!canEdit}
                    placeholder="cdn.example.com&#10;*.cloudflareinsights.com"
                    value={allowedScriptsText}
                    onChange={(e) => setAllowedScriptsText(e.target.value)}
                  />
                </div>
                <div className="v-sec-field">
                  <label>合法外联 API 域名（allowed_connect_domains）</label>
                  <textarea
                    className="g-input"
                    rows={3}
                    disabled={!canEdit}
                    placeholder="api.example.com"
                    value={allowedConnectsText}
                    onChange={(e) => setAllowedConnectsText(e.target.value)}
                  />
                </div>
                <div className="v-sec-field">
                  <label>敏感页面路由前缀（sensitive_routes）</label>
                  <textarea
                    className="g-input"
                    rows={3}
                    disabled={!canEdit}
                    value={sensitiveRoutesText}
                    onChange={(e) => setSensitiveRoutesText(e.target.value)}
                  />
                </div>
                {isOwnerOrAdmin && (
                  <div className="v-sec-field" style={{ gridColumn: '1 / -1' }}>
                    <label>SOAR / WAF 联动处置 Webhook（仅 Owner/Admin 可改）</label>
                    <input
                      type="url"
                      className="g-input"
                      placeholder="https://soar.internal/hooks/prooftrace-risk"
                      value={soarWebhook}
                      onChange={(e) => setSoarWebhook(e.target.value)}
                    />
                  </div>
                )}
              </div>

              {canEdit && (
                <div style={{ marginTop: 14, display: 'flex', justifyContent: 'flex-end' }}>
                  <button type="submit" className="g-btn g-btn-primary">
                    保存安全配置
                  </button>
                </div>
              )}
            </form>
          </section>

          <section className="g-card">
            <div className="v-sec-card-head">
              <div className="v-sec-card-title">
                <ShieldAlert size={15} />
                实时风控规则（支持 dry_run 灰度验证 → enforce 生效）
              </div>
            </div>
            <div className="v-sec-card-body">
              {rules.length > 0 && (
                <div className="v-table-scroll" style={{ marginBottom: 16 }}>
                  <table className="g-table">
                    <thead>
                      <tr>
                        <th>规则名称</th>
                        <th>类型</th>
                        <th>阈值 / 窗口</th>
                        <th>风险加分 / 动作</th>
                        <th>模式</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rules.map((r) => (
                        <tr key={r.id}>
                          <td style={{ fontWeight: 500 }}>{r.name}</td>
                          <td className="geist-mono" style={{ fontSize: 12 }}>
                            {r.rule_type}
                          </td>
                          <td>
                            ≥ {r.threshold_count} 次（独立源 ≥ {r.distinct_threshold}） / {r.window_seconds}s
                          </td>
                          <td>
                            +{r.score_weight} → <code>{r.action}</code>
                          </td>
                          <td>
                            <span
                              className={
                                r.mode === 'enforce'
                                  ? 'v-sec-pill v-sec-badge-critical'
                                  : 'v-sec-pill v-sec-badge-medium'
                              }
                            >
                              {r.mode === 'enforce' ? '正式生效' : '灰度观察'}
                            </span>
                          </td>
                          <td style={{ display: 'flex', gap: 6 }}>
                            {canEdit && (
                              <>
                                <button
                                  type="button"
                                  className="g-btn g-btn-sm"
                                  onClick={() => void handleToggleRuleEnabled(r)}
                                >
                                  {r.enabled ? '暂停' : '启用'}
                                </button>
                                <button
                                  type="button"
                                  className="g-btn g-btn-sm"
                                  onClick={() => void handleToggleRuleMode(r)}
                                >
                                  切为 {r.mode === 'dry_run' ? 'enforce' : 'dry_run'}
                                </button>
                              </>
                            )}
                            {isOwnerOrAdmin && (
                              <button
                                type="button"
                                className="g-btn g-btn-sm"
                                aria-label="删除规则"
                                onClick={() => void handleDeleteRule(r.id)}
                              >
                                <Trash2 size={12} />
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>
                内置 8 大网络安全风控模板（一键以灰度观察模式启用）
              </div>
              <div className="v-sec-template-grid">
                {templates.map((tpl) => {
                  const installed = installedRuleTypes.has(tpl.rule_type);
                  return (
                    <div key={tpl.template_id} className="v-sec-template-card">
                      <div className="v-sec-template-card-head">
                        <strong style={{ fontSize: 13 }}>{tpl.name}</strong>
                        <button
                          type="button"
                          className="g-btn g-btn-sm"
                          disabled={!canEdit || installed}
                          onClick={() => void handleInstallTemplate(tpl)}
                        >
                          <Plus size={12} />
                          {installed ? '已添加' : '灰度启用'}
                        </button>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                        {tpl.description}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          <section className="g-card">
            <div className="v-sec-card-head">
              <div className="v-sec-card-title">
                <Lock size={15} />
                动态黑白灰名单（allow / watch / challenge / block）
              </div>
            </div>
            <div className="v-sec-card-body">
              {isOwnerOrAdmin && (
                <form
                  onSubmit={(e) => void handleAddPolicyEntry(e)}
                  style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}
                >
                  <select
                    className="g-input"
                    value={listType}
                    onChange={(e) => setListType(e.target.value as SecurityPolicyListType)}
                  >
                    <option value="block">block (拦截)</option>
                    <option value="challenge">challenge (人机挑战)</option>
                    <option value="watch">watch (重点观察+录屏)</option>
                    <option value="allow">allow (白名单放行)</option>
                  </select>
                  <select
                    className="g-input"
                    value={listEntityType}
                    onChange={(e) => setListEntityType(e.target.value as SecurityPolicyEntityType)}
                  >
                    <option value="ip_hash">脱敏 IP 哈希</option>
                    <option value="ip_prefix">IP 网段 (/24)</option>
                    <option value="asn">ASN</option>
                    <option value="actor_id">账号 ID</option>
                    <option value="domain">域名</option>
                  </select>
                  <input
                    className="g-input"
                    placeholder="实体值..."
                    value={listEntityValue}
                    onChange={(e) => setListEntityValue(e.target.value)}
                  />
                  <input
                    className="g-input"
                    placeholder="备注原因..."
                    value={listReason}
                    onChange={(e) => setListReason(e.target.value)}
                  />
                  <button type="submit" className="g-btn g-btn-primary">
                    添加条目
                  </button>
                </form>
              )}

              {policyLists.length === 0 ? (
                <div className="v-empty">暂无策略名单条目</div>
              ) : (
                <table className="g-table">
                  <thead>
                    <tr>
                      <th>名单类型</th>
                      <th>实体类型</th>
                      <th>实体值</th>
                      <th>原因</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {policyLists.map((entry) => (
                      <tr key={entry.id}>
                        <td>
                          <span
                            className={severityBadgeClass(
                              entry.list_type === 'block'
                                ? 'critical'
                                : entry.list_type === 'challenge'
                                  ? 'high'
                                  : entry.list_type === 'watch'
                                    ? 'medium'
                                    : 'low'
                            )}
                          >
                            {entry.list_type}
                          </span>
                        </td>
                        <td>{entry.entity_type}</td>
                        <td className="geist-mono">{entry.entity_value}</td>
                        <td>{entry.reason || '—'}</td>
                        <td>
                          {isOwnerOrAdmin && (
                            <button
                              type="button"
                              className="g-btn g-btn-sm"
                              onClick={() =>
                                void consoleApi
                                  .deleteSecurityPolicyEntry(project.id, entry.id)
                                  .then(() => loadData())
                              }
                            >
                              移除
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
        </>
      )}

      {/* ==================== 4. 审计与处置日志 ==================== */}
      {mode === 'audit' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {isGlobalAdmin && (
            <section className="g-card" data-testid="project-ip-audit-preview">
              <div className="v-sec-card-head" style={{ justifyContent: 'space-between' }}>
                <div className="v-sec-card-title">
                  <Globe size={15} />
                  本项目访问来源 IP 与 MCP 审计（近 7 天 · 仅管理员可见）
                </div>
                <Link
                  to={buildAdminAuditPath({ projectId: project.id })}
                  className="g-btn g-btn-sm"
                >
                  打开完整审计中心 <ArrowUpRight size={12} />
                </Link>
              </div>
              <div className="v-sec-card-body">
                {!projectAccessAudit || projectAccessAudit.by_ip.length === 0 ? (
                  <div className="v-empty">近 7 天暂无该项目的 API / MCP 访问 IP 记录。</div>
                ) : (
                  <div className="v-table-scroll">
                    <table className="g-table">
                      <thead>
                        <tr>
                          <th>来源 IP</th>
                          <th style={{ textAlign: 'right' }}>总请求</th>
                          <th style={{ textAlign: 'right' }}>MCP 调用</th>
                          <th style={{ textAlign: 'right' }}>拦截拒绝</th>
                          <th>关联用户 / 令牌</th>
                          <th>最近活跃</th>
                        </tr>
                      </thead>
                      <tbody>
                        {projectAccessAudit.by_ip.slice(0, 10).map((row) => (
                          <tr key={row.client_ip}>
                            <td className="geist-mono" style={{ fontWeight: 500 }}>
                              {row.client_ip}
                            </td>
                            <td className="geist-mono" style={{ textAlign: 'right' }}>
                              {row.request_count}
                            </td>
                            <td className="geist-mono" style={{ textAlign: 'right' }}>
                              {row.mcp_count}
                            </td>
                            <td className="geist-mono" style={{ textAlign: 'right' }}>
                              {row.denied_count}
                            </td>
                            <td style={{ fontSize: 12 }}>
                              {row.actors.join(', ') || '匿名'}
                              {row.token_names.length > 0 ? ` (${row.token_names.join(', ')})` : ''}
                            </td>
                            <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                              {formatDateTime(row.last_seen_at)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>
          )}

          <div className="v-sec-two-col">
          <section className="g-card">
            <div className="v-sec-card-head">
              <div className="v-sec-card-title">
                <ShieldAlert size={15} />
                风控裁决与处置日志
              </div>
            </div>
            <div className="v-sec-card-body">
              {enforcements.length === 0 ? (
                <div className="v-empty">暂无风控处置记录</div>
              ) : (
                <div className="v-table-scroll">
                  <table className="g-table">
                    <thead>
                      <tr>
                        <th>时间</th>
                        <th>规则 / 动作</th>
                        <th>风险分</th>
                        <th>原因</th>
                      </tr>
                    </thead>
                    <tbody>
                      {enforcements.map((log) => (
                        <tr key={log.id}>
                          <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                            {formatDateTime(log.created_at)}
                          </td>
                          <td>
                            <span className="v-sec-pill v-sec-badge-medium">
                              {log.action}
                              {log.dry_run ? ' (dry_run)' : ''}
                            </span>
                            <div className="geist-mono" style={{ fontSize: 11 }}>
                              {log.rule_type}
                            </div>
                          </td>
                          <td>{log.risk_score}</td>
                          <td style={{ fontSize: 12 }}>{log.reasons.join('；') || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>

          <section className="g-card">
            <div className="v-sec-card-head">
              <div className="v-sec-card-title">
                <Activity size={15} />
                控制面敏感操作审计日志
              </div>
            </div>
            <div className="v-sec-card-body">
              {!isOwnerOrAdmin ? (
                <div className="v-empty">控制面敏感操作审计日志仅限项目 Owner / 管理员查看</div>
              ) : auditLogs.length === 0 ? (
                <div className="v-empty">暂无控制面审计日志</div>
              ) : (
                <div className="v-table-scroll">
                  <table className="g-table">
                    <thead>
                      <tr>
                        <th>时间</th>
                        <th>操作人</th>
                        <th>动作</th>
                        <th>资源</th>
                      </tr>
                    </thead>
                    <tbody>
                      {auditLogs.map((log) => (
                        <tr key={log.id}>
                          <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                            {formatDateTime(log.created_at)}
                          </td>
                          <td>{log.actor_name || log.actor_user_id}</td>
                          <td className="geist-mono" style={{ fontSize: 12 }}>
                            {log.action}
                          </td>
                          <td className="geist-mono" style={{ fontSize: 12 }}>
                            {log.resource_type}
                            {log.resource_id ? `:${log.resource_id.slice(0, 20)}` : ''}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        </div>
        </div>
      )}
    </div>
  );
};

export default SecurityView;
