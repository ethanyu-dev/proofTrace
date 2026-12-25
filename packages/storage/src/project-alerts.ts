import type {
  ProjectAlertEvaluationOutcome,
  ProjectAlertEventRecord,
  ProjectAlertRuleRecord,
  ProjectConfig,
} from '@prooftrace/protocol';
import type { AnalyticsStore, ControlPlaneStore } from './interfaces.js';
import type { MetricsRegistry, StructuredLogger } from './observability/index.js';
import { mergeErrorIssuesList } from './stability-compute.js';
import { mergeSecurityIncidentsList } from './security-compute.js';

export interface ProjectAlertDeliveryPayload {
  project_id: string;
  project_name: string;
  rule_id: string;
  rule_name: string;
  rule_type: ProjectAlertRuleRecord['rule_type'];
  severity: 'warning' | 'critical';
  title: string;
  message: string;
  fingerprint: string;
  metric_value: string;
  threshold_value: string;
  console_url?: string;
}

export async function deliverProjectAlert(
  rule: Pick<ProjectAlertRuleRecord, 'channel' | 'webhook_url'>,
  payload: ProjectAlertDeliveryPayload,
  fetchFn: typeof fetch = fetch
): Promise<{ delivered: boolean; error: string }> {
  try {
    const body =
      rule.channel === 'feishu'
        ? {
            msg_type: 'interactive',
            card: {
              header: {
                template: payload.severity === 'critical' ? 'red' : 'orange',
                title: {
                  tag: 'plain_text',
                  content: `[ProofTrace · ${payload.project_name}] ${payload.title}`,
                },
              },
              elements: [
                {
                  tag: 'markdown',
                  content: [
                    `**规则**：${payload.rule_name} (\`${payload.rule_type}\`)`,
                    `**当前指标**：\`${payload.metric_value}\`（阈值：\`${payload.threshold_value}\`）`,
                    `**详情**：${payload.message}`,
                    payload.console_url ? `[前往控制台排查](${payload.console_url})` : '',
                  ]
                    .filter(Boolean)
                    .join('\n'),
                },
              ],
            },
          }
        : {
            source: 'prooftrace',
            event: 'project_alert',
            ...payload,
            triggered_at: new Date().toISOString(),
          };

    const res = await fetchFn(rule.webhook_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      return { delivered: false, error: `HTTP ${res.status}` };
    }
    if (rule.channel === 'feishu') {
      const json = (await res.json().catch(() => null)) as {
        code?: number;
        StatusCode?: number;
        msg?: string;
      } | null;
      if (json && typeof json.code === 'number' && json.code !== 0) {
        return { delivered: false, error: `Feishu code ${json.code}: ${json.msg || 'error'}` };
      }
      if (json && typeof json.StatusCode === 'number' && json.StatusCode !== 0) {
        return {
          delivered: false,
          error: `Feishu StatusCode ${json.StatusCode}: ${json.msg || 'error'}`,
        };
      }
    }
    return { delivered: true, error: '' };
  } catch (err) {
    return {
      delivered: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function testProjectAlertRule(params: {
  project: ProjectConfig;
  rule: ProjectAlertRuleRecord;
  controlPlane: ControlPlaneStore;
  publicConsoleUrl?: string;
  fetchFn?: typeof fetch;
}): Promise<ProjectAlertEventRecord> {
  const { project, rule, controlPlane, publicConsoleUrl, fetchFn } = params;
  const baseUrl = (publicConsoleUrl || '').replace(/\/+$/, '');
  const consoleUrl = baseUrl
    ? `${baseUrl}/projects/${encodeURIComponent(project.id)}/stability/issues`
    : undefined;
  const payload: ProjectAlertDeliveryPayload = {
    project_id: project.id,
    project_name: project.name,
    rule_id: rule.id,
    rule_name: rule.name,
    rule_type: rule.rule_type,
    severity: 'warning',
    title: `测试通知 · ${rule.name}`,
    message: `这是一条来自 ProofTrace 稳定性告警通道的测试消息（规则类型：${rule.rule_type}）。`,
    fingerprint: `test:${rule.id}`,
    metric_value: 'test',
    threshold_value: 'ok',
    console_url: consoleUrl,
  };
  const delivery = await deliverProjectAlert(rule, payload, fetchFn);
  return controlPlane.recordProjectAlertEvent({
    rule_id: rule.id,
    project_id: project.id,
    rule_type: rule.rule_type,
    severity: 'warning',
    title: payload.title,
    message: payload.message,
    fingerprint: payload.fingerprint,
    metric_value: payload.metric_value,
    threshold_value: payload.threshold_value,
    delivered: delivery.delivered,
    delivery_error: delivery.error,
  });
}

/**
 * Evaluates all enabled project stability alert rules (`error_regression`, `error_spike`,
 * `api_degradation`, `vitals_regression`), respects cooldown windows, delivers notifications,
 * and records delivery audit logs.
 */
export async function evaluateProjectAlertRules(params: {
  project: ProjectConfig;
  analytics: AnalyticsStore;
  controlPlane: ControlPlaneStore;
  publicConsoleUrl?: string;
  fetchFn?: typeof fetch;
  ignoreCooldown?: boolean;
}): Promise<ProjectAlertEvaluationOutcome> {
  const { project, analytics, controlPlane, publicConsoleUrl, fetchFn, ignoreCooldown } = params;
  const rules = (await controlPlane.listProjectAlertRules(project.id)).filter((r) => r.enabled);
  const nowMs = Date.now();
  const baseUrl = (publicConsoleUrl || '').replace(/\/+$/, '');
  const triggered_events: ProjectAlertEventRecord[] = [];

  for (const rule of rules) {
    if (!ignoreCooldown && rule.last_triggered_at) {
      const lastMs = Date.parse(rule.last_triggered_at);
      if (Number.isFinite(lastMs) && nowMs - lastMs < rule.cooldown_minutes * 60_000) {
        continue;
      }
    }

    const fromTsMs = nowMs - Math.max(1, rule.window_minutes) * 60_000;
    const toTsMs = nowMs + 60_000;

    let candidate: Omit<
      ProjectAlertDeliveryPayload,
      'project_id' | 'project_name' | 'rule_id' | 'rule_name' | 'rule_type'
    > | null = null;

    if (rule.rule_type === 'error_regression') {
      const filter = {
        projectId: project.id,
        fromTsMs,
        toTsMs,
        status: 'regressed' as const,
        brand: rule.brand_filter || undefined,
        moduleKey: rule.module_filter || undefined,
        limit: 10,
      };
      const aggs = await analytics.getErrorIssuesAggregates(filter);
      const metas =
        aggs.length > 0
          ? await controlPlane.listErrorIssuesMeta(
              project.id,
              aggs.map((a) => a.fingerprint)
            )
          : [];
      const list = mergeErrorIssuesList(filter, aggs, metas);
      const top = list.items[0];
      if (top) {
        candidate = {
          severity: 'critical',
          title: `已解决错误回归：${top.title.slice(0, 72)}`,
          message: `指纹 ${top.fingerprint} 在最近 ${rule.window_minutes} 分钟内再次触发 ${top.occurrences} 次（影响 ${top.affected_actors} 人，版本 ${top.last_seen_release || 'unknown'}）。`,
          fingerprint: top.fingerprint,
          metric_value: `${top.occurrences} events / ${top.affected_actors} users`,
          threshold_value: '0 regressions',
          console_url: baseUrl
            ? `${baseUrl}/projects/${encodeURIComponent(project.id)}/stability/issues/${encodeURIComponent(top.fingerprint)}`
            : undefined,
        };
      }
    } else if (rule.rule_type === 'error_spike') {
      const filter = {
        projectId: project.id,
        fromTsMs,
        toTsMs,
        status: 'open' as const,
        brand: rule.brand_filter || undefined,
        moduleKey: rule.module_filter || undefined,
        sortBy: 'occurrences' as const,
        limit: 10,
      };
      const aggs = await analytics.getErrorIssuesAggregates(filter);
      const metas =
        aggs.length > 0
          ? await controlPlane.listErrorIssuesMeta(
              project.id,
              aggs.map((a) => a.fingerprint)
            )
          : [];
      const list = mergeErrorIssuesList(filter, aggs, metas);
      const totalErrors = list.items.reduce((acc, it) => acc + it.occurrences, 0);
      const top = list.items[0];
      if (top && totalErrors >= Math.max(1, rule.threshold_count)) {
        candidate = {
          severity: totalErrors >= rule.threshold_count * 2 ? 'critical' : 'warning',
          title: `前端异常激增（${totalErrors} 次）`,
          message: `最近 ${rule.window_minutes} 分钟共捕获 ${totalErrors} 次活跃异常，Top 问题：${top.title.slice(0, 80)}（${top.occurrences} 次 / ${top.affected_actors} 人）。`,
          fingerprint: top.fingerprint,
          metric_value: `${totalErrors} errors`,
          threshold_value: `>= ${rule.threshold_count}`,
          console_url: baseUrl
            ? `${baseUrl}/projects/${encodeURIComponent(project.id)}/stability/issues/${encodeURIComponent(top.fingerprint)}`
            : undefined,
        };
      }
    } else if (rule.rule_type === 'api_degradation') {
      const health = await analytics.getApiHealthReport({
        projectId: project.id,
        fromTsMs,
        toTsMs,
        brand: rule.brand_filter || undefined,
        moduleKey: rule.module_filter || undefined,
        query: rule.api_route_filter || undefined,
        sortBy: 'error_rate',
        limit: 20,
      });
      const minSamples = Math.max(1, rule.threshold_count);
      const bad = health.endpoints.find(
        (ep) =>
          ep.raw_samples >= minSamples &&
          ((rule.threshold_rate_pct > 0 && ep.error_rate_pct >= rule.threshold_rate_pct) ||
            (rule.threshold_latency_ms > 0 && ep.p95_ms >= rule.threshold_latency_ms))
      );
      if (bad) {
        const isCrit =
          bad.http_5xx_rate_pct >= Math.max(1, rule.threshold_rate_pct) ||
          bad.error_rate_pct >= rule.threshold_rate_pct * 2;
        candidate = {
          severity: isCrit ? 'critical' : 'warning',
          title: `API 健康劣化：${bad.method} ${bad.api_route}`,
          message: `最近 ${rule.window_minutes} 分钟共 ${bad.weighted_requests} 次估算请求，综合异常率 ${bad.error_rate_pct}%（5xx: ${bad.http_5xx_count}，业务错: ${bad.biz_err_count}），P95 延迟 ${bad.p95_ms}ms。`,
          fingerprint: `${bad.method}:${bad.api_route}`,
          metric_value: `err ${bad.error_rate_pct}% / P95 ${bad.p95_ms}ms`,
          threshold_value: `err >= ${rule.threshold_rate_pct}% or P95 >= ${rule.threshold_latency_ms}ms`,
          console_url: baseUrl
            ? `${baseUrl}/projects/${encodeURIComponent(project.id)}/stability/api?method=${encodeURIComponent(bad.method)}&route=${encodeURIComponent(bad.api_route)}`
            : undefined,
        };
      }
    } else if (rule.rule_type === 'vitals_regression') {
      const vitals = await analytics.getWebVitalsSummary({
        projectId: project.id,
        fromTsMs,
        toTsMs,
        brand: rule.brand_filter || undefined,
        moduleKey: rule.module_filter || undefined,
      });
      const minSamples = Math.max(1, rule.threshold_count);
      const lcp = vitals.metrics.find((m) => m.metric === 'LCP');
      const inp = vitals.metrics.find((m) => m.metric === 'INP');
      const breached =
        (lcp &&
          lcp.sample_count >= minSamples &&
          (lcp.p75 >= rule.threshold_latency_ms ||
            (rule.threshold_rate_pct > 0 && lcp.poor_pct >= rule.threshold_rate_pct)))
          ? lcp
          : inp &&
              inp.sample_count >= minSamples &&
              (inp.p75 >= Math.min(rule.threshold_latency_ms, 500) ||
                (rule.threshold_rate_pct > 0 && inp.poor_pct >= rule.threshold_rate_pct))
            ? inp
            : null;
      if (breached) {
        candidate = {
          severity: breached.rating === 'poor' ? 'critical' : 'warning',
          title: `Core Web Vitals 退化：${breached.metric} P75 = ${breached.p75}ms`,
          message: `最近 ${rule.window_minutes} 分钟采集 ${breached.sample_count} 条 ${breached.metric} 样本，P75 达到 ${breached.p75}ms，Poor 占比 ${breached.poor_pct}%。`,
          fingerprint: `vital:${breached.metric}`,
          metric_value: `P75 ${breached.p75}ms / Poor ${breached.poor_pct}%`,
          threshold_value: `>= ${rule.threshold_latency_ms}ms or Poor >= ${rule.threshold_rate_pct}%`,
          console_url: baseUrl
            ? `${baseUrl}/projects/${encodeURIComponent(project.id)}/stability/vitals`
            : undefined,
        };
      }
    } else if (
      rule.rule_type === 'security_incident_critical' ||
      rule.rule_type === 'supply_chain_anomaly' ||
      rule.rule_type === 'auth_attack_spike' ||
      rule.rule_type === 'api_abuse_spike'
    ) {
      const categoryFilter =
        rule.rule_type === 'supply_chain_anomaly'
          ? undefined
          : rule.rule_type === 'auth_attack_spike'
            ? ('auth_account' as const)
            : rule.rule_type === 'api_abuse_spike'
              ? ('api_abuse' as const)
              : undefined;
      const filter = {
        projectId: project.id,
        fromTsMs,
        toTsMs,
        status: 'open' as const,
        category: categoryFilter,
        sortBy: 'max_risk_score' as const,
        limit: 20,
      };
      const aggs = await analytics.getSecurityIncidentsAggregates(filter);
      const metas =
        aggs.length > 0
          ? await controlPlane.listSecurityIncidentsMeta(
              project.id,
              aggs.map((a) => a.fingerprint)
            )
          : [];
      const list = mergeSecurityIncidentsList(filter, aggs, metas);
      const matchingItems =
        rule.rule_type === 'security_incident_critical'
          ? list.items.filter((i) => i.severity === 'critical' || i.severity === 'high')
          : rule.rule_type === 'supply_chain_anomaly'
            ? list.items.filter(
                (i) =>
                  i.category === 'supply_chain' ||
                  i.category === 'xss_csp' ||
                  i.category === 'phishing_clickjack'
              )
            : list.items;
      const totalHits = matchingItems.reduce((acc, it) => acc + it.occurrences, 0);
      const top = matchingItems[0];
      const minCount =
        rule.rule_type === 'security_incident_critical' ? Math.max(1, rule.threshold_count || 1) : Math.max(1, rule.threshold_count);
      if (top && totalHits >= minCount) {
        const labelMap: Record<string, string> = {
          security_incident_critical: '高危网络安全事件告警',
          supply_chain_anomaly: '前端供应链 / CSP / 钓鱼异常',
          auth_attack_spike: '账号撞库 / 认证攻击突增',
          api_abuse_spike: 'API 越权枚举 / 滥用突增',
        };
        candidate = {
          severity:
            top.severity === 'critical' || totalHits >= minCount * 2 ? 'critical' : 'warning',
          title: `${labelMap[rule.rule_type]}：${top.title.slice(0, 72)}`,
          message: `最近 ${rule.window_minutes} 分钟共捕获 ${totalHits} 次匹配安全信号（最高风险分 ${top.max_risk_score}，影响 ${top.affected_actors} 个账号 / ${top.unique_ip_hashes} 个 IP 哈希，可信级 ${top.trust_tier}）。`,
          fingerprint: top.fingerprint,
          metric_value: `${totalHits} events / risk ${top.max_risk_score}`,
          threshold_value: `>= ${minCount}`,
          console_url: baseUrl
            ? `${baseUrl}/projects/${encodeURIComponent(project.id)}/security/incidents/${encodeURIComponent(top.fingerprint)}`
            : undefined,
        };
      }
    }

    if (!candidate) continue;

    const nowIso = new Date().toISOString();
    if (ignoreCooldown) {
      await controlPlane.markProjectAlertRuleTriggered(project.id, rule.id, nowIso);
    } else {
      const claimed = await controlPlane.claimProjectAlertRuleTrigger(
        project.id,
        rule.id,
        nowIso,
        rule.cooldown_minutes
      );
      if (!claimed) {
        // Another replica already claimed this rule within the cooldown window
        continue;
      }
    }

    const payload: ProjectAlertDeliveryPayload = {
      project_id: project.id,
      project_name: project.name,
      rule_id: rule.id,
      rule_name: rule.name,
      rule_type: rule.rule_type,
      ...candidate,
    };
    const delivery = await deliverProjectAlert(rule, payload, fetchFn);
    const eventRecord = await controlPlane.recordProjectAlertEvent({
      rule_id: rule.id,
      project_id: project.id,
      rule_type: rule.rule_type,
      severity: payload.severity,
      title: payload.title,
      message: payload.message,
      fingerprint: payload.fingerprint,
      metric_value: payload.metric_value,
      threshold_value: payload.threshold_value,
      delivered: delivery.delivered,
      delivery_error: delivery.error,
      triggered_at: nowIso,
    });
    triggered_events.push(eventRecord);
  }

  return {
    evaluated_rules: rules.length,
    triggered_events,
  };
}

export interface ProjectAlertsCycleResult {
  projects_checked: number;
  evaluated_rules: number;
  triggered_events: ProjectAlertEventRecord[];
  errors: Array<{ project_id: string; error: string }>;
  duration_ms: number;
}

/**
 * Evaluates enabled project stability alert rules across all projects that currently have
 * at least one enabled rule. Per-project failures are isolated so one bad project never stalls others.
 */
export async function runProjectAlertsEvaluationCycle(params: {
  analytics: AnalyticsStore;
  controlPlane: ControlPlaneStore;
  publicConsoleUrl?: string;
  fetchFn?: typeof fetch;
  ignoreCooldown?: boolean;
  logger?: StructuredLogger;
  metrics?: MetricsRegistry;
}): Promise<ProjectAlertsCycleResult> {
  const { analytics, controlPlane, publicConsoleUrl, fetchFn, ignoreCooldown, logger, metrics } =
    params;
  const startedAt = performance.now();
  const projectIds = await controlPlane.listProjectIdsWithEnabledAlertRules();
  const triggered_events: ProjectAlertEventRecord[] = [];
  const errors: Array<{ project_id: string; error: string }> = [];
  let evaluated_rules = 0;

  const evalCounter = metrics?.counter(
    'prooftrace_project_alert_rules_evaluated_total',
    'Total project stability alert rule evaluations'
  );
  const triggerCounter = metrics?.counter(
    'prooftrace_project_alert_events_triggered_total',
    'Total project stability alert notifications triggered'
  );

  for (const projectId of projectIds) {
    try {
      const project = await controlPlane.getProjectById(projectId);
      if (!project) continue;
      const outcome = await evaluateProjectAlertRules({
        project,
        analytics,
        controlPlane,
        publicConsoleUrl,
        fetchFn,
        ignoreCooldown,
      });
      evaluated_rules += outcome.evaluated_rules;
      evalCounter?.inc({ project_id: project.id }, outcome.evaluated_rules);
      for (const ev of outcome.triggered_events) {
        triggered_events.push(ev);
        triggerCounter?.inc({
          project_id: project.id,
          rule_type: ev.rule_type,
          delivered: ev.delivered ? 'true' : 'false',
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push({ project_id: projectId, error: message });
      logger?.warn('Project stability alert evaluation failed for project', {
        project_id: projectId,
        err,
      });
    }
  }

  const duration_ms = Number((performance.now() - startedAt).toFixed(2));
  if (triggered_events.length > 0 || errors.length > 0) {
    logger?.info('Project stability alert cycle finished', {
      projects_checked: projectIds.length,
      evaluated_rules,
      triggered_count: triggered_events.length,
      error_count: errors.length,
      duration_ms,
    });
  }

  return {
    projects_checked: projectIds.length,
    evaluated_rules,
    triggered_events,
    errors,
    duration_ms,
  };
}

export interface ProjectAlertSchedulerHandle {
  stop: () => void;
  runNow: () => Promise<ProjectAlertsCycleResult | null>;
}

/**
 * Starts a re-entrancy-safe background interval loop that periodically evaluates all enabled
 * project stability alert rules. Multi-replica safe via atomic DB cooldown claiming.
 */
export function startProjectAlertScheduler(params: {
  analytics: AnalyticsStore;
  controlPlane: ControlPlaneStore;
  intervalMs?: number;
  initialDelayMs?: number;
  publicConsoleUrl?: string;
  fetchFn?: typeof fetch;
  logger?: StructuredLogger;
  metrics?: MetricsRegistry;
}): ProjectAlertSchedulerHandle {
  const rawInterval = params.intervalMs ?? 60_000;
  const intervalMs = Number.isFinite(rawInterval) ? Math.max(100, rawInterval) : 60_000;
  const rawInitial = params.initialDelayMs;
  const initialDelayMs =
    rawInitial !== undefined && Number.isFinite(rawInitial)
      ? Math.max(0, rawInitial)
      : Math.min(15_000, intervalMs);
  let stopped = false;
  let running = false;

  const tick = async (): Promise<ProjectAlertsCycleResult | null> => {
    if (stopped || running) return null;
    running = true;
    try {
      return await runProjectAlertsEvaluationCycle({
        analytics: params.analytics,
        controlPlane: params.controlPlane,
        publicConsoleUrl: params.publicConsoleUrl,
        fetchFn: params.fetchFn,
        logger: params.logger,
        metrics: params.metrics,
      });
    } catch (err) {
      params.logger?.warn('Project stability alert scheduler tick failed', { err });
      return null;
    } finally {
      running = false;
    }
  };

  let initTimer: ReturnType<typeof setTimeout> | null = null;
  if (initialDelayMs > 0) {
    initTimer = setTimeout(() => {
      initTimer = null;
      void tick();
    }, initialDelayMs);
    initTimer.unref();
  }

  const intervalTimer = setInterval(() => {
    void tick();
  }, intervalMs);
  intervalTimer.unref();

  return {
    stop: () => {
      stopped = true;
      if (initTimer) {
        clearTimeout(initTimer);
        initTimer = null;
      }
      clearInterval(intervalTimer);
    },
    runNow: () => tick(),
  };
}
