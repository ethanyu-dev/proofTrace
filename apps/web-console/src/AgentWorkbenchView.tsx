import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BookOpen, Check, Copy, Play, Sparkles, Terminal } from 'lucide-react';
import type { ReadonlyQueryResult, SessionNarrativeResult } from '@prooftrace/protocol';
import { consoleApi, type AgentCatalogResponse, type AgentToolsResponse } from './api';
import { formatDuration } from './format';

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

interface AgentWorkbenchViewProps {
  projectId: string;
  refreshVersion?: number;
  initialNarrativeActorId?: string;
  onNavigateTokens?: () => void;
  onAuthExpired?: (err: unknown) => void;
}

export const AgentWorkbenchView: React.FC<AgentWorkbenchViewProps> = ({
  projectId,
  refreshVersion = 0,
  initialNarrativeActorId = '',
  onNavigateTokens,
  onAuthExpired,
}) => {
  const [catalog, setCatalog] = useState<AgentCatalogResponse | null>(null);
  const [toolsInfo, setToolsInfo] = useState<AgentToolsResponse | null>(null);
  const [catalogError, setCatalogError] = useState<string>('');
  const [copiedMcp, setCopiedMcp] = useState(false);

  // Read-only SQL sandbox state
  const [sql, setSql] = useState(PRESET_QUERIES[0].sql);
  const [sqlResult, setSqlResult] = useState<ReadonlyQueryResult | null>(null);
  const [sqlError, setSqlError] = useState<string>('');
  const [sqlRunning, setSqlRunning] = useState(false);

  // Narrative compressor preview state
  const [narrativeTarget, setNarrativeTarget] = useState(initialNarrativeActorId);
  const [narrativeScope, setNarrativeScope] = useState<'actor' | 'session'>('actor');
  const [narrative, setNarrative] = useState<SessionNarrativeResult | null>(null);
  const [narrativeError, setNarrativeError] = useState<string>('');
  const [narrativeLoading, setNarrativeLoading] = useState(false);
  const narrativeSeqRef = useRef(0);

  useEffect(() => {
    let active = true;
    setCatalogError('');
    void Promise.all([
      consoleApi.getAgentCatalog(projectId),
      consoleApi.getAgentTools(),
    ])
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
  }, [projectId, refreshVersion, onAuthExpired]);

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
        if (seq === narrativeSeqRef.current) {
          setNarrative(res);
        }
      } catch (err) {
        if (seq === narrativeSeqRef.current) {
          onAuthExpired?.(err);
          setNarrative(null);
          setNarrativeError(err instanceof Error ? err.message : '加载行为叙事失败');
        }
      } finally {
        if (seq === narrativeSeqRef.current) {
          setNarrativeLoading(false);
        }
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
  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        prooftrace: toolsInfo?.auth_required
          ? {
              url: `${mcpOrigin.replace(/\/$/, '')}/mcp`,
              headers: {
                Authorization: 'Bearer pt_pat_<YOUR_PERSONAL_TOKEN>',
              },
            }
          : {
              url: `${mcpOrigin.replace(/\/$/, '')}/mcp`,
            },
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

  return (
    <>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">Agent Analytics &amp; MCP Workbench</h1>
          <p className="v-page-subtitle">
            面向 AI Agent 的语义目录、Streamable HTTP MCP 工具集、受控只读 SQL 沙箱与会话叙事压缩
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {catalog?.sql_engine && (
            <span className="g-badge g-badge-gray geist-mono">
              SQL Engine: {catalog.sql_engine}
            </span>
          )}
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

      {/* MCP Tools Inventory */}
      <section className="g-card" style={{ marginBottom: 18 }}>
        <div className="v-card-head">
          <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Sparkles size={14} /> 内置 MCP Server 工具集 ({toolsInfo?.tools.length ?? 0})
          </span>
          <span className="g-badge g-badge-green geist-mono">
            POST {toolsInfo?.mcp_endpoint || '/mcp'} · JSON-RPC 2.0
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
            <Terminal size={14} /> 受控只读 SQL 沙箱（Agent 灵活分析通道）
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
            style={{
              height: 'auto',
              padding: 12,
              fontSize: 12.5,
              lineHeight: 1.5,
              resize: 'vertical',
            }}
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
              <span>Rows: {sqlResult.row_count}{sqlResult.truncated ? ' (truncated)' : ''}</span>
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
          <span className="v-card-title">Agent 行为叙事压缩预览 (Heartbeat Collapsed)</span>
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

              {narrative.module_segments.length > 0 && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {narrative.module_segments.map((seg, i) => (
                    <span key={i} className="g-badge g-badge-gray geist-mono">
                      {seg.module_key}
                      {seg.sub_module ? `[${seg.sub_module}]` : ''}: {formatDuration(seg.active_ms)}
                      {seg.write_success_count > 0 ? ` · ${seg.write_success_count}W` : ''}
                      {seg.write_error_count > 0 ? ` · ${seg.write_error_count}ERR` : ''}
                    </span>
                  ))}
                </div>
              )}

              {narrative.steps.length > 0 && (
                <pre
                  className="v-log-json geist-mono"
                  style={{ maxHeight: 280, overflow: 'auto', margin: 0 }}
                >
                  {narrative.steps
                    .map(
                      (s) =>
                        `[+${s.offset_sec.toFixed(1)}s] (${s.category}) [${s.module_key}] ${s.summary}`
                    )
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
  );
};
