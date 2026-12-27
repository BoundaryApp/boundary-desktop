/**
 * The engine creation host (ADR 0085): its own engine over the shared journal, scope `engine`.
 * `PodmanMachineService.ensureRunning` hands it the creation of a missing machine and waits on it
 * for a creation the last launch left unfinished. The engine opens on the first resolve, because
 * the run needs that resolve's Podman paths and env, which aren't journaled.
 */
import { createRuns, type RunEvent, type RunRow, type Runs, type RunStore } from 'durable-runs';
import { persistDebugLog } from '../../persistDebugLog';
import { createHostWork, createQuitSuspension, hostEngineOptions, logRunEvent, QUITTING_TEXT } from '../runs/runHostKit';
import type { UnlistedRunHost } from '../runs/runHosts';
import { getRunJournal } from '../runs/runJournal';
import {
  ENGINE_CREATE,
  ENGINE_CREATE_DEDUPE,
  ENGINE_CREATE_SCOPE,
  engineCreateDefinition,
  type EngineCreateResult,
} from './engineCreateRunKind';
import type { CreatingService, MachineCreator, MachineProgressCallback } from './PodmanMachineService';
import { ContainerRuntimeUnavailableError } from './types';

export interface EngineCreateRuns extends MachineCreator, UnlistedRunHost {
  /** From launch, in the primary instance only: until then creation runs directly, unjournaled. */
  enable(): void;
  /** From quit: ends a running `machine init`, and no outcome is journaled after it. */
  suspendForQuit(): void;
  settled(): Promise<void>;
}

/** A run waiting for an answer: its reconcile couldn't read the machine list or remove a half-made machine. */
export const UNANSWERED_TEXT = 'Couldn’t check or remove the container engine the last launch left half made.';

export function createEngineCreateRuns(options: {
  store: () => RunStore;
  log(message: string, data: Record<string, unknown>): void;
}): EngineCreateRuns {
  const { log } = options;
  const work = createHostWork(log);
  let enabled = false;
  let engine: Runs | null = null;
  /** The latest resolve's service and progress line, which the run's steps use. */
  let current: { service: CreatingService; report: MachineProgressCallback } | null = null;
  /** Aborts a running init at quit. */
  const quit = new AbortController();
  const { suspended, suspendForQuit } = createQuitSuspension(log, () => quit.abort());
  /**
   * Rejects at quit. A suspended step never ends, so a resolve waiting on its run would hang and
   * hold up quit's compose stop, which waits on the same resolve.
   */
  const quitting = new Promise<never>((_resolve, reject) => {
    quit.signal.addEventListener('abort', () => reject(new ContainerRuntimeUnavailableError(QUITTING_TEXT)), {
      once: true,
    });
  });
  // Nothing may be waiting on it at quit; an unhandled rejection would be logged as a crash.
  quitting.catch((): void => undefined);
  const untilQuit = <T>(work: Promise<T>): Promise<T> => Promise.race([work, quitting]);

  function using(service: CreatingService, report: MachineProgressCallback) {
    current = { service, report };
  }

  function serviceNow(): CreatingService {
    if (!current) throw new Error('No container engine resolve is running.');
    return current.service;
  }

  function onEvent(event: RunEvent): void {
    logRunEvent(event, engine, work, log);
  }

  function open(): Runs {
    if (engine) return engine;
    engine = createRuns({
      store: options.store(),
      definitions: [
        engineCreateDefinition({
          listed: () => serviceNow().isListed(),
          remove: () => serviceNow().removeMachine(),
          create: ({ restarted, signal }) => {
            if (!current) return Promise.reject(new Error('No container engine resolve is running.'));
            const { service, report } = current;
            return service.createMachine(report, {
              restarted,
              signal: AbortSignal.any([signal, quit.signal]),
            });
          },
          suspended,
          log,
        }),
      ],
      scope: () => ENGINE_CREATE_SCOPE,
      onEvent,
      ...hostEngineOptions(),
    });
    return engine;
  }

  async function liveRuns(runs: Runs): Promise<RunRow[]> {
    await runs.ready;
    return (await runs.list({ live: true })).filter((row) => row.kind === ENGINE_CREATE);
  }

  /** The run's result once it ends, or its failure as the resolve's error. */
  async function outcome(runs: Runs, runId: string): Promise<EngineCreateResult> {
    const ended = await runs.wait(runId);
    if (ended.status === 'completed') {
      const output = (await runs.output(runId)) as EngineCreateResult | null;
      return { started: Boolean(output?.started) };
    }
    if (ended.status === 'waiting') throw new ContainerRuntimeUnavailableError(UNANSWERED_TEXT);
    throw new ContainerRuntimeUnavailableError(
      ended.error?.message ?? `Creating the container engine ended ${ended.status}.`
    );
  }

  return {
    enable: () => {
      enabled = true;
    },

    async settle(service, report) {
      if (!enabled) return;
      if (suspended()) throw new ContainerRuntimeUnavailableError(QUITTING_TEXT);
      using(service, report);
      const runs = open();
      return untilQuit(settleLive(runs));
    },

    async create(service, report) {
      if (!enabled) return service.createMachine(report);
      if (suspended()) throw new ContainerRuntimeUnavailableError(QUITTING_TEXT);
      using(service, report);
      const runs = open();
      return untilQuit(
        (async () => {
          await runs.ready;
          const row = await runs.start(ENGINE_CREATE, service.createInput(), {
            dedupeKey: ENGINE_CREATE_DEDUPE,
            subjects: [service.createInput().machineName],
          });
          log('engine create start', { runId: row.id });
          return outcome(runs, row.id);
        })()
      );
    },

    suspendForQuit,
    // Not in the run list: the resolve waiting on the creation reports its progress.
    progress: () => null,

    settled: () => work.settled(engine),
  };

  /** Waits for each creation the last launch left live; a run waiting for an answer is asked again. */
  async function settleLive(runs: Runs): Promise<void> {
    for (const row of await liveRuns(runs)) {
      // A reconcile that couldn't tell: this resolve (Try again, or a new launch) asks it again.
      if (row.status === 'waiting' && row.waitingFor === 'answer') {
        log('engine create retried', { runId: row.id });
        await runs.retry(row.id);
        // `retry` launches the reconcile without waiting for it; `wait` would still read `waiting`.
        await runs.settled();
      }
      log('engine create resumed', { runId: row.id });
      await outcome(runs, row.id);
    }
  }
}

let shared: EngineCreateRuns | null = null;

/** The app's engine creation host, on the shared journal. */
export function getEngineCreateRuns(): EngineCreateRuns {
  shared ??= createEngineCreateRuns({
    store: getRunJournal,
    log: (message, data) => persistDebugLog('runtime', message, data),
  });
  return shared;
}
