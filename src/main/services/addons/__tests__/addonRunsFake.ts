import type { RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { type AddonId, type AddonStepId, removalStepIds } from '../../../../shared/types/addons';
import type { ImagesToRemove } from '../addonRemoval';
import type { AddonReport } from '../addonRunSteps';
import type {
  ActualGetInput,
  ActualRunner,
  ConnectCheck,
  StepNotes,
  TwentyGetInput,
  TwentyRemovalPlan,
  TwentyRemoveInput,
  TwentyRunner,
} from '../addonRunKinds';
import { Cancelled, StepFailed } from '../addonRunState';
import { createAddonRuns, type AddonGetInput, type AddonRemovalFacts, type AddonRemovalPlan, type AddonRunner, type AddonRuns } from '../addonRuns';

/** A host on a store of the test's choosing (memory by default), with the stack's readiness in hand. */
export function createTestAddonRuns(
  store: RunStore = memoryStore(),
  overrides: { scope?: () => string; ready?: boolean; now?: () => number } = {}
): {
  runs: AddonRuns;
  store: RunStore;
  setStackReady(ready: boolean): void;
  log: Array<{ message: string; data: Record<string, unknown> }>;
} {
  let ready = overrides.ready ?? true;
  const listeners = new Set<() => void>();
  const log: Array<{ message: string; data: Record<string, unknown> }> = [];
  const runs = createAddonRuns({
    store,
    scope: overrides.scope ?? (() => 'test'),
    stackReady: () => ready,
    onStackChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    log: (message, data) => log.push({ message, data }),
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  return {
    runs,
    store,
    setStackReady(next) {
      ready = next;
      for (const listener of listeners) listener();
    },
    log,
  };
}

/** A gate a fake step waits on until the test opens it. */
export function gate(): { wait: Promise<void>; open(): void; reached: Promise<void>; arrive(): void } {
  let open!: () => void;
  let arrive!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  return { wait, open, reached, arrive };
}

type Behaviour = 'ok' | 'throw' | { fail: StepFailed } | { block: ReturnType<typeof gate>; then?: 'ok' | { fail: StepFailed } };

export interface FakeRunnerScript {
  fit?: Behaviour;
  start?: Behaviour;
  wasOn?: boolean;
  plan?: AddonRemovalPlan | Error;
  removal?: Partial<Record<AddonStepId, Behaviour | { detail: string }>>;
  exclusive?: Error;
}

export type FakeRunner = AddonRunner & { calls: string[]; refreshes: number; asked: AddonGetInput[]; ended: number };

/** An add-on runner whose work records its calls in order. */
export function fakeRunner(id: AddonId, script: FakeRunnerScript = {}): FakeRunner {
  const calls: string[] = [];
  const behave = async (name: string, behaviour: Behaviour | undefined, signal?: AbortSignal): Promise<void> => {
    if (!behaviour || behaviour === 'ok') return;
    if (behaviour === 'throw') throw new Error(`${name} threw`);
    if ('fail' in behaviour) throw behaviour.fail;
    behaviour.block.arrive();
    await behaviour.block.wait;
    if (signal?.aborted) throw new Cancelled();
    if (behaviour.then && behaviour.then !== 'ok') throw behaviour.then.fail;
  };
  const runner: FakeRunner = {
    calls,
    refreshes: 0,
    asked: [],
    ended: 0,
    getEnded: () => {
      runner.ended += 1;
    },
    exclusive: async (work) => {
      if (script.exclusive) throw script.exclusive;
      return work();
    },
    fit: (input, signal, _report) => {
      runner.asked.push({ ...(input.makeRoom ? { makeRoom: true } : {}) });
      calls.push('fit');
      return behave('fit', script.fit, signal);
    },
    isOn: async () => script.wasOn ?? false,
    start: (signal, _report, _before) => {
      calls.push('start');
      return behave('start', script.start, signal);
    },
    planRemoval: async () => {
      calls.push('plan');
      if (script.plan instanceof Error) throw script.plan;
      return script.plan ?? { steps: ['stop', 'delete-data'], facts: {} };
    },
    removalStep: async (step: AddonStepId, facts: AddonRemovalFacts, _report) => {
      calls.push(`${step} ${JSON.stringify(facts)}`);
      const behaviour = script.removal?.[step];
      if (behaviour && typeof behaviour === 'object' && 'detail' in behaviour) return behaviour.detail;
      await behave(step, behaviour as Behaviour | undefined);
    },
    refresh: () => {
      runner.refreshes += 1;
    },
  };
  return runner;
}

/** A Twenty runner whose steps record their calls; `enable` reports the download's bytes and returns them as notes. */
export function fakeTwentyRunner(
  script: { enable?: Behaviour; removal?: Partial<Record<AddonStepId, Behaviour>>; images?: ImagesToRemove } = {}
): TwentyRunner & { calls: string[]; ended: number } {
  const calls: string[] = [];
  const runner = {
    calls,
    ended: 0,
    exclusive: <T,>(work: () => Promise<T>) => work(),
    check: async () => {
      calls.push('check');
    },
    enable: async (_input: TwentyGetInput, signal: AbortSignal, report: AddonReport): Promise<StepNotes> => {
      calls.push('enable');
      report({ step: 'download', bytes: { done: 5, total: 10 } });
      await behaveOn(script.enable, signal);
      report({ step: 'setup' });
      return { download: { bytes: { done: 10, total: 10 } } };
    },
    getEnded: () => {
      runner.ended += 1;
    },
    planRemoval: async (input: TwentyRemoveInput): Promise<TwentyRemovalPlan> => {
      calls.push('plan');
      return { steps: removalStepIds('twenty', input), images: script.images ?? { images: ['img'], error: null } };
    },
    removalStep: async (id: AddonStepId, input: TwentyRemoveInput, _plan: TwentyRemovalPlan, signal: AbortSignal): Promise<StepNotes | void> => {
      if (input.skip?.includes(id)) return;
      calls.push(id);
      await behaveOn(script.removal?.[id], signal);
      if (id === 'delete-images') return { 'delete-images': { detail: 'Kept img.', extra: { kept: ['img'] } } };
    },
    refresh: (): void => undefined,
  };
  return runner;
}

/** An Actual runner over a fake store of connected budgets. */
export function fakeActualRunner(
  script: { connect?: Behaviour; connected?: () => Promise<ConnectCheck> } = {}
): ActualRunner & { calls: string[]; rows: Set<string>; ended: number } {
  const calls: string[] = [];
  const rows = new Set<string>();
  const slugOf = (input: ActualGetInput) => input.remote?.slug ?? 'budget';
  const runner: ReturnType<typeof fakeActualRunner> = {
    calls,
    rows,
    ended: 0,
    getEnded: () => {
      runner.ended += 1;
    },
    exclusive: (work) => work(),
    check: async () => {
      calls.push('check');
    },
    enable: async () => {
      calls.push('enable');
    },
    connect: async (input, signal) => {
      calls.push('connect');
      await behaveOn(script.connect, signal);
      rows.add(slugOf(input));
      return { connect: { detail: `Agents see it as budget-${slugOf(input)}` } };
    },
    connected:
      script.connected ??
      (async (input) => (rows.has(slugOf(input)) ? { happened: true, detail: `Agents see it as budget-${slugOf(input)}` } : { happened: false })),
    planRemoval: async (input) => ({ steps: removalStepIds('actual', { deleteImages: input.deleteImages }), remote: false, images: { images: [], error: null } }),
    removalStep: async (id) => {
      calls.push(id);
    },
    refresh: () => undefined,
  };
  return runner;
}

async function behaveOn(behaviour: Behaviour | undefined, signal: AbortSignal): Promise<void> {
  if (!behaviour || behaviour === 'ok') return;
  if (behaviour === 'throw') throw new Error('threw');
  if ('fail' in behaviour) throw behaviour.fail;
  behaviour.block.arrive();
  await behaviour.block.wait;
  if (signal.aborted) throw new Cancelled();
  if (behaviour.then && behaviour.then !== 'ok') throw behaviour.then.fail;
}
