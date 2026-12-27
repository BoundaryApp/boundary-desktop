import {
  BOUNDARY_ASSISTANT_CONTAINER_NAMES,
  BOUNDARY_CONTAINERS,
  type BoundaryContainerId,
} from './assistantStackConstants';
import type { AddonId } from './types/addons';
import type {
  AssistantStackErrorKind,
  AssistantStackLifecyclePhase,
  AssistantStackLifecycleSnapshot,
  AssistantStackLifecycleStage,
  AssistantStackServicePhase,
  AssistantStackServiceProgress,
} from './types/assistantStack';
import { isOneOf } from './utils/isOneOf';

/** A card's state, phase, text and fill, written together so the phase never goes stale. */
export type ServiceCardStatus = Pick<AssistantStackServiceProgress, 'state' | 'phase' | 'statusText' | 'progress'>;

export type BoundaryAssistantContainerName = BoundaryContainerId;

/** Cards for containers that run only while an add-on is installed, by add-on. */
const ADDON_ONLY_CONTAINERS: Partial<Record<AddonId, ReadonlySet<string>>> = {
  // The `automation` profile, which comes from the n8n add-on.
  n8n: new Set(['boundary-n8n']),
  // The `rag` profile (see LIGHTRAG_COMPOSE_SERVICES; the MCP sidecar has no card).
  lightrag: new Set(['boundary-lightrag', 'boundary-lightrag-neo4j']),
};

/**
 * One card per container the stack runs with `installedAddons` on, all showing `status`. With
 * no add-ons it gives the core containers only, which is what a snapshot shows before main has
 * read which add-ons are installed.
 */
export function seedServiceProgress(
  installedAddons: readonly AddonId[],
  status: ServiceCardStatus = { state: 'pending', phase: 'queued', statusText: 'Queued…', progress: 0.05 }
): AssistantStackServiceProgress[] {
  const hidden = new Set<string>();
  for (const [addon, containers] of Object.entries(ADDON_ONLY_CONTAINERS)) {
    if (!isOneOf(installedAddons, addon)) for (const id of containers) hidden.add(id);
  }
  return BOUNDARY_CONTAINERS.filter(({ id }) => !hidden.has(id)).map(({ id, title }) => ({
    id,
    containerName: id,
    title,
    ...status,
  }));
}

function defaultStageForPhase(
  phase: AssistantStackLifecyclePhase
): AssistantStackLifecycleStage | undefined {
  if (phase === 'ready') return 'ready';
  if (phase === 'error') return 'error';
  if (phase === 'idle' || phase === 'stopped') return 'idle';
  return undefined;
}

/** What each service card shows in a fresh snapshot for the stack's phase. */
const PHASE_DEFAULTS: Record<AssistantStackLifecyclePhase, ServiceCardStatus> = {
  idle: { state: 'pending', phase: 'idle', statusText: 'Idle', progress: 0 },
  starting: { state: 'pending', phase: 'queued', statusText: 'Queued…', progress: 0.05 },
  ready: { state: 'done', phase: 'ready', statusText: 'Ready', progress: 1 },
  stopping: { state: 'pending', phase: 'stopping', statusText: 'Stopping…', progress: 0 },
  stopped: { state: 'done', phase: 'stopped', statusText: 'Stopped', progress: 1 },
  error: { state: 'error', phase: 'failed', statusText: 'Error', progress: 0 },
};

export function createLifecycleSnapshot(
  phase: AssistantStackLifecyclePhase,
  options?: {
    message?: string;
    error?: string;
    errorKind?: AssistantStackErrorKind;
    services?: AssistantStackServiceProgress[];
    stage?: AssistantStackLifecycleStage;
    stageStartedAt?: number;
  }
): AssistantStackLifecycleSnapshot {
  const now = Date.now();
  const stage = options?.stage ?? defaultStageForPhase(phase);

  return {
    phase,
    stage,
    stageStartedAt: options?.stageStartedAt ?? (stage ? now : undefined),
    updatedAt: now,
    message: options?.message,
    error: options?.error,
    ...(options?.errorKind ? { errorKind: options.errorKind } : {}),
    // Core cards only: main passes its own cards once it knows which add-ons are installed.
    services: options?.services ?? seedServiceProgress([], PHASE_DEFAULTS[phase]),
  };
}

/** Progress ceilings for a single monotonic start bar (100% = healthy/ready). */
export const PROGRESS = {
  queued: 0.05,
  siblingQueued: 0.08,
  /** Local-image checkpoint, not create/start progress. */
  imageCached: 0.2,
  pullMin: 0.2,
  pullMax: 0.55,
  /** A layer that is downloading, with no byte counts to place it in the pull band. */
  pullDownloading: 0.4,
  /** A layer that is extracting or pulling, with no byte counts. */
  pullStep: 0.28,
  /** An image event whose text names no pull step. */
  pullOther: 0.3,
  pulled: 0.55,
  /** A service row (not an image row) that reports a pull. */
  servicePulling: 0.35,
  /** A service row Compose reports as Working without a step we recognise. */
  working: 0.55,
  /** A service row whose status and text we don't recognise. */
  unrecognised: 0.45,
  creating: 0.65,
  created: 0.7,
  starting: 0.8,
  started: 0.85,
  healthy: 1,
  failed: 1,
  stopping: 0.4,
  stopped: 1,
} as const;

/**
 * High-water mark for a single service fill. Never returns a value below `previous`.
 * Logs when a writer attempted a regression (dev visibility; production still clamps).
 */
export function monotonicProgress(
  previous: number,
  next: number,
  context?: string
): number {
  const prev = Number.isFinite(previous) ? previous : 0;
  const nxt = Number.isFinite(next) ? next : 0;
  if (nxt + 1e-6 < prev) {
    if (typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production') {
      console.error('[assistant-stack] progress regression blocked', {
        previous: prev,
        next: nxt,
        context: context ?? 'unknown',
      });
    }
    return prev;
  }
  return Math.max(prev, nxt);
}

export function mergeServiceProgress(
  existing: AssistantStackServiceProgress,
  patch: ServiceCardStatus,
  context?: string
): AssistantStackServiceProgress {
  return {
    ...existing,
    ...patch,
    id: existing.id,
    containerName: existing.containerName,
    title: existing.title,
    progress: monotonicProgress(
      existing.progress,
      patch.progress,
      context ?? `merge:${existing.containerName}`
    ),
  };
}

/** Merge incoming service list onto previous by container id; progress never decreases. */
export function mergeServicesById(
  previous: AssistantStackServiceProgress[],
  incoming: AssistantStackServiceProgress[],
  context?: string
): AssistantStackServiceProgress[] {
  const prevById = new Map(previous.map((s) => [s.containerName, s]));
  const seen = new Set<string>();
  const merged = incoming.map((next) => {
    seen.add(next.containerName);
    const prev = prevById.get(next.containerName);
    if (!prev) return next;
    return mergeServiceProgress(prev, next, context ?? 'mergeServicesById');
  });
  for (const prev of previous) {
    if (!seen.has(prev.containerName)) {
      merged.push(prev);
    }
  }
  // Preserve stable catalog order when possible.
  const order = new Map(
    BOUNDARY_ASSISTANT_CONTAINER_NAMES.map((name, i) => [name, i])
  );
  merged.sort(
    (a, b) => (order.get(a.containerName as BoundaryAssistantContainerName) ?? 99) -
      (order.get(b.containerName as BoundaryAssistantContainerName) ?? 99)
  );
  return merged;
}

/**
 * True when progress high-water may reset (new start ensure or enter stop wave).
 * Same-wave updates (e.g. starting→ready, stopping→stopped) must merge fills.
 */
export function isLifecycleWaveBoundary(
  from: AssistantStackLifecyclePhase,
  to: AssistantStackLifecyclePhase
): boolean {
  const startish = (p: AssistantStackLifecyclePhase): boolean =>
    p === 'idle' || p === 'starting' || p === 'ready' || p === 'error';
  const stopish = (p: AssistantStackLifecyclePhase): boolean =>
    p === 'stopping' || p === 'stopped';
  if (startish(from) && stopish(to)) return true;
  if (stopish(from) && startish(to)) return true;
  // New ensure seed from a terminal / idle start phase.
  if ((from === 'idle' || from === 'ready' || from === 'error') && to === 'starting') {
    return true;
  }
  return false;
}

/** Phases that wait on something else: the card shows as active but isn't moving yet. */
const WAITING_PHASES: ReadonlySet<AssistantStackServicePhase> = new Set(['queued', 'waiting', 'waitingToStart', 'health']);

/** Phases of a pull, create, start or configure underway. */
const MOVING_PHASES: ReadonlySet<AssistantStackServicePhase> = new Set([
  'pulling',
  'creating',
  'created',
  'starting',
  'started',
  'configuring',
]);

/** Whether a card shows as in progress: working, or in a waiting or moving phase, and not complete. */
export function isServiceCardActive(service: AssistantStackServiceProgress, complete: boolean): boolean {
  if (complete) return false;
  return (
    service.state === 'working' ||
    service.phase === 'pulled' ||
    WAITING_PHASES.has(service.phase) ||
    MOVING_PHASES.has(service.phase)
  );
}

/** True when a card is mid pull, create or start, so its idle siblings are shown as queued. */
function isActivelyBusyService(s: AssistantStackServiceProgress): boolean {
  if (s.state === 'done' || s.state === 'error') return false;
  return (s.state === 'working' || s.progress >= PROGRESS.creating) && MOVING_PHASES.has(s.phase);
}

/** Mark still-idle / image-cached / Pulled cards while a peer is actively pulling or starting. */
export function markSiblingServicesQueued(
  services: AssistantStackServiceProgress[]
): AssistantStackServiceProgress[] {
  const anyBusy = services.some(isActivelyBusyService);
  if (!anyBusy) return services;

  return services.map((service) => {
    if (service.state === 'done' || service.state === 'error') {
      return service;
    }
    if (isActivelyBusyService(service)) {
      return service;
    }
    const pullDone = service.phase === 'pulled' || service.progress >= PROGRESS.pulled;
    const hadCachedImage =
      pullDone ||
      service.phase === 'cached' ||
      service.phase === 'waitingToStart' ||
      service.progress >= PROGRESS.imageCached;
    const floor = pullDone
      ? PROGRESS.pulled
      : hadCachedImage
        ? PROGRESS.imageCached
        : PROGRESS.siblingQueued;
    return {
      ...service,
      state: 'pending',
      phase: hadCachedImage ? 'waitingToStart' : 'queued',
      statusText: hadCachedImage
        ? 'Waiting to start…'
        : 'Queued — waiting on other images…',
      // Raise-to-floor only — never overwrite a higher fill with the image-cached floor.
      progress: monotonicProgress(
        service.progress,
        Math.max(service.progress, floor),
        `siblingQueued:${service.containerName}`
      ),
    };
  });
}
