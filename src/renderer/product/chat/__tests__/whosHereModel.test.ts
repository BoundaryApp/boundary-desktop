import { describe, expect, it } from 'vitest';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';
import { heldOrder, whosHereLists } from '../whosHereModel';

describe('heldOrder (quiet start decision 15)', () => {
  it('follows the new order when nothing holds it, or nothing was shown', () => {
    expect(heldOrder(['a', 'b'], ['b', 'a'], false)).toEqual(['b', 'a']);
    expect(heldOrder(null, ['b', 'a'], true)).toEqual(['b', 'a']);
  });

  it('keeps shown rows in place, drops gone ones and puts new ones last while held', () => {
    expect(heldOrder(['a', 'b', 'c'], ['d', 'c', 'a'], true)).toEqual(['a', 'c', 'd']);
  });
});

describe('whosHereLists', () => {
  const agent = (slug: string, builtIn = false) => ({
    slug,
    displayName: slug,
    handle: slug,
    role: 'r',
    builtIn,
    createdAt: '2026-01-01T00:00:00.000Z',
  });

  it('lists every agent, main first, and only the scope’s channels and side chats', () => {
    const lists = whosHereLists({
      agents: [agent('zed'), agent('assistant', true), agent('ana')],
      channels: [
        { id: 'c1', slug: 'launch', title: 'launch', sessionId: 's1', memberSlugs: [], createdAt: '', updatedAt: '2026-01-02T00:00:00Z', projectId: 'p1' },
        { id: 'c2', slug: 'home', title: 'home', sessionId: 's2', memberSlugs: [], createdAt: '', updatedAt: '2026-01-03T00:00:00Z' },
      ],
      threads: [
        { id: 'x1', title: 'From launch', kind: 'side', agentSlug: 'ana', projectId: 'p1', branch: { parentId: 's1', seededCount: 0, branchedAt: '' } },
        { id: 'x2', title: 'From Ana', kind: 'side', agentSlug: 'ana', projectId: 'p1' },
        { id: 'x3', title: 'At Home', kind: 'side', agentSlug: 'ana', projectId: null },
      ],
      standingDmByAgent: {},
      projectId: 'p1',
    });
    expect(lists.agents.map((a) => a.agent.slug)).toEqual(['assistant', 'ana', 'zed']);
    expect(lists.channels.map((c) => c.channel.slug)).toEqual(['launch']);
    expect(lists.channels[0].sides.map((t) => t.id)).toEqual(['x1']);
    expect(lists.agents[1].sides.map((t) => t.id)).toEqual(['x2']);
  });

  describe('agents added to projects (quiet start decision 8)', () => {
    const membership = {
      since: '2026-12-11T00:00:00.000Z',
      byProject: { p1: ['ana'] },
      newAgents: ['new'],
    };
    const projects = [
      { id: 'p1', name: 'site', createdAt: '2026-11-01T00:00:00.000Z' },
      { id: 'p2', name: 'docs', createdAt: '2026-11-02T00:00:00.000Z' },
      { id: 'p3', name: 'fresh', createdAt: '2026-12-12T00:00:00.000Z' },
    ];
    const input = (projectId: string | null) => ({
      agents: [agent('assistant', true), agent('ana'), agent('zed'), agent('new')],
      channels: [] as ChannelRecord[],
      threads: [] as HermesChatThreadSummary[],
      standingDmByAgent: {},
      projectId,
      membership,
      projects,
    });

    it("lists the main agent and the project's agents, with the rest as others", () => {
      const lists = whosHereLists(input('p1'));
      expect(lists.agents.map((a) => a.agent.slug)).toEqual(['assistant', 'ana']);
      expect(lists.others.map((a) => a.slug)).toEqual(['new', 'zed']);
      expect(whosHereLists(input('p3')).agents.map((a) => a.agent.slug)).toEqual(['assistant']);
    });

    it('lists every agent at Home with the projects it is in', () => {
      const lists = whosHereLists(input(null));
      expect(lists.others).toEqual([]);
      expect(Object.fromEntries(lists.agents.map((a) => [a.agent.slug, a.projectNames]))).toEqual({
        assistant: [],
        ana: ['site', 'docs'],
        zed: ['docs'],
        new: [],
      });
    });
  });
});
