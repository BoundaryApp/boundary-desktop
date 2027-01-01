import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const flags = vi.hoisted(() => ({ on: true, listeners: new Set<() => void>() }));
const broadcast = vi.hoisted(() => vi.fn());
const fda = vi.hoisted(() => ({ value: 'missing' as 'granted' | 'missing', checks: 0 }));

vi.mock('electron', () => ({ app: { getPath: () => '/Users/me/Library/Application Support/Boundary' } }));
vi.mock('../../windows', () => ({ broadcast }));
vi.mock('../../assistant/stackAccess', () => ({
  getLocalStackPaths: () => ({ root: '/Users/me/stack', dataRoot: '/Users/me/stack/data' }),
}));
vi.mock('../fullDiskAccess', () => ({
  checkFullDiskAccess: () => {
    fda.checks += 1;
    return fda.value;
  },
}));
vi.mock('../../../featureFlags', () => ({
  isFeatureFlagOn: () => flags.on,
  appFeatureFlags: () => ({
    onChange: (listener: () => void) => {
      flags.listeners.add(listener);
      return () => flags.listeners.delete(listener);
    },
  }),
}));

import {
  buildHostAccessView,
  currentEffectiveHostLevel,
  effectiveHostLevel,
  getHostAccessView,
  hostChangesOn,
  hostRunListed,
  hostRunRefusal,
  isHostRunListed,
  onHostAccessChange,
  setHostAccessLevel,
} from '../hostAccess';
import { getHostAccessLevel, readHostAccessLevel } from '../hostBridgeStore';
import { hostRunDenyPathsFor } from '../hostChangeServices';

const base = {
  platform: 'darwin' as NodeJS.Platform,
  flagOn: true,
  level: 'standard' as 'standard' | 'full',
  fullDiskAccess: 'missing' as 'granted' | 'missing',
  home: '/Users/me',
  userData: '/Users/me/Library/Application Support/Boundary',
  stack: { root: '/Users/me/stack', dataRoot: '/Users/me/stack/data' },
};

beforeEach(() => {
  flags.on = true;
  fda.value = 'missing';
  setHostAccessLevel('off');
  broadcast.mockClear();
});

describe('host access level', () => {
  it('lists host_run only with the feature flag on and a level above Off', () => {
    expect(hostRunListed(true, 'standard')).toBe(true);
    expect(hostRunListed(true, 'off')).toBe(false);
    expect(hostRunListed(false, 'standard')).toBe(false);
  });

  it('starts at Off and stores a change', () => {
    expect(getHostAccessLevel()).toBe('off');
    expect(isHostRunListed()).toBe(false);
    expect(setHostAccessLevel('standard').level).toBe('standard');
    expect(getHostAccessLevel()).toBe('standard');
    expect(isHostRunListed()).toBe(true);
  });

  it('stores Full and reads an unknown stored value as Off', () => {
    expect(setHostAccessLevel('full').level).toBe('full');
    expect(getHostAccessLevel()).toBe('full');
    expect(isHostRunListed()).toBe(true);
    expect(readHostAccessLevel('full')).toBe('full');
    expect(readHostAccessLevel('standard')).toBe('standard');
    expect(readHostAccessLevel('everything')).toBe('off');
    expect(readHostAccessLevel(undefined)).toBe('off');
    expect(readHostAccessLevel(3)).toBe('off');
  });

  it('runs at the level in effect: Full needs the grant on this Mac', () => {
    setHostAccessLevel('full');
    expect(currentEffectiveHostLevel()).toBe(process.platform === 'darwin' ? 'standard' : 'full');
    fda.value = 'granted';
    expect(currentEffectiveHostLevel()).toBe('full');
  });

  it('tells listeners and windows about a level change, and not about a repeat', () => {
    const listener = vi.fn();
    const off = onHostAccessChange(listener);
    setHostAccessLevel('standard');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith('host-bridge:host-access-changed', expect.objectContaining({ level: 'standard' }));
    setHostAccessLevel('standard');
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });

  it('tells listeners when a feature flag changes', () => {
    const listener = vi.fn();
    const off = onHostAccessChange(listener);
    flags.on = false;
    for (const fire of flags.listeners) fire();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith('host-bridge:host-access-changed', expect.objectContaining({ available: false }));
    off();
  });
});

describe('hostRunRefusal', () => {
  const state = { platform: 'darwin' as NodeJS.Platform, flagOn: true, level: 'standard' as const, localStack: true };

  it('allows a call at Standard on a Mac with a local stack', () => {
    expect(hostRunRefusal(state)).toBeNull();
  });

  it('points to Computer access when the level is Off', () => {
    expect(hostRunRefusal({ ...state, level: 'off' })).toMatch(/Settings → Computer access\.$/);
  });

  it('points to Feature flags first when the feature flag is off', () => {
    expect(hostRunRefusal({ ...state, flagOn: false })).toMatch(/Settings → Feature flags, then Settings → Computer access/);
  });

  it('refuses off macOS and Linux and with the stack on another computer', () => {
    expect(hostRunRefusal({ ...state, platform: 'win32' })).toMatch(/only on macOS and Linux/);
    expect(hostRunRefusal({ ...state, platform: 'linux' })).toBeNull();
    expect(hostRunRefusal({ ...state, localStack: false })).toMatch(/agent stack runs on this computer/);
  });

  it('refuses on Linux when the launch check found no sandbox, and only there', () => {
    const why = 'Landlock is not available (Linux 5.13 or newer with Landlock turned on), errno 38';
    expect(hostRunRefusal({ ...state, platform: 'linux', sandboxProblem: why })).toBe(
      `Commands can't run on this computer: Boundary sandboxes them with Landlock, and ${why}. Don't retry.`
    );
    expect(hostRunRefusal({ ...state, platform: 'darwin', sandboxProblem: why })).toBeNull();
    // The flag and level come first, so the user is sent to the switch before the kernel.
    expect(hostRunRefusal({ ...state, platform: 'linux', level: 'off', sandboxProblem: why })).toMatch(/turned off/);
  });
});

describe('effectiveHostLevel', () => {
  it('runs Full on macOS only with Full Disk Access', () => {
    expect(effectiveHostLevel({ level: 'full', platform: 'darwin', fullDiskAccess: () => 'granted' })).toBe('full');
    expect(effectiveHostLevel({ level: 'full', platform: 'darwin', fullDiskAccess: () => 'missing' })).toBe('standard');
  });

  it('runs Full at once on Linux and checks no grant below Full', () => {
    const check = vi.fn(() => 'missing' as const);
    expect(effectiveHostLevel({ level: 'full', platform: 'linux', fullDiskAccess: check })).toBe('full');
    expect(effectiveHostLevel({ level: 'standard', platform: 'darwin', fullDiskAccess: check })).toBe('standard');
    expect(effectiveHostLevel({ level: 'off', platform: 'darwin', fullDiskAccess: check })).toBe('off');
    expect(check).not.toHaveBeenCalled();
  });
});

describe('hostChangesOn', () => {
  const state = { platform: 'darwin' as NodeJS.Platform, flagOn: true, level: 'standard' as const };

  it('keeps originals only on macOS or Linux with the feature flag on at Standard', () => {
    expect(hostChangesOn(state)).toBe(true);
    expect(hostChangesOn({ ...state, flagOn: false })).toBe(false);
    expect(hostChangesOn({ ...state, level: 'off' })).toBe(false);
    expect(hostChangesOn({ ...state, platform: 'linux' })).toBe(true);
    expect(hostChangesOn({ ...state, platform: 'win32' })).toBe(false);
  });

  it('keeps originals at Full too', () => {
    expect(hostChangesOn({ ...state, level: 'full' })).toBe(true);
  });
});

describe('buildHostAccessView', () => {
  it('lists the Standard groups and the floor with ~ for home', () => {
    const view = buildHostAccessView(base);
    expect(view.available).toBe(true);
    expect(view.unavailableReason).toBeNull();
    expect(view.hidden.map((group) => group.label)).toEqual([
      'Mail, Messages, contacts and calls',
      'Keychains and credentials',
      'Browser profiles',
      'Password managers',
      expect.stringMatching(/own data and the agent stack’s settings$/),
    ]);
    expect(view.hidden.flatMap((group) => group.paths).every((entry) => entry.startsWith('~/'))).toBe(true);
    expect(view.hidden.at(-1)?.paths).toEqual([
      '~/Library/Application Support/Boundary',
      '~/stack/.env',
      '~/stack/data',
      '~/.local/share/boundary/infra',
    ]);
  });

  it('lists the Linux groups and adds rootless Podman storage to the floor on Linux', () => {
    const view = buildHostAccessView({
      ...base,
      platform: 'linux',
      home: '/home/me',
      userData: '/home/me/.config/Boundary',
      stack: { root: '/home/me/stack', dataRoot: '/home/me/stack/data' },
    });
    expect(view.available).toBe(true);
    expect(view.hidden.flatMap((group) => group.paths)).toContain('~/.local/share/keyrings');
    expect(view.hidden.flatMap((group) => group.paths)).not.toContain('~/Library/Keychains');
    expect(view.hidden.at(-1)?.paths).toEqual([
      '~/.config/Boundary',
      '~/stack/.env',
      '~/stack/data',
      '~/.local/share/boundary/infra',
      '~/.local/share/containers',
    ]);
  });

  it.each(['darwin', 'linux'] as const)('hides the Boundary CLI’s cloud tokens on %s', (platform) => {
    const paths = buildHostAccessView({ ...base, platform }).hidden.flatMap((group) => group.paths);
    expect(paths).toContain('~/.config/boundary');
    expect(paths).toContain('~/.local/share/boundary');
  });

  it('says why Standard can’t run on a Linux system without the sandbox', () => {
    const view = buildHostAccessView({ ...base, platform: 'linux', sandboxProblem: 'python3 was not found; the agent stack needs it too' });
    expect(view.unavailableReason).toMatch(/Landlock, and python3 was not found/);
  });

  it('is unavailable without the feature flag or off macOS and Linux', () => {
    expect(buildHostAccessView({ ...base, flagOn: false }).available).toBe(false);
    expect(buildHostAccessView({ ...base, platform: 'win32' }).available).toBe(false);
  });

  it('lists the floor only at Full with Full Disk Access', () => {
    const view = buildHostAccessView({ ...base, level: 'full', fullDiskAccess: 'granted' });
    expect(view).toMatchObject({ level: 'full', effective: 'full', fullDiskAccess: 'granted' });
    expect(view.hidden).toHaveLength(1);
    expect(view.hidden[0].label).toMatch(/own data and the agent stack’s settings$/);
  });

  it('keeps the Standard groups at Full without Full Disk Access', () => {
    const view = buildHostAccessView({ ...base, level: 'full', fullDiskAccess: 'missing' });
    expect(view).toMatchObject({ level: 'full', effective: 'standard', fullDiskAccess: 'missing' });
    expect(view.hidden).toHaveLength(5);
  });

  it('reports the grant as unchecked below Full on macOS, and as missing at Full when none was given', () => {
    expect(buildHostAccessView(base)).toMatchObject({ effective: 'standard', fullDiskAccess: 'unchecked' });
    expect(buildHostAccessView({ ...base, level: 'off' })).toMatchObject({ fullDiskAccess: 'unchecked' });
    const { fullDiskAccess: _omitted, ...noGrant } = base;
    expect(buildHostAccessView({ ...noGrant, level: 'full' })).toMatchObject({ effective: 'standard', fullDiskAccess: 'missing' });
  });

  it('applies Full at once on Linux, with no grant to report', () => {
    const view = buildHostAccessView({
      ...base,
      level: 'full',
      platform: 'linux',
      home: '/home/me',
      userData: '/home/me/.config/Boundary',
      stack: { root: '/home/me/stack', dataRoot: '/home/me/stack/data' },
    });
    expect(view).toMatchObject({ effective: 'full', fullDiskAccess: null });
    expect(view.hidden.map((group) => group.paths)).toEqual([
      ['~/.config/Boundary', '~/stack/.env', '~/stack/data', '~/.local/share/boundary/infra', '~/.local/share/containers'],
    ]);
  });

  it('says why Full can’t run with the stack on another computer', () => {
    expect(buildHostAccessView({ ...base, level: 'full', stack: null }).unavailableReason).toMatch(/agent stack runs on this computer/);
  });

  it('says why Standard can’t run with the stack on another computer', () => {
    expect(buildHostAccessView({ ...base, stack: null }).unavailableReason).toMatch(/agent stack runs on this computer/);
    expect(buildHostAccessView({ ...base, stack: null, level: 'off' }).unavailableReason).toBeNull();
  });
});

describe('hostRunDenyPathsFor', () => {
  it('denies the shared infrastructure data at Full access', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const paths = hostRunDenyPathsFor({ effective: 'full', home: '/home/me', userData: '/data', stack: null, platform });
      expect(paths).toContain('/home/me/.local/share/boundary/infra');
      expect(paths).not.toContain('/home/me/.local/share/boundary');
    }
  });
});

describe('host_run’s name in Hermes', () => {
  it('matches the bridge’s server key, as the transcript label expects', async () => {
    const { HERMES_BRIDGE_SERVER_KEY } = await import('../hermesProvision');
    const { HOST_RUN_HERMES_NAME } = await import('../../../../shared/hostRunLabel');
    expect(HOST_RUN_HERMES_NAME).toBe(`mcp__${HERMES_BRIDGE_SERVER_KEY}__host_run`);
  });
});

describe('getHostAccessView on macOS', () => {
  const realPlatform = process.platform;
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    fda.checks = 0;
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform });
  });

  it('checks the grant only while the stored level is Full', () => {
    setHostAccessLevel('standard');
    fda.checks = 0;
    expect(getHostAccessView()).toMatchObject({ level: 'standard', fullDiskAccess: 'unchecked' });
    expect(fda.checks).toBe(0);
    setHostAccessLevel('full');
    fda.checks = 0;
    expect(getHostAccessView()).toMatchObject({ level: 'full', effective: 'standard', fullDiskAccess: 'missing' });
    expect(fda.checks).toBe(1);
  });

  it('tells every window when the grant changes, and not when it reads the same view again', () => {
    setHostAccessLevel('full');
    broadcast.mockClear();
    getHostAccessView();
    expect(broadcast).not.toHaveBeenCalled();
    fda.value = 'granted';
    const view = getHostAccessView();
    expect(view).toMatchObject({ effective: 'full', fullDiskAccess: 'granted' });
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith('host-bridge:host-access-changed', view);
    getHostAccessView();
    expect(broadcast).toHaveBeenCalledTimes(1);
    fda.value = 'missing';
    getHostAccessView();
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenLastCalledWith('host-bridge:host-access-changed', expect.objectContaining({ effective: 'standard' }));
  });

  it('broadcasts a level change once', () => {
    setHostAccessLevel('standard');
    broadcast.mockClear();
    setHostAccessLevel('full');
    expect(broadcast).toHaveBeenCalledTimes(1);
  });
});
