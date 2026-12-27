import { describe, expect, it, vi } from 'vitest';
import { FEATURE_FLAGS, flagDescription } from '../../shared/featureFlags';
import { createFeatureFlags, type FeatureFlagStore } from '../featureFlags';
import { THIS_HOST } from '../thisHost';

function memoryStore(initial: Record<string, unknown> = {}): FeatureFlagStore & { data: Record<string, unknown> } {
  const data = { ...initial };
  return {
    data,
    get: (key) => data[key],
    set: (key, value) => {
      data[key] = value;
    },
  };
}

const NAME = 'BOUNDARY_STACK_CALLBACKS';

describe('feature flags', () => {
  it('is off by default', () => {
    const flags = createFeatureFlags({ env: {}, store: memoryStore() });
    expect(flags.isOn(NAME)).toBe(false);
    expect(flags.view().flags.find((f) => f.name === NAME)).toMatchObject({ on: false, fromEnv: false });
  });

  it('reads the stored switch', () => {
    const flags = createFeatureFlags({ env: {}, store: memoryStore({ flags: { [NAME]: true } }) });
    expect(flags.isOn(NAME)).toBe(true);
  });

  it('lets the environment variable win over the stored switch', () => {
    const on = createFeatureFlags({ env: { [NAME]: ' 1 ' }, store: memoryStore({ flags: { [NAME]: false } }) });
    expect(on.isOn(NAME)).toBe(true);
    const off = createFeatureFlags({ env: { [NAME]: '0' }, store: memoryStore({ flags: { [NAME]: true } }) });
    expect(off.isOn(NAME)).toBe(false);
    expect(off.view().flags[0]).toMatchObject({ on: false, fromEnv: true });
  });

  it('treats an empty environment variable as unset', () => {
    const flags = createFeatureFlags({ env: { [NAME]: '' }, store: memoryStore({ flags: { [NAME]: true } }) });
    expect(flags.isOn(NAME)).toBe(true);
  });

  it('stores a change, shows it, and keeps a restart flag’s launch value until a restart', () => {
    const store = memoryStore();
    const flags = createFeatureFlags({ env: {}, store });
    flags.set(NAME, true);
    expect(store.data.flags).toEqual({ [NAME]: true });
    expect(flags.view().flags[0].on).toBe(true);
    expect(flags.isOn(NAME)).toBe(false);
    expect(createFeatureFlags({ env: {}, store }).isOn(NAME)).toBe(true);
  });

  it('ignores stored values that are not booleans or not flags', () => {
    const flags = createFeatureFlags({ env: {}, store: memoryStore({ flags: { [NAME]: 'yes', OTHER: true } }) });
    expect(flags.isOn(NAME)).toBe(false);
  });

  it('needs a restart only while a restart flag differs from launch', () => {
    const flags = createFeatureFlags({ env: {}, store: memoryStore() });
    expect(flags.view().restartNeeded).toBe(false);
    flags.set(NAME, true);
    expect(flags.view().restartNeeded).toBe(true);
    flags.set(NAME, false);
    expect(flags.view().restartNeeded).toBe(false);
  });

  it('needs no restart when the environment variable decides the flag', () => {
    const flags = createFeatureFlags({ env: { [NAME]: '1' }, store: memoryStore() });
    flags.set(NAME, false);
    expect(flags.view().restartNeeded).toBe(false);
  });

  it('tells listeners about a change, and not about a repeat', () => {
    const flags = createFeatureFlags({ env: {}, store: memoryStore() });
    const listener = vi.fn();
    const off = flags.onChange(listener);
    flags.set(NAME, true);
    flags.set(NAME, true);
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    flags.set(NAME, false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('names the computer in a description', () => {
    const flag = FEATURE_FLAGS.find((f) => f.name === 'BOUNDARY_HOST_RUN');
    if (!flag) throw new Error('missing flag');
    expect(flagDescription(flag, 'this Mac')).toMatch(/^Adds Commands on this Mac to Settings/);
    expect(flagDescription(flag, 'this computer')).toMatch(/^Adds Commands on this computer to Settings/);
    const shown = createFeatureFlags({ env: {}, store: memoryStore() }).view().flags.find((f) => f.name === flag.name);
    expect(shown?.description).toBe(flagDescription(flag, THIS_HOST));
  });
});
