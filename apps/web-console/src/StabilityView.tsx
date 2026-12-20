import React, { lazy, Suspense } from 'react';
import { NavLink } from 'react-router';
import { Activity, Gauge, ShieldAlert } from 'lucide-react';
import type { ProjectConfig } from '@prooftrace/protocol';
import { STABILITY_ROUTE_TABS, type StabilityMode } from './routes';
import './stability.css';

const LazyErrorIssuesView = lazy(() =>
  import('./ErrorIssuesView').then((m) => ({ default: m.ErrorIssuesView }))
);
const LazyErrorIssueDetailView = lazy(() =>
  import('./ErrorIssueDetailView').then((m) => ({ default: m.ErrorIssueDetailView }))
);
const LazyApiHealthView = lazy(() =>
  import('./ApiHealthView').then((m) => ({ default: m.ApiHealthView }))
);
const LazyVitalsFrustrationView = lazy(() =>
  import('./VitalsFrustrationView').then((m) => ({ default: m.VitalsFrustrationView }))
);

function preloadStabilitySubtab(mode: StabilityMode) {
  if (mode === 'issues') {
    void import('./ErrorIssuesView');
  } else if (mode === 'api') {
    void import('./ApiHealthView');
  } else {
    void import('./VitalsFrustrationView');
  }
}

interface StabilityViewProps {
  project: ProjectConfig;
  mode: StabilityMode;
  issueFingerprint: string | null;
  authRequired: boolean;
  onAuthExpired: (err: unknown) => void;
}

export const StabilityView: React.FC<StabilityViewProps> = ({
  project,
  mode,
  issueFingerprint,
  authRequired,
  onAuthExpired,
}) => {
  const canEdit =
    !project.effective_role || ['owner', 'admin', 'editor'].includes(project.effective_role);

  return (
    <div className="v-stability" data-testid="stability-view">
      <div className="v-analysis-head">
        <h1 className="v-page-title">稳定性与性能</h1>
        <nav className="g-segmented" aria-label="稳定性模块视图">
          {STABILITY_ROUTE_TABS.map((item) => {
            const Icon =
              item.mode === 'issues' ? ShieldAlert : item.mode === 'api' ? Activity : Gauge;
            const isTabActive = mode === item.mode;
            return (
              <NavLink
                key={item.mode}
                to={item.buildPath(project.id)}
                className={() => (isTabActive ? 'active' : '')}
                onMouseEnter={() => preloadStabilitySubtab(item.mode)}
                onFocus={() => preloadStabilitySubtab(item.mode)}
              >
                <Icon size={14} />
                {item.label}
              </NavLink>
            );
          })}
        </nav>
      </div>

      <Suspense
        fallback={
          <section className="g-card" aria-busy="true">
            <div className="v-empty" role="status">
              正在加载稳定性数据...
            </div>
          </section>
        }
      >
        {mode === 'vitals' ? (
          <LazyVitalsFrustrationView
            key={project.id}
            project={project}
            onAuthExpired={onAuthExpired}
          />
        ) : mode === 'api' ? (
          <LazyApiHealthView
            key={project.id}
            project={project}
            onAuthExpired={onAuthExpired}
          />
        ) : issueFingerprint ? (
          <LazyErrorIssueDetailView
            key={`${project.id}:${issueFingerprint}`}
            project={project}
            fingerprint={issueFingerprint}
            canEdit={canEdit}
            authRequired={authRequired}
            onAuthExpired={onAuthExpired}
          />
        ) : (
          <LazyErrorIssuesView
            key={project.id}
            projectId={project.id}
            canEdit={canEdit}
            onAuthExpired={onAuthExpired}
          />
        )}
      </Suspense>
    </div>
  );
};

export default StabilityView;
