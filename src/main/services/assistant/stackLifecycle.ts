/**
 * The stack's lifecycle snapshot and its emitters: what the start-up screen, the quit overlay and
 * the service cards read. Also holds the current start's timer and download tally.
 */
import {
  createLifecycleSnapshot,
  isLifecycleWaveBoundary,
  mergeServiceProgress,
  mergeServicesById,
  seedServiceProgress,
  type ServiceCardStatus,
} from '../../../shared/assistantStackLifecycle';
import { applyComposeProgressEvent, markStackReadyAfterEnsure, parseComposeProgressLine } from './composeEvents';
import { summarizeDownload, tallyDownload, type DownloadTally } from '../../../shared/startupDownload';
import type { AddonId } from '../../../shared/types/addons';
import type {
  AssistantStackLifecycleSnapshot,
  AssistantStackLifecycleStage,
  AssistantStackServiceProgress,
} from '../../../shared/types/assistantStack';
import { installedAddonsHere } from '../addons/addonComposeState';
import { persistDebugLog } from '../../persistDebugLog';
import { errorText } from '../../../shared/utils/errorText';
import { getStartRuns, recordStartRun } from './AssistantStackStore';
import { isLocalAssistantStackMode } from './localStackMode';
import { StartTimer } from './startTimer';

type AssistantStackLifecycleListener = (snapshot: AssistantStackLifecycleSnapshot) => void;

let lifecycleSnapshot: AssistantStackLifecycleSnapshot = createLifecycleSnapshot('idle');

const lifecycleListeners = new Set<AssistantStackLifecycleListener>();

/**
 * Calls `listener` after every lifecycle change, in the order listeners were added. The renderer's
 * broadcast is added first (`registerAssistantStackHandlers`), before the run hosts open. Adding a
 * listener again does nothing. Returns the unsubscribe.
 */
export function onAssistantStackLifecycle(listener: AssistantStackLifecycleListener): () => void {
  lifecycleListeners.add(listener);
  return () => {
    lifecycleListeners.delete(listener);
  };
}

// The last readiness a check saw, so a change reaches the renderer without it polling.
let lastReady: boolean | null = null;
let readyCallback: ((ready: boolean) => void) | null = null;

export function setAssistantStackReadyCallback(callback: ((ready: boolean) => void) | null): void {
  readyCallback = callback;
}

export function getAssistantStackLifecycle(): AssistantStackLifecycleSnapshot {
  return lifecycleSnapshot;
}

/**
 * Notify renderer that quit has begun before teardown work runs. A local stack is left
 * running, so there is nothing to wait on and no quit overlay to show.
 */
export function announceAssistantStackStopping(): void {
  if (isLocalAssistantStackMode()) return;
  setLifecycle(
    createLifecycleSnapshot('stopping', {
      message: 'Quit requested — stopping assistant containers…',
      services: seedServiceProgress(lastInstalledAddons, { state: 'working', phase: 'stopping', statusText: 'Stopping…', progress: 0.15 }),
    })
  );
}

/**
 * Puts the stack in its starting state while Boundary restarts the engine to make room for an
 * add-on (ADR 0055 §3), so the start-up screen shows instead of the quit overlay.
 */
export function announceAssistantStackMakingRoom(message: string): void {
  setLifecycle(
    createLifecycleSnapshot('starting', {
      message,
      stage: 'provision',
      stageStartedAt: Date.now(),
      services: seedServiceProgress(lastInstalledAddons, { state: 'working', phase: 'working', statusText: message, progress: 0.1 }),
    })
  );
}

export function emitProgress(message: string): void {
  if (lifecycleSnapshot.message !== message) {
    setLifecycle({ ...lifecycleSnapshot, message });
  } else {
    setLifecycle({ ...lifecycleSnapshot, updatedAt: Date.now() });
  }
}

export function emitStage(
  stage: AssistantStackLifecycleStage,
  message: string,
  options?: { services?: AssistantStackServiceProgress[] }
): void {
  const now = Date.now();
  const stageChanged = lifecycleSnapshot.stage !== stage;
  setLifecycle({
    ...lifecycleSnapshot,
    phase:
      lifecycleSnapshot.phase === 'idle' || lifecycleSnapshot.phase === 'stopped'
        ? 'starting'
        : lifecycleSnapshot.phase === 'ready' && stage !== 'ready'
          ? 'starting'
          : lifecycleSnapshot.phase,
    stage,
    stageStartedAt: stageChanged ? now : (lifecycleSnapshot.stageStartedAt ?? now),
    message,
    ...(options?.services ? { services: options.services } : {}),
  });
}

/** The stack is up: keep this start's timings for the next start's bar and estimate. */
export function finishStartTimer(): void {
  if (!startTimer) return;
  startTimer.reach('stackUp');
  const { kind, reached } = startTimer.timing();
  recordStartRun(kind, reached);
  persistDebugLog('assistant-stack', 'start-up milestones', { kind, reached });
}

/**
 * One debug-log line per finished start-up stage, to tune the start-up screen's
 * progress curves (ADR 0029) from real runs.
 */
function logStageTiming(
  prev: AssistantStackLifecycleSnapshot,
  next: AssistantStackLifecycleSnapshot
): void {
  if (!prev.stage || !prev.stageStartedAt || prev.phase !== 'starting') return;
  if (next.stage === undefined || next.stage === prev.stage) return;
  persistDebugLog('assistant-stack', 'start-up stage finished', {
    stage: prev.stage,
    next: next.stage,
    ms: Date.now() - prev.stageStartedAt,
    firstRun: startIsFirstRun,
    ...(prev.download ? { downloadedBytes: prev.download.receivedBytes } : {}),
  });
}

export function setLifecycle(snapshot: AssistantStackLifecycleSnapshot): void {
  const prev = lifecycleSnapshot;
  const reset = isLifecycleWaveBoundary(prev.phase, snapshot.phase);
  const services =
    reset || prev.services.length === 0
      ? snapshot.services
      : mergeServicesById(prev.services, snapshot.services, `setLifecycle:${prev.phase}→${snapshot.phase}`);
  const stageChanged =
    snapshot.stage !== undefined && snapshot.stage !== prev.stage;
  logStageTiming(prev, snapshot);
  lifecycleSnapshot = {
    ...snapshot,
    services,
    updatedAt: snapshot.updatedAt ?? Date.now(),
    stageStartedAt: stageChanged
      ? (snapshot.stageStartedAt ?? Date.now())
      : (snapshot.stageStartedAt ?? prev.stageStartedAt),
    stage: snapshot.stage ?? prev.stage,
    startTiming: snapshot.phase === 'starting' ? startTimer?.timing() : undefined,
  };
  for (const listener of lifecycleListeners) {
    try {
      listener(lifecycleSnapshot);
    } catch (error) {
      persistDebugLog('assistant-stack', 'lifecycle listener threw', { error: errorText(error) });
    }
  }
}

/**
 * The installed add-ons as last read from the stack's files, for the quit and make-room
 * announcements, which must not wait for a read.
 */
let lastInstalledAddons: AddonId[] = [];

/** {@link seedServiceProgress} over the add-ons installed now. */
export async function seedInstalledServices(status?: ServiceCardStatus): Promise<AssistantStackServiceProgress[]> {
  lastInstalledAddons = await installedAddonsHere();
  return seedServiceProgress(lastInstalledAddons, status);
}

/**
 * A card for each container the installed add-ons run, keeping the state the lifecycle's current
 * card for it has. The current cards alone can miss add-ons: the idle and error snapshots that no
 * start has filled carry the core cards only.
 */
export async function currentOrSeededServices(): Promise<AssistantStackServiceProgress[]> {
  const current = new Map(getAssistantStackLifecycle().services.map((service) => [service.containerName, service]));
  return (await seedInstalledServices()).map((seeded) => current.get(seeded.containerName) ?? seeded);
}

export function markAllServicesDone(
  services: AssistantStackServiceProgress[],
  phase: 'ready' | 'stopped'
): AssistantStackServiceProgress[] {
  const statusText = phase === 'ready' ? 'Ready' : 'Stopped';
  return services.map((service) =>
    mergeServiceProgress(service, { state: 'done', phase, statusText, progress: 1 }, `markAllDone:${service.containerName}`)
  );
}

/** The current start's milestones; replaced when an ensure begins. */
let startTimer: StartTimer | null = null;
/** Layer bytes for the current start; reset when an ensure begins. */
let downloadTally: DownloadTally = {};
/** Whether the current start includes host setup, for the stage-timing log. */
let startIsFirstRun = false;

export function handleProgressLine(line: string): void {
  const event = parseComposeProgressLine(line);
  if (!event) return;
  const nextServices = applyComposeProgressEvent(lifecycleSnapshot.services, event);
  const nextTally = tallyDownload(downloadTally, event);
  if (nextServices === lifecycleSnapshot.services && nextTally === downloadTally) return;
  downloadTally = nextTally;
  setLifecycle({
    ...lifecycleSnapshot,
    services: nextServices,
    download: summarizeDownload(downloadTally),
  });
}

/** Starts a new start's timer and download tally. `firstRun` is a start that includes host setup. */
export function beginStartRun(firstRun: boolean): void {
  downloadTally = {};
  startIsFirstRun = firstRun;
  startTimer = new StartTimer(firstRun ? 'firstRun' : 'relaunch', getStartRuns);
}

/** The current start's milestones, or null before the first ensure. */
export function currentStartTimer(): StartTimer | null {
  return startTimer;
}

/** Whether the current start includes host setup. */
export function isFirstRunStart(): boolean {
  return startIsFirstRun;
}

/** Records a readiness check's answer, telling the ready callback when it changed. */
export function noteReadiness(ready: boolean): void {
  if (ready === lastReady) return;
  lastReady = ready;
  readyCallback?.(ready);
}

/** The ready snapshot every successful start or apply ends with. */
export function readySnapshot(
  message: string,
  services: AssistantStackServiceProgress[]
): AssistantStackLifecycleSnapshot {
  return createLifecycleSnapshot('ready', { message, stage: 'ready', services: markStackReadyAfterEnsure(services) });
}

/** Every card done and marked ready, over the add-ons installed now. */
export async function seedReadyServices(): Promise<AssistantStackServiceProgress[]> {
  return markAllServicesDone(await seedInstalledServices(), 'ready');
}

/** An error snapshot at the error stage. `services` is left out when not given, as before. */
export function errorSnapshot(
  message: string,
  options: { services?: AssistantStackServiceProgress[]; errorKind?: AssistantStackLifecycleSnapshot['errorKind'] } = {}
): AssistantStackLifecycleSnapshot {
  return createLifecycleSnapshot('error', {
    message,
    error: message,
    ...(options.errorKind ? { errorKind: options.errorKind } : {}),
    stage: 'error',
    ...(options.services ? { services: options.services } : {}),
  });
}

export const lifecycleTestHooks = {
  setSnapshot(snapshot: AssistantStackLifecycleSnapshot): void {
    lifecycleSnapshot = snapshot;
  },
  /** The snapshot back to idle and no start timer. */
  resetSnapshot(): void {
    lifecycleSnapshot = createLifecycleSnapshot('idle');
    startTimer = null;
  },
  resetReady(): void {
    lastReady = null;
    readyCallback = null;
  },
  /** Every module-level variable back to its value at import. */
  resetAll(): void {
    lifecycleTestHooks.resetSnapshot();
    lifecycleTestHooks.resetReady();
    lifecycleListeners.clear();
    downloadTally = {};
    startIsFirstRun = false;
  },
};
