import React, { useEffect, useState } from 'react';
import {
  ArrowDown, ArrowRight, ArrowUp, Check, ChevronDown, ChevronRight, Clock, Code2,
  FileText, LayoutTemplate, MousePointer2, Play, Plus, Trash2, UserCheck,
} from 'lucide-react';
import type { FunnelRequest, FunnelResult, FunnelStepInput, SessionSummary } from '@prooftrace/protocol';
import { consoleApi, type SchemaResponse } from './api';
import {
  buildFunnelRequest, dropCount, largestDrop, MAX_STEPS, stepDescription, templateDraft, templates,
  validateDraft, windows, type FunnelDraft,
} from './funnel';
import { AnalysisIntro, type IntroNavigation } from './AnalysisIntro';
import { FunnelTemplates } from './FunnelTemplates';
import './funnel.css';

interface FunnelProps {
  projectId: string;
  schema: SchemaResponse | null;
  refreshVersion?: number;
  intro?: IntroNavigation & { step: 1 | 2 };
  onInspectActor: (id: string) => void;
  onInspectSession: (session: SessionSummary) => void;
  onAuthExpired: (err: unknown) => void;
}

interface Report {
  draft: FunnelDraft;
  request: FunnelRequest;
  result: FunnelResult;
  version: number;
}

const stepTypes = {
  '$pageview': { icon: FileText, name: '访问页面' },
  custom: { icon: MousePointer2, name: '自定义事件' },
  '$identify': { icon: UserCheck, name: '绑定身份' },
};

function StepEditor({ step, index, names, update, move, count, remove, close }: {
  step: FunnelStepInput;
  index: number;
  names: string[];
  update: (s: FunnelStepInput) => void;
  move: (to: number) => void;
  count: number;
  remove: () => void;
  close: () => void;
}) {
  const custom = step.event_type === 'custom';
  const value = custom ? step.event_name : step.url_path;
  const changeValue = (next: string) => {
    // A template caption can become misleading when its match condition changes.
    const label = Object.values(templates).some(t => t.steps.some(s => s === step))
      ? undefined : step.label;
    update(custom ? { event_type: 'custom', event_name: next, label } : { event_type: '$pageview', url_path: next, label });
  };
  return (
    <div className="fn-editor">
      <label>事件类型
        <select className="g-select" value={step.event_type}
          onChange={e => update({ event_type: e.target.value as keyof typeof stepTypes })}>
          {Object.entries(stepTypes).map(([value, type]) =>
            <option key={value} value={value}>{type.name} · {value}</option>
          )}
        </select>
      </label>
      {step.event_type === '$identify' ? (
        <span>匹配 SDK 调用 <code>identify()</code> 上报的身份事件。</span>
      ) : (
        <label>{custom ? '事件名' : '页面路径'}
          <input className="g-input geist-mono" value={value ?? ''} maxLength={custom ? 128 : 512}
            list={custom ? 'fn-project-events' : undefined}
            placeholder={custom ? '选择或输入事件名' : '如 /pricing，留空匹配任意页面'}
            onChange={e => changeValue(e.target.value)} />
        </label>
      )}
      {custom && (
        <>
          <datalist id="fn-project-events">
            {names.map(name => <option key={name} value={name} />)}
          </datalist>
          {names.length ? (
            <div className="fn-actions">
              {names.slice(0, 3).map(name =>
                <button type="button" key={name} className="fn-suggestion geist-mono"
                  title={name} onClick={() => changeValue(name)}>{name}</button>
              )}
            </div>
          ) : <span>项目暂未提供事件选项，可填写 tracker.track 的事件名。</span>}
        </>
      )}
      <label>显示名称（可选）
        <input className="g-input" maxLength={128} value={step.label ?? ''} placeholder={stepDescription(step)}
          onChange={e => update({ ...step, label: e.target.value })} />
      </label>
      <div className="fn-actions">
        <button type="button" className="g-btn g-btn-sm" aria-label="上移步骤" title="上移步骤"
          disabled={index === 0} onClick={() => move(index - 1)}><ArrowUp size={14} /></button>
        <button type="button" className="g-btn g-btn-sm" aria-label="下移步骤" title="下移步骤"
          disabled={index === count - 1} onClick={() => move(index + 1)}><ArrowDown size={14} /></button>
        <button type="button" className="g-btn g-btn-ghost g-btn-sm" disabled={count === 1}
          onClick={remove}><Trash2 size={13} />移除</button>
        <button type="button" className="g-btn g-btn-sm fn-end" onClick={close}><Check size={13} />完成</button>
      </div>
    </div>
  );
}

export function FunnelView({
  projectId, schema, refreshVersion = 0, onAuthExpired, intro, ...links
}: FunnelProps) {
  const defaultTemplate = projectId === 'proj_demo' ? templates.checkout : templates.login;
  const [draft, setDraft] = useState<FunnelDraft>(() => templateDraft(defaultTemplate));
  const [choosing, setChoosing] = useState(false);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [customWindow, setCustomWindow] = useState(false);
  const [submitted, setSubmitted] = useState<FunnelDraft>(draft);
  const [snapshot, setReport] = useState<Report | null>(null);
  const report = snapshot?.version === refreshVersion ? snapshot : null;
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const { steps, days, seconds } = draft;
  const names = schema?.project_id === projectId ? schema.events.map(e => e.event_name) : null;
  const template = Object.values(templates).find(t => steps === t.steps);
  const unlisted = names && steps.findIndex(s => s.event_type === 'custom' &&
    s.event_name?.trim() && !names.includes(s.event_name.trim()));
  const invalid = validateDraft(draft);
  const dirty = report && JSON.stringify(draft) !== JSON.stringify(report.draft);

  useEffect(() => {
    let active = true;
    const request = buildFunnelRequest(projectId, submitted, Date.now());
    setLoading(true);
    setError('');
    consoleApi.runFunnel(request).then(result => {
      if (active) setReport({ result, draft: submitted, request, version: refreshVersion });
    }).catch(err => {
      if (!active) return;
      onAuthExpired(err);
      setError('分析失败，请检查项目权限或网络后重新运行。');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [projectId, submitted, refreshVersion, onAuthExpired]);

  const editSteps = (next: FunnelStepInput[], active: number | null) => {
    setDraft({ ...draft, steps: next });
    setEditing(active);
  };

  const run = () => {
    if (invalid || loading) return;
    setEditing(null);
    setStepsOpen(false);
    setSubmitted({ ...draft });
    intro?.onNavigate(2);
  };

  return (
    <div className="fn-layout">
      {intro && (
        <AnalysisIntro {...intro} onChoose={() => setChoosing(true)}
          pending={!report || !!dirty || !!error || loading} loading={loading} invalid={invalid} run={run} />
      )}
      {choosing && (
        <FunnelTemplates initial={template ?? defaultTemplate} names={names}
          onClose={() => setChoosing(false)}
          onApply={next => {
            const missing = next.steps.findIndex(s => s.event_type === 'custom' && !s.event_name?.trim());
            setDraft(next);
            setStepsOpen(true);
            setCustomWindow(false);
            setEditing(missing < 0 ? null : missing);
            setChoosing(false);
            intro?.onNavigate(2);
          }} />
      )}
      <form className="g-card fn-builder" data-open={stepsOpen} onSubmit={e => {
        e.preventDefault();
        run();
      }}>
        <div className="v-card-head">
          <span className="v-card-title">{template?.name ?? '自定义步骤'}</span>
          <button className="g-btn g-btn-sm fn-toggle" type="button" aria-expanded={stepsOpen}
            onClick={() => setStepsOpen(!stepsOpen)}>
            {stepsOpen ? '收起步骤' : `编辑 ${steps.length} 步`}<ChevronDown size={13} />
          </button>
          <button className="g-btn g-btn-sm" type="button" aria-haspopup="dialog"
            onClick={() => setChoosing(true)}>
            <LayoutTemplate size={14} />业务模板<ChevronDown size={13} />
          </button>
        </div>
        <ol className="fn-steps">
          {steps.map((step, i) => {
            const { icon: Icon, name } = stepTypes[step.event_type as keyof typeof stepTypes];
            const expanded = editing === i;
            return (
              <li key={i}>
                <button type="button" className="fn-step" aria-expanded={expanded}
                  onClick={() => setEditing(expanded ? null : i)}>
                  <span className="fn-index geist-mono">{i + 1}</span>
                  <span>
                    <strong>{step.label?.trim() || name}</strong>
                    <span className="fn-key geist-mono"><Icon size={12} />{stepDescription(step)}</span>
                  </span>
                  {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                </button>
                {expanded && (
                  <StepEditor step={step} index={i} names={names ?? []} count={steps.length}
                    update={s => editSteps(steps.map((old, j) => j === i ? s : old), i)}
                    move={to => {
                      const next = [...steps];
                      [next[i], next[to]] = [next[to], next[i]];
                      editSteps(next, to);
                    }}
                    remove={() => editSteps(steps.filter((_, j) => j !== i), null)}
                    close={() => setEditing(null)} />
                )}
              </li>
            );
          })}
        </ol>
        <div className="fn-add">
          <button type="button" className="g-btn g-btn-ghost" disabled={steps.length >= MAX_STEPS}
            onClick={() => editSteps([...steps, { event_type: 'custom' }], steps.length)}>
            <Plus size={14} />添加步骤
          </button>
          <span className="geist-mono">{steps.length} / {MAX_STEPS}</span>
        </div>
        <div className="fn-options">
          <label>统计范围
            <select className="g-select" value={days} onChange={e => setDraft({ ...draft, days: Number(e.target.value) })}>
              <option value="1">近 24 小时</option><option value="7">近 7 天</option><option value="30">近 30 天</option>
            </select>
          </label>
          <label>转化窗口
            <select className="g-select" value={customWindow ? 'custom' : seconds} onChange={e => {
              setCustomWindow(e.target.value === 'custom');
              if (e.target.value !== 'custom') setDraft({ ...draft, seconds: e.target.value });
            }}>
              {Array.from(windows, ([value, text]) => <option key={value} value={value}>{text}</option>)}
              <option value="custom">自定义秒数</option>
            </select>
          </label>
          {customWindow && <label className="fn-wide">窗口秒数
            <input className="g-input geist-mono" type="number" value={seconds} min="10" max="2592000" step="1"
              onChange={e => setDraft({ ...draft, seconds: e.target.value })} />
          </label>}
          {invalid && <span className="fn-wide fn-warn" role="status">{invalid}</span>}
          {!invalid && unlisted !== null && unlisted >= 0 && (
            <div className="fn-wide fn-actions">
              <span className="fn-warn">项目未收录第 {unlisted + 1} 步的事件名。</span>
              <button type="button" className="g-btn g-btn-sm" onClick={() => {
                setStepsOpen(true);
                setEditing(unlisted);
              }}>核对事件</button>
            </div>
          )}
          {!invalid && Number(seconds) > days * 86400 && <span className="fn-wide fn-warn">转化窗口超过统计范围，只统计范围内的事件。</span>}
          <button className="g-btn g-btn-primary fn-wide" disabled={loading || !!invalid}>
            <Play size={13} />{loading ? '分析中…' : '运行分析'}
          </button>
        </div>
      </form>
      <div className="fn-output" aria-busy={loading}>
        {error && <div className="fn-message fn-warn" role="alert">{error}{report && ' 下方保留上次成功的结果。'}</div>}
        {dirty && !loading && (
          <div className="fn-message fn-warn" role="status">
            条件已修改，下方仍为上次结果。
            <button className="g-btn g-btn-sm" onClick={() => {
              setDraft(report.draft);
              setCustomWindow(!windows.has(Number(report.draft.seconds)));
              setEditing(null);
            }}>还原条件</button>
          </div>
        )}
        {report ? (
          <FunnelReport key={report.request.to_ts_ms} report={report} onAuthExpired={onAuthExpired}
            {...links} editFirst={() => {
              setStepsOpen(true);
              setEditing(0);
            }} />
        ) : loading && <div className="g-card v-empty" role="status">正在计算转化率…</div>}
      </div>
    </div>
  );
}

type InspectionProps = Pick<FunnelProps, 'onInspectActor' | 'onInspectSession' | 'onAuthExpired'>;

function RelatedSessions({ projectId, days, eventName, onInspectActor, onInspectSession, onAuthExpired }:
  InspectionProps & { projectId: string; days: number; eventName: string }) {
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle');

  async function load() {
    setStatus('loading');
    try {
      const result = await consoleApi.listSessions({ projectId, eventName, hours: days * 24, limit: 5 });
      setSessions(result.sessions);
      setStatus('idle');
    } catch (err) {
      onAuthExpired(err);
      setStatus('error');
    }
  }

  return (
    <div className="fn-related">
      <div className="fn-actions">
        <code className="geist-mono">{eventName}</code>
        <button type="button" className="g-btn g-btn-sm fn-end" disabled={status === 'loading'}
          aria-expanded={!!sessions} onClick={() => sessions ? setSessions(null) : void load()}>
          {sessions ? '收起会话' : status === 'loading' ? '查询中…' : '查看相关会话'}
          <ChevronDown size={13} />
        </button>
      </div>
      {status === 'error' && <p role="alert">查询会话失败，请重试。</p>}
      {sessions && (
        <>
          <p>仅按此事件名查询近 {days} 天的会话，最多 5 条，可能包含已完成转化的用户。</p>
          {sessions.length === 0 && <p role="status">暂未找到相关会话。</p>}
          {sessions.map(s => (
            <div key={s.session_id} className="fn-actions fn-sample">
              <button type="button" disabled={!s.resolved_actor_id} className="fn-actor geist-mono"
                onClick={() => onInspectActor(s.resolved_actor_id)}>
                <UserCheck size={14} />{s.resolved_actor_id || '未知用户'}
              </button>
              {s.js_error_count + s.api_error_count > 0 && <span className="g-badge g-badge-amber">有异常</span>}
              <button type="button" className="g-btn g-btn-ghost g-btn-sm fn-end"
                title={s.session_id} onClick={() => onInspectSession(s)}>
                {s.has_replay ? '查看回放' : '查看会话'}<ArrowRight size={13} />
              </button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function FunnelReport({ report, editFirst, ...links }: InspectionProps & { report: Report; editFirst: () => void }) {
  const { result: { steps, window_seconds }, request, draft } = report;
  const biggest = largestDrop(steps);
  const [selected, select] = useState(biggest || steps.length - 1);
  const [showRequest, setShowRequest] = useState(false);
  const first = steps[0];
  const last = steps[steps.length - 1];
  const prev = steps[selected - 1];
  const current = steps[selected];
  const eventName = request.steps[prev ? selected - 1 : selected]?.event_name;
  const losses = dropCount(steps, selected);
  const windowText = windows.get(window_seconds) ?? `${window_seconds} 秒`;
  return (
    <section className="g-card fn-report" data-testid="funnel-results">
      <div className="v-card-head">
        <span className="v-card-title">转化概览</span>
        <span className="fn-context"><Clock size={13} />近 {draft.days} 天 · {windowText}内完成</span>
        <button className="g-btn g-btn-sm g-btn-ghost fn-end" aria-expanded={showRequest}
          onClick={() => setShowRequest(!showRequest)}><Code2 size={14} />请求参数</button>
      </div>
      {showRequest && <pre className="v-log-json geist-mono">POST /api/funnel{'\n'}{JSON.stringify(request, null, 2)}</pre>}
      {!first?.actors_reached ? (
        <div className="fn-empty">
          <FileText size={24} />
          <h3>还没有用户进入漏斗</h3>
          <p>近 {draft.days} 天没有匹配首步「{first?.label}」的事件。请核对页面路径、事件名或扩大统计范围。</p>
          <button type="button" className="g-btn" onClick={editFirst}>检查第一步</button>
        </div>
      ) : (
        <>
          <div className="fn-metrics">
            <div>总转化率<strong>{last.conversion_from_start_pct}%</strong></div>
            <div>进入用户<strong>{first.actors_reached.toLocaleString()}</strong></div>
            <div>完成用户<strong>{last.actors_reached.toLocaleString()}</strong></div>
          </div>
          <div className="fn-actions fn-legend">
            <span className="fn-solid" />累计转化率
            <span className="fn-hatch" />较上步流失
            <span className="fn-end">选择步骤查看详情</span>
          </div>
          <div className="fn-scroll">
            <div className="fn-chart" style={{ '--steps': steps.length } as React.CSSProperties}>
              {steps.map((step, i) => {
                const pct = step.conversion_from_start_pct;
                const loss = dropCount(steps, i);
                return (
                  <button key={step.step} className="fn-column" type="button" aria-pressed={selected === i}
                    title={step.label} onClick={() => select(i)}
                    aria-label={`第 ${step.step} 步 ${step.label}，到达 ${step.actors_reached} 人，累计转化 ${pct}%，较上步流失 ${loss} 人`}>
                    <strong className="geist-mono">{pct}%</strong>
                    <span className="fn-count tabular-nums">{step.actors_reached.toLocaleString()} 人</span>
                    <span className="fn-track" aria-hidden="true">
                      <span className="fn-hatch" style={{ flexBasis: `${(steps[i - 1]?.conversion_from_start_pct ?? pct) - pct}%` }} />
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
              {selected === biggest && biggest > 0 && <span className="g-badge g-badge-amber">流失最多</span>}
              <strong>{prev ? `${prev.label} → ${current.label}` : current.label}</strong>
              <span className="fn-end tabular-nums">
                {prev ? <>流失 <b>{losses}</b> 人 · 较上步转化 {prev.actors_reached ? current.conversion_from_prev_pct + '%' : '—'}</>
                  : `进入漏斗 ${first.actors_reached} 人`}
              </span>
            </div>
            {prev && losses > 0 && (
              prev.dropoff_errors.length > 0 ? (
                <>
                  <p>以下异常与流失用户有关，具体原因需结合会话核实。</p>
                  {prev.dropoff_errors.map((err, i) => (
                    <div className="fn-actions fn-error" key={i}>
                      <code className="geist-mono">{err.message || err.event_name}</code>
                      <span className="fn-end">{err.affected_actors} 人遇到</span>
                    </div>
                  ))}
                </>
              ) : <p>接口未返回这段流失的关联异常。</p>
            )}
            {eventName && <RelatedSessions key={selected} {...links} eventName={eventName}
              projectId={request.project_id} days={draft.days} />}
          </div>
        </>
      )}
    </section>
  );
}
