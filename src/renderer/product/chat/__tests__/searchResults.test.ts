import { describe, expect, it } from 'vitest';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../../shared/types/hermesAgentTypes';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import { matchAgents, matchConversations, matchGoTo, scopeOrder, splitMatch } from '../searchResults';

const project = (id: string) => ({ id, name: id }) as HermesProjectRecord;
const agent = (slug: string, builtIn = false) =>
  ({ slug, displayName: slug.toUpperCase(), handle: slug, role: 'Writer', builtIn, createdAt: '' }) as AgentProfile;
const thread = (over: Partial<HermesChatThreadSummary>): HermesChatThreadSummary => ({
  id: 't',
  title: 'Pricing page',
  kind: 'hermes',
  projectId: null,
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

describe('search results (ADR 0084 §8)', () => {
  it('lists the scope shown first, then Home, then the other projects', () => {
    expect(scopeOrder([project('a'), project('b')], 'b')).toEqual(['b', null, 'a']);
    expect(scopeOrder([project('a')], null)).toEqual([null, 'a']);
    // A scope that no longer exists isn't listed.
    expect(scopeOrder([project('a')], 'gone')).toEqual([null, 'a']);
  });

  it('matches filed conversations by title, newest first, and leaves DMs to their agent', () => {
    const found = matchConversations(
      [
        thread({ id: 'old', updatedAt: '2026-11-01T00:00:00.000Z' }),
        thread({ id: 'new' }),
        thread({ id: 'dm', kind: 'dm', agentSlug: 'pricing' }),
        thread({ id: 'failed', failed: true }),
        thread({ id: 'room', kind: 'channel', channelSlug: 'pricing-team', title: '' }),
        thread({ id: 'other', title: 'Trip' }),
      ],
      [],
      'PRICING'
    );
    expect(found.map((t) => t.id)).toEqual(['new', 'room', 'old']);
    expect(matchConversations([thread({})], [], '  ')).toEqual([]);
  });

  it('matches agents other than the built-in one by name, handle or role', () => {
    const agents = [agent('assistant', true), agent('ana'), agent('theo')];
    expect(matchAgents(agents, 'an').map((a) => a.slug)).toEqual(['ana']);
    expect(matchAgents(agents, 'writer').map((a) => a.slug)).toEqual(['ana', 'theo']);
  });

  it('offers every Go to page with no query, and those named by one', () => {
    expect(matchGoTo('', ['all-chats', 'mentions'])).toEqual(['all-chats', 'mentions']);
    expect(matchGoTo('task', ['all-chats', 'mentions', 'tasks'])).toEqual(['tasks']);
    expect(matchGoTo('task', ['all-chats', 'mentions'])).toEqual([]);
  });

  it('splits a title around the first match, whatever its case', () => {
    expect(splitMatch('Competitor Pricing', 'pricing')).toEqual(['Competitor ', 'Pricing', '']);
    expect(splitMatch('Trip', 'x')).toBeNull();
  });
});
