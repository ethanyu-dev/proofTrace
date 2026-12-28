import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronsUpDown,
  FolderKanban,
  LayoutGrid,
  Plus,
  Search,
} from 'lucide-react';
import type { ProjectConfig, ProjectEnvironment } from '@prooftrace/protocol';
import { ENV_META, ENV_ORDER } from './projectMeta';

interface ProjectSwitcherProps {
  projects: ProjectConfig[];
  activeProject: ProjectConfig | null;
  canCreateProject?: boolean;
  onSelectProject: (projectId: string) => void;
  onOpenProjectsPanel: () => void;
  onCreateProject: () => void;
}

export const ProjectSwitcher: React.FC<ProjectSwitcherProps> = ({
  projects,
  activeProject,
  canCreateProject = true,
  onSelectProject,
  onOpenProjectsPanel,
  onCreateProject,
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [envFilter, setEnvFilter] = useState<'all' | ProjectEnvironment>('all');
  const [highlightIndex, setHighlightIndex] = useState(0);

  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const presentEnvs = useMemo(() => {
    const set = new Set(projects.map((p) => p.environment));
    return ENV_ORDER.filter((env) => set.has(env));
  }, [projects]);

  const filteredProjects = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return projects.filter((p) => {
      if (envFilter !== 'all' && p.environment !== envFilter) return false;
      if (!needle) return true;
      return (
        p.name.toLowerCase().includes(needle) ||
        p.id.toLowerCase().includes(needle) ||
        p.environment.toLowerCase().includes(needle)
      );
    });
  }, [projects, query, envFilter]);

  useEffect(() => {
    setHighlightIndex(0);
  }, [query, envFilter, open]);

  // Global Cmd/Ctrl+K shortcut to open project switcher panel
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Click outside & Escape handling
  useEffect(() => {
    if (!open) return;
    const focusTimer = window.setTimeout(() => {
      searchRef.current?.focus();
    }, 0);

    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const closeAndReset = () => {
    setOpen(false);
    setQuery('');
    setEnvFilter('all');
  };

  const handleChoose = (pid: string) => {
    closeAndReset();
    onSelectProject(pid);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightIndex((prev) =>
        filteredProjects.length > 0 ? (prev + 1) % filteredProjects.length : 0
      );
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightIndex((prev) =>
        filteredProjects.length > 0
          ? (prev - 1 + filteredProjects.length) % filteredProjects.length
          : 0
      );
    } else if (e.key === 'Enter' && filteredProjects[highlightIndex]) {
      e.preventDefault();
      handleChoose(filteredProjects[highlightIndex].id);
    }
  };

  const activeEnv = activeProject ? ENV_META[activeProject.environment] : null;

  return (
    <div className="v-switcher" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`v-switcher-trigger ${open ? 'open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="切换项目"
        data-testid="project-switcher-trigger"
        onClick={() => setOpen((v) => !v)}
      >
        {activeProject ? (
          <>
            <span className={`g-dot ${activeEnv?.dotClass ?? 'g-dot-gray'}`} />
            <span className="v-switcher-name">{activeProject.name}</span>
            <span className={`g-badge ${activeEnv?.badgeClass ?? 'g-badge-gray'} geist-mono v-switcher-env`}>
              {activeEnv?.label ?? activeProject.environment.toUpperCase()}
            </span>
          </>
        ) : (
          <>
            <FolderKanban size={14} className="v-switcher-muted-icon" />
            <span className="v-switcher-name">选择项目</span>
          </>
        )}
        <ChevronsUpDown size={13} className="v-switcher-chevron" />
      </button>

      {open && (
        <div
          className="v-switcher-panel"
          role="dialog"
          aria-label="项目切换面板"
          data-testid="project-switcher-panel"
        >
          <div className="v-switcher-search-row">
            <Search size={13} className="v-switcher-search-icon" />
            <input
              ref={searchRef}
              className="v-switcher-search-input"
              placeholder="快速切换项目..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              aria-label="搜索项目"
            />
            <kbd className="v-kbd geist-mono">⌘K</kbd>
          </div>

          {presentEnvs.length > 1 && (
            <div className="v-switcher-env-bar" role="group" aria-label="按环境筛选项目">
              <button
                type="button"
                className={`v-switcher-env-chip ${envFilter === 'all' ? 'active' : ''}`}
                onClick={() => setEnvFilter('all')}
              >
                全部 ({projects.length})
              </button>
              {presentEnvs.map((env) => (
                <button
                  key={env}
                  type="button"
                  className={`v-switcher-env-chip geist-mono ${envFilter === env ? 'active' : ''}`}
                  onClick={() => setEnvFilter(env)}
                >
                  <span className={`g-dot ${ENV_META[env].dotClass}`} />
                  {ENV_META[env].label}
                </button>
              ))}
            </div>
          )}

          <div className="v-switcher-list" role="listbox" aria-label="项目列表">
            {filteredProjects.length === 0 ? (
              <div className="v-switcher-empty">
                {projects.length === 0 ? '暂无可访问项目' : '没有匹配的项目'}
              </div>
            ) : (
              filteredProjects.map((p, idx) => {
                const isSelected = p.id === activeProject?.id;
                const isHighlighted = idx === highlightIndex;
                const meta = ENV_META[p.environment];
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`v-switcher-item ${isSelected ? 'selected' : ''} ${
                      isHighlighted ? 'highlighted' : ''
                    }`}
                    onMouseEnter={() => setHighlightIndex(idx)}
                    onClick={() => handleChoose(p.id)}
                    data-testid={`switcher-project-${p.id}`}
                  >
                    <span className={`g-dot ${meta.dotClass}`} />
                    <span className="v-switcher-item-main">
                      <span className="v-switcher-item-name">{p.name}</span>
                      <span className="v-switcher-item-id geist-mono">{p.id}</span>
                    </span>
                    <span className={`g-badge ${meta.badgeClass} geist-mono`}>
                      {meta.label}
                    </span>
                    <span className="v-switcher-item-check" aria-hidden="true">
                      {isSelected && <Check size={13} />}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div className="v-switcher-footer">
            <button
              type="button"
              className="v-switcher-footer-btn"
              onClick={() => {
                closeAndReset();
                onOpenProjectsPanel();
              }}
              data-testid="switcher-all-projects-btn"
            >
              <LayoutGrid size={13} />
              <span>全部项目面板</span>
            </button>
            {canCreateProject && (
              <button
                type="button"
                className="v-switcher-footer-btn v-switcher-footer-primary"
                onClick={() => {
                  closeAndReset();
                  onCreateProject();
                }}
                data-testid="switcher-create-project-btn"
              >
                <Plus size={13} />
                <span>新建项目</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
