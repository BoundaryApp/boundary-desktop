import Store from 'electron-store';
import {
  FEATURE_FLAGS,
  flagDescription,
  isFeatureFlagName,
  type FeatureFlagName,
  type FeatureFlagsView,
} from '../shared/featureFlags';
import { isRecord } from '../shared/utils/isRecord';
import { THIS_HOST } from './thisHost';

export interface FeatureFlagStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export interface FeatureFlags {
  /**
   * Whether `name` is on: its environment variable when set (`1` is on), else the stored switch.
   * For a flag that needs a restart, the stored switch counts as it was at launch.
   */
  isOn(name: FeatureFlagName): boolean;
  set(name: FeatureFlagName, on: boolean): void;
  view(): FeatureFlagsView;
  /** Calls `listener` after each stored change; returns the unsubscribe. */
  onChange(listener: () => void): () => void;
}

const KEY = 'flags';

/**
 * Feature flags over `store`. The stored switches are read once and kept in memory, since this
 * process is their only writer; what they were at creation counts as launch for `restartNeeded`.
 */
export function createFeatureFlags(deps: {
  env: Record<string, string | undefined>;
  store: FeatureFlagStore;
}): FeatureFlags {
  const raw = deps.store.get(KEY);
  const stored: Partial<Record<FeatureFlagName, boolean>> = {};
  if (isRecord(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      if (isFeatureFlagName(name) && typeof value === 'boolean') stored[name] = value;
    }
  }
  const listeners = new Set<() => void>();

  const envValue = (name: FeatureFlagName): boolean | null => {
    const value = deps.env[name]?.trim();
    return value ? value === '1' : null;
  };
  const current = (name: FeatureFlagName): boolean => envValue(name) ?? stored[name] ?? false;
  const atLaunch = new Map<FeatureFlagName, boolean>(FEATURE_FLAGS.map((flag) => [flag.name, current(flag.name)]));
  const storedAtLaunch = { ...stored };
  const needsRestart = new Set<FeatureFlagName>(FEATURE_FLAGS.filter((flag) => flag.restart).map((flag) => flag.name));

  return {
    isOn: (name) => envValue(name) ?? (needsRestart.has(name) ? storedAtLaunch[name] : stored[name]) ?? false,
    set(name, on) {
      if ((stored[name] ?? false) === on) return;
      stored[name] = on;
      deps.store.set(KEY, { ...stored });
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // One listener's failure doesn't stop the others.
        }
      }
    },
    view() {
      const flags = FEATURE_FLAGS.map((flag) => ({
        ...flag,
        description: flagDescription(flag, THIS_HOST),
        on: current(flag.name),
        fromEnv: envValue(flag.name) !== null,
      }));
      return {
        flags,
        restartNeeded: flags.some((flag) => flag.restart && flag.on !== atLaunch.get(flag.name)),
      };
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

let shared: FeatureFlags | null = null;

/** This app's feature flags, stored in `feature-flags.json` and read from `process.env`. */
export function appFeatureFlags(): FeatureFlags {
  shared ??= createFeatureFlags({ env: process.env, store: new Store({ name: 'feature-flags' }) });
  return shared;
}

/** Whether the experimental feature `name` is on. Read it where the feature starts, not once at import. */
export function isFeatureFlagOn(name: FeatureFlagName): boolean {
  return appFeatureFlags().isOn(name);
}
