import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  FileText,
  Link2,
  MousePointer2,
  Play,
  Plus,
  Sparkles,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import type {
  FunnelPropFilter,
  FunnelRequest,
  FunnelResult,
  FunnelStepInput,
  FunnelStepOutcome,
  FunnelStepSessionsResult,
  SavedAnalysisRecord,
  SessionSummary,
} from '@prooftrace/protocol';
import { consoleApi, type SchemaResponse } from './api';
import { buildProjectFunnelPath } from './routes';
import {
  buildFunnelRequest,
  decodeFunnelDraftParam,
  defaultFunnelDraft,
  draftFromSavedAnalysis,
  dropCount,
  encodeFunnelDraftParam,
  largestDrop,
  MAX_STEPS,
  specFromFunnelDraft,
  stepDescription,
  validateDraft,
  windows,
  type FunnelDraft,
} from './funnel';
import './funnel.css';

interface FunnelProps {
  projectId: string;
  schema: SchemaResponse | null;
  refreshVersion?: number;
  urlDraftParam?: string | null;
  onOpenAgent?: () => void;
  onInspectActor: (id: string) => void;
  onInspectSession: (session: SessionSummary) => void;
  onAuthExpired: (err: unknown) => void;
}

export interface FunnelReportData {
  draft: FunnelDraft;
  request: FunnelRequest;
  result: FunnelResult;
  version: number;
}

const stepTypes = {
  $pageview: { icon: FileText, name: '访问页面' },
  custom: { icon: MousePointer2, name: '自定义事件' },
  $identify: { icon: UserCheck, name: '绑定身份' },
};

function readInitialDraftFromUrl(param: string | null | undefined, fallback: FunnelDraft): FunnelDraft {
  try {
    const raw =
      param !== undefined ? param : new URLSearchParams(window.location.search).get('f');
    return decodeFunnelDraftParam(raw) ?? fallback;
  } catch {
    return fallback;
  }
}

function StepEditor({
  step,
  index,
  names,
  update,
  move,
  count,
  remove,
  close,
}: {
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
  const isPageview = step.event_type === '$pageview';
  const isPrefixMode = isPageview && Boolean(step.url_path_prefix);
  const pathValue = isPrefixMode ? step.url_path_prefix ?? '' : step.url_path ?? '';
  const propFilters = step.prop_filters ?? [];

  const updatePropFilters = (next: FunnelPropFilter[]) => {
    update({
      ...step,
      prop_filters: next.length > 0 ? next : undefined,
    });
  };

  return (
    <div className="fn-editor">
      <label>
        事件类型
        <select
          className="g-select"
          value={step.event_type}
          onChange={(e) => update({ event_type: e.target.value as keyof typeof stepTypes })}
        >
          {Object.entries(stepTypes).map(([val, type]) => (
            <option key={val} value={val}>
              {type.name} · {val}
            </option>
          ))}
        </select>
      </label>

      {step.event_type === '$identify' ? (
        <span>
          匹配 SDK 调用 <code>identify()</code> 上报的身份事件。
        </span>
      ) : custom ? (
        <>
          <label>
            事件名
            <input
              className="g-input geist-mono"
              value={step.event_name ?? ''}
              maxLength={128}
              list="fn-project-events"
              placeholder="选择或输入事件名"
              onChange={(e) => update({ ...step, event_name: e.target.value })}
            />
          </label>
          <datalist id="fn-project-events">
            {names.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          {names.length ? (
            <div className="fn-actions">
              {names.slice(0, 4).map((name) => (
                <button
                  type="button"
                  key={name}
                  className="fn-suggestion geist-mono"
                  title={name}
                  onClick={() => update({ ...step, event_name: name })}
                >
                  {name}
                </button>
              ))}
            </div>
          ) : (
            <span>项目暂未收录自定义事件，可手填 tracker.track 的事件名。</span>
          )}
        </>
      ) : (
        <>
          <div className="fn-actions">
            <span style={{ fontSize: 12 }}>路径匹配方式</span>
            <div className="g-segmented fn-end">
              <button
                type="button"
                className={!isPrefixMode ? 'active' : ''}
                onClick={() =>
                  update({
                    ...step,
                    url_path: pathValue || undefined,
                    url_path_prefix: undefined,
                  })
                }
              >
                精确
              </button>
              <button
                type="button"
                className={isPrefixMode ? 'active' : ''}
                onClick={() =>
                  update({
                    ...step,
                    url_path: undefined,
                    url_path_prefix: pathValue || '/',
                  })
                }
              >
                前缀
              </button>
            </div>
          </div>
          <label>
            {isPrefixMode ? '路径前缀' : '页面路径'}
            <input
              className="g-input geist-mono"
              value={pathValue}
              maxLength={512}
              placeholder={isPrefixMode ? '如 /pricing 匹配 /pricing/*' : '如 /pricing，留空匹配任意页面'}
              onChange={(e) =>
                update(
                  isPrefixMode
                    ? { ...step, url_path: undefined, url_path_prefix: e.target.value }
                    : { ...step, url_path_prefix: undefined, url_path: e.target.value }
                )
              }
            />
          </label>
        </>
      )}

      {/* Optional props_str filters */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div className="fn-actions">
          <span>属性筛选（props_str，可选）</span>
          <button
            type="button"
            className="g-btn g-btn-ghost g-btn-sm fn-end"
            disabled={propFilters.length >= 6}
            onClick={() =>
              updatePropFilters([...propFilters, { key: '', op: 'eq', value: '' }])
            }
          >
            <Plus size={12} />
            添加属性条件
          </button>
        </div>
        {propFilters.map((pf, fi) => (
          <div key={fi} style={{ display: 'grid', gridTemplateColumns: '1fr 74px 1fr auto', gap: 6 }}>
            <input
              className="g-input geist-mono"
              placeholder="key (如 api_path)"
              value={pf.key}
              onChange={(e) =>
                updatePropFilters(
                  propFilters.map((old, j) => (j === fi ? { ...old, key: e.target.value } : old))
                )
              }
            />
            <select
              className="g-select geist-mono"
              aria-label="属性匹配操作符"
              value={pf.op}
              onChange={(e) =>
                updatePropFilters(
                  propFilters.map((old, j) =>
                    j === fi ? { ...old, op: e.target.value as FunnelPropFilter['op'] } : old
                  )
                )
              }
            >
              <option value="eq">=</option>
              <option value="neq">!=</option>
              <option value="contains">含</option>
            </select>
            <input
              className="g-input geist-mono"
              placeholder="值"
              value={pf.value}
              onChange={(e) =>
                updatePropFilters(
                  propFilters.map((old, j) => (j === fi ? { ...old, value: e.target.value } : old))
                )
              }
            />
            <button
              type="button"
              className="g-btn g-btn-ghost g-btn-sm"
              aria-label="移除属性条件"
              onClick={() => updatePropFilters(propFilters.filter((_, j) => j !== fi))}
            >
              <X size={12} />
            </button>
          </div>
        ))}
      </div>

      <label>
        显示名称（可选）
        <input
          className="g-input"
          maxLength={128}
          value={step.label ?? ''}
          placeholder={stepDescription(step)}
          onChange={(e) => update({ ...step, label: e.target.value })}
        />
      </label>
      <div className="fn-actions">
        <button
          type="button"
          className="g-btn g-btn-sm"
          aria-label="上移步骤"
          title="上移步骤"
          disabled={index === 0}
          onClick={() => move(index - 1)}
        >
          <ArrowUp size={14} />
        </button>
        <button
          type="button"
          className="g-btn g-btn-sm"
          aria-label="下移步骤"
          title="下移步骤"
          disabled={index === count - 1}
          onClick={() => move(index + 1)}
        >
          <ArrowDown size={14} />
        </button>
        <button
          type="button"
          className="g-btn g-btn-ghost g-btn-sm"
          disabled={count === 1}
          onClick={remove}
        >
          <Trash2 size={13} />
          移除
        </button>
        <button type="button" className="g-btn g-btn-sm fn-end" onClick={close}>
          <Check size={13} />
          完成
        </button>
      </div>
    </div>
  );
}

export function FunnelView({
  projectId,
  schema,
  refreshVersion = 0,
  urlDraftParam,
  onOpenAgent,
  onAuthExpired,
  ...links
}: FunnelProps) {
  const [draft, setDraft] = useState<FunnelDraft>(() =>
    readInitialDraftFromUrl(urlDraftParam, defaultFunnelDraft(projectId))
  );
  const [stepsOpen, setStepsOpen] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [customWindow, setCustomWindow] = useState(() => !windows.has(Number(draft.seconds)));
  const [submitted, setSubmitted] = useState<FunnelDraft>(draft);
  const [snapshot, setReport] = useState<FunnelReportData | null>(null);
  const report = snapshot?.version === refreshVersion ? snapshot : null;
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [savedFunnels, setSavedFunnels] = useState<SavedAnalysisRecord[]>([]);
  const [savingOpen, setSavingOpen] = useState(false);
  const [savingBusy, setSavingBusy] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [saveNotice, setSaveNotice] = useState('');

  // React to deep links (`?f=...`) sent from AI Analytics funnel cards
  useEffect(() => {
    if (!urlDraftParam) return;
    const decoded = decodeFunnelDraftParam(urlDraftParam);
    if (!decoded) return;
    setDraft(decoded);
    setSubmitted(decoded);
    setCustomWindow(!windows.has(Number(decoded.seconds)));
    setEditing(null);
  }, [urlDraftParam]);

  // Load project-shared saved funnels from ControlPlane
  useEffect(() => {
    let active = true;
    void consoleApi
      .listSavedAnalyses(projectId, 'funnel')
      .then((res) => {
        if (active) setSavedFunnels(res.items);
      })
      .catch((err) => {
        if (active) onAuthExpired(err);
      });
    return () => {
      active = false;
    };
  }, [projectId, refreshVersion, onAuthExpired]);

  const { steps, days, seconds } = draft;
  const names = schema?.project_id === projectId ? schema.events.map((e) => e.event_name) : null;
  const unlisted =
    names &&
    steps.findIndex(
      (s) => s.event_type === 'custom' && s.event_name?.trim() && !names.includes(s.event_name.trim())
    );
  const invalid = validateDraft(draft);
  const dirty = report && JSON.stringify(draft) !== JSON.stringify(report.draft);

  useEffect(() => {
    let active = true;
    const request = buildFunnelRequest(projectId, submitted, Date.now());
    setLoading(true);
    setError('');
    consoleApi
      .runFunnel(request)
      .then((result) => {
        if (active) setReport({ result, draft: submitted, request, version: refreshVersion });
      })
      .catch((err) => {
        if (!active) return;
        onAuthExpired(err);
        setError('分析失败，请检查项目权限或网络后重新运行。');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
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
  };

  const handleSaveFunnel = async () => {
    if (invalid || !saveName.trim() || savingBusy) return;
    setSavingBusy(true);
    setSaveNotice('');
    try {
      const { item } = await consoleApi.createSavedAnalysis(projectId, {
        name: saveName.trim(),
        kind: 'funnel',
        spec: specFromFunnelDraft(draft),
      });
      setSavedFunnels((prev) => [item, ...prev.filter((x) => x.id !== item.id)]);
      setSaveName('');
      setSavingOpen(false);
      setSaveNotice(`已保存「${item.name}」到项目共享分析`);
      window.setTimeout(() => setSaveNotice(''), 2500);
    } catch (err) {
      onAuthExpired(err);
      setSaveNotice(err instanceof Error ? err.message : '保存漏斗失败');
    } finally {
      setSavingBusy(false);
    }
  };

  const handleDeleteSavedFunnel = async (item: SavedAnalysisRecord) => {
    try {
      await consoleApi.deleteSavedAnalysis(projectId, item.id);
      setSavedFunnels((prev) => prev.filter((x) => x.id !== item.id));
    } catch (err) {
      onAuthExpired(err);
      setSaveNotice(err instanceof Error ? err.message : '删除失败');
    }
  };

  return (
    <div className="fn-layout">
      <form
        className="g-card fn-builder"
        data-open={stepsOpen}
        onSubmit={(e) => {
          e.preventDefault();
          run();
        }}
      >
        <div className="v-card-head">
          <span className="v-card-title">漏斗条件</span>
          <button
            className="g-btn g-btn-sm fn-toggle"
            type="button"
            aria-expanded={stepsOpen}
            onClick={() => setStepsOpen(!stepsOpen)}
          >
            {stepsOpen ? '收起步骤' : `编辑 ${steps.length} 步`}
            <ChevronDown size={13} />
          </button>
          {onOpenAgent && (
            <button
              className="g-btn g-btn-sm"
              type="button"
              onClick={onOpenAgent}
              title="直接用自然语言让 AI 分析师构建并排查漏斗"
            >
              <Sparkles size={13} />
              AI 生成漏斗
            </button>
          )}
        </div>

        {savedFunnels.length > 0 && (
          <div className="fn-saved-bar">
            <span className="fn-saved-label">项目共享已存漏斗（团队可见）</span>
            <div className="fn-actions">
              {savedFunnels.map((item) => {
                const parsed = draftFromSavedAnalysis(item);
                if (!parsed) return null;
                return (
                  <span key={item.id} className="fn-saved-chip">
                    <button
                      type="button"
                      className="fn-saved-load"
                      title={item.description || `由 ${item.created_by_name || '成员'} 保存`}
                      onClick={() => {
                        setDraft(parsed);
                        setCustomWindow(!windows.has(Number(parsed.seconds)));
                        setEditing(null);
                        setSubmitted(parsed);
                      }}
                    >
                      {item.name}
                    </button>
                    <button
                      type="button"
                      className="fn-saved-del"
                      aria-label={`删除已存漏斗 ${item.name}`}
                      onClick={() => void handleDeleteSavedFunnel(item)}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
          </div>
        )}

        <ol className="fn-steps">
          {steps.map((step, i) => {
            const { icon: Icon, name } = stepTypes[step.event_type as keyof typeof stepTypes];
            const expanded = editing === i;
            return (
              <li key={i}>
                <button
                  type="button"
                  className="fn-step"
                  aria-expanded={expanded}
                  onClick={() => setEditing(expanded ? null : i)}
                >
                  <span className="fn-index geist-mono">{i + 1}</span>
                  <span>
                    <strong>{step.label?.trim() || name}</strong>
                    <span className="fn-key geist-mono">
                      <Icon size={12} />
                      {stepDescription(step)}
                    </span>
                  </span>
                  {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                </button>
                {expanded && (
                  <StepEditor
                    step={step}
                    index={i}
                    names={names ?? []}
                    count={steps.length}
                    update={(s) => editSteps(steps.map((old, j) => (j === i ? s : old)), i)}
                    move={(to) => {
                      const next = [...steps];
                      [next[i], next[to]] = [next[to], next[i]];
                      editSteps(next, to);
                    }}
                    remove={() => editSteps(steps.filter((_, j) => j !== i), null)}
                    close={() => setEditing(null)}
                  />
                )}
              </li>
            );
          })}
        </ol>
        <div className="fn-add">
          <button
            type="button"
            className="g-btn g-btn-ghost"
            disabled={steps.length >= MAX_STEPS}
            onClick={() => editSteps([...steps, { event_type: 'custom' }], steps.length)}
          >
            <Plus size={14} />
            添加步骤
          </button>
          <span className="geist-mono">
            {steps.length} / {MAX_STEPS}
          </span>
        </div>
        <div className="fn-options">
          <label>
            统计范围
            <select
              className="g-select"
              value={days}
              onChange={(e) => setDraft({ ...draft, days: Number(e.target.value) })}
            >
              <option value="1">近 24 小时</option>
              <option value="7">近 7 天</option>
              <option value="30">近 30 天</option>
            </select>
          </label>
          <label>
            转化窗口
            <select
              className="g-select"
              value={customWindow ? 'custom' : seconds}
              onChange={(e) => {
                setCustomWindow(e.target.value === 'custom');
                if (e.target.value !== 'custom') setDraft({ ...draft, seconds: e.target.value });
              }}
            >
              {Array.from(windows, ([value, text]) => (
                <option key={value} value={value}>
                  {text}
                </option>
              ))}
              <option value="custom">自定义秒数</option>
            </select>
          </label>
          {customWindow && (
            <label className="fn-wide">
              窗口秒数
              <input
                className="g-input geist-mono"
                type="number"
                value={seconds}
                min="10"
                max="2592000"
                step="1"
                onChange={(e) => setDraft({ ...draft, seconds: e.target.value })}
              />
            </label>
          )}
          <label>
            品牌筛选（可选）
            <input
              className="g-input geist-mono"
              placeholder="如 novita"
              value={draft.brand ?? ''}
              onChange={(e) => setDraft({ ...draft, brand: e.target.value })}
            />
          </label>
          <label>
            运行模式（可选）
            <select
              className="g-select"
              value={draft.runtime_mode ?? ''}
              onChange={(e) => setDraft({ ...draft, runtime_mode: e.target.value })}
            >
              <option value="">全部</option>
              <option value="standalone">standalone</option>
              <option value="wujie">wujie</option>
            </select>
          </label>
          {invalid && (
            <span className="fn-wide fn-warn" role="status">
              {invalid}
            </span>
          )}
          {!invalid && unlisted !== null && unlisted >= 0 && (
            <div className="fn-wide fn-actions">
              <span className="fn-warn">项目未收录第 {unlisted + 1} 步的事件名。</span>
              <button
                type="button"
                className="g-btn g-btn-sm"
                onClick={() => {
                  setStepsOpen(true);
                  setEditing(unlisted);
                }}
              >
                核对事件
              </button>
            </div>
          )}
          {!invalid && Number(seconds) > days * 86400 && (
            <span className="fn-wide fn-warn">转化窗口超过统计范围，只统计范围内的事件。</span>
          )}
          <button className="g-btn g-btn-primary fn-wide" disabled={loading || !!invalid}>
            <Play size={13} />
            {loading ? '分析中…' : '运行分析'}
          </button>
          <div className="fn-wide fn-actions">
            {savingOpen ? (
              <>
                <input
                  className="g-input"
                  style={{ flex: 1 }}
                  placeholder="漏斗名称，如：支付核心路径"
                  maxLength={64}
                  value={saveName}
                  onChange={(e) => setSaveName(e.target.value)}
                />
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  disabled={!saveName.trim() || !!invalid || savingBusy}
                  onClick={() => void handleSaveFunnel()}
                >
                  {savingBusy ? '保存中…' : '保存'}
                </button>
                <button
                  type="button"
                  className="g-btn g-btn-sm g-btn-ghost"
                  onClick={() => {
                    setSavingOpen(false);
                    setSaveName('');
                  }}
                >
                  取消
                </button>
              </>
            ) : (
              <button
                type="button"
                className="g-btn g-btn-ghost g-btn-sm"
                disabled={!!invalid}
                onClick={() => setSavingOpen(true)}
              >
                <Bookmark size={13} />
                保存到项目共享漏斗
              </button>
            )}
          </div>
          {saveNotice && (
            <span className="fn-wide" style={{ fontSize: 12, color: 'var(--ds-blue-900)' }}>
              {saveNotice}
            </span>
          )}
        </div>
      </form>
      <div className="fn-output" aria-busy={loading}>
        {error && (
          <div className="fn-message fn-warn" role="alert">
            {error}
            {report && ' 下方保留上次成功的结果。'}
          </div>
        )}
        {dirty && !loading && (
          <div className="fn-message fn-warn" role="status">
            条件已修改，下方仍为上次结果。
            <button
              className="g-btn g-btn-sm"
              onClick={() => {
                setDraft(report.draft);
                setCustomWindow(!windows.has(Number(report.draft.seconds)));
                setEditing(null);
              }}
            >
              还原条件
            </button>
          </div>
        )}
        {report ? (
          <FunnelReport
            key={report.request.to_ts_ms}
            report={report}
            onAuthExpired={onAuthExpired}
            {...links}
            editFirst={() => {
              setStepsOpen(true);
              setEditing(0);
            }}
          />
        ) : (
          loading && (
            <div className="g-card v-empty" role="status">
              正在计算转化率…
            </div>
          )
        )}
      </div>
    </div>
  );
}

type InspectionProps = Pick<FunnelProps, 'onInspectActor' | 'onInspectSession' | 'onAuthExpired'>;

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
  editFirst,
  extraActions,
  ...links
}: InspectionProps & {
  report: FunnelReportData;
  title?: string;
  editFirst?: () => void;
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
  const [copiedShare, setCopiedShare] = useState(false);
  const first = steps[0];
  const last = steps[steps.length - 1];
  const prev = steps[selected - 1];
  const current = steps[selected];
  const losses = dropCount(steps, selected);
  const windowText = windows.get(window_seconds) ?? `${window_seconds} 秒`;

  const copyShareUrl = () => {
    const encoded = encodeFunnelDraftParam(draft);
    if (!encoded) return;
    try {
      const funnelBasePath = buildProjectFunnelPath(request.project_id);
      const url = new URL(buildProjectFunnelPath(request.project_id, encoded), window.location.origin);
      if (window.location.pathname === funnelBasePath) {
        window.history.replaceState(null, '', url.toString());
      }
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(url.toString());
      }
      setCopiedShare(true);
      window.setTimeout(() => setCopiedShare(false), 1800);
    } catch {
      // ignore in non-browser envs
    }
  };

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
            onClick={copyShareUrl}
            title="复制包含当前漏斗配置的分享链接"
          >
            {copiedShare ? <Check size={13} /> : <Link2 size={13} />}
            {copiedShare ? '已复制链接' : '分享漏斗'}
          </button>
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
          {editFirst && (
            <button type="button" className="g-btn" onClick={editFirst}>
              检查第一步
            </button>
          )}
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
