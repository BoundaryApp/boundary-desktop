import { useCallback, useId, useState } from 'react';
import { ChevronRightIcon } from 'lucide-react';
import { isVisibleChatProvider } from '../../../shared/inferenceDisplay';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import type { ProjectInferencePin } from '../../../shared/types/inference';
import type { InferenceChainEntry } from '../../../shared/types/inferenceChain';
import { projectConfidentialFloor } from '../../../shared/types/confidential';
import { useInferenceStatus } from '../../onboarding/inferenceStatus';
import { Button } from '../../components/ui/button';
import { ChoiceRow } from '../../components/ui/choice-row';
import { Switch } from '../../components/ui/switch';
import { useCirclesState } from '../circles';
import { describeChainEntry, entryKey, type ChainContext } from '../inference/entries';
import { describeStackRow } from '../inference/stackRow';
import { useListedModels } from '../inference/useListedModels';
import { ZoneRing } from './ZoneRing';
import { LevelStackSheet } from '../inference/LevelStackSheet';
import { poolContext, useConfidentialState, usePoolPrivacy } from '../inference/useConfidentialState';
import { privateCutIndex, storedStack } from '../inference/stack';
import { CONFIDENTIAL_COPY } from '../inference/confidentialCopy';
import type { PatchProjectInference } from './useProjects';
import { StackOrder } from './StackOrder';

export interface ProjectInferenceSectionProps {
  project: HermesProjectRecord;
  connecting: boolean;
  /** Saves the project's inference pin; resolves to main's error or null. */
  patchInference: PatchProjectInference;
}

/**
 * The Project tab's Inference footer (ADR 0078 §8): one line naming the project's first model,
 * which expands in place to the stack, Edit stack and the Private switch.
 */
export function ProjectInferenceSection({ project, connecting, patchInference }: ProjectInferenceSectionProps) {
  const privateHelpId = useId();
  const circles = useCirclesState();
  const { state: confidential } = useConfidentialState();
  const { status } = useInferenceStatus();
  const [patchError, setPatchError] = useState<string | null>(null);
  const [patching, setPatching] = useState(false);
  const [editingStack, setEditingStack] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();

  /** Resolves to the error main gave, or null when saved (or nothing was sent). */
  const applyPin = useCallback(
    async (inference: ProjectInferencePin): Promise<string | null> => {
      if (connecting || patching) return null;
      setPatchError(null);
      setPatching(true);
      const error = await patchInference(project.id, inference);
      setPatching(false);
      setPatchError(error);
      return error;
    },
    [connecting, patchInference, patching, project.id]
  );

  const pin = project.inference;
  const mode = pin?.mode ?? 'inherit';
  const privateOn = pin?.privacyLocalOnly === true;
  // A pinned project has its own stack; inheriting takes the Chat stack whole (ADR 0033 §1).
  const projectStack: InferenceChainEntry[] =
    mode === 'inherit'
      ? storedStack(status)
      : [{ slot: mode, ...(pin?.modelId ? { modelId: pin.modelId } : {}) }, ...(pin?.fallbacks ?? [])];
  // Every pool this project's stack could list, inherited or pinned. A private project's pools
  // rank at the floor main plans its chats at.
  const poolFloor =
    pin?.privacyLocalOnly === true && confidential?.enabled === true
      ? projectConfidentialFloor(pin, confidential.settings)
      : undefined;
  const poolPrivacy = usePoolPrivacy(
    confidential,
    [
      ...storedStack(status),
      ...(pin && pin.mode !== 'inherit' ? [{ slot: pin.mode, ...(pin.modelId ? { modelId: pin.modelId } : {}) }] : []),
      ...(pin?.fallbacks ?? []),
    ],
    poolFloor
  );

  const listed = useListedModels(projectStack, status?.slots ?? {});
  const localSlot = status?.slots.local;
  const localReady = Boolean(localSlot?.configured && localSlot.modelId);
  const pinBusy = connecting || patching;
  const privacy = {
    ...(pin?.privacyLocalOnly !== undefined ? { privacyLocalOnly: pin.privacyLocalOnly } : {}),
    ...(pin?.allowConfidentialLevelB !== undefined ? { allowConfidentialLevelB: pin.allowConfidentialLevelB } : {}),
  };
  const levelBAllowed = privateOn && pin?.allowConfidentialLevelB === true && confidential?.enabled === true;
  const stackCtx: ChainContext = {
    slots: status?.slots ?? {},
    circles,
    pools: poolContext(confidential, undefined, poolPrivacy, poolFloor),
    listed,
  };
  // A cut at the top leaves nothing to send to. Local, a shared model whose provider is marked
  // private and a pool a provider at the project's floor serves all count as private; one of
  // those that can't serve now says so on its own row, not here.
  const firstEntry = projectStack[0];
  const cut = privateOn ? privateCutIndex(projectStack, stackCtx) : -1;
  // A pool whose private ranking hasn't come back yet isn't judged, so the warning doesn't flash.
  const firstPoolLoading =
    firstEntry?.slot === 'confidential' &&
    stackCtx.pools !== undefined &&
    !((firstEntry.modelId?.trim() ?? '') in poolPrivacy);
  const privateBlocked = cut === 0 && !firstPoolLoading;
  // Each model as a stack row reads, name first with its route pill (inference stack spec decision 14).
  const stackRows = projectStack.map((entry, index) => {
    const view = describeChainEntry(entry, stackCtx, index === 0 ? 'first' : 'fallback');
    const row = describeStackRow(entry, stackCtx, null);
    return {
      key: entryKey(entry),
      name: row.name,
      pill: row.pill,
      detail:
        cut >= 0 && index >= cut ? 'Not used: this project is private.' : view.skipped ? view.detail : (row.cost ?? row.meta),
    };
  });
  const first = stackRows[0];
  const firstLabel = first?.name ?? 'No model';
  // Saving gives the project its own stack. Main keeps its first entry as a provider pin, so a
  // shared model can only follow one (LevelStackSheet refuses that order before it gets here).
  const saveProjectStack = async (list: InferenceChainEntry[]): Promise<string | null> => {
    const [first, ...fallbacks] = list;
    if (!first || !isVisibleChatProvider(first.slot)) {
      return 'A project’s stack starts with Local or a cloud provider.';
    }
    return applyPin({
      mode: first.slot,
      modelId: first.modelId?.trim() || status?.slots[first.slot]?.modelId,
      ...privacy,
      ...(fallbacks.length ? { fallbacks } : {}),
    });
  };

  return (
    <section className="wb-inf-foot" aria-label="Inference">
      <button
        type="button"
        className="wb-inf-foot-toggle"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setExpanded((open) => !open)}
      >
        <ChevronRightIcon aria-hidden="true" />
        <span>Inference</span>
        <span className="wb-inf-foot-value">
          {first ? <ZoneRing zone={first.pill.zone} onThisMac={first.pill.onThisMac} size={12} /> : null}
          <span>
            {firstLabel}
            {privateOn ? ' · Private' : ''}
          </span>
        </span>
      </button>
      {expanded ? (
        <div id={bodyId} className="wb-inf-foot-body">
          <p className="wb-inf-source wb-inf-rail-source" id="project-stack-order">
            {mode === 'inherit' ? 'Chats here use the Chat stack, in order' : 'This project’s stack, in order'}
          </p>
          {stackRows.length ? (
            <StackOrder rows={stackRows} labelledBy="project-stack-order" className="wb-inf-rail-order" />
          ) : (
            <p className="wb-inf-source wb-inf-rail-source">No model yet. Connect one in Inference.</p>
          )}
          <div className="wb-inf-rail-acts">
            <Button variant="secondary" size="sm" type="button" disabled={pinBusy || !status} onClick={() => setEditingStack(true)}>
              Edit stack
            </Button>
            {mode !== 'inherit' ? (
              <Button
                variant="secondary"
                size="sm"
                type="button"
                disabled={pinBusy}
                onClick={() => void applyPin({ mode: 'inherit', ...privacy })}
              >
                Back to Chat stack
              </Button>
            ) : null}
          </div>
          <ChoiceRow
            controlAt="end"
            className="px-2.5 py-1.5"
            control={
              <Switch
                label="Private"
                describedBy={privateHelpId}
                checked={privateOn}
                disabled={pinBusy}
                onChange={(next) =>
                  void applyPin({
                    mode,
                    ...pin,
                    privacyLocalOnly: next,
                    // Allow level B belongs to a private project, so Private off clears it.
                    ...(next ? {} : { allowConfidentialLevelB: false }),
                  })
                }
              />
            }
            title="Private"
            descriptionId={privateHelpId}
            description={
              privateOn
                ? 'Chats here use only your local model and people you allowed in private projects in Inference. Task board and scheduled work aren’t covered.'
                : 'Keep chats here on your local model and people you allowed in private projects in Inference.'
            }
          />
          {levelBAllowed ? (
            <div className="wb-inf-rail-levelb">
              <span>
                {CONFIDENTIAL_COPY.levelBAllowed.label}
                <small>{CONFIDENTIAL_COPY.levelBAllowed.text}</small>
              </span>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                disabled={pinBusy}
                onClick={() => void applyPin({ mode, ...pin, allowConfidentialLevelB: false })}
              >
                {CONFIDENTIAL_COPY.levelBAllowed.undo}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {/* A project that can't send says so with the footer closed too. */}
      {privateBlocked ? (
        <p className="wb-warn">
          {firstLabel} isn’t private, so chats here can’t send.{' '}
          {localReady
            ? 'Put your local model first in this project’s stack, or turn off Private.'
            : 'Connect a local model in Inference or turn off Private.'}
        </p>
      ) : null}
      {editingStack ? (
        <LevelStackSheet
          titleId="inference-project-stack"
          kicker={project.name}
          title="Stack for this project"
          lede="Applies to chats in this project that don’t have their own. The Chat stack stays as it is."
          initial={projectStack}
          privacyLocked={privateOn}
          projectFloor={poolFloor}
          save={saveProjectStack}
          onClose={() => setEditingStack(false)}
        />
      ) : null}
      {patchError ? <p className="wb-warn">{patchError}</p> : null}
    </section>
  );
}
