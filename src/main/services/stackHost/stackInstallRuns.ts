/**
 * The SSH stack install host (ADR 0085): its own engine over the shared journal, scope `app`, so
 * a run for a location that isn't the active stack resumes on its own. The host waits on an `ssh`
 * resource fed by the connector, keeps the page's `StackInstallJobState` current from the progress
 * bridge, and offers Stop, Give up and Try again.
 */
import { createRuns, type RunEvent, type Runs, type RunStore, type RunView } from 'durable-runs';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../shared/assistantStackConstants';
import { parseSshLocationKey, sshLocationLabel, type SshStackHostLocation } from '../../../shared/types/stackHostLocation';
import type { RunProgressView } from '../../../shared/types/runs';
import {
  INSTALL_STEP_PLAN,
  installStepLabel,
  type StackInstallJobState,
  type StackInstallStartResult,
} from '../../../shared/types/stackLocation';
import { errorText } from '../../../shared/utils/errorText';
import { isRecord } from '../../../shared/utils/isRecord';
import { persistDebugLog } from '../../persistDebugLog';
import { getStoredInstallRun, clearStoredInstallRun, type StoredInstallRun } from '../assistant/AssistantStackStore';
import { createRunProgress, type RunProgress } from '../runs/runProgress';
import { getRunJournal } from '../runs/runJournal';
import { createHostWork, createQuitSuspension, cachedRunInput, hostEngineOptions, logRunEvent, released } from '../runs/runHostKit';
import type { RunHost } from '../runs/runHosts';
import type { SshConnection } from './sshConnection';
import {
  followStackInstall,
  hasInstallLog,
  launchStackInstall,
  readInstalledStack,
  removeRunFolder,
  runFolderExists,
  STACK_INSTALL_TIMEOUT_MS,
} from './sshStackInstall';
import { connectConfirmed } from './stackConnect';
import { createStackInstallConnector, type StackInstallConnector } from './stackInstallConnector';
import { jobStateOf } from './stackInstallJobView';
import {
  STACK_INSTALL,
  STACK_INSTALL_DEDUPE,
  stackInstallDefinition,
  stackInstallProgress,
  type StackInstallRunDeps,
  type StackInstallRunInput,
} from './stackInstallRunKind';
import { fetchStackRelease } from './stackRelease';

/**
 * How long an install may go without a new step before **Stop** is offered. A stopped upgrade
 * isn't rolled back, so stopping is only for a run that has stalled.
 */
export const NO_PROGRESS_STOP_MS = 10 * 60_000;

export interface StackInstallRuns extends RunHost {
  /** Creates the engine, adopts a stored `installRun` and sweeps once. Idempotent. */
  open(): void;
  start(
    location: SshStackHostLocation,
    options: { kind: 'install' | 'upgrade'; leaveOutModels: boolean }
  ): Promise<StackInstallStartResult>;
  /** The newest install run's state, or null. */
  job(): StackInstallJobState | null;
  onJob(listener: (state: StackInstallJobState) => void): () => void;
  /** Stops the run once **Stop** is offered. False when it isn't. */
  stop(): boolean;
  /** Gives up a run waiting for its connection or an answer, or one reconnecting inside a step. */
  giveUp(): Promise<boolean>;
  /** Try again on a run waiting for an answer. */
  retry(): Promise<boolean>;
  /** Dismisses the ended run, as a new check does. */
  clearFinished(): void;
  /** A run is executing; one waiting for a connection or an answer isn't (it is no obstacle to a location switch). */
  installRunning(): boolean;
  /** From quit: step outcomes after this are never journaled; the run resumes on the next launch. */
  suspendForQuit(): void;
  settled(): Promise<void>;
}

const STOPPED_UNEXPECTEDLY = 'The install stopped unexpectedly.';

const GIVE_UP_FIRST = (hostLabel: string): string =>
  `An install on ${hostLabel} is waiting to reconnect. Give it up first.`;

export function createStackInstallRuns(options: {
  store: RunStore;
  connect(location: SshStackHostLocation): Promise<SshConnection>;
  deps?: Partial<StackInstallRunDeps>;
  readStoredRun(): StoredInstallRun | null;
  clearStoredRun(): void;
  log(message: string, data: Record<string, unknown>): void;
  now?: () => number;
}): StackInstallRuns {
  const { log } = options;
  const now = options.now ?? Date.now;
  const work = createHostWork(log);
  const listeners = new Set<(state: StackInstallJobState) => void>();
  /** Each run's input, kept past the engine's listing so an ended run still names its host. */
  const inputs = new Map<string, StackInstallRunInput>();
  /** Runs this process started: their first connect is one attempt, not the backoff. */
  const startedHere = new Set<string>();
  /** Runs Give up was asked on while still executing, which the bridge sees as a stop. */
  const gaveUp = new Set<string>();
  let starting = false;
  let provisional: { runId: string; state: StackInstallJobState } | null = null;
  let engine: Runs | null = null;
  /** Adoption of a stored run, which `start` waits for so it can't race it. */
  // eslint-disable-next-line no-restricted-syntax -- marks when adoption is done; nothing queues on it
  let adoption: Promise<void> = Promise.resolve();
  let bridge: RunProgress | null = null;
  let lastJob = 'null';
  let progressKey: string | null = null;
  let progressTimer: ReturnType<typeof setTimeout> | null = null;
  let stoppable = false;
  const { suspended, suspendForQuit } = createQuitSuspension(log, () => {
    if (progressTimer) clearTimeout(progressTimer);
    progressTimer = null;
  });

  const { track } = work;

  const connector: StackInstallConnector = createStackInstallConnector({
    connect: options.connect,
    onAnswer: () => {
      if (engine && !suspended()) track(engine.nudge('ssh'), 'nudge');
    },
    onChange: () => emitJob(),
    log,
    now,
  });

  const deps: StackInstallRunDeps = {
    fetchRelease: (signal) => fetchStackRelease({ signal }),
    launch: launchStackInstall,
    follow: followStackInstall,
    hasInstallLog,
    runFolderExists,
    removeRunFolder,
    readInstalled: (connection, stackRoot) => readInstalledStack(connection.sftp, stackRoot),
    reconnect: (signal, deadline) => connector.reconnect(signal, deadline),
    report: (runId, scope, report) => {
      if (bridge) bridge.report(runId, scope, report);
      else scope.report(report);
    },
    suspended,
    now,
    ...options.deps,
  };

  const liveView = (): RunProgressView | null =>
    bridge?.list().find((view) => view.kind === STACK_INSTALL && !view.ended) ?? null;

  const inputOf = (runId: string): StackInstallRunInput | null => cachedRunInput(inputs, engine, runId);

  /** Re-arms the no-progress timer when the running step changed. */
  function watchProgress(view: RunProgressView | null): void {
    const key = view && !view.ended ? `${view.runId}:${view.steps.find((s) => s.status === 'running')?.id ?? ''}` : null;
    if (key === progressKey) return;
    progressKey = key;
    if (progressTimer) clearTimeout(progressTimer);
    progressTimer = null;
    stoppable = false;
    if (key === null || suspended()) return;
    progressTimer = setTimeout(() => {
      progressTimer = null;
      stoppable = true;
      emitJob();
    }, NO_PROGRESS_STOP_MS);
  }

  function job(): StackInstallJobState | null {
    const view = bridge?.list().find((v) => v.kind === STACK_INSTALL) ?? null;
    if (view) {
      const input = inputOf(view.runId);
      if (input) {
        const current = !view.ended;
        return jobStateOf(view, input, {
          reconnecting: current ? connector.reconnecting() : null,
          stoppable: current && stoppable,
          gaveUp: gaveUp.has(view.runId),
        });
      }
    }
    return provisional ? structuredClone(provisional.state) : null;
  }

  function emitJob(): void {
    if (provisional && bridge?.view(provisional.runId)) provisional = null;
    const state = job();
    const text = JSON.stringify(state);
    if (text === lastJob) return;
    lastJob = text;
    if (state) for (const listener of [...listeners]) listener(structuredClone(state));
  }

  function onViews(): void {
    watchProgress(liveView());
    emitJob();
  }

  function onEvent(event: RunEvent): void {
    logRunEvent(event, engine, work, log);
    const { runId } = event;
    bridge?.onEvent(event);
    // The engine wrote nothing and the row stays live; the next launch resumes it. This view ends now.
    if (event.type === 'store.write_failed' && runId) {
      bridge?.markLost(runId, STOPPED_UNEXPECTEDLY);
      connector.reset();
      watchProgress(liveView());
      emitJob();
    }
    if (event.type === 'run.finished') {
      startedHere.delete(runId ?? '');
      connector.reset();
      watchProgress(liveView());
      emitJob();
    }
    // `need` parks with no step: connect to the run's location, once for a first start, on the backoff for a resume.
    if (event.type === 'run.parked' && event.step === undefined && runId && engine && !suspended()) {
      const first = starting;
      track(beginFor(runId, first), 'connect');
    }
  }

  /**
   * Begins the connector for a run waiting on `ssh`. Only the first park of a run this process
   * started is one attempt; every later park, and every run found after a relaunch, backs off.
   */
  async function beginFor(runId: string, first: boolean): Promise<void> {
    const runs = engine;
    if (!runs || suspended()) return;
    const found = await runs.get(runId);
    if (!found || found.run.kind !== STACK_INSTALL || found.run.waitingFor !== 'ssh' || !isRecord(found.run.input)) return;
    // Give up or a finish may have landed while the row was read.
    if (found.run.status !== 'waiting' || gaveUp.has(runId) || suspended()) return;
    const input = found.run.input as unknown as StackInstallRunInput;
    inputs.set(runId, input);
    const launched = found.steps.find((step) => step.key === 'launch' && step.status === 'completed')?.result;
    const launchedAt = isRecord(launched) && typeof launched.startedAt === 'number' ? launched.startedAt : null;
    const since = launchedAt ?? input.adopted?.startedAt ?? found.run.createdAt;
    const once = first || startedHere.has(runId);
    startedHere.delete(runId);
    connector.begin(input.location, once ? 'once' : 'backoff', since + STACK_INSTALL_TIMEOUT_MS);
    emitJob();
  }

  /** Runs left waiting for `ssh` by an earlier process: the engine's sweep skips them while the resource is null. */
  async function resumeWaiting(runs: Runs): Promise<void> {
    await runs.ready;
    const rows = (await runs.list({ live: true })).filter(
      (row) => row.kind === STACK_INSTALL && row.status === 'waiting' && row.waitingFor === 'ssh'
    );
    for (const row of rows) await beginFor(row.id, false);
  }

  async function liveRows(): Promise<RunView[]> {
    const runs = open();
    await runs.ready;
    return (await runs.list({ live: true })).filter((row) => row.kind === STACK_INSTALL);
  }

  async function adopt(runs: Runs): Promise<void> {
    await runs.ready;
    const stored = options.readStoredRun();
    if (!stored) return;
    const location = parseSshLocationKey(stored.key);
    if (!location) {
      log('install adopt dropped', { reason: 'unreadable key' });
      options.clearStoredRun();
      return;
    }
    const live = (await runs.list({ live: true })).some((row) => row.kind === STACK_INSTALL);
    if (live) {
      log('install adopt dropped', { reason: 'run live' });
      options.clearStoredRun();
      return;
    }
    const input: StackInstallRunInput = {
      location,
      kind: stored.kind,
      leaveOutModels: false,
      adopted: { runFolder: stored.runFolder, startedAt: stored.startedAt, version: stored.version },
    };
    // The key is cleared after the start: a crash between leaves it, and the dedupe key stops a second run.
    const row = await runs.start(STACK_INSTALL, input, { dedupeKey: STACK_INSTALL_DEDUPE, subjects: [JSON.stringify(location)] });
    inputs.set(row.id, input);
    log('install adopted', { kind: stored.kind });
    options.clearStoredRun();
  }

  function open(): Runs {
    if (engine) return engine;
    const runs = createRuns({
      store: options.store,
      definitions: [stackInstallDefinition(deps)],
      resources: { ssh: () => connector.resource() },
      scope: () => 'app',
      onEvent,
      ...hostEngineOptions(options.now),
    });
    engine = runs;
    bridge = createRunProgress({ runs, types: [stackInstallProgress] });
    bridge.subscribe(onViews);
    adoption = adopt(runs).catch((error: unknown) => log('run host error', { what: 'adopt', error: errorText(error) }));
    track(adoption.then(() => resumeWaiting(runs)), 'resume waiting');
    return runs;
  }

  async function settled(): Promise<void> {
    await work.settled(engine, bridge);
  }

  async function start(
    location: SshStackHostLocation,
    startOptions: { kind: 'install' | 'upgrade'; leaveOutModels: boolean }
  ): Promise<StackInstallStartResult> {
    const runs = open();
    await adoption;
    const [existing] = await liveRows();
    if (existing) {
      const input = existing.input as unknown as StackInstallRunInput | undefined;
      const label = input?.location ? sshLocationLabel(input.location) : sshLocationLabel(location);
      if (existing.status === 'waiting') return { success: false, error: GIVE_UP_FIRST(label) };
      return { success: false, error: `An install is already running on ${label}.` };
    }
    const hostLabel = sshLocationLabel(location);
    const input: StackInstallRunInput = { location, kind: startOptions.kind, leaveOutModels: startOptions.leaveOutModels };
    log('install start', { kind: startOptions.kind, leaveOutModels: startOptions.leaveOutModels });
    starting = true;
    let row;
    try {
      row = await runs.start(STACK_INSTALL, input, { dedupeKey: STACK_INSTALL_DEDUPE, subjects: [JSON.stringify(location)] });
    } finally {
      starting = false;
    }
    startedHere.add(row.id);
    inputs.set(row.id, input);
    // The pinned release until the download says which it is.
    const version = SOVEREIGN_AGENT_STACK_VERSION;
    const state: StackInstallJobState = {
      key: JSON.stringify(location),
      host: location.host,
      kind: startOptions.kind,
      version,
      phase: 'running',
      steps: INSTALL_STEP_PLAN[startOptions.kind].map((id) => ({
        id,
        label: installStepLabel(id, hostLabel, version),
        status: id === 'download' ? ('running' as const) : ('waiting' as const),
      })),
      stoppable: false,
    };
    if (!bridge?.view(row.id)) provisional = { runId: row.id, state };
    emitJob();
    return { success: true, job: structuredClone(job() ?? state) };
  }

  /** Ends a run that is executing while the connector backs off under it: nothing reaches install.sh. */
  function giveUpWhileReconnecting(runId: string, progress: RunProgress): Promise<void> {
    gaveUp.add(runId);
    const stopping = progress.stop(runId);
    track(stopping, 'give up');
    connector.reset();
    return stopping;
  }

  function stop(): boolean {
    const view = liveView();
    if (!view || !bridge || view.stopping || view.status !== 'running') return false;
    if (connector.reconnecting()) {
      log('install stop', { runId: view.runId, by: 'reconnect' });
      void giveUpWhileReconnecting(view.runId, bridge);
      emitJob();
      return true;
    }
    if (!stoppable) return false;
    log('install stop', { runId: view.runId });
    track(bridge.stop(view.runId), 'stop');
    return true;
  }

  async function giveUp(): Promise<boolean> {
    const [row] = await liveRows();
    if (!row || !bridge) return false;
    const progress = bridge;
    if (row.status === 'waiting') {
      // Reset only once the run is gone: if the connection answered meanwhile, the run is using it.
      const gone = await progress.giveUp(row.id);
      if (gone) {
        connector.reset();
        log('run given up', { runId: row.id, kind: row.kind });
        emitJob();
      }
      return gone;
    }
    // A drop inside a step: the connector is backing off under the run, so stopping it ends the wait.
    if (row.status === 'running' && connector.reconnecting()) {
      await giveUpWhileReconnecting(row.id, progress);
      // A reconcile that couldn't reconnect answers `unknown`, which parks the run for an answer: end it.
      const runs = open();
      const ended = await runs.wait(row.id);
      if (ended.status === 'waiting') {
        await released(runs, row.id);
        await progress.giveUp(row.id);
      }
      log('run given up', { runId: row.id, kind: row.kind, by: 'reconnect' });
      emitJob();
      return true;
    }
    return false;
  }

  async function retry(): Promise<boolean> {
    const [row] = await liveRows();
    if (!row || !bridge || row.status !== 'waiting' || row.waitingFor !== 'answer') return false;
    log('run retried', { runId: row.id, kind: row.kind });
    await bridge.retry(row.id);
    return true;
  }

  const api: StackInstallRuns = {
    open: () => {
      open();
    },
    start,
    job,
    onJob: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop,
    giveUp,
    retry,
    clearFinished: () => {
      const view = bridge?.list().find((v) => v.kind === STACK_INSTALL && v.ended);
      if (!view) return;
      bridge!.dismiss(view.runId);
      inputs.delete(view.runId);
      gaveUp.delete(view.runId);
    },
    installRunning: () => {
      if (provisional !== null) return true;
      const status = liveView()?.status;
      return status === 'pending' || status === 'running';
    },
    suspendForQuit,
    settled,
    progress: () => bridge,
    stopRun: (runId) => {
      if (liveView()?.runId !== runId || !stop()) throw new Error('Nothing here can be stopped now.');
    },
    retryRun: async (runId) => {
      const [row] = await liveRows();
      if (row?.id !== runId || !(await retry())) throw new Error('Start the install again from Settings.');
    },
    giveUpRun: async (runId) => {
      const [row] = await liveRows();
      if (row?.id !== runId || !(await giveUp())) throw new Error('That run can’t be given up now.');
    },
  };
  return api;
}

let shared: StackInstallRuns | null = null;

/** The app's install host: the shared journal, and the location's confirmed host key for every connect. */
export function getStackInstallRuns(): StackInstallRuns {
  shared ??= createStackInstallRuns({
    store: getRunJournal(),
    connect: connectConfirmed,
    readStoredRun: getStoredInstallRun,
    clearStoredRun: clearStoredInstallRun,
    log: (message, data) => persistDebugLog('stack-location', message, data),
  });
  return shared;
}
