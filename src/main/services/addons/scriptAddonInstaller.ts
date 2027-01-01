import { throwOutcome } from './addonRunSteps';
import { type AddonId, type AddonInstallSnapshot, type AddonStepId, ADDON_LOCAL_REMOVE_MESSAGE, removalStepIds } from '../../../shared/types/addons';
import { Cancelled, CancelFailed, StepFailed, errorLines } from './addonRunState';
import { ADDON_ENTRIES } from './addonCatalog';
import { checkFitMakingRoom, type AddonFitStepDeps } from './addonFitStep';
import { releasePendingReservation } from './engineMakeRoom';
import type { AddonGetInput, AddonRemovalFacts, AddonRemovalPlan, AddonReport, AddonRuns } from './addonRuns';
import { errorText } from '../../../shared/utils/errorText';
import { ADDON_LOCK_WAIT_MS, outcomeError, outcomeText, type AddonRunOptions, type AddonScriptLine, type AddonScriptOutcome, type EnableOptions } from './addonScript';
import { THIS_HOST } from '../../thisHost';

/** `addon.sh`'s `setup` lines and `error.step`, as the progress view names them. */
export const SCRIPT_STEP_OF: Record<string, AddonStepId> = {
  pull: 'start',
  flags: 'start',
  start: 'start',
  stop: 'stop',
  reload: 'setup',
  delete: 'delete-data',
};

// What Bitwarden's and email's installers share: both turn an add-on on with `addon.sh enable`,
// off with `addon.sh disable`, and report the steps in the progress view's snapshot shape. Get and
// Remove run as durable runs on `deps.runs`, which resumes them on the next launch, so the work
// each run does is given when the ops are created rather than with the click.

export interface ScriptAddonDeps<S> extends AddonFitStepDeps {
  service: S;
  run(
    script: 'addon.sh',
    args: string[],
    options?: AddonRunOptions
  ): Promise<AddonScriptOutcome>;
  paths(): { root: string; dataRoot: string };
  isLocalStack(): boolean;
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  log(message: string, data: Record<string, unknown>): void;
  /** The durable host Get and Remove run on (addonRuns.ts). */
  runs: AddonRuns;
}

/** The runs both installers expose besides `install` and `remove`. */
export interface ScriptAddonRuns {
  cancel(): void;
  /** After a failed Get: `addon.sh disable`. Accounts stay. */
  undo(): Promise<void>;
  /** The stopped card's Start: `enable`. */
  start(): Promise<void>;
  /** `addon.sh disable`: the add-on stops and accounts stay. */
  turnOff(): Promise<void>;
  snapshot(): AddonInstallSnapshot | null;
  onChange(cb: (s: AddonInstallSnapshot) => void): () => void;
}

export interface ScriptAddonOps extends ScriptAddonRuns {
  name: string;
  /** Reports the step a line names, so the progress view marks it running and the steps before it done. */
  onLine(line: AddonScriptLine): void;
  check(outcome: AddonScriptOutcome, fallback: AddonStepId): void;
  /** `addon.sh disable <id>`, failing as `step`. */
  disable(step: AddonStepId): Promise<void>;
  /**
   * Get as a durable run under the lock: the fit check, with Make room when asked, then `installWork`. A cancel stops the
   * script, turns the add-on off again and ends the run as cancelled; one that was on before the
   * Get stays on.
   */
  installRun(input?: AddonGetInput): Promise<void>;
  /** Remove as a durable run under the lock, with the steps `removal.plan` names; refused against a local stack. */
  removeRun(): Promise<void>;
}

/** The two calls the installers make on an add-on's service. */
interface EnableService {
  enable(options?: EnableOptions): Promise<AddonScriptOutcome>;
  refresh(): Promise<unknown>;
}

/** Which add-on an installer is for. `stepOf` names `addon.sh`'s steps as the progress view has them. */
interface ScriptAddonIdentity<S> {
  id: AddonId;
  name: string;
  stepOf: Record<string, AddonStepId>;
  deps: ScriptAddonDeps<S>;
}

/** A removal: its plan, journaled before any step runs, and each planned step's work. */
export interface ScriptAddonRemoval {
  plan(): Promise<AddonRemovalPlan>;
  /** One planned step; returns the step's detail when it has one. Throws StepFailed to fail it. */
  step(id: AddonStepId, facts: AddonRemovalFacts): Promise<string | void>;
}

export function createScriptAddonOps<S extends EnableService>(options: ScriptAddonIdentity<S> & {
  /** What the person reads for a failed Start, or null for the default text. */
  failureText?(outcome: AddonScriptOutcome): string | null;
  /**
   * Turn off's own run, under the lock, in place of `disable`; null to run `disable`. Undo after a
   * failed Get uses it too, so an add-on kept on by something else (Todo lists' remote list
   * stores) stays on.
   */
  turnOffWork?(): Promise<AddonScriptOutcome | null>;
  /** Wraps the work of a Get that turns the add-on on, its rollback included, for one whose image Boundary updates. */
  atOfferedVersion?<T>(work: () => Promise<T>): Promise<T>;
  /** After a cancelled Get turned the add-on off again. Never throws. */
  afterRollback?(): Promise<void>;
  /** Whether what Get turns on is on already, read once before the first attempt and journaled. */
  isOn(): Promise<boolean>;
  /**
   * Get's work after the fit check. A run resumed at launch calls it too, with no click. `signal`
   * stops its script; there is none when the add-on was on before the Get.
   */
  installWork(signal?: AbortSignal): Promise<void>;
  removal: ScriptAddonRemoval;
}): ScriptAddonOps {
  const { id, name, stepOf, deps } = options;
  /** `addon.sh` waited ADDON_LOCK_WAIT_MS for the config lock and still couldn't take it. */
  const busyMessage = `${name}: another add-on change is still running on the agent stack. Try again when it finishes.`;
  const overMessage = `${name} doesn’t fit on ${THIS_HOST}. Free engine memory or disk, then try again.`;
  /** The running step's reporter, while a Get or Remove step runs. */
  let reporter: AddonReport | null = null;

  /**
   * Get's work, and what a Cancel does to it. `addon.sh enable` can be stopped part way: on SIGTERM
   * it stops the step's processes, writes the flags back and stops the services it started. It
   * doesn't once its last step is over, and it leaves Hermes as it is, so the add-on is turned off
   * afterwards either way. One that was on before the Get is left to finish, since stopping it
   * could leave services down that were running (ADR 0046 §3).
   */
  const getOrRollBack = async (signal: AbortSignal, wasOn: boolean): Promise<void> => {
    if (wasOn) {
      try {
        return await options.installWork();
      } catch (error) {
        // After a Cancel only a CancelFailed is shown as the failure it is.
        if (signal.aborted && error instanceof StepFailed) throw new CancelFailed(error.step, error.message, error.logTail);
        throw error;
      }
    }
    try {
      await options.installWork(signal);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    if (!signal.aborted) return;
    try {
      await turnOffAgain();
    } catch (error) {
      throw new CancelFailed(
        error instanceof StepFailed ? error.step : 'start',
        `Cancelled, but ${name} couldn’t be turned off again: ${errorText(error)}`,
        error instanceof StepFailed ? error.logTail : errorLines(error)
      );
    }
    await options.afterRollback?.();
    throw new Cancelled();
  };
  /** One that is on already keeps its version: a new one comes with its update. */
  const get = (signal: AbortSignal, wasOn: boolean): Promise<void> => {
    const work = () => getOrRollBack(signal, wasOn);
    return options.atOfferedVersion && !wasOn ? options.atOfferedVersion(work) : work();
  };
  const reporting = async <T,>(report: AddonReport, work: () => Promise<T>): Promise<T> => {
    reporter = report;
    try {
      return await work();
    } finally {
      reporter = null;
    }
  };

  deps.runs.register(id, {
    exclusive: (work) => deps.exclusive(work),
    fit: async (input, signal, report) => {
      const fit = await checkFitMakingRoom(ADDON_ENTRIES[id], deps, input, signal, report);
      if (fit.verdict === 'over') throw new StepFailed('check', overMessage, []);
    },
    isOn: () => options.isOn(),
    start: (signal, report, { wasOn }) => reporting(report, () => get(signal, wasOn)),
    getEnded: () => releasePendingReservation(id),
    planRemoval: () => options.removal.plan(),
    removalStep: (step, facts, report) => reporting(report, () => options.removal.step(step, facts)),
    refresh: () => void deps.service.refresh(),
  });

  const onLine = (line: AddonScriptLine) => {
    if (line.phase !== 'setup' && line.phase !== 'pull') return;
    const step = line.phase === 'pull' ? 'start' : stepOf[typeof line.step === 'string' ? line.step : ''];
    if (step) reporter?.(step === 'setup' ? { step, detail: 'Updating the agents’ tools' } : { step });
  };

  /**
   * Throws the outcome as a failed step: the error's own step (through `stepOf`) when the progress
   * view has it, else `fallback`.
   */
  const check = (outcome: AddonScriptOutcome, fallback: AddonStepId): void => {
    if (outcomeError(outcome) === 'busy') throw new StepFailed(fallback, busyMessage, []);
    throwOutcome(outcome, fallback, stepOf, (step) => Boolean(deps.runs.snapshot(id)?.steps.some((s) => s.id === step)));
  };

  const disable = async (step: AddonStepId): Promise<void> =>
    check(await deps.run('addon.sh', ['disable', id, '--json'], { onLine, lockWaitMs: ADDON_LOCK_WAIT_MS }), step);

  /** Undo's work, and a cancelled Get's: Turn off's own when it has one, else `disable`. */
  const turnOffAgain = async (): Promise<void> => {
    const own = await options.turnOffWork?.();
    if (own) check(own, 'start');
    else await disable('start');
  };

  /** Throws when a run outside the progress view didn't end with `done`. */
  const expectDone = (outcome: AddonScriptOutcome, what: string): void => {
    if (outcome.kind === 'done') return;
    if (outcomeError(outcome) === 'busy') throw new Error(busyMessage);
    throw new Error(options.failureText?.(outcome) ?? `${name} ${what}: ${outcomeText(outcome)}`);
  };

  return {
    name,
    onLine,
    check,
    disable,
    installRun: (input) => deps.runs.install(id, input),
    removeRun: async () => {
      if (deps.isLocalStack()) throw new Error(ADDON_LOCAL_REMOVE_MESSAGE);
      await deps.runs.remove(id);
    },
    cancel: () => deps.runs.cancel(id),
    // Each gives up a Get or Remove waiting for the stack first, so it can't resume afterwards and
    // undo what the person just did.
    undo: () =>
      deps.exclusive(async () => {
        await deps.runs.giveUpWaiting(id);
        await turnOffAgain();
        deps.runs.clear(id);
      }),
    start: () =>
      deps.exclusive(async () => {
        await deps.runs.giveUpWaiting(id);
        expectDone(await deps.service.enable({ lockWaitMs: ADDON_LOCK_WAIT_MS }), 'didn’t start');
      }),
    turnOff: () =>
      deps.exclusive(async () => {
        await deps.runs.giveUpWaiting(id);
        const outcome =
          (await options.turnOffWork?.()) ?? (await deps.run('addon.sh', ['disable', id, '--json'], { lockWaitMs: ADDON_LOCK_WAIT_MS }));
        deps.log('disable', { outcome: outcome.kind, error: outcome.kind === 'error' ? outcome.error : null });
        expectDone(outcome, 'didn’t turn off');
        if (deps.runs.snapshot(id)?.done) deps.runs.clear(id);
        void deps.service.refresh();
      }),
    snapshot: () => deps.runs.snapshot(id),
    onChange: (cb) => deps.runs.onChange(id, cb),
  };
}

/** The installer methods every script add-on gives straight from its ops. */
export function scriptAddonInstallerOf(ops: ScriptAddonOps): ScriptAddonRuns & { install(input?: AddonGetInput): Promise<void>; remove(): Promise<void> } {
  return {
    install: (input) => ops.installRun(input),
    cancel: ops.cancel,
    undo: ops.undo,
    start: ops.start,
    turnOff: ops.turnOff,
    remove: () => ops.removeRun(),
    snapshot: ops.snapshot,
    onChange: ops.onChange,
  };
}

/** An add-on whose Get is `enable` alone and whose removal is `disable`, then `remove --delete-data`. */
export interface EnableRemoveInstaller extends ScriptAddonRuns {
  install(input?: AddonGetInput): Promise<void>;
  /** `disable` when on, then `remove <id> --delete-data`. */
  remove(): Promise<void>;
}

/** Data Boundary keeps outside what the stack's manifest names, so `remove --delete-data` leaves it. */
export interface OwnAddonData {
  /** Before the script deletes anything. Throws StepFailed when `delete` would refuse. */
  check(): Promise<void>;
  /** After the script deleted its part. Throws StepFailed. */
  delete(): Promise<void>;
}

/**
 * Todo lists', n8n's and LightRAG's installers. `afterEnable` runs after Get and Turn on worked,
 * `afterDisable` after Turn off, a removal and a cancelled Get; neither throws.
 */
export function createEnableRemoveInstaller<S extends EnableService>(options: ScriptAddonIdentity<S> & {
  isEnabled(): Promise<boolean>;
  /** What Get turns on is on already; `isEnabled` unless given. */
  isOn?(): Promise<boolean>;
  afterEnable(): Promise<void>;
  afterDisable(): Promise<void>;
  /** Deleted with the stack's part in a removal, and only there. */
  ownData?: OwnAddonData;
  /** After a removal deleted the data. Never throws. */
  afterDeleteData?(): Promise<void>;
  atOfferedVersion?<T>(work: () => Promise<T>): Promise<T>;
  turnOffWork?(): Promise<AddonScriptOutcome | null>;
}): EnableRemoveInstaller {
  const { id, deps, isEnabled, afterEnable, afterDisable } = options;
  // The closures reach `ops`, which is assigned before any run can call them.
  const ops: ScriptAddonOps = createScriptAddonOps({
    ...options,
    isOn: options.isOn ?? isEnabled,
    afterRollback: afterDisable,
    installWork: async (signal) => {
      ops.check(await deps.service.enable({ onLine: ops.onLine, signal, lockWaitMs: ADDON_LOCK_WAIT_MS }), 'start');
      if (!signal?.aborted) await afterEnable();
    },
    removal: {
      plan: async () => ({ steps: removalStepIds(id, {}), facts: {} }),
      step: async (step) => {
        if (step === 'stop') {
          if (await isEnabled()) await ops.disable('stop');
        } else if (step === 'delete-data') {
          await options.ownData?.check();
          ops.check(
            await deps.run('addon.sh', ['remove', id, '--delete-data', '--json'], { onLine: ops.onLine, lockWaitMs: ADDON_LOCK_WAIT_MS }),
            'delete-data'
          );
          await options.ownData?.delete();
          await options.afterDeleteData?.();
          await afterDisable();
        }
      },
    },
  });

  return {
    install: (input) => ops.installRun(input),
    cancel: ops.cancel,
    undo: async () => {
      await ops.undo();
      // Only an add-on with its own Turn off work (Todo lists) has agent state that Undo changes:
      // its afterDisable syncs the kept list stores or drops their keys.
      if (options.turnOffWork) await afterDisable();
    },
    start: async () => {
      await ops.start();
      await afterEnable();
    },
    turnOff: async () => {
      await ops.turnOff();
      await afterDisable();
    },
    remove: () => ops.removeRun(),
    snapshot: ops.snapshot,
    onChange: ops.onChange,
  };
}
