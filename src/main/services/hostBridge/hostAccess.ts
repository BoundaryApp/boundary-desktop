import os from 'node:os';
import { app } from 'electron';
import type { FullDiskAccess, HostAccessLevel, HostAccessView } from '../../../shared/types/hostBridge';
import { APP_NAME } from '../../../shared/buildIdentity';
import { appFeatureFlags, isFeatureFlagOn } from '../../featureFlags';
import { broadcast } from '../windows';
import { getLocalStackPaths } from '../assistant/stackAccess';
import { getHostAccessLevel, setHostAccessLevel as storeHostAccessLevel } from './hostBridgeStore';
import { floorDenyPaths, standardHiddenGroups } from './hostRunPaths';
import { checkLinuxSandbox, linuxSandboxProblem } from './hostRunLinuxProbe';
import { checkFullDiskAccess } from './fullDiskAccess';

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

/**
 * The level calls run at (phase 4). Full counts on macOS only while Boundary has Full Disk Access,
 * because browser profiles, password-manager data and `~/.ssh` aren't protected by macOS itself;
 * until then calls run as Standard. On Linux there is no grant, so Full applies at once. The grant
 * is checked only for Full on macOS.
 */
export function effectiveHostLevel(state: {
  level: HostAccessLevel;
  platform: NodeJS.Platform;
  fullDiskAccess: () => FullDiskAccess;
}): HostAccessLevel {
  if (state.level !== 'full' || state.platform !== 'darwin') return state.level;
  return state.fullDiskAccess() === 'granted' ? 'full' : 'standard';
}

/** The level in effect now, checking the grant afresh, so a revoked grant counts on the next call. */
export function currentEffectiveHostLevel(): HostAccessLevel {
  return effectiveHostLevel({
    level: getHostAccessLevel(),
    platform: process.platform,
    fullDiskAccess: () => checkFullDiskAccess(os.homedir()),
  });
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
 * Standard or Full. Otherwise `write_file` records nothing and the ledger lists nothing, so nothing changes
 * with the flag off.
 */
export function hostChangesOn(state: { platform: NodeJS.Platform; flagOn: boolean; level: HostAccessLevel }): boolean {
  return hostRunPlatform(state.platform) && state.flagOn && state.level !== 'off';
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

/**
 * What Settings → Computer access shows: the level chosen, the level in effect, the grant and the
 * folders `host_run` can't read at the level in effect.
 */
export function buildHostAccessView(state: {
  platform: NodeJS.Platform;
  flagOn: boolean;
  level: HostAccessLevel;
  /** macOS at Full only; read as missing when absent there. Below Full the view says 'unchecked'. */
  fullDiskAccess?: FullDiskAccess;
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
  const grant = state.fullDiskAccess ?? 'missing';
  const fullDiskAccess = state.platform !== 'darwin' ? null : state.level === 'full' ? grant : 'unchecked';
  const effective = effectiveHostLevel({ level: state.level, platform: state.platform, fullDiskAccess: () => grant });
  return {
    available: supported && state.flagOn,
    level: state.level,
    effective,
    fullDiskAccess,
    unavailableReason: state.level !== 'off' && supported && state.flagOn ? refusal : null,
    hidden: [
      ...(effective === 'full' ? [] : standardHiddenGroups(state.platform)),
      { label: `${APP_NAME}’s own data and the agent stack’s settings`, paths: floor.map((entry) => tilde(entry, state.home)) },
    ],
  };
}

function currentHostAccessView(): HostAccessView {
  const level = getHostAccessLevel();
  return buildHostAccessView({
    platform: process.platform,
    flagOn: isFeatureFlagOn(FLAG),
    level,
    // The grant matters only at Full, so it isn't checked below it.
    fullDiskAccess: process.platform === 'darwin' && level === 'full' ? checkFullDiskAccess(os.homedir()) : undefined,
    home: os.homedir(),
    userData: app.getPath('userData'),
    stack: localStackPaths(),
    sandboxProblem: linuxSandboxProblem(),
  });
}

/** What the last view built said about the grant, to notice a change made in System Settings. */
let lastGrant: { effective: HostAccessLevel; fullDiskAccess: HostAccessView['fullDiskAccess'] } | null = null;

function remember(view: HostAccessView): boolean {
  const differs = lastGrant !== null && (lastGrant.effective !== view.effective || lastGrant.fullDiskAccess !== view.fullDiskAccess);
  lastGrant = { effective: view.effective, fullDiskAccess: view.fullDiskAccess };
  return differs;
}

/**
 * The view for Settings and the chip. A window reads it when it regains focus; when the level in
 * effect or the grant differs from the last view built, every window is told, so a grant made in
 * System Settings reaches windows that didn't take the focus.
 */
export function getHostAccessView(): HostAccessView {
  const view = currentHostAccessView();
  if (remember(view)) broadcast('host-bridge:host-access-changed', view);
  return view;
}

function changed(): void {
  for (const listener of listeners) listener();
  const view = currentHostAccessView();
  remember(view);
  broadcast('host-bridge:host-access-changed', view);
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
