import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, Layers, RefreshCw, Search, Sparkles, UserCheck, X } from 'lucide-react';
import type { ModuleUsageReport, UserActivitySummary } from '@prooftrace/protocol';
import { consoleApi } from './api';

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

interface ModuleAnalyticsViewProps {
  projectId: string;
  onInspectActor: (actorId: string) => void;
  onInspectNarrative: (actorId: string) => void;
}

export const ModuleAnalyticsView: React.FC<ModuleAnalyticsViewProps> = ({
  projectId,
  onInspectActor,
  onInspectNarrative,
}) => {
  const [hours, setHours] = useState<number>(24 * 7);
  const [brand, setBrand] = useState<string>('');
  const [runtimeMode, setRuntimeMode] = useState<string>('');
  const [actorSearch, setActorSearch] = useState<string>('');
  const [selectedActorId, setSelectedActorId] = useState<string>('');
  const [groupBy, setGroupBy] = useState<'module_key' | 'module_group' | 'sub_module' | 'actor'>(
    'module_key'
  );

  const [users, setUsers] = useState<UserActivitySummary[]>([]);
  const [moduleReport, setModuleReport] = useState<ModuleUsageReport | null>(null);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [loadingModules, setLoadingModules] = useState(false);
  const loading = loadingUsers || loadingModules;
  const [debouncedActorSearch, setDebouncedActorSearch] = useState(actorSearch);
  const usersSeqRef = useRef(0);
  const modulesSeqRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedActorSearch(actorSearch);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [actorSearch]);

  const loadUsers = useCallback(async () => {
    const seq = ++usersSeqRef.current;
    setLoadingUsers(true);
    try {
      const uRes = await consoleApi.getUsersActivity({
        projectId,
        hours,
        brand: brand || undefined,
        runtimeMode: runtimeMode || undefined,
        q: debouncedActorSearch.trim() || undefined,
        limit: 50,
      });
      if (seq === usersSeqRef.current) {
        setUsers(uRes.users);
      }
    } catch {
      // keep previous view on transient error
    } finally {
      if (seq === usersSeqRef.current) {
        setLoadingUsers(false);
      }
    }
  }, [projectId, hours, brand, runtimeMode, debouncedActorSearch]);

  const loadModules = useCallback(async () => {
    const seq = ++modulesSeqRef.current;
    setLoadingModules(true);
    try {
      const mRes = await consoleApi.getModuleUsage({
        projectId,
        hours,
        actorId: selectedActorId || undefined,
        brand: brand || undefined,
        runtimeMode: runtimeMode || undefined,
        groupBy,
      });
      if (seq === modulesSeqRef.current) {
        setModuleReport(mRes);
      }
    } catch {
      // keep previous view on transient error
    } finally {
      if (seq === modulesSeqRef.current) {
        setLoadingModules(false);
      }
    }
  }, [projectId, hours, selectedActorId, brand, runtimeMode, groupBy]);

  const loadAnalytics = useCallback(async () => {
    await Promise.all([loadUsers(), loadModules()]);
  }, [loadUsers, loadModules]);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  useEffect(() => {
    void loadModules();
  }, [loadModules]);

  const totalDedupedActiveMs = users.reduce((s, u) => s + u.deduped_active_ms, 0);
  const totalWrites = users.reduce((s, u) => s + u.write_action_count, 0);
  const totalWriteErrors = users.reduce((s, u) => s + u.write_error_count, 0);
  const writeErrPct =
    totalWrites > 0 ? ((totalWriteErrors / totalWrites) * 100).toFixed(1) : '0.0';
  const maxModActive = Math.max(1, ...(moduleReport?.rows.map((r) => r.total_active_ms) ?? [1]));

  return (
    <>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">User Dwell &amp; Module Analytics</h1>
          <p className="v-page-subtitle">
            多 Tab 去重后的平台真实活跃时长、各模块/子 Tab 耗时分布，以及 API 写操作与首次写完成耗时
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <div className="g-segmented" role="group" aria-label="Time range">
            {[
              [24, '24h'],
              [24 * 7, '7d'],
              [24 * 30, '30d'],
            ].map(([h, label]) => (
              <button
                key={h}
                type="button"
                className={hours === h ? 'active' : ''}
                onClick={() => setHours(Number(h))}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="g-btn"
            onClick={() => void loadAnalytics()}
            disabled={loading}
          >
            <RefreshCw size={13} />
            {loading ? '计算中' : '刷新'}
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="v-filter-bar">
        <div className="v-search-wrap" style={{ maxWidth: 280 }}>
          <Search size={14} />
          <input
            className="g-input"
            placeholder="搜索用户 ID / 姓名..."
            value={actorSearch}
            onChange={(e) => setActorSearch(e.target.value)}
          />
        </div>
        <input
          className="g-input geist-mono"
          style={{ width: 140 }}
          placeholder="brand (如 novita)"
          value={brand}
          onChange={(e) => setBrand(e.target.value)}
        />
        <select
          className="v-project-select"
          value={runtimeMode}
          onChange={(e) => setRuntimeMode(e.target.value)}
          aria-label="Runtime mode filter"
        >
          <option value="">全部运行模式</option>
          <option value="standalone">standalone</option>
          <option value="wujie">wujie (微前端)</option>
        </select>
        {selectedActorId && (
          <span className="g-badge g-badge-purple geist-mono" style={{ gap: 6 }}>
            已聚焦用户: {selectedActorId}
            <button
              type="button"
              onClick={() => setSelectedActorId('')}
              style={{
                background: 'none',
                border: 0,
                padding: 0,
                color: 'inherit',
                cursor: 'pointer',
                display: 'inline-flex',
              }}
              title="清除用户筛选"
            >
              <X size={12} />
            </button>
          </span>
        )}
      </div>

      {/* KPI Strip */}
      <section className="v-kpi-strip">
        <div className="v-kpi-cell">
          <div className="v-kpi-label">
            <span>活跃用户数</span>
            <span className="g-dot g-dot-purple" />
          </div>
          <div className="v-kpi-value tabular-nums">{users.length}</div>
          <div className="v-kpi-sub">归并后目标用户</div>
        </div>
        <div className="v-kpi-cell">
          <div className="v-kpi-label">
            <span>去重活跃总时长</span>
            <span className="g-dot g-dot-green" />
          </div>
          <div className="v-kpi-value tabular-nums">{formatDuration(totalDedupedActiveMs)}</div>
          <div className="v-kpi-sub">区间合并 · 剔除空闲</div>
        </div>
        <div className="v-kpi-cell">
          <div className="v-kpi-label">
            <span>模块访问总次数</span>
            <span className="g-dot g-dot-blue" />
          </div>
          <div className="v-kpi-value tabular-nums">{moduleReport?.total_visits ?? 0}</div>
          <div className="v-kpi-sub">共 {moduleReport?.rows.length ?? 0} 个聚合维度</div>
        </div>
        <div className="v-kpi-cell">
          <div className="v-kpi-label">
            <span>API 写操作 / 失败率</span>
            <span className={`g-dot ${totalWriteErrors > 0 ? 'g-dot-amber' : 'g-dot-green'}`} />
          </div>
          <div className="v-kpi-value tabular-nums">
            {totalWrites}{' '}
            <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--ds-gray-900)' }}>
              / {writeErrPct}%
            </span>
          </div>
          <div className="v-kpi-sub">含 HTTP 200 业务错误</div>
        </div>
      </section>

      {/* Section 1: Target Users Platform Dwell Table */}
      <section className="g-card" style={{ overflow: 'hidden', marginTop: 18 }}>
        <div className="v-card-head">
          <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Clock size={14} /> 目标用户平台停留排行
          </span>
          <span style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
            点击用户行即可按该用户下钻下方模块耗时分布
          </span>
        </div>
        {users.length === 0 ? (
          <div className="v-empty">当前筛选窗口暂无用户活跃记录。</div>
        ) : (
          <table className="v-table" data-testid="user-dwell-table">
            <thead>
              <tr>
                <th>用户 (Actor)</th>
                <th>去重活跃时长</th>
                <th>总会话跨度</th>
                <th>活跃天数 / 会话</th>
                <th>写操作 (成功/失败)</th>
                <th>Top 耗时模块</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const isSelected = selectedActorId === u.actor_id;
                return (
                  <tr
                    key={u.actor_id}
                    onClick={() => setSelectedActorId(isSelected ? '' : u.actor_id)}
                    style={{
                      cursor: 'pointer',
                      background: isSelected ? 'var(--ds-gray-alpha-100)' : undefined,
                    }}
                  >
                    <td>
                      <div style={{ fontWeight: 500 }}>{u.display_name}</div>
                      <div className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>
                        {u.actor_id}
                        {u.brands.length > 0 && ` · ${u.brands.join(',')}`}
                      </div>
                    </td>
                    <td className="tabular-nums">
                      <strong>{formatDuration(u.deduped_active_ms)}</strong>
                      {u.raw_active_ms > u.deduped_active_ms && (
                        <div style={{ fontSize: 11, color: 'var(--ds-gray-700)' }}>
                          多 Tab 原始 {formatDuration(u.raw_active_ms)}
                        </div>
                      )}
                    </td>
                    <td className="tabular-nums" style={{ color: 'var(--ds-gray-900)' }}>
                      {formatDuration(u.wall_span_ms)}
                    </td>
                    <td className="tabular-nums">
                      {u.active_days} 天 / {u.session_count} 会话
                    </td>
                    <td className="tabular-nums">
                      <span className="g-badge g-badge-green">{u.write_success_count} OK</span>{' '}
                      {u.write_error_count > 0 && (
                        <span className="g-badge g-badge-amber">{u.write_error_count} ERR</span>
                      )}
                      {u.ai_tool_call_count > 0 && (
                        <span className="g-badge g-badge-blue" style={{ marginLeft: 4 }}>
                          AI×{u.ai_tool_call_count}
                        </span>
                      )}
                    </td>
                    <td style={{ fontSize: 12 }}>
                      {u.top_modules.slice(0, 2).map((m) => (
                        <span
                          key={m.module_key}
                          className="g-badge g-badge-gray geist-mono"
                          style={{ marginRight: 4, marginBottom: 2 }}
                        >
                          {m.module_key} ({formatDuration(m.active_ms)})
                        </span>
                      ))}
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="g-btn"
                          style={{ height: 26, padding: '0 8px', fontSize: 12 }}
                          onClick={() => onInspectActor(u.actor_id)}
                        >
                          <UserCheck size={12} /> 轨迹
                        </button>
                        <button
                          type="button"
                          className="g-btn"
                          style={{ height: 26, padding: '0 8px', fontSize: 12 }}
                          onClick={() => onInspectNarrative(u.actor_id)}
                        >
                          <Sparkles size={12} /> Agent 叙事
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {/* Section 2: Per-Module Operation Duration Table */}
      <section className="g-card" style={{ overflow: 'hidden', marginTop: 18 }}>
        <div className="v-card-head">
          <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Layers size={14} /> 模块操作耗时分布
            {selectedActorId && (
              <span className="g-badge g-badge-purple geist-mono">{selectedActorId}</span>
            )}
          </span>
          <div className="g-segmented" role="group" aria-label="Module grouping">
            {(
              [
                ['module_key', '按页面模块'],
                ['module_group', '按一级模块'],
                ['sub_module', '按子 Tab'],
                ['actor', '按人 × 模块'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={groupBy === k ? 'active' : ''}
                onClick={() => setGroupBy(k)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {!moduleReport || moduleReport.rows.length === 0 ? (
          <div className="v-empty">当前条件下暂无模块耗时数据。</div>
        ) : (
          <table className="v-table" data-testid="module-usage-table">
            <thead>
              <tr>
                <th>模块 / 路径</th>
                {groupBy === 'actor' && <th>用户</th>}
                <th>总活跃耗时</th>
                <th>单次均 / P50 / P90</th>
                <th>访问 / 人数</th>
                <th>写操作 / 首次写耗时</th>
                <th>AI / 异常</th>
              </tr>
            </thead>
            <tbody>
              {moduleReport.rows.map((r, idx) => {
                const widthPct = Math.max(4, Math.round((r.total_active_ms / maxModActive) * 100));
                return (
                  <tr key={`${r.module_key}-${r.sub_module}-${r.actor_id ?? idx}`}>
                    <td>
                      <div style={{ fontWeight: 500 }}>
                        {r.module_label}
                        {r.sub_module && (
                          <span className="g-badge g-badge-blue geist-mono" style={{ marginLeft: 6 }}>
                            tab:{r.sub_module}
                          </span>
                        )}
                      </div>
                      <div className="geist-mono" style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>
                        {r.module_group} · {r.normalized_path}
                      </div>
                    </td>
                    {groupBy === 'actor' && (
                      <td className="geist-mono" style={{ fontSize: 12 }}>
                        {r.actor_id}
                      </td>
                    )}
                    <td style={{ minWidth: 160 }}>
                      <div className="tabular-nums" style={{ fontWeight: 600 }}>
                        {formatDuration(r.total_active_ms)}
                      </div>
                      <div
                        style={{
                          height: 4,
                          background: 'var(--ds-gray-alpha-200)',
                          borderRadius: 99,
                          marginTop: 4,
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${widthPct}%`,
                            height: '100%',
                            background: 'var(--ds-blue-700)',
                          }}
                        />
                      </div>
                    </td>
                    <td className="tabular-nums" style={{ fontSize: 12.5 }}>
                      {formatDuration(r.avg_active_ms_per_visit)} /{' '}
                      <strong>{formatDuration(r.p50_visit_active_ms)}</strong> /{' '}
                      {formatDuration(r.p90_visit_active_ms)}
                    </td>
                    <td className="tabular-nums">
                      {r.visit_count} 次 · {r.unique_actors} 人
                    </td>
                    <td className="tabular-nums" style={{ fontSize: 12.5 }}>
                      <div>
                        {r.write_action_count} 次
                        {r.write_error_count > 0 && (
                          <span className="g-badge g-badge-amber" style={{ marginLeft: 4 }}>
                            {r.write_error_count} 败
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>
                        首写均耗: {formatDuration(r.avg_first_write_ms)}
                      </div>
                    </td>
                    <td className="tabular-nums" style={{ fontSize: 12 }}>
                      {r.ai_tool_call_count > 0 && (
                        <span className="g-badge g-badge-blue" style={{ marginRight: 4 }}>
                          AI×{r.ai_tool_call_count} ({formatDuration(r.ai_tool_total_ms)})
                        </span>
                      )}
                      {r.js_error_count + r.api_error_count > 0 ? (
                        <span className="g-badge g-badge-red">
                          Err {r.js_error_count + r.api_error_count}
                        </span>
                      ) : (
                        <span style={{ color: 'var(--ds-gray-700)' }}>—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
};
