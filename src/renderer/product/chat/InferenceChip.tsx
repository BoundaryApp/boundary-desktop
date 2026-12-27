import React, { useCallback, useMemo, useState } from 'react';
import {
  formatInferenceProvenance,
  inferenceMarkLabel,
  isVisibleChatProvider,
  servingFallback,
  servingPoolTurn,
} from '../../../shared/inferenceDisplay';
import { DEFAULT_POOL_SETTINGS } from '../../../shared/types/confidential';
import type {
  PoolServedTurn,
  ResolvedSessionInference,
  SessionInferenceMark,
} from '../../../shared/types/inference';
import type { InferenceChainEntry } from '../../../shared/types/inferenceChain';
import { useInferenceStatus } from '../../onboarding/inferenceStatus';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { useCirclesState } from '../circles';
import { entryKey, poolModelName, staleReason, type ChainContext } from '../inference/entries';
import { describeStackRow } from '../inference/stackRow';
import { entrySkip, RoutePillView } from '../inference/StackList';
import { useListedModels } from '../inference/useListedModels';
import { CONFIDENTIAL_COPY } from '../inference/confidentialCopy';
import { LevelBadge } from '../inference/LevelBadge';
import { LevelStackSheet } from '../inference/LevelStackSheet';
import { privateCutIndex, resolvedStack } from '../inference/stack';
import { poolContext, useConfidentialState, usePoolPrivacy } from '../inference/useConfidentialState';
import { StackOrder } from './StackOrder';

const STACK_SOURCE: Record<ResolvedSessionInference['provenance'], string> = {
  'chat-override': 'This chat’s own stack',
  'project-default': 'From this project’s stack',
  'app-default': 'From the Chat stack',
};

export interface InferenceChipProps {
  sessionId: string | null;
  disabled?: boolean;
  applying?: boolean;
  /** Fingerprint of the active project's pin, to name the stack a chat falls back to. */
  projectInferenceKey?: string | null;
  /** What main resolves for this chat (`useSessionInference`). */
  resolved: ResolvedSessionInference | null;
  /** Main hasn't answered for this chat yet, so the chip names no model. */
  pending?: boolean;
  marks: SessionInferenceMark[];
  /** Turns a confidential pool answered, to name the provider serving the chat. */
  poolTurns: PoolServedTurn[];
  /** Asks main again: on opening the menu and after the chip changes the chat's stack. */
  refresh: () => Promise<void>;
}

export const InferenceChip: React.FC<InferenceChipProps> = ({
  sessionId,
  disabled = false,
  applying = false,
  projectInferenceKey = null,
  resolved,
  pending = false,
  marks,
  poolTurns,
  refresh,
}) => {
  const [open, setOpen] = useState(false);
  const { status } = useInferenceStatus();

  const close = useCallback(() => setOpen(false), []);

  const circles = useCirclesState();
  const { state: confidential } = useConfidentialState();
  const [editing, setEditing] = useState(false);
  const privacyLocked = resolved?.privacyLocked === true;
  const privacyRefused = resolved?.privacyRefused === true;
  const stack = useMemo(() => resolvedStack(resolved), [resolved]);
  // Main sends the floor it plans this chat's pools at, so the menu ranks them the same way.
  const projectFloor = privacyLocked ? resolved?.projectFloor : undefined;
  const poolPrivacy = usePoolPrivacy(confidential, stack, projectFloor);

  const reset = async () => {
    if (!sessionId) return;
    try {
      await window.electronAPI.hermesChat.clearSessionInference({ sessionId });
    } catch {
      // The refresh below shows what main kept.
    }
    close();
    await refresh();
  };

  const listed = useListedModels(stack, status?.slots ?? {});
  // Pools sit at the floor main plans this chat at, as the composer zone line places them.
  const settings = confidential?.enabled === true ? confidential.settings : DEFAULT_POOL_SETTINGS;
  const poolFloor = privacyLocked ? (projectFloor ?? settings.privateFloor) : undefined;
  const ctx: ChainContext = {
    slots: status?.slots ?? {},
    circles,
    pools: poolContext(confidential, undefined, poolPrivacy, poolFloor),
    listed,
  };
  const servedPool = servingPoolTurn(resolved, poolTurns);
  // Each entry as a stack row reads (spec decision 14). A pool that answered this chat takes its
  // zone from that provider, as the zone line does.
  const described = stack.map((entry) =>
    describeStackRow(
      entry,
      ctx,
      null,
      entry.slot === 'confidential' && servedPool && servedPool.modelId === (entry.modelId?.trim() ?? '')
        ? { name: servedPool.providerName, level: servedPool.level }
        : null
    )
  );
  const primaryRow = described[0] ?? null;
  const primaryTitle = primaryRow?.name ?? 'No provider';
  // Local's health is probed for this chat; a cloud slot's comes with the status main pushes.
  const primaryHealth =
    resolved?.slot === 'local'
      ? resolved.health
      : resolved && isVisibleChatProvider(resolved.slot)
        ? status?.slots[resolved.slot]?.health
        : undefined;
  const unreachable = primaryHealth === 'unreachable';
  // A restart or a refused send says more about the next turn than the last one's fallback does.
  const fallback = applying || privacyRefused ? null : servingFallback(resolved, marks);
  // A pool names the provider serving this chat and its level (spec decision 9).
  const poolTurn = applying || privacyRefused || fallback ? null : servedPool;
  // The fallback that answered, as its row reads, when the stack still lists it.
  const fallbackIndex = fallback
    ? stack.findIndex(
        (entry) =>
          entry.slot === fallback.provider &&
          (entry.slot === 'peer'
            ? entry.modelId?.trim()
            : entry.modelId?.trim() || ctx.slots[entry.slot]?.modelId) === fallback.modelId
      )
    : -1;
  const shownRow = fallback ? (described[fallbackIndex] ?? null) : primaryRow;
  const title = fallback
    ? (shownRow?.name ?? inferenceMarkLabel(fallback))
    : poolTurn
      ? CONFIDENTIAL_COPY.servedBy(poolModelName(poolContext(confidential)?.models, poolTurn.modelId), poolTurn.providerName)
      : primaryTitle;
  // The chip's accessible name says the route too, since the pill's ring and avatar are drawn.
  const chipName = shownRow && !poolTurn ? `${title} · ${shownRow.pill.label}` : title;
  const provenance = privacyRefused
    ? 'not private, can’t send'
    : fallback
      ? `fallback for ${primaryTitle}`
      : resolved
        ? formatInferenceProvenance(resolved.provenance, { applying, unreachable })
        : 'from app default';
  // The app default is the expected state, so the chip names only a chat or project
  // override, a restart, or a local server that stopped answering.
  const note = fallback
    ? 'fallback'
    : resolved &&
        (applying || privacyRefused || resolved.provenance !== 'app-default' || provenance === 'unreachable')
      ? provenance
      : null;

  const writable = Boolean(sessionId) && !disabled && !applying;

  // Each entry as the menu lists it. A private project's request stops at the first entry that
  // isn't private (ADR 0033 §4); the rest stay listed so the user sees why they aren't used.
  const cut = privacyLocked ? privateCutIndex(stack, ctx) : -1;
  const rows = stack.map((entry, index) => {
    const row = described[index]!;
    const skip = entrySkip(entry, ctx, staleReason(entry, ctx));
    const problem =
      index === 0 && privacyRefused
        ? 'not private, can’t send'
        : cut >= 0 && index >= cut
          ? 'not used · this project is private'
          : index === 0
            ? unreachable
              ? 'unreachable'
              : null
            : skip
              ? `${skip.text}, skipped`
              : null;
    return { key: entryKey(entry), name: row.name, pill: row.pill, detail: problem ?? row.cost ?? row.meta };
  });
  const pinnedProject = Boolean(projectInferenceKey && projectInferenceKey.split(':')[1] !== 'inherit');

  // Saving gives the chat its own stack: levels are not merged (ADR 0033 §1). Main keeps a
  // chat's first entry as a provider, so a shared model can only follow it.
  const saveChatStack = async (list: InferenceChainEntry[]): Promise<string | null> => {
    const [first, ...fallbacks] = list;
    if (!sessionId || !first || !isVisibleChatProvider(first.slot)) {
      return 'A chat’s stack starts with Local or a cloud provider.';
    }
    const result = await window.electronAPI.hermesChat.setSessionInference({
      sessionId,
      provider: first.slot,
      modelId: first.modelId?.trim() || status?.slots[first.slot]?.modelId || '',
      fallbacks,
    });
    await refresh();
    return result.success ? null : (result.error ?? 'Unable to save the stack.');
  };

  // Neither the last chat's model nor "No provider" is true yet. The name leaves out the
  // "Inference · " that starts an answered chip's, so a reader waiting for one keeps waiting.
  if (pending) {
    return (
      <div className="wb-inf-picker">
        <button type="button" className="wb-chip wb-chip--inference" aria-label="Inference, loading" aria-busy disabled>
          <span>Model…</span>
        </button>
      </div>
    );
  }

  return (
    <div className="wb-inf-picker">
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next && !writable) return;
          setOpen(next);
          if (next) void refresh();
        }}
      >
        <PopoverTrigger>
          <button
            type="button"
            className={`wb-chip wb-chip--inference${open ? ' is-on' : ''}${fallback ? ' is-fallback' : ''}`}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={`Inference · ${chipName} · ${provenance}`}
            disabled={!writable}
            title={`${chipName} · ${provenance}`}
          >
            {poolTurn ? <LevelBadge level={poolTurn.level} /> : null}
            <b>{title}</b>
            {/* A pool that answered names its provider beside the model instead of the pill. */}
            {shownRow && !poolTurn ? <RoutePillView pill={shownRow.pill} /> : null}
            {note ? <span className="wb-chip-note">{note}</span> : null}
          </button>
        </PopoverTrigger>
        <PopoverContent className="wb-inf-menu" role="dialog" aria-label="This chat" side="top" align="start">
          {fallback ? (
            <>
              <div className="wb-inf-kicker">Answering now</div>
              <div className="wb-inf-opt wb-inf-answering">
                <span className="wb-inf-order-text">
                  {title}
                  <small>{`fallback for ${primaryTitle} · the next send tries it first`}</small>
                </span>
                {shownRow ? <RoutePillView pill={shownRow.pill} /> : null}
              </div>
            </>
          ) : null}
          <div className="wb-inf-kicker" id="inference-chip-order">
            This chat tries, in order
          </div>
          {rows.length ? (
            <StackOrder rows={rows} labelledBy="inference-chip-order" />
          ) : (
            <p className="wb-inf-opt">
              No model
              <small>Connect one in Inference.</small>
            </p>
          )}
          {resolved ? <p className="wb-inf-source">{STACK_SOURCE[resolved.provenance]}</p> : null}
          <button
            type="button"
            className="wb-inf-reset"
            onClick={() => {
              close();
              setEditing(true);
            }}
          >
            Edit stack
          </button>
          {resolved?.provenance === 'chat-override' ? (
            <button type="button" className="wb-inf-reset" onClick={() => void reset()}>
              {pinnedProject ? 'Back to project stack' : 'Back to Chat stack'}
            </button>
          ) : null}
        </PopoverContent>
      </Popover>
      {editing ? (
        <LevelStackSheet
          titleId="inference-chat-stack"
          kicker="This chat"
          title="Stack for this chat"
          lede={`Applies to this chat only. ${pinnedProject ? 'The project’s stack' : 'The Chat stack'} stays as it is.`}
          initial={stack}
          privacyLocked={privacyLocked}
          projectFloor={projectFloor}
          save={saveChatStack}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </div>
  );
};
