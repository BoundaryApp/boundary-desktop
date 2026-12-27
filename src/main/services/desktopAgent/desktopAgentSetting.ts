import { app } from 'electron';
import { IS_SEPARATE_INSTANCE } from '../../../shared/buildIdentity';
import type { BoundaryConfig } from '../../configStore';

/**
 * **Keep the agent button on the desktop** (ADR 0058 §17). On, the built-in agent's button and
 * panel float over every app and closing the window hides it. macOS only (§16). It starts on in
 * builds made for testing and off in release builds until it has been tried there.
 */

type DesktopAgentConfig = Pick<
  BoundaryConfig,
  'desktopAgentButton' | 'desktopAgentSpot' | 'desktopAgentPanelSize' | 'desktopAgentHidden' | 'desktopAgentShortcut'
>;

/**
 * The part of Boundary's config store the desktop agent reads and writes. `ConfigStore` fits it.
 * An unset `desktopAgentButton` means the build's default.
 */
export interface DesktopAgentStore {
  get<K extends keyof DesktopAgentConfig>(key: K): DesktopAgentConfig[K];
  set<K extends keyof DesktopAgentConfig>(key: K, value: Exclude<DesktopAgentConfig[K], undefined>): void;
  delete<K extends keyof DesktopAgentConfig>(key: K): void;
}

export interface DesktopAgentBuild {
  isPackaged: boolean;
  /** A build meant to install beside the default one (`IS_SEPARATE_INSTANCE`). */
  isSeparateInstance: boolean;
}

export function desktopAgentDefault(build: DesktopAgentBuild): boolean {
  return !build.isPackaged || build.isSeparateInstance;
}

export function isDesktopAgentOn(store: DesktopAgentStore, platform: NodeJS.Platform, build: DesktopAgentBuild): boolean {
  if (platform !== 'darwin') return false;
  const stored = store.get('desktopAgentButton');
  return typeof stored === 'boolean' ? stored : desktopAgentDefault(build);
}

/** This build, for the switch's default. */
export const thisBuild = (): DesktopAgentBuild => ({ isPackaged: app.isPackaged, isSeparateInstance: IS_SEPARATE_INSTANCE });

/** Whether the desktop button is on for this Mac and build. */
export function desktopAgentOn(store: DesktopAgentStore): boolean {
  return isDesktopAgentOn(store, process.platform, thisBuild());
}

/** The panel's stored shortcut, or null for none. */
export function storedShortcut(store: DesktopAgentStore): string | null {
  const value = store.get('desktopAgentShortcut');
  return typeof value === 'string' && value ? value : null;
}

/** What Settings shows: whether the switch exists on this platform, and its position. */
export function desktopAgentState(
  store: DesktopAgentStore,
  platform: NodeJS.Platform,
  build: DesktopAgentBuild
): { available: boolean; on: boolean } {
  return { available: platform === 'darwin', on: isDesktopAgentOn(store, platform, build) };
}

const listeners = new Set<(on: boolean) => void>();

/** Hear the switch change. Returns a function that stops. */
export function onDesktopAgentChange(handler: (on: boolean) => void): () => void {
  listeners.add(handler);
  return () => listeners.delete(handler);
}

/** Store the switch and tell listeners when its position changed. Does nothing off macOS. */
export function setDesktopAgentOn(
  store: DesktopAgentStore,
  platform: NodeJS.Platform,
  build: DesktopAgentBuild,
  on: boolean
): void {
  if (platform !== 'darwin') return;
  const was = isDesktopAgentOn(store, platform, build);
  store.set('desktopAgentButton', on);
  if (was !== on) for (const listener of listeners) listener(on);
}

/**
 * Unset the switch, so the build's default applies again, and tell listeners when its position
 * changed. For putting back a Mac where it was never set. Does nothing off macOS.
 */
export function clearDesktopAgentOn(store: DesktopAgentStore, platform: NodeJS.Platform, build: DesktopAgentBuild): void {
  if (platform !== 'darwin') return;
  const was = isDesktopAgentOn(store, platform, build);
  store.delete('desktopAgentButton');
  const on = isDesktopAgentOn(store, platform, build);
  if (was !== on) for (const listener of listeners) listener(on);
}

export function resetDesktopAgentListenersForTests(): void {
  listeners.clear();
}
