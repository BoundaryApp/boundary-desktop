import { describe, expect, it } from 'vitest';
import { compareMajorMinor, versionAtLeast } from '../versions';

describe('versionAtLeast', () => {
  it.each([
    ['25.0.0', true],
    ['v27.5.1-desktop.1', true],
    ['25.0', true],
    ['24.0.7', false],
    ['20.10.24+dfsg1', false],
    ['dev', true],
  ])('%s against 25.0.0 is %s', (version, expected) => {
    expect(versionAtLeast(version, '25.0.0')).toBe(expected);
  });
});

describe('compareMajorMinor', () => {
  it('ignores the patch and compares numbers, not text', () => {
    expect(compareMajorMinor('6.2.0', '6.2.9')).toBe(0);
    expect(compareMajorMinor('6.0.1', '6.2.1')).toBeLessThan(0);
    expect(compareMajorMinor('6.10.0', '6.9.0')).toBeGreaterThan(0);
    expect(compareMajorMinor('5.9.0', '6.0.0')).toBeLessThan(0);
  });

  it('throws on something that is not a version', () => {
    expect(() => compareMajorMinor('', '6.2.1')).toThrow('Not a version');
  });
});
