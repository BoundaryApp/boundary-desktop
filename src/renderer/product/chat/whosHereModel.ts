import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import { identitySameChat, type SameChat } from './chatIdentity';
import { conversationScope } from './conversationScope';
import { agentThreadId } from '../../../shared/agentThreads';
import { projectAgentSlugs, type MembershipProject, type ProjectAgentMembership } from '../../../shared/projectAgents';

/** A project as membership and the Home sub line need it. */
export interface WhosHereProject extends MembershipProject {
  name: string;
}

/** An agent in the right panel, with the side chats branched from its thread in this scope. */
export interface WhosHereAgent {
  agent: AgentProfile;
  /** The built-in agent: listed first, and it has chats rather than a thread. */
  main: boolean;
  /** The agent's thread for this scope (quiet start decision 9), if it has one yet. */
  threadId: string | null;
  sides: HermesChatThreadSummary[];
  /** Newest activity, for the order below the main agent. */
  activity: number;
  /** The projects the agent is in, by name; filled at Home only (quiet start decision 8). */
  projectNames: string[];
}

/** A channel in the dock, with the side chats branched from it. */
export interface WhosHereChannel {
  channel: ChannelRecord;
  sides: HermesChatThreadSummary[];
  activity: number;
}

const time = (at: string | undefined): number => {
  const ms = at ? Date.parse(at) : NaN;
  return Number.isFinite(ms) ? ms : 0;
};

const byNewest = (a: HermesChatThreadSummary, b: HermesChatThreadSummary): number =>
  time(b.updatedAt) - time(a.updatedAt);

/**
 * Who's here for one scope (quiet start decisions 7 and 8): at Home every agent, each with the
 * projects it is in; in a project the main agent and the agents added to it, with the rest in
 * `others` for **Add an agent…**. Then the scope's channels. A side chat sits under the channel it branched from;
 * any other side chat sits under its agent, in its own scope only: the scope of the agent thread
 * it branched from (decision 9), else its project. Both lists come out newest
 * first; the main agent always leads the agents.
 */
export function whosHereLists(input: {
  agents: readonly AgentProfile[];
  channels: readonly ChannelRecord[];
  threads: readonly HermesChatThreadSummary[];
  standingDmByAgent: Record<string, string | null>;
  /** Each agent's thread in a project (quiet start decision 9). */
  projectThreadsByAgent?: Record<string, Record<string, string | null>>;
  projectId: string | null;
  sameChat?: SameChat;
  /** Null until main answers, when every agent counts as in every project. */
  membership?: ProjectAgentMembership | null;
  projects?: readonly WhosHereProject[];
}): { agents: WhosHereAgent[]; others: AgentProfile[]; channels: WhosHereChannel[] } {
  const { projectId } = input;
  const maps = { standingDmByAgent: input.standingDmByAgent, projectThreadsByAgent: input.projectThreadsByAgent };
  const sameChat = input.sameChat ?? identitySameChat;
  const scoped = input.channels.filter((c) => (c.projectId ?? null) === projectId);
  const scopeContext = { ...maps, threads: input.threads, sameChat };
  const sides = input.threads
    .filter((t) => t.kind === 'side' && conversationScope(t, scopeContext) === projectId)
    .sort(byNewest);

  const channelSides = new Map<string, HermesChatThreadSummary[]>();
  const agentSides = new Map<string, HermesChatThreadSummary[]>();
  for (const side of sides) {
    const parent = side.branch?.parentId;
    const channel = parent ? scoped.find((c) => sameChat(c.sessionId, parent)) : undefined;
    if (channel) {
      channelSides.set(channel.id, [...(channelSides.get(channel.id) ?? []), side]);
    } else if (side.agentSlug) {
      agentSides.set(side.agentSlug, [...(agentSides.get(side.agentSlug) ?? []), side]);
    }
  }

  const channelActivity = (channel: ChannelRecord): number => {
    const thread = input.threads.find(
      (t) => t.kind === 'channel' && (t.channelId === channel.id || sameChat(t.id, channel.sessionId))
    );
    return Math.max(time(thread?.updatedAt), time(channel.updatedAt));
  };
  const channels = scoped
    .map((channel) => ({ channel, sides: channelSides.get(channel.id) ?? [], activity: channelActivity(channel) }))
    .sort((a, b) => b.activity - a.activity || a.channel.slug.localeCompare(b.channel.slug));

  const projects = input.projects ?? [];
  const membersOf = new Map(
    projects.map((p) => [p.id, new Set(projectAgentSlugs(input.membership, p, input.agents))] as const)
  );
  const scopeProject = projectId ? (projects.find((p) => p.id === projectId) ?? { id: projectId }) : null;
  const here = scopeProject
    ? new Set(membersOf.get(scopeProject.id) ?? projectAgentSlugs(input.membership, scopeProject, input.agents))
    : null;
  const isHere = (agent: AgentProfile) => agent.builtIn || !here || here.has(agent.slug);

  const agents = input.agents
    .filter(isHere)
    .map((agent): WhosHereAgent => {
      const threadId = agent.builtIn ? null : agentThreadId(maps, agent.slug, projectId);
      const dm = input.threads.find(
        (t) =>
          t.kind === 'dm' &&
          t.agentSlug === agent.slug &&
          (threadId ? sameChat(t.id, threadId) : (t.agentScope ?? null) === projectId)
      );
      return {
        agent,
        main: agent.builtIn,
        threadId,
        sides: agentSides.get(agent.slug) ?? [],
        activity: time(dm?.updatedAt),
        projectNames:
          projectId || agent.builtIn
            ? []
            : projects.filter((p) => membersOf.get(p.id)?.has(agent.slug)).map((p) => p.name),
      };
    })
    .sort(
      (a, b) =>
        Number(b.main) - Number(a.main) ||
        b.activity - a.activity ||
        a.agent.displayName.localeCompare(b.agent.displayName)
    );

  const others = input.agents
    .filter((agent) => !isHere(agent))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  return { agents, others, channels };
}

/**
 * The order to show while the pointer is over the panel (quiet start decision 15): rows already
 * shown keep their places, gone ones drop out, and new ones go at the end. Without a hold, or
 * with nothing shown yet, it is `next`.
 */
export function heldOrder(previous: readonly string[] | null, next: readonly string[], held: boolean): string[] {
  if (!held || !previous) return [...next];
  const present = new Set(next);
  const kept = previous.filter((key) => present.has(key));
  const keptSet = new Set(kept);
  return [...kept, ...next.filter((key) => !keptSet.has(key))];
}
