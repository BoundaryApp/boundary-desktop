import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AddonFit } from '../../../shared/addonFit';
import {
  type AddonCatalogEntry,
  type AddonInstallOptions,
  type AddonInstallSnapshot,
  type AddonStepId,
  ADDON_LOCAL_REMOVE_MESSAGE,
  removalStepIds,
} from '../../../shared/types/addons';
import type { ProgressReport } from '../../../shared/types/runs';
import { Cancelled, CancelFailed, StepFailed, errorLines } from './addonRunState';
import type { AddonReport } from './addonRunSteps';
import { getAddonRuns, type AddonRuns } from './addonRuns';
import type { StepNotes, TwentyGetInput, TwentyRemoveInput, TwentyRemovalPlan, TwentyRunner } from './addonRunKinds';
import { getAssistantStackAccess, reloadHermesForAddons } from '../assistant/AssistantStackService';
import { isLocalAssistantStackMode } from '../assistant/localStackMode';
import { getStackFiles } from '../stackHost/activeStack';
import type { StackFiles } from '../stackHost/types';
import { installAtOfferedVersion } from './addonUpdateRuntime';
import { forgetAddonVersionHere } from './addonVersionRuntime';
import { installedAddonsHere, setAddonInstalledHere } from './addonComposeState';
import { TWENTY_ENTRY } from './addonCatalog';
import { readAddonPort } from './addonPort';
import { ADDON_SCRIPT_TIMEOUT_MS, outcomeText, pullByteTotals, runAddonScript, type AddonScriptLine, type AddonScriptOutcome } from './addonScript';
import { runExclusive } from './addonLock';
import { checkFitMakingRoom, type AddonFitStepDeps } from './addonFitStep';
import { releasePendingReservation } from './engineMakeRoom';
import { makeRoomForAddon } from './engineMakeRoomRuntime';
import { addPendingChange, clearPendingChanges, removePendingChanges } from './pendingRestart';
import {
  deleteImagesStep,
  deleteTwentyKeys,
  readImagesBeforeRemoval,
  removeImagesOnRuntime,
  type ImagesToRemove,
} from './addonRemoval';
import {
  hasActiveHostedWorkspaces,
  listTwentyWorkspaces,
  setTwentyWorkspaceAccess,
} from './twentyWorkspaces';
import { checkAddonFit } from './addonFitCheck';
import { ensureTwentySecrets } from './twentySecrets';
import type { IpcResult } from '../../../shared/ipc/result';
import { errorText } from '../../../shared/utils/errorText';
import { hostNoun, type HostNoun } from '../../../shared/hostRunLabel';
import { THIS_HOST } from '../../thisHost';

export type { AddonInstallSnapshot };

export interface TwentyInstallerDeps extends Required<AddonFitStepDeps> {
  /** Compose against the active stack, for `stop`, `rm` and `config`; rejects when compose exits non-zero. */
  compose(
    args: string[],
    opts?: { env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal }
  ): Promise<{ stdout: string; stderr: string }>;
  /**
   * `bash scripts/addon.sh <args>` in the stack folder, with the stack's script environment plus
   * `env`. `input` goes to stdin as one JSON object; `signal` stops the script.
   */
  addonScript(
    args: string[],
    opts?: {
      input?: Record<string, unknown>;
      env?: NodeJS.ProcessEnv;
      onLine?: (line: AddonScriptLine) => void;
      timeoutMs?: number;
      signal?: AbortSignal;
    }
  ): Promise<AddonScriptOutcome>;
  reloadHermes(): Promise<IpcResult>;
  setInstalled(on: boolean): void;
  isInstalled(): Promise<boolean>;
  /** True when Boundary runs against a developer's checkout instead of its managed stack. */
  isLocalStack(): boolean;
  /**
   * Deletes images through the container runtime's CLI. An image a container still uses is
   * kept; any other failure rejects.
   */
  removeImages(images: string[]): Promise<{ removed: string[]; kept: string[] }>;
  /** After the data was deleted: forget the version Boundary installed. Never throws. */
  forgetVersion(): Promise<void>;
  /** Runs Get's work with the version Boundary offers named in `.env`, when there is one (addonUpdate.ts). */
  atOfferedVersion<T>(work: () => Promise<T>): Promise<T>;
  /** The Mac user's name for Twenty's owner account. */
  ownerName(): Promise<{ first: string; last: string }>;
  /** The stack's files: Twenty's data folder, its store and the stack's `.env`. */
  files: StackFiles;
  /** The durable host Get and Remove run on (addonRuns.ts). */
  runs: AddonRuns;
}

export interface TwentyInstaller {
  /**
   * Runs the steps. A failed step ends up in the snapshot's `error`; the promise still resolves.
   * A cancelled run turns this Mac's Twenty off again and ends with `cancelled` set.
   */
  install(options?: AddonInstallOptions): Promise<void>;
  /**
   * Asks the running install or removal to stop, and returns at once. An install stops its
   * current step (the fit check, `addon.sh enable` or the access write), then turns this Mac's
   * Twenty off and removes its containers; the download's finished images stay. A removal
   * finishes its current stop or rm, then ends before it deletes anything, with the add-on off.
   * Throws when the run is past the point `canCancelAddonRun` allows.
   */
  cancel(): void;
  /** Turns this Mac's Twenty off and removes its containers. Data, images and workspaces stay. */
  undo(): Promise<void>;
  /** Restarts the assistant after install so agents see the add-on's tools. */
  restart(): Promise<void>;
  /**
   * Turns an installed add-on's local instance back on through `addon.sh`, which starts the
   * containers and waits for them, then restarts the assistant so agents reconnect to its tools.
   * Rejects when a step fails; the add-on stays recorded as installed.
   */
  start(): Promise<void>;
  /**
   * Turns this Mac's Twenty off through `addon.sh` and removes its containers. Data, images,
   * stored workspaces and hosted workspaces' tools stay. The assistant drops crm-main at its next
   * restart, which the pending list asks for. Rejects when a step fails; the add-on stays
   * recorded as off.
   */
  turnOff(): Promise<void>;
  /**
   * Removes the add-on as a run of steps in the snapshot, like `install`: while installed it
   * turns this Mac's Twenty off, stops and removes its containers, and ends waiting for a restart;
   * then, either way, it deletes the data folder, the local workspace file and the owner login,
   * and the images when asked. A failed step ends up in the snapshot's `error`, and calling
   * `remove` again resumes from the first step not done. Rejects in local stack mode. `failAt`
   * is for test runs (see `AddonInstallOptions.failAt`) and applies to this call only.
   */
  remove(opts: { deleteImages: boolean; failAt?: AddonStepId }): Promise<void>;
  snapshot(): AddonInstallSnapshot | null;
  onChange(cb: (s: AddonInstallSnapshot) => void): () => void;
}

/** The error a step shows when a test run failed it with `failAt`. */
export const ADDON_FAULT_MESSAGE = 'Failed on purpose by a test run.';

export function addonPython3Message(platform: NodeJS.Platform = process.platform): string {
  const needs = `Twenty's setup needs Python 3.9 or later on ${hostNoun(platform === 'darwin')}.`;
  if (platform === 'darwin') return `${needs} Install the Command Line Tools with xcode-select --install, then try again.`;
  if (platform === 'win32') {
    return `${needs} Install it from python.org or the Microsoft Store so that \`python3\` runs in Git Bash, then try again.`;
  }
  return `${needs} Install python3 with your package manager, then try again.`;
}

const COMPOSE_TIMEOUT_MS = 300_000;
const PS_TIMEOUT_MS = 30_000;
const turnOffLine = (host: HostNoun): string => `Turn off ${host}’s Twenty: agents drop crm-main`;
const removeLine = (host: HostNoun): string => `Remove ${host}’s Twenty: agents drop crm-main`;
const TURN_OFF_TEXT = turnOffLine(THIS_HOST);
const REMOVE_TEXT = removeLine(THIS_HOST);
/**
 * Pending lines are saved and matched by their text, and earlier builds wrote "this Mac" on every
 * system, so both nouns are matched.
 */
const SAVED_HOSTS: HostNoun[] = [hostNoun(true), hostNoun(false)];
const isRemoveLine = (text: string): boolean => SAVED_HOSTS.some((host) => text === removeLine(host));
const isTurnOffLine = (text: string): boolean =>
  SAVED_HOSTS.some((host) => text === turnOffLine(host) || text.startsWith(`${turnOffLine(host)} and keep `));
/** Access lines twentyService writes as `crm-<slug>: <access>`, here for this Mac's workspace. */
const LOCAL_ACCESS_PREFIX = 'crm-main: ';

/**
 * Pending lines about this Mac's Twenty, which a removal replaces. Matched by the exact texts
 * written for crm-main, so a hosted workspace such as `main-2` keeps its lines.
 */
function aboutLocalTwenty(text: string): boolean {
  return (
    isRemoveLine(text) ||
    isTurnOffLine(text) ||
    text.startsWith(LOCAL_ACCESS_PREFIX)
  );
}
// Both phrasings `require_python3` in the stack's scripts/lib/python.sh prints.
const PYTHON3_MISSING = /python3 is missing|python3 not found/;

/**
 * `addon.sh enable`'s `setup` and `pull` lines and `error.step`, as Get's progress view names
 * them. `start` runs `compose up -d --wait`, which returns once the services are healthy, so the
 * `answer` step ends with it.
 */
const STEP_OF: Record<string, AddonStepId> = {
  pull: 'download',
  prepare: 'start',
  flags: 'start',
  start: 'answer',
  stop: 'answer',
  init: 'setup',
  reload: 'setup',
};

const ENTRY = TWENTY_ENTRY;

/** Twenty's `addon.sh` short id. */
const SCRIPT_ID = 'twenty';

/** Services for stop and rm, dependencies first. */
const SERVICES = ['twenty-db', 'twenty-redis', 'twenty-server', 'twenty-worker'];

function gb(mib: number): string {
  return (mib / 1024).toFixed(1);
}

function overMessage(entry: AddonCatalogEntry, fit: AddonFit, port: number | null): string {
  const parts: string[] = [];
  if (fit.memory === 'over') {
    parts.push(
      `${entry.name} needs ${gb(entry.reserveMiB)} GB of memory. The engine has ${gb(Math.max(0, fit.freeMiB))} GB free.`
    );
  }
  if (fit.disk === 'over') {
    parts.push(
      `${entry.name} needs ${(2 * entry.downloadBytes / 1e9).toFixed(1)} GB of free disk for its download.`
    );
  }
  if (fit.port === 'over' && port !== null) {
    parts.push(`Another program is using port ${port}. Stop it, then try again.`);
  }
  return parts.join(' ') || `${entry.name} doesn't fit on ${THIS_HOST}.`;
}

/** True when a configure run worked: it prints no JSON, so exit 0 with no error line. */
function configured(outcome: AddonScriptOutcome): boolean {
  return outcome.kind === 'done' || (outcome.kind === 'exited' && outcome.code === 0);
}

/** The pending text for Turn off, naming the hosted workspaces agents keep. */
async function turnOffText(files: StackFiles): Promise<string> {
  const kept = (await listTwentyWorkspaces(files))
    .filter((w) => !w.local && !w.skippedReason)
    .map((w) => `crm-${w.slug}`);
  return kept.length ? `${TURN_OFF_TEXT} and keep ${kept.join(', ')}` : TURN_OFF_TEXT;
}

/**
 * Installs and removes Twenty step by step and keeps a snapshot the UI shows. One install,
 * removal, undo or restart runs at a time.
 *
 * The stack's `addon.sh` turns this Mac's Twenty on and off (remote stack plan, phase 3a).
 * `configure twenty` stores the add-on's `local` setting, which owns `TWENTY_LOCAL_ENABLED`, and
 * the `enable` that follows writes it and `TWENTY_MCP_ENABLED=1` to `.env`, syncs
 * COMPOSE_PROFILES, starts or stops Twenty's four services, runs `crm.sh init` as the init hook
 * and reloads Hermes. Off is `local: false` then `enable` while a hosted workspace is stored, so
 * its `crm-*` tools stay, else `disable`, which zeroes both flags. Boundary still stops and
 * removes the containers with compose, deletes the data on removal and keeps its installed list.
 */
export function createTwentyInstaller(deps: TwentyInstallerDeps): TwentyInstaller {
  const runs = deps.runs;

  /**
   * Once a removal is cut short and Twenty was turned off at its stop step, the pending line says
   * what Turn off would, since nothing is deleted.
   */
  const endRemovalCancelled = async () => {
    removePendingChanges(isRemoveLine);
    addPendingChange(await turnOffText(deps.files));
  };

  /** Reloads Hermes, which applies every pending change, so the list empties. */
  const reloadAndClear = async () => {
    const result = await deps.reloadHermes();
    if (!result.success) throw new Error(result.error || "The assistant didn't restart.");
    clearPendingChanges();
  };

  /** The owner's names for `crm.sh init`, which `enable` runs as Twenty's init hook. */
  const ownerEnv = async (): Promise<NodeJS.ProcessEnv> => {
    const owner = await deps.ownerName();
    return { TWENTY_OWNER_FIRST_NAME: owner.first, TWENTY_OWNER_LAST_NAME: owner.last };
  };

  /**
   * Writes Twenty's encryption key and database password into `.env` when they are missing, before
   * anything starts the local instance (`ensureTwentySecrets`). Throws a failed start step.
   */
  async function writeMissingSecrets(name: string): Promise<void> {
    try {
      await ensureTwentySecrets(deps.files);
    } catch (error) {
      throw new StepFailed('start', `${name}'s secrets couldn't be written to the stack's .env.`, errorLines(error));
    }
  }

  /** `addon.sh configure twenty` with `local`. Throws a failed `step`. */
  async function setLocal(local: boolean, step: AddonStepId): Promise<void> {
    const outcome = await deps.addonScript(['configure', SCRIPT_ID], {
      input: { local },
      timeoutMs: ADDON_SCRIPT_TIMEOUT_MS.configure,
    });
    if (configured(outcome)) return;
    throw new StepFailed(
      step,
      `Couldn’t change ${ENTRY.name}’s local setting: ${outcomeText(outcome)}`,
      outcome.kind === 'done' ? [] : outcome.logTail
    );
  }

  /**
   * Turns this Mac's Twenty off through `addon.sh`: `local: false`, then `enable` while a hosted
   * workspace is stored, so `TWENTY_MCP_ENABLED` stays 1 and its tools stay, else `disable`.
   * Either one stops the four services and reloads Hermes. Throws a failed `step`.
   */
  async function switchOff(step: AddonStepId): Promise<void> {
    await setLocal(false, step);
    const hosted = await hasActiveHostedWorkspaces(deps.files);
    const outcome = await deps.addonScript([hosted ? 'enable' : 'disable', SCRIPT_ID, '--json'], {
      env: hosted ? await ownerEnv() : undefined,
      timeoutMs: hosted ? ADDON_SCRIPT_TIMEOUT_MS.enable : undefined,
    });
    if (outcome.kind === 'done') return;
    throw new StepFailed(step, `${ENTRY.name} didn’t turn off: ${outcomeText(outcome)}`, outcome.logTail);
  }

  /** Removes the four containers; `switchOff` only stops them. */
  async function removeContainers(): Promise<void> {
    await deps.compose(['--profile', ENTRY.profile, 'rm', '-s', '-f', ...SERVICES], {
      timeout: COMPOSE_TIMEOUT_MS,
    });
  }

  /**
   * The message for a failed `enable`. A missing python3 shows up in the init hook's error or
   * log, since `crm.sh init` runs Twenty's admin helper on this Mac.
   */
  function enableFailure(outcome: Exclude<AddonScriptOutcome, { kind: 'done' }>): string {
    const said = [outcome.kind === 'error' ? outcome.message : '', ...outcome.logTail].join('\n');
    if (PYTHON3_MISSING.test(said)) return addonPython3Message();
    return `${ENTRY.name} didn’t start: ${outcomeText(outcome)}`;
  }

  const profileArgs = ['--profile', ENTRY.profile];

  /** Get's fit check, with Make room when asked. */
  async function check(input: TwentyGetInput, signal: AbortSignal, report: AddonReport): Promise<void> {
    if (input.failAt === 'check') throw new StepFailed('check', ADDON_FAULT_MESSAGE, []);
    const fit = await checkFitMakingRoom(ENTRY, deps, input, signal, report);
    if (fit.verdict === 'over') {
      const port = fit.port === 'over' && ENTRY.port ? await readAddonPort(deps.files, ENTRY.port) : null;
      throw new StepFailed('check', overMessage(ENTRY, fit, port), []);
    }
  }

  /**
   * Undoes what a cancelled install started, before it was recorded as installed: turns this
   * Mac's Twenty off and removes the containers. A stopped `enable` already wrote the flags back
   * as they were; the stored `local` setting is still true until this runs. Downloads and the
   * data folder stay, as with Undo install.
   */
  async function rollBackInstall(): Promise<void> {
    deps.setInstalled(false);
    await switchOff('start');
    await removeContainers();
  }

  /** Get's work after the fit check: everything up to the add-on being recorded as installed. */
  async function enable(input: TwentyGetInput, runSignal: AbortSignal, report: AddonReport): Promise<StepNotes | void> {
    const fault = input.failAt ?? null;
    // Aborted when `enable`'s output reaches the fault step, which stops the script there.
    const stopFault = new AbortController();
    const scriptSignal = AbortSignal.any([runSignal, stopFault.signal]);
    let lastStep: AddonStepId | null = null;
    const say = (r: ProgressReport) => {
      if (r.step) lastStep = r.step as AddonStepId;
      report(r);
    };
    /** Set once the `download` step has started: from here a stop turns Twenty off again. */
    let started = false;
    let lastBytes: { done: number; total: number } | null = null;
    try {
      say({ step: 'download' });
      if (fault === 'download') throw new StepFailed('download', ADDON_FAULT_MESSAGE, []);
      if (!deps.isLocalStack()) {
        // `addon.sh enable` doesn't create the bind sources compose mounts (TWENTY_DATA_DIR,
        // default ./data/twenty), and the managed stack skips `crm.sh ensure`, which does. A
        // missing source fails `up` on Podman.
        try {
          for (const sub of ['db', 'storage']) await deps.files.mkdir('data', `twenty/${sub}`);
        } catch (error) {
          throw new StepFailed('start', `${ENTRY.name}'s data folders couldn't be created.`, errorLines(error));
        }
      }
      await writeMissingSecrets(ENTRY.name);

      // From here a cancel turns Twenty off again (rollBackInstall).
      started = true;
      await setLocal(true, 'download');
      if (runSignal.aborted) throw new Cancelled();

      // --reinit: `crm.sh init` is safe to repeat, and a Get after a removal finds state.json
      // recording an init whose workspace the removal deleted.
      const pullBytes = pullByteTotals();
      const outcome = await deps.addonScript(['enable', SCRIPT_ID, '--reinit', '--json'], {
        env: await ownerEnv(),
        timeoutMs: ADDON_SCRIPT_TIMEOUT_MS.enable,
        signal: scriptSignal,
        onLine: (line) => {
          // Lines that arrive while the script is stopping must not move steps past the fault.
          if (stopFault.signal.aborted) return;
          if (line.phase === 'pull') {
            const bytes = pullBytes(line);
            if (bytes) lastBytes = bytes;
            say(bytes ? { step: 'download', bytes } : { step: 'download' });
            return;
          }
          if (line.phase !== 'setup' || typeof line.step !== 'string') return;
          const step = STEP_OF[line.step];
          if (!step) return;
          const message = typeof line.message === 'string' ? line.message.replace(/: (running|done)$/, '') : undefined;
          say(line.step === 'init' && message ? { step, detail: message } : { step });
          if (step === fault) stopFault.abort();
        },
      });
      if (stopFault.signal.aborted && fault) throw new StepFailed(fault, ADDON_FAULT_MESSAGE, []);
      if (runSignal.aborted) throw new Cancelled();
      if (outcome.kind !== 'done') {
        // A failed `compose up` is the start step's, not the health wait's.
        const named = outcome.kind === 'error' && outcome.step !== 'start' ? outcome.step : null;
        const step = (named && STEP_OF[named]) || 'start';
        throw new StepFailed(step, enableFailure(outcome), outcome.logTail);
      }
      say({ step: 'setup' });

      if (input.access) {
        // crm.sh init writes no TWENTY_ACCESS, so the choice is written here, before the restart
        // step, and adds no pending line.
        try {
          await setTwentyWorkspaceAccess(deps.files, 'main', input.access);
        } catch (error) {
          throw new StepFailed(
            'setup',
            `${ENTRY.name} is set up, but its access couldn't be set: ${errorText(error)}`,
            []
          );
        }
      }
      // The last point a cancel takes effect: after this the add-on is installed.
      if (runSignal.aborted) throw new Cancelled();

      deps.setInstalled(true);
    } catch (error) {
      if (runSignal.aborted || error instanceof Cancelled) {
        if (started) {
          try {
            await rollBackInstall();
          } catch (rollback) {
            throw new CancelFailed(
              lastStep ?? 'start',
              `Cancelled, but ${ENTRY.name} couldn't be turned off again.`,
              rollback instanceof StepFailed ? rollback.logTail : errorLines(rollback)
            );
          }
        }
        throw new Cancelled();
      }
      throw error;
    }
    return lastBytes ? { download: { bytes: lastBytes } } : undefined;
  }

  /** Reads the images before anything stops; a failure shows at the delete-images step. */
  async function planRemoval(input: TwentyRemoveInput): Promise<TwentyRemovalPlan> {
    let images: ImagesToRemove = { images: [], error: null };
    if (input.deleteImages && !input.skip?.includes('delete-images')) {
      images = await readImagesBeforeRemoval(
        async () => (await deps.compose([...profileArgs, 'config', '--format', 'json'], { timeout: PS_TIMEOUT_MS })).stdout,
        SERVICES
      );
    }
    return { steps: removalStepIds(ENTRY.id, { installed: input.installed, deleteImages: input.deleteImages }), images };
  }

  /** One removal step. A cancel lets the running stop or rm finish and ends the run before the next step. */
  async function removalStep(
    id: AddonStepId,
    input: TwentyRemoveInput,
    plan: TwentyRemovalPlan,
    signal: AbortSignal
  ): Promise<StepNotes | void> {
    if (input.skip?.includes(id)) return;
    if (input.failAt === id) throw new StepFailed(id, ADDON_FAULT_MESSAGE, []);
    /** A cancel before this step ends the run, with the pending line saying what Turn off would. */
    const stopIfCancelled = async () => {
      if (!signal.aborted) return;
      if (input.installed && id !== 'stop') await endRemovalCancelled();
      throw new Cancelled();
    };
    switch (id) {
      case 'stop': {
        if (signal.aborted) throw new Cancelled();
        // A run that starts while Twenty is installed turns it off at the stop step and ends with
        // a restart. One that starts while it's off only stops whatever containers are left.
        if (input.installed) {
          deps.setInstalled(false);
          await switchOff('stop');
          // One line for the restart the run needs. It outlasts a failed step and a relaunch;
          // the restart step clears it. A run while off keeps the line Turn off added.
          removePendingChanges(aboutLocalTwenty);
          addPendingChange(REMOVE_TEXT);
        }
        try {
          await deps.compose([...profileArgs, 'stop', ...SERVICES], { timeout: COMPOSE_TIMEOUT_MS });
        } catch (error) {
          throw new StepFailed('stop', `${ENTRY.name}'s containers didn't stop.`, errorLines(error));
        }
        if (signal.aborted && input.installed) await endRemovalCancelled();
        return;
      }
      case 'remove-containers':
        await stopIfCancelled();
        try {
          await deps.compose([...profileArgs, 'rm', '-f', ...SERVICES], { timeout: COMPOSE_TIMEOUT_MS });
        } catch (error) {
          throw new StepFailed('remove-containers', `${ENTRY.name}'s containers couldn't be removed.`, errorLines(error));
        }
        if (signal.aborted && input.installed) await endRemovalCancelled();
        return;
      case 'delete-data':
        await stopIfCancelled();
        try {
          await deps.files.remove('data', 'twenty');
        } catch (error) {
          throw new StepFailed('delete-data', `${ENTRY.name}'s data folder couldn't be deleted.`, errorLines(error));
        }
        await deps.forgetVersion();
        return;
      case 'delete-keys':
        try {
          await deleteTwentyKeys(deps.files);
        } catch (error) {
          throw new StepFailed(
            'delete-keys',
            `${ENTRY.name}'s workspace file and owner sign-in couldn't be deleted.`,
            errorLines(error)
          );
        }
        return;
      case 'delete-images':
        return deleteImagesStep(ENTRY.name, plan.images, deps.removeImages);
      case 'check':
      case 'download':
      case 'start':
      case 'answer':
      case 'setup':
      case 'update':
      case 'restore':
      case 'connect':
      case 'disconnect':
      case 'restart':
        return;
    }
  }

  const runner: TwentyRunner = {
    exclusive: (work) => runExclusive(work),
    check,
    enable: (input, signal, report) => deps.atOfferedVersion(() => enable(input, signal, report)),
    getEnded: () => releasePendingReservation(ENTRY.id),
    planRemoval,
    removalStep: (id, input, plan, signal) => removalStep(id, input, plan, signal),
    refresh: () => undefined,
  };
  runs.register('twenty', runner);

  return {
    install: async (options) => {
      // Try again names no access. The stack gives a new workspace write access, so a read-only
      // choice has to come from the Get that failed.
      const access = options?.access ?? (await runs.unfinishedGetInput('twenty'))?.access;
      await runs.install('twenty', {
        ...(access ? { access } : {}),
        ...(options?.makeRoom ? { makeRoom: options.makeRoom } : {}),
        ...(options?.failAt ? { failAt: options.failAt } : {}),
      });
    },

    remove: async ({ deleteImages, failAt }) => {
      if (deps.isLocalStack()) throw new Error(ADDON_LOCAL_REMOVE_MESSAGE);
      // A removal that stopped part way picks up where it was. Twenty is recorded as off by
      // then, so the earlier snapshot says whether this removal restarts and which steps are done.
      // Without one (after a relaunch) the run still stops and removes the containers, and the
      // pending line the first run wrote asks for the restart.
      const last = runs.snapshot('twenty');
      const previous = last?.kind === 'remove' && !last.done ? last : null;
      const installed = previous ? previous.steps.some((s) => s.id === 'restart') : await deps.isInstalled();
      const skip = previous?.steps.filter((s) => s.status === 'done').map((s) => s.id);
      await runs.remove('twenty', {
        installed,
        deleteImages,
        ...(skip?.length ? { skip } : {}),
        ...(failAt ? { failAt } : {}),
      });
      // A Cancel that lands between two steps stops the run before the next step's body, which
      // would have rewritten the pending line. Once stop ran, Twenty is off and needs Turn off's line.
      const ended = runs.snapshot('twenty');
      if (installed && ended?.kind === 'remove' && ended.cancelled && ended.steps.some((st) => st.id === 'stop' && st.status === 'done')) {
        await endRemovalCancelled();
      }
    },

    cancel: () => runs.cancel('twenty'),

    undo: () =>
      runExclusive(async () => {
        await runs.giveUpWaiting('twenty');
        // Hermes registered the add-on's tools once it was recorded as installed; a restart
        // that failed may have run the bootstraps already. Both need a reload to drop them.
        const registered = (await deps.isInstalled()) || runs.snapshot('twenty')?.error?.step === 'restart';
        deps.setInstalled(false);
        await switchOff('start');
        await removeContainers();
        // On a failed reload the snapshot stays, so another Undo reloads again.
        if (registered) await reloadAndClear();
        runs.clear('twenty');
      }),

    turnOff: () =>
      runExclusive(async () => {
        await runs.giveUpWaiting('twenty');
        // Off first, so a failed switch leaves the card offering Start, which turns it on again.
        deps.setInstalled(false);
        await switchOff('stop');
        addPendingChange(await turnOffText(deps.files));
        await deps.compose([...profileArgs, 'rm', '-f', ...SERVICES], { timeout: COMPOSE_TIMEOUT_MS });
        runs.clear('twenty');
      }),

    start: () =>
      runExclusive(async () => {
        await runs.giveUpWaiting('twenty');
        if (!(await deps.isInstalled())) throw new Error(`${ENTRY.name} isn't installed.`);
        await writeMissingSecrets(ENTRY.name);
        await setLocal(true, 'start');
        // `up -d --wait` inside enable returns once the services report healthy.
        const outcome = await deps.addonScript(['enable', SCRIPT_ID, '--json'], {
          env: await ownerEnv(),
          timeoutMs: ADDON_SCRIPT_TIMEOUT_MS.enable,
        });
        if (outcome.kind !== 'done') throw new Error(enableFailure(outcome));
        await reloadAndClear();
      }),

    restart: () =>
      runExclusive(async () => {
        await runs.giveUpWaiting('twenty');
        const last = runs.snapshot('twenty');
        const step = last?.steps.find((s) => s.id === 'restart');
        const failedRestart = last?.error?.step === 'restart';
        if (!step || (step.status !== 'waiting' && !failedRestart)) {
          throw new Error('Nothing is waiting for a restart.');
        }
        runs.setRestart('twenty', { status: 'running' });
        let result: IpcResult;
        try {
          result = await deps.reloadHermes();
        } catch (error) {
          result = { success: false, error: errorText(error) };
        }
        if (!result.success) {
          runs.setRestart('twenty', { status: 'error', message: result.error || "The assistant didn't restart." });
          return;
        }
        clearPendingChanges();
        runs.setRestart('twenty', { status: 'done' });
      }),

    snapshot: () => runs.snapshot('twenty'),
    onChange: (cb) => runs.onChange('twenty', cb),
  };
}

type ExecFileText = (file: string, args: string[]) => Promise<{ stdout: string }>;

const execFileText: ExecFileText = async (file, args) => {
  const { stdout } = await promisify(execFile)(file, args, { encoding: 'utf8', timeout: 5_000 });
  return { stdout };
};

/**
 * The Mac user's full name from `id -F`, split at the first space. `Owner` and an empty last
 * name when `id` fails or prints nothing.
 */
export async function readOwnerName(
  run: ExecFileText = execFileText
): Promise<{ first: string; last: string }> {
  let full = '';
  try {
    full = (await run('id', ['-F'])).stdout.trim();
  } catch {
    /* fall back below */
  }
  if (!full) return { first: 'Owner', last: '' };
  const space = full.indexOf(' ');
  if (space < 0) return { first: full, last: '' };
  return { first: full.slice(0, space), last: full.slice(space + 1).trim() };
}

/** Wires the installer to the active stack. Exported for its tests. */
export function createDefaultTwentyInstallerDeps(): TwentyInstallerDeps {
  return {
    checkFit: async () => (await checkAddonFit(ENTRY)).fit,
    makeRoom: makeRoomForAddon,
    compose: (args, opts = {}) => getAssistantStackAccess().compose(args, opts),
    addonScript: async (args, { env, ...opts } = {}) => {
      const access = getAssistantStackAccess();
      const base = await access.scriptEnv([]);
      return runAddonScript({ runScript: access.runScript, env: { ...base, ...env }, script: 'addon.sh', args, ...opts });
    },
    reloadHermes: reloadHermesForAddons,
    setInstalled: (on) => setAddonInstalledHere(ENTRY.id, on),
    isInstalled: async () => (await installedAddonsHere()).includes(ENTRY.id),
    isLocalStack: isLocalAssistantStackMode,
    removeImages: removeImagesOnRuntime,
    forgetVersion: () => forgetAddonVersionHere('twenty'),
    atOfferedVersion: (work) => installAtOfferedVersion('twenty', work),
    ownerName: () => readOwnerName(),
    files: getStackFiles(),
    runs: getAddonRuns(),
  };
}
