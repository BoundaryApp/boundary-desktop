import React, { useEffect, useId, useMemo, useState } from 'react';
import { abbreviateHome } from '../../../shared/utils/format';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import type { SessionInferenceOverride } from '../../../shared/types/inference';
import { useInferenceStatus } from '../../onboarding/inferenceStatus';
import { poolTitle, useConfidentialState } from '../inference/useConfidentialState';
import { Listbox, ListboxOption } from '../../components/ui/listbox';
import { Sheet, SheetConfirmActions } from '../../components/ui/sheet';
import { useListNavigation } from '../../components/ui/use-list-navigation';
import { ProjectGlyph } from './ProjectGlyph';
import { effectiveInference, moveEffects, type MoveEffect } from './projectMove';

export interface MoveProjectTarget {
  /** Session ids to move (one from a chat, several from All chats). */
  sessionIds: string[];
  /** What the sheet calls them: a chat title in quotes, or "3 chats". */
  label: string;
  /** Their current project when they share one; undefined when they come from several. */
  fromProjectId: string | null | undefined;
  /** A DM changes the folder it works in rather than moving (ADR 0024 §7). */
  isDm?: boolean;
}

interface MoveProjectSheetProps {
  target: MoveProjectTarget | null;
  projects: HermesProjectRecord[];
  agentName: string;
  busy?: boolean;
  error?: string | null;
  onMove: (projectId: string | null) => void;
  onCancel: () => void;
}

function EffectIcon({ kind }: { kind: MoveEffect['kind'] }) {
  const common = { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true };
  if (kind === 'folder' || kind === 'sources') {
    return (
      <svg {...common}>
        <path
          d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.5 1.6h4.7A1.5 1.5 0 0 1 14 6.1v5.4a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"
          stroke="currentColor"
          strokeWidth="1.4"
        />
      </svg>
    );
  }
  if (kind === 'history') {
    return (
      <svg {...common}>
        <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.8v2.6h2.6M8 5v3.2l2 1.3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  if (kind === 'cloud') {
    return (
      <svg {...common}>
        <path d="M4.5 12.5a3 3 0 0 1-.3-6 4 4 0 0 1 7.7 1 2.5 2.5 0 0 1-.4 5z" stroke="currentColor" strokeWidth="1.4" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <rect x="4" y="4" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
      <path d="M6.5 2v2M9.5 2v2M6.5 12v2M9.5 12v2M2 6.5h2M2 9.5h2M12 6.5h2M12 9.5h2" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

/**
 * Move to project… (ADR 0024 §6): pick where the conversation lives, see what changes before
 * it happens. A DM uses the same sheet to change the folder its agent works in.
 */
export const MoveProjectSheet: React.FC<MoveProjectSheetProps> = ({
  target,
  projects,
  agentName,
  busy = false,
  error = null,
  onMove,
  onCancel,
}) => {
  const [dest, setDest] = useState<string | null>(null);
  const listId = useId();
  const { status } = useInferenceStatus();
  const { state: confidential } = useConfidentialState();
  const [override, setOverride] = useState<SessionInferenceOverride | null>(null);
  const [extraSources, setExtraSources] = useState<number | null>(null);

  const sessionKey = target?.sessionIds.join(',') ?? '';
  const from = target?.fromProjectId;

  // Start on the first project that isn't the current one.
  useEffect(() => {
    if (!target) return;
    const first = projects.find((p) => p.id !== target.fromProjectId);
    setDest(first ? first.id : null);
  }, [sessionKey]);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    // Only one chat has a single override to report; several may each have their own.
    if (target.sessionIds.length === 1) {
      void window.electronAPI.hermesChat
        .getSessionInference({ sessionId: target.sessionIds[0] })
        .then((snap) => {
          if (!cancelled) setOverride(snap.override);
        })
        .catch((): void => undefined);
    } else {
      setOverride(null);
    }
    return () => {
      cancelled = true;
    };
  }, [sessionKey]);

  useEffect(() => {
    setExtraSources(null);
    if (!dest) return;
    let cancelled = false;
    // Not inspectSources: its catalog check reads every source file on the main thread.
    void window.electronAPI.projects
      .countSources({ projectId: dest })
      .then((count) => {
        if (!cancelled) setExtraSources(count);
      })
      .catch((): void => undefined);
    return () => {
      cancelled = true;
    };
  }, [dest]);

  // undefined when the chats come from several projects; null for No project.
  const fromProject: HermesProjectRecord | null | undefined =
    from === undefined ? undefined : from ? (projects.find((p) => p.id === from) ?? null) : null;
  const toProject = dest ? (projects.find((p) => p.id === dest) ?? null) : null;
  const unchanged = from !== undefined && (from ?? null) === dest;

  const effects = useMemo(
    () =>
      unchanged || !target
        ? []
        : moveEffects({
            agentName,
            from: fromProject,
            to: toProject,
            extraSources,
            inferenceBefore: effectiveInference(fromProject ?? null, override, status),
            inferenceAfter: effectiveInference(toProject, override, status),
            isDm: target.isDm,
            poolTitle: (modelId) => poolTitle(confidential, modelId),
          }),
    [unchanged, target, agentName, fromProject, toProject, extraSources, override, status, confidential]
  );

  // Destinations in list order: each project, then No project. Arrows select, as in a radio
  // group; the current place and a busy sheet can't be picked.
  const options: (HermesProjectRecord | null)[] = [...projects, null];
  const isCurrent = (id: string | null) => from !== undefined && (from ?? null) === id;
  const nav = useListNavigation({
    id: listId,
    open: Boolean(target),
    count: options.length,
    active: options.findIndex((p) => (p?.id ?? null) === dest),
    onActiveChange: (index) => setDest(options[index]?.id ?? null),
    isDisabled: (index) => busy || isCurrent(options[index]?.id ?? null),
  });

  if (!target) return null;

  const row = (project: HermesProjectRecord | null, index: number) => {
    const id = project?.id ?? null;
    const current = isCurrent(id);
    const on = dest === id;
    return (
      <ListboxOption
        key={id ?? 'none'}
        id={nav.optionId(index)}
        selected={on}
        active={on}
        disabled={busy || current}
        onPick={() => setDest(id)}
        title={project ? `${project.name} · ${abbreviateHome(project.hostPath)}` : 'No project'}
        icon={<ProjectGlyph project={project} inline />}
        description={
          project ? <span className="mono">{abbreviateHome(project.hostPath)}</span> : 'No folder'
        }
        hint={current ? <span className="wb-move-current">{target.isDm ? 'Now' : 'Current'}</span> : undefined}
      >
        {project?.name ?? 'No project'}
      </ListboxOption>
    );
  };

  const verb = target.isDm ? 'Work in' : 'Move to';
  return (
    <Sheet
      open
      onClose={onCancel}
      busy={busy}
      titleId="wb-move-title"
      kicker={target.isDm ? 'Folder for this DM' : 'Move to project'}
      title={target.isDm ? `Where ${agentName} works` : `Move ${target.label}`}
      error={error}
      actions={
        <SheetConfirmActions
          busy={busy}
          onCancel={onCancel}
          confirmLabel={busy ? 'Moving…' : `${verb} ${toProject?.name ?? 'No project'}`}
          confirmDisabled={unchanged}
          onConfirm={() => onMove(dest)}
        />
      }
    >
      <Listbox id={listId} marks className="wb-move-list" aria-label="Destination" {...nav.listProps}>
        {options.map((project, index) => row(project, index))}
      </Listbox>
      {effects.length > 0 ? (
        <div className="wb-move-effects" aria-live="polite">
          <div className="wb-move-effects-head">What changes</div>
          {effects.map((effect) => (
            <div key={effect.kind} className={`wb-move-effect${effect.kind === 'cloud' ? ' is-warn' : ''}`}>
              <EffectIcon kind={effect.kind} />
              <span>{effect.text}</span>
            </div>
          ))}
        </div>
      ) : null}
    </Sheet>
  );
};
