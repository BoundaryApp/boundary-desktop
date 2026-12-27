/**
 * An agent's threads, one per scope (quiet start decision 9, ADR 0084 §6). Boundary's record:
 * Hermes sees ordinary sessions.
 *
 * The Home thread is kept where an agent's one thread always was, `standingDmByAgent`, so an
 * existing install, an older history export and an older build all read it unchanged. Project
 * threads are kept beside it in `projectThreadsByAgent`, by agent and then project id.
 */
export interface AgentThreadMaps {
  /** Each agent's Home thread (its standing DM before quiet start). */
  standingDmByAgent: Record<string, string | null>;
  /** Each agent's thread in a project, by agent slug and project id. Absent before the first. */
  projectThreadsByAgent?: Record<string, Record<string, string | null>>;
}

/** Where an agent thread belongs: null for Home, else a project id. */
export type AgentThreadScope = string | null;

export interface AgentThreadRef {
  agentSlug: string;
  scope: AgentThreadScope;
}

type Same = (a: string, b: string) => boolean;
const same: Same = (a, b) => a === b;

/** The agent's thread for `scope`, or null when it has none there yet. */
export function agentThreadId(
  maps: AgentThreadMaps,
  agentSlug: string,
  scope: AgentThreadScope
): string | null {
  if (scope === null) return maps.standingDmByAgent[agentSlug] ?? null;
  return maps.projectThreadsByAgent?.[agentSlug]?.[scope] ?? null;
}

/** Every agent thread, Home first and then each project's. */
export function listAgentThreads(maps: AgentThreadMaps): Array<AgentThreadRef & { id: string }> {
  const out: Array<AgentThreadRef & { id: string }> = [];
  for (const [agentSlug, id] of Object.entries(maps.standingDmByAgent)) {
    if (id) out.push({ agentSlug, scope: null, id });
  }
  for (const [agentSlug, byProject] of Object.entries(maps.projectThreadsByAgent ?? {})) {
    for (const [scope, id] of Object.entries(byProject ?? {})) {
      if (id) out.push({ agentSlug, scope, id });
    }
  }
  return out;
}

/** Which agent and scope `sessionId` is the thread for, if it is one. */
export function agentThreadFor(
  maps: AgentThreadMaps,
  sessionId: string | null | undefined,
  sameChat: Same = same
): AgentThreadRef | null {
  if (!sessionId) return null;
  const hit = listAgentThreads(maps).find((t) => sameChat(t.id, sessionId));
  return hit ? { agentSlug: hit.agentSlug, scope: hit.scope } : null;
}

/** `maps` with the agent's thread for `scope` set (null clears it). Never changes `maps`. */
export function withAgentThread(
  maps: AgentThreadMaps,
  agentSlug: string,
  scope: AgentThreadScope,
  sessionId: string | null
): Required<AgentThreadMaps> {
  const standingDmByAgent = { ...maps.standingDmByAgent };
  const projectThreadsByAgent = { ...(maps.projectThreadsByAgent ?? {}) };
  if (scope === null) {
    standingDmByAgent[agentSlug] = sessionId;
  } else {
    const byProject = { ...(projectThreadsByAgent[agentSlug] ?? {}) };
    if (sessionId) byProject[scope] = sessionId;
    else delete byProject[scope];
    projectThreadsByAgent[agentSlug] = byProject;
  }
  return { standingDmByAgent, projectThreadsByAgent };
}
