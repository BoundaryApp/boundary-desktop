import { BUILTIN_ASSISTANT_SLUG, type AgentProfile, type DeletedAgent } from './types/hermesAgentTypes';

/**
 * The built-in agent's identity (ADR 0023 §8). Boundary names it here and nowhere else;
 * every surface reads the stored built-in record through `builtinAgent`. When the stack
 * can swap the base agent (CR 0002 R5), it fills the stored record instead.
 */
export const BUILTIN_AGENT_FALLBACK: AgentProfile = {
  slug: BUILTIN_ASSISTANT_SLUG,
  displayName: 'Hermes',
  handle: 'Hermes',
  role: 'Default agent on this machine.',
  builtIn: true,
  createdAt: '1970-01-01T00:00:00.000Z',
};

/** The built-in record from a loaded agent list, or the fallback before it loads. */
export function builtinAgent(agents?: readonly AgentProfile[] | null): AgentProfile {
  return agents?.find((a) => a.slug === BUILTIN_ASSISTANT_SLUG) ?? BUILTIN_AGENT_FALLBACK;
}

/** Display name of the built-in agent. */
export function builtinAgentName(agents?: readonly AgentProfile[] | null): string {
  return builtinAgent(agents).displayName;
}

/** An agent's name, `Ana (deleted)` for one the owner deleted, or null for a slug nobody has. */
export function nameOfAgent(
  slug: string,
  agents: readonly AgentProfile[],
  deleted: readonly DeletedAgent[] = []
): string | null {
  const live = agents.find((a) => a.slug === slug);
  if (live) return live.displayName;
  const gone = deleted.find((a) => a.slug === slug);
  return gone ? `${gone.displayName} (deleted)` : null;
}

/** True when a new agent's name or handle would read as the built-in agent. */
export function clashesWithBuiltinAgent(
  name: string,
  agents?: readonly AgentProfile[] | null
): boolean {
  const needle = name.trim().replace(/^@/, '').toLowerCase();
  if (!needle) return false;
  const builtin = builtinAgent(agents);
  return [builtin.displayName, builtin.handle].some((n) => n.trim().toLowerCase() === needle);
}
