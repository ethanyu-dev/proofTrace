import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  Code2,
  Loader2,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { SecurityAgentToolTraceStep } from '@prooftrace/protocol';
import { formatDuration } from './format';

export interface ActiveToolCallItem {
  id: string;
  tool: string;
  label: string;
  argsSummary: string;
}

export const TOOL_DISPLAY_LABELS: Record<string, string> = {
  get_overview_metrics: '项目总览指标',
  run_funnel: '转化漏斗计算',
  get_funnel_step_sessions: '漏斗人群会话定位',
  get_user_activity_summary: '用户活跃时长分析',
  get_module_usage_breakdown: '模块耗时与写操作统计',
  compare_cohorts: '群组横向对比',
  search_sessions: '会话与录屏检索',
  get_behavior_narrative: '用户行为轨迹还原',
  get_session_narrative: '会话行为取证还原',
  triage_error_issues: '前端异常排查',
  get_api_health_report: '接口健康度检查',
  get_web_vitals_report: '页面性能与体验分析',
  get_semantic_catalog: '语义目录读取',
  run_readonly_sql: '只读 SQL 专项查询',
  list_security_incidents: '安全事件检索',
  get_actor_risk_profile: '风险实体画像',
  get_automation_cluster_detail: '异常聚类取证',
};

function formatPrettyArgs(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '{}') return '';
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && Object.keys(parsed).length === 0) {
      return '';
    }
    return JSON.stringify(parsed, null, 2);
  } catch {
    return trimmed;
  }
}

function StepArgsDisclosure({ rawArgs }: { rawArgs: string }) {
  const [open, setOpen] = useState(false);
  const formatted = formatPrettyArgs(rawArgs);
  if (!formatted) return null;

  return (
    <div className="ag-trace-args">
      <button
        type="button"
        className="ag-trace-args-btn"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Code2 size={11} />
        {open ? '收起参数' : '查看参数'}
      </button>
      {open && <pre className="ag-trace-args-pre geist-mono">{formatted}</pre>}
    </div>
  );
}

export interface ToolTracePanelProps {
  steps: SecurityAgentToolTraceStep[];
  activeTools?: ActiveToolCallItem[];
  liveStatus?: string;
  running?: boolean;
  defaultOpen?: boolean;
  modelName?: string;
  promptTokens?: number;
  completionTokens?: number;
  /** Optional custom heading override (e.g. for SecurityView) */
  heading?: string;
  testId?: string;
}

export const ToolTracePanel: React.FC<ToolTracePanelProps> = ({
  steps,
  activeTools = [],
  liveStatus,
  running = false,
  defaultOpen = false,
  modelName,
  promptTokens = 0,
  completionTokens = 0,
  heading,
  testId = 'tool-trace-panel',
}) => {
  const [open, setOpen] = useState(defaultOpen);

  const totalTools = steps.length + activeTools.length;
  if (!running && totalTools === 0) {
    return null;
  }

  const failedCount = steps.filter((s) => !s.ok).length;
  const totalDurationMs = steps.reduce((sum, s) => sum + (Number.isFinite(s.duration_ms) ? s.duration_ms : 0), 0);
  const totalTokens = promptTokens + completionTokens;
  const canExpand = totalTools > 0;

  const summaryLabel = (() => {
    if (running) {
      return liveStatus || '正在分析…';
    }
    if (heading) {
      return `${heading}（${steps.length} 步）`;
    }
    return `已调用 ${steps.length} 次工具`;
  })();

  return (
    <div
      className={`ag-trace ${running ? 'is-running' : ''} ${open ? 'is-open' : ''}`}
      data-testid={testId}
    >
      <button
        type="button"
        className="ag-trace-trigger"
        aria-expanded={canExpand ? open : undefined}
        disabled={!canExpand}
        onClick={() => {
          if (canExpand) setOpen((v) => !v);
        }}
        data-testid={`${testId}-toggle`}
      >
        <span className="ag-trace-trigger-left">
          {running ? (
            <Loader2 size={13} className="v-spin ag-trace-ico-running" />
          ) : failedCount > 0 ? (
            <AlertCircle size={13} className="ag-trace-ico-warn" />
          ) : (
            <CheckCircle2 size={13} className="ag-trace-ico-ok" />
          )}
          <span className="ag-trace-summary-text">{summaryLabel}</span>
          {running && totalTools > 0 && (
            <span className="ag-trace-pill tabular-nums">
              <Wrench size={10} />
              {steps.length}/{totalTools}
            </span>
          )}
          {!running && totalDurationMs > 0 && (
            <span className="ag-trace-meta-sep tabular-nums">
              {formatDuration(totalDurationMs)}
            </span>
          )}
          {!running && failedCount > 0 && (
            <span className="g-badge g-badge-amber" style={{ padding: '0 6px', fontSize: 10.5 }}>
              {failedCount} 项失败
            </span>
          )}
        </span>

        <span className="ag-trace-trigger-right">
          {!running && modelName && (
            <span className="ag-trace-model geist-mono" title={modelName}>
              {modelName.includes(':') ? modelName.split(':').slice(1).join(':') : modelName}
            </span>
          )}
          {canExpand && (
            <ChevronRight
              size={14}
              className={`ag-trace-chevron ${open ? 'rotated' : ''}`}
              aria-hidden="true"
            />
          )}
        </span>
      </button>

      {open && canExpand && (
        <div className="ag-trace-body" data-testid={`${testId}-body`}>
          <div className="ag-trace-list">
            {steps.map((step, idx) => {
              const displayName = TOOL_DISPLAY_LABELS[step.tool] ?? step.tool;
              return (
                <div
                  key={`done-${idx}-${step.tool}`}
                  className={`ag-trace-step ${step.ok ? 'is-ok' : 'is-err'}`}
                >
                  <div className="ag-trace-step-head">
                    <span className="ag-trace-step-title">
                      {step.ok ? (
                        <CheckCircle2 size={12} className="ag-trace-ico-ok" />
                      ) : (
                        <XCircle size={12} className="ag-trace-ico-err" />
                      )}
                      <strong>{displayName}</strong>
                      {displayName !== step.tool && (
                        <code className="ag-trace-tool-code geist-mono">{step.tool}</code>
                      )}
                    </span>
                    <span className="ag-trace-step-dur geist-mono tabular-nums">
                      {formatDuration(step.duration_ms)}
                    </span>
                  </div>
                  {step.result_summary && (
                    <div className={`ag-trace-step-res ${step.ok ? '' : 'is-err'}`}>
                      {step.result_summary}
                    </div>
                  )}
                  <StepArgsDisclosure rawArgs={step.args_summary} />
                </div>
              );
            })}

            {activeTools.map((item) => {
              const displayName = TOOL_DISPLAY_LABELS[item.tool] ?? item.tool;
              return (
                <div key={`active-${item.id}`} className="ag-trace-step is-running">
                  <div className="ag-trace-step-head">
                    <span className="ag-trace-step-title">
                      <Loader2 size={12} className="v-spin ag-trace-ico-running" />
                      <strong>{displayName}</strong>
                      {displayName !== item.tool && (
                        <code className="ag-trace-tool-code geist-mono">{item.tool}</code>
                      )}
                    </span>
                    <span className="ag-trace-step-dur">执行中…</span>
                  </div>
                  <StepArgsDisclosure rawArgs={item.argsSummary} />
                </div>
              );
            })}
          </div>

          {!running && (modelName || totalTokens > 0) && (
            <div className="ag-trace-foot geist-mono">
              {modelName && <span>模型 {modelName}</span>}
              {totalTokens > 0 && (
                <span>
                  Tokens {totalTokens.toLocaleString()} (in {promptTokens.toLocaleString()} / out{' '}
                  {completionTokens.toLocaleString()})
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
