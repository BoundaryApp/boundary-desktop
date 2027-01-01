import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const level = vi.hoisted(() => ({ current: vi.fn<() => 'off' | 'standard' | 'full'>() }));

// The real home folder is never resolved: the Standard list names private stores.
vi.mock('node:os', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => '/Users/me';
  return { ...real, homedir, default: { ...real, homedir } };
});
vi.mock('electron', () => ({ app: { getPath: () => '/Users/me/Library/Application Support/Boundary' } }));
vi.mock('../../windows', () => ({ broadcast: vi.fn() }));
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
vi.mock('../hostAccess', () => ({
  localStackPaths: () => ({ root: '/Users/me/stack', dataRoot: '/Users/me/stack/data' }),
  currentEffectiveHostLevel: () => level.current(),
}));

import { hostRunDenyPaths, hostRunDenyPathsAt, hostRunDenyPathsFor } from '../hostChangeServices';

const state = {
  home: '/Users/me',
  userData: '/Users/me/Library/Application Support/Boundary',
  stack: { root: '/Users/me/stack', dataRoot: '/Users/me/stack/data' },
  platform: 'darwin' as NodeJS.Platform,
};

beforeEach(() => {
  level.current.mockReset();
});

describe('hostRunDenyPathsFor', () => {
  it('denies the Standard list and the floor at Standard', () => {
    const paths = hostRunDenyPathsFor({ ...state, effective: 'standard' });
    expect(paths).toContain('/Users/me/Library/Safari');
    expect(paths).toContain(state.userData);
  });

  it('denies only the floor at Full', () => {
    const paths = hostRunDenyPathsFor({ ...state, effective: 'full' });
    expect(paths).toEqual([state.userData, '/Users/me/stack/.env', '/Users/me/stack/data', '/Users/me/.local/share/boundary/infra']);
    expect(paths).not.toContain('/Users/me/Library/Safari');
  });

  it('keeps rootless Podman storage denied at Full on Linux', () => {
    const paths = hostRunDenyPathsFor({ ...state, platform: 'linux', home: '/home/me', effective: 'full' });
    expect(paths).toContain('/home/me/.local/share/containers');
    expect(paths).not.toContain('/home/me/.ssh');
  });
});

describe('hostRunDenyPaths', () => {
  // The Standard list differs by platform, and Safari's folder is only on the Mac one.
  const realPlatform = process.platform;
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  });

  it('checks the level in effect on every call, so a revoked grant counts on the next one', () => {
    const safari = '/Users/me/Library/Safari';
    level.current.mockReturnValueOnce('full').mockReturnValueOnce('standard');
    expect(hostRunDenyPaths()).not.toContain(safari);
    expect(hostRunDenyPaths()).toContain(safari);
    expect(level.current).toHaveBeenCalledTimes(2);
  });

  it('builds the list for a given level without checking the grant', () => {
    expect(hostRunDenyPathsAt('full')).not.toContain('/Users/me/Library/Safari');
    expect(hostRunDenyPathsAt('standard')).toContain('/Users/me/Library/Safari');
    expect(level.current).not.toHaveBeenCalled();
  });
});
