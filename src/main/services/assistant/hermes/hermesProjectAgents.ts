import { randomUUID } from 'node:crypto';
import { agentHeld } from './hermesRunningTurns';
import type { AgentProfile, HermesProjectAgentAddPayload, HermesProjectAgentPayload, HermesProjectAgentResult } from '../../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';
import {
  agentInProject,
  withProjectAgent,
  type MembershipProject,
  type ProjectAgentCrossing,
} from '../../../../shared/projectAgents';
import {
  appendProjectCrossing,
  getProjectAgentMembership,
  getStoredAgent,
  listStoredAgents,
  listStoredChannels,
  setProjectAgentMembership,
} from './hermesAgentStore';
import { notifyAgentsChanged } from './agentsChanged';
import { getStoredHermesProject } from './hermesProjectStore';

function membershipProject(projectId: string): MembershipProject | null {
  const project = getStoredHermesProject(projectId);
  return project ? { id: project.id, createdAt: project.createdAt } : null;
}

/** The project and agent a payload names, or why the change can't be made. */
function resolve(
  payload: HermesProjectAgentPayload
): { project: MembershipProject; agent: AgentProfile } | { error: string } {
  const project = membershipProject(payload.projectId);
  if (!project) return { error: 'That project is gone.' };
  const agent = getStoredAgent(payload.agentSlug);
  if (!agent) return { error: 'That agent is gone.' };
  return { project, agent };
}

/**
 * Adds an agent to a project (quiet start decision 8) and records the crossing for the project:
 * the folders the Add menu said it would get and the project's channels it is a member of.
 */
export function addAgentToProject(
  payload: HermesProjectAgentAddPayload,
  now: () => Date = () => new Date()
): HermesProjectAgentResult {
  const found = resolve(payload);
  if ('error' in found) return { success: false, error: found.error };
  const { project, agent } = found;
  const agents = listStoredAgents();
  const membership = getProjectAgentMembership();
  if (agentInProject(membership, project, agent, agents)) {
    return { success: true, projectAgents: membership };
  }
  const next = withProjectAgent(membership, project, agent.slug, true, agents);
  setProjectAgentMembership(next);
  const crossing: ProjectAgentCrossing = {
    id: randomUUID(),
    kind: 'agent-added',
    agentSlug: agent.slug,
    at: now().toISOString(),
    folders: payload.folders.map(({ id, access }) => ({ id, access })),
    channelIds: listStoredChannels()
      .filter((c) => c.projectId === project.id && c.memberSlugs.includes(agent.slug))
      .map((c) => c.id),
  };
  appendProjectCrossing(project.id, crossing);
  notifyAgentsChanged();
  return { success: true, projectAgents: next, crossing };
}

/** Takes an agent out of one project. The main agent is in every project and stays. */
export function removeAgentFromProject(payload: HermesProjectAgentPayload): HermesProjectAgentResult {
  const found = resolve(payload);
  if ('error' in found) return { success: false, error: found.error };
  const { project, agent } = found;
  if (agent.builtIn) return { success: false, error: `${agent.displayName} is in every project.` };
  const next = withProjectAgent(getProjectAgentMembership(), project, agent.slug, false, listStoredAgents());
  setProjectAgentMembership(next);
  notifyAgentsChanged();
  return { success: true, projectAgents: next };
}

/**
 * The members of `channel` that can be @-mentioned there: in a project's channel, only those in
 * the project. A project Boundary has no record of keeps every member. An agent being deleted is
 * left out.
 */
export function mentionableChannelMembers(channel: ChannelRecord, agents: readonly AgentProfile[]): AgentProfile[] {
  const members = agents.filter((a) => channel.memberSlugs.includes(a.slug) && !agentHeld(a.slug));
  if (!channel.projectId) return members;
  const project = membershipProject(channel.projectId) ?? { id: channel.projectId };
  const membership = getProjectAgentMembership();
  return members.filter((a) => agentInProject(membership, project, a, agents));
}
