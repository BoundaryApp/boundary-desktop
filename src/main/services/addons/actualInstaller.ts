import { throwOutcome } from './addonRunSteps';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expandHome } from '../../expandHome';
import { type ActualAccess, type ActualConnectInput, type AddonInstallSnapshot, type AddonStepId, ADDON_LOCAL_REMOVE_MESSAGE, isAddonScriptFailure, removalStepIds } from '../../../shared/types/addons';
import { ACTUAL_ENTRY } from './addonCatalog';
import { checkFitMakingRoom, type AddonFitStepDeps } from './addonFitStep';
import { readAddonPort } from './addonPort';
import { releasePendingReservation } from './engineMakeRoom';
import { slugFromName } from '../../../shared/actualSlug';
import { ADDON_SLUG } from '../../../shared/utils/slug';
import { APP_NAME } from '../../../shared/buildIdentity';
import { readActualFlags, type ActualService, type ActualServiceDeps } from './actualAddon';
import { Cancelled, StepFailed } from './addonRunState';
import type { ActualGetInput, ActualRemovalPlan, ActualRemoveInput, ActualRunner, ConnectCheck, StepNotes } from './addonRunKinds';
import type { AddonReport, AddonRuns } from './addonRuns';
import { deleteImagesStep, readImagesBeforeRemoval, type ImagesToRemove } from './addonRemoval';
import { ADDON_SCRIPT_TIMEOUT_MS, outcomeText, pullByteTotals, type AddonScriptLine, type AddonScriptOutcome } from './addonScript';
import { readStackEnv } from '../assistant/stackEnv';
import type { StackFiles } from '../stackHost/types';
import { THIS_HOST, THIS_HOST_TITLE } from '../../thisHost';

// Get, Turn off, Turn on and Remove and delete data for Actual Budget (spec decisions 19 and 24),
// through `addon.sh`. The steps report in the installer's snapshot shape, so the progress view
// is the one Twenty uses. There is no restart step: `addon.sh` reloads Hermes in place (it runs
// the bootstraps and `vault.sh reload-plugins`, and never recreates `hermes`).


/** Steps of `addon.sh`'s `setup` lines and `error.step`, as the progress view names them. */
const STEP_OF: Record<string, AddonStepId> = {
  pull: 'download',
  flags: 'start',
  start: 'start',
  stop: 'start',
  init: 'setup',
  recreate: 'setup',
  reload: 'setup',
  check: 'connect',
  register: 'connect',
  delete: 'delete-data',
};

export interface ActualInstallerDeps extends AddonFitStepDeps {
  service: ActualService;
  run: ActualServiceDeps['run'];
  paths(): { root: string; dataRoot: string };
  /** The stack's files: its `.env` and the add-on's store. */
  files: StackFiles;
  isLocalStack(): boolean;
  /** `compose config --format json` over Actual's profiles: its stdout. */
  composeConfig(): Promise<string>;
  removeImages(images: string[]): Promise<{ removed: string[]; kept: string[] }>;
  /** Deletes a folder and everything in it; a missing folder is not an error. */
  deleteDir(dir: string): Promise<void>;
  /** After the data was deleted: forget the version Boundary installed. Never throws. */
  forgetVersion(): Promise<void>;
  /** Runs Get's work with the version Boundary offers named in `.env`, when there is one (addonUpdate.ts). */
  atOfferedVersion<T>(work: () => Promise<T>): Promise<T>;
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  log(message: string, data: Record<string, unknown>): void;
  /** The durable host Get and Remove run on (addonRuns.ts). */
  runs: AddonRuns;
}

export interface ActualInstaller {
  /**
   * Get: this Mac's server and its first budget. With `remote`, the add-on is off and the person
   * connects a budget on another server: the install turns Actual on without this Mac's server
   * and connects that budget, so the progress view shows the slow first `enable`.
   */
  install(options?: { access?: ActualAccess; remote?: ActualConnectInput; makeRoom?: boolean }): Promise<void>;
  cancel(): void;
  /** After a failed Get: `addon.sh disable`, which stops what the run started. Data stays. */
  undo(): Promise<void>;
  /** The stopped card's Start: `enable`, which starts the gated services and reloads. */
  start(): Promise<void>;
  turnOff(): Promise<void>;
  remove(opts: { deleteImages: boolean }): Promise<void>;
  snapshot(): AddonInstallSnapshot | null;
  onChange(cb: (s: AddonInstallSnapshot) => void): () => void;
}

/**
 * `ACTUAL_DATA_DIR` from the stack's `.env`, else the manifest's default, made absolute against the stack root.
 * The folder can sit anywhere on this Mac, so it is deleted with `deleteDir`, not through the stack's files.
 */
export async function actualDataDir(files: StackFiles, root: string): Promise<string> {
  const configured = (await readStackEnv(files, 'stack', '.env')).ACTUAL_DATA_DIR?.trim();
  const dir = configured || './data/actual/server';
  return path.resolve(root, expandHome(dir));
}

export function createActualInstaller(deps: ActualInstallerDeps): ActualInstaller {
  const name = ACTUAL_ENTRY.name;
  /**
   * A remote Get's sign-in, by the reference in its run input. It never reaches the journal: a
   * run resumed after a relaunch finds it gone and fails `connect` (plan, choice 2a).
   */
  const secrets = new Map<string, Pick<ActualConnectInput, 'password' | 'sessionToken' | 'encryptionPassword'>>();

  /** Reports `addon.sh`'s lines on the progress view and sums `pull` lines into the download's bytes. */
  const lineReporter = (report: AddonReport) => {
    const pullBytes = pullByteTotals();
    let lastBytes: { done: number; total: number } | null = null;
    return {
      onLine(line: AddonScriptLine): void {
        if (line.phase === 'pull') {
          const bytes = pullBytes(line);
          if (bytes) lastBytes = bytes;
          report(bytes ? { step: 'download', bytes } : { step: 'download' });
          return;
        }
        if (line.phase === 'setup' && typeof line.step === 'string') {
          const step = STEP_OF[line.step];
          if (!step) return;
          if (line.step === 'reload' && line.status === 'running') report({ step, detail: 'Updating the agents’ tools' });
          else if (line.step === 'init' && line.status === 'running') report({ step, detail: 'Setting the server password and a first budget' });
          else report({ step });
        }
      },
      notes: (): StepNotes | void => (lastBytes ? { download: { bytes: lastBytes } } : undefined),
    };
  };

  /** Throws the outcome as a failed step: the error's own step when the view has it, else `fallback`. */
  const check = (outcome: AddonScriptOutcome, fallback: AddonStepId, signal?: AbortSignal): void =>
    throwOutcome(outcome, fallback, STEP_OF, (step) => Boolean(deps.runs.snapshot('actual')?.steps.some((s) => s.id === step)), signal);

  /** `addon.sh configure actual` with `local`. It prints no JSON; exit 0 is success. */
  const setLocal = async (local: boolean, step: AddonStepId) => {
    const outcome = await deps.run('addon.sh', ['configure', 'actual'], { input: { local }, timeoutMs: ADDON_SCRIPT_TIMEOUT_MS.configure });
    if (outcome.kind === 'done' || (outcome.kind === 'exited' && outcome.code === 0)) return;
    throw new StepFailed(step, `Couldn’t change ${name}’s server setting: ${outcomeText(outcome)}`, outcome.logTail);
  };

  /** Stops this Mac's server. Remote budgets stay connected, so the add-on stays on while any exist. */
  async function stopLocal(step: AddonStepId): Promise<void> {
    const remote = (await deps.service.overview()).budgets.some((b) => !b.local);
    if (remote) {
      await setLocal(false, step);
      check(await deps.service.enable(), step);
    } else {
      check(await deps.run('addon.sh', ['disable', 'actual', '--json']), step);
    }
  }

  async function connectLocal(input: ActualGetInput, signal: AbortSignal): Promise<StepNotes> {
    const overview = await deps.service.overview();
    const already = overview.budgets.filter((b) => b.local);
    if (already.length) return { connect: { detail: `Already connected as ${already.map((b) => `budget-${b.slug}`).join(', ')}` } };
    // The init hook's sync_id and name don't reach enable's done line (plan gap 2), so list them.
    const listed = await deps.service.serverBudgets({ server: 'local' });
    if (signal.aborted) throw new Cancelled();
    if (isAddonScriptFailure(listed)) throw new StepFailed('connect', `Couldn’t list ${THIS_HOST}’s budgets: ${listed.error}: ${listed.message}`, []);
    if (listed.budgets.length !== 1) {
      return {
        connect: {
          detail: listed.budgets.length ? `${THIS_HOST_TITLE}’s server has ${listed.budgets.length} budgets. Pick one to connect.` : 'No budget to connect yet.',
        },
      };
    }
    const budget = listed.budgets[0]!;
    const taken = new Set(overview.budgets.map((b) => b.slug));
    let slug = slugFromName(budget.name);
    for (let n = 2; taken.has(slug) || !ADDON_SLUG.test(slug); n += 1) slug = `${slugFromName(budget.name).slice(0, 28)}-${n}`;
    const connected = await deps.service.connectUnlocked({
      server: 'local',
      syncId: budget.syncId,
      slug,
      access: input.access,
      replace: false,
    });
    if (signal.aborted) throw new Cancelled();
    if (isAddonScriptFailure(connected)) throw new StepFailed('connect', `Couldn’t connect ${budget.name}: ${connected.error}: ${connected.message}`, []);
    deps.log('install connected first budget', { access: input.access });
    return { connect: { detail: `Agents see it as ${connected.mcp.join(', ') || `budget-${slug}`}` } };
  }

  async function connectRemote(remote: NonNullable<ActualGetInput['remote']>, signal: AbortSignal): Promise<StepNotes> {
    const held = secrets.get(remote.secretRef);
    if (!held) {
      // A relaunch: the sign-in was in memory only, and connect is never called without it.
      throw new StepFailed('connect', `${APP_NAME} closed before budget-${remote.slug} was connected. Connect it from Budgets.`, []);
    }
    const connected = await deps.service.connectUnlocked({
      server: remote.server,
      syncId: remote.syncId,
      slug: remote.slug,
      access: remote.access,
      replace: remote.replace,
      ...held,
    });
    secrets.delete(remote.secretRef);
    if (signal.aborted) throw new Cancelled();
    if (isAddonScriptFailure(connected)) {
      throw new StepFailed('connect', `Couldn’t connect budget-${remote.slug}: ${connected.error}: ${connected.message}`, []);
    }
    deps.log('install connected remote budget', { access: remote.access });
    return { connect: { detail: `Agents see it as ${connected.mcp.join(', ') || `budget-${remote.slug}`}` } };
  }

  const runner: ActualRunner = {
    exclusive: (work) => deps.exclusive(work),

    check: async (input, signal, report) => {
      const fit = await checkFitMakingRoom(ACTUAL_ENTRY, deps, input, signal, report);
      if (input.remote) {
        // This Mac's server stays off, so its port doesn't matter; the MCP containers still need room.
        if (fit.memory === 'over' || fit.disk === 'over') {
          throw new StepFailed('check', `${name} doesn’t fit on ${THIS_HOST}. Free engine memory or disk, then try again.`, []);
        }
      } else if (fit.verdict === 'over') {
        throw new StepFailed(
          'check',
          `${name} doesn’t fit on ${THIS_HOST}. Free engine memory, disk or port ${await readAddonPort(deps.files, ACTUAL_ENTRY.port!)}, then try again.`,
          []
        );
      }
    },

    enable: async (input, signal, report) => {
      const lines = lineReporter(report);
      if (input.remote) {
        check(await deps.service.enable({ onLine: lines.onLine }), 'start', signal);
        return lines.notes();
      }
      return deps.atOfferedVersion(async () => {
        await setLocal(true, 'start');
        // --reinit: init --server-only is safe to run again, and an add-on enabled for remote budgets
        // first recorded an init that did nothing (the server was off).
        check(await deps.service.enable({ reinit: true, onLine: lines.onLine }), 'start', signal);
        return lines.notes();
      });
    },

    connect: (input, signal) => (input.remote ? connectRemote(input.remote, signal) : connectLocal(input, signal)),

    connected: async (input): Promise<ConnectCheck> => {
      const budgets = (await deps.service.overview()).budgets;
      const remote = input.remote;
      if (!remote) {
        const local = budgets.filter((b) => b.local);
        return local.length
          ? { happened: true, detail: `Agents see it as ${local.map((b) => `budget-${b.slug}`).join(', ')}` }
          : { happened: false };
      }
      const row = budgets.find((b) => b.slug === remote.slug);
      if (!row) return { happened: false };
      if (row.server === remote.server && row.syncId === remote.syncId) {
        return { happened: true, detail: `Agents see it as budget-${remote.slug}` };
      }
      return { happened: 'unknown' };
    },

    planRemoval: async (input): Promise<ActualRemovalPlan> => {
      const remote = (await deps.service.overview()).budgets.some((b) => !b.local);
      // Images first: compose config names them only while the stack file is readable.
      const images: ImagesToRemove = input.deleteImages
        ? await readImagesBeforeRemoval(deps.composeConfig, ACTUAL_ENTRY.services)
        : { images: [], error: null };
      return { steps: removalStepIds('actual', { deleteImages: input.deleteImages, disconnect: remote }), remote, images };
    },

    removalStep: async (id, _input, plan, signal): Promise<StepNotes | void> => {
      if (id === 'disconnect') {
        for (const b of (await deps.service.overview()).budgets.filter((row) => row.local)) {
          const result = await deps.service.disconnectUnlocked(b.slug);
          if (isAddonScriptFailure(result) && result.error !== 'not_found') {
            throw new StepFailed('disconnect', `Couldn’t disconnect budget-${b.slug}: ${result.error}: ${result.message}`, []);
          }
        }
      } else if (id === 'stop') {
        if (plan.remote) await stopLocal('stop');
        else if ((await readActualFlags(deps.files)).enabled) {
          check(await deps.run('addon.sh', ['disable', 'actual', '--json']), 'stop', signal);
        }
      } else if (id === 'delete-data') {
        if (plan.remote) {
          // addon.sh remove would delete the remote budgets' tokens too (plan gap 5).
          await deps.deleteDir(await actualDataDir(deps.files, deps.paths().root));
          await deps.files.remove('userContent', 'addons/actual/secrets/server_password');
        } else {
          check(await deps.run('addon.sh', ['remove', 'actual', '--delete-data', '--json']), 'delete-data', signal);
        }
        await deps.forgetVersion();
      } else if (id === 'delete-images') {
        return deleteImagesStep(name, plan.images, deps.removeImages);
      }
    },

    getEnded: () => releasePendingReservation('actual'),
    refresh: () => undefined,
  };
  deps.runs.register('actual', runner);

  // Sign-ins Get is still starting a run with; the rest belong to a run already under way.
  const starting = new Set<string>();
  /** Drops every sign-in no live run can use: once the run is done, failed or given up. */
  const dropUnusedSecrets = () => {
    const s = deps.runs.snapshot('actual');
    if (s && !s.done && !s.error) return;
    for (const ref of [...secrets.keys()]) if (!starting.has(ref)) secrets.delete(ref);
  };
  // A parked Get returns before its run ends; the run's last change drops its sign-in.
  deps.runs.onChange('actual', dropUnusedSecrets);

  return {
    install: async (options = {}) => {
      // Try again (no options) on a failure card that waits for an answer asks the reconcile again.
      // A new remote connect or a chosen access starts its own run instead.
      if (!options.remote && !options.access && (await deps.runs.retryAnswer('actual'))) return;
      const { remote } = options;
      if (!remote) {
        await deps.runs.install('actual', {
          access: options.access ?? 'read',
          ...(options.makeRoom ? { makeRoom: true } : {}),
        });
        return;
      }
      const secretRef = randomUUID();
      secrets.set(secretRef, {
        ...(remote.password ? { password: remote.password } : {}),
        ...(remote.sessionToken ? { sessionToken: remote.sessionToken } : {}),
        ...(remote.encryptionPassword ? { encryptionPassword: remote.encryptionPassword } : {}),
      });
      starting.add(secretRef);
      try {
        await deps.runs.install('actual', {
          access: remote.access,
          remote: { server: remote.server, slug: remote.slug, syncId: remote.syncId, access: remote.access, replace: remote.replace, secretRef },
        });
      } catch (error) {
        secrets.delete(secretRef);
        throw error;
      } finally {
        starting.delete(secretRef);
      }
      // A run that ended without connecting keeps no sign-in; a waiting run keeps it for its resume.
      dropUnusedSecrets();
    },

    cancel: () => deps.runs.cancel('actual'),

    undo: () =>
      deps.exclusive(async () => {
        await deps.runs.giveUpWaiting('actual');
        // The waiting run is gone, so the sign-in it held can go.
        dropUnusedSecrets();
        check(await deps.run('addon.sh', ['disable', 'actual', '--json']), 'start');
        deps.runs.clear('actual');
      }),

    start: () =>
      deps.exclusive(async () => {
        await deps.runs.giveUpWaiting('actual');
        dropUnusedSecrets();
        const outcome = await deps.service.enable();
        if (outcome.kind !== 'done') throw new Error(`${name} didn’t start: ${outcomeText(outcome)}`);
      }),

    turnOff: () =>
      deps.exclusive(async () => {
        await deps.runs.giveUpWaiting('actual');
        dropUnusedSecrets();
        await stopLocal('stop');
        if (deps.runs.snapshot('actual')?.done) deps.runs.clear('actual');
      }),

    remove: async ({ deleteImages }) => {
      if (deps.isLocalStack()) throw new Error(ADDON_LOCAL_REMOVE_MESSAGE);
      const disconnect = (await deps.service.overview()).budgets.some((b) => !b.local);
      await deps.runs.remove('actual', { deleteImages, disconnect } satisfies ActualRemoveInput);
    },

    snapshot: () => deps.runs.snapshot('actual'),
    onChange: (cb) => deps.runs.onChange('actual', cb),
  };
}
