import { useCallback, useMemo } from 'react';
import { servingPoolTurn, sharedModelLabel } from '../../../shared/inferenceDisplay';
import { DEFAULT_POOL_SETTINGS } from '../../../shared/types/confidential';
import type { PoolServedTurn, ResolvedSessionInference, SessionInferenceMark } from '../../../shared/types/inference';
import { useInferenceStatus } from '../../onboarding/inferenceStatus';
import { useCirclesState } from '../circles';
import { resolvedStack } from '../inference/stack';
import { poolContext, useConfidentialState } from '../inference/useConfidentialState';
import {
  wordsFallbackCrossing,
  wordsZones,
  type WordsCrossing,
  type WordsZones,
  type ZoneContext,
} from './composerZones';

/** What the renderer knows about the chat's stack entries, for working out their zones. */
function useZoneContext(resolved: ResolvedSessionInference | null): ZoneContext {
  const { status } = useInferenceStatus();
  const circles = useCirclesState();
  const { state: confidential } = useConfidentialState();
  return useMemo(() => {
    const settings = confidential?.enabled === true ? confidential.settings : DEFAULT_POOL_SETTINGS;
    // The floor main plans this chat's pools at (ADR 0047 §8).
    const poolFloor = resolved?.privacyLocked ? (resolved.projectFloor ?? settings.privateFloor) : settings.chatFloor;
    const pools = poolContext(confidential);
    return { slots: status?.slots ?? {}, circles, ...(pools ? { pools } : {}), poolFloor };
  }, [resolved, status, circles, confidential]);
}

function useWordsAndContext(
  resolved: ResolvedSessionInference | null,
  poolTurns: readonly PoolServedTurn[]
): { words: WordsZones | null; ctx: ZoneContext } {
  const ctx = useZoneContext(resolved);
  const words = useMemo(
    () => wordsZones(resolvedStack(resolved), ctx, servingPoolTurn(resolved, poolTurns)),
    [resolved, poolTurns, ctx]
  );
  return { words, ctx };
}

/** The words' route for the next message and its fallback, from what main resolved for the chat. */
export function useWordsZones(
  resolved: ResolvedSessionInference | null,
  poolTurns: readonly PoolServedTurn[]
): WordsZones | null {
  return useWordsAndContext(resolved, poolTurns).words;
}

/**
 * The crossing line for a `fell-back` mark whose entry is in a lower zone than the stack's top, or
 * null (study decisions 6 and 7). Judged against the stack as it is now: the mark keeps only the
 * entry that answered.
 */
export function useFallbackCrossing(
  resolved: ResolvedSessionInference | null,
  poolTurns: readonly PoolServedTurn[]
): (mark: SessionInferenceMark) => WordsCrossing | null {
  const { words, ctx } = useWordsAndContext(resolved, poolTurns);
  return useCallback(
    (mark) => {
      if (mark.kind !== 'fell-back') return null;
      // A shared model's mark names who shared it; the Circle may no longer list them.
      const label =
        mark.provider === 'peer' ? sharedModelLabel(mark.sharedBy?.person ?? 'A member', mark.modelId) : undefined;
      return wordsFallbackCrossing(words, { slot: mark.provider, modelId: mark.modelId }, ctx, label);
    },
    [words, ctx]
  );
}
