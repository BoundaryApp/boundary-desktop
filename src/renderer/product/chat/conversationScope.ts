import { type AgentThreadMaps, agentThreadFor } from '../../../shared/agentThreads';
import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import { identitySameChat, type SameChat } from './chatIdentity';

/** What placing a conversation in a scope needs besides its own row. */
export interface ScopeContext extends AgentThreadMaps {
  threads: readonly HermesChatThreadSummary[];
  sameChat?: SameChat;
}

/**
 * The scope a conversation takes from an agent's thread (quiet start decision 9), whatever folder
 * it works in: a project id, or null for Home. An agent's thread has its own. A side chat has that
 * of the agent thread it branched from, directly or through other side chats. Undefined for any
 * other conversation, and for a thread listed without a scope.
 */
export function agentThreadScope(
  thread: HermesChatThreadSummary,
  ctx: ScopeContext
): string | null | undefined {
  if (thread.kind !== 'side') return thread.agentScope;
  const sameChat = ctx.sameChat ?? identitySameChat;
  const seen = new Set<HermesChatThreadSummary>();
  let side: HermesChatThreadSummary | undefined = thread;
  while (side?.kind === 'side' && !seen.has(side)) {
    seen.add(side);
    const parentId: string | undefined = side.branch?.parentId;
    if (!parentId) return undefined;
    const mapped = agentThreadFor(ctx, parentId, sameChat);
    if (mapped) return mapped.scope;
    side = ctx.threads.find((t) => sameChat(t.id, parentId));
  }
  return side?.agentScope;
}

/**
 * Where a conversation is listed: a project id, or null for Home. An agent's thread and its side
 * chats follow `agentThreadScope`; anything else is in its project. Undefined for an agent's
 * thread listed without a scope.
 */
export function conversationScope(
  thread: HermesChatThreadSummary,
  ctx: ScopeContext
): string | null | undefined {
  const scope = agentThreadScope(thread, ctx);
  return scope !== undefined || thread.kind === 'dm' ? scope : (thread.projectId ?? null);
}
