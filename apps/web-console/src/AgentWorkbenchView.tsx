import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Bookmark,
  BookOpen,
  Check,
  Copy,
  Download,
  GitBranch,
  Layers,
  MessageSquare,
  Pin,
  Play,
  Plus,
  Send,
  Sparkles,
  Terminal,
  Trash2,
  UserCheck,
  Wrench,
} from 'lucide-react';
import type {
  AgentMessageBlock,
  AgentMessageRecord,
  AgentThreadRecord,
  CohortCompareRequest,
  CohortCompareResult,
  CohortSavedQuery,
  FunnelResult,
  ModuleUsageReport,
  ModuleUsageSavedQuery,
  OpsAgentRuntimeStatus,
  OpsAgentSuggestion,
  ReadonlyQueryResult,
  SavedAnalysisInput,
  SavedAnalysisKind,
  SavedAnalysisRecord,
  SecurityAgentToolTraceStep,
  SessionNarrativeResult,
  SessionSummary,
} from '@prooftrace/protocol';
import {
  ApiError,
  consoleApi,
  type AgentCatalogResponse,
  type AgentToolsResponse,
} from './api';
import { formatDuration } from './format';
import {
  buildFunnelRequest,
  draftFromFunnelRequest,
  draftFromSavedAnalysis,
  specFromFunnelDraft,
  type FunnelDraft,
} from './funnel';
import { FunnelReport } from './FunnelView';
import './agent-workbench.css';

type SubtabKey = 'chat' | 'saved' | 'dev';

const PRESET_QUERIES = [
  {
    label: '各用户总活跃时长排行',
    sql: `SELECT
  COALESCE(NULLIF(user_id, ''), anonymous_id) AS actor,
  COUNT(DISTINCT session_id) AS sessions,
  SUM(active_duration_ms) AS raw_active_ms
FROM events
GROUP BY actor
ORDER BY raw_active_ms DESC`,
  },
  {
    label: '各路由页面访问与停留',
    sql: `SELECT
  url_path,
  COUNT(*) AS events_cnt,
  SUM(CASE WHEN event_type = '$pageview' THEN 1 ELSE 0 END) AS pageviews,
  SUM(active_duration_ms) AS total_active_ms
FROM events
GROUP BY url_path
ORDER BY total_active_ms DESC`,
  },
  {
    label: '写操作与异常热点',
    sql: `SELECT
  event_time,
  user_id,
  url_path,
  event_name,
  http_status,
  net_duration_ms,
  error_message
FROM events
WHERE event_name = '$api_action' OR event_type = '$error' OR (event_type = '$network' AND http_status >= 400)
ORDER BY client_ts DESC`,
  },
];

const SUGGESTION_CATEGORY_LABEL: Record<OpsAgentSuggestion['category'], string> = {
  funnel: '转化漏斗',
  module: '模块效率',
  stability: '故障体验',
  users: '用户洞察',
};

const SAVED_KIND_LABEL: Record<SavedAnalysisKind, string> = {
  funnel: '转化漏斗',
  module_usage: '模块耗时',
  cohort: '群组对比',
  sql: 'SQL 查询',
};

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={key++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('[')) {
      const m = token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (m) {
        nodes.push(
          <a key={key++} href={m[2]} target="_blank" rel="noreferrer">
            {m[1]}
          </a>
        );
      } else {
        nodes.push(token);
      }
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function SafeMarkdown({ content }: { content: string }) {
  const lines = content.split(/\r?\n/);
  const elements: React.ReactNode[] = [];
  let listBuffer: { ordered: boolean; items: string[] } | null = null;
  let key = 0;

  const flushList = () => {
    if (!listBuffer) return;
    if (listBuffer.ordered) {
      elements.push(
        <ol key={key++}>
          {listBuffer.items.map((it, idx) => (
            <li key={idx}>{renderInlineMarkdown(it)}</li>
          ))}
        </ol>
      );
    } else {
      elements.push(
        <ul key={key++}>
          {listBuffer.items.map((it, idx) => (
            <li key={idx}>{renderInlineMarkdown(it)}</li>
          ))}
        </ul>
      );
    }
    listBuffer = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    if (line.startsWith('### ')) {
      flushList();
      elements.push(<h4 key={key++}>{renderInlineMarkdown(line.slice(4))}</h4>);
      continue;
    }
    if (line.startsWith('## ') || line.startsWith('# ')) {
      flushList();
      elements.push(
        <h3 key={key++}>{renderInlineMarkdown(line.replace(/^#+\s+/, ''))}</h3>
      );
      continue;
    }
    const ulMatch = line.match(/^[-*•]\s+(.+)$/);
    if (ulMatch) {
      if (!listBuffer || listBuffer.ordered) {
        flushList();
        listBuffer = { ordered: false, items: [] };
      }
      listBuffer.items.push(ulMatch[1]);
      continue;
    }
    const olMatch = line.match(/^\d+\.\s+(.+)$/);
    if (olMatch) {
      if (!listBuffer || !listBuffer.ordered) {
        flushList();
        listBuffer = { ordered: true, items: [] };
      }
      listBuffer.items.push(olMatch[1]);
      continue;
    }
    flushList();
    elements.push(<p key={key++}>{renderInlineMarkdown(line)}</p>);
  }
  flushList();

  return <div className="ag-prose">{elements}</div>;
}

function downloadRowsCsv(filename: string, columns: string[], rows: Array<Record<string, unknown>>) {
  const escapeCsv = (val: unknown) => {
    const s = val === null || val === undefined ? '' : String(val);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = columns.map(escapeCsv).join(',');
  const body = rows.map((r) => columns.map((c) => escapeCsv(r[c])).join(',')).join('\n');
  const blob = new Blob([`${header}\n${body}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function RichBlockRenderer({
  block,
  threadId,
  onSaveBlock,
  onOpenFunnelDraft,
  onInspectActor,
  onInspectSession,
  onAuthExpired,
}: {
  block: AgentMessageBlock;
  threadId?: string;
  onSaveBlock?: (payload: SavedAnalysisInput) => Promise<void>;
  onOpenFunnelDraft?: (draft: FunnelDraft) => void;
  onInspectActor?: (actorId: string) => void;
  onInspectSession?: (session: SessionSummary) => void;
  onAuthExpired?: (err: unknown) => void;
}) {
  const [savedOk, setSavedOk] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showSql, setShowSql] = useState(false);

  const triggerSave = async (payload: SavedAnalysisInput) => {
    if (!onSaveBlock || saving) return;
    setSaving(true);
    try {
      await onSaveBlock({ ...payload, source_thread_id: threadId });
      setSavedOk(true);
      window.setTimeout(() => setSavedOk(false), 2500);
    } finally {
      setSaving(false);
    }
  };

  if (block.type === 'funnel') {
    const draft = draftFromFunnelRequest(block.request);
    return (
      <FunnelReport
        title={block.title}
        report={{ draft, request: block.request, result: block.result, version: 0 }}
        onInspectActor={(id) => onInspectActor?.(id)}
        onInspectSession={(s) => onInspectSession?.(s)}
        onAuthExpired={(e) => onAuthExpired?.(e)}
        extraActions={
          <>
            {onOpenFunnelDraft && (
              <button
                type="button"
                className="g-btn g-btn-sm"
                onClick={() => onOpenFunnelDraft(draft)}
              >
                <GitBranch size={13} />
                在漏斗页微调
              </button>
            )}
            {onSaveBlock && (
              <button
                type="button"
                className="g-btn g-btn-sm"
                disabled={saving}
                onClick={() =>
                  void triggerSave({
                    name: block.title,
                    kind: 'funnel',
                    spec: specFromFunnelDraft(draft),
                  })
                }
              >
                {savedOk ? <Check size={13} /> : <Bookmark size={13} />}
                {savedOk ? '已保存' : '保存到项目'}
              </button>
            )}
          </>
        }
      />
    );
  }

  if (block.type === 'metrics') {
    return (
      <div className="ag-block-card">
        <div className="ag-block-head">
          <span className="ag-block-title">{block.title}</span>
        </div>
        <div className="ag-block-body">
          <div className="ag-metrics-grid">
            {block.items.map((it, idx) => (
              <div key={idx} className="ag-metric-item">
                <span>{it.label}</span>
                <strong>{it.value}</strong>
                {it.sub && <span>{it.sub}</span>}
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (block.type === 'sessions') {
    return (
      <div className="ag-block-card">
        <div className="ag-block-head">
          <span className="ag-block-title">
            <UserCheck size={14} />
            {block.title}
          </span>
          {block.context && (
            <span className="g-badge g-badge-gray">{block.context}</span>
          )}
        </div>
        <div className="ag-block-body">
          {block.sessions.length === 0 ? (
            <div style={{ fontSize: 12.5, color: 'var(--ds-gray-800)' }}>暂未匹配到会话记录。</div>
          ) : (
            block.sessions.map((s) => (
              <div key={s.session_id} className="ag-session-row">
                <button
                  type="button"
                  className="fn-actor geist-mono"
                  onClick={() => onInspectActor?.(s.resolved_actor_id || s.anonymous_id)}
                >
                  <UserCheck size={13} />
                  {s.resolved_actor_id || s.anonymous_id || '未知用户'}
                </button>
                <span className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>
                  {s.entry_path} → {s.exit_path}
                </span>
                {s.js_error_count + s.api_error_count > 0 && (
                  <span className="g-badge g-badge-amber">
                    {s.js_error_count + s.api_error_count} 异常
                  </span>
                )}
                <span style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>
                  活跃 {formatDuration(s.total_active_ms)}
                </span>
                {onInspectSession && (
                  <button
                    type="button"
                    className="g-btn g-btn-sm fn-end"
                    onClick={() => onInspectSession(s)}
                  >
                    {s.has_replay ? '查看录屏' : '查看会话'}
                    <ArrowRight size={12} />
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  if (block.type === 'module_usage') {
    return (
      <div className="ag-block-card">
        <div className="ag-block-head">
          <span className="ag-block-title">
            <Layers size={14} />
            {block.title}
          </span>
          {onSaveBlock && (
            <button
              type="button"
              className="g-btn g-btn-sm"
              disabled={saving}
              onClick={() =>
                void triggerSave({
                  name: block.title,
                  kind: 'module_usage',
                  spec: block.request
                    ? { ...block.request }
                    : { group_by: block.report.group_by, hours: 168 },
                })
              }
            >
              {savedOk ? <Check size={13} /> : <Bookmark size={13} />}
              {savedOk ? '已保存' : '保存到项目'}
            </button>
          )}
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="v-table">
            <thead>
              <tr>
                <th>模块</th>
                <th>总活跃耗时</th>
                <th>P50 / P90</th>
                <th>访问 / 人数</th>
                <th>写操作 / 失败</th>
              </tr>
            </thead>
            <tbody>
              {block.report.rows.slice(0, 12).map((r, i) => (
                <tr key={i}>
                  <td>
                    <div style={{ fontWeight: 500 }}>{r.module_label || r.module_key}</div>
                    <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-800)' }}>
                      {r.normalized_path}
                    </div>
                  </td>
                  <td className="tabular-nums" style={{ fontWeight: 600 }}>
                    {formatDuration(r.total_active_ms)}
                  </td>
                  <td className="tabular-nums" style={{ fontSize: 12 }}>
                    {formatDuration(r.p50_visit_active_ms)} / {formatDuration(r.p90_visit_active_ms)}
                  </td>
                  <td className="tabular-nums" style={{ fontSize: 12 }}>
                    {r.visit_count} 次 · {r.unique_actors} 人
                  </td>
                  <td className="tabular-nums" style={{ fontSize: 12 }}>
                    {r.write_action_count}
                    {r.write_error_count > 0 && (
                      <span className="g-badge g-badge-amber" style={{ marginLeft: 6 }}>
                        {r.write_error_count} 败
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  if (block.type === 'cohort') {
    const { left, right, deltas } = block.result;
    return (
      <div className="ag-block-card">
        <div className="ag-block-head">
          <span className="ag-block-title">{block.title}</span>
          {onSaveBlock && (
            <button
              type="button"
              className="g-btn g-btn-sm"
              disabled={saving}
              onClick={() =>
                void triggerSave({
                  name: block.title,
                  kind: 'cohort',
                  spec: block.request
                    ? { ...block.request }
                    : {
                        dimension: block.result.dimension,
                        left: { label: left.label, value: left.label },
                        right: { label: right.label, value: right.label },
                      },
                })
              }
            >
              {savedOk ? <Check size={13} /> : <Bookmark size={13} />}
              {savedOk ? '已保存' : '保存到项目'}
            </button>
          )}
        </div>
        <div className="ag-block-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="ag-cohort-grid">
            {[left, right].map((side, idx) => (
              <div key={idx} className="ag-cohort-col">
                <strong style={{ fontSize: 13 }}>{side.label}</strong>
                <span>用户数：{side.unique_actors} · 会话：{side.session_count}</span>
                <span>总活跃：{formatDuration(side.total_deduped_active_ms)} · 人均：{formatDuration(side.avg_active_ms_per_actor)}</span>
                <span>写操作：{side.write_action_count}（失败率 {side.write_error_rate_pct}%）</span>
                <span>首写均耗：{side.avg_first_write_ms !== null ? formatDuration(side.avg_first_write_ms) : '—'}</span>
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11.5 }}>
            <span className="g-badge g-badge-gray">
              人均活跃差：{deltas.avg_active_ms_per_actor_pct !== null ? `${deltas.avg_active_ms_per_actor_pct}%` : '—'}
            </span>
            <span className="g-badge g-badge-gray">
              首写耗时差：{deltas.avg_first_write_ms_pct !== null ? `${deltas.avg_first_write_ms_pct}%` : '—'}
            </span>
            <span className="g-badge g-badge-gray">
              写失败率差：{deltas.write_error_rate_pp} pp
            </span>
          </div>
        </div>
      </div>
    );
  }

  if (block.type === 'narrative') {
    const n = block.narrative;
    return (
      <div className="ag-block-card">
        <div className="ag-block-head">
          <span className="ag-block-title">{block.title}</span>
          {n.actor_id && onInspectActor && (
            <button
              type="button"
              className="g-btn g-btn-sm"
              onClick={() => onInspectActor(n.actor_id)}
            >
              查看用户旅程
              <ArrowRight size={12} />
            </button>
          )}
        </div>
        <div className="ag-block-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 13 }}>{n.summary_text}</div>
          <div className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>
            去重活跃 {formatDuration(n.deduped_active_ms)} · 跨度 {formatDuration(n.wall_span_ms)} · 原始事件 {n.total_raw_events} 条
          </div>
          {n.steps.length > 0 && (
            <details>
              <summary style={{ cursor: 'pointer', fontSize: 12 }}>展开时间线 ({n.steps.length} 步)</summary>
              <pre className="v-log-json geist-mono" style={{ maxHeight: 220, overflow: 'auto', marginTop: 8 }}>
                {n.steps
                  .map((s) => `[+${s.offset_sec.toFixed(1)}s] (${s.category}) [${s.module_key}] ${s.summary}`)
                  .join('\n')}
              </pre>
            </details>
          )}
        </div>
      </div>
    );
  }

  if (block.type === 'table') {
    return (
      <div className="ag-block-card">
        <div className="ag-block-head">
          <span className="ag-block-title">
            <Terminal size={13} />
            {block.title}
          </span>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {block.sql && (
              <button
                type="button"
                className="g-btn g-btn-ghost g-btn-sm"
                onClick={() => setShowSql((v) => !v)}
              >
                {showSql ? '隐藏 SQL' : '查看 SQL'}
              </button>
            )}
            {block.rows.length > 0 && (
              <button
                type="button"
                className="g-btn g-btn-ghost g-btn-sm"
                onClick={() => downloadRowsCsv(`${block.title || 'query'}.csv`, block.columns, block.rows)}
              >
                <Download size={12} />
                导出 CSV
              </button>
            )}
            {onSaveBlock && block.sql && (
              <button
                type="button"
                className="g-btn g-btn-sm"
                disabled={saving}
                onClick={() =>
                  void triggerSave({
                    name: block.title,
                    kind: 'sql',
                    spec: { sql: block.sql, limit: 100 },
                  })
                }
              >
                {savedOk ? <Check size={13} /> : <Bookmark size={13} />}
                {savedOk ? '已保存' : '保存到项目'}
              </button>
            )}
          </div>
        </div>
        {showSql && block.sql && (
          <pre className="v-log-json geist-mono" style={{ margin: '10px 14px', maxHeight: 160 }}>
            {block.sql}
          </pre>
        )}
        <div style={{ overflowX: 'auto' }}>
          {block.rows.length === 0 ? (
            <div className="ag-block-body" style={{ fontSize: 12.5, color: 'var(--ds-gray-800)' }}>
              查询返回 0 行数据。
            </div>
          ) : (
            <table className="v-table">
              <thead>
                <tr>
                  {block.columns.map((col) => (
                    <th key={col} className="geist-mono">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.slice(0, 30).map((row, idx) => (
                  <tr key={idx}>
                    {block.columns.map((col) => (
                      <td key={col} className="geist-mono" style={{ fontSize: 12 }}>
                        {row[col] === null || row[col] === undefined ? '—' : String(row[col])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    );
  }

  return null;
}

interface AgentWorkbenchViewProps {
  projectId: string;
  projectName?: string;
  refreshVersion?: number;
  initialThreadId?: string;
  initialSubtab?: SubtabKey;
  initialNarrativeActorId?: string;
  onNavigateTokens?: () => void;
  onInspectActor?: (actorId: string) => void;
  onInspectSession?: (session: SessionSummary) => void;
  onOpenFunnelDraft?: (draft: FunnelDraft) => void;
  onAuthExpired?: (err: unknown) => void;
}

export const AgentWorkbenchView: React.FC<AgentWorkbenchViewProps> = ({
  projectId,
  projectName,
  refreshVersion = 0,
  initialThreadId = '',
  initialSubtab = 'chat',
  initialNarrativeActorId = '',
  onNavigateTokens,
  onInspectActor,
  onInspectSession,
  onOpenFunnelDraft,
  onAuthExpired,
}) => {
  const [subtab, setSubtab] = useState<SubtabKey>(initialSubtab);
  const [opsStatus, setOpsStatus] = useState<OpsAgentRuntimeStatus | null>(null);
  const [suggestions, setSuggestions] = useState<OpsAgentSuggestion[]>([]);

  // Chat state
  const [threads, setThreads] = useState<AgentThreadRecord[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string>(initialThreadId);
  const [messages, setMessages] = useState<AgentMessageRecord[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState('');
  const [optimisticUserMsg, setOptimisticUserMsg] = useState<string | null>(null);
  const [liveStatus, setLiveStatus] = useState('');
  const [liveTools, setLiveTools] = useState<SecurityAgentToolTraceStep[]>([]);
  const [liveBlocks, setLiveBlocks] = useState<AgentMessageBlock[]>([]);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const skipThreadFetchForIdRef = useRef<string>('');
  const streamAbortRef = useRef<AbortController | null>(null);

  // Saved analyses state
  const [savedItems, setSavedItems] = useState<SavedAnalysisRecord[]>([]);
  const [savedFilter, setSavedFilter] = useState<SavedAnalysisKind | 'all'>('all');
  const [runningSavedId, setRunningSavedId] = useState<string>('');
  const [savedRunResults, setSavedRunResults] = useState<Record<string, AgentMessageBlock | { error: string }>>({});
  const [toast, setToast] = useState('');

  // Developer tools state
  const [catalog, setCatalog] = useState<AgentCatalogResponse | null>(null);
  const [toolsInfo, setToolsInfo] = useState<AgentToolsResponse | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [sql, setSql] = useState(PRESET_QUERIES[0].sql);
  const [sqlResult, setSqlResult] = useState<ReadonlyQueryResult | null>(null);
  const [sqlError, setSqlError] = useState('');
  const [sqlRunning, setSqlRunning] = useState(false);
  const [narrativeTarget, setNarrativeTarget] = useState(initialNarrativeActorId);
  const [narrativeScope, setNarrativeScope] = useState<'actor' | 'session'>('actor');
  const [narrative, setNarrative] = useState<SessionNarrativeResult | null>(null);
  const [narrativeError, setNarrativeError] = useState('');
  const [narrativeLoading, setNarrativeLoading] = useState(false);
  const narrativeSeqRef = useRef(0);

  const flashToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((prev) => (prev === msg ? '' : prev)), 2600);
  }, []);

  useEffect(() => {
    if (initialSubtab) setSubtab(initialSubtab);
  }, [initialSubtab]);

  useEffect(() => {
    if (initialThreadId) setActiveThreadId(initialThreadId);
  }, [initialThreadId]);

  // Load threads, suggestions, and saved analyses
  const loadThreadsAndSaved = useCallback(async () => {
    try {
      const [thrRes, sugRes, savedRes] = await Promise.all([
        consoleApi.listAgentThreads(projectId),
        consoleApi.getOpsAgentSuggestions(projectId).catch(() => ({ suggestions: [] })),
        consoleApi.listSavedAnalyses(projectId).catch(() => ({ items: [] })),
      ]);
      setThreads(thrRes.threads);
      setOpsStatus(thrRes.ops_agent_status);
      setSuggestions(sugRes.suggestions);
      setSavedItems(savedRes.items);
      setActiveThreadId((prev) => {
        if (prev && thrRes.threads.some((t) => t.id === prev)) return prev;
        return initialThreadId || thrRes.threads[0]?.id || '';
      });
    } catch (err) {
      onAuthExpired?.(err);
    }
  }, [projectId, initialThreadId, onAuthExpired]);

  useEffect(() => {
    void loadThreadsAndSaved();
  }, [loadThreadsAndSaved, refreshVersion]);

  // Abort any in-flight SSE stream on unmount
  useEffect(() => {
    return () => {
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
    };
  }, []);

  // Load messages when activeThreadId changes
  useEffect(() => {
    if (skipThreadFetchForIdRef.current && skipThreadFetchForIdRef.current === activeThreadId) {
      skipThreadFetchForIdRef.current = '';
      return;
    }
    if (streamAbortRef.current) {
      streamAbortRef.current.abort();
      streamAbortRef.current = null;
      setSending(false);
      setOptimisticUserMsg(null);
      setLiveStatus('');
      setLiveTools([]);
      setLiveBlocks([]);
    }
    if (!activeThreadId) {
      setMessages([]);
      return;
    }
    let active = true;
    setLoadingThread(true);
    setChatError('');
    void consoleApi
      .getAgentThread(projectId, activeThreadId)
      .then((detail) => {
        if (active) setMessages(detail.messages);
      })
      .catch((err) => {
        if (!active) return;
        onAuthExpired?.(err);
        setMessages([]);
      })
      .finally(() => {
        if (active) setLoadingThread(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, activeThreadId, onAuthExpired]);

  // Lazy-load developer tools data when `dev` subtab is opened
  useEffect(() => {
    if (subtab !== 'dev') return;
    let active = true;
    setCatalogError('');
    void Promise.all([consoleApi.getAgentCatalog(projectId), consoleApi.getAgentTools()])
      .then(([cat, tools]) => {
        if (!active) return;
        setCatalog(cat);
        setToolsInfo(tools);
      })
      .catch((err) => {
        if (!active) return;
        onAuthExpired?.(err);
        setCatalogError(err instanceof Error ? err.message : '加载 Semantic Catalog 失败');
      });
    return () => {
      active = false;
    };
  }, [subtab, projectId, refreshVersion, onAuthExpired]);

  const fetchNarrative = useCallback(
    async (target: string, scope: 'actor' | 'session') => {
      if (!target.trim()) return;
      const seq = ++narrativeSeqRef.current;
      setNarrativeLoading(true);
      setNarrativeError('');
      try {
        const res = await consoleApi.getAgentNarrative(
          scope === 'session'
            ? { projectId, sessionId: target.trim() }
            : { projectId, actorId: target.trim(), hours: 24 * 30 }
        );
        if (seq === narrativeSeqRef.current) setNarrative(res);
      } catch (err) {
        if (seq === narrativeSeqRef.current) {
          onAuthExpired?.(err);
          setNarrative(null);
          setNarrativeError(err instanceof Error ? err.message : '加载行为叙事失败');
        }
      } finally {
        if (seq === narrativeSeqRef.current) setNarrativeLoading(false);
      }
    },
    [projectId, onAuthExpired]
  );

  useEffect(() => {
    if (initialNarrativeActorId) {
      setNarrativeScope('actor');
      setNarrativeTarget(initialNarrativeActorId);
      void fetchNarrative(initialNarrativeActorId, 'actor');
    }
  }, [initialNarrativeActorId, fetchNarrative]);

  useEffect(() => {
    if (messages.length > 0 || sending) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [messages.length, sending, liveBlocks.length]);

  const handleNewThread = async () => {
    setChatError('');
    try {
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      setSending(false);
      setOptimisticUserMsg(null);
      setLiveStatus('');
      setLiveTools([]);
      setLiveBlocks([]);
      const { thread } = await consoleApi.createAgentThread(projectId);
      setThreads((prev) => [thread, ...prev]);
      skipThreadFetchForIdRef.current = thread.id;
      setActiveThreadId(thread.id);
      setMessages([]);
    } catch (err) {
      onAuthExpired?.(err);
      setChatError(err instanceof Error ? err.message : '创建对话失败');
    }
  };

  const handleDeleteThread = async (threadId: string) => {
    try {
      await consoleApi.deleteAgentThread(projectId, threadId);
      setThreads((prev) => {
        const next = prev.filter((t) => t.id !== threadId);
        if (activeThreadId === threadId) {
          setActiveThreadId(next[0]?.id ?? '');
        }
        return next;
      });
    } catch (err) {
      onAuthExpired?.(err);
      setChatError(err instanceof Error ? err.message : '删除对话失败');
    }
  };

  const handleSend = async (explicitText?: string) => {
    const content = (explicitText ?? input).trim();
    if (!content || sending) return;
    setChatError('');
    setInput('');
    setSending(true);
    setOptimisticUserMsg(content);
    setLiveStatus('正在连接运营分析 Agent…');
    setLiveTools([]);
    setLiveBlocks([]);

    streamAbortRef.current?.abort();
    const ac = new AbortController();
    streamAbortRef.current = ac;

    try {
      let targetThreadId = activeThreadId;
      if (!targetThreadId) {
        const { thread } = await consoleApi.createAgentThread(projectId);
        if (ac.signal.aborted) return;
        targetThreadId = thread.id;
        setThreads((prev) => [thread, ...prev]);
        skipThreadFetchForIdRef.current = thread.id;
        setActiveThreadId(thread.id);
      }

      let streamFailed = '';
      await consoleApi.streamAgentMessage(
        projectId,
        targetThreadId,
        content,
        {
          onStatus: (msg) => {
            if (!ac.signal.aborted) setLiveStatus(msg);
          },
          onToolStart: (_tool, label) => {
            if (!ac.signal.aborted) setLiveStatus(label);
          },
          onToolEnd: (step) => {
            if (!ac.signal.aborted) setLiveTools((prev) => [...prev, step]);
          },
          onBlock: (block) => {
            if (!ac.signal.aborted) setLiveBlocks((prev) => [...prev, block]);
          },
          onDone: (payload) => {
            if (ac.signal.aborted) return;
            setMessages((prev) => [...prev, payload.user_message, payload.assistant_message]);
            setThreads((prev) => [
              payload.thread,
              ...prev.filter((t) => t.id !== payload.thread.id),
            ]);
          },
          onError: (errMsg) => {
            streamFailed = errMsg;
          },
        },
        ac.signal
      );
      if (streamFailed && !ac.signal.aborted) {
        setChatError(streamFailed);
      }
    } catch (err) {
      if (ac.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      onAuthExpired?.(err);
      if (err instanceof ApiError && err.code === 'OPS_AGENT_NOT_CONFIGURED') {
        setChatError(err.message);
      } else {
        setChatError(err instanceof Error ? err.message : '分析执行失败');
      }
    } finally {
      if (streamAbortRef.current === ac) {
        streamAbortRef.current = null;
        setSending(false);
        setOptimisticUserMsg(null);
        setLiveStatus('');
        setLiveTools([]);
        setLiveBlocks([]);
      }
    }
  };

  const handleSaveBlock = useCallback(
    async (payload: SavedAnalysisInput) => {
      try {
        const { item } = await consoleApi.createSavedAnalysis(projectId, payload);
        setSavedItems((prev) => [item, ...prev.filter((x) => x.id !== item.id)]);
        flashToast(`已保存「${item.name}」到项目共享分析`);
      } catch (err) {
        onAuthExpired?.(err);
        flashToast(err instanceof Error ? err.message : '保存失败');
      }
    },
    [projectId, onAuthExpired, flashToast]
  );

  const handleRunSavedAnalysis = async (item: SavedAnalysisRecord) => {
    setRunningSavedId(item.id);
    try {
      if (item.kind === 'funnel') {
        const draft = draftFromSavedAnalysis(item);
        if (!draft) throw new Error('已存漏斗配置格式无效');
        const req = buildFunnelRequest(projectId, draft, Date.now());
        const res: FunnelResult = await consoleApi.runFunnel(req);
        setSavedRunResults((prev) => ({
          ...prev,
          [item.id]: { type: 'funnel', title: item.name, request: req, result: res },
        }));
      } else if (item.kind === 'sql') {
        const sqlText = String(item.spec.sql || '');
        const res = await consoleApi.runAgentSql({
          project_id: projectId,
          sql: sqlText,
          limit: Number(item.spec.limit ?? 100) || 100,
        });
        setSavedRunResults((prev) => ({
          ...prev,
          [item.id]: {
            type: 'table',
            title: item.name,
            columns: res.columns,
            rows: res.rows,
            sql: sqlText,
            truncated: res.truncated,
          },
        }));
      } else if (item.kind === 'module_usage') {
        const spec = item.spec as Partial<ModuleUsageSavedQuery>;
        const groupBy = String(spec.group_by || 'module_key') as
          | 'module_key'
          | 'module_group'
          | 'sub_module'
          | 'actor';
        const hours = Number(spec.hours ?? 168) || 168;
        const request: ModuleUsageSavedQuery = {
          group_by: groupBy,
          hours,
          ...(typeof spec.actor_id === 'string' && spec.actor_id.trim()
            ? { actor_id: spec.actor_id.trim() }
            : {}),
          ...(typeof spec.brand === 'string' && spec.brand.trim()
            ? { brand: spec.brand.trim() }
            : {}),
          ...(typeof spec.runtime_mode === 'string' && spec.runtime_mode.trim()
            ? { runtime_mode: spec.runtime_mode.trim() }
            : {}),
          ...(typeof spec.module_group === 'string' && spec.module_group.trim()
            ? { module_group: spec.module_group.trim() }
            : {}),
          ...(typeof spec.module_key === 'string' && spec.module_key.trim()
            ? { module_key: spec.module_key.trim() }
            : {}),
        };
        const report: ModuleUsageReport = await consoleApi.getModuleUsage({
          projectId,
          hours: request.hours,
          groupBy: request.group_by,
          actorId: request.actor_id,
          brand: request.brand,
          runtimeMode: request.runtime_mode,
          moduleGroup: request.module_group,
          moduleKey: request.module_key,
        });
        setSavedRunResults((prev) => ({
          ...prev,
          [item.id]: { type: 'module_usage', title: item.name, request, report },
        }));
      } else if (item.kind === 'cohort') {
        const spec = item.spec as Partial<CohortSavedQuery & CohortCompareRequest>;
        const request: CohortSavedQuery = {
          dimension: spec.dimension ?? 'brand',
          ...(typeof spec.hours === 'number' && Number.isFinite(spec.hours)
            ? { hours: spec.hours }
            : {}),
          ...(typeof spec.from_ts_ms === 'number' && Number.isFinite(spec.from_ts_ms)
            ? { from_ts_ms: spec.from_ts_ms }
            : {}),
          ...(typeof spec.to_ts_ms === 'number' && Number.isFinite(spec.to_ts_ms)
            ? { to_ts_ms: spec.to_ts_ms }
            : {}),
          ...(typeof spec.module_group === 'string' && spec.module_group.trim()
            ? { module_group: spec.module_group.trim() }
            : {}),
          ...(typeof spec.module_key === 'string' && spec.module_key.trim()
            ? { module_key: spec.module_key.trim() }
            : {}),
          left: spec.left ?? {},
          right: spec.right ?? {},
        };
        const result: CohortCompareResult = await consoleApi.compareCohorts({
          project_id: projectId,
          ...request,
        });
        setSavedRunResults((prev) => ({
          ...prev,
          [item.id]: { type: 'cohort', title: item.name, request, result },
        }));
      }
    } catch (err) {
      onAuthExpired?.(err);
      setSavedRunResults((prev) => ({
        ...prev,
        [item.id]: { error: err instanceof Error ? err.message : '运行失败' },
      }));
    } finally {
      setRunningSavedId('');
    }
  };

  const handleTogglePin = async (item: SavedAnalysisRecord) => {
    try {
      const { item: updated } = await consoleApi.updateSavedAnalysis(projectId, item.id, {
        pinned: !item.pinned,
      });
      setSavedItems((prev) =>
        prev
          .map((x) => (x.id === updated.id ? updated : x))
          .sort(
            (a, b) =>
              Number(b.pinned) - Number(a.pinned) || b.updated_at.localeCompare(a.updated_at)
          )
      );
    } catch (err) {
      onAuthExpired?.(err);
      if (err instanceof ApiError && err.status === 403) {
        flashToast('无权限修改置顶状态（仅创建者或项目编辑者/管理员可操作）');
      } else {
        flashToast(err instanceof Error ? err.message : '更新置顶失败');
      }
    }
  };

  const handleDeleteSaved = async (item: SavedAnalysisRecord) => {
    if (!window.confirm(`确定要从项目已存分析中删除「${item.name}」吗？`)) {
      return;
    }
    try {
      await consoleApi.deleteSavedAnalysis(projectId, item.id);
      setSavedItems((prev) => prev.filter((x) => x.id !== item.id));
      flashToast(`已删除「${item.name}」`);
    } catch (err) {
      onAuthExpired?.(err);
      if (err instanceof ApiError && err.status === 403) {
        flashToast('无权限删除此分析（仅创建者或项目编辑者/管理员可删除）');
      } else {
        flashToast(err instanceof Error ? err.message : '删除失败');
      }
    }
  };

  const runSql = async () => {
    setSqlRunning(true);
    setSqlError('');
    try {
      const res = await consoleApi.runAgentSql({ project_id: projectId, sql, limit: 100 });
      setSqlResult(res);
    } catch (err) {
      setSqlResult(null);
      setSqlError(err instanceof Error ? err.message : String(err));
    } finally {
      setSqlRunning(false);
    }
  };

  const mcpOrigin =
    (typeof window !== 'undefined'
      ? (window as { __PROOFTRACE_CONFIG__?: { consoleUrl?: string } }).__PROOFTRACE_CONFIG__
          ?.consoleUrl
      : undefined) ||
    (import.meta.env.VITE_API_BASE as string | undefined) ||
    (typeof window !== 'undefined' ? window.location.origin : 'https://prooftrace.dev');

  const cleanOrigin = mcpOrigin.replace(/\/$/, '');
  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        prooftrace: toolsInfo?.auth_required
          ? {
              url: `${cleanOrigin}/mcp`,
              headers: { Authorization: 'Bearer pt_pat_<YOUR_PERSONAL_TOKEN>' },
            }
          : { url: `${cleanOrigin}/mcp` },
      },
    },
    null,
    2
  );

  const handleCopyMcp = () => {
    void navigator.clipboard?.writeText(mcpConfigJson);
    setCopiedMcp(true);
    setTimeout(() => setCopiedMcp(false), 1500);
  };

  const visibleSavedItems =
    savedFilter === 'all' ? savedItems : savedItems.filter((x) => x.kind === savedFilter);

  return (
    <>
      <div className="ag-head">
        <div>
          <h1 className="v-page-title">AI 分析工作台</h1>
          <p className="v-page-subtitle">
            直接用自然语言分析转化漏斗、模块耗时、异常流失与录屏现场，并与企业飞书私聊问答无缝互通
          </p>
        </div>
        <div className="ag-head-meta">
          {opsStatus && (
            <span
              className={`g-badge ${opsStatus.configured ? 'g-badge-green' : 'g-badge-amber'}`}
              title="运营分析 Agent 独立模型配置（OPS_AGENT_*）"
            >
              <span className={`g-dot ${opsStatus.configured ? 'g-dot-green' : 'g-dot-amber'}`} />
              {opsStatus.configured
                ? `分析模型就绪 · ${opsStatus.model}`
                : '分析模型未配置'}
            </span>
          )}
          {opsStatus && (
            <span
              className={`g-badge ${opsStatus.feishu_bot_configured ? 'g-badge-blue' : 'g-badge-gray'}`}
            >
              {opsStatus.feishu_bot_configured ? '飞书私聊已连通' : '飞书私聊未启用'}
            </span>
          )}
          <div className="g-segmented" role="tablist" aria-label="AI 分析视图">
            <button
              type="button"
              role="tab"
              aria-selected={subtab === 'chat'}
              className={subtab === 'chat' ? 'active' : ''}
              onClick={() => setSubtab('chat')}
            >
              <MessageSquare size={13} />
              对话分析
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subtab === 'saved'}
              className={subtab === 'saved' ? 'active' : ''}
              onClick={() => setSubtab('saved')}
            >
              <Bookmark size={13} />
              已存分析{savedItems.length > 0 ? ` (${savedItems.length})` : ''}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subtab === 'dev'}
              className={subtab === 'dev' ? 'active' : ''}
              onClick={() => setSubtab('dev')}
            >
              <Wrench size={13} />
              开发者工具
            </button>
          </div>
        </div>
      </div>

      {toast && (
        <div className="v-callout v-callout-success" role="status" style={{ marginBottom: 14 }}>
          <span>{toast}</span>
        </div>
      )}

      {/* ==================== Subtab 1: Conversational Ops Analyst ==================== */}
      {subtab === 'chat' && (
        <div className="ag-chat-shell">
          <aside className="g-card ag-sidebar">
            <div className="ag-sidebar-head">
              <button
                type="button"
                className="g-btn g-btn-primary"
                style={{ width: '100%' }}
                onClick={() => void handleNewThread()}
              >
                <Plus size={14} />
                新建分析对话
              </button>
            </div>
            <div className="ag-thread-list" data-testid="agent-thread-list">
              {threads.length === 0 ? (
                <div style={{ padding: 14, fontSize: 12, color: 'var(--ds-gray-800)', textAlign: 'center' }}>
                  还没有历史对话，直接在右侧提问或私聊飞书机器人即可开始。
                </div>
              ) : (
                threads.map((thr) => (
                  <div
                    key={thr.id}
                    className={`ag-thread-item ${thr.id === activeThreadId ? 'active' : ''}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => setActiveThreadId(thr.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setActiveThreadId(thr.id);
                      }
                    }}
                  >
                    <div className="ag-thread-main">
                      <div className="ag-thread-title" title={thr.title}>
                        {thr.title}
                      </div>
                      <div className="ag-thread-meta">
                        {thr.source === 'feishu_dm' && (
                          <span className="g-badge g-badge-blue" style={{ padding: '0 5px', fontSize: 10 }}>
                            飞书
                          </span>
                        )}
                        <span>{thr.message_count} 条消息</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="ag-thread-del"
                      aria-label={`删除对话 ${thr.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteThread(thr.id);
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </aside>

          <section className="g-card ag-canvas">
            <div className="ag-messages">
              {opsStatus && !opsStatus.configured && (
                <div className="v-callout v-callout-error" role="status">
                  <span>
                    当前未配置运营分析 Agent 模型（与安全检测模型独立）。请在服务端配置{' '}
                    <code className="geist-mono">OPS_AGENT_LLM_BASE_URL</code> +{' '}
                    <code className="geist-mono">OPS_AGENT_LLM_API_KEY</code> +{' '}
                    <code className="geist-mono">OPS_AGENT_LLM_MODEL</code>（或共享{' '}
                    <code className="geist-mono">GEMINI_API_KEY</code>）。
                  </span>
                </div>
              )}

              {loadingThread ? (
                <div className="v-empty" role="status">
                  正在加载对话记录…
                </div>
              ) : messages.length === 0 && !sending ? (
                <div className="ag-empty">
                  <div className="ag-empty-hero">
                    <h2>向 {projectName || projectId} 的 AI 数据分析师提问</h2>
                    <p>
                      系统已读取本项目的模块目录、自定义事件与指标口径。你可以直接问转化漏斗、模块耗时、跨品牌对比或具体用户卡点；也可以在飞书里私聊机器人随时提问，对话会同步留档在这里。
                    </p>
                  </div>
                  {suggestions.length > 0 && (
                    <div className="ag-suggestions" data-testid="agent-suggestions">
                      {suggestions.map((sug, idx) => (
                        <button
                          key={idx}
                          type="button"
                          className="ag-suggestion-card"
                          onClick={() => void handleSend(sug.prompt)}
                        >
                          <span className="g-badge g-badge-gray">
                            {SUGGESTION_CATEGORY_LABEL[sug.category]}
                          </span>
                          <strong>{sug.label}</strong>
                          <span>{sug.prompt}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {messages.map((msg) => (
                    <div
                      key={msg.id}
                      className={`ag-msg ${msg.role === 'user' ? 'ag-msg-user' : 'ag-msg-assistant'}`}
                    >
                      {msg.role === 'user' ? (
                        <div className="ag-bubble-user">{msg.content}</div>
                      ) : (
                        <div className="ag-assistant-card">
                          <SafeMarkdown content={msg.content} />
                          {msg.blocks.length > 0 && (
                            <div className="ag-blocks">
                              {msg.blocks.map((block, bi) => (
                                <RichBlockRenderer
                                  key={bi}
                                  block={block}
                                  threadId={activeThreadId}
                                  onSaveBlock={handleSaveBlock}
                                  onOpenFunnelDraft={onOpenFunnelDraft}
                                  onInspectActor={onInspectActor}
                                  onInspectSession={onInspectSession}
                                  onAuthExpired={onAuthExpired}
                                />
                              ))}
                            </div>
                          )}
                          {msg.tool_trace.length > 0 && (
                            <details className="ag-trace">
                              <summary>
                                <Sparkles size={12} />
                                口径与工具审计（调用 {msg.tool_trace.length} 次工具
                                {msg.model_name ? ` · ${msg.model_name}` : ''}）
                              </summary>
                              <div className="ag-trace-list">
                                {msg.tool_trace.map((step, si) => (
                                  <div key={si} className="ag-trace-step">
                                    <span className={`g-badge ${step.ok ? 'g-badge-green' : 'g-badge-red'} geist-mono`}>
                                      {step.tool}
                                    </span>
                                    <span className="geist-mono">{step.duration_ms}ms</span>
                                    <span className="geist-mono" style={{ color: 'var(--ds-gray-900)' }}>
                                      {step.args_summary}
                                    </span>
                                    <span>→ {step.result_summary}</span>
                                  </div>
                                ))}
                              </div>
                            </details>
                          )}
                        </div>
                      )}
                    </div>
                  ))}

                  {sending && optimisticUserMsg && (
                    <>
                      <div className="ag-msg ag-msg-user">
                        <div className="ag-bubble-user">{optimisticUserMsg}</div>
                      </div>
                      <div className="ag-msg ag-msg-assistant">
                        <div className="ag-live-box" role="status">
                          <div style={{ fontWeight: 600 }}>{liveStatus || '正在分析…'}</div>
                          {liveTools.length > 0 && (
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              {liveTools.map((st, idx) => (
                                <span
                                  key={idx}
                                  className={`g-badge ${st.ok ? 'g-badge-green' : 'g-badge-amber'} geist-mono`}
                                >
                                  {st.tool} ({st.duration_ms}ms)
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                        {liveBlocks.length > 0 && (
                          <div className="ag-blocks">
                            {liveBlocks.map((b, bi) => (
                              <RichBlockRenderer
                                key={bi}
                                block={b}
                                threadId={activeThreadId}
                                onSaveBlock={handleSaveBlock}
                                onOpenFunnelDraft={onOpenFunnelDraft}
                                onInspectActor={onInspectActor}
                                onInspectSession={onInspectSession}
                                onAuthExpired={onAuthExpired}
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </>
              )}

              {chatError && (
                <div className="v-callout v-callout-error" role="alert">
                  <span>{chatError}</span>
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>

            <form
              className="ag-composer"
              onSubmit={(e) => {
                e.preventDefault();
                void handleSend();
              }}
            >
              <div className="ag-composer-row">
                <textarea
                  className="g-input"
                  placeholder="输入你的业务分析问题，例如：分析近 7 天定价页到支付的流失原因，并列出带录屏的报错会话…"
                  value={input}
                  disabled={sending}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                  data-testid="agent-chat-input"
                />
                <button
                  type="submit"
                  className="g-btn g-btn-primary"
                  disabled={sending || !input.trim()}
                  data-testid="agent-chat-send"
                >
                  <Send size={14} />
                  {sending ? '分析中…' : '发送'}
                </button>
              </div>
              <div className="ag-composer-foot">
                <span>Enter 发送 · Shift+Enter 换行 · 所有查询严格按当前项目与身份权限隔离</span>
                <span>生成的漏斗与表格支持一键保存到项目看板</span>
              </div>
            </form>
          </section>
        </div>
      )}

      {/* ==================== Subtab 2: Team-Shared Saved Analyses ==================== */}
      {subtab === 'saved' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div className="g-segmented">
              {(
                [
                  ['all', '全部'],
                  ['funnel', '转化漏斗'],
                  ['module_usage', '模块耗时'],
                  ['cohort', '群组对比'],
                  ['sql', 'SQL 查询'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={savedFilter === k ? 'active' : ''}
                  onClick={() => setSavedFilter(k)}
                >
                  {label}
                </button>
              ))}
            </div>
            <span style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
              已存分析由项目全员共享，点击运行直接走确定性查询（零 LLM 延迟与费用）
            </span>
          </div>

          {visibleSavedItems.length === 0 ? (
            <section className="g-card v-empty" style={{ padding: 48 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>暂无已保存的分析卡片</div>
              <div style={{ fontSize: 13, color: 'var(--ds-gray-800)', marginBottom: 14 }}>
                在「对话分析」中让 AI 生成漏斗、模块对比或 SQL 表格后点「保存到项目」，或在飞书私聊结果卡片点「保存到项目分析」，都会沉淀在这里。
              </div>
              <button type="button" className="g-btn g-btn-primary" onClick={() => setSubtab('chat')}>
                <Sparkles size={13} />
                前往对话分析
              </button>
            </section>
          ) : (
            <div className="ag-saved-grid">
              {visibleSavedItems.map((item) => {
                const runRes = savedRunResults[item.id];
                const funnelDraft = item.kind === 'funnel' ? draftFromSavedAnalysis(item) : null;
                return (
                  <section key={item.id} className="g-card ag-saved-card">
                    <div className="v-card-head">
                      <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        {item.pinned && <Pin size={13} color="var(--ds-blue-700)" />}
                        {item.name}
                      </span>
                      <span className="g-badge g-badge-gray">{SAVED_KIND_LABEL[item.kind]}</span>
                    </div>
                    <div className="ag-saved-card-body">
                      {item.description && (
                        <div style={{ fontSize: 12.5, color: 'var(--ds-gray-900)' }}>{item.description}</div>
                      )}
                      <div style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>
                        创建人：{item.created_by_name || '成员'} · 更新于{' '}
                        {new Date(item.updated_at).toLocaleString('zh-CN')}
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="g-btn g-btn-primary g-btn-sm"
                          disabled={runningSavedId === item.id}
                          onClick={() => void handleRunSavedAnalysis(item)}
                        >
                          <Play size={12} />
                          {runningSavedId === item.id ? '运行中…' : '运行最新数据'}
                        </button>
                        {funnelDraft && onOpenFunnelDraft && (
                          <button
                            type="button"
                            className="g-btn g-btn-sm"
                            onClick={() => onOpenFunnelDraft(funnelDraft)}
                          >
                            <GitBranch size={12} />
                            在漏斗页打开
                          </button>
                        )}
                        <button
                          type="button"
                          className="g-btn g-btn-ghost g-btn-sm"
                          onClick={() => void handleTogglePin(item)}
                        >
                          <Pin size={12} />
                          {item.pinned ? '取消置顶' : '置顶'}
                        </button>
                        <button
                          type="button"
                          className="g-btn g-btn-ghost g-btn-sm"
                          onClick={() => void handleDeleteSaved(item)}
                        >
                          <Trash2 size={12} />
                          删除
                        </button>
                      </div>
                      {runRes &&
                        ('error' in runRes ? (
                          <div className="v-callout v-callout-error" role="alert">
                            <span>{runRes.error}</span>
                          </div>
                        ) : (
                          <RichBlockRenderer
                            block={runRes}
                            onOpenFunnelDraft={onOpenFunnelDraft}
                            onInspectActor={onInspectActor}
                            onInspectSession={onInspectSession}
                            onAuthExpired={onAuthExpired}
                          />
                        ))}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ==================== Subtab 3: Developer Tools (MCP, SQL Sandbox, Catalog, Feishu Setup) ==================== */}
      {subtab === 'dev' && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {catalog?.sql_engine && (
                <span className="g-badge g-badge-gray geist-mono">
                  SQL Engine: {catalog.sql_engine}
                </span>
              )}
              <span className="g-badge g-badge-green geist-mono">
                POST {toolsInfo?.mcp_endpoint || '/mcp'} · JSON-RPC 2.0
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {toolsInfo?.auth_required && onNavigateTokens && (
                <button type="button" className="g-btn" onClick={onNavigateTokens}>
                  前往签发个人 MCP Token
                </button>
              )}
              <button type="button" className="g-btn g-btn-primary" onClick={handleCopyMcp}>
                {copiedMcp ? <Check size={13} /> : <Copy size={13} />}
                {copiedMcp ? '已复制 MCP 配置' : '复制 MCP 配置 JSON'}
              </button>
            </div>
          </div>

          {catalogError && (
            <div className="v-callout v-callout-error" role="alert" style={{ marginBottom: 14 }}>
              <span>语义目录加载失败：{catalogError}</span>
            </div>
          )}

          {/* Feishu DM Bot Callback Reference */}
          <section className="g-card" style={{ marginBottom: 18 }}>
            <div className="v-card-head">
              <span className="v-card-title">飞书私聊数据分析机器人接入配置</span>
              <span className={`g-badge ${opsStatus?.feishu_bot_configured ? 'g-badge-green' : 'g-badge-gray'}`}>
                {opsStatus?.feishu_bot_configured ? '已配置企业应用' : '未启用'}
              </span>
            </div>
            <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12.5 }}>
              <div>
                复用现有飞书企业自建应用（<code className="geist-mono">PROOFTRACE_FEISHU_APP_ID / SECRET / TENANT_KEY</code>）与项目 RBAC 权限，并在飞书开放平台开启「机器人」与事件/卡片回调：
              </div>
              <div className="geist-mono" style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <div>事件订阅 URL（im.message.receive_v1）：<code>{cleanOrigin}/api/integrations/feishu/events</code></div>
                <div>互动卡片回调 URL（card.action.trigger）：<code>{cleanOrigin}/api/integrations/feishu/card</code></div>
              </div>
              <div style={{ color: 'var(--ds-gray-800)', fontSize: 12 }}>
                建议在服务端配置 <code className="geist-mono">PROOFTRACE_FEISHU_ENCRYPT_KEY</code> 或{' '}
                <code className="geist-mono">PROOFTRACE_FEISHU_VERIFICATION_TOKEN</code> 验签，并使用独立的{' '}
                <code className="geist-mono">OPS_AGENT_LLM_*</code> 指定分析模型与 Endpoint（与安全检测{' '}
                <code className="geist-mono">SECURITY_AGENT_LLM_*</code> 完全隔离）。
              </div>
            </div>
          </section>

          {/* MCP Tools Inventory */}
          <section className="g-card" style={{ marginBottom: 18 }}>
            <div className="v-card-head">
              <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Sparkles size={14} /> 内置 MCP Server 工具集 ({toolsInfo?.tools.length ?? 0})
              </span>
            </div>
            <div
              className="v-card-body"
              style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 10 }}
            >
              {(toolsInfo?.tools ?? []).map((t) => (
                <div
                  key={t.name}
                  style={{
                    padding: 12,
                    borderRadius: 'var(--ds-radius-md)',
                    background: 'var(--ds-gray-alpha-100)',
                    border: '1px solid var(--ds-gray-alpha-200)',
                  }}
                >
                  <div className="geist-mono" style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 4 }}>
                    {t.name}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ds-gray-900)', lineHeight: 1.45 }}>
                    {t.description}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Guarded Read-Only SQL Sandbox */}
          <section className="g-card" style={{ marginBottom: 18, overflow: 'hidden' }}>
            <div className="v-card-head">
              <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Terminal size={14} /> 受控只读 SQL 沙箱
              </span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {PRESET_QUERIES.map((q) => (
                  <button
                    key={q.label}
                    type="button"
                    className="g-btn"
                    style={{ height: 26, padding: '0 8px', fontSize: 11.5 }}
                    onClick={() => setSql(q.sql)}
                  >
                    {q.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <textarea
                className="g-input geist-mono"
                rows={5}
                style={{ height: 'auto', padding: 12, fontSize: 12.5, lineHeight: 1.5, resize: 'vertical' }}
                value={sql}
                onChange={(e) => setSql(e.target.value)}
                data-testid="agent-sql-input"
              />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                  自动注入 <code className="geist-mono">project_id = '{projectId}'</code> 租户隔离 · 仅允许只读 SELECT/WITH · 拦截敏感表与写语句
                </span>
                <button
                  type="button"
                  className="g-btn g-btn-primary"
                  onClick={() => void runSql()}
                  disabled={sqlRunning}
                >
                  <Play size={13} />
                  {sqlRunning ? '执行中...' : '运行只读查询'}
                </button>
              </div>
              {sqlError && (
                <div
                  className="geist-mono"
                  style={{
                    padding: 10,
                    borderRadius: 'var(--ds-radius-sm)',
                    background: 'var(--ds-red-100)',
                    color: 'var(--ds-red-900)',
                    fontSize: 12,
                  }}
                >
                  {sqlError}
                </div>
              )}
            </div>

            {sqlResult && (
              <div style={{ borderTop: '1px solid var(--ds-gray-alpha-200)', overflowX: 'auto' }}>
                <div
                  style={{
                    padding: '8px 16px',
                    fontSize: 11.5,
                    color: 'var(--ds-gray-800)',
                    display: 'flex',
                    gap: 12,
                  }}
                  className="geist-mono"
                >
                  <span>Engine: {sqlResult.engine}</span>
                  <span>
                    Rows: {sqlResult.row_count}
                    {sqlResult.truncated ? ' (truncated)' : ''}
                  </span>
                  <span>Elapsed: {sqlResult.elapsed_ms}ms</span>
                </div>
                {sqlResult.rows.length > 0 ? (
                  <table className="v-table">
                    <thead>
                      <tr>
                        {sqlResult.columns.map((col) => (
                          <th key={col} className="geist-mono">
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {sqlResult.rows.map((row, idx) => (
                        <tr key={idx}>
                          {sqlResult.columns.map((col) => (
                            <td key={col} className="geist-mono" style={{ fontSize: 12 }}>
                              {row[col] === null || row[col] === undefined ? '—' : String(row[col])}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <div className="v-empty">查询成功，返回 0 行数据。</div>
                )}
              </div>
            )}
          </section>

          {/* Narrative Compressor Preview */}
          <section className="g-card" style={{ marginBottom: 18, overflow: 'hidden' }}>
            <div className="v-card-head">
              <span className="v-card-title">行为叙事压缩预览 (Heartbeat Collapsed)</span>
            </div>
            <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <div className="g-segmented">
                  <button
                    type="button"
                    className={narrativeScope === 'actor' ? 'active' : ''}
                    onClick={() => setNarrativeScope('actor')}
                  >
                    按用户 (actor_id)
                  </button>
                  <button
                    type="button"
                    className={narrativeScope === 'session' ? 'active' : ''}
                    onClick={() => setNarrativeScope('session')}
                  >
                    按会话 (session_id)
                  </button>
                </div>
                <input
                  className="g-input geist-mono"
                  style={{ flex: 1, minWidth: 240 }}
                  placeholder={
                    narrativeScope === 'actor' ? '输入 user_id / anonymous_id...' : '输入 session_id...'
                  }
                  value={narrativeTarget}
                  onChange={(e) => setNarrativeTarget(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void fetchNarrative(narrativeTarget, narrativeScope);
                  }}
                />
                <button
                  type="button"
                  className="g-btn g-btn-primary"
                  onClick={() => void fetchNarrative(narrativeTarget, narrativeScope)}
                  disabled={narrativeLoading}
                >
                  {narrativeLoading ? '压缩中...' : '生成压缩叙事'}
                </button>
              </div>

              {narrativeError && (
                <div className="v-callout v-callout-error" role="alert" style={{ marginBottom: 10 }}>
                  <span>{narrativeError}</span>
                </div>
              )}

              {narrative && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div
                    style={{
                      padding: 12,
                      borderRadius: 'var(--ds-radius-md)',
                      background: 'var(--ds-gray-alpha-100)',
                      fontSize: 13,
                      lineHeight: 1.5,
                    }}
                  >
                    <strong>摘要：</strong>
                    {narrative.summary_text}
                    <div className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-800)', marginTop: 6 }}>
                      原始事件 {narrative.total_raw_events} 条 · 已折叠心跳/离页 {narrative.collapsed_heartbeats} 条 ·
                      去重活跃 {formatDuration(narrative.deduped_active_ms)} · 总跨度 {formatDuration(narrative.wall_span_ms)}
                    </div>
                  </div>
                  {narrative.steps.length > 0 && (
                    <pre className="v-log-json geist-mono" style={{ maxHeight: 280, overflow: 'auto', margin: 0 }}>
                      {narrative.steps
                        .map((s) => `[+${s.offset_sec.toFixed(1)}s] (${s.category}) [${s.module_key}] ${s.summary}`)
                        .join('\n')}
                    </pre>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* Semantic Catalog Explorer */}
          <section className="g-card" style={{ overflow: 'hidden' }}>
            <div className="v-card-head">
              <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <BookOpen size={14} /> Semantic Catalog (指标口径 &amp; 模块字典)
              </span>
              <span className="g-badge g-badge-gray geist-mono">
                {catalog?.app_name ? `${catalog.app_name} · ` : ''}
                {catalog?.modules.length ?? 0} 模块 · {catalog?.metrics_glossary.length ?? 0} 指标 · {catalog?.events.length ?? 0} 事件
              </span>
            </div>
            <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 8 }}>指标口径词典 (Metrics Glossary)</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 8 }}>
                  {(catalog?.metrics_glossary ?? []).map((m) => (
                    <div
                      key={m.name}
                      style={{
                        padding: 10,
                        borderRadius: 'var(--ds-radius-sm)',
                        border: '1px solid var(--ds-gray-alpha-200)',
                        fontSize: 12,
                      }}
                    >
                      <div className="geist-mono" style={{ fontWeight: 600 }}>
                        {m.name} <span style={{ color: 'var(--ds-gray-700)', fontWeight: 400 }}>({m.unit})</span>
                      </div>
                      <div style={{ color: 'var(--ds-gray-900)', marginTop: 4 }}>{m.description}</div>
                      <div className="geist-mono" style={{ fontSize: 11, color: 'var(--ds-gray-800)', marginTop: 4 }}>
                        Formula: {m.formula}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {catalog && catalog.modules.length > 0 && (
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 8 }}>
                    已同步宿主模块与 Route Spec ({catalog.modules.length})
                  </div>
                  <div className="v-table-scroll">
                    <table className="v-table">
                      <thead>
                        <tr>
                          <th>模块 Key</th>
                          <th>名称</th>
                          <th>路由</th>
                          <th>Route Spec 语义摘要</th>
                        </tr>
                      </thead>
                      <tbody>
                        {catalog.modules.map((m) => (
                          <tr key={m.module_key}>
                            <td className="geist-mono" style={{ fontSize: 12 }}>
                              {m.module_key}
                            </td>
                            <td>{m.label}</td>
                            <td className="geist-mono" style={{ fontSize: 12 }}>
                              {m.path}
                            </td>
                            <td style={{ fontSize: 12, color: 'var(--ds-gray-900)' }}>
                              {m.spec_summary || '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </section>
        </>
      )}
    </>
  );
};
