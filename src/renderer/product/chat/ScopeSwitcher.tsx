import React, { createContext, useContext, useMemo } from 'react';
import { abbreviateHome } from '../../../shared/utils/format';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import { Button } from '../../components/ui/button';
import { HomeIcon, ProjectGlyph } from './ProjectGlyph';
import { ProjectPicker } from './ProjectPicker';
import { WaitingDot, useWaiting } from './waitingMarks';
import { elsewhereLine } from './waitingModel';

/**
 * The scope the chat screen shows (ADR 0084 §2): Home (`projectId` null) or a project. The left
 * panel's header and the top bar's scope chip read it from here and switch it.
 */
export interface ScopeState {
  projects: HermesProjectRecord[];
  projectId: string | null;
  connecting: boolean;
  /** Changes the panels' lists and opens the scope's last conversation, or its empty composer. */
  switchTo: (projectId: string | null) => void;
  onNewProject: () => void;
  onNewEmptyProject?: () => void;
}

const ScopeContext = createContext<ScopeState | null>(null);

export const ScopeProvider = ScopeContext.Provider;

function useScope(): ScopeState | null {
  return useContext(ScopeContext);
}

/** The switcher, opened by `renderTrigger`: Home, every project, then New project…. */
const ScopeMenu: React.FC<{
  scope: ScopeState;
  renderTrigger: (state: { open: boolean; disabled: boolean }) => React.ReactElement;
}> = ({ scope, renderTrigger }) => {
  const { elsewhere } = useWaiting();
  const waiting = useMemo(() => {
    const lines: Record<string, string> = {};
    for (const [projectId, items] of elsewhere) lines[projectId ?? 'none'] = elsewhereLine(items);
    return lines;
  }, [elsewhere]);
  return (
    <ProjectPicker
      variant="scope"
      projects={scope.projects}
      activeProjectId={scope.projectId}
      connecting={scope.connecting}
      onSelectProject={(id) => scope.switchTo(id)}
      onClearProject={() => scope.switchTo(null)}
      onNewProject={scope.onNewProject}
      onNewEmptyProject={scope.onNewEmptyProject}
      renderTrigger={renderTrigger}
      waiting={waiting}
    />
  );
};

/**
 * What waits in other scopes, for the trigger's tooltip and accessible name (decision 14); null
 * when nothing does.
 */
function useElsewhereNote(scope: ScopeState | null): string | null {
  const { elsewhere } = useWaiting();
  if (!scope || elsewhere.size === 0) return null;
  const names = [...elsewhere.keys()].map((id) =>
    id === null ? 'Home' : (scope.projects.find((p) => p.id === id)?.name ?? 'another project')
  );
  return `Something waits in ${names.join(', ')}`;
}

const Caret: React.FC = () => (
  <span className="wb-scope-caret" aria-hidden="true">
    ▾
  </span>
);

/**
 * The left panel's header (spec decision 2): **Home ▾** at Home; in a project, a house button
 * that goes to Home, then **project ▾**. Both ▾ buttons open the switcher.
 */
export const ScopeHeader: React.FC = () => {
  const scope = useScope();
  const note = useElsewhereNote(scope);
  if (!scope) return null;
  const project = scope.projects.find((p) => p.id === scope.projectId) ?? null;
  const name = project ? `${project.name} · ${abbreviateHome(project.hostPath)}` : 'Home';
  return (
    <div className="wb-scope-head">
      {project ? (
        <>
          <Button
            variant="quiet"
            size="icon-sm"
            type="button"
            className="wb-scope-home"
            aria-label="Home"
            title="Back to Home"
            disabled={scope.connecting}
            onClick={() => scope.switchTo(null)}
          >
            <HomeIcon />
          </Button>
          <span className="wb-scope-sep" aria-hidden="true">
            /
          </span>
        </>
      ) : null}
      <ScopeMenu
        scope={scope}
        renderTrigger={({ open, disabled }) => (
          <button
            type="button"
            className={`wb-scope-btn${open ? ' is-open' : ''}`}
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-description={note ?? undefined}
            title={note ? `${name}\n${note}` : name}
            disabled={disabled}
          >
            {project ? <ProjectGlyph project={project} inline size={12} /> : <HomeIcon />}
            <span className="wb-scope-name">{project?.name ?? 'Home'}</span>
            <Caret />
            {note ? <WaitingDot small /> : null}
          </button>
        )}
      />
    </div>
  );
};

/**
 * The scope chip in the chat's top bar (spec decision 6), after the title. There is none before
 * the first project. It opens the same switcher as the left header.
 */
export const ScopeChip: React.FC = () => {
  const scope = useScope();
  const note = useElsewhereNote(scope);
  if (!scope || scope.projects.length === 0) return null;
  const project = scope.projects.find((p) => p.id === scope.projectId) ?? null;
  const name = project?.name ?? 'Home';
  const title = project ? `${project.name} · ${abbreviateHome(project.hostPath)}` : 'Home';
  return (
    <ScopeMenu
      scope={scope}
      renderTrigger={({ open, disabled }) => (
        <button
          type="button"
          className={`wb-scope-chip${open ? ' is-open' : ''}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-description={note ?? undefined}
          title={note ? `${title}\n${note}` : title}
          disabled={disabled}
        >
          {project ? <ProjectGlyph project={project} inline size={11} /> : <HomeIcon />}
          <span className="wb-scope-name">{name}</span>
          <Caret />
          {note ? <WaitingDot small /> : null}
        </button>
      )}
    />
  );
};
