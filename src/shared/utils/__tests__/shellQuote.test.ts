import { describe, expect, it } from 'vitest';
import { shellQuote, singleQuote } from '../shellQuote';

describe('singleQuote', () => {
  it('always quotes, and escapes a single quote', () => {
    expect(singleQuote('plain')).toBe("'plain'");
    expect(singleQuote('')).toBe("''");
    expect(singleQuote("it's $HOME `x` \"y\"")).toBe(`'it'\\''s $HOME \`x\` "y"'`);
  });
});

describe('shellQuote', () => {
  it('leaves safe words bare', () => {
    expect(shellQuote('scripts/env.sh')).toBe('scripts/env.sh');
    expect(shellQuote('A_b-1.2/:=@%+,')).toBe('A_b-1.2/:=@%+,');
  });

  it('quotes words a shell would split or expand', () => {
    expect(shellQuote("it's $HOME")).toBe(`'it'\\''s $HOME'`);
    expect(shellQuote('~/x')).toBe("'~/x'");
    expect(shellQuote('')).toBe("''");
  });
});
