import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight, ChevronRight, Fingerprint, History, Play, RefreshCw, Search,
  Sparkles, Trash2, UserRound, UsersRound,
} from 'lucide-react';
import type { TimelineEvent, UserActivitySummary } from '@prooftrace/protocol';
import { consoleApi, type ActorTimelineResponse } from './api';
import { formatDuration } from './format';
import { eventColor, isFailure } from './timeline';
import './user-journey.css';

interface UserJourneyProps {
  projectId: string;
  projectName: string;
  refreshVersion?: number;
  canDelete: boolean;
  request: { actorId: string } | null;
  onSelectActor?: (actorId: string | null) => void;
  onInspectEvent: (event: TimelineEvent) => void;
  onNarrative: (actorId: string) => void;
  onAuthExpired: (err: unknown) => void;
  onDeleted: () => void;
  onExploreSessions: () => void;
}

const HOURS = 30 * 24;
const LIST_LIMIT = 20;
const PAGE_SIZE = 40;
const eventTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

const filters = {
  全部: () => true,
  身份: (e: TimelineEvent) => e.event_type === '$identify',
  业务: (e: TimelineEvent) => e.event_type === 'custom',
  异常: isFailure,
};

function EventTimeline({ events, onInspectEvent }: {
  events: TimelineEvent[];
  onInspectEvent: UserJourneyProps['onInspectEvent'];
}) {
  const [filter, setFilter] = useState<keyof typeof filters>('全部');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [expanded, setExpanded] = useState('');
  const matches = events.filter(filters[filter]);
  return (
    <section className="g-card">
      <div className="v-card-head">
        <span className="v-card-title">事件时间线 <span className="uj-muted geist-mono">{matches.length}</span></span>
        <div className="g-segmented" role="group" aria-label="筛选事件">
          {(Object.keys(filters) as (keyof typeof filters)[]).map((key) => (
            <button key={key} type="button" aria-pressed={filter === key} className={filter === key ? 'active' : ''}
              onClick={() => { setFilter(key); setLimit(PAGE_SIZE); setExpanded(''); }}>
              {key}
            </button>
          ))}
        </div>
      </div>
      {events.length >= 2000 && <p className="uj-note">时间线只载入前 2,000 条事件，筛选仅针对已载入内容。</p>}
      {matches.length === 0 ? (
        <div className="v-empty">没有符合当前筛选条件的事件。</div>
      ) : (
        <ol className="uj-timeline" data-testid="actor-timeline-table">
          {matches.slice(0, limit).map((event) => {
            const open = expanded === event.event_id;
            const replay = event.seek_replay_offset_ms >= 0;
            return (
              <li key={event.event_id}>
                <div className="uj-event">
                  <button type="button" className="uj-trigger" aria-expanded={open}
                    onClick={() => setExpanded(open ? '' : event.event_id)}>
                    <time className="geist-mono" dateTime={event.event_time}>
                      {Number.isFinite(event.event_time_ms) ? eventTime.format(event.event_time_ms) : event.event_time}
                    </time>
                    <span className={`g-dot g-dot-${eventColor(event)}`} />
                    <span className="uj-event-label">
                      <strong className="geist-mono">{event.event_name || event.event_type}</strong>
                      <span className="uj-muted geist-mono">{event.url_path}</span>
                      {isFailure(event) && (
                        <span className="uj-error">
                          {event.error_message || (event.event_type === '$error' ? '前端异常' :
                            event.http_status ? `HTTP ${event.http_status}` : '请求失败')}
                        </span>
                      )}
                    </span>
                    <span className={`g-badge ${event.user_id ? 'g-badge-green' : 'g-badge-gray'}`}>
                      {event.user_id ? '已登录' : '匿名'}
                    </span>
                    <ChevronRight size={14} />
                  </button>
                  <button type="button" className="g-btn g-btn-sm" title={`查看会话 ${event.session_id}`}
                    onClick={() => onInspectEvent(event)}>
                    {replay ? <><Play size={12} />回放</> : <><ArrowUpRight size={12} />会话</>}
                  </button>
                </div>
                {open && (
                  <pre className="v-log-json geist-mono">{JSON.stringify({
                    session_id: event.session_id,
                    tab_id: event.tab_id,
                    user_id: event.user_id || null,
                    anonymous_id: event.anonymous_id,
                    event_type: event.event_type,
                    trace_id: event.trace_id || undefined,
                    http_status: event.event_type === '$network' ? event.http_status : undefined,
                    error_message: event.error_message || undefined,
                    properties: { ...event.props_str, ...event.props_num },
                  }, null, 2)}</pre>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {matches.length > limit && (
        <div className="uj-note">
          <button className="g-btn g-btn-sm" type="button" onClick={() => setLimit(limit + PAGE_SIZE)}>
            加载更多（已显示 {limit} / {matches.length}）
          </button>
        </div>
      )}
    </section>
  );
}

function ActivitySummary({ user }: { user: UserActivitySummary }) {
  const top = user.top_modules.find((entry) => entry.active_ms > 0);
  return (
    <div className="uj-stats tabular-nums">
      <div>去重活跃时长<strong>{formatDuration(user.deduped_active_ms)}</strong>会话跨度 {formatDuration(user.wall_span_ms)}</div>
      <div>活跃天数 / 会话<strong>{user.active_days} 天 / {user.session_count}</strong>{user.pageview_count} 次页面访问</div>
      <div>写操作 / 失败<strong>{user.write_action_count} / {user.write_error_count}</strong>AI 工具调用 {user.ai_tool_call_count} 次</div>
      <div>耗时最多的模块<strong className="geist-mono">{top?.module_key || '—'}</strong>{top ? formatDuration(top.active_ms) : '无停留记录'}</div>
    </div>
  );
}

type Profile = { timeline: ActorTimelineResponse; summary: UserActivitySummary | null };

export function UserJourneyView({
  projectId, projectName, request, canDelete, onSelectActor, onInspectEvent, onNarrative, onExploreSessions,
  onAuthExpired, onDeleted, refreshVersion,
}: UserJourneyProps) {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState({ q: '' });
  const [showUsers, setShowUsers] = useState(false);
  const [users, setUsers] = useState<UserActivitySummary[] | 'error' | null>(null);
  const [selection, setSelection] = useState(request);
  const [profile, setProfile] = useState<Profile | 'error' | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState<{ message: string; error: boolean } | null>(null);
  const mounted = useRef(false);
  const actorId = selection?.actorId;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (request) {
      setSelection((prev) => (prev?.actorId === request.actorId ? prev : request));
    }
  }, [request]);

  const selectActor = (nextActorId: string) => {
    setSelection({ actorId: nextActorId });
    onSelectActor?.(nextActorId);
  };

  useEffect(() => {
    let active = true;
    setUsers(null);
    void consoleApi.getUsersActivity({ projectId, hours: HOURS, q: query.q, limit: LIST_LIMIT })
      .then((res) => { if (active) setUsers(res.users.filter((u) => u.actor_id)); })
      .catch((err) => {
        if (!active) return;
        setUsers('error');
        onAuthExpired(err);
      });
    return () => { active = false; };
  }, [projectId, query, refreshVersion, onAuthExpired]);

  useEffect(() => {
    setProfile(null);
    if (!selection?.actorId) return;
    setShowUsers(false);
    setNotice(null);
    let active = true;
    const id = selection.actorId;
    void Promise.allSettled([
      consoleApi.getActorTimeline(projectId, id),
      consoleApi.getUserActivitySummary(projectId, id, HOURS),
    ]).then(([timeline, summary]) => {
      if (!active) return;
      if (timeline.status === 'rejected') onAuthExpired(timeline.reason);
      if (summary.status === 'rejected') onAuthExpired(summary.reason);
      if (timeline.status !== 'fulfilled' || timeline.value.actor_id !== id) {
        setProfile('error');
        return;
      }
      setProfile({
        timeline: timeline.value,
        summary: summary.status === 'fulfilled' && summary.value.summary?.actor_id === id
          ? summary.value.summary : null,
      });
    });
    return () => { active = false; };
  }, [projectId, selection, refreshVersion, onAuthExpired]);

  const deleteProfile = async (id: string) => {
    if (!canDelete || deleting || !id || id !== actorId) return;
    if (!window.confirm(`永久清除项目「${projectName}」(${projectId}) 下用户 ${id} 的全部历史数据和关联录像？\n此操作无法撤销。`)) return;
    setDeleting(true);
    try {
      const result = await consoleApi.deleteActorData(projectId, id);
      if (!mounted.current) return;
      if (!result.deleted) throw new Error('Delete failed');
      setSelection((current) => current?.actorId === id ? null : current);
      onSelectActor?.(null);
      setQuery((current) => ({ ...current }));
      setNotice({ message: `用户 ${id} 的数据清除请求已受理。`, error: false });
      onDeleted();
    } catch (err) {
      if (!mounted.current) return;
      onAuthExpired(err);
      setNotice({ message: `无法确认用户 ${id} 的清除结果，请刷新后核对数据和权限。`, error: true });
    } finally {
      if (mounted.current) setDeleting(false);
    }
  };

  const data = profile && profile !== 'error' && profile.timeline.actor_id === actorId ? profile : null;
  const aliases = data?.summary?.linked_anonymous_ids ?? data?.timeline.linked_anonymous_ids ?? [];
  return (
    <div className="uj-layout">
      <aside className="g-card" data-collapsed={!!actorId && !showUsers}>
        <div className="v-card-head">
          <span className="v-card-title"><UsersRound size={15} />活跃用户</span>
          <span className="uj-muted">近 30 天</span>
          {actorId && <button type="button" className="g-btn g-btn-sm uj-toggle"
            aria-expanded={showUsers} onClick={() => setShowUsers(!showUsers)}>
            {showUsers ? '收起列表' : '切换用户'}
          </button>}
          <button className="g-btn g-btn-ghost g-btn-sm" type="button" aria-label="刷新用户列表"
            disabled={!users} onClick={() => setQuery({ ...query })}><RefreshCw size={13} /></button>
        </div>
        <form className="uj-search" onSubmit={(e) => { e.preventDefault(); setQuery({ q: input.trim() }); }}>
          <div className="v-search-wrap">
            <Search size={14} />
            <input className="g-input" type="search" value={input} aria-label="用户 ID、匿名 ID 或姓名"
              placeholder="用户 ID、匿名 ID 或姓名" onChange={(e) => {
                setInput(e.target.value);
                if (!e.target.value && query.q) setQuery({ q: '' });
              }} />
          </div>
          <button className="g-btn" type="submit">搜索</button>
          {input.trim() && (
            <button type="button" className="g-btn g-btn-sm g-btn-ghost" title="输入完整账号 ID 或尚未绑定账号的匿名 ID"
              onClick={() => selectActor(input.trim())}>
              按 ID 直达 <ArrowUpRight size={13} />
            </button>
          )}
        </form>
        {!users ? <div className="v-empty" role="status">正在查询用户…</div>
          : users === 'error' ? <div className="v-empty" role="alert">用户列表加载失败，请刷新重试。也可以按 ID 直达。</div>
          : users.length === 0 ? <div className="v-empty">{query.q ? '没有匹配的用户，试试其他 ID 或姓名。' : '近 30 天还没有用户活动。'}</div>
          : (
            <>
              <p className="uj-muted uj-caption">{query.q ? `“${query.q}” 的搜索结果` : '按活跃时长排序'} · 最多 {LIST_LIMIT} 人</p>
              <div className="uj-users">
                {users.map((user) => (
                  <button type="button" key={user.actor_id} aria-pressed={actorId === user.actor_id}
                    onClick={() => selectActor(user.actor_id)}>
                    <UserRound size={15} />
                    <span>
                      {user.display_name && user.display_name !== user.actor_id && <strong>{user.display_name}</strong>}
                      <span className="geist-mono" title={user.actor_id}>{user.actor_id}</span>
                      <span className="uj-muted">{user.session_count} 个会话 · 活跃 {formatDuration(user.deduped_active_ms)}</span>
                    </span>
                    <ChevronRight size={14} />
                  </button>
                ))}
              </div>
            </>
          )}
      </aside>
      <div className="uj-detail">
        {notice && (
          <p role={notice.error ? 'alert' : 'status'} className={notice.error ? 'uj-error' : 'uj-muted'}>
            {notice.message}
          </p>
        )}
        {!actorId ? (
          <section className="g-card uj-start">
            <Fingerprint size={28} />
            <h2>选一位用户，查看跨会话轨迹</h2>
            <p>从活跃用户列表选择，或搜索姓名、账号 ID 和关联的匿名 ID。也可以从会话详情进入用户旅程。</p>
            <button className="g-btn" type="button" onClick={onExploreSessions}><History size={14} />查看会话列表</button>
            <div className="uj-sdk">
              <strong>如何串联登录前后的事件？</strong>
              <p>登录成功后调用 <code>identify</code> 绑定当前匿名身份，退出时调用 <code>reset</code> 切换到新的匿名会话。</p>
              <pre className="geist-mono">tracker.identify('user_8848')  <span>// 登录成功</span>{'\n'}await tracker.reset()          <span>// 退出登录</span></pre>
            </div>
          </section>
        ) : profile === 'error' ? (
          <div className="g-card v-empty" role="alert">
            无法加载 <code>{actorId}</code> 的时间线。{' '}
            <button className="g-btn" type="button" onClick={() => setSelection({ actorId })}>重试</button>
          </div>
        ) : !data ? (
          <div className="g-card v-empty" role="status">正在加载 <code>{actorId}</code> 的旅程…</div>
        ) : !data.timeline.events.length ? (
          <div className="g-card v-empty">
            <strong className="geist-mono">{actorId}</strong> 近 30 天没有事件。<br />
            如果匿名 ID 已绑定账号，请搜索该匿名 ID 后从列表选择对应用户。
          </div>
        ) : (
          <>
            <section className="g-card">
              <div className="v-card-head">
                <strong className="geist-mono">{actorId}</strong>
                <span className="uj-muted">近 30 天 · {data.summary?.session_count ?? data.timeline.session_ids.length} 个会话</span>
                <button className="g-btn g-btn-sm" type="button" onClick={() => onNarrative(actorId)}>
                  <Sparkles size={13} />分析摘要
                </button>
              </div>
              <details className="uj-aliases">
                <summary>关联匿名 ID（{aliases.length}）</summary>
                {aliases.map((id) => <code key={id} className="geist-mono">{id}</code>)}
              </details>
              {data.summary ? <ActivitySummary user={data.summary} /> : <p className="uj-note">活跃指标暂不可用，以下为已加载的事件。</p>}
            </section>
            <EventTimeline events={data.timeline.events} onInspectEvent={onInspectEvent} />
            {canDelete && (
              <details className="uj-manage">
                <summary>数据管理</summary>
                <p>永久清除项目「{projectName}」下 <code>{actorId}</code> 的全部历史数据与关联录像，范围超出近 30 天，操作无法撤销。</p>
                <button className="g-btn g-btn-danger" type="button" disabled={deleting}
                  onClick={() => void deleteProfile(data.timeline.actor_id)}>
                  <Trash2 size={13} />{deleting ? '正在清除…' : '清除数据与录像'}
                </button>
              </details>
            )}
          </>
        )}
      </div>
    </div>
  );
}
