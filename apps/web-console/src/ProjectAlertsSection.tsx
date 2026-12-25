import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  BellRing,
  Check,
  Clock,
  Gauge,
  Link2,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  Trash2,
  Webhook,
  X,
} from 'lucide-react';
import {
  isValidWebhookUrl,
  type ProjectAlertChannel,
  type ProjectAlertEventRecord,
  type ProjectAlertRuleInput,
  type ProjectAlertRuleRecord,
  type ProjectAlertRuleType,
  type ProjectConfig,
} from '@prooftrace/protocol';
import { consoleApi } from './api';
import { formatDateTime } from './format';
import './project-alerts.css';

interface AlertRuleTypeMeta {
  type: ProjectAlertRuleType;
  label: string;
  shortLabel: string;
  description: string;
  badgeClass: string;
  dotClass: string;
  namePlaceholder: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  defaults: {
    windowMinutes: number;
    cooldownMinutes: number;
    thresholdCount: number;
    thresholdRatePct: number;
    thresholdLatencyMs: number;
  };
}

export const ALERT_RULE_TYPE_LIST: AlertRuleTypeMeta[] = [
  {
    type: 'error_spike',
    label: '高频报错激增',
    shortLabel: '报错激增',
    description: '窗口内活跃错误总次数达到阈值时触发告警',
    badgeClass: 'g-badge-amber',
    dotClass: 'g-dot-amber',
    namePlaceholder: '如：生产环境报错激增告警',
    icon: AlertTriangle,
    defaults: {
      windowMinutes: 15,
      cooldownMinutes: 30,
      thresholdCount: 20,
      thresholdRatePct: 5,
      thresholdLatencyMs: 2500,
    },
  },
  {
    type: 'error_regression',
    label: '已解决错误回归',
    shortLabel: '错误回归',
    description: '已标记解决的 Issue 再次触发时立即告警',
    badgeClass: 'g-badge-red',
    dotClass: 'g-dot-red',
    namePlaceholder: '如：线上已修复错误回归告警',
    icon: RotateCcw,
    defaults: {
      windowMinutes: 15,
      cooldownMinutes: 30,
      thresholdCount: 1,
      thresholdRatePct: 5,
      thresholdLatencyMs: 2500,
    },
  },
  {
    type: 'api_degradation',
    label: 'API 健康劣化',
    shortLabel: 'API 劣化',
    description: '接口错误率或 P95 延迟超过阈值时告警',
    badgeClass: 'g-badge-blue',
    dotClass: 'g-dot-blue',
    namePlaceholder: '如：核心接口 5xx / 慢请求劣化告警',
    icon: Activity,
    defaults: {
      windowMinutes: 15,
      cooldownMinutes: 30,
      thresholdCount: 20,
      thresholdRatePct: 5,
      thresholdLatencyMs: 2500,
    },
  },
  {
    type: 'vitals_regression',
    label: 'Web Vitals 退化',
    shortLabel: '性能退化',
    description: 'LCP / INP 的 P75 耗时或 Poor 占比劣化时告警',
    badgeClass: 'g-badge-purple',
    dotClass: 'g-dot-purple',
    namePlaceholder: '如：核心页面 LCP 性能退化告警',
    icon: Gauge,
    defaults: {
      windowMinutes: 30,
      cooldownMinutes: 60,
      thresholdCount: 20,
      thresholdRatePct: 25,
      thresholdLatencyMs: 2500,
    },
  },
  {
    type: 'security_incident_critical',
    label: '高危安全事件',
    shortLabel: '高危安全',
    description: '窗口内捕获高危或严重网络安全事件达到阈值时告警',
    badgeClass: 'g-badge-red',
    dotClass: 'g-dot-red',
    namePlaceholder: '如：生产环境高危安全事件实时告警',
    icon: ShieldAlert,
    defaults: {
      windowMinutes: 10,
      cooldownMinutes: 15,
      thresholdCount: 1,
      thresholdRatePct: 0,
      thresholdLatencyMs: 0,
    },
  },
  {
    type: 'supply_chain_anomaly',
    label: '供应链 / CSP / 钓鱼异常',
    shortLabel: '供应链异常',
    description: '检测到未知外域脚本注入、SRI 失败或钓鱼反代域名时告警',
    badgeClass: 'g-badge-red',
    dotClass: 'g-dot-red',
    namePlaceholder: '如：前端脚本投毒 / 钓鱼域名告警',
    icon: ShieldAlert,
    defaults: {
      windowMinutes: 10,
      cooldownMinutes: 15,
      thresholdCount: 3,
      thresholdRatePct: 0,
      thresholdLatencyMs: 0,
    },
  },
  {
    type: 'auth_attack_spike',
    label: '认证撞库 / 爆破突增',
    shortLabel: '认证攻击',
    description: '窗口内账号登录失败、撞库或异地瞬移信号突增时告警',
    badgeClass: 'g-badge-amber',
    dotClass: 'g-dot-amber',
    namePlaceholder: '如：登录撞库 / 爆破攻击告警',
    icon: ShieldAlert,
    defaults: {
      windowMinutes: 10,
      cooldownMinutes: 15,
      thresholdCount: 10,
      thresholdRatePct: 0,
      thresholdLatencyMs: 0,
    },
  },
  {
    type: 'api_abuse_spike',
    label: 'API 越权枚举 / 滥用',
    shortLabel: 'API 滥用',
    description: '窗口内高频越权探测、401/403 枚举或风控拦截突增时告警',
    badgeClass: 'g-badge-amber',
    dotClass: 'g-dot-amber',
    namePlaceholder: '如：API IDOR 越权扫描告警',
    icon: ShieldAlert,
    defaults: {
      windowMinutes: 10,
      cooldownMinutes: 15,
      thresholdCount: 15,
      thresholdRatePct: 0,
      thresholdLatencyMs: 0,
    },
  },
];

export const ALERT_RULE_TYPE_META: Record<ProjectAlertRuleType, AlertRuleTypeMeta> = {
  error_spike: ALERT_RULE_TYPE_LIST[0]!,
  error_regression: ALERT_RULE_TYPE_LIST[1]!,
  api_degradation: ALERT_RULE_TYPE_LIST[2]!,
  vitals_regression: ALERT_RULE_TYPE_LIST[3]!,
  security_incident_critical: ALERT_RULE_TYPE_LIST[4]!,
  supply_chain_anomaly: ALERT_RULE_TYPE_LIST[5]!,
  auth_attack_spike: ALERT_RULE_TYPE_LIST[6]!,
  api_abuse_spike: ALERT_RULE_TYPE_LIST[7]!,
};

interface AlertRuleConditionParams {
  rule_type: ProjectAlertRuleType;
  window_minutes: number;
  threshold_count: number;
  threshold_rate_pct: number;
  threshold_latency_ms: number;
}

export function summarizeAlertCondition(rule: AlertRuleConditionParams): string {
  const win = Math.max(1, Math.round(rule.window_minutes || 15));
  const count = Math.max(1, Math.round(rule.threshold_count || 1));
  const rate = Number.isFinite(rule.threshold_rate_pct) ? rule.threshold_rate_pct : 5;
  const latency = Math.max(50, Math.round(rule.threshold_latency_ms || 2500));

  switch (rule.rule_type) {
    case 'error_regression':
      return `近 ${win} 分钟内出现任意已解决错误复发即触发`;
    case 'error_spike':
      return `近 ${win} 分钟内活跃报错 ≥ ${count} 次`;
    case 'api_degradation':
      return `近 ${win} 分钟内（样本 ≥ ${count}）错误率 ≥ ${rate}% 或 P95 ≥ ${latency}ms`;
    case 'vitals_regression':
      return `近 ${win} 分钟内（样本 ≥ ${count}）LCP P75 ≥ ${latency}ms 或 Poor ≥ ${rate}%`;
    case 'security_incident_critical':
      return `近 ${win} 分钟内捕获高危/严重安全事件 ≥ ${count} 次`;
    case 'supply_chain_anomaly':
      return `近 ${win} 分钟内捕获前端供应链/CSP/钓鱼异常 ≥ ${count} 次`;
    case 'auth_attack_spike':
      return `近 ${win} 分钟内认证撞库/爆破信号 ≥ ${count} 次`;
    case 'api_abuse_spike':
      return `近 ${win} 分钟内 API 越权枚举/滥用信号 ≥ ${count} 次`;
  }
}

export function formatWebhookHost(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '—';
  try {
    const u = new URL(trimmed);
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs.length === 0) return u.host;
    let firstSeg = segs[0] ?? '';
    try {
      firstSeg = decodeURIComponent(firstSeg);
    } catch {
      // keep raw segment
    }
    if (firstSeg.includes('•')) return `${u.host}/${firstSeg}`;
    return `${u.host}/${firstSeg}/…`;
  } catch {
    return trimmed.length > 36 ? `${trimmed.slice(0, 36)}…` : trimmed;
  }
}

function parseNumberInRange(
  raw: string,
  fallback: number,
  min: number,
  max: number,
  integer: boolean
): number {
  if (raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.round(clamped) : Number(clamped.toFixed(2));
}

interface AlertFormState {
  name: string;
  ruleType: ProjectAlertRuleType;
  channel: ProjectAlertChannel;
  webhookUrl: string;
  windowMinutes: string;
  cooldownMinutes: string;
  thresholdCount: string;
  thresholdRatePct: string;
  thresholdLatencyMs: string;
  brandFilter: string;
  moduleFilter: string;
  apiRouteFilter: string;
}

function createInitialFormState(type: ProjectAlertRuleType = 'error_spike'): AlertFormState {
  const d = ALERT_RULE_TYPE_META[type].defaults;
  return {
    name: '',
    ruleType: type,
    channel: 'feishu',
    webhookUrl: '',
    windowMinutes: String(d.windowMinutes),
    cooldownMinutes: String(d.cooldownMinutes),
    thresholdCount: String(d.thresholdCount),
    thresholdRatePct: String(d.thresholdRatePct),
    thresholdLatencyMs: String(d.thresholdLatencyMs),
    brandFilter: '',
    moduleFilter: '',
    apiRouteFilter: '',
  };
}

function formStateFromRule(rule: ProjectAlertRuleRecord): AlertFormState {
  return {
    name: rule.name,
    ruleType: rule.rule_type,
    channel: rule.channel,
    webhookUrl: rule.webhook_url,
    windowMinutes: String(rule.window_minutes),
    cooldownMinutes: String(rule.cooldown_minutes),
    thresholdCount: String(rule.threshold_count),
    thresholdRatePct: String(rule.threshold_rate_pct),
    thresholdLatencyMs: String(rule.threshold_latency_ms),
    brandFilter: rule.brand_filter || '',
    moduleFilter: rule.module_filter || '',
    apiRouteFilter: rule.api_route_filter || '',
  };
}

type DeliveryLogFilter = 'all' | 'delivered' | 'failed';

export interface ProjectAlertsSectionProps {
  project: ProjectConfig;
  canEdit: boolean;
  onNotice: (notice: { kind: 'ok' | 'err'; text: string } | null) => void;
}

export const ProjectAlertsSection: React.FC<ProjectAlertsSectionProps> = ({
  project,
  canEdit,
  onNotice,
}) => {
  const [alertRules, setAlertRules] = useState<ProjectAlertRuleRecord[]>([]);
  const [alertEvents, setAlertEvents] = useState<ProjectAlertEventRecord[]>([]);
  const [alertsLoading, setAlertsLoading] = useState(false);
  const [initialLoaded, setInitialLoaded] = useState(false);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [form, setForm] = useState<AlertFormState>(() => createInitialFormState('error_spike'));
  const [webhookTouched, setWebhookTouched] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [evaluating, setEvaluating] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [logFilter, setLogFilter] = useState<DeliveryLogFilter>('all');
  const [showAllLogs, setShowAllLogs] = useState(false);
  const [editorScrollNonce, setEditorScrollNonce] = useState(0);

  const editorCardRef = useRef<HTMLElement | null>(null);
  const autoOpenedForProjectRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);

  const loadAlertRules = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const requestedProjectId = project.id;
    setAlertsLoading(true);
    try {
      const res = await consoleApi.listProjectAlertRules(requestedProjectId);
      if (loadSeqRef.current !== seq) return;
      setAlertRules(res.rules);
      setAlertEvents(res.recent_events);
      if (autoOpenedForProjectRef.current !== requestedProjectId) {
        autoOpenedForProjectRef.current = requestedProjectId;
        if (res.rules.length === 0 && canEdit) {
          setEditingRuleId(null);
          setForm(createInitialFormState('error_spike'));
          setEditorOpen(true);
        }
      }
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      onNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '加载稳定性告警规则失败',
      });
    } finally {
      if (loadSeqRef.current === seq) {
        setAlertsLoading(false);
        setInitialLoaded(true);
      }
    }
  }, [project.id, canEdit, onNotice]);

  useEffect(() => {
    if (editorOpen && editorScrollNonce > 0) {
      editorCardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [editorOpen, editorScrollNonce]);

  useEffect(() => {
    setInitialLoaded(false);
    setEditorOpen(false);
    setEditingRuleId(null);
    setConfirmDeleteId(null);
    setFormError(null);
    setWebhookTouched(false);
    setLogFilter('all');
    setShowAllLogs(false);
    setForm(createInitialFormState('error_spike'));
    autoOpenedForProjectRef.current = null;
    void loadAlertRules();
  }, [project.id, loadAlertRules]);

  const enabledRulesCount = useMemo(
    () => alertRules.filter((r) => r.enabled).length,
    [alertRules]
  );
  const pausedRulesCount = alertRules.length - enabledRulesCount;

  const deliveryStats = useMemo(() => {
    const total = alertEvents.length;
    const delivered = alertEvents.filter((e) => e.delivered).length;
    const failed = total - delivered;
    const ratePct = total > 0 ? Math.round((delivered / total) * 100) : null;
    return { total, delivered, failed, ratePct };
  }, [alertEvents]);

  const channelSummary = useMemo(() => {
    if (alertRules.length === 0) return '支持飞书卡片 / Webhook';
    const feishuCount = alertRules.filter((r) => r.channel === 'feishu').length;
    const webhookCount = alertRules.length - feishuCount;
    const parts: string[] = [];
    if (feishuCount > 0) parts.push(`飞书 ${feishuCount}`);
    if (webhookCount > 0) parts.push(`Webhook ${webhookCount}`);
    return parts.join(' · ');
  }, [alertRules]);

  const filteredEvents = useMemo(() => {
    if (logFilter === 'delivered') return alertEvents.filter((e) => e.delivered);
    if (logFilter === 'failed') return alertEvents.filter((e) => !e.delivered);
    return alertEvents;
  }, [alertEvents, logFilter]);

  const visibleEvents = showAllLogs ? filteredEvents : filteredEvents.slice(0, 10);

  const activeTypeMeta = ALERT_RULE_TYPE_META[form.ruleType];
  const editingRule = editingRuleId
    ? alertRules.find((r) => r.id === editingRuleId) ?? null
    : null;

  const trimmedWebhook = form.webhookUrl.trim();
  const webhookInvalid = trimmedWebhook.length > 0 && !isValidWebhookUrl(trimmedWebhook);
  const showWebhookError = webhookInvalid && (webhookTouched || Boolean(formError));

  const parsedPreview = useMemo(() => {
    const d = activeTypeMeta.defaults;
    const window_minutes = parseNumberInRange(form.windowMinutes, d.windowMinutes, 1, 1440, true);
    const cooldown_minutes = parseNumberInRange(
      form.cooldownMinutes,
      d.cooldownMinutes,
      1,
      1440,
      true
    );
    const threshold_count = parseNumberInRange(
      form.thresholdCount,
      d.thresholdCount,
      1,
      1_000_000,
      true
    );
    const threshold_rate_pct = parseNumberInRange(
      form.thresholdRatePct,
      d.thresholdRatePct,
      0.1,
      100,
      false
    );
    const threshold_latency_ms = parseNumberInRange(
      form.thresholdLatencyMs,
      d.thresholdLatencyMs,
      50,
      600_000,
      true
    );
    return {
      window_minutes,
      cooldown_minutes,
      threshold_count,
      threshold_rate_pct,
      threshold_latency_ms,
      text: summarizeAlertCondition({
        rule_type: form.ruleType,
        window_minutes,
        threshold_count,
        threshold_rate_pct,
        threshold_latency_ms,
      }),
    };
  }, [activeTypeMeta.defaults, form]);

  const handleOpenCreate = () => {
    if (editorOpen && !editingRuleId) {
      setEditorOpen(false);
      setFormError(null);
      return;
    }
    setEditingRuleId(null);
    setForm(createInitialFormState('error_spike'));
    setWebhookTouched(false);
    setFormError(null);
    setEditorOpen(true);
    setEditorScrollNonce((n) => n + 1);
  };

  const handleOpenEdit = (rule: ProjectAlertRuleRecord) => {
    setConfirmDeleteId(null);
    setEditingRuleId(rule.id);
    setForm(formStateFromRule(rule));
    setWebhookTouched(false);
    setFormError(null);
    setEditorOpen(true);
    setEditorScrollNonce((n) => n + 1);
  };

  const handleCloseEditor = () => {
    setEditorOpen(false);
    setEditingRuleId(null);
    setFormError(null);
    setWebhookTouched(false);
  };

  const handleSelectRuleType = (nextType: ProjectAlertRuleType) => {
    setForm((prev) => {
      if (prev.ruleType === nextType) return prev;
      const prevDef = ALERT_RULE_TYPE_META[prev.ruleType].defaults;
      const nextDef = ALERT_RULE_TYPE_META[nextType].defaults;
      return {
        ...prev,
        ruleType: nextType,
        windowMinutes:
          !editingRuleId && prev.windowMinutes === String(prevDef.windowMinutes)
            ? String(nextDef.windowMinutes)
            : prev.windowMinutes,
        cooldownMinutes:
          !editingRuleId && prev.cooldownMinutes === String(prevDef.cooldownMinutes)
            ? String(nextDef.cooldownMinutes)
            : prev.cooldownMinutes,
        thresholdCount:
          !editingRuleId && prev.thresholdCount === String(prevDef.thresholdCount)
            ? String(nextDef.thresholdCount)
            : prev.thresholdCount,
        thresholdRatePct:
          !editingRuleId && prev.thresholdRatePct === String(prevDef.thresholdRatePct)
            ? String(nextDef.thresholdRatePct)
            : prev.thresholdRatePct,
        thresholdLatencyMs:
          !editingRuleId && prev.thresholdLatencyMs === String(prevDef.thresholdLatencyMs)
            ? String(nextDef.thresholdLatencyMs)
            : prev.thresholdLatencyMs,
      };
    });
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit || submitting) return;
    setWebhookTouched(true);

    const name = form.name.trim();
    const webhookUrl = form.webhookUrl.trim();
    if (!name) {
      setFormError('请填写规则名称。');
      return;
    }
    if (!isValidWebhookUrl(webhookUrl)) {
      setFormError('请输入公网可访问的 http:// 或 https:// Webhook URL（禁止 localhost 或内网元数据地址）。');
      return;
    }

    const payload: ProjectAlertRuleInput = {
      name,
      rule_type: form.ruleType,
      channel: form.channel,
      webhook_url: webhookUrl,
      window_minutes: parsedPreview.window_minutes,
      cooldown_minutes: parsedPreview.cooldown_minutes,
      threshold_count: parsedPreview.threshold_count,
      threshold_rate_pct: parsedPreview.threshold_rate_pct,
      threshold_latency_ms: parsedPreview.threshold_latency_ms,
      brand_filter: form.brandFilter.trim(),
      module_filter: form.moduleFilter.trim(),
      api_route_filter: form.ruleType === 'api_degradation' ? form.apiRouteFilter.trim() : '',
    };

    setSubmitting(true);
    setFormError(null);
    onNotice(null);
    try {
      if (editingRuleId) {
        await consoleApi.updateProjectAlertRule(project.id, editingRuleId, payload);
        onNotice({ kind: 'ok', text: `已更新告警规则「${name}」` });
      } else {
        await consoleApi.createProjectAlertRule(project.id, payload);
        onNotice({ kind: 'ok', text: `已创建告警规则「${name}」，已自动启用并纳入后台评估` });
      }
      setEditorOpen(false);
      setEditingRuleId(null);
      setForm(createInitialFormState('error_spike'));
      setWebhookTouched(false);
      await loadAlertRules();
    } catch (err) {
      const msg = err instanceof Error ? err.message : editingRuleId ? '保存规则失败' : '创建规则失败';
      setFormError(msg);
      onNotice({ kind: 'err', text: msg });
    } finally {
      setSubmitting(false);
    }
  };

  const handleEvaluateNow = async () => {
    if (!canEdit || evaluating) return;
    setEvaluating(true);
    onNotice(null);
    try {
      const outcome = await consoleApi.evaluateProjectAlertRules(project.id, false);
      onNotice({
        kind: 'ok',
        text: `已完成即时评估：共检查 ${outcome.evaluated_rules} 条已启用规则，触发 ${outcome.triggered_events.length} 条告警通知`,
      });
      await loadAlertRules();
    } catch (err) {
      onNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '规则评估失败',
      });
    } finally {
      setEvaluating(false);
    }
  };

  const handleToggleRule = async (rule: ProjectAlertRuleRecord) => {
    if (!canEdit || togglingId) return;
    setTogglingId(rule.id);
    onNotice(null);
    try {
      const nextEnabled = !rule.enabled;
      await consoleApi.updateProjectAlertRule(project.id, rule.id, {
        enabled: nextEnabled,
      });
      onNotice({
        kind: 'ok',
        text: nextEnabled ? `已启用告警规则「${rule.name}」` : `已暂停告警规则「${rule.name}」`,
      });
      await loadAlertRules();
    } catch (err) {
      onNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '切换规则状态失败',
      });
    } finally {
      setTogglingId(null);
    }
  };

  const handleTestRule = async (rule: ProjectAlertRuleRecord) => {
    if (!canEdit || testingId) return;
    setTestingId(rule.id);
    onNotice(null);
    try {
      const res = await consoleApi.testProjectAlertRule(project.id, rule.id);
      onNotice({
        kind: res.delivered ? 'ok' : 'err',
        text: res.delivered
          ? `测试消息已成功推送至「${rule.name}」`
          : `测试推送失败：${res.event.delivery_error || 'Webhook 返回异常'}`,
      });
      await loadAlertRules();
    } catch (err) {
      onNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '测试发送失败',
      });
    } finally {
      setTestingId(null);
    }
  };

  const handleConfirmDelete = async (rule: ProjectAlertRuleRecord) => {
    if (!canEdit || deletingId) return;
    setDeletingId(rule.id);
    onNotice(null);
    try {
      await consoleApi.deleteProjectAlertRule(project.id, rule.id);
      if (editingRuleId === rule.id) {
        setEditingRuleId(null);
        setEditorOpen(false);
      }
      setConfirmDeleteId(null);
      onNotice({ kind: 'ok', text: `已删除告警规则「${rule.name}」` });
      await loadAlertRules();
    } catch (err) {
      onNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '删除规则失败',
      });
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="v-alerts-stack" data-testid="project-alerts-section">
      {/* Compact Overview & Action Header */}
      <section className="g-card v-alerts-overview">
        <div className="v-alerts-overview-head">
          <div className="v-alerts-overview-copy">
            <div className="v-alerts-overview-title-row">
              <span className="v-card-title">项目稳定性告警</span>
              <span className="g-badge g-badge-green">
                <span className="g-dot g-dot-green" /> 后台自动轮询
              </span>
            </div>
            <div className="v-alerts-overview-sub">
              服务端每分钟自动评估已启用规则，并按冷却窗口防重推送至飞书群机器人或自定义 Webhook。
            </div>
          </div>

          <div className="v-alerts-overview-actions">
            <button
              type="button"
              className="g-btn g-btn-sm"
              disabled={alertsLoading}
              onClick={() => void loadAlertRules()}
            >
              <RefreshCw size={12} className={alertsLoading ? 'v-spin' : ''} /> 刷新
            </button>
            {canEdit && (
              <>
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  disabled={evaluating || enabledRulesCount === 0}
                  title={
                    enabledRulesCount === 0
                      ? '请先创建并启用至少一条告警规则'
                      : '立即按当前数据评估所有已启用规则（仍受冷却窗口约束）'
                  }
                  onClick={() => void handleEvaluateNow()}
                  data-testid="evaluate-alerts-btn"
                >
                  {evaluating ? (
                    <RefreshCw size={12} className="v-spin" />
                  ) : (
                    <Play size={12} />
                  )}
                  {evaluating ? '评估中...' : '立即评估'}
                </button>
                <button
                  type="button"
                  className={`g-btn g-btn-sm ${editorOpen && !editingRuleId ? '' : 'g-btn-primary'}`}
                  onClick={handleOpenCreate}
                  data-testid="toggle-create-alert-btn"
                >
                  {editorOpen && !editingRuleId ? (
                    <>
                      <X size={12} /> 收起表单
                    </>
                  ) : (
                    <>
                      <Plus size={12} /> 新建规则
                    </>
                  )}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="v-alerts-stats">
          <div className="v-alerts-stat-cell">
            <span className="v-alerts-stat-label">已启用规则</span>
            <span className="v-alerts-stat-value geist-mono">
              {enabledRulesCount}
              <span className="v-alerts-stat-sub">
                / {alertRules.length} 条
                {pausedRulesCount > 0 ? `（${pausedRulesCount} 已暂停）` : ''}
              </span>
            </span>
          </div>
          <div className="v-alerts-stat-cell">
            <span className="v-alerts-stat-label">最近推送成功率</span>
            <span className="v-alerts-stat-value geist-mono">
              {deliveryStats.ratePct === null ? '—' : `${deliveryStats.ratePct}%`}
              <span
                className={`v-alerts-stat-sub ${deliveryStats.failed > 0 ? 'is-danger' : ''}`}
              >
                {deliveryStats.total === 0
                  ? '暂无推送记录'
                  : deliveryStats.failed > 0
                    ? `送达 ${deliveryStats.delivered} · 失败 ${deliveryStats.failed}`
                    : `近 ${deliveryStats.total} 次全部送达`}
              </span>
            </span>
          </div>
          <div className="v-alerts-stat-cell">
            <span className="v-alerts-stat-label">通知通道</span>
            <span className="v-alerts-stat-value">
              <span style={{ fontSize: 13 }}>{channelSummary}</span>
            </span>
          </div>
        </div>
      </section>

      {/* Create / Edit Rule Composer */}
      {canEdit && editorOpen && (
        <section
          ref={editorCardRef}
          className={`g-card v-alert-editor-card ${editingRuleId ? 'editing' : ''}`}
          data-testid="alert-rule-editor"
        >
          <div className="v-card-head">
            <div className="v-alert-editor-head-left">
              <span className="v-card-title">
                {editingRuleId ? '编辑稳定性告警规则' : '新建稳定性告警规则'}
              </span>
              {editingRule && (
                <span className="g-badge g-badge-blue">{editingRule.name}</span>
              )}
            </div>
            {(editingRuleId || alertRules.length > 0) && (
              <button
                type="button"
                className="g-btn g-btn-ghost g-btn-sm"
                onClick={handleCloseEditor}
                aria-label="关闭表单"
              >
                <X size={13} /> 关闭
              </button>
            )}
          </div>

          <form className="v-card-body v-alert-form" onSubmit={(e) => void handleSubmitForm(e)} noValidate>
            {/* 1. Trigger Rule Type Visual Selector */}
            <div className="v-alert-section">
              <div className="v-alert-section-head">
                <span className="v-alert-section-label">1. 触发条件类型</span>
                <span className="v-alert-section-note">选择该规则监控的稳定性指标维度</span>
              </div>
              <div
                className="v-alert-type-grid"
                role="radiogroup"
                aria-label="触发条件类型"
              >
                {ALERT_RULE_TYPE_LIST.map((meta) => {
                  const Icon = meta.icon;
                  const active = form.ruleType === meta.type;
                  return (
                    <button
                      key={meta.type}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`v-alert-type-card ${active ? 'active' : ''}`}
                      onClick={() => handleSelectRuleType(meta.type)}
                      data-testid={`alert-type-${meta.type}`}
                    >
                      <div className="v-alert-type-card-top">
                        <span className="v-alert-type-card-title">
                          <Icon size={14} className="v-alert-type-icon" />
                          {meta.label}
                        </span>
                        <span className="v-alert-type-code geist-mono">{meta.type}</span>
                      </div>
                      <span className="v-alert-type-desc">{meta.description}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 2. Basic Info & Delivery Channel */}
            <div className="v-alert-section">
              <div className="v-alert-section-head">
                <span className="v-alert-section-label">2. 规则名称与通知通道</span>
              </div>
              <div className="v-alert-grid-2">
                <div className="v-form-field">
                  <label htmlFor="alert-rule-name">
                    规则名称 <span className="v-alert-req">*</span>
                  </label>
                  <input
                    id="alert-rule-name"
                    className="g-input"
                    required
                    maxLength={128}
                    placeholder={activeTypeMeta.namePlaceholder}
                    value={form.name}
                    onChange={(e) => {
                      setForm((prev) => ({ ...prev, name: e.target.value }));
                      if (formError) setFormError(null);
                    }}
                  />
                </div>

                <div className="v-form-field">
                  <span className="v-form-label" id="alert-channel-label">
                    通知渠道
                  </span>
                  <div
                    className="v-alert-channel-switch"
                    role="radiogroup"
                    aria-labelledby="alert-channel-label"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={form.channel === 'feishu'}
                      className={`v-alert-channel-btn ${form.channel === 'feishu' ? 'active' : ''}`}
                      onClick={() => setForm((prev) => ({ ...prev, channel: 'feishu' }))}
                      data-testid="alert-channel-feishu"
                    >
                      <MessageSquare size={12} /> 飞书机器人卡片
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={form.channel === 'webhook'}
                      className={`v-alert-channel-btn ${form.channel === 'webhook' ? 'active' : ''}`}
                      onClick={() => setForm((prev) => ({ ...prev, channel: 'webhook' }))}
                      data-testid="alert-channel-webhook"
                    >
                      <Webhook size={12} /> 通用 JSON Webhook
                    </button>
                  </div>
                </div>

                <div className="v-form-field v-form-field-full">
                  <label htmlFor="alert-rule-webhook">
                    Webhook URL <span className="v-alert-req">*</span>
                  </label>
                  <input
                    id="alert-rule-webhook"
                    className={`g-input geist-mono ${showWebhookError ? 'v-alert-input-invalid' : ''}`}
                    type="url"
                    required
                    placeholder={
                      form.channel === 'feishu'
                        ? 'https://open.feishu.cn/open-apis/bot/v2/hook/xxxxxxxx-xxxx-xxxx-xxxx'
                        : 'https://hooks.example.com/prooftrace/alerts'
                    }
                    value={form.webhookUrl}
                    onChange={(e) => {
                      setForm((prev) => ({ ...prev, webhookUrl: e.target.value }));
                      if (formError) setFormError(null);
                    }}
                    onBlur={() => setWebhookTouched(true)}
                  />
                  {showWebhookError ? (
                    <p className="v-field-error" role="alert">
                      <AlertCircle size={12} />
                      请输入公网可访问的 http:// 或 https:// 地址（禁止 localhost 或内网元数据地址）
                    </p>
                  ) : (
                    <p className="v-field-hint">
                      {form.channel === 'feishu' ? (
                        <>
                          飞书自定义机器人若开启关键词校验，添加关键词{' '}
                          <code className="v-alert-hint-code geist-mono">ProofTrace</code>{' '}
                          即可通过；卡片内自动附带指标详情与控制台直达链接。
                        </>
                      ) : (
                        <>
                          触发时以 POST JSON 推送{' '}
                          <code className="v-alert-hint-code geist-mono">project_alert</code>{' '}
                          事件（含指标值、阈值、严重级别与控制台链接），单次超时 8 秒。
                        </>
                      )}
                    </p>
                  )}
                </div>
              </div>
            </div>

            {/* 3. Threshold & Evaluation Window Policy Box */}
            <div className="v-alert-policy-box" data-testid="alert-threshold-panel">
              <div className="v-alert-policy-head">
                <span className="v-alert-section-label">3. 触发阈值与评估频率</span>
                <span className="v-alert-preview-pill" data-testid="alert-condition-preview">
                  <span className={`g-dot ${activeTypeMeta.dotClass}`} />
                  <span>
                    {parsedPreview.text} · 冷却 {parsedPreview.cooldown_minutes} 分钟
                  </span>
                </span>
              </div>

              {form.ruleType === 'error_regression' && (
                <>
                  <div className="v-alert-grid-2">
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-window">检测窗口</label>
                      <div className="v-input-unit-wrap">
                        <input
                          id="alert-rule-window"
                          className="g-input geist-mono"
                          type="number"
                          min={1}
                          max={1440}
                          value={form.windowMinutes}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, windowMinutes: e.target.value }))
                          }
                        />
                        <span className="v-input-unit">分钟</span>
                      </div>
                    </div>
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-cooldown">静默冷却</label>
                      <div className="v-input-unit-wrap">
                        <input
                          id="alert-rule-cooldown"
                          className="g-input geist-mono"
                          type="number"
                          min={1}
                          max={1440}
                          value={form.cooldownMinutes}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, cooldownMinutes: e.target.value }))
                          }
                        />
                        <span className="v-input-unit">分钟</span>
                      </div>
                    </div>
                  </div>
                  <p className="v-field-hint">
                    窗口内命中任意已标记「已解决」后再次发生的 Error Issue 即触发严重告警，无需配置次数阈值。
                  </p>
                </>
              )}

              {form.ruleType === 'error_spike' && (
                <div className="v-alert-grid-3">
                  <div className="v-form-field">
                    <label htmlFor="alert-rule-window">检测窗口</label>
                    <div className="v-input-unit-wrap">
                      <input
                        id="alert-rule-window"
                        className="g-input geist-mono"
                        type="number"
                        min={1}
                        max={1440}
                        value={form.windowMinutes}
                        onChange={(e) =>
                          setForm((prev) => ({ ...prev, windowMinutes: e.target.value }))
                        }
                      />
                      <span className="v-input-unit">分钟</span>
                    </div>
                  </div>
                  <div className="v-form-field">
                    <label htmlFor="alert-rule-cooldown">静默冷却</label>
                    <div className="v-input-unit-wrap">
                      <input
                        id="alert-rule-cooldown"
                        className="g-input geist-mono"
                        type="number"
                        min={1}
                        max={1440}
                        value={form.cooldownMinutes}
                        onChange={(e) =>
                          setForm((prev) => ({ ...prev, cooldownMinutes: e.target.value }))
                        }
                      />
                      <span className="v-input-unit">分钟</span>
                    </div>
                  </div>
                  <div className="v-form-field">
                    <label htmlFor="alert-rule-count">报错次数阈值</label>
                    <div className="v-input-unit-wrap unit-sm">
                      <input
                        id="alert-rule-count"
                        className="g-input geist-mono"
                        type="number"
                        min={1}
                        max={1000000}
                        value={form.thresholdCount}
                        onChange={(e) =>
                          setForm((prev) => ({ ...prev, thresholdCount: e.target.value }))
                        }
                      />
                      <span className="v-input-unit">次</span>
                    </div>
                  </div>
                </div>
              )}

              {form.ruleType === 'api_degradation' && (
                <>
                  <div className="v-alert-grid-2">
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-window">检测窗口</label>
                      <div className="v-input-unit-wrap">
                        <input
                          id="alert-rule-window"
                          className="g-input geist-mono"
                          type="number"
                          min={1}
                          max={1440}
                          value={form.windowMinutes}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, windowMinutes: e.target.value }))
                          }
                        />
                        <span className="v-input-unit">分钟</span>
                      </div>
                    </div>
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-cooldown">静默冷却</label>
                      <div className="v-input-unit-wrap">
                        <input
                          id="alert-rule-cooldown"
                          className="g-input geist-mono"
                          type="number"
                          min={1}
                          max={1440}
                          value={form.cooldownMinutes}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, cooldownMinutes: e.target.value }))
                          }
                        />
                        <span className="v-input-unit">分钟</span>
                      </div>
                    </div>
                  </div>
                  <div className="v-alert-grid-3">
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-count">最小样本量</label>
                      <div className="v-input-unit-wrap unit-sm">
                        <input
                          id="alert-rule-count"
                          className="g-input geist-mono"
                          type="number"
                          min={1}
                          max={1000000}
                          value={form.thresholdCount}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, thresholdCount: e.target.value }))
                          }
                        />
                        <span className="v-input-unit">条</span>
                      </div>
                    </div>
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-rate">错误率阈值</label>
                      <div className="v-input-unit-wrap unit-sm">
                        <input
                          id="alert-rule-rate"
                          className="g-input geist-mono"
                          type="number"
                          step="0.5"
                          min={0.1}
                          max={100}
                          value={form.thresholdRatePct}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, thresholdRatePct: e.target.value }))
                          }
                        />
                        <span className="v-input-unit geist-mono">%</span>
                      </div>
                    </div>
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-latency">P95 延迟阈值</label>
                      <div className="v-input-unit-wrap">
                        <input
                          id="alert-rule-latency"
                          className="g-input geist-mono"
                          type="number"
                          min={50}
                          max={600000}
                          value={form.thresholdLatencyMs}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, thresholdLatencyMs: e.target.value }))
                          }
                        />
                        <span className="v-input-unit geist-mono">ms</span>
                      </div>
                    </div>
                  </div>
                  <p className="v-field-hint">
                    单个接口在窗口期内采集样本达标，且错误率或 P95 延迟任一指标超标时触发告警。
                  </p>
                </>
              )}

              {form.ruleType === 'vitals_regression' && (
                <>
                  <div className="v-alert-grid-2">
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-window">检测窗口</label>
                      <div className="v-input-unit-wrap">
                        <input
                          id="alert-rule-window"
                          className="g-input geist-mono"
                          type="number"
                          min={1}
                          max={1440}
                          value={form.windowMinutes}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, windowMinutes: e.target.value }))
                          }
                        />
                        <span className="v-input-unit">分钟</span>
                      </div>
                    </div>
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-cooldown">静默冷却</label>
                      <div className="v-input-unit-wrap">
                        <input
                          id="alert-rule-cooldown"
                          className="g-input geist-mono"
                          type="number"
                          min={1}
                          max={1440}
                          value={form.cooldownMinutes}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, cooldownMinutes: e.target.value }))
                          }
                        />
                        <span className="v-input-unit">分钟</span>
                      </div>
                    </div>
                  </div>
                  <div className="v-alert-grid-3">
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-count">最小样本量</label>
                      <div className="v-input-unit-wrap unit-sm">
                        <input
                          id="alert-rule-count"
                          className="g-input geist-mono"
                          type="number"
                          min={1}
                          max={1000000}
                          value={form.thresholdCount}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, thresholdCount: e.target.value }))
                          }
                        />
                        <span className="v-input-unit">条</span>
                      </div>
                    </div>
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-latency">LCP P75 阈值</label>
                      <div className="v-input-unit-wrap">
                        <input
                          id="alert-rule-latency"
                          className="g-input geist-mono"
                          type="number"
                          min={100}
                          max={600000}
                          value={form.thresholdLatencyMs}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, thresholdLatencyMs: e.target.value }))
                          }
                        />
                        <span className="v-input-unit geist-mono">ms</span>
                      </div>
                    </div>
                    <div className="v-form-field">
                      <label htmlFor="alert-rule-rate">Poor 占比阈值</label>
                      <div className="v-input-unit-wrap unit-sm">
                        <input
                          id="alert-rule-rate"
                          className="g-input geist-mono"
                          type="number"
                          step="1"
                          min={0.1}
                          max={100}
                          value={form.thresholdRatePct}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, thresholdRatePct: e.target.value }))
                          }
                        />
                        <span className="v-input-unit geist-mono">%</span>
                      </div>
                    </div>
                  </div>
                  <p className="v-field-hint">
                    同时监测 LCP 与 INP（INP P75 上限自动封顶 500ms），当样本达标且 P75 或 Poor 占比超标时触发。
                  </p>
                </>
              )}
            </div>

            {/* 4. Optional Scope Filters */}
            <div className="v-alert-scope-box">
              <div className="v-alert-section-head">
                <span className="v-alert-section-label">4. 生效范围筛选（可选）</span>
                <span className="v-alert-section-note">全部留空则监控整个项目</span>
              </div>
              <div
                className={
                  form.ruleType === 'api_degradation' ? 'v-alert-grid-3' : 'v-alert-grid-2'
                }
              >
                <div className="v-form-field">
                  <label htmlFor="alert-rule-brand">品牌筛选</label>
                  <input
                    id="alert-rule-brand"
                    className="g-input"
                    maxLength={128}
                    placeholder="留空覆盖全部品牌"
                    value={form.brandFilter}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, brandFilter: e.target.value }))
                    }
                  />
                </div>
                <div className="v-form-field">
                  <label htmlFor="alert-rule-module">模块筛选</label>
                  <input
                    id="alert-rule-module"
                    className="g-input geist-mono"
                    maxLength={256}
                    placeholder="如 /checkout"
                    value={form.moduleFilter}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, moduleFilter: e.target.value }))
                    }
                  />
                </div>
                {form.ruleType === 'api_degradation' && (
                  <div className="v-form-field">
                    <label htmlFor="alert-rule-api-route">API 路由筛选</label>
                    <input
                      id="alert-rule-api-route"
                      className="g-input geist-mono"
                      maxLength={256}
                      placeholder="/api/v1/orders/:id"
                      value={form.apiRouteFilter}
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, apiRouteFilter: e.target.value }))
                      }
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Form Footer */}
            <div className="v-alert-form-footer">
              {formError ? (
                <span className="v-field-error" role="alert">
                  <AlertCircle size={13} /> {formError}
                </span>
              ) : (
                <span className="v-alert-form-footer-note">
                  {editingRuleId
                    ? '保存后新配置将立即生效于下一次评估。'
                    : '规则创建后默认启用，可通过规则列表随时测试推送或暂停。'}
                </span>
              )}
              <div className="v-alert-form-footer-actions">
                {(editingRuleId || alertRules.length > 0) && (
                  <button
                    type="button"
                    className="g-btn"
                    disabled={submitting}
                    onClick={handleCloseEditor}
                  >
                    取消
                  </button>
                )}
                <button
                  type="submit"
                  className="g-btn g-btn-primary"
                  disabled={submitting}
                  data-testid="submit-alert-rule-btn"
                >
                  {editingRuleId ? <Check size={13} /> : <Plus size={13} />}
                  {submitting
                    ? editingRuleId
                      ? '保存中...'
                      : '创建中...'
                    : editingRuleId
                      ? '保存规则修改'
                      : '创建告警规则'}
                </button>
              </div>
            </div>
          </form>
        </section>
      )}

      {/* Configured Alert Rules Card */}
      <section className="g-card" data-testid="alert-rules-list-card">
        <div className="v-card-head">
          <div className="v-alert-editor-head-left">
            <span className="v-card-title">已配置规则</span>
            <span className="g-badge g-badge-gray geist-mono">{alertRules.length}</span>
          </div>
          {canEdit && !editorOpen && alertRules.length === 0 && initialLoaded && (
            <button
              type="button"
              className="g-btn g-btn-primary g-btn-sm"
              onClick={handleOpenCreate}
            >
              <Plus size={12} /> 新建第一条规则
            </button>
          )}
        </div>

        <div className="v-card-body" style={{ padding: 0 }}>
          {!initialLoaded && alertsLoading ? (
            <div className="v-empty" role="status">
              正在加载稳定性告警规则...
            </div>
          ) : alertRules.length === 0 ? (
            <div className="v-alert-empty-compact">
              <BellRing size={20} style={{ color: 'var(--ds-gray-700)', marginBottom: 2 }} />
              <div className="v-alert-empty-title">暂无稳定性告警规则</div>
              <p className="v-alert-empty-desc">
                {canEdit
                  ? '在上方配置飞书机器人或 Webhook 规则后，系统将自动监测报错回归、API 异常与性能退化并及时推送。'
                  : '当前项目尚未配置稳定性告警规则，如需新增请联系项目管理员或编辑者。'}
              </p>
            </div>
          ) : (
            <div className="v-alert-rule-list">
              {alertRules.map((rule) => {
                const meta = ALERT_RULE_TYPE_META[rule.rule_type];
                const isEditing = editingRuleId === rule.id;
                const isConfirmingDelete = confirmDeleteId === rule.id;
                const isTesting = testingId === rule.id;
                const isToggling = togglingId === rule.id;
                const isDeleting = deletingId === rule.id;

                const scopeChips: string[] = [];
                if (rule.brand_filter) scopeChips.push(`品牌: ${rule.brand_filter}`);
                if (rule.module_filter) scopeChips.push(`模块: ${rule.module_filter}`);
                if (rule.api_route_filter) scopeChips.push(`路由: ${rule.api_route_filter}`);

                return (
                  <div
                    key={rule.id}
                    className={`v-alert-rule-item ${rule.enabled ? '' : 'paused'} ${
                      isEditing ? 'editing' : ''
                    }`}
                    data-testid={`alert-rule-row-${rule.id}`}
                  >
                    <div className="v-alert-rule-main">
                      <div className="v-alert-rule-head">
                        <span className="v-alert-rule-name">{rule.name}</span>
                        <span className={`g-badge ${meta.badgeClass}`}>{meta.label}</span>
                        <span className="g-badge g-badge-gray">
                          {rule.channel === 'feishu' ? '飞书卡片' : 'Webhook'}
                        </span>
                        {!rule.enabled && <span className="g-badge g-badge-gray">已暂停</span>}
                        {isEditing && <span className="g-badge g-badge-blue">编辑中</span>}
                      </div>

                      <div className="v-alert-rule-condition geist-mono">
                        {summarizeAlertCondition(rule)} · 静默冷却 {rule.cooldown_minutes} 分钟
                      </div>

                      <div className="v-alert-rule-meta">
                        <span className="v-alert-meta-chip geist-mono" title={rule.webhook_url}>
                          <Link2 size={11} />
                          {formatWebhookHost(rule.webhook_url)}
                        </span>
                        {scopeChips.length > 0 ? (
                          scopeChips.map((chip) => (
                            <span key={chip} className="v-alert-meta-chip scope geist-mono">
                              {chip}
                            </span>
                          ))
                        ) : (
                          <span className="v-alert-meta-chip">全项目范围</span>
                        )}
                        <span className="v-alert-meta-chip geist-mono">
                          <Clock size={11} />
                          {rule.last_triggered_at
                            ? `上次触发 ${formatDateTime(rule.last_triggered_at)}`
                            : '尚未触发'}
                        </span>
                      </div>
                    </div>

                    <div className="v-alert-rule-actions">
                      {canEdit ? (
                        isConfirmingDelete ? (
                          <div className="v-alert-confirm-group">
                            <span className="v-alert-confirm-text">确认删除？</span>
                            <button
                              type="button"
                              className="g-btn g-btn-danger g-btn-sm"
                              disabled={isDeleting}
                              onClick={() => void handleConfirmDelete(rule)}
                              data-testid={`confirm-delete-rule-${rule.id}`}
                            >
                              {isDeleting ? '删除中...' : '确认删除'}
                            </button>
                            <button
                              type="button"
                              className="g-btn g-btn-sm"
                              disabled={isDeleting}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={rule.enabled}
                              aria-label={`${rule.enabled ? '暂停' : '启用'}规则 ${rule.name}`}
                              title={rule.enabled ? '点击暂停规则' : '点击启用规则'}
                              className="v-switch"
                              disabled={isToggling}
                              onClick={() => void handleToggleRule(rule)}
                              data-testid={`toggle-rule-${rule.id}`}
                            >
                              <span className="v-switch-thumb" />
                            </button>
                            <button
                              type="button"
                              className="g-btn g-btn-sm"
                              disabled={isTesting}
                              onClick={() => void handleTestRule(rule)}
                              data-testid={`test-rule-${rule.id}`}
                            >
                              {isTesting ? (
                                <RefreshCw size={11} className="v-spin" />
                              ) : (
                                <Send size={11} />
                              )}
                              {isTesting ? '发送中...' : '测试'}
                            </button>
                            <button
                              type="button"
                              className="g-btn g-btn-sm"
                              onClick={() => handleOpenEdit(rule)}
                              data-testid={`edit-rule-${rule.id}`}
                            >
                              <Pencil size={11} /> 编辑
                            </button>
                            <button
                              type="button"
                              className="g-btn g-btn-sm v-alert-delete-btn"
                              aria-label={`删除规则 ${rule.name}`}
                              title="删除规则"
                              onClick={() => setConfirmDeleteId(rule.id)}
                              data-testid={`delete-rule-${rule.id}`}
                            >
                              <Trash2 size={12} />
                            </button>
                          </>
                        )
                      ) : (
                        <span
                          className={`g-badge ${rule.enabled ? 'g-badge-green' : 'g-badge-gray'}`}
                        >
                          <span
                            className={`g-dot ${rule.enabled ? 'g-dot-green' : 'g-dot-gray'}`}
                          />
                          {rule.enabled ? '已启用' : '已暂停'}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Recent Alert Delivery Logs */}
      {(alertEvents.length > 0 || alertRules.length > 0) && (
        <section className="g-card" data-testid="alert-delivery-logs-card">
          <div className="v-card-head">
            <div className="v-alert-editor-head-left">
              <span className="v-card-title">最近告警推送日志</span>
              <span className="g-badge g-badge-gray geist-mono">{alertEvents.length}</span>
            </div>

            {alertEvents.length > 0 && (
              <div className="g-segmented" role="group" aria-label="按投递状态筛选日志">
                <button
                  type="button"
                  className={logFilter === 'all' ? 'active' : ''}
                  onClick={() => setLogFilter('all')}
                >
                  全部 <span className="v-seg-count geist-mono">{deliveryStats.total}</span>
                </button>
                <button
                  type="button"
                  className={logFilter === 'delivered' ? 'active' : ''}
                  onClick={() => setLogFilter('delivered')}
                >
                  已送达 <span className="v-seg-count geist-mono">{deliveryStats.delivered}</span>
                </button>
                <button
                  type="button"
                  className={logFilter === 'failed' ? 'active' : ''}
                  onClick={() => setLogFilter('failed')}
                >
                  失败 <span className="v-seg-count geist-mono">{deliveryStats.failed}</span>
                </button>
              </div>
            )}
          </div>

          <div className="v-card-body" style={{ padding: 0 }}>
            {alertEvents.length === 0 ? (
              <div className="v-empty" style={{ padding: '28px 20px' }}>
                暂无推送日志。可点击规则右侧「测试」按钮验证飞书 / Webhook 连通性。
              </div>
            ) : filteredEvents.length === 0 ? (
              <div className="v-empty" style={{ padding: '28px 20px' }}>
                当前筛选状态下暂无推送记录。
              </div>
            ) : (
              <>
                <div className="v-alert-log-list">
                  {visibleEvents.map((ev) => {
                    const isTest = ev.fingerprint.startsWith('test:');
                    const typeMeta = ALERT_RULE_TYPE_META[ev.rule_type];
                    return (
                      <div key={ev.id} className="v-alert-log-item">
                        <div className="v-alert-log-top">
                          <div className="v-alert-log-title-wrap">
                            <span
                              className={`g-badge ${
                                ev.delivered ? 'g-badge-green' : 'g-badge-red'
                              }`}
                            >
                              <span
                                className={`g-dot ${ev.delivered ? 'g-dot-green' : 'g-dot-red'}`}
                              />
                              {ev.delivered ? '已送达' : '推送失败'}
                            </span>
                            {isTest ? (
                              <span className="g-badge g-badge-gray">测试</span>
                            ) : (
                              <span
                                className={`g-badge ${
                                  ev.severity === 'critical' ? 'g-badge-red' : 'g-badge-amber'
                                }`}
                              >
                                {ev.severity === 'critical' ? '严重' : '警告'}
                              </span>
                            )}
                            {typeMeta && (
                              <span className="g-badge g-badge-gray">{typeMeta.shortLabel}</span>
                            )}
                            <span className="v-alert-log-title">{ev.title}</span>
                          </div>
                          <span className="v-alert-log-time geist-mono">
                            {formatDateTime(ev.triggered_at)}
                          </span>
                        </div>

                        <div className="v-alert-log-detail">
                          <span className="v-alert-log-kv geist-mono">
                            指标 <strong>{ev.metric_value}</strong>
                          </span>
                          <span className="v-alert-meta-sep">·</span>
                          <span className="v-alert-log-kv geist-mono">
                            阈值 <strong>{ev.threshold_value}</strong>
                          </span>
                          {ev.message && (
                            <>
                              <span className="v-alert-meta-sep">·</span>
                              <span className="v-alert-log-msg">{ev.message}</span>
                            </>
                          )}
                        </div>

                        {!ev.delivered && ev.delivery_error && (
                          <div className="v-alert-log-error geist-mono" role="note">
                            <AlertCircle size={12} />
                            <span>失败原因：{ev.delivery_error}</span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                {filteredEvents.length > 10 && (
                  <div className="v-alert-log-more">
                    <button
                      type="button"
                      className="g-btn g-btn-ghost g-btn-sm"
                      onClick={() => setShowAllLogs((prev) => !prev)}
                    >
                      {showAllLogs
                        ? '收起部分日志'
                        : `展开全部 ${filteredEvents.length} 条记录`}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      )}
    </div>
  );
};

export default ProjectAlertsSection;
