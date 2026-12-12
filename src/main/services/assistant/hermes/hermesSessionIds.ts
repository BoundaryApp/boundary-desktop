import { BUILTIN_ASSISTANT_SLUG } from '../../../../shared/types/hermesAgentTypes';
import { getSessionAgentSlug, getStandingDmMap } from './hermesAgentStore';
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

/** Both ids name the same Hermes session (the gateway knows a runtime and a stored id). */
function sameSession(a: string | null | undefined, b: string | null | undefined): boolean {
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

/** Kind of a non-channel session from its owner and the standing DM map (ADR 0023). */
export function conversationKindFor(
  sessionId: string,
  agentSlug: string,
  standing: Record<string, string | null> = getStandingDmMap()
): 'hermes' | 'dm' | 'side' {
  if (agentSlug === BUILTIN_ASSISTANT_SLUG) return 'hermes';
  return sameSession(standing[agentSlug], sessionId) ? 'dm' : 'side';
}
