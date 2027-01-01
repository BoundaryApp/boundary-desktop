import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentProfile } from '../../../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../../../shared/types/hermesChannelTypes';
import type { HermesProjectRecord } from '../../../../../shared/types/hermesProjectTypes';
import {
  getProjectAgentMembership,
  listProjectCrossings,
  noteAgentMade,
  resetHermesAgentsStoreForTests,
  upsertStoredChannel,
} from '../hermesAgentStore';
import { resetHermesProjectsStoreForTests, upsertStoredHermesProject } from '../hermesProjectStore';
import { holdAgent } from '../hermesRunningTurns';
import { addAgentToProject, mentionableChannelMembers, removeAgentFromProject } from '../hermesProjectAgents';

const broadcast = vi.hoisted(() => vi.fn());
vi.mock('../../../windows', () => ({ broadcast }));

const agent = (slug: string, builtIn = false): AgentProfile => ({
  slug,
  displayName: slug === 'assistant' ? 'Hermes' : slug[0].toUpperCase() + slug.slice(1),
  handle: slug,
  role: 'Researcher',
  builtIn,
  createdAt: '2026-10-01T00:00:00.000Z',
});
const AGENTS = [agent('assistant', true), agent('ana'), agent('ben')];

const project = (id: string, createdAt: string): HermesProjectRecord => ({
  id,
  name: id,
  hostPath: `/Users/me/${id}`,
  containerPath: `/opt/projects/${id}`,
  slug: id,
  kind: 'host-folder',
  createdAt,
  updatedAt: createdAt,
});
const channel = (id: string, projectId: string | null, memberSlugs: string[]): ChannelRecord => ({
  id,
  slug: id,
  title: id,
  sessionId: `s-${id}`,
  memberSlugs,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  projectId,
});

beforeEach(() => {
  broadcast.mockClear();
  resetHermesAgentsStoreForTests(AGENTS);
  resetHermesProjectsStoreForTests();
  upsertStoredHermesProject(project('site', '2026-11-01T00:00:00.000Z'));
});

describe('project membership on an existing install', () => {
  it('starts on first read and keeps every agent in every older project', () => {
    const membership = getProjectAgentMembership(() => new Date('2026-12-11T10:00:00.000Z'));
    expect(membership).toEqual({ since: '2026-12-11T10:00:00.000Z', byProject: {}, newAgents: [] });
    expect(mentionableChannelMembers(channel('launch', 'site', ['assistant', 'ana', 'ben']), AGENTS).map((a) => a.slug)).toEqual([
      'assistant',
      'ana',
      'ben',
    ]);
    // A later read keeps the first start.
    expect(getProjectAgentMembership(() => new Date('2027-01-01T00:00:00.000Z')).since).toBe('2026-12-11T10:00:00.000Z');
  });

  it("doesn't note an agent found before membership began", () => {
    noteAgentMade('ana', { ifStarted: true });
    expect(getProjectAgentMembership().newAgents).toEqual([]);
    noteAgentMade('ben');
    expect(getProjectAgentMembership().newAgents).toEqual(['ben']);
  });
});

describe('addAgentToProject', () => {
  it('adds an agent made since and records the crossing for the project', async () => {
    getProjectAgentMembership(() => new Date('2026-12-11T10:00:00.000Z'));
    noteAgentMade('ben');
    upsertStoredChannel(channel('launch', 'site', ['assistant', 'ben']));
    upsertStoredChannel(channel('weekend', null, ['ben']));

    const result = addAgentToProject(
      { projectId: 'site', agentSlug: 'ben', folders: [{ id: 'hub', access: 'edit' }] },
      () => new Date('2026-12-11T11:00:00.000Z')
    );

    expect(result.success).toBe(true);
    expect(result.projectAgents?.byProject.site).toEqual(['ana', 'ben']);
    expect(result.crossing).toMatchObject({
      kind: 'agent-added',
      agentSlug: 'ben',
      at: '2026-12-11T11:00:00.000Z',
      folders: [{ id: 'hub', access: 'edit' }],
      channelIds: ['launch'],
    });
    expect(listProjectCrossings('site')).toEqual([result.crossing]);
    await vi.waitFor(() => expect(broadcast).toHaveBeenCalledWith('hermes-agents:changed'));
  });

  it('records nothing for an agent already in the project', () => {
    const result = addAgentToProject({ projectId: 'site', agentSlug: 'ana', folders: [] });
    expect(result).toMatchObject({ success: true });
    expect(result.crossing).toBeUndefined();
    expect(listProjectCrossings('site')).toEqual([]);
  });

  it('refuses a project or agent that is gone', () => {
    expect(addAgentToProject({ projectId: 'nope', agentSlug: 'ana', folders: [] }).success).toBe(false);
    expect(addAgentToProject({ projectId: 'site', agentSlug: 'nope', folders: [] }).success).toBe(false);
  });
});

describe('removeAgentFromProject', () => {
  it('takes an agent out of one project only', () => {
    upsertStoredHermesProject(project('docs', '2026-11-02T00:00:00.000Z'));
    const result = removeAgentFromProject({ projectId: 'site', agentSlug: 'ana' });
    expect(result.success).toBe(true);
    expect(result.projectAgents?.byProject).toEqual({ site: ['ben'] });
    const members = ['assistant', 'ana', 'ben'];
    expect(mentionableChannelMembers(channel('launch', 'site', members), AGENTS).map((a) => a.slug)).toEqual([
      'assistant',
      'ben',
    ]);
    expect(mentionableChannelMembers(channel('notes', 'docs', members), AGENTS).map((a) => a.slug)).toEqual(members);
    expect(mentionableChannelMembers(channel('weekend', null, members), AGENTS).map((a) => a.slug)).toEqual(members);
  });

  it("won't take the main agent out of a project", () => {
    const result = removeAgentFromProject({ projectId: 'site', agentSlug: 'assistant' });
    expect(result).toMatchObject({ success: false, error: 'Hermes is in every project.' });
    expect(getProjectAgentMembership().byProject).toEqual({});
  });
});

it('leaves an agent being deleted out of a channel’s mentions', () => {
  const release = holdAgent('ana');
  const members = () => mentionableChannelMembers(channel('weekend', null, ['ana', 'ben']), AGENTS).map((a) => a.slug);
  expect(members()).toEqual(['ben']);
  release();
  expect(members()).toEqual(['ana', 'ben']);
});
