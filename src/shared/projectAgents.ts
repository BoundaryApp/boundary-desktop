import type { AgentProfile } from './types/hermesAgentTypes';

/**
 * Which agents are in which projects (quiet start decision 8, ADR 0084 §6). A Boundary record:
 * the stack has no notion of it. The main agent is in every project and is never listed.
 *
 * A project with no entry in `byProject` has the default: none for a project made since
 * `since`, and for an older one every agent except those made since. So on an install that had
 * projects before membership existed, every agent starts in every project, and nothing it could
 * reach changes until the user takes it out.
 */
export interface ProjectAgentMembership {
  /** When the install began keeping membership. */
  since: string;
  /** The agents in a project, by project id, once one has been added to it or taken out. */
  byProject: Record<string, string[]>;
  /** Agents made since `since`: in no project until added to one. */
  newAgents: string[];
}

/** A folder an added agent can now reach, and how. */
export interface ProjectCrossingFolder {
  id: string;
  access: 'edit' | 'read';
}

/**
 * An agent added to a project, kept as a crossing for the project (boundary zones, ADR 0081):
 * who, when, and the folder and channel ids it could then reach. Never content.
 */
export interface ProjectAgentCrossing {
  id: string;
  kind: 'agent-added';
  agentSlug: string;
  at: string;
  folders: ProjectCrossingFolder[];
  channelIds: string[];
}

/** What membership needs to know about a project. */
export interface MembershipProject {
  id: string;
  /** Absent when unknown: treated as older than membership. */
  createdAt?: string;
}

const time = (at: string | undefined): number => {
  const ms = at ? Date.parse(at) : NaN;
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
};

/** The slugs of the agents in `project` other than the main agent, in `agents`' order. */
export function projectAgentSlugs(
  membership: ProjectAgentMembership | null | undefined,
  project: MembershipProject,
  agents: readonly Pick<AgentProfile, 'slug' | 'builtIn'>[]
): string[] {
  const others = agents.filter((a) => !a.builtIn);
  if (!membership) return others.map((a) => a.slug);
  const listed = membership.byProject[project.id];
  if (listed) return others.filter((a) => listed.includes(a.slug)).map((a) => a.slug);
  if (time(project.createdAt) >= time(membership.since)) return [];
  const made = new Set(membership.newAgents);
  return others.filter((a) => !made.has(a.slug)).map((a) => a.slug);
}

/** Whether `agent` is in `project`. The main agent always is. */
export function agentInProject(
  membership: ProjectAgentMembership | null | undefined,
  project: MembershipProject,
  agent: Pick<AgentProfile, 'slug' | 'builtIn'>,
  agents: readonly Pick<AgentProfile, 'slug' | 'builtIn'>[]
): boolean {
  if (agent.builtIn) return true;
  return projectAgentSlugs(membership, project, agents).includes(agent.slug);
}

/**
 * Membership after adding (`present: true`) or taking out an agent. Writes the project's whole
 * list, so the default no longer applies to it.
 */
export function withProjectAgent(
  membership: ProjectAgentMembership,
  project: MembershipProject,
  agentSlug: string,
  present: boolean,
  agents: readonly Pick<AgentProfile, 'slug' | 'builtIn'>[]
): ProjectAgentMembership {
  const current = projectAgentSlugs(membership, project, agents);
  const next = present
    ? current.includes(agentSlug)
      ? current
      : [...current, agentSlug]
    : current.filter((slug) => slug !== agentSlug);
  return { ...membership, byProject: { ...membership.byProject, [project.id]: next } };
}
