import type { LastAppliedLlm } from '../../../shared/types/assistantStack';
import type { InferenceChainEntryState, InferenceChainSlot } from '../../../shared/types/inferenceChain';
import type { InferenceSlotId } from '../../../shared/types/onboarding';
import { getLastAppliedLlm } from '../assistant/AssistantStackStore';
import { isLocalAssistantStackMode } from '../assistant/localStackMode';
import { hasStackCapability } from '../stackHost/capabilities';
import { inferenceRouterChain, sessionRouterChain } from './inferenceRouterService';

/** Which chains of one model are planned through the router instead of direct. */
export interface LoneRouting {
  /** A local model, whose requests take turns at the model gate (ADR 0035). */
  gateLocal?: boolean;
  /** A cloud model, so the router can cut it for private chats (ADR 0033 §5). */
  routeCloud?: boolean;
}

/**
 * Routes a lone model where the stack's requests can go through the router. A stack on another
 * computer may not reach this one, and a developer's own stack keeps its model settings.
 */
export function loneModelRouting(): Required<LoneRouting> {
  const reachable = hasStackCapability('hostCallbacks') && !isLocalAssistantStackMode();
  return { gateLocal: reachable, routeCloud: reachable };
}

/** The one entry the chain can use, or null when it has none or several. */
function loneEntry(entries: InferenceChainEntryState[]): InferenceChainEntryState | null {
  const usable = entries.filter((state) => !state.stale);
  return usable.length === 1 ? usable[0] : null;
}

/** The chain can reach a local model and nothing else. */
export function isLoneLocal(entries: InferenceChainEntryState[]): boolean {
  return loneEntry(entries)?.entry.slot === 'local';
}

/** The slot is a provider's own endpoint: not this network's server, a member's model or a pool. */
export function isCloudSlot(slot: InferenceChainSlot): slot is Exclude<InferenceSlotId, 'local'> {
  return slot !== 'local' && slot !== 'peer' && slot !== 'confidential';
}

/** The chain can reach one cloud model and nothing else. */
export function isLoneCloud(entries: InferenceChainEntryState[]): boolean {
  const lone = loneEntry(entries);
  return lone !== null && isCloudSlot(lone.entry.slot);
}

/**
 * The only model a chat's requests can have gone to: the applied one when llm-proxy points at it,
 * or the one local or cloud model in the router's chain for the chat's `routerKey`. Null otherwise.
 */
export function soleAppliedModel(routerKey: string): Pick<LastAppliedLlm, 'slot' | 'modelId'> | null {
  const applied = getLastAppliedLlm();
  if (!applied?.routed) return applied;
  const chain = sessionRouterChain(routerKey) ?? inferenceRouterChain();
  const lone = chain && loneEntry(chain.entries);
  if (!lone || !(isLoneLocal([lone]) || isLoneCloud([lone]))) return null;
  const modelId = chain.upstreams?.[lone.key]?.modelId ?? lone.entry.modelId ?? applied.modelId;
  return { slot: lone.entry.slot, modelId };
}
