import { describe, expect, it } from 'vitest';
import { repliesToMe } from '../circleReplies';

describe('repliesToMe', () => {
  const ME = 'a'.repeat(64);
  const OTHER = 'b'.repeat(64);
  const ref = (author: string) => ({ author, id: 'c'.repeat(16) });

  it('is true for someone else’s reply to me', () => {
    expect(repliesToMe({ author: OTHER, reply: ref(ME) }, ME)).toBe(true);
  });

  it('is false for my own reply, a reply to someone else, or no reply', () => {
    expect(repliesToMe({ author: ME, reply: ref(ME) }, ME)).toBe(false);
    expect(repliesToMe({ author: OTHER, reply: ref(OTHER) }, ME)).toBe(false);
    expect(repliesToMe({ author: OTHER, reply: null }, ME)).toBe(false);
  });
});
