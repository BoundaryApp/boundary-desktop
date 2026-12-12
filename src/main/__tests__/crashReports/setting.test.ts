import { describe, expect, it } from 'vitest';
import { createCrashReportsSetting, type CrashReportsStore } from '../../crashReports/setting';

function memoryStore(initial?: unknown): CrashReportsStore & { value: unknown } {
  const store = {
    value: initial,
    get: () => store.value,
    set: (_key: 'crashReports', value: boolean) => {
      store.value = value;
    },
  };
  return store;
}

const make = (stored?: unknown, env: Record<string, string | undefined> = {}) =>
  createCrashReportsSetting({ env, store: memoryStore(stored) });

describe('createCrashReportsSetting', () => {
  it('is off when nothing is stored', () => {
    const setting = make();
    expect(setting.atLaunch).toBe(false);
    expect(setting.current()).toBe(false);
    expect(setting.fromEnv).toBe(false);
  });

  it('is on at launch when true is stored', () => {
    expect(make(true).atLaunch).toBe(true);
  });

  it('lets env 1 beat a stored false', () => {
    const setting = make(false, { BOUNDARY_CRASH_REPORTS: '1' });
    expect(setting.atLaunch).toBe(true);
    expect(setting.fromEnv).toBe(true);
  });

  it('lets env 0 beat a stored true', () => {
    const setting = make(true, { BOUNDARY_CRASH_REPORTS: '0' });
    expect(setting.atLaunch).toBe(false);
    expect(setting.current()).toBe(false);
    expect(setting.fromEnv).toBe(true);
  });

  it('falls back to the store when the env var is empty', () => {
    const setting = make(true, { BOUNDARY_CRASH_REPORTS: '' });
    expect(setting.atLaunch).toBe(true);
    expect(setting.fromEnv).toBe(false);
  });

  it('changes current but not atLaunch on set, and asks for a restart', () => {
    const store = memoryStore();
    const setting = createCrashReportsSetting({ env: {}, store });
    setting.set(true);
    expect(store.value).toBe(true);
    expect(setting.current()).toBe(true);
    expect(setting.atLaunch).toBe(false);
    expect(setting.restartNeeded()).toBe(true);
  });

  it('clears restartNeeded when set back to the launch value', () => {
    const setting = make(true);
    setting.set(false);
    setting.set(true);
    expect(setting.restartNeeded()).toBe(false);
  });

  it('keeps the env value as current after set', () => {
    const setting = make(false, { BOUNDARY_CRASH_REPORTS: '1' });
    setting.set(false);
    expect(setting.current()).toBe(true);
    expect(setting.restartNeeded()).toBe(false);
  });

  it('counts a non-boolean stored value as off', () => {
    expect(make('yes').atLaunch).toBe(false);
  });
});
