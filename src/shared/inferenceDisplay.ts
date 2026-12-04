import type {
  ChatInferenceProvider,
  PoolServedTurn,
  ResolvedSessionInference,
  SessionInferenceMark,
} from './types/hermesChat';
import type { InferenceChainSlot } from './types/inferenceChain';
import { catalogEntryForSlot } from './providerCatalog';
import { isCatalogSlot } from './inferenceSlots';

export function isVisibleChatProvider(slot: unknown): slot is ChatInferenceProvider {
  return slot === 'local' || slot === 'openrouter' || isCatalogSlot(slot);
}

export function inferenceSlotLabel(slot: InferenceChainSlot): string {
  if (slot === 'local') return 'Local';
  if (slot === 'openrouter') return 'OpenRouter';
  if (slot === 'peer') return 'Shared model';
  if (slot === 'confidential') return 'Confidential';
  return catalogEntryForSlot(slot)?.displayName ?? 'Custom';
}

export function shortModelId(modelId: string): string {
  const trimmed = modelId.trim();
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function formatInferenceChipTitle(
  slot: InferenceChainSlot,
  modelId: string
): string {
  return `${inferenceSlotLabel(slot)} · ${shortModelId(modelId)}`;
}

/** How chat and Settings name a model a Circle member shares. */
export function sharedModelLabel(providerName: string, modelId: string): string {
  return `${providerName}'s ${modelId}`;
}

/** Who a chat mark names: the sharer's model, or the provider's. */
export function inferenceMarkLabel(mark: Pick<SessionInferenceMark, 'provider' | 'modelId' | 'sharedBy'>): string {
  return mark.sharedBy
    ? sharedModelLabel(mark.sharedBy.person, mark.modelId)
    : formatInferenceChipTitle(mark.provider, mark.modelId);
}

/**
 * The fallback that answered the chat's latest routed turn, while the configured primary has not
 * answered since (ADR 0033 §3). Null once the chain no longer lists that model: its mark
 * describes a chain the next turn won't use.
 */
export function servingFallback(
  resolved: ResolvedSessionInference | null,
  marks: SessionInferenceMark[]
): SessionInferenceMark | null {
  const last = marks.at(-1);
  if (last?.kind !== 'fell-back' || !resolved?.configured) return null;
  if (last.provider === resolved.slot && last.modelId === resolved.modelId) return null;
  // A shared model (`peer`) may be private, and the router decides that; a stored cloud slot never is.
  if (resolved.privacyLocked && last.provider !== 'local' && last.provider !== 'peer') return null;
  const listed = resolved.fallbacks?.some(
    (entry) => entry.slot === last.provider && (!entry.modelId || entry.modelId === last.modelId)
  );
  return listed ? last : null;
}

/**
 * The provider that answered the chat's latest pool turn, while the chat still starts with that
 * pool: the session stays there until it fails (ADR 0047 §8). Null for any other first entry.
 */
export function servingPoolTurn(
  resolved: ResolvedSessionInference | null,
  poolTurns: readonly PoolServedTurn[]
): PoolServedTurn | null {
  const last = poolTurns.at(-1);
  if (!last || !resolved?.configured || resolved.slot !== 'confidential') return null;
  return last.modelId === resolved.modelId ? last : null;
}

export function formatInferenceProvenance(
  provenance: 'chat-override' | 'project-default' | 'app-default',
  opts?: { applying?: boolean; unreachable?: boolean }
): string {
  if (opts?.applying) return 'applying…';
  if (opts?.unreachable) return 'unreachable';
  if (provenance === 'chat-override') return 'overridden for this chat';
  if (provenance === 'project-default') return 'from project default';
  return 'from app default';
}
