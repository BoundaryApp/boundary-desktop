import os from 'node:os';
import { app } from 'electron';
import type { HostAccessLevel, HostAccessView } from '../../../shared/types/hostBridge';
import { APP_NAME } from '../../../shared/buildIdentity';
import { appFeatureFlags, isFeatureFlagOn } from '../../featureFlags';
import { broadcast } from '../windows';
import { getLocalStackPaths } from '../assistant/stackAccess';
import { getHostAccessLevel, setHostAccessLevel as storeHostAccessLevel } from './hostBridgeStore';
import { floorDenyPaths, standardHiddenGroups } from './hostRunPaths';
import { checkLinuxSandbox, linuxSandboxProblem } from './hostRunLinuxProbe';

/**
 * Settings → Computer access level for `host_run` (ADR 0077 phase 1). The feature flag
 * `BOUNDARY_HOST_RUN` gates the whole feature: while it is off the level is hidden and
 * `host_run` isn't listed, whatever level is stored. With the flag on, the level decides.
 */

const FLAG = 'BOUNDARY_HOST_RUN';

const listeners = new Set<() => void>();

/** The local stack's folders, or null on an SSH host, where `host_run` isn't offered. */
export function localStackPaths(): { root: string; dataRoot: string } | null {
  try {
    return getLocalStackPaths();
  } catch {
    return null;
  }
}

/** Whether `host_run` is listed: the feature flag is on and the level isn't Off. */
export function hostRunListed(flagOn: boolean, level: HostAccessLevel): boolean {
  return flagOn && level !== 'off';
}

export function isHostRunListed(): boolean {
  return hostRunListed(isFeatureFlagOn(FLAG), getHostAccessLevel());
}

/** macOS runs commands under Seatbelt, Linux under Landlock and seccomp. */
function hostRunPlatform(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'linux';
}

/** Why `host_run` refuses a call, or null when it may run. Names where the user turns it on. */
export function hostRunRefusal(state: {
  platform: NodeJS.Platform;
  flagOn: boolean;
  level: HostAccessLevel;
  localStack: boolean;
  /** Linux: why the sandbox can't be set up here, from the launch check. */
  sandboxProblem?: string | null;
}): string | null {
  if (!hostRunPlatform(state.platform)) return `host_run runs only on macOS and Linux in this version of ${APP_NAME}.`;
  if (!state.flagOn) {
    return `Commands on this computer are turned off in ${APP_NAME}. Don't retry; the user can turn them on in Settings → Feature flags, then Settings → Computer access.`;
  }
  if (state.level === 'off') {
    return `Commands on this computer are turned off in ${APP_NAME}. Don't retry; the user can turn them on in Settings → Computer access.`;
  }
  if (!state.localStack) return `host_run works only while the agent stack runs on this computer.`;
  if (state.platform === 'linux' && state.sandboxProblem) {
    return `Commands can't run on this computer: ${APP_NAME} sandboxes them with Landlock, and ${state.sandboxProblem}. Don't retry.`;
  }
  return null;
}

/**
 * Whether Boundary keeps originals and offers Undo (phase 2): macOS or Linux, the feature flag on and the level
 * Standard. Otherwise `write_file` records nothing and the ledger lists nothing, so nothing changes
 * with the flag off.
 */
export function hostChangesOn(state: { platform: NodeJS.Platform; flagOn: boolean; level: HostAccessLevel }): boolean {
  return hostRunPlatform(state.platform) && state.flagOn && state.level === 'standard';
}

export function hostChangesAvailable(): boolean {
  return hostChangesOn({ platform: process.platform, flagOn: isFeatureFlagOn(FLAG), level: getHostAccessLevel() });
}

export function currentHostRunRefusal(): string | null {
  return hostRunRefusal({
    platform: process.platform,
    flagOn: isFeatureFlagOn(FLAG),
    level: getHostAccessLevel(),
    localStack: localStackPaths() !== null,
    sandboxProblem: linuxSandboxProblem(),
  });
}

function tilde(entry: string, home: string): string {
  return entry === home || entry.startsWith(`${home}/`) ? `~${entry.slice(home.length)}` : entry;
}

/** What Settings → Computer access shows: the level and the folders `host_run` can't read. */
export function buildHostAccessView(state: {
  platform: NodeJS.Platform;
  flagOn: boolean;
  level: HostAccessLevel;
  home: string;
  userData: string;
  stack: { root: string; dataRoot: string } | null;
  sandboxProblem?: string | null;
}): HostAccessView {
  const floor = floorDenyPaths({
    userData: state.userData,
    stackRoot: state.stack?.root,
    stackData: state.stack?.dataRoot,
    home: state.home,
    platform: state.platform,
  });
  const refusal = hostRunRefusal({ ...state, localStack: state.stack !== null });
  const supported = hostRunPlatform(state.platform);
  return {
    available: supported && state.flagOn,
    level: state.level,
    unavailableReason: state.level === 'standard' && supported && state.flagOn ? refusal : null,
    hidden: [
      ...standardHiddenGroups(state.platform),
      { label: `${APP_NAME}’s own data and the agent stack’s settings`, paths: floor.map((entry) => tilde(entry, state.home)) },
    ],
  };
}

export function getHostAccessView(): HostAccessView {
  return buildHostAccessView({
    platform: process.platform,
    flagOn: isFeatureFlagOn(FLAG),
    level: getHostAccessLevel(),
    home: os.homedir(),
    userData: app.getPath('userData'),
    stack: localStackPaths(),
    sandboxProblem: linuxSandboxProblem(),
  });
}

function changed(): void {
  for (const listener of listeners) listener();
  broadcast('host-bridge:host-access-changed', getHostAccessView());
}

export function setHostAccessLevel(level: HostAccessLevel): HostAccessView {
  if (level !== getHostAccessLevel()) {
    storeHostAccessLevel(level);
    changed();
  }
  return getHostAccessView();
}

let flagsWatched = false;

/** Once per process: a feature flag change tells open windows, so the level appears or goes with the flag. */
export function watchHostAccessFlags(): void {
  if (flagsWatched) return;
  flagsWatched = true;
  appFeatureFlags().onChange(changed);
  // The Settings view and the refusal change once the Linux check finishes.
  if (process.platform === 'linux') checkLinuxSandbox(changed);
}

/** Calls `listener` after the level or any feature flag changes; returns the unsubscribe. */
export function onHostAccessChange(listener: () => void): () => void {
  watchHostAccessFlags();
  listeners.add(listener);
  return () => listeners.delete(listener);
}
