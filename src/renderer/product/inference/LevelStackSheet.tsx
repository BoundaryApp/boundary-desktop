import React, { useState } from 'react';
import type { TrustLevel } from '../../../shared/types/confidential';
import type { InferenceChainEntry } from '../../../shared/types/inferenceChain';
import { Sheet } from '../../components/ui/sheet';
import { useInferenceStatus } from '../../onboarding/inferenceStatus';
import { useCirclesState } from '../circles';
import { entryKey, type ChainContext } from './entries';
import { openInference } from './inferenceNavigation';
import { describeStackHere, levelRefuses, removeEntry, replaceEntry } from './stack';
import { alsoAvailable, modelOptions, switchRefusal, type ModelFilter } from './models';
import { ModelPanel, ModelsTab } from './ModelsTab';
import { buildRungs, EntryDetails, StackList } from './StackList';
import { EVERY_SLOT, useListedModels } from './useListedModels';
import { poolContext, usePoolPrivacy, usePoolRankings, useConfidentialState } from './useConfidentialState';
import { Button } from '../../components/ui/button';
import { errorText } from '../../../shared/utils/errorText';

export interface LevelStackSheetProps {
  /** Distinguishes this sheet's heading from another open one. */
  titleId: string;
  kicker: string;
  title: string;
  /** One line under the title: what the stack applies to. */
  lede: string;
  /** The level's stack as it resolves now, first to last. */
  initial: InferenceChainEntry[];
  /** The level belongs to a private project, so the lock cuts its stack (ADR 0033 §4). */
  privacyLocked: boolean;
  /**
   * The lowest provider level this private project's pools may use, as main plans it
   * (`projectConfidentialFloor`). Pools rank with it; without it, Pool settings' private minimum.
   */
  projectFloor?: TrustLevel;
  /** Store the list at this level. Resolves to an error to show, or null when saved. */
  save: (list: InferenceChainEntry[]) => Promise<string | null>;
  onClose: () => void;
}

/**
 * A chat's or project's own stack, edited in a sheet over the screen it was opened from with the
 * same list Inference draws (settings spec, Where each setting goes). Each change saves at once.
 * Main stores these levels with a provider first, so a shared model can only follow one.
 */
export const LevelStackSheet: React.FC<LevelStackSheetProps> = ({
  titleId,
  kicker,
  title,
  lede,
  initial,
  privacyLocked,
  projectFloor,
  save,
  onClose,
}) => {
  const { status } = useInferenceStatus();
  const circles = useCirclesState();
  const [list, setList] = useState(initial);
  const [selected, setSelected] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [modelFilter, setModelFilter] = useState<ModelFilter>('all');
  const [modelQuery, setModelQuery] = useState('');
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { state: confidential } = useConfidentialState();
  const poolModels = confidential?.enabled === true ? confidential.models.map((model) => model.id) : [];
  const rankings = usePoolRankings(confidential, poolModels, {
    privateProject: privacyLocked,
    ...(privacyLocked && projectFloor ? { projectFloor } : {}),
  });
  const poolPrivacy = usePoolPrivacy(confidential, list, privacyLocked ? projectFloor : undefined);
  const floor =
    privacyLocked && confidential?.enabled === true ? (projectFloor ?? confidential.settings.privateFloor) : undefined;
  // Every configured slot's listing, so the models to add are named and priced.
  const listed = useListedModels([...list, ...EVERY_SLOT], status?.slots ?? {});
  const ctx: ChainContext = {
    slots: status?.slots ?? {},
    circles,
    pools: poolContext(confidential, rankings, poolPrivacy, floor),
    listed,
  };
  const described = describeStackHere(list, ctx);
  const rungs = buildRungs(list, ctx, described);
  const refuses = (next: InferenceChainEntry[]) => levelRefuses(next, { privacyLocked });
  const rule = list.length ? refuses(list) : null;
  const chosen = rungs.find((rung) => entryKey(rung.entry) === selected) ?? null;
  const showSources = () => {
    onClose();
    openInference();
  };

  const change = async (next: InferenceChainEntry[]) => {
    if (refuses(next)) return;
    const before = list;
    setList(next);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const failed = await save(next).catch((err: unknown) =>
        errorText(err, 'Unable to save the stack.')
      );
      if (failed) {
        setList(before);
        setError(failed);
      } else {
        setNotice('Saved. It applies to your next message.');
      }
    } finally {
      setBusy(false);
    }
  };

  // The models to add and a row's other routes, as the Models tab lists them, ranked with this
  // level's pool floor (inference stack spec decisions 7, 8 and 14).
  const models = modelOptions(list, ctx);
  const chosenIndex = chosen ? list.indexOf(chosen.entry) : -1;
  const chosenModel = models.find((model) => model.id === selectedModel) ?? null;
  const stopAdding = () => {
    setAdding(false);
    setSelectedModel(null);
  };

  return (
    <Sheet
      open
      onClose={onClose}
      busy={busy}
      titleId={titleId}
      kicker={kicker}
      title={title}
      className="wb-sheet-wide wb-inf-level"
      backdropClassName="wb-inf-level-backdrop"
      error={error}
      actions={
        <Button variant="secondary" block type="button" onClick={adding ? stopAdding : onClose}>
          {adding ? 'Back' : 'Done'}
        </Button>
      }
    >
      <p className="wb-sheet-help">{lede}</p>
      {adding ? (
        <>
          <ModelsTab
            models={models}
            filter={modelFilter}
            query={modelQuery}
            onFilter={setModelFilter}
            onQuery={setModelQuery}
            selected={selectedModel}
            onSelect={setSelectedModel}
          />
          {chosenModel ? (
            <ModelPanel
              key={chosenModel.id}
              model={chosenModel}
              locked={busy}
              onAdd={(entry) => {
                stopAdding();
                setSelected(entryKey(entry));
                void change([...list, entry]);
              }}
              onClose={() => setSelectedModel(null)}
            />
          ) : null}
        </>
      ) : (
        <>
          <StackList
            list={list}
            rungs={rungs}
            circles={circles}
            described={described}
            locked={busy}
            canAdd={!rule}
            selected={selected}
            onSelect={setSelected}
            onChange={(next) => void change(next)}
            onAdd={() => setAdding(true)}
            showSources={showSources}
            refuses={refuses}
            privacyLine={privacyLocked}
          />
          {rule ? (
            <p className="wb-inf-note" role="status">
              {rule}
            </p>
          ) : notice ? (
            <p className="wb-inf-note" role="status">
              {notice}
            </p>
          ) : null}
          {chosen ? (
            <EntryDetails
              key={selected}
              rung={chosen}
              circles={circles}
              canRemove={!busy && list.length > 1 && !refuses(removeEntry(list, chosenIndex))}
              onRemove={() => {
                setSelected(null);
                void change(removeEntry(list, chosenIndex));
              }}
              onClose={() => setSelected(null)}
              showSources={showSources}
              privateProject={privacyLocked}
              projectFloor={privacyLocked ? projectFloor : undefined}
              also={{
                routes: alsoAvailable(models, chosen.entry, ctx),
                // The level's rules hold: a pool or a member's model can't come first here.
                refusal: (route) => switchRefusal(route, list, chosenIndex, refuses),
                locked: busy,
                onSwitch: (entry) => {
                  setSelected(entryKey(entry));
                  void change(replaceEntry(list, chosenIndex, entry));
                },
              }}
            />
          ) : null}
        </>
      )}
    </Sheet>
  );
};
