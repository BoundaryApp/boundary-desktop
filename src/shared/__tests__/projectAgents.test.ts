import { describe, expect, it } from 'vitest';
import {
  agentInProject,
  projectAgentSlugs,
  withProjectAgent,
  type ProjectAgentMembership,
} from '../projectAgents';

const agents = [
  { slug: 'assistant', builtIn: true },
  { slug: 'ana', builtIn: false },
  { slug: 'ben', builtIn: false },
  { slug: 'cy', builtIn: false },
];
const since = '2026-12-11T10:00:00.000Z';
const membership = (over: Partial<ProjectAgentMembership> = {}): ProjectAgentMembership => ({
  since,
  byProject: {},
  newAgents: [],
  ...over,
});
const older = { id: 'old', createdAt: '2026-11-01T00:00:00.000Z' };
const newer = { id: 'new', createdAt: '2026-12-11T12:00:00.000Z' };

describe('projectAgentSlugs', () => {
  it('puts every agent in a project made before membership began, as on an existing install', () => {
    expect(projectAgentSlugs(membership(), older, agents)).toEqual(['ana', 'ben', 'cy']);
  });

  it('treats a project with no known creation time as older', () => {
    expect(projectAgentSlugs(membership(), { id: 'p' }, agents)).toEqual(['ana', 'ben', 'cy']);
  });

  it('leaves agents made since out of older projects', () => {
    expect(projectAgentSlugs(membership({ newAgents: ['cy'] }), older, agents)).toEqual(['ana', 'ben']);
  });

  it('starts a project made since with no agent but the main one', () => {
    expect(projectAgentSlugs(membership(), newer, agents)).toEqual([]);
    expect(agentInProject(membership(), newer, agents[0], agents)).toBe(true);
  });

  it('uses the stored list once a project has one, ignoring agents that are gone', () => {
    const m = membership({ byProject: { old: ['ben', 'gone'] } });
    expect(projectAgentSlugs(m, older, agents)).toEqual(['ben']);
  });

  it('counts every agent as everywhere before main answers', () => {
    expect(projectAgentSlugs(null, newer, agents)).toEqual(['ana', 'ben', 'cy']);
  });
});

describe('withProjectAgent', () => {
  it('adds to the default list and writes the whole list for that project only', () => {
    const next = withProjectAgent(membership({ newAgents: ['cy'] }), older, 'cy', true, agents);
    expect(next.byProject).toEqual({ old: ['ana', 'ben', 'cy'] });
    expect(projectAgentSlugs(next, older, agents)).toEqual(['ana', 'ben', 'cy']);
  });

  it('takes an agent out of one project and nowhere else', () => {
    const other = { id: 'other', createdAt: older.createdAt };
    const next = withProjectAgent(membership(), older, 'ana', false, agents);
    expect(projectAgentSlugs(next, older, agents)).toEqual(['ben', 'cy']);
    expect(projectAgentSlugs(next, other, agents)).toEqual(['ana', 'ben', 'cy']);
  });

  it('adds an agent once', () => {
    const once = withProjectAgent(membership(), newer, 'ana', true, agents);
    expect(withProjectAgent(once, newer, 'ana', true, agents).byProject.new).toEqual(['ana']);
  });
});
