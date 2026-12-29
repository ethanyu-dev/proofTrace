import React, { useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  Clock,
  Code2,
  FileText,
  UserCheck,
} from 'lucide-react';
import type {
  FunnelRequest,
  FunnelResult,
  FunnelStepOutcome,
  FunnelStepSessionsResult,
  SessionSummary,
} from '@prooftrace/protocol';
import { consoleApi } from './api';
import {
  dropCount,
  largestDrop,
  windows,
  type FunnelDraft,
} from './funnel';
import './funnel.css';

export interface FunnelReportData {
  result: FunnelResult;
  draft: FunnelDraft;
  request: FunnelRequest;
  version: number;
}

interface InspectionProps {
  onInspectActor: (id: string) => void;
  onInspectSession: (session: SessionSummary) => void;
  onAuthExpired: (err: unknown) => void;
}

function StepSessionsPanel({
  request,
  stepIndex,
  hasLosses,
  onInspectActor,
  onInspectSession,
  onAuthExpired,
}: InspectionProps & {
  request: FunnelRequest;
  stepIndex: number; // 1-based
  hasLosses: boolean;
}) {
  const canInspectDropped = stepIndex >= 2;
  const defaultOutcome: FunnelStepOutcome = canInspectDropped && hasLosses ? 'dropped' : 'converted';
  const [outcome, setOutcome] = useState<FunnelStepOutcome>(defaultOutcome);
  const [data, setData] = useState<FunnelStepSessionsResult | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle');

  async function load(targetOutcome: FunnelStepOutcome) {
    setOutcome(targetOutcome);
    setStatus('loading');
    try {
      const result = await consoleApi.getFunnelStepSessions({
        ...request,
        step_index: stepIndex,
        outcome: targetOutcome,
        limit: 15,
      });
      setData(result);
      setStatus('idle');
    } catch (err) {
      onAuthExpired(err);
      setStatus('error');
    }
  }

  const labelText =
    outcome === 'dropped' ? '精准流失会话' : stepIndex === 1 ? '进入漏斗会话' : '精准转化会话';

  return (
    <div className="fn-related" data-testid="funnel-step-sessions">
      <div className="fn-actions">
        {canInspectDropped ? (
          <div className="g-segmented">
            <button
              type="button"
              className={outcome === 'dropped' ? 'active' : ''}
              onClick={() => {
                if (data) void load('dropped');
                else setOutcome('dropped');
              }}
            >
              流失人群
            </button>
            <button
              type="button"
              className={outcome === 'converted' ? 'active' : ''}
              onClick={() => {
                if (data) void load('converted');
                else setOutcome('converted');
              }}
            >
              转化人群
            </button>
          </div>
        ) : (
          <span className="g-badge g-badge-blue">进入人群</span>
        )}
        <button
          type="button"
          className="g-btn g-btn-sm fn-end"
          disabled={status === 'loading'}
          aria-expanded={!!data}
          onClick={() => (data ? setData(null) : void load(outcome))}
        >
          {data ? '收起会话' : status === 'loading' ? '查询中…' : `查看${labelText}`}
          <ChevronDown size={13} />
        </button>
      </div>
      {status === 'error' && <p role="alert">查询精准人群会话失败，请重试。</p>}
      {data && (
        <>
          <p>
            复用当前漏斗时间窗与身份归并口径：共匹配 <strong>{data.total_actors}</strong> 位
            {data.outcome === 'dropped' ? '在此步流失的' : '到达此步的'}用户
            {data.sessions.length > 0 ? `，展示最近 ${data.sessions.length} 条会话。` : '。'}
          </p>
          {data.sessions.length === 0 && <p role="status">暂未找到匹配的会话记录。</p>}
          {data.sessions.map((s) => (
            <div key={s.session_id} className="fn-actions fn-sample">
              <button
                type="button"
                disabled={!s.resolved_actor_id}
                className="fn-actor geist-mono"
                onClick={() => onInspectActor(s.resolved_actor_id)}
              >
                <UserCheck size={14} />
                {s.resolved_actor_id || '未知用户'}
              </button>
              <span className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                {s.entry_path} → {s.exit_path}
              </span>
              {s.js_error_count + s.api_error_count > 0 && (
                <span className="g-badge g-badge-amber">
                  {s.js_error_count + s.api_error_count} 异常
                </span>
              )}
              <button
                type="button"
                className="g-btn g-btn-ghost g-btn-sm fn-end"
                title={s.session_id}
                onClick={() => onInspectSession(s)}
              >
                {s.has_replay ? '查看回放' : '查看会话'}
                <ArrowRight size={13} />
              </button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

export function FunnelReport({
  report,
  title = '转化概览',
  extraActions,
  ...links
}: InspectionProps & {
  report: FunnelReportData;
  title?: string;
  extraActions?: React.ReactNode;
}) {
  const {
    result: { steps, window_seconds },
    request,
    draft,
  } = report;
  const biggest = largestDrop(steps);
  const [selected, select] = useState(biggest || Math.max(0, steps.length - 1));
  const [showRequest, setShowRequest] = useState(false);
  const first = steps[0];
  const last = steps[steps.length - 1];
  const prev = steps[selected - 1];
  const current = steps[selected];
  const losses = dropCount(steps, selected);
  const windowText = windows.get(window_seconds) ?? `${window_seconds} 秒`;

  return (
    <section className="g-card fn-report" data-testid="funnel-results">
      <div className="v-card-head">
        <span className="v-card-title">{title}</span>
        <span className="fn-context">
          <Clock size={13} />近 {draft.days} 天 · {windowText}内完成
          {draft.brand ? ` · brand=${draft.brand}` : ''}
          {draft.runtime_mode ? ` · ${draft.runtime_mode}` : ''}
        </span>
        <div className="fn-actions fn-end">
          {extraActions}
          <button
            type="button"
            className="g-btn g-btn-sm g-btn-ghost"
            aria-expanded={showRequest}
            onClick={() => setShowRequest(!showRequest)}
          >
            <Code2 size={14} />
            请求参数
          </button>
        </div>
      </div>
      {showRequest && (
        <pre className="v-log-json geist-mono">
          POST /api/funnel{'\n'}
          {JSON.stringify(request, null, 2)}
        </pre>
      )}
      {!first?.actors_reached ? (
        <div className="fn-empty">
          <FileText size={24} />
          <h3>还没有用户进入漏斗</h3>
          <p>
            近 {draft.days} 天没有匹配首步「{first?.label}」的事件。请核对页面路径、事件名或扩大统计范围。
          </p>
        </div>
      ) : (
        <>
          <div className="fn-metrics">
            <div>
              总转化率<strong>{last.conversion_from_start_pct}%</strong>
            </div>
            <div>
              进入用户<strong>{first.actors_reached.toLocaleString()}</strong>
            </div>
            <div>
              完成用户<strong>{last.actors_reached.toLocaleString()}</strong>
            </div>
          </div>
          <div className="fn-actions fn-legend">
            <span className="fn-solid" />
            累计转化率
            <span className="fn-hatch" />
            较上步流失
            <span className="fn-end">选择步骤查看详情</span>
          </div>
          <div className="fn-scroll">
            <div className="fn-chart" style={{ '--steps': steps.length } as React.CSSProperties}>
              {steps.map((step, i) => {
                const pct = step.conversion_from_start_pct;
                const loss = dropCount(steps, i);
                return (
                  <button
                    key={step.step}
                    className="fn-column"
                    type="button"
                    aria-pressed={selected === i}
                    title={step.label}
                    onClick={() => select(i)}
                    aria-label={`第 ${step.step} 步 ${step.label}，到达 ${step.actors_reached} 人，累计转化 ${pct}%，较上步流失 ${loss} 人`}
                  >
                    <strong className="geist-mono">{pct}%</strong>
                    <span className="fn-count tabular-nums">{step.actors_reached.toLocaleString()} 人</span>
                    <span className="fn-track" aria-hidden="true">
                      <span
                        className="fn-hatch"
                        style={{
                          flexBasis: `${(steps[i - 1]?.conversion_from_start_pct ?? pct) - pct}%`,
                        }}
                      />
                      <span className="fn-solid" style={{ flexBasis: `${pct}%` }} />
                    </span>
                    <span className="fn-label">{step.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="fn-detail" aria-live="polite">
            <div className="fn-actions">
              {selected === biggest && biggest > 0 && (
                <span className="g-badge g-badge-amber">流失最多</span>
              )}
              <strong>{prev ? `${prev.label} → ${current.label}` : current.label}</strong>
              <span className="fn-end tabular-nums">
                {prev ? (
                  <>
                    流失 <b>{losses}</b> 人 · 较上步转化{' '}
                    {prev.actors_reached ? current.conversion_from_prev_pct + '%' : '—'}
                  </>
                ) : (
                  `进入漏斗 ${first.actors_reached} 人`
                )}
              </span>
            </div>
            {prev && losses > 0 &&
              (prev.dropoff_errors.length > 0 ? (
                <>
                  <p>以下异常与流失用户有关，具体原因需结合会话核实。</p>
                  {prev.dropoff_errors.map((err, i) => (
                    <div className="fn-actions fn-error" key={i}>
                      <code className="geist-mono">{err.message || err.event_name}</code>
                      <span className="fn-end">{err.affected_actors} 人遇到</span>
                    </div>
                  ))}
                </>
              ) : (
                <p>该流失窗口内未检测到关联异常。</p>
              ))}
            <StepSessionsPanel
              key={`${selected}:${losses}`}
              {...links}
              request={request}
              stepIndex={selected + 1}
              hasLosses={losses > 0}
            />
          </div>
        </>
      )}
    </section>
  );
}
