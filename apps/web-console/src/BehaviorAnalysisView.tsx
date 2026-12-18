import React, { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { NavLink, useSearchParams } from 'react-router';
import { BookOpen, GitBranch, Play, UserCheck } from 'lucide-react';
import type { SessionSummary, TimelineEvent } from '@prooftrace/protocol';
import type { SchemaResponse } from './api';
import { AnalysisIntro, type IntroNavigation } from './AnalysisIntro';
import { BEHAVIOR_ROUTE_TABS, type BehaviorMode } from './routes';

const LazyFunnelView = lazy(() =>
  import('./FunnelView').then((m) => ({ default: m.FunnelView }))
);
const LazyUserJourneyView = lazy(() =>
  import('./UserJourneyView').then((m) => ({ default: m.UserJourneyView }))
);

function preloadBehaviorSubtab(mode: BehaviorMode) {
  if (mode === 'funnel') {
    void import('./FunnelView');
  } else {
    void import('./UserJourneyView');
  }
}

// Delay the first query and lazy chunk load until the panel is opened.
// Keep the draft and selection while inspecting a session, and discard them when the project changes.
function AnalysisPanel({
  active,
  loadingLabel,
  children,
}: {
  active: boolean;
  loadingLabel: string;
  children: React.ReactNode;
}) {
  const [visited, setVisited] = useState(active);
  useEffect(() => {
    if (active) setVisited(true);
  }, [active]);
  if (!active && !visited) return null;
  return (
    <div hidden={!active}>
      <Suspense fallback={<div className="g-card v-empty" role="status">{loadingLabel}</div>}>
        {children}
      </Suspense>
    </div>
  );
}

interface BehaviorAnalysisViewProps {
  projectId: string;
  projectName: string;
  canDelete: boolean;
  schema: SchemaResponse | null;
  active: boolean;
  mode: BehaviorMode;
  refreshVersions: { user: number; funnel: number };
  showGuide: boolean;
  onToggleGuide: () => void;
  introStep: 1 | 2;
  introNav?: IntroNavigation;
  onStartIntro: () => void;
  onInspectActor: (actorId: string) => void;
  onInspectSession: (
    session: Pick<SessionSummary, 'project_id' | 'session_id' | 'resolved_actor_id'>,
    from: BehaviorMode,
    event?: TimelineEvent,
    fromActorId?: string
  ) => void;
  onNarrative: (actorId: string) => void;
  onAuthExpired: (err: unknown) => void;
  onDeleted: () => void;
  onExploreSessions: () => void;
}

export const BehaviorAnalysisView: React.FC<BehaviorAnalysisViewProps> = ({
  projectId,
  projectName,
  canDelete,
  schema,
  active,
  mode,
  refreshVersions,
  showGuide,
  onToggleGuide,
  introStep,
  introNav,
  onStartIntro,
  onInspectActor,
  onInspectSession,
  onNarrative,
  onAuthExpired,
  onDeleted,
  onExploreSessions,
}) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const isJourneyActive = active && mode === 'user';
  const urlActorId = isJourneyActive ? searchParams.get('actor')?.trim() ?? '' : '';
  const [lastActorId, setLastActorId] = useState(urlActorId);

  useEffect(() => {
    if (isJourneyActive && urlActorId) {
      setLastActorId(urlActorId);
    }
  }, [isJourneyActive, urlActorId]);

  const actorRequest = useMemo(
    () => (urlActorId ? { actorId: urlActorId } : null),
    [urlActorId]
  );

  const handleSelectJourneyActor = useCallback(
    (nextActorId: string | null) => {
      const normalized = nextActorId?.trim() ?? '';
      setLastActorId(normalized);
      if (!isJourneyActive) return;
      setSearchParams(
        (prev) => {
          const current = prev.get('actor') ?? '';
          if (current === normalized) return prev;
          const next = new URLSearchParams(prev);
          if (normalized) next.set('actor', normalized);
          else next.delete('actor');
          return next;
        },
        { replace: true }
      );
    },
    [isJourneyActive, setSearchParams]
  );

  const handleDeleted = useCallback(() => {
    setLastActorId('');
    if (isJourneyActive) {
      setSearchParams(
        (prev) => {
          if (!prev.has('actor')) return prev;
          const next = new URLSearchParams(prev);
          next.delete('actor');
          return next;
        },
        { replace: true }
      );
    }
    onDeleted();
  }, [isJourneyActive, setSearchParams, onDeleted]);

  return (
    <div className="v-behavior" hidden={!active}>
      <div className="v-analysis-head">
        <h1 className="v-page-title">行为分析</h1>
        <nav className="g-segmented" aria-label="分析视图">
          {BEHAVIOR_ROUTE_TABS.map((item) => {
            const Icon = item.mode === 'funnel' ? GitBranch : UserCheck;
            return (
              <NavLink
                key={item.mode}
                to={item.buildPath(projectId)}
                className={({ isActive }) => (isActive ? 'active' : '')}
                onMouseEnter={() => preloadBehaviorSubtab(item.mode)}
                onFocus={() => preloadBehaviorSubtab(item.mode)}
              >
                <Icon size={14} />
                {item.label}
              </NavLink>
            );
          })}
        </nav>
        <button
          type="button"
          className="g-btn"
          aria-expanded={showGuide}
          aria-controls="analysis-guide"
          onClick={onToggleGuide}
        >
          <BookOpen size={14} />使用说明
        </button>
      </div>

      <section id="analysis-guide" className="g-card v-guide" hidden={!showGuide}>
        {mode === 'funnel' ? (
          <>
            <div>
              <strong>01　选一条路径</strong>
              <p>
                选择模板，展开步骤编辑。页面路径精确匹配，留空表示任意页面。自定义事件名要与{' '}
                <code>tracker.track()</code> 一致。
              </p>
            </div>
            <div>
              <strong>02　运行分析</strong>
              <p>
                统计范围决定取哪些事件。转化窗口从首步算起，同一用户须在窗口内按顺序完成，允许中间出现其他事件。
              </p>
            </div>
            <div>
              <strong>03　查找流失线索</strong>
              <p>
                点击柱形查看相邻两步的人数差。上一步为自定义事件时，可查触发过它的会话，再点击用户 ID 查看旅程。相关会话可能包含已转化用户。
              </p>
            </div>
          </>
        ) : (
          <>
            <div>
              <strong>01　找到用户</strong>
              <p>
                在近 30 天的活跃用户中搜索 ID 或姓名。已绑定账号的匿名 ID 请先搜索再选人。已知归并后的完整 ID 可直接打开。
              </p>
            </div>
            <div>
              <strong>02　核对身份归并</strong>
              <p>
                展开关联匿名 ID，筛选「身份」查看 <code>$identify</code>。每条事件保留上报时的身份状态，一个用户可以跨多个会话。
              </p>
            </div>
            <div>
              <strong>03　还原现场</strong>
              <p>
                筛选「业务」或「异常」，展开事件查看属性。选择「会话」查看时间轴，有录制时可点「回放」定位到对应画面。
              </p>
            </div>
          </>
        )}
        <button type="button" className="g-btn g-btn-sm" onClick={onStartIntro}>
          <Play size={12} />重新开始引导
        </button>
      </section>

      {introNav && mode === 'user' && <AnalysisIntro step={3} {...introNav} />}

      <AnalysisPanel active={active && mode === 'funnel'} loadingLabel="正在加载转化漏斗模块...">
        <LazyFunnelView
          projectId={projectId}
          schema={schema}
          refreshVersion={refreshVersions.funnel}
          intro={introNav && mode === 'funnel' ? { ...introNav, step: introStep } : undefined}
          onInspectActor={onInspectActor}
          onInspectSession={(s) => onInspectSession(s, 'funnel')}
          onAuthExpired={onAuthExpired}
        />
      </AnalysisPanel>

      <AnalysisPanel active={active && mode === 'user'} loadingLabel="正在加载用户旅程模块...">
        <LazyUserJourneyView
          projectId={projectId}
          refreshVersion={refreshVersions.user}
          projectName={projectName}
          canDelete={canDelete}
          request={actorRequest}
          onSelectActor={handleSelectJourneyActor}
          onInspectEvent={(ev) =>
            onInspectSession(ev, 'user', ev, lastActorId || ev.resolved_actor_id)
          }
          onNarrative={onNarrative}
          onAuthExpired={onAuthExpired}
          onDeleted={handleDeleted}
          onExploreSessions={onExploreSessions}
        />
      </AnalysisPanel>
    </div>
  );
};

export default BehaviorAnalysisView;
