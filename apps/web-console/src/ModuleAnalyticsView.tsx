import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  Layers,
  RefreshCw,
  Search,
  Sparkles,
  UserCheck,
  X,
} from 'lucide-react';
import type { ModuleUsageReport, UserActivitySummary } from '@prooftrace/protocol';
import { consoleApi } from './api';
import { formatDuration } from './format';

export { formatDuration };

const USER_PAGE_SIZE_OPTIONS = [10, 20, 50] as const;
const DEFAULT_USER_PAGE_SIZE = 10;
const LONG_PATH_EXPAND_THRESHOLD = 48;
const LONG_GROUP_REDUNDANT_THRESHOLD = 32;

export function safeDecodeDisplayPath(value: string): string {
  if (!value || !value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

interface ModuleAnalyticsViewProps {
  projectId: string;
  refreshVersion?: number;
  onInspectActor: (actorId: string) => void;
  onInspectNarrative: (actorId: string) => void;
  onAuthExpired?: (err: unknown) => void;
}

export const ModuleAnalyticsView: React.FC<ModuleAnalyticsViewProps> = ({
  projectId,
  refreshVersion = 0,
  onInspectActor,
  onInspectNarrative,
  onAuthExpired,
}) => {
  const [hours, setHours] = useState<number>(24 * 7);
  const [brand, setBrand] = useState<string>('');
  const [runtimeMode, setRuntimeMode] = useState<string>('');
  const [actorSearch, setActorSearch] = useState<string>('');
  const [selectedActorId, setSelectedActorId] = useState<string>('');
  const [groupBy, setGroupBy] = useState<'module_key' | 'module_group' | 'sub_module' | 'actor'>(
    'module_key'
  );
  const [userPage, setUserPage] = useState<number>(1);
  const [userPageSize, setUserPageSize] = useState<number>(DEFAULT_USER_PAGE_SIZE);

  const [usersData, setUsersData] = useState<{
    queryKey: string;
    seq: number;
    users: UserActivitySummary[];
    totalActiveUsers: number | null;
    totalDedupedActiveMs: number | null;
  }>({
    queryKey: '',
    seq: 0,
    users: [],
    totalActiveUsers: null,
    totalDedupedActiveMs: null,
  });
  const [focusedUserFallback, setFocusedUserFallback] = useState<{
    actorId: string;
    queryKey: string;
    usersSeq: number;
    summary: UserActivitySummary | null;
  } | null>(null);
  const [moduleReport, setModuleReport] = useState<ModuleUsageReport | null>(null);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [loadingFocusedUser, setLoadingFocusedUser] = useState(false);
  const [loadingModules, setLoadingModules] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [debouncedActorSearch, setDebouncedActorSearch] = useState(actorSearch);
  const [debouncedBrand, setDebouncedBrand] = useState(brand);
  const [expandedRowKeys, setExpandedRowKeys] = useState<Record<string, boolean>>({});
  const [copiedRowKey, setCopiedRowKey] = useState<string>('');
  const usersSeqRef = useRef(0);
  const focusedUserSeqRef = useRef(0);
  const modulesSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  const normalizedBrand = debouncedBrand.trim();
  const normalizedActorSearch = debouncedActorSearch.trim();
  const currentUsersQueryKey = JSON.stringify([
    projectId,
    hours,
    normalizedBrand,
    runtimeMode,
    normalizedActorSearch,
  ]);
  const currentFocusedQueryKey = JSON.stringify([projectId, hours, normalizedBrand, runtimeMode]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyPath = useCallback((rowKey: string, rawPath: string) => {
    void navigator.clipboard?.writeText(rawPath);
    setCopiedRowKey(rowKey);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedRowKey((prev) => (prev === rowKey ? '' : prev));
      copyTimerRef.current = null;
    }, 1500);
  }, []);

  const toggleExpandRow = useCallback((rowKey: string) => {
    setExpandedRowKeys((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }));
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedActorSearch(actorSearch);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [actorSearch]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedBrand(brand);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [brand]);

  const loadUsers = useCallback(async () => {
    const seq = ++usersSeqRef.current;
    const queryKey = currentUsersQueryKey;
    setLoadingUsers(true);
    setLoadError(null);
    try {
      const uRes = await consoleApi.getUsersActivity({
        projectId,
        hours,
        brand: normalizedBrand || undefined,
        runtimeMode: runtimeMode || undefined,
        q: normalizedActorSearch || undefined,
        limit: 200,
      });
      if (seq === usersSeqRef.current) {
        setUsersData({
          queryKey,
          seq,
          users: uRes.users,
          totalActiveUsers:
            typeof uRes.total_active_users === 'number' ? uRes.total_active_users : null,
          totalDedupedActiveMs:
            typeof uRes.total_deduped_active_ms === 'number'
              ? uRes.total_deduped_active_ms
              : null,
        });
      }
    } catch (err) {
      if (seq === usersSeqRef.current) {
        onAuthExpired?.(err);
        setLoadError(err instanceof Error ? err.message : '加载用户活跃数据失败');
      }
    } finally {
      if (seq === usersSeqRef.current) {
        setLoadingUsers(false);
      }
    }
  }, [
    projectId,
    hours,
    normalizedBrand,
    runtimeMode,
    normalizedActorSearch,
    currentUsersQueryKey,
    onAuthExpired,
  ]);

  const loadModules = useCallback(async () => {
    const seq = ++modulesSeqRef.current;
    setLoadingModules(true);
    setLoadError(null);
    try {
      const mRes = await consoleApi.getModuleUsage({
        projectId,
        hours,
        actorId: selectedActorId || undefined,
        q: selectedActorId ? undefined : normalizedActorSearch || undefined,
        brand: normalizedBrand || undefined,
        runtimeMode: runtimeMode || undefined,
        groupBy,
      });
      if (seq === modulesSeqRef.current) {
        setModuleReport(mRes);
      }
    } catch (err) {
      if (seq === modulesSeqRef.current) {
        onAuthExpired?.(err);
        setLoadError(err instanceof Error ? err.message : '加载模块耗时数据失败');
      }
    } finally {
      if (seq === modulesSeqRef.current) {
        setLoadingModules(false);
      }
    }
  }, [
    projectId,
    hours,
    selectedActorId,
    normalizedActorSearch,
    normalizedBrand,
    runtimeMode,
    groupBy,
    onAuthExpired,
  ]);

  const loadAnalytics = useCallback(async () => {
    await Promise.all([loadUsers(), loadModules()]);
  }, [loadUsers, loadModules]);

  useEffect(() => {
    setUserPage(1);
  }, [projectId, hours, normalizedBrand, runtimeMode, normalizedActorSearch, userPageSize]);

  useEffect(() => {
    setExpandedRowKeys({});
  }, [projectId, groupBy]);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers, refreshVersion]);

  useEffect(() => {
    void loadModules();
  }, [loadModules, refreshVersion]);

  const users = usersData.users;
  const usersMatchCurrentQuery = usersData.queryKey === currentUsersQueryKey;
  const focusedUserInList = selectedActorId
    ? (users.find((u) => u.actor_id === selectedActorId) ?? null)
    : null;
  const focusedFallbackMatches = Boolean(
    selectedActorId &&
      focusedUserFallback &&
      focusedUserFallback.actorId === selectedActorId &&
      focusedUserFallback.queryKey === currentFocusedQueryKey &&
      focusedUserFallback.usersSeq === usersData.seq
  );

  useEffect(() => {
    if (!selectedActorId) {
      focusedUserSeqRef.current++;
      setLoadingFocusedUser(false);
      setFocusedUserFallback(null);
      return;
    }
    if (!usersMatchCurrentQuery || loadingUsers) {
      return;
    }
    if (focusedUserInList) {
      focusedUserSeqRef.current++;
      setLoadingFocusedUser(false);
      setFocusedUserFallback(null);
      return;
    }
    const seq = ++focusedUserSeqRef.current;
    const queryKey = currentFocusedQueryKey;
    const usersSeq = usersData.seq;
    setLoadingFocusedUser(true);
    void consoleApi
      .getUserActivitySummary(projectId, selectedActorId, hours, {
        brand: normalizedBrand || undefined,
        runtimeMode: runtimeMode || undefined,
      })
      .then((res) => {
        if (seq === focusedUserSeqRef.current) {
          setFocusedUserFallback({
            actorId: selectedActorId,
            queryKey,
            usersSeq,
            summary: res.summary,
          });
        }
      })
      .catch((err) => {
        if (seq === focusedUserSeqRef.current) {
          onAuthExpired?.(err);
          setLoadError(err instanceof Error ? err.message : '加载聚焦用户活跃数据失败');
          setFocusedUserFallback({
            actorId: selectedActorId,
            queryKey,
            usersSeq,
            summary: null,
          });
        }
      })
      .finally(() => {
        if (seq === focusedUserSeqRef.current) {
          setLoadingFocusedUser(false);
        }
      });
  }, [
    projectId,
    selectedActorId,
    hours,
    normalizedBrand,
    runtimeMode,
    currentFocusedQueryKey,
    usersMatchCurrentQuery,
    usersData.seq,
    loadingUsers,
    focusedUserInList,
    onAuthExpired,
  ]);

  const activeFocusedUser = selectedActorId
    ? (focusedUserInList ??
      (focusedFallbackMatches
        ? focusedUserFallback!.summary
        : loadingUsers && focusedUserFallback?.actorId === selectedActorId
          ? focusedUserFallback.summary
          : null))
    : null;
  const needsFocusedUserFallback = Boolean(
    selectedActorId &&
      usersMatchCurrentQuery &&
      !loadingUsers &&
      !focusedUserInList &&
      !focusedFallbackMatches
  );

  const hasServerTotalUsers = usersData.totalActiveUsers !== null;
  const hasServerTotalDedupedMs = usersData.totalDedupedActiveMs !== null;
  const fallbackUsersCapped = !hasServerTotalUsers && users.length >= 200;
  const totalActiveUsersCount = usersData.totalActiveUsers ?? users.length;
  const isUsersListTruncated = hasServerTotalUsers
    ? totalActiveUsersCount > users.length
    : fallbackUsersCapped;
  const totalUserPages = Math.max(1, Math.ceil(users.length / userPageSize));
  const safeUserPage = Math.min(userPage, totalUserPages);
  const userStartIndex = (safeUserPage - 1) * userPageSize;
  const pagedUsers = users.slice(userStartIndex, userStartIndex + userPageSize);
  const userRangeStart = users.length === 0 ? 0 : userStartIndex + 1;
  const userRangeEnd = Math.min(users.length, userStartIndex + pagedUsers.length);
  const fullDedupedActiveMs =
    usersData.totalDedupedActiveMs ?? users.reduce((s, u) => s + u.deduped_active_ms, 0);

  const kpiUsersLoading =
    loadingUsers ||
    (Boolean(selectedActorId) && (loadingFocusedUser || needsFocusedUserFallback));
  const kpiModulesLoading = loadingModules;
  const loading = kpiUsersLoading || kpiModulesLoading;

  const displayedUsersValue = selectedActorId
    ? activeFocusedUser
      ? '1'
      : '0'
    : fallbackUsersCapped
      ? '200+'
      : String(totalActiveUsersCount);
  const displayedUsersSub = selectedActorId
    ? activeFocusedUser
      ? `已聚焦单个用户 · 列表共 ${fallbackUsersCapped ? '200+' : totalActiveUsersCount} 人`
      : '已聚焦用户在当前条件下无活跃'
    : isUsersListTruncated
      ? `下方列表展示 Top ${users.length} 活跃用户`
      : '归并后目标用户';

  const displayedDedupedActiveMs = selectedActorId
    ? (activeFocusedUser?.deduped_active_ms ?? 0)
    : fullDedupedActiveMs;
  const avgDedupedPerUserMs =
    !selectedActorId &&
    totalActiveUsersCount > 0 &&
    (!fallbackUsersCapped || hasServerTotalDedupedMs)
      ? Math.round(fullDedupedActiveMs / totalActiveUsersCount)
      : null;
  const displayedDedupedSub = selectedActorId
    ? '单用户去重 · 区间合并 · 剔除空闲'
    : fallbackUsersCapped && !hasServerTotalDedupedMs
      ? 'Top 200 累计 · 区间合并 · 剔除空闲'
      : avgDedupedPerUserMs !== null
        ? `全员累计 · 人均 ${formatDuration(avgDedupedPerUserMs)} · 区间合并去重`
        : '全员累计 · 区间合并 · 剔除空闲';

  // Prefer unbounded moduleReport totals for write actions / error rates so KPIs remain exact above user list limits
  const totalWrites =
    moduleReport !== null
      ? moduleReport.total_write_actions
      : users.reduce((s, u) => s + u.write_action_count, 0);
  const totalWriteErrors =
    moduleReport !== null
      ? moduleReport.rows.reduce((s, r) => s + r.write_error_count, 0)
      : users.reduce((s, u) => s + u.write_error_count, 0);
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
            className="g-btn g-btn-ghost v-icon-btn"
            onClick={() => void loadAnalytics()}
            disabled={loading}
            aria-label="刷新统计数据"
            title="刷新统计数据"
          >
            <RefreshCw size={14} className={loading ? 'v-spin' : undefined} />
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
            onChange={(e) => {
              setActorSearch(e.target.value);
              if (selectedActorId) setSelectedActorId('');
            }}
          />
        </div>
        <input
          className="g-input geist-mono"
          style={{ width: 176 }}
          placeholder="brand (如 novita)"
          value={brand}
          onChange={(e) => setBrand(e.target.value)}
        />
        <select
          className="g-select"
          value={runtimeMode}
          onChange={(e) => setRuntimeMode(e.target.value)}
          aria-label="Runtime mode filter"
        >
          <option value="">全部运行模式</option>
          <option value="standalone">standalone</option>
          <option value="wujie">wujie (微前端)</option>
        </select>
        {selectedActorId && (
          <span
            className="g-badge g-badge-purple geist-mono v-module-focus-badge"
            title={`已聚焦用户: ${selectedActorId}`}
          >
            <span className="v-module-focus-badge-text">已聚焦用户: {selectedActorId}</span>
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
                flexShrink: 0,
              }}
              title="清除用户筛选"
            >
              <X size={12} />
            </button>
          </span>
        )}
      </div>

      {/* KPI Strip */}
      {loadError && (
        <div className="v-callout v-callout-error" role="alert" style={{ marginBottom: 14 }}>
          <span>数据加载异常：{loadError}</span>
          <button type="button" className="g-btn g-btn-sm" onClick={() => void loadAnalytics()}>
            重试
          </button>
        </div>
      )}
      <section className="v-kpi-strip v-kpi-strip-4" aria-busy={loading}>
        <div
          className={`v-kpi-cell${kpiUsersLoading ? ' v-kpi-cell-loading' : ''}`}
          data-testid="kpi-active-users"
          aria-busy={kpiUsersLoading}
        >
          <div className="v-kpi-label">
            <span>活跃用户数</span>
            <span className="g-dot g-dot-purple" />
          </div>
          <div className="v-kpi-value tabular-nums">{displayedUsersValue}</div>
          <div className="v-kpi-sub">{displayedUsersSub}</div>
        </div>
        <div
          className={`v-kpi-cell${kpiUsersLoading ? ' v-kpi-cell-loading' : ''}`}
          data-testid="kpi-deduped-active-time"
          aria-busy={kpiUsersLoading}
        >
          <div className="v-kpi-label">
            <span>去重活跃总时长</span>
            <span className="g-dot g-dot-green" />
          </div>
          <div className="v-kpi-value tabular-nums">{formatDuration(displayedDedupedActiveMs)}</div>
          <div className="v-kpi-sub">{displayedDedupedSub}</div>
        </div>
        <div
          className={`v-kpi-cell${kpiModulesLoading ? ' v-kpi-cell-loading' : ''}`}
          data-testid="kpi-module-visits"
          aria-busy={kpiModulesLoading}
        >
          <div className="v-kpi-label">
            <span>模块访问总次数</span>
            <span className="g-dot g-dot-blue" />
          </div>
          <div className="v-kpi-value tabular-nums">{moduleReport?.total_visits ?? 0}</div>
          <div className="v-kpi-sub">共 {moduleReport?.rows.length ?? 0} 个聚合维度</div>
        </div>
        <div
          className={`v-kpi-cell${kpiModulesLoading ? ' v-kpi-cell-loading' : ''}`}
          data-testid="kpi-write-actions"
          aria-busy={kpiModulesLoading}
        >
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

      {/* Section 1: Per-Module Operation Duration Table */}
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
          <div className="v-table-scroll">
            <table
              className={`v-table v-module-usage-table${groupBy === 'actor' ? ' has-actor' : ''}`}
              data-testid="module-usage-table"
            >
              <colgroup>
                <col className="v-module-col-path" />
                {groupBy === 'actor' && <col className="v-module-col-actor" />}
                <col className="v-module-col-active" />
                <col className="v-module-col-dist" />
                <col className="v-module-col-visits" />
                <col className="v-module-col-writes" />
                <col className="v-module-col-health" />
              </colgroup>
              <thead>
                <tr>
                  <th className="v-module-path-col">模块 / 路径</th>
                  {groupBy === 'actor' && <th className="v-module-actor-col">用户</th>}
                  <th>总活跃耗时</th>
                  <th>单次均 / P50 / P90</th>
                  <th>访问 / 人数</th>
                  <th>写操作 / 首次写耗时</th>
                  <th>AI / 异常</th>
                </tr>
              </thead>
              <tbody>
                {moduleReport.rows.map((r, idx) => {
                  const rowKey = `${r.module_key}-${r.sub_module}-${r.actor_id ?? idx}`;
                  const widthPct = Math.max(4, Math.round((r.total_active_ms / maxModActive) * 100));
                  const decodedLabel = safeDecodeDisplayPath(r.module_label);
                  const decodedPath = safeDecodeDisplayPath(r.normalized_path);
                  const decodedGroup = safeDecodeDisplayPath(r.module_group);
                  const hasEncodedPath = decodedPath !== r.normalized_path;
                  const isRedundantLongGroup =
                    r.module_group.length > LONG_GROUP_REDUNDANT_THRESHOLD &&
                    (r.normalized_path === `/${r.module_group}` || r.module_label === r.module_group);
                  const isLongPath =
                    r.normalized_path.length > LONG_PATH_EXPAND_THRESHOLD ||
                    decodedLabel.length > LONG_PATH_EXPAND_THRESHOLD ||
                    r.module_group.length > LONG_PATH_EXPAND_THRESHOLD;
                  const isExpanded = Boolean(expandedRowKeys[rowKey]);
                  const isCopied = copiedRowKey === rowKey;
                  const labelTooltip = hasEncodedPath
                    ? `${decodedLabel}\n原始路径: ${r.normalized_path}`
                    : decodedLabel !== r.normalized_path
                      ? `${decodedLabel} (${r.normalized_path})`
                      : r.normalized_path;
                  const metaTooltip = hasEncodedPath
                    ? `原始路径: ${r.normalized_path}`
                    : `${r.module_group} · ${r.normalized_path}`;

                  return (
                    <tr key={rowKey} className={isExpanded ? 'v-module-row-expanded' : undefined}>
                      <td className="v-module-path-cell">
                        <div className="v-module-path-main">
                          <span
                            className={`v-module-path-label${isExpanded ? ' expanded' : ''}`}
                            title={labelTooltip}
                          >
                            {decodedLabel}
                          </span>
                          {r.sub_module && (
                            <span
                              className="g-badge g-badge-blue geist-mono v-module-sub-badge"
                              title={`tab:${r.sub_module}`}
                            >
                              <span className="v-module-sub-badge-text">tab:{r.sub_module}</span>
                            </span>
                          )}
                          <div className="v-module-path-actions">
                            <button
                              type="button"
                              className={`v-module-path-action-btn${isCopied ? ' copied' : ''}`}
                              aria-label="复制完整路径"
                              title={isCopied ? '已复制路径' : `复制路径: ${r.normalized_path}`}
                              onClick={() => handleCopyPath(rowKey, r.normalized_path)}
                            >
                              {isCopied ? <Check size={12} /> : <Copy size={12} />}
                            </button>
                            {isLongPath && (
                              <button
                                type="button"
                                className="v-module-path-action-btn"
                                aria-label={isExpanded ? '收起完整路径' : '展开完整路径'}
                                aria-expanded={isExpanded}
                                title={isExpanded ? '收起' : '展开查看完整路径'}
                                onClick={() => toggleExpandRow(rowKey)}
                              >
                                {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                              </button>
                            )}
                          </div>
                        </div>
                        <div
                          className={`geist-mono v-module-path-meta${isExpanded ? ' expanded' : ''}`}
                          title={metaTooltip}
                        >
                          {hasEncodedPath ? (
                            isRedundantLongGroup ? (
                              <span className="v-module-path-raw">原始: {r.normalized_path}</span>
                            ) : (
                              <>
                                <span className="v-module-path-group">{decodedGroup}</span>
                                <span className="v-module-path-sep" aria-hidden="true">
                                  ·
                                </span>
                                <span className="v-module-path-raw">{r.normalized_path}</span>
                              </>
                            )
                          ) : isRedundantLongGroup ? (
                            <span className="v-module-path-raw">
                              原始路径 · {r.normalized_path.length} 字符
                            </span>
                          ) : (
                            <>
                              <span className="v-module-path-group">{decodedGroup}</span>
                              <span className="v-module-path-sep" aria-hidden="true">
                                ·
                              </span>
                              <span className="v-module-path-raw">{decodedPath}</span>
                            </>
                          )}
                        </div>
                      </td>
                      {groupBy === 'actor' && (
                        <td className="geist-mono v-module-actor-cell">
                          <span className="v-module-actor-id" title={r.actor_id}>
                            {r.actor_id}
                          </span>
                        </td>
                      )}
                      <td>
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
                      <td className="tabular-nums v-module-metric-cell">
                        {r.visit_count} 次 · {r.unique_actors} 人
                      </td>
                      <td className="tabular-nums" style={{ fontSize: 12.5 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                          <span>{r.write_action_count} 次</span>
                          {r.write_error_count > 0 && (
                            <span className="g-badge g-badge-amber">
                              {r.write_error_count} 败
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--ds-gray-800)' }}>
                          首写均耗: {formatDuration(r.avg_first_write_ms)}
                        </div>
                      </td>
                      <td className="tabular-nums" style={{ fontSize: 12 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                          {r.ai_tool_call_count > 0 && (
                            <span className="g-badge g-badge-blue">
                              AI×{r.ai_tool_call_count} ({formatDuration(r.ai_tool_total_ms)})
                            </span>
                          )}
                          {r.js_error_count + r.api_error_count > 0 ? (
                            <span className="g-badge g-badge-red">
                              Err {r.js_error_count + r.api_error_count}
                            </span>
                          ) : (
                            r.ai_tool_call_count === 0 && (
                              <span style={{ color: 'var(--ds-gray-700)' }}>—</span>
                            )
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Section 2: Target Users Platform Dwell Table */}
      <section className="g-card" style={{ overflow: 'hidden', marginTop: 18 }}>
        <div className="v-card-head">
          <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Clock size={14} /> 目标用户平台停留排行
            {users.length > 0 && (
              <span className="g-badge g-badge-gray geist-mono">
                {hasServerTotalUsers && totalActiveUsersCount > users.length
                  ? `Top ${users.length} / 共 ${totalActiveUsersCount} 人`
                  : fallbackUsersCapped
                    ? '200+ 人'
                    : `${users.length} 人`}
              </span>
            )}
          </span>
          <span style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
            点击用户行即可按该用户下钻上方模块耗时分布
          </span>
        </div>
        {users.length === 0 ? (
          <div className="v-empty">当前筛选窗口暂无用户活跃记录。</div>
        ) : (
          <>
            <div className="v-table-scroll">
              <table className="v-table v-user-dwell-table" data-testid="user-dwell-table">
                <colgroup>
                  <col className="v-dwell-col-actor" />
                  <col className="v-dwell-col-active" />
                  <col className="v-dwell-col-span" />
                  <col className="v-dwell-col-sessions" />
                  <col className="v-dwell-col-writes" />
                  <col className="v-dwell-col-modules" />
                  <col className="v-dwell-col-actions" />
                </colgroup>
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
                  {pagedUsers.map((u) => {
                    const isSelected = selectedActorId === u.actor_id;
                    const actorMetaText = `${u.actor_id}${u.brands.length > 0 ? ` · ${u.brands.join(',')}` : ''}`;
                    return (
                      <tr
                        key={u.actor_id}
                        onClick={() => setSelectedActorId(isSelected ? '' : u.actor_id)}
                        style={{
                          cursor: 'pointer',
                          background: isSelected ? 'var(--ds-gray-alpha-100)' : undefined,
                        }}
                      >
                        <td className="v-dwell-actor-cell">
                          <div className="v-dwell-actor-name" title={u.display_name}>
                            {u.display_name}
                          </div>
                          <div className="geist-mono v-dwell-actor-meta" title={actorMetaText}>
                            {actorMetaText}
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
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                            <span className="g-badge g-badge-green">{u.write_success_count} OK</span>
                            {u.write_error_count > 0 && (
                              <span className="g-badge g-badge-amber">{u.write_error_count} ERR</span>
                            )}
                            {u.ai_tool_call_count > 0 && (
                              <span className="g-badge g-badge-blue">
                                AI×{u.ai_tool_call_count}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="v-dwell-modules-cell">
                          <div className="v-dwell-modules-list">
                            {u.top_modules.slice(0, 2).map((m) => {
                              const decodedKey = safeDecodeDisplayPath(m.module_key);
                              const durLabel = formatDuration(m.active_ms);
                              const chipTooltip =
                                decodedKey !== m.module_key
                                  ? `${decodedKey} (${durLabel})\n原始模块键: ${m.module_key}`
                                  : `${m.module_key} (${durLabel})`;
                              return (
                                <span
                                  key={m.module_key}
                                  className="g-badge g-badge-gray geist-mono v-dwell-module-chip"
                                  title={chipTooltip}
                                >
                                  <span className="v-dwell-module-chip-name">{decodedKey}</span>
                                  <span className="v-dwell-module-chip-dur">({durLabel})</span>
                                </span>
                              );
                            })}
                          </div>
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
            </div>

            <div className="v-table-pagination" data-testid="user-dwell-pagination">
              <span className="geist-mono">
                第 {safeUserPage} / {totalUserPages} 页 · 显示第 {userRangeStart}–{userRangeEnd}{' '}
                条，共{' '}
                {hasServerTotalUsers && totalActiveUsersCount > users.length
                  ? `${users.length} / ${totalActiveUsersCount}`
                  : `${users.length}${fallbackUsersCapped ? '+' : ''}`}{' '}
                人
              </span>
              <div className="v-table-pagination-controls">
                <select
                  className="g-select v-table-page-size"
                  aria-label="每页显示用户数"
                  value={userPageSize}
                  onChange={(e) => setUserPageSize(Number(e.target.value))}
                >
                  {USER_PAGE_SIZE_OPTIONS.map((size) => (
                    <option key={size} value={size}>
                      {size} 条/页
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  disabled={safeUserPage <= 1}
                  onClick={() => setUserPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft size={13} /> 上一页
                </button>
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  disabled={safeUserPage >= totalUserPages}
                  onClick={() => setUserPage((p) => Math.min(totalUserPages, p + 1))}
                >
                  下一页 <ChevronRight size={13} />
                </button>
              </div>
            </div>
          </>
        )}
      </section>
    </>
  );
};
