import { describe, expect, it } from 'vitest';
import {
  type AgentThreadMaps,
  agentThreadFor,
  agentThreadId,
  listAgentThreads,
  withAgentThread,
} from '../agentThreads';

// Quiet start decision 9: one thread per agent per scope.
const maps: AgentThreadMaps = {
  standingDmByAgent: { ada: 's-ada-home', ben: null },
  projectThreadsByAgent: { ada: { site: 's-ada-site', tax: null }, ben: { site: 's-ben-site' } },
};

describe('agent thread maps', () => {
  it('finds an agent’s thread for Home and for a project, and none where it has none', () => {
    expect(agentThreadId(maps, 'ada', null)).toBe('s-ada-home');
    expect(agentThreadId(maps, 'ada', 'site')).toBe('s-ada-site');
    expect(agentThreadId(maps, 'ada', 'tax')).toBeNull();
    expect(agentThreadId(maps, 'ben', null)).toBeNull();
    expect(agentThreadId(maps, 'cleo', 'site')).toBeNull();
  });

  it('reads a store from before project threads as Home threads only', () => {
    const before: AgentThreadMaps = { standingDmByAgent: { ada: 's-ada-home' } };
    expect(agentThreadId(before, 'ada', null)).toBe('s-ada-home');
    expect(agentThreadId(before, 'ada', 'site')).toBeNull();
    expect(listAgentThreads(before)).toEqual([{ agentSlug: 'ada', scope: null, id: 's-ada-home' }]);
  });

  it('lists every thread, Home first, skipping empty entries', () => {
    expect(listAgentThreads(maps)).toEqual([
      { agentSlug: 'ada', scope: null, id: 's-ada-home' },
      { agentSlug: 'ada', scope: 'site', id: 's-ada-site' },
      { agentSlug: 'ben', scope: 'site', id: 's-ben-site' },
    ]);
  });

  it('says which agent and scope a session is the thread for, by any id the caller matches', () => {
    expect(agentThreadFor(maps, 's-ada-site')).toEqual({ agentSlug: 'ada', scope: 'site' });
    expect(agentThreadFor(maps, 's-ada-home')).toEqual({ agentSlug: 'ada', scope: null });
    expect(agentThreadFor(maps, 's-other')).toBeNull();
    expect(agentThreadFor(maps, null)).toBeNull();
    const runtime = (a: string, b: string) => a.replace('runtime-', 's-') === b.replace('runtime-', 's-');
    expect(agentThreadFor(maps, 'runtime-ben-site', runtime)).toEqual({ agentSlug: 'ben', scope: 'site' });
  });

  it('sets and clears a thread in one scope without touching the others or the input', () => {
    const next = withAgentThread(maps, 'ada', 'tax', 's-ada-tax');
    expect(next.projectThreadsByAgent.ada).toEqual({ site: 's-ada-site', tax: 's-ada-tax' });
    expect(next.standingDmByAgent).toEqual(maps.standingDmByAgent);
    expect(maps.projectThreadsByAgent?.ada?.tax).toBeNull();

    const cleared = withAgentThread(next, 'ada', 'site', null);
    expect(cleared.projectThreadsByAgent.ada).toEqual({ tax: 's-ada-tax' });
    const home = withAgentThread(cleared, 'ben', null, 's-ben-home');
    expect(home.standingDmByAgent).toEqual({ ada: 's-ada-home', ben: 's-ben-home' });
    expect(home.projectThreadsByAgent).toEqual(cleared.projectThreadsByAgent);
  });
});
