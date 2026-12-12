import { beforeEach, describe, expect, it, vi } from 'vitest';

const flags = vi.hoisted(() => ({ on: true, listeners: new Set<() => void>() }));
const broadcast = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({ app: { getPath: () => '/Users/me/Library/Application Support/Boundary' } }));
vi.mock('../../windows', () => ({ broadcast }));
vi.mock('../../assistant/stackAccess', () => ({
  getLocalStackPaths: () => ({ root: '/Users/me/stack', dataRoot: '/Users/me/stack/data' }),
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
  hostChangesOn,
  hostRunListed,
  hostRunRefusal,
  isHostRunListed,
  onHostAccessChange,
  setHostAccessLevel,
} from '../hostAccess';
import { getHostAccessLevel } from '../hostBridgeStore';

const base = {
  platform: 'darwin' as NodeJS.Platform,
  flagOn: true,
  level: 'standard' as const,
  home: '/Users/me',
  userData: '/Users/me/Library/Application Support/Boundary',
  stack: { root: '/Users/me/stack', dataRoot: '/Users/me/stack/data' },
};

beforeEach(() => {
  flags.on = true;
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

describe('hostChangesOn', () => {
  const state = { platform: 'darwin' as NodeJS.Platform, flagOn: true, level: 'standard' as const };

  it('keeps originals only on macOS or Linux with the feature flag on at Standard', () => {
    expect(hostChangesOn(state)).toBe(true);
    expect(hostChangesOn({ ...state, flagOn: false })).toBe(false);
    expect(hostChangesOn({ ...state, level: 'off' })).toBe(false);
    expect(hostChangesOn({ ...state, platform: 'linux' })).toBe(true);
    expect(hostChangesOn({ ...state, platform: 'win32' })).toBe(false);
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
    expect(view.hidden.at(-1)?.paths).toEqual(['~/Library/Application Support/Boundary', '~/stack/.env', '~/stack/data']);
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
    expect(view.hidden.at(-1)?.paths).toEqual(['~/.config/Boundary', '~/stack/.env', '~/stack/data', '~/.local/share/containers']);
  });

  it('says why Standard can’t run on a Linux system without the sandbox', () => {
    const view = buildHostAccessView({ ...base, platform: 'linux', sandboxProblem: 'python3 was not found; the agent stack needs it too' });
    expect(view.unavailableReason).toMatch(/Landlock, and python3 was not found/);
  });

  it('is unavailable without the feature flag or off macOS and Linux', () => {
    expect(buildHostAccessView({ ...base, flagOn: false }).available).toBe(false);
    expect(buildHostAccessView({ ...base, platform: 'win32' }).available).toBe(false);
  });

  it('says why Standard can’t run with the stack on another computer', () => {
    expect(buildHostAccessView({ ...base, stack: null }).unavailableReason).toMatch(/agent stack runs on this computer/);
    expect(buildHostAccessView({ ...base, stack: null, level: 'off' }).unavailableReason).toBeNull();
  });
});

describe('host_run’s name in Hermes', () => {
  it('matches the bridge’s server key, as the transcript label expects', async () => {
    const { HERMES_BRIDGE_SERVER_KEY } = await import('../hermesProvision');
    const { HOST_RUN_HERMES_NAME } = await import('../../../../shared/hostRunLabel');
    expect(HOST_RUN_HERMES_NAME).toBe(`mcp__${HERMES_BRIDGE_SERVER_KEY}__host_run`);
  });
});
