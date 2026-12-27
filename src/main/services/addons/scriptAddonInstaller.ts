import { throwOutcome } from './addonRunSteps';
import type { AddonFit } from '../../../shared/addonFit';
import { type AddonId, type AddonInstallSnapshot, type AddonStepId, ADDON_LOCAL_REMOVE_MESSAGE, removalStepIds } from '../../../shared/types/addons';
import { Cancelled, StepFailed } from './addonRunState';
import type { AddonRemovalFacts, AddonRemovalPlan, AddonReport, AddonRuns } from './addonRuns';
import { outcomeText, type AddonScriptLine, type AddonScriptOutcome } from './addonScript';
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

export interface ScriptAddonDeps<S> {
  service: S;
  run(
    script: 'addon.sh',
    args: string[],
    options?: { onLine?: (l: AddonScriptLine) => void; timeoutMs?: number }
  ): Promise<AddonScriptOutcome>;
  paths(): { root: string; dataRoot: string };
  checkFit(): Promise<AddonFit>;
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
  check(outcome: AddonScriptOutcome, fallback: AddonStepId, signal?: AbortSignal): void;
  /** `addon.sh disable <id>`, failing as `step`. */
  disable(step: AddonStepId): Promise<void>;
  /** Get as a durable run under the lock: the fit check, then `installWork`. A cancel ends it as cancelled. */
  installRun(): Promise<void>;
  /** Remove as a durable run under the lock, with the steps `removal.plan` names; refused against a local stack. */
  removeRun(): Promise<void>;
}

/** A removal: its plan, journaled before any step runs, and each planned step's work. */
export interface ScriptAddonRemoval {
  plan(): Promise<AddonRemovalPlan>;
  /** One planned step; returns the step's detail when it has one. Throws StepFailed to fail it. */
  step(id: AddonStepId, facts: AddonRemovalFacts): Promise<string | void>;
}

export function createScriptAddonOps<S extends { enable(): Promise<AddonScriptOutcome>; refresh(): Promise<unknown> }>(options: {
  id: AddonId;
  name: string;
  stepOf: Record<string, AddonStepId>;
  deps: ScriptAddonDeps<S>;
  /** What the person reads for a failed Start, or null for the default text. */
  failureText?(outcome: AddonScriptOutcome): string | null;
  /**
   * Turn off's own run, under the lock, in place of `disable`; null to run `disable`. Undo after a
   * failed Get uses it too, so an add-on kept on by something else (Todo lists' remote list
   * stores) stays on.
   */
  turnOffWork?(): Promise<AddonScriptOutcome | null>;
  /** Get's work after the fit check. A run resumed at launch calls it too, with no click. */
  installWork(signal: AbortSignal): Promise<void>;
  removal: ScriptAddonRemoval;
}): ScriptAddonOps {
  const { id, name, stepOf, deps } = options;
  const overMessage = `${name} doesn’t fit on ${THIS_HOST}. Free engine memory or disk, then try again.`;
  /** The running step's reporter, while a Get or Remove step runs. */
  let reporter: AddonReport | null = null;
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
    fit: async (signal) => {
      const fit = await deps.checkFit();
      if (signal.aborted) throw new Cancelled();
      if (fit.verdict === 'over') throw new StepFailed('check', overMessage, []);
    },
    start: (signal, report) => reporting(report, () => options.installWork(signal)),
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
   * view has it, else `fallback`. Throws Cancelled when `signal` aborted.
   */
  const check = (outcome: AddonScriptOutcome, fallback: AddonStepId, signal?: AbortSignal): void =>
    throwOutcome(outcome, fallback, stepOf, (step) => Boolean(deps.runs.snapshot(id)?.steps.some((s) => s.id === step)), signal);

  const disable = async (step: AddonStepId): Promise<void> =>
    check(await deps.run('addon.sh', ['disable', id, '--json'], { timeoutMs: 600_000, onLine }), step);

  /** Throws when a run outside the progress view didn't end with `done`. */
  const expectDone = (outcome: AddonScriptOutcome, what: string): void => {
    if (outcome.kind === 'done') return;
    throw new Error(options.failureText?.(outcome) ?? `${name} ${what}: ${outcomeText(outcome)}`);
  };

  return {
    name,
    onLine,
    check,
    disable,
    installRun: () => deps.runs.install(id),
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
        const own = await options.turnOffWork?.();
        if (own) check(own, 'start');
        else await disable('start');
        deps.runs.clear(id);
      }),
    start: () =>
      deps.exclusive(async () => {
        await deps.runs.giveUpWaiting(id);
        expectDone(await deps.service.enable(), 'didn’t start');
      }),
    turnOff: () =>
      deps.exclusive(async () => {
        await deps.runs.giveUpWaiting(id);
        const outcome =
          (await options.turnOffWork?.()) ?? (await deps.run('addon.sh', ['disable', id, '--json'], { timeoutMs: 600_000 }));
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
export function scriptAddonInstallerOf(ops: ScriptAddonOps): ScriptAddonRuns & { install(): Promise<void>; remove(): Promise<void> } {
  return {
    install: () => ops.installRun(),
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
  install(): Promise<void>;
  /** `disable` when on, then `remove <id> --delete-data`. */
  remove(): Promise<void>;
}

/**
 * Todo lists', n8n's and LightRAG's installers. `afterEnable` runs after Get and Turn on worked,
 * `afterDisable` after Turn off and after a removal; neither throws.
 */
export function createEnableRemoveInstaller<S extends { enable(o?: { onLine?: (l: AddonScriptLine) => void }): Promise<AddonScriptOutcome>; refresh(): Promise<unknown> }>(options: {
  id: AddonId;
  name: string;
  stepOf: Record<string, AddonStepId>;
  deps: ScriptAddonDeps<S>;
  isEnabled(): Promise<boolean>;
  afterEnable(): Promise<void>;
  afterDisable(): Promise<void>;
  turnOffWork?(): Promise<AddonScriptOutcome | null>;
}): EnableRemoveInstaller {
  const { id, deps, isEnabled, afterEnable, afterDisable } = options;
  // The closures reach `ops`, which is assigned before any run can call them.
  const ops: ScriptAddonOps = createScriptAddonOps({
    ...options,
    installWork: async (signal) => {
      ops.check(await deps.service.enable({ onLine: ops.onLine }), 'start', signal);
      await afterEnable();
    },
    removal: {
      plan: async () => ({ steps: removalStepIds(id, {}), facts: {} }),
      step: async (step) => {
        if (step === 'stop') {
          if (await isEnabled()) await ops.disable('stop');
        } else if (step === 'delete-data') {
          ops.check(
            await deps.run('addon.sh', ['remove', id, '--delete-data', '--json'], { timeoutMs: 600_000, onLine: ops.onLine }),
            'delete-data'
          );
          await afterDisable();
        }
      },
    },
  });

  return {
    install: () => ops.installRun(),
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
