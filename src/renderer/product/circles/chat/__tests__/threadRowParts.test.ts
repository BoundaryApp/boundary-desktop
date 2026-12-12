import { describe, expect, it } from 'vitest';
import { GROUP_MS, isGrouped } from '../threadParts';

const at = Date.UTC(2026, 10, 28, 12);
const row = (author: string, when: number, agent?: string) => ({ author, at: when, ...(agent ? { agent } : {}) });

describe('isGrouped', () => {
  it('groups one person’s messages that are close together', () => {
    expect(isGrouped(row('maya', at), row('maya', at + GROUP_MS - 1))).toBe(true);
  });

  it('starts a new who-line for another author, a long gap, or no message before', () => {
    expect(isGrouped(row('maya', at), row('sam', at + 1000))).toBe(false);
    expect(isGrouped(row('maya', at), row('maya', at + GROUP_MS))).toBe(false);
    expect(isGrouped(null, row('maya', at))).toBe(false);
  });

  it('starts a new who-line across midnight', () => {
    const late = new Date(2026, 10, 28, 23, 59).getTime();
    const early = new Date(2026, 10, 29, 0, 1).getTime();
    expect(isGrouped(row('maya', late), row('maya', early))).toBe(false);
  });

  it('keeps an agent’s message apart from its owner’s', () => {
    expect(isGrouped(row('maya', at), row('maya', at + 1000, 'hob'))).toBe(false);
  });
});
