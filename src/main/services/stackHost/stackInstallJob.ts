import { errorText } from '../../../shared/utils/errorText';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../shared/assistantStackConstants';
import {
  parseSshLocationKey,
  sshLocationLabel,
  type SshStackHostLocation,
} from '../../../shared/types/stackHostLocation';
import { INSTALL_STEP_PLAN, installStepLabel, type StackInstallJobState } from '../../../shared/types/stackLocation';
import { persistDebugLog } from '../../persistDebugLog';
import { getStoredInstallRun, setStoredInstallRun } from '../assistant/AssistantStackStore';
import { defaultSelectionDeps } from './activeStack';
import type { SshConnection } from './sshConnection';
import { isSftpMissing } from './sshStackFiles';
import { reconnectDelayMs, stopsReconnecting } from './reconnectPolicy';
import {
  followStackInstall,
  installStackOverSsh,
  STACK_INSTALL_TIMEOUT_MS,
  StackInstallError,
  type FollowStackInstallDeps,
  type StackInstallDeps,
  type StackInstallResult,
} from './sshStackInstall';
import {
  connectTarget,
  isAuthFailure,
  sshTargetFor,
  type SshStackSelectionDeps,
  type SshStackSelectionFailure,
} from './stackHostSelection';
import { fetchStackRelease, type StackRelease } from './stackRelease';

/**
 * How long an install may go without a new step before **Stop** is offered. A stopped upgrade
 * isn't rolled back, so stopping is only for a run that has stalled.
 */
export const NO_PROGRESS_STOP_MS = 10 * 60_000;

export interface StackInstallJobDeps {
  /** Connects with the location's confirmed host key, refusing any other. */
  connect(location: SshStackHostLocation): Promise<SshConnection>;
  fetchRelease(signal: AbortSignal): Promise<StackRelease>;
  install(deps: StackInstallDeps): Promise<StackInstallResult>;
  /** Follows a run already going on the host, after a reconnect. */
  follow(deps: FollowStackInstallDeps): Promise<StackInstallResult>;
  /** Called with a copy of the state after every change. */
  onChange(state: StackInstallJobState): void;
}

/** A connect that failed, with the reason a stack selection would give, for {@link stopsReconnecting}. */
export class StackConnectError extends Error {
  constructor(
    readonly reason: SshStackSelectionFailure,
    message: string
  ) {
    super(message);
    this.name = 'StackConnectError';
  }
}

/**
 * Connects with the location's confirmed host key, refusing any other. Rejects with
 * {@link StackConnectError}. @internal Exported for tests, which pass their own deps.
 */
export async function connectConfirmed(
  location: SshStackHostLocation,
  selection: SshStackSelectionDeps = defaultSelectionDeps()
): Promise<SshConnection> {
  const signIn = await sshTargetFor(location, selection);
  if ('error' in signIn) throw new StackConnectError(signIn.reason, signIn.error);
  let offered: string | null = null;
  try {
    return await connectTarget(
      signIn.target,
      (fingerprint) => {
        offered = fingerprint;
        return fingerprint === location.hostKeyFingerprint;
      },
      selection
    );
  } catch (error) {
    const message = errorText(error);
    if (offered !== null && offered !== location.hostKeyFingerprint) {
      throw new StackConnectError(location.hostKeyFingerprint ? 'host_key_changed' : 'host_key_unconfirmed', message);
    }
    throw new StackConnectError(isAuthFailure(error) ? 'auth_failed' : 'connect_failed', message);
  }
}

/** Waits `ms`, or less when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

let onChangeDefault: (state: StackInstallJobState) => void = () => {};

/** Where job changes go by default; the IPC layer points it at the renderer. */
export function setStackInstallJobListener(listener: (state: StackInstallJobState) => void): void {
  onChangeDefault = listener;
}

const defaultDeps = (): StackInstallJobDeps => ({
  connect: connectConfirmed,
  fetchRelease: (signal) => fetchStackRelease({ signal }),
  install: installStackOverSsh,
  follow: followStackInstall,
  onChange: (state) => onChangeDefault(state),
});

/** A lost connection to a run that goes on in a known folder, which a reconnect can follow. */
const isFollowable = (error: unknown): error is StackInstallError & { runFolder: string } =>
  error instanceof StackInstallError && error.code === 'connection_lost' && error.runFolder !== null;

let job: StackInstallJobState | null = null;
let abort: AbortController | null = null;
let noProgressTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * The install running, or the last one until a new check clears it. With neither, a run that was
 * being followed when Boundary closed shows as `interrupted`.
 */
export function getStackInstallJob(): StackInstallJobState | null {
  if (job) return structuredClone(job);
  const run = getStoredInstallRun();
  const location = run && parseSshLocationKey(run.key);
  if (!run || !location) return null;
  return {
    key: run.key,
    hostLabel: sshLocationLabel(location),
    host: location.host,
    kind: run.kind,
    version: run.version,
    phase: 'interrupted',
    steps: [],
    stoppable: false,
  };
}

/** Drops a finished job's result, as a new check does. A running job stays. */
export function clearFinishedStackInstallJob(): void {
  if (job && job.phase !== 'running') job = null;
}

/** @internal Vitest only. */
export function resetStackInstallJobForTests(): void {
  if (noProgressTimer) clearTimeout(noProgressTimer);
  noProgressTimer = null;
  abort = null;
  job = null;
}

/** Stops the running install once **Stop** is offered. True when it sent the stop. */
export function stopStackInstall(): boolean {
  if (!job || job.phase !== 'running' || !job.stoppable || !abort) return false;
  persistDebugLog('stack-location', 'install stop', { kind: job.kind });
  abort.abort();
  return true;
}

/** What a job's work gets from {@link runJob}. */
interface JobRun {
  readonly current: StackInstallJobState;
  readonly signal: AbortSignal;
  readonly hostLabel: string;
  /** Marks a step running or done and reports the change. */
  step(id: string, status: 'running' | 'done'): void;
  /** For `install.sh`'s steps: marks the script running, so **Stop** goes to it. */
  onStep: NonNullable<StackInstallDeps['onStep']>;
  /** The connection the job holds; closed when the job ends or a drop replaces it. */
  connection: SshConnection | null;
  /** True once `install.sh` runs, after which stopping goes to it rather than closing the connection. */
  scriptRunning: boolean;
  /** Stores the run so a restart can follow it; the job clears it when it ends. */
  storeRun(run: { runFolder: string; startedAt: number }): void;
  /** Keeps a stored run when the job ends, because the job learnt nothing about it. */
  keepStoredRun(): void;
  /**
   * Follows the run in `runFolder` from line `seenLines` until it ends, reconnecting across
   * drops (see `followAcrossDrops`).
   */
  follow(runFolder: string, seenLines: number, startedAt: number): Promise<StackInstallResult>;
  /** Carries on after a lost connection, as {@link JobRun.follow} does. */
  followAfter(lost: StackInstallError & { runFolder: string }): Promise<StackInstallResult>;
}

/**
 * Runs one job: sets it as the current one, reports its changes, offers **Stop** after the
 * no-progress time, and turns what `work` resolves or throws into the job's result or error.
 */
function runJob(
  location: SshStackHostLocation,
  options: { kind: 'install' | 'upgrade'; version: string; steps: StackInstallJobState['steps'] },
  deps: StackInstallJobDeps,
  work: (run: JobRun) => Promise<StackInstallResult>
): StackInstallJobState {
  const hostLabel = sshLocationLabel(location);
  const key = JSON.stringify(location);
  const current: StackInstallJobState = {
    key,
    hostLabel,
    host: location.host,
    kind: options.kind,
    version: options.version,
    phase: 'running',
    steps: options.steps,
    stoppable: false,
  };
  job = current;
  const controller = new AbortController();
  abort = controller;

  const changed = () => {
    if (job === current) deps.onChange(structuredClone(current));
  };
  const armNoProgress = () => {
    if (noProgressTimer) clearTimeout(noProgressTimer);
    current.stoppable = false;
    noProgressTimer = setTimeout(() => {
      noProgressTimer = null;
      if (current.phase !== 'running') return;
      current.stoppable = true;
      changed();
    }, NO_PROGRESS_STOP_MS);
  };
  // A step starting or ending finishes every step before it, including planned ones the run
  // skipped; a step the plan doesn't name goes after the last one seen.
  const step = (id: string, status: 'running' | 'done') => {
    let index = current.steps.findIndex((s) => s.id === id);
    if (index < 0) {
      const firstWaiting = current.steps.findIndex((s) => s.status === 'waiting');
      index = firstWaiting < 0 ? current.steps.length : firstWaiting;
      current.steps.splice(index, 0, { id, label: installStepLabel(id, hostLabel, current.version), status });
    }
    current.steps.forEach((s, i) => {
      if (i < index) s.status = 'done';
    });
    current.steps[index].status = status;
    armNoProgress();
    changed();
  };

  let storedRun = false;
  const run: JobRun = {
    current,
    signal: controller.signal,
    hostLabel,
    step,
    onStep: ({ step: id, status }) => {
      run.scriptRunning = true;
      persistDebugLog('stack-location', 'install step', { step: id, status });
      step(id, status);
    },
    connection: null,
    scriptRunning: false,
    storeRun: ({ runFolder, startedAt }) => {
      // install.sh is running from here, so stopping must go to it, not just close the connection.
      run.scriptRunning = true;
      storedRun = true;
      setStoredInstallRun({ key, runFolder, kind: current.kind, version: current.version, startedAt });
    },
    keepStoredRun: () => {
      storedRun = false;
    },
    follow: async (runFolder, seenLines, startedAt) => {
      try {
        return await deps.follow({
          connection: run.connection!,
          runFolder,
          hostLabel,
          seenLines,
          startedAt,
          signal: controller.signal,
          onStep: run.onStep,
        });
      } catch (error) {
        if (!isFollowable(error)) throw error;
        return run.followAfter(error);
      }
    },
    /**
     * Reconnects on the stack host backoff after `lost` and follows the same run folder from
     * the line it had reached, until the run ends. A failure waiting won't fix, or the time
     * limit, ends it with `lost`; **Stop** ends it as cancelled without touching the host.
     */
    followAfter: async (lost) => {
      const cancelled = () =>
        new StackInstallError(
          'cancelled',
          `Stopped following the agent stack install on ${hostLabel}. It may still be running there; its output is in ${lost.runFolder}/install.log.`,
          { runFolder: lost.runFolder }
        );
      for (;;) {
        run.connection?.close();
        run.connection = null;
        const since = Date.now();
        const startedAt = lost.startedAt ?? since;
        current.reconnecting = { since, attempts: 0 };
        changed();
        persistDebugLog('stack-location', 'install reconnecting', { seenLines: lost.seenLines });
        while (!run.connection) {
          await pause(reconnectDelayMs(current.reconnecting.attempts), controller.signal);
          if (controller.signal.aborted) throw cancelled();
          if (Date.now() - startedAt >= STACK_INSTALL_TIMEOUT_MS) throw lost;
          try {
            run.connection = await deps.connect(location);
          } catch (error) {
            const reason = error instanceof StackConnectError ? error.reason : 'connect_failed';
            persistDebugLog('stack-location', 'install reconnect attempt', { reason, attempt: current.reconnecting.attempts + 1 });
            if (stopsReconnecting(reason)) throw lost;
            current.reconnecting = { since, attempts: current.reconnecting.attempts + 1 };
            changed();
          }
        }
        // Stopped while connecting: following now would stop install.sh on the host.
        if (controller.signal.aborted) throw cancelled();
        delete current.reconnecting;
        changed();
        persistDebugLog('stack-location', 'install reconnected', { ms: Date.now() - since });
        try {
          return await deps.follow({
            connection: run.connection,
            runFolder: lost.runFolder,
            hostLabel,
            seenLines: lost.seenLines,
            startedAt,
            signal: controller.signal,
            onStep: run.onStep,
          });
        } catch (error) {
          if (!isFollowable(error)) throw error;
          lost = error;
        }
      }
    },
  };

  // Before install.sh runs, stopping can only close the connection (an SFTP upload sees nothing else).
  controller.signal.addEventListener(
    'abort',
    () => {
      if (!run.scriptRunning) run.connection?.close();
    },
    { once: true }
  );

  armNoProgress();
  changed();

  void (async () => {
    try {
      const result = await work(run);
      for (const s of current.steps) s.status = 'done';
      current.phase = 'done';
      current.result = {
        version: result.version,
        needsUser: result.needsUser.map(({ message, version }) => ({ message, version })),
        notices: result.notices.map(({ message, version }) => ({ message, version })),
      };
      persistDebugLog('stack-location', 'install end', { phase: 'done', version: result.version });
    } catch (error) {
      current.phase = 'failed';
      const running = current.steps.find((s) => s.status === 'running')?.id ?? null;
      current.error =
        controller.signal.aborted && !run.scriptRunning
          ? {
              code: 'cancelled',
              message: `Stopped before the install started on ${hostLabel}. Nothing was installed.`,
              step: running,
              logTail: [],
              rolledBack: false,
              backup: null,
              runFolder: null,
            }
          : error instanceof StackInstallError
          ? {
              code: error.code,
              message: error.message,
              step: error.step ?? running,
              logTail: error.logTail,
              rolledBack: error.rolledBack,
              backup: error.backup,
              runFolder: error.runFolder,
            }
          : {
              code: 'failed',
              message: errorText(error),
              step: running,
              logTail: [],
              rolledBack: false,
              backup: null,
              runFolder: null,
            };
      persistDebugLog('stack-location', 'install end', { phase: 'failed', code: current.error.code, version: current.version });
    } finally {
      if (storedRun) setStoredInstallRun(null);
      delete current.reconnecting;
      run.connection?.close();
      if (noProgressTimer) clearTimeout(noProgressTimer);
      noProgressTimer = null;
      current.stoppable = false;
      if (abort === controller) abort = null;
      changed();
    }
  })();

  return current;
}

/**
 * Installs or upgrades the stack at a checked location (remote stack plan, phase 5): downloads
 * and checks the pinned release here, then runs `installStackOverSsh`, which copies it over and
 * follows `install.sh`. Progress goes to `onChange` and stays readable with
 * {@link getStackInstallJob}, so closing Settings loses nothing. Once `install.sh` runs, the run
 * is stored until the job ends, so a restart can follow it ({@link followStoredInstall}). One job
 * at a time.
 */
export function startStackInstall(
  location: SshStackHostLocation,
  options: { kind: 'install' | 'upgrade'; leaveOutModels: boolean },
  deps: StackInstallJobDeps = defaultDeps()
): { ok: true; job: StackInstallJobState } | { ok: false; error: string } {
  if (job?.phase === 'running') return { ok: false, error: `An install is already running on ${job.hostLabel}.` };
  // One stored run at a time: a new one would overwrite it, and may run beside it on the same host.
  const waiting = getStackInstallJob();
  if (waiting?.phase === 'interrupted') {
    return {
      ok: false,
      error: `An install was running on ${waiting.hostLabel} when Boundary closed. Follow it or forget it first.`,
    };
  }
  const hostLabel = sshLocationLabel(location);
  // The pinned release until the download says which it is.
  const version = SOVEREIGN_AGENT_STACK_VERSION;
  persistDebugLog('stack-location', 'install start', { kind: options.kind, leaveOutModels: options.leaveOutModels });
  const current = runJob(
    location,
    {
      kind: options.kind,
      version,
      steps: INSTALL_STEP_PLAN[options.kind].map((id) => ({
        id,
        label: installStepLabel(id, hostLabel, version),
        status: 'waiting' as const,
      })),
    },
    deps,
    async (run) => {
      run.step('download', 'running');
      const fetched = await deps.fetchRelease(run.signal);
      run.current.version = fetched.version;
      run.current.steps[0].label = installStepLabel('download', hostLabel, fetched.version);
      run.step('download', 'done');
      run.step('copy', 'running');
      run.connection = await deps.connect(location);
      try {
        return await deps.install({
          connection: run.connection,
          stackRoot: location.stackFolder,
          hostLabel,
          release: fetched,
          leaveOutModels: options.leaveOutModels,
          signal: run.signal,
          onStep: run.onStep,
          onStarted: run.storeRun,
        });
      } catch (error) {
        if (!isFollowable(error)) throw error;
        return run.followAfter(error);
      }
    }
  );
  return { ok: true, job: structuredClone(current) };
}

/**
 * **Follow it**: connects to the computer a stored run is on and follows its `install.sh` from
 * the first line of its log, reconnecting across drops as a running job does. A run folder that
 * is gone means the run ended and cleaned up; the job fails and the stored run is cleared.
 */
export function followStoredInstall(
  deps: StackInstallJobDeps = defaultDeps()
): { ok: true; job: StackInstallJobState } | { ok: false; error: string } {
  if (job?.phase === 'running') return { ok: false, error: `An install is already running on ${job.hostLabel}.` };
  const stored = getStoredInstallRun();
  const location = stored && parseSshLocationKey(stored.key);
  if (!stored || !location) {
    if (stored) setStoredInstallRun(null);
    return { ok: false, error: 'No install is waiting to be followed.' };
  }
  const hostLabel = sshLocationLabel(location);
  persistDebugLog('stack-location', 'install follow stored', { kind: stored.kind });
  const current = runJob(
    location,
    {
      kind: stored.kind,
      version: stored.version,
      // Boundary's own steps were done before the restart; the log replays install.sh's.
      steps: INSTALL_STEP_PLAN[stored.kind].map((id) => ({
        id,
        label: installStepLabel(id, hostLabel, stored.version),
        status: id === 'download' || id === 'copy' ? ('done' as const) : ('waiting' as const),
      })),
    },
    deps,
    async (run) => {
      // Stopping a followed run stops install.sh, as it does for one started here.
      run.scriptRunning = true;
      run.storeRun(stored);
      try {
        run.connection = await deps.connect(location);
      } catch (error) {
        // Nothing was learnt about the run, so it stays stored for another try.
        run.keepStoredRun();
        throw error;
      }
      try {
        await run.connection.sftp.stat(stored.runFolder);
      } catch (error) {
        if (!isSftpMissing(error)) throw error;
        persistDebugLog('stack-location', 'install follow stored', { runFolder: 'missing' });
        throw new StackInstallError(
          'no_result',
          `The ${stored.kind} on ${hostLabel} isn’t running any more: its run folder is gone, so it ended. Check the connection to see what that computer has now.`
        );
      }
      return run.follow(stored.runFolder, 0, stored.startedAt);
    }
  );
  return { ok: true, job: structuredClone(current) };
}

/**
 * **Forget it**: drops the stored run without following it, for a host that is gone or a run the
 * user has dealt with there. False while a job runs, since that job owns the stored run.
 */
export function forgetStoredInstall(): boolean {
  if (job?.phase === 'running') return false;
  persistDebugLog('stack-location', 'install forget stored', {});
  setStoredInstallRun(null);
  return true;
}
