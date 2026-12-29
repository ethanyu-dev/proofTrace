import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Bookmark,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Layers,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  UserCheck,
  Wrench,
  X,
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
import { formatDuration, formatRelativeTime, formatTime } from './format';
import {
  buildFunnelRequest,
  draftFromFunnelRequest,
  draftFromSavedAnalysis,
  specFromFunnelDraft,
} from './funnel';
import { FunnelReport } from './FunnelReport';
import { SafeMarkdown } from './SafeMarkdown';
import { ToolTracePanel, type ActiveToolCallItem } from './ToolTracePanel';
import './agent-workbench.css';

export type AgentSubtabKey = 'chat' | 'saved' | 'dev';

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

function downloadRowsCsv(filename: string, columns: string[], rows: Array<Record<string, unknown>>) {
  const escapeCsv = (val: unknown) => {
    const s = val === null || val === undefined ? '' : String(val);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = columns.map(escapeCsv).join(',');
  const body = rows.map((r) => columns.map((c) => escapeCsv(r[c])).join(',')).join('\n');
  // Prepend UTF-8 BOM so Chinese characters render properly in Excel
  const blob = new Blob([`\uFEFF${header}\n${body}`], { type: 'text/csv;charset=utf-8;' });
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
  onInspectActor,
  onInspectSession,
  onAuthExpired,
}: {
  block: AgentMessageBlock;
  threadId?: string;
  onSaveBlock?: (payload: SavedAnalysisInput) => Promise<void>;
  onInspectActor?: (actorId: string) => void;
  onInspectSession?: (session: SessionSummary) => void;
  onAuthExpired?: (err: unknown) => void;
}) {
  const [savedOk, setSavedOk] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showSql, setShowSql] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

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
          onSaveBlock ? (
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
              {savedOk ? '已保存' : '保存'}
            </button>
          ) : undefined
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
          <button
            type="button"
            className="ag-block-collapse-title"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
          >
            <ChevronDown size={13} className={`ag-block-chevron ${collapsed ? 'collapsed' : ''}`} />
            <UserCheck size={14} />
            <span>{block.title}</span>
          </button>
          {block.context && (
            <span className="g-badge g-badge-gray">{block.context}</span>
          )}
        </div>
        {!collapsed && (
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
                  <span className="geist-mono ag-session-path">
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
        )}
      </div>
    );
  }

  if (block.type === 'module_usage') {
    const visibleRows = block.report.rows.slice(0, 12);
    const hasMoreRows = block.report.rows.length > visibleRows.length;
    return (
      <div className="ag-block-card">
        <div className="ag-block-head">
          <button
            type="button"
            className="ag-block-collapse-title"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
          >
            <ChevronDown size={13} className={`ag-block-chevron ${collapsed ? 'collapsed' : ''}`} />
            <Layers size={14} />
            <span>{block.title}</span>
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {hasMoreRows && (
              <span className="ag-block-hint tabular-nums">
                前 {visibleRows.length} / {block.report.rows.length} 项
              </span>
            )}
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
                {savedOk ? '已保存' : '保存'}
              </button>
            )}
          </div>
        </div>
        {!collapsed && (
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
                {visibleRows.map((r, i) => (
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
        )}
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
              {savedOk ? '已保存' : '保存'}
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
              查看用户会话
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
            <details className="ag-inline-details">
              <summary>
                <ChevronRight size={13} className="ag-inline-details-chevron" />
                展开时间线（{n.steps.length} 步）
              </summary>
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
    const visibleRows = block.rows.slice(0, 30);
    const hasHiddenRows = block.rows.length > visibleRows.length || Boolean(block.truncated);
    return (
      <div className="ag-block-card">
        <div className="ag-block-head">
          <button
            type="button"
            className="ag-block-collapse-title"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
          >
            <ChevronDown size={13} className={`ag-block-chevron ${collapsed ? 'collapsed' : ''}`} />
            <Terminal size={13} />
            <span>{block.title}</span>
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {hasHiddenRows && (
              <span className="ag-block-hint tabular-nums">
                展示前 {visibleRows.length} 行{block.truncated ? '（完整数据可导出 CSV）' : ` / 共 ${block.rows.length} 行`}
              </span>
            )}
            {block.sql && (
              <button
                type="button"
                className="g-btn g-btn-ghost g-btn-sm"
                onClick={() => setShowSql((v) => !v)}
              >
                {showSql ? '隐藏 SQL' : 'SQL'}
              </button>
            )}
            {block.rows.length > 0 && (
              <button
                type="button"
                className="g-btn g-btn-ghost g-btn-sm"
                onClick={() => downloadRowsCsv(`${block.title || 'query'}.csv`, block.columns, block.rows)}
              >
                <Download size={12} />
                CSV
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
                {savedOk ? '已保存' : '保存'}
              </button>
            )}
          </div>
        </div>
        {!collapsed && (
          <>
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
                    {visibleRows.map((row, idx) => (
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
          </>
        )}
      </div>
    );
  }

  return null;
}

function AssistantMessageActions({
  content,
  createdAt,
}: {
  content: string;
  createdAt: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="ag-msg-actions">
      <button
        type="button"
        className="ag-msg-action-btn"
        onClick={handleCopy}
        title="复制回答内容"
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
        {copied ? '已复制' : '复制'}
      </button>
      {createdAt && (
        <span className="ag-msg-time tabular-nums" title={createdAt}>
          {formatTime(createdAt)}
        </span>
      )}
    </div>
  );
}

interface AgentWorkbenchViewProps {
  projectId: string;
  projectName?: string;
  refreshVersion?: number;
  initialThreadId?: string;
  initialSubtab?: AgentSubtabKey;
  initialNarrativeActorId?: string;
  onRouteStateChange?: (next: { subtab: AgentSubtabKey; threadId: string }) => void;
  onNavigateTokens?: () => void;
  onInspectActor?: (actorId: string) => void;
  onInspectSession?: (session: SessionSummary) => void;
  onAuthExpired?: (err: unknown) => void;
}

export const AgentWorkbenchView: React.FC<AgentWorkbenchViewProps> = ({
  projectId,
  projectName,
  refreshVersion = 0,
  initialThreadId = '',
  initialSubtab = 'chat',
  initialNarrativeActorId = '',
  onRouteStateChange,
  onNavigateTokens,
  onInspectActor,
  onInspectSession,
  onAuthExpired,
}) => {
  const [subtab, setSubtab] = useState<AgentSubtabKey>(initialSubtab);
  const [opsStatus, setOpsStatus] = useState<OpsAgentRuntimeStatus | null>(null);
  const [suggestions, setSuggestions] = useState<OpsAgentSuggestion[]>([]);

  // Chat state
  const [threads, setThreads] = useState<AgentThreadRecord[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string>(initialThreadId);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteThreadId, setConfirmDeleteThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AgentMessageRecord[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState('');
  const [lastFailedPrompt, setLastFailedPrompt] = useState('');
  const [optimisticUserMsg, setOptimisticUserMsg] = useState<string | null>(null);
  const [liveStatus, setLiveStatus] = useState('');
  const [liveTools, setLiveTools] = useState<SecurityAgentToolTraceStep[]>([]);
  const [liveActiveTools, setLiveActiveTools] = useState<ActiveToolCallItem[]>([]);
  const [liveBlocks, setLiveBlocks] = useState<AgentMessageBlock[]>([]);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const stickToBottomRef = useRef(true);
  const skipThreadFetchForIdRef = useRef<string>('');
  const streamAbortRef = useRef<AbortController | null>(null);
  const toolCallSeqRef = useRef(0);
  const renameHandledRef = useRef(false);

  // Saved analyses state
  const [savedItems, setSavedItems] = useState<SavedAnalysisRecord[]>([]);
  const [savedFilter, setSavedFilter] = useState<SavedAnalysisKind | 'all'>('all');
  const [runningSavedId, setRunningSavedId] = useState<string>('');
  const [savedRunResults, setSavedRunResults] = useState<
    Record<string, AgentMessageBlock | { error: string }>
  >({});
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

  const syncRouteState = useCallback(
    (nextSubtab: AgentSubtabKey, nextThreadId: string) => {
      onRouteStateChange?.({ subtab: nextSubtab, threadId: nextThreadId });
    },
    [onRouteStateChange]
  );

  const handleSelectSubtab = (next: AgentSubtabKey) => {
    setSubtab(next);
    syncRouteState(next, activeThreadId);
  };

  const handleSelectThread = (threadId: string) => {
    setConfirmDeleteThreadId(null);
    setRenamingThreadId(null);
    setActiveThreadId(threadId);
    syncRouteState('chat', threadId);
  };

  useEffect(() => {
    if (initialSubtab) setSubtab(initialSubtab);
  }, [initialSubtab]);

  useEffect(() => {
    if (initialThreadId) setActiveThreadId(initialThreadId);
  }, [initialThreadId]);

  // Auto-resize composer textarea cleanly up to 160px
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(160, Math.max(34, el.scrollHeight))}px`;
  }, [input, subtab]);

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
      setLiveActiveTools([]);
      setLiveBlocks([]);
    }
    if (!activeThreadId) {
      setMessages([]);
      return;
    }
    let active = true;
    setLoadingThread(true);
    setChatError('');
    setLastFailedPrompt('');
    void consoleApi
      .getAgentThread(projectId, activeThreadId)
      .then((detail) => {
        if (active) {
          stickToBottomRef.current = true;
          setMessages(detail.messages);
        }
      })
      .catch((err) => {
        if (!active) return;
        onAuthExpired?.(err);
        setMessages([]);
        if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
          setChatError('无法访问该对话（可能已删除或无权查看）');
        }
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

  // Smart sticky auto-scroll: only scroll if user is already near bottom
  const handleMessagesScroll = () => {
    const el = messagesScrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 120;
  };

  useEffect(() => {
    if ((messages.length > 0 || sending) && stickToBottomRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [messages.length, sending, liveBlocks.length, liveTools.length]);

  const resetLiveState = useCallback(() => {
    setSending(false);
    setOptimisticUserMsg(null);
    setLiveStatus('');
    setLiveTools([]);
    setLiveActiveTools([]);
    setLiveBlocks([]);
  }, []);

  const handleStopStream = () => {
    if (!streamAbortRef.current) return;
    const promptToRestore = optimisticUserMsg;
    streamAbortRef.current.abort();
    streamAbortRef.current = null;
    resetLiveState();
    if (promptToRestore && !input.trim()) {
      setInput(promptToRestore);
    }
    flashToast('已停止本次分析');
  };

  const handleNewThread = async () => {
    setChatError('');
    setLastFailedPrompt('');
    setConfirmDeleteThreadId(null);
    setRenamingThreadId(null);
    try {
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      resetLiveState();
      const { thread } = await consoleApi.createAgentThread(projectId);
      setThreads((prev) => [thread, ...prev]);
      skipThreadFetchForIdRef.current = thread.id;
      setActiveThreadId(thread.id);
      setMessages([]);
      syncRouteState('chat', thread.id);
      composerRef.current?.focus();
    } catch (err) {
      onAuthExpired?.(err);
      setChatError(err instanceof Error ? err.message : '创建对话失败');
    }
  };

  const handleCommitRename = async (threadId: string) => {
    if (renameHandledRef.current) return;
    renameHandledRef.current = true;
    const nextTitle = renameDraft.trim();
    setRenamingThreadId(null);
    if (!nextTitle) return;
    const existing = threads.find((t) => t.id === threadId);
    if (existing && existing.title === nextTitle) return;
    try {
      const { thread } = await consoleApi.updateAgentThreadTitle(projectId, threadId, nextTitle);
      setThreads((prev) => prev.map((t) => (t.id === thread.id ? thread : t)));
    } catch (err) {
      onAuthExpired?.(err);
      flashToast(err instanceof Error ? err.message : '重命名失败');
    }
  };

  const handleDeleteThread = async (threadId: string) => {
    setConfirmDeleteThreadId(null);
    try {
      await consoleApi.deleteAgentThread(projectId, threadId);
      setThreads((prev) => {
        const next = prev.filter((t) => t.id !== threadId);
        if (activeThreadId === threadId) {
          const fallbackId = next[0]?.id ?? '';
          setActiveThreadId(fallbackId);
          syncRouteState('chat', fallbackId);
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
    setLastFailedPrompt('');
    setInput('');
    stickToBottomRef.current = true;
    setSending(true);
    setOptimisticUserMsg(content);
    setLiveStatus('正在规划分析步骤…');
    setLiveTools([]);
    setLiveActiveTools([]);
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
        syncRouteState('chat', thread.id);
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
          onToolStart: (tool, label, args) => {
            if (ac.signal.aborted) return;
            setLiveStatus(label);
            const id = `t_${++toolCallSeqRef.current}`;
            const argsSummary = args && Object.keys(args).length > 0 ? JSON.stringify(args) : '';
            setLiveActiveTools((prev) => [...prev, { id, tool, label, argsSummary }]);
          },
          onToolEnd: (step) => {
            if (ac.signal.aborted) return;
            setLiveActiveTools((prev) => {
              let idx = prev.findIndex(
                (item) => item.tool === step.tool && item.argsSummary === step.args_summary
              );
              if (idx === -1) {
                idx = prev.findIndex((item) => item.tool === step.tool);
              }
              if (idx === -1) return prev;
              return [...prev.slice(0, idx), ...prev.slice(idx + 1)];
            });
            setLiveTools((prev) => [...prev, step]);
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
        setLastFailedPrompt(content);
      }
    } catch (err) {
      if (ac.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      onAuthExpired?.(err);
      setLastFailedPrompt(content);
      if (err instanceof ApiError && err.code === 'OPS_AGENT_NOT_CONFIGURED') {
        setChatError(err.message);
      } else {
        setChatError(err instanceof Error ? err.message : '分析执行失败');
      }
    } finally {
      if (streamAbortRef.current === ac) {
        streamAbortRef.current = null;
        resetLiveState();
      }
    }
  };

  const handleSaveBlock = useCallback(
    async (payload: SavedAnalysisInput) => {
      try {
        const { item } = await consoleApi.createSavedAnalysis(projectId, payload);
        setSavedItems((prev) => [item, ...prev.filter((x) => x.id !== item.id)]);
        flashToast(`已保存「${item.name}」到已存分析`);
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
    if (!window.confirm(`确定要删除「${item.name}」吗？`)) {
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
    <div className="ag-root" data-testid="agent-workbench">
      <div className="ag-head">
        <div className="ag-head-title-wrap">
          <h1 className="v-page-title">AI 分析</h1>
          {opsStatus && (
            <span
              className={`g-badge ${opsStatus.configured ? 'g-badge-gray' : 'g-badge-amber'} ag-model-badge`}
              title={
                opsStatus.configured
                  ? `运营分析模型：${opsStatus.provider}:${opsStatus.model}`
                  : '未配置运营分析 Agent 模型（OPS_AGENT_*）'
              }
            >
              <span className={`g-dot ${opsStatus.configured ? 'g-dot-green' : 'g-dot-amber'}`} />
              <span className="geist-mono">
                {opsStatus.configured ? opsStatus.model : '模型未配置'}
              </span>
            </span>
          )}
          {opsStatus?.feishu_bot_configured && (
            <span className="g-badge g-badge-blue">飞书已连通</span>
          )}
        </div>

        <div className="ag-head-meta">
          <div className="g-segmented" role="tablist" aria-label="AI 分析视图">
            <button
              type="button"
              role="tab"
              aria-selected={subtab === 'chat'}
              className={subtab === 'chat' ? 'active' : ''}
              onClick={() => handleSelectSubtab('chat')}
            >
              <MessageSquare size={13} />
              对话分析
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subtab === 'saved'}
              className={subtab === 'saved' ? 'active' : ''}
              onClick={() => handleSelectSubtab('saved')}
            >
              <Bookmark size={13} />
              已存分析{savedItems.length > 0 ? ` (${savedItems.length})` : ''}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subtab === 'dev'}
              className={subtab === 'dev' ? 'active' : ''}
              onClick={() => handleSelectSubtab('dev')}
            >
              <Wrench size={13} />
              开发者工具
            </button>
          </div>
        </div>
      </div>

      {toast && (
        <div className="v-callout v-callout-success" role="status" style={{ marginBottom: 12 }}>
          <span>{toast}</span>
        </div>
      )}

      {/* ==================== Subtab 1: Conversational Ops Analyst ==================== */}
      {subtab === 'chat' && (
        <div className={`ag-chat-shell ${sidebarOpen ? '' : 'sidebar-collapsed'}`}>
          {sidebarOpen && (
            <aside className="g-card ag-sidebar" aria-label="历史分析对话">
              <div className="ag-sidebar-head">
                <button
                  type="button"
                  className="g-btn g-btn-primary ag-new-chat-btn"
                  onClick={() => void handleNewThread()}
                >
                  <Plus size={14} />
                  新建对话
                </button>
                <button
                  type="button"
                  className="g-btn g-btn-ghost v-icon-btn"
                  aria-label="收起对话列表"
                  title="收起对话列表"
                  onClick={() => setSidebarOpen(false)}
                >
                  <PanelLeftClose size={15} />
                </button>
              </div>
              <div className="ag-thread-list" data-testid="agent-thread-list">
                {threads.length === 0 ? (
                  <div className="ag-thread-empty">暂无历史对话</div>
                ) : (
                  threads.map((thr) => {
                    const isRenaming = renamingThreadId === thr.id;
                    const isConfirmingDel = confirmDeleteThreadId === thr.id;
                    return (
                      <div
                        key={thr.id}
                        className={`ag-thread-item ${thr.id === activeThreadId ? 'active' : ''}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          if (!isRenaming && !isConfirmingDel) handleSelectThread(thr.id);
                        }}
                        onKeyDown={(e) => {
                          if (!isRenaming && !isConfirmingDel && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            handleSelectThread(thr.id);
                          }
                        }}
                      >
                        {isRenaming ? (
                          <div
                            className="ag-thread-rename"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              className="g-input ag-thread-rename-input"
                              value={renameDraft}
                              autoFocus
                              maxLength={160}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                  e.preventDefault();
                                  void handleCommitRename(thr.id);
                                } else if (e.key === 'Escape') {
                                  renameHandledRef.current = true;
                                  setRenamingThreadId(null);
                                }
                              }}
                              onBlur={() => void handleCommitRename(thr.id)}
                            />
                          </div>
                        ) : (
                          <>
                            <div className="ag-thread-main">
                              <div className="ag-thread-title" title={thr.title}>
                                {thr.title}
                              </div>
                              <div className="ag-thread-meta">
                                {thr.source === 'feishu_dm' && (
                                  <span className="g-badge g-badge-blue ag-thread-feishu-tag">
                                    飞书
                                  </span>
                                )}
                                <span>{formatRelativeTime(thr.updated_at)}</span>
                                <span>·</span>
                                <span className="tabular-nums">{thr.message_count} 条</span>
                              </div>
                            </div>

                            {isConfirmingDel ? (
                              <div
                                className="ag-thread-confirm"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  className="ag-thread-confirm-yes"
                                  aria-label={`确认删除 ${thr.title}`}
                                  onClick={() => void handleDeleteThread(thr.id)}
                                >
                                  删除
                                </button>
                                <button
                                  type="button"
                                  className="ag-thread-confirm-no"
                                  aria-label="取消删除"
                                  onClick={() => setConfirmDeleteThreadId(null)}
                                >
                                  <X size={12} />
                                </button>
                              </div>
                            ) : (
                              <div
                                className="ag-thread-actions"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  className="ag-thread-icon-btn"
                                  aria-label={`重命名对话 ${thr.title}`}
                                  title="重命名"
                                  onClick={() => {
                                    setConfirmDeleteThreadId(null);
                                    renameHandledRef.current = false;
                                    setRenamingThreadId(thr.id);
                                    setRenameDraft(thr.title);
                                  }}
                                >
                                  <Pencil size={12} />
                                </button>
                                <button
                                  type="button"
                                  className="ag-thread-icon-btn danger"
                                  aria-label={`删除对话 ${thr.title}`}
                                  title="删除对话"
                                  onClick={() => setConfirmDeleteThreadId(thr.id)}
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </aside>
          )}

          <section className="g-card ag-canvas">
            {!sidebarOpen && (
              <div className="ag-canvas-bar">
                <button
                  type="button"
                  className="g-btn g-btn-ghost g-btn-sm"
                  aria-label="展开对话列表"
                  onClick={() => setSidebarOpen(true)}
                >
                  <PanelLeftOpen size={14} />
                  历史对话{threads.length > 0 ? ` (${threads.length})` : ''}
                </button>
                <button
                  type="button"
                  className="g-btn g-btn-ghost g-btn-sm"
                  onClick={() => void handleNewThread()}
                >
                  <Plus size={13} />
                  新建对话
                </button>
              </div>
            )}

            <div
              className="ag-messages"
              ref={messagesScrollRef}
              onScroll={handleMessagesScroll}
            >
              <div className="ag-messages-inner">
                {opsStatus && !opsStatus.configured && (
                  <div className="v-callout v-callout-error" role="status">
                    <span>
                      未配置运营分析模型。请在服务端配置{' '}
                      <code className="geist-mono">OPS_AGENT_LLM_BASE_URL</code> /{' '}
                      <code className="geist-mono">OPS_AGENT_LLM_API_KEY</code> /{' '}
                      <code className="geist-mono">OPS_AGENT_LLM_MODEL</code>（或{' '}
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
                      <div className="ag-empty-icon" aria-hidden="true">
                        <Sparkles size={18} />
                      </div>
                      <h2>向 {projectName || projectId} 提问</h2>
                      <p>支持转化漏斗、模块耗时、异常排查与会话回放</p>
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
                            <div className="ag-suggestion-head">
                              <span className="ag-suggestion-cat">
                                {SUGGESTION_CATEGORY_LABEL[sug.category]}
                              </span>
                              <ArrowUpRight size={14} className="ag-suggestion-arrow" />
                            </div>
                            <strong>{sug.label}</strong>
                            <span className="ag-suggestion-desc">{sug.prompt}</span>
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
                            {msg.tool_trace.length > 0 && (
                              <ToolTracePanel
                                steps={msg.tool_trace}
                                defaultOpen={false}
                                modelName={msg.model_name}
                                promptTokens={msg.prompt_tokens}
                                completionTokens={msg.completion_tokens}
                                testId={`tool-trace-${msg.id}`}
                              />
                            )}
                            <SafeMarkdown content={msg.content} />
                            {msg.blocks.length > 0 && (
                              <div className="ag-blocks">
                                {msg.blocks.map((block, bi) => (
                                  <RichBlockRenderer
                                    key={bi}
                                    block={block}
                                    threadId={activeThreadId}
                                    onSaveBlock={handleSaveBlock}
                                    onInspectActor={onInspectActor}
                                    onInspectSession={onInspectSession}
                                    onAuthExpired={onAuthExpired}
                                  />
                                ))}
                              </div>
                            )}
                            <AssistantMessageActions
                              content={msg.content}
                              createdAt={msg.created_at}
                            />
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
                          <div className="ag-assistant-card ag-assistant-streaming">
                            <ToolTracePanel
                              running
                              steps={liveTools}
                              activeTools={liveActiveTools}
                              liveStatus={liveStatus}
                              defaultOpen={false}
                              testId="tool-trace-live"
                            />
                            {liveBlocks.length > 0 && (
                              <div className="ag-blocks">
                                {liveBlocks.map((b, bi) => (
                                  <RichBlockRenderer
                                    key={bi}
                                    block={b}
                                    threadId={activeThreadId}
                                    onSaveBlock={handleSaveBlock}
                                    onInspectActor={onInspectActor}
                                    onInspectSession={onInspectSession}
                                    onAuthExpired={onAuthExpired}
                                  />
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </>
                    )}
                  </>
                )}

                {chatError && (
                  <div className="v-callout v-callout-error ag-error-bar" role="alert">
                    <span>{chatError}</span>
                    {lastFailedPrompt && !sending && (
                      <div className="ag-error-actions">
                        <button
                          type="button"
                          className="g-btn g-btn-sm"
                          onClick={() => void handleSend(lastFailedPrompt)}
                        >
                          <RotateCcw size={12} />
                          重试
                        </button>
                        <button
                          type="button"
                          className="g-btn g-btn-ghost g-btn-sm"
                          onClick={() => {
                            setInput(lastFailedPrompt);
                            setChatError('');
                            setLastFailedPrompt('');
                            composerRef.current?.focus();
                          }}
                        >
                          编辑问题
                        </button>
                      </div>
                    )}
                  </div>
                )}
                <div ref={messagesEndRef} />
              </div>
            </div>

            <form
              className="ag-composer"
              onSubmit={(e) => {
                e.preventDefault();
                void handleSend();
              }}
            >
              <div className="ag-composer-box">
                <textarea
                  ref={composerRef}
                  rows={1}
                  className="ag-composer-input"
                  placeholder="输入你的分析问题，例如：分析近 7 天定价页到支付的流失原因…"
                  value={input}
                  disabled={sending}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'Enter' &&
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing &&
                      e.keyCode !== 229
                    ) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                  data-testid="agent-chat-input"
                />
                <div className="ag-composer-actions">
                  {sending ? (
                    <button
                      type="button"
                      className="g-btn ag-stop-btn"
                      onClick={handleStopStream}
                      aria-label="停止生成"
                      data-testid="agent-chat-stop"
                    >
                      <Square size={12} fill="currentColor" />
                      停止
                    </button>
                  ) : (
                    <button
                      type="submit"
                      className="g-btn g-btn-primary ag-send-btn"
                      disabled={!input.trim()}
                      aria-label="发送"
                      data-testid="agent-chat-send"
                    >
                      <ArrowUp size={15} />
                    </button>
                  )}
                </div>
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
          </div>

          {visibleSavedItems.length === 0 ? (
            <section className="g-card v-empty" style={{ padding: 48 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>暂无已保存的分析</div>
              <div style={{ fontSize: 13, color: 'var(--ds-gray-800)', marginBottom: 16 }}>
                在对话分析中点击图表卡片右上角的「保存」，即可沉淀为项目共享的实时分析视图。
              </div>
              <button
                type="button"
                className="g-btn g-btn-primary"
                onClick={() => handleSelectSubtab('chat')}
              >
                <Sparkles size={13} />
                前往对话分析
              </button>
            </section>
          ) : (
            <div className="ag-saved-grid">
              {visibleSavedItems.map((item) => {
                const runRes = savedRunResults[item.id];
                const hasResult = Boolean(runRes);
                return (
                  <section
                    key={item.id}
                    className={`g-card ag-saved-card ${hasResult ? 'is-expanded' : ''}`}
                  >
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
                        {item.created_by_name || '成员'} · 更新于 {formatRelativeTime(item.updated_at)}
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <button
                          type="button"
                          className="g-btn g-btn-primary g-btn-sm"
                          disabled={runningSavedId === item.id}
                          onClick={() => void handleRunSavedAnalysis(item)}
                        >
                          <Play size={12} />
                          {runningSavedId === item.id ? '运行中…' : hasResult ? '刷新数据' : '运行'}
                        </button>
                        {hasResult && (
                          <button
                            type="button"
                            className="g-btn g-btn-ghost g-btn-sm"
                            onClick={() =>
                              setSavedRunResults((prev) => {
                                const next = { ...prev };
                                delete next[item.id];
                                return next;
                              })
                            }
                          >
                            收起结果
                          </button>
                        )}
                        {item.source_thread_id &&
                          threads.some((t) => t.id === item.source_thread_id) && (
                            <button
                              type="button"
                              className="g-btn g-btn-ghost g-btn-sm"
                              onClick={() => {
                                setSubtab('chat');
                                handleSelectThread(item.source_thread_id!);
                              }}
                            >
                              <ExternalLink size={12} />
                              原对话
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

      {/* ==================== Subtab 3: Developer Tools (SQL Sandbox, Narrative, Catalog, MCP) ==================== */}
      {subtab === 'dev' && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {catalog?.sql_engine && (
                <span className="g-badge g-badge-gray geist-mono">
                  SQL: {catalog.sql_engine}
                </span>
              )}
              <span className="g-badge g-badge-green geist-mono">
                MCP {toolsInfo?.mcp_endpoint || '/mcp'}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {toolsInfo?.auth_required && onNavigateTokens && (
                <button type="button" className="g-btn" onClick={onNavigateTokens}>
                  签发个人 MCP Token
                </button>
              )}
              <button type="button" className="g-btn g-btn-primary" onClick={handleCopyMcp}>
                {copiedMcp ? <Check size={13} /> : <Copy size={13} />}
                {copiedMcp ? '已复制 MCP 配置' : '复制 MCP 配置'}
              </button>
            </div>
          </div>

          {catalogError && (
            <div className="v-callout v-callout-error" role="alert" style={{ marginBottom: 14 }}>
              <span>语义目录加载失败：{catalogError}</span>
            </div>
          )}

          {/* Guarded Read-Only SQL Sandbox */}
          <section className="g-card" style={{ marginBottom: 16, overflow: 'hidden' }}>
            <div className="v-card-head">
              <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Terminal size={14} /> 受控只读 SQL 沙箱
              </span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {PRESET_QUERIES.map((q) => (
                  <button
                    key={q.label}
                    type="button"
                    className="g-btn g-btn-sm"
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
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                  自动限定 <code className="geist-mono">project_id = '{projectId}'</code> · 仅允许只读 SELECT/WITH
                </span>
                <button
                  type="button"
                  className="g-btn g-btn-primary"
                  onClick={() => void runSql()}
                  disabled={sqlRunning}
                >
                  <Play size={13} />
                  {sqlRunning ? '执行中…' : '运行查询'}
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
          <section className="g-card" style={{ marginBottom: 16, overflow: 'hidden' }}>
            <div className="v-card-head">
              <span className="v-card-title">行为叙事压缩预览</span>
            </div>
            <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <div className="g-segmented">
                  <button
                    type="button"
                    className={narrativeScope === 'actor' ? 'active' : ''}
                    onClick={() => setNarrativeScope('actor')}
                  >
                    按用户
                  </button>
                  <button
                    type="button"
                    className={narrativeScope === 'session' ? 'active' : ''}
                    onClick={() => setNarrativeScope('session')}
                  >
                    按会话
                  </button>
                </div>
                <input
                  className="g-input geist-mono"
                  style={{ flex: 1, minWidth: 240 }}
                  placeholder={
                    narrativeScope === 'actor' ? '输入 user_id / anonymous_id…' : '输入 session_id…'
                  }
                  value={narrativeTarget}
                  onChange={(e) => setNarrativeTarget(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      void fetchNarrative(narrativeTarget, narrativeScope);
                    }
                  }}
                />
                <button
                  type="button"
                  className="g-btn g-btn-primary"
                  onClick={() => void fetchNarrative(narrativeTarget, narrativeScope)}
                  disabled={narrativeLoading}
                >
                  {narrativeLoading ? '压缩中…' : '生成叙事'}
                </button>
              </div>

              {narrativeError && (
                <div className="v-callout v-callout-error" role="alert">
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
          <section className="g-card" style={{ marginBottom: 16, overflow: 'hidden' }}>
            <div className="v-card-head">
              <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <BookOpen size={14} /> Semantic Catalog
              </span>
              <span className="g-badge g-badge-gray geist-mono">
                {catalog?.app_name ? `${catalog.app_name} · ` : ''}
                {catalog?.modules.length ?? 0} 模块 · {catalog?.metrics_glossary.length ?? 0} 指标 · {catalog?.events.length ?? 0} 事件
              </span>
            </div>
            <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 8 }}>指标口径词典</div>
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
                        {m.formula}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {catalog && catalog.modules.length > 0 && (
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 8 }}>
                    已同步模块与路由 ({catalog.modules.length})
                  </div>
                  <div className="v-table-scroll">
                    <table className="v-table">
                      <thead>
                        <tr>
                          <th>模块 Key</th>
                          <th>名称</th>
                          <th>路由</th>
                          <th>语义摘要</th>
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

          {/* Collapsible MCP Tools & Feishu Reference */}
          <section className="g-card" style={{ overflow: 'hidden' }}>
            <details className="ag-dev-disclosure">
              <summary className="ag-dev-disclosure-head">
                <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <ChevronRight size={14} className="ag-inline-details-chevron" />
                  内置 MCP 工具清单 ({toolsInfo?.tools.length ?? 0}) 与飞书接入地址
                </span>
                <span className={`g-badge ${opsStatus?.feishu_bot_configured ? 'g-badge-green' : 'g-badge-gray'}`}>
                  {opsStatus?.feishu_bot_configured ? '飞书已配置' : '飞书未启用'}
                </span>
              </summary>
              <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div className="geist-mono" style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, padding: 10, borderRadius: 'var(--ds-radius-sm)', background: 'var(--ds-gray-alpha-100)' }}>
                  <div>飞书事件回调（im.message.receive_v1）：<code>{cleanOrigin}/api/integrations/feishu/events</code></div>
                  <div>飞书卡片回调（card.action.trigger）：<code>{cleanOrigin}/api/integrations/feishu/card</code></div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 10 }}>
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
              </div>
            </details>
          </section>
        </>
      )}
    </div>
  );
};
