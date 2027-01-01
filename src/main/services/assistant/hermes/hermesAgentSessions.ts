import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import {
  getSessionAgentSlug,
  listStoredAgents,
  setSessionAgentSlug,
} from './hermesAgentStore';
import { resolveProfileForAgent } from './hermesAgents';
import { BOUNDARY_SESSION_SOURCE, getHermesGatewaySession } from './hermesGatewaySession';
import { broadcastSessionsChanged } from './hermesSessionsChanged';

/**
 * Agents' chats. An agent's sessions live in its own Hermes profile, and `session.list` reads one
 * profile's store, the default one when none is named, so each agent's profile is listed by name.
 */

/** How long the chat list waits for one agent's profile before it uses that agent's last answer. */
const AGENT_LIST_WAIT_MS = 5_000;

/** Each agent's last answer: a profile that fails or is slow keeps its chats in the list. */
const lastByAgent = new Map<string, HermesChatThreadSummary[]>();
/** Agents whose profile hasn't answered yet; it isn't asked again until it does. */
const waitingOn = new Set<string>();

/**
 * The Boundary conversations in the agent's own profile. Other sources there, such as board
 * workers and scheduled jobs, aren't conversations. Empty for the built-in agent, whose chats are
 * in the default profile.
 */
export async function listAgentConversations(agentSlug: string): Promise<HermesChatThreadSummary[]> {
  const profile = resolveProfileForAgent(agentSlug);
  if (!profile) return [];
  const listed = await getHermesGatewaySession().listSessions({ profile });
  return listed.filter((t) => !t.source || t.source === BOUNDARY_SESSION_SOURCE);
}

export interface AgentChats {
  threads: HermesChatThreadSummary[];
  /** Agents whose profile was listed, and how many of those failed or were too slow. */
  agents: number;
  missed: number;
}

/**
 * Every agent's conversations for the chat list, asked for at once. Never rejects: an agent whose
 * profile can't be read keeps its last answer, and the others are unaffected.
 */
export async function listAgentChats(): Promise<AgentChats> {
  const slugs = listStoredAgents().map((a) => a.slug).filter((slug) => resolveProfileForAgent(slug));
  const answered = await Promise.all(slugs.map(refreshAgent));
  // An agent deleted while its profile was being asked has no chats to list or claim.
  const stored = new Set(listStoredAgents().map((a) => a.slug));
  const threads = slugs.filter((slug) => stored.has(slug)).flatMap((slug) => {
    const rows = lastByAgent.get(slug) ?? [];
    for (const row of rows) {
      // Unrecorded chats are otherwise claimed for the built-in agent.
      if (!getSessionAgentSlug(row.id)) setSessionAgentSlug(row.id, slug);
    }
    return rows;
  });
  return { threads, agents: slugs.length, missed: answered.filter((ok) => !ok).length };
}

/** Asks the agent's profile for its chats. False when it failed or didn't answer in time. */
async function refreshAgent(slug: string): Promise<boolean> {
  if (waitingOn.has(slug)) return false;
  waitingOn.add(slug);
  let late = false;
  const answer = listAgentConversations(slug).then(
    (rows) => {
      const changed = JSON.stringify(rows) !== JSON.stringify(lastByAgent.get(slug) ?? []);
      lastByAgent.set(slug, rows);
      waitingOn.delete(slug);
      // The list went out without this answer, so the windows list again.
      if (late && changed) broadcastSessionsChanged();
      return true;
    },
    () => {
      waitingOn.delete(slug);
      return false;
    }
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      late = true;
      resolve(false);
    }, AGENT_LIST_WAIT_MS);
  });
  try {
    return await Promise.race([answer, tooSlow]);
  } finally {
    clearTimeout(timer);
  }
}

/** Drops a deleted agent's last answer. */
export function forgetAgentChats(slug: string): void {
  lastByAgent.delete(slug);
  waitingOn.delete(slug);
}

export function resetAgentSessionsForTests(): void {
  lastByAgent.clear();
  waitingOn.clear();
}
