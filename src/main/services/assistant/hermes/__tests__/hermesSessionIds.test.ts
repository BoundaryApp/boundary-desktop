import { describe, expect, it, vi } from 'vitest';

// The gateway links runtime ids to stored ids as it creates and resumes sessions.
const links = new Map<string, string>([['8635e72f', '20261212_130051_06fcf1']]);
let connected = true;
vi.mock('../hermesGatewaySession', () => ({
  getHermesGatewaySession: () => {
    if (!connected) throw new Error('not connected');
    return {
      storedSessionId: (id: string) => links.get(id) ?? id,
      runtimeSessionId: (stored: string) => [...links].find(([, s]) => s === stored)?.[0] ?? null,
    };
  },
}));
vi.mock('../hermesAgentStore', () => ({ getAgentThreadMaps: () => ({}), getSessionAgentSlug: (): null => null }));

import { chatIdsFor, sameChatId, screenIdsFor } from '../hermesSessionIds';

describe('screenIdsFor', () => {
  it('adds the runtime id the chat screen shows to a stored id, which chatIdsFor leaves out', () => {
    expect(chatIdsFor('20261212_130051_06fcf1')).toEqual(['20261212_130051_06fcf1']);
    expect(screenIdsFor('20261212_130051_06fcf1')).toEqual(['20261212_130051_06fcf1', '8635e72f']);
  });

  it('adds the stored id to a runtime id', () => {
    expect(screenIdsFor('8635e72f')).toEqual(['8635e72f', '20261212_130051_06fcf1']);
  });

  it('answers the id alone for a chat the gateway hasn’t opened, or with no gateway', () => {
    expect(screenIdsFor('20261201_000000_aaaaaa')).toEqual(['20261201_000000_aaaaaa']);
    connected = false;
    expect(screenIdsFor('20261212_130051_06fcf1')).toEqual(['20261212_130051_06fcf1']);
    connected = true;
  });
});

describe('sameChatId', () => {
  it('matches a runtime id with its stored id, either way round', () => {
    expect(sameChatId('8635e72f', '20261212_130051_06fcf1')).toBe(true);
    expect(sameChatId('20261212_130051_06fcf1', '8635e72f')).toBe(true);
  });

  it('matches equal ids even with no gateway, and nothing else', () => {
    connected = false;
    expect(sameChatId('8635e72f', '8635e72f')).toBe(true);
    expect(sameChatId('8635e72f', '20261212_130051_06fcf1')).toBe(false);
    connected = true;
    expect(sameChatId('8635e72f', '20261201_000000_aaaaaa')).toBe(false);
    expect(sameChatId('', '')).toBe(false);
  });
});
