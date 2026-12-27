import { describe, expect, it } from 'vitest';
import { messageTextBytes } from '../circleDirect';

describe('messageTextBytes', () => {
  it('counts as main does, including multi-byte characters and lone surrogates', () => {
    for (const text of ['', 'plain', 'é', '中文', '👍🏽', 'line\nbreak "quoted"', '\ud800', 'a\udc00b']) {
      expect(messageTextBytes(text)).toBe(Buffer.byteLength(text));
    }
  });
});
