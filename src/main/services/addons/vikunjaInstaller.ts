import type { AddonStepId } from '../../../shared/types/addons';
import { VIKUNJA_ENTRY } from './addonCatalog';
import { ADDON_LOCK_WAIT_MS, ADDON_SCRIPT_TIMEOUT_MS, type AddonRunOptions, type AddonScriptOutcome, type PlainOutcome } from './addonScript';
import { readVikunjaEnabled, readVikunjaInstances, readVikunjaLocalEnabled, vikunjaInstancesSupported, type VikunjaService } from './vikunjaAddon';
import { SCRIPT_STEP_OF, createEnableRemoveInstaller, type EnableRemoveInstaller, type ScriptAddonDeps } from './scriptAddonInstaller';
import { stackFilesAt } from '../stackHost/activeStack';

// Get, Turn off, Turn on and Remove and delete data for Todo lists (stack 0.3.15), through
// `addon.sh`. `enable` registers the database schema (hook `prepare`), starts the containers,
// creates the account and the agents' tokens (hook `init`) and reloads Hermes, so nothing
// restarts the assistant. Agents' profiles get the token afterwards (`afterEnable`) and lose it
// when it turns off or is removed (`afterDisable`).
//
// With list stores (stack main 13f4732, CR 0051 R1) these runs switch this Mac's server, the
// instance `main`: Get and Turn on run `configure vikunja {"local": true}` first. Turn off with a
// remote store connected runs `configure vikunja {"local": false}` and `enable`, which stops the
// gated services (step `stop`) and keeps Todo lists on for the remote stores.

/** The hooks `enable vikunja` runs, on top of the shared steps. */
const VIKUNJA_STEP_OF: Record<string, AddonStepId> = { ...SCRIPT_STEP_OF, prepare: 'start', init: 'setup', stop: 'start' };

export interface VikunjaInstallerDeps extends ScriptAddonDeps<VikunjaService> {
  /** After `enable` worked: give agents' profiles what the new `todos` entry needs. Never throws. */
  afterEnable(): Promise<void>;
  /** After `disable` or a removal worked: take the token back from agents' profiles. Never throws. */
  afterDisable(): Promise<void>;
  /** After this Mac's server turned off with remote list stores kept: sync agents. Never throws. */
  afterChange(): Promise<void>;
  /** After the data was deleted: forget the version Boundary installed. Never throws. */
  forgetVersion(): Promise<void>;
  /** Runs Get's work with the version Boundary offers named in `.env`, when there is one (addonUpdate.ts). */
  atOfferedVersion<T>(work: () => Promise<T>): Promise<T>;
  /** `addon.sh` commands that print no phase lines (`configure`). */
  plain(args: string[], options?: Omit<AddonRunOptions, 'onLine'>): Promise<PlainOutcome>;
}

export type VikunjaInstaller = EnableRemoveInstaller;

export function createVikunjaInstaller(deps: VikunjaInstallerDeps): VikunjaInstaller {
  const files = () => stackFilesAt(deps.paths().root);

  /** `configure vikunja` with this Mac's server switch; an error outcome when it fails. */
  const setLocal = async (local: boolean): Promise<AddonScriptOutcome | null> => {
    const outcome = await deps.plain(['configure', 'vikunja'], {
      input: { local },
      secretKeys: [],
      timeoutMs: ADDON_SCRIPT_TIMEOUT_MS.configureInstance,
      lockWaitMs: ADDON_LOCK_WAIT_MS,
    });
    deps.log('configure local', { local, code: outcome.code });
    if (outcome.code === 0) return null;
    const last = outcome.stderrTail.at(-1);
    return {
      kind: 'error',
      error: 'command_failed',
      message: `addon.sh configure vikunja exited with code ${outcome.code}${last ? `: ${last}` : ''}`,
      step: null,
      logTail: outcome.stderrTail,
      lines: [],
    };
  };

  // Get and Turn on: this Mac's server on, then enable.
  const service: VikunjaService = {
    ...deps.service,
    enable: async (options) => {
      if (await vikunjaInstancesSupported(files())) {
        const failed = await setLocal(true);
        if (failed) return failed;
      }
      return deps.service.enable(options);
    },
  };

  const hasRemoteStores = async (): Promise<boolean> => (await readVikunjaInstances(files())).some((i) => !i.local);

  return createEnableRemoveInstaller({
    id: 'vikunja',
    name: VIKUNJA_ENTRY.name,
    stepOf: VIKUNJA_STEP_OF,
    deps: { ...deps, service },
    isEnabled: () => readVikunjaEnabled(files()),
    // On for remote list stores alone doesn't count: Get then turns on this Mac's server.
    isOn: async () => (await readVikunjaEnabled(files())) && (await readVikunjaLocalEnabled(files())),
    afterEnable: deps.afterEnable,
    // Still on after Turn off means remote list stores kept it on: sync rather than drop tokens.
    afterDisable: async () => ((await readVikunjaEnabled(files())) ? deps.afterChange() : deps.afterDisable()),
    afterDeleteData: deps.forgetVersion,
    atOfferedVersion: deps.atOfferedVersion,
    turnOffWork: async () => {
      if (!(await vikunjaInstancesSupported(files())) || !(await hasRemoteStores())) return null;
      return (await setLocal(false)) ?? deps.service.enable({ lockWaitMs: ADDON_LOCK_WAIT_MS });
    },
  });
}
