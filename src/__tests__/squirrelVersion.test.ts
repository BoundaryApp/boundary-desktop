import { describe, expect, it } from 'vitest';
import { SQUIRREL_PRERELEASE_DIGITS, squirrelVersion } from '../../build/squirrelVersion';

/**
 * electron-winstaller 5.4.0's `convertVersion`, which names the nupkg when it's given no padded
 * version. Copied because electron-winstaller is only a dependency of Forge's Squirrel maker.
 */
function convertVersion(version: string): string {
  const parts = version.split('+')[0].split('-');
  const mainVersion = parts.shift();
  return parts.length > 0 ? [mainVersion, parts.join('-').replace(/\./g, '')].join('-') : mainVersion!;
}

/**
 * Squirrel.Windows' order, from NuGet.Core's SemanticVersion that it parses package names with:
 * the numeric version first, then a version without a prerelease tag above one with, then the
 * prerelease tags compared as text, ignoring case (StringComparer.OrdinalIgnoreCase).
 */
function squirrelCompare(a: string, b: string): number {
  const parse = (version: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([a-z][0-9a-z-]*))?$/i.exec(version);
    if (!match) throw new Error(`NuGet can't parse ${version}`);
    return { numbers: match.slice(1, 4).map(Number), special: match[4] ?? '' };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i++) {
    if (left.numbers[i] !== right.numbers[i]) return left.numbers[i] - right.numbers[i];
  }
  if (!left.special || !right.special) return Number(!left.special) - Number(!right.special);
  const x = left.special.toUpperCase();
  const y = right.special.toUpperCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

describe('squirrelVersion', () => {
  it('pads numeric prerelease identifiers and drops the dots', () => {
    expect(squirrelVersion('0.0.2-beta.1')).toBe('0.0.2-beta001');
    expect(squirrelVersion('0.0.2-beta.9')).toBe('0.0.2-beta009');
    expect(squirrelVersion('0.0.2-beta.10')).toBe('0.0.2-beta010');
    expect(squirrelVersion('0.0.2-beta.999')).toBe('0.0.2-beta999');
    expect(squirrelVersion('1.2.3-rc.4.5')).toBe('1.2.3-rc004005');
  });

  it('leaves a release version and non-numeric identifiers alone', () => {
    expect(squirrelVersion('0.0.2')).toBe('0.0.2');
    expect(squirrelVersion('0.0.2-beta')).toBe('0.0.2-beta');
    expect(squirrelVersion('0.0.2-beta.x7')).toBe('0.0.2-betax7');
  });

  it('drops build metadata as electron-winstaller does', () => {
    expect(squirrelVersion('0.0.2-beta.3+abc.1')).toBe('0.0.2-beta003');
    expect(squirrelVersion('0.0.2+abc')).toBe('0.0.2');
  });

  it('refuses a number wider than the padding', () => {
    expect(() => squirrelVersion('0.0.2-beta.1000')).toThrow(/1000/);
    expect(SQUIRREL_PRERELEASE_DIGITS).toBe(3);
  });

  it('survives electron-winstaller converting it again', () => {
    for (const version of ['0.0.2-beta.9', '0.0.2-beta.10', '0.0.2', '1.2.3-rc.4.5']) {
      expect(convertVersion(squirrelVersion(version))).toBe(squirrelVersion(version));
    }
  });

  it('shows the problem it fixes: electron-winstaller alone orders beta.10 before beta.9', () => {
    expect(squirrelCompare(convertVersion('0.0.2-beta.10'), convertVersion('0.0.2-beta.9'))).toBeLessThan(0);
  });

  it('orders every build of a version line the way semver does', () => {
    for (let n = 1; n < 999; n++) {
      const older = squirrelVersion(`0.0.2-beta.${n}`);
      const newer = squirrelVersion(`0.0.2-beta.${n + 1}`);
      expect(squirrelCompare(newer, older), `${newer} after ${older}`).toBeGreaterThan(0);
    }
  });

  it('updates an unpadded build of the previous version to the first padded one', () => {
    // A build named by electron-winstaller alone, before padding.
    const installed = convertVersion('0.0.1-beta.20');
    expect(installed).toBe('0.0.1-beta20');
    expect(squirrelCompare(squirrelVersion('0.0.2-beta.1'), installed)).toBeGreaterThan(0);
    expect(squirrelCompare(squirrelVersion('0.0.2-beta.10'), installed)).toBeGreaterThan(0);
  });

  it('orders the release above its prereleases and the next line above both', () => {
    expect(squirrelCompare(squirrelVersion('0.0.2'), squirrelVersion('0.0.2-beta.999'))).toBeGreaterThan(0);
    expect(squirrelCompare(squirrelVersion('0.0.3-beta.1'), squirrelVersion('0.0.2'))).toBeGreaterThan(0);
  });
});
