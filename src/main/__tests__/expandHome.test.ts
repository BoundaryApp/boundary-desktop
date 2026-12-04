import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { expandHome } from '../expandHome';

describe('expandHome', () => {
  it('gives the home folder for a bare ~', () => {
    expect(expandHome('~', '/Users/a')).toBe('/Users/a');
  });

  it('joins a ~/ path onto the home folder', () => {
    expect(expandHome('~/data/x', '/Users/a')).toBe('/Users/a/data/x');
  });

  it('returns other paths as they are', () => {
    expect(expandHome('/abs/path', '/Users/a')).toBe('/abs/path');
    expect(expandHome('./rel', '/Users/a')).toBe('./rel');
    expect(expandHome('~user/x', '/Users/a')).toBe('~user/x');
  });

  it('returns an empty string as is', () => {
    expect(expandHome('', '/Users/a')).toBe('');
  });

  it('uses os.homedir() by default', () => {
    expect(expandHome('~/x')).toBe(`${os.homedir()}/x`);
  });
});
