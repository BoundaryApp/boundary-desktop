import { BUILTIN_ASSISTANT_SLUG } from '../../../../shared/types/hermesAgentTypes';
import { type AgentThreadMaps, type AgentThreadRef, agentThreadFor } from '../../../../shared/agentThreads';
import { getAgentThreadMaps, getSessionAgentSlug } from './hermesAgentStore';
import { getHermesGatewaySession } from './hermesGatewaySession';

/**
 * The id to keep in Boundary's records: the stored id when the gateway knows it. A session
 * has a runtime id while it is open and a stored id that outlives it.
 */
export function storedIdFor(sessionId: string): string {
  try {
    return getHermesGatewaySession().storedSessionId(sessionId);
  } catch {
    return sessionId;
  }
}

/** The unique non-empty ids, in the order given. */
export function distinctIds(ids: ReadonlyArray<string | null | undefined>): string[] {
  return [...new Set(ids.filter((id): id is string => Boolean(id)))];
}

/**
 * The ids a chat goes by: `sessionId`, its stored id, then `extra` (a runtime id, a room's
 * session id), unique and non-empty. Records kept under one of these are found under all.
 */
export function chatIdsFor(
  sessionId: string | null | undefined,
  ...extra: Array<string | null | undefined>
): string[] {
  return distinctIds([sessionId, sessionId ? storedIdFor(sessionId) : null, ...extra]);
}

/**
 * Every id the chat screen may show for a chat: `chatIdsFor` plus the runtime id the gateway
 * last opened it under. Once a chat runs, the main chat screen keeps its runtime id, which a
 * stored id alone doesn't lead to.
 */
export function screenIdsFor(sessionId: string): string[] {
  const stored = storedIdFor(sessionId);
  let runtime: string | null = null;
  try {
    runtime = getHermesGatewaySession().runtimeSessionId(stored);
  } catch {
    // No gateway: the ids Boundary keeps are all there is.
  }
  return distinctIds([...chatIdsFor(sessionId), runtime]);
}

/**
 * Both ids name the same chat: equal, or the same Hermes session under its runtime and stored ids.
 * Compare chat ids with this, not ===, wherever one side may be a runtime id.
 */
export function sameChatId(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    const gateway = getHermesGatewaySession();
    return gateway.storedSessionId(a) === gateway.storedSessionId(b);
  } catch {
    return false;
  }
}

/**
 * Tokens of history a DM sends each reply (ADR 0023 §7, CR 0002 R1). The stack trims or
 * summarises anything older; side chats and Hermes chats have no budget.
 */
export const DM_HISTORY_BUDGET = 8_000;

/** The budget to send when creating or resuming this session: DMs only. */
export function historyBudgetFor(sessionId: string): number | undefined {
  const slug = getSessionAgentSlug(sessionId);
  if (!slug) return undefined;
  return conversationKindFor(sessionId, slug) === 'dm' ? DM_HISTORY_BUDGET : undefined;
}

/**
 * Kind of a non-channel session from its owner and the agent thread maps (ADR 0023): an agent's
 * thread in any scope (quiet start decision 9) is its DM; anything else it owns is a side chat.
 */
export function conversationKindFor(
  sessionId: string,
  agentSlug: string,
  maps: AgentThreadMaps = getAgentThreadMaps()
): 'hermes' | 'dm' | 'side' {
  if (agentSlug === BUILTIN_ASSISTANT_SLUG) return 'hermes';
  return agentThreadOf(sessionId, maps)?.agentSlug === agentSlug ? 'dm' : 'side';
}

/** Which agent and scope `sessionId` is the thread for, by stored or runtime id. */
export function agentThreadOf(
  sessionId: string,
  maps: AgentThreadMaps = getAgentThreadMaps()
): AgentThreadRef | null {
  return agentThreadFor(maps, sessionId, sameChatId);
}
