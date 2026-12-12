import {
  BOUNDARY_ASSISTANT_CONTAINER_NAMES,
  BOUNDARY_CONTAINERS,
  boundaryContainer,
  containerIdFromRuntimeName,
} from '../../../shared/assistantStackConstants';
import {
  PROGRESS,
  markSiblingServicesQueued,
  mergeServiceProgress,
  type BoundaryAssistantContainerName,
  type ServiceCardStatus,
} from '../../../shared/assistantStackLifecycle';
import type { ComposeProgressEvent } from '../../../shared/startupDownload';
import type { AssistantStackServiceProgress } from '../../../shared/types/assistantStack';

/** Above this fill a card has moved past Queued, so a missing image keeps its phase and text. */
const PAST_QUEUED = 0.1;
/** At or above this fill a card is past create, so the local image listing leaves it alone. */
const PAST_CREATE = 0.75;

/**
 * Re-emit a base message with elapsed seconds while a long op is silent.
 * Does not fire immediately (caller already emitted the base message).
 */
export function startElapsedHeartbeat(
  onTick: (message: string, elapsedSec: number) => void,
  baseMessage: string,
  intervalMs = 2_500
): () => void {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
    const trimmed = baseMessage.replace(/\s*…?\s*$/, '');
    onTick(`${trimmed}… ${elapsedSec}s`, elapsedSec);
  }, intervalMs);
  return () => clearInterval(timer);
}

/** Pull hints across all containers, longest first, so the most specific fragment wins. */
const PULL_HINTS: Array<[string, BoundaryAssistantContainerName]> = BOUNDARY_CONTAINERS.flatMap((container) =>
  container.pullHints.map((hint): [string, BoundaryAssistantContainerName] => [hint, container.id])
).sort((a, b) => b[0].length - a[0].length);

/** Compose service name (base file) → Boundary container id. */
const COMPOSE_SERVICE_TO_CONTAINER: ReadonlyMap<string, BoundaryAssistantContainerName> = new Map(
  BOUNDARY_CONTAINERS.map((container) => [container.composeService, container.id])
);

/** Apply local `docker images` listing onto seed cards (Image cached vs still Queued). */
export function applyLocalImageListing(
  services: AssistantStackServiceProgress[],
  imageLines: string[]
): AssistantStackServiceProgress[] {
  const lower = imageLines.map((line) => line.trim().toLowerCase()).filter(Boolean);
  return services.map((service) => {
    const hints = boundaryContainer(service.containerName)?.localImageHints ?? [];
    const present = hints.some((hint) => lower.some((img) => img.includes(hint)));
    if (!present) {
      return mergeServiceProgress(
        service,
        {
          state: 'pending',
          ...(service.progress > PAST_QUEUED
            ? { phase: service.phase, statusText: service.statusText }
            : { phase: 'queued' as const, statusText: 'Queued…' }),
          progress: PROGRESS.queued,
        },
        `localImages:missing:${service.containerName}`
      );
    }
    if (service.state === 'done' || service.progress >= PAST_CREATE) {
      return service;
    }
    return mergeServiceProgress(
      service,
      {
        state: 'pending',
        phase: 'cached',
        statusText: 'Image cached',
        progress: PROGRESS.imageCached,
      },
      `localImages:cached:${service.containerName}`
    );
  });
}

export function resolveContainerFromImageRef(
  rawRef: string | undefined | null
): BoundaryAssistantContainerName | null {
  if (!rawRef) return null;
  const lower = rawRef.trim().toLowerCase().replace(/^image\s+/i, '');
  for (const [hint, container] of PULL_HINTS) {
    if (lower.includes(hint)) {
      return container;
    }
  }
  return null;
}

/**
 * Resolve a Compose progress event id / service name onto a Boundary container.
 * Accepts forms like `Container boundary-hermes`, `boundary-hermes`, `hermes`,
 * and image refs like `Image gptresearcher/gpt-researcher:0.8.1`.
 */
export function resolveContainerFromProgressId(
  rawId: string | undefined | null
): BoundaryAssistantContainerName | null {
  if (!rawId) return null;
  const trimmed = rawId.trim();
  const withoutPrefix = containerIdFromRuntimeName(
    trimmed.replace(/^(Container|Image|Network|Volume)\s+/i, '')
  );

  // Prefer longer names first so `boundary-hermes-webui` does not match `boundary-hermes`.
  const namesByLength = [...BOUNDARY_ASSISTANT_CONTAINER_NAMES].sort(
    (a, b) => b.length - a.length
  );
  for (const name of namesByLength) {
    if (
      withoutPrefix === name ||
      withoutPrefix.endsWith(`/${name}`) ||
      withoutPrefix.endsWith(`_${name}`) ||
      withoutPrefix.endsWith(`-${name}`)
    ) {
      return name;
    }
  }

  const serviceKey = withoutPrefix.toLowerCase();
  const direct = COMPOSE_SERVICE_TO_CONTAINER.get(serviceKey);
  if (direct) return direct;

  // Compose sometimes reports "project-service-1" — match longest service key first.
  const servicesByLength = [...COMPOSE_SERVICE_TO_CONTAINER].sort(
    (a, b) => b[0].length - a[0].length
  );
  for (const [service, container] of servicesByLength) {
    if (
      serviceKey === service ||
      serviceKey.endsWith(`-${service}`) ||
      serviceKey.includes(`-${service}-`) ||
      serviceKey.endsWith(`_${service}`)
    ) {
      return container;
    }
  }

  // Image pull / build refs (also used via parent_id on layer events).
  if (/^image\s+/i.test(trimmed) || trimmed.includes('/') || trimmed.includes(':')) {
    return resolveContainerFromImageRef(trimmed);
  }

  return null;
}

export function progressFromComposeText(
  status: string | undefined,
  text: string | undefined,
  options?: {
    imagePull?: boolean;
    percent?: number | null;
    current?: number | null;
    total?: number | null;
  }
): ServiceCardStatus {
  const statusNorm = (status ?? '').toLowerCase();
  const textNorm = (text ?? '').trim();
  const label = textNorm || statusNorm || 'Updating…';
  const lower = label.toLowerCase();

  if (statusNorm === 'error' || lower.includes('error') || lower.includes('fail')) {
    return { state: 'error', phase: 'failed', progress: PROGRESS.failed, statusText: label };
  }

  // Image / layer pulls: stay in the pull band; never service-complete.
  if (options?.imagePull) {
    let fraction: number | null = null;
    if (
      typeof options.percent === 'number' &&
      Number.isFinite(options.percent) &&
      options.percent >= 0
    ) {
      fraction = Math.min(1, options.percent / 100);
    } else if (
      typeof options.current === 'number' &&
      typeof options.total === 'number' &&
      options.total > 0
    ) {
      fraction = Math.min(1, options.current / options.total);
    }

    if (statusNorm === 'done' && (lower.includes('pulled') || lower === 'pulled')) {
      return { state: 'working', phase: 'pulled', progress: PROGRESS.pulled, statusText: 'Pulled' };
    }
    if (lower.includes('download') || lower.includes('extract') || lower.includes('pull')) {
      const progress =
        fraction != null
          ? PROGRESS.pullMin + fraction * (PROGRESS.pullMax - PROGRESS.pullMin)
          : lower.includes('download')
            ? PROGRESS.pullDownloading
            : PROGRESS.pullStep;
      const pctLabel =
        fraction != null ? `Downloading ${Math.round(fraction * 100)}%` : label;
      return {
        state: 'working',
        phase: 'pulling',
        progress: Math.min(PROGRESS.pullMax, progress),
        statusText: lower.includes('download') ? pctLabel : label,
      };
    }
    if (lower.includes('already exists') || lower.includes('waiting')) {
      return { state: 'working', phase: 'waiting', progress: PROGRESS.imageCached, statusText: label };
    }
    if (statusNorm === 'done') {
      return { state: 'working', phase: 'pulled', progress: PROGRESS.pulled, statusText: label };
    }
    return { state: 'working', phase: 'working', progress: PROGRESS.pullOther, statusText: label };
  }

  // Stop / remove terminal.
  if (lower.includes('stopped') || lower === 'removed' || lower.includes('removed')) {
    return { state: 'done', phase: 'stopped', progress: PROGRESS.stopped, statusText: label };
  }
  if (lower.includes('stopp') || lower.includes('remov')) {
    return { state: 'working', phase: 'stopping', progress: PROGRESS.stopping, statusText: label };
  }

  // Healthy is the only start-path 100%.
  if (lower === 'healthy' || lower.includes('healthy')) {
    return { state: 'done', phase: 'healthy', progress: PROGRESS.healthy, statusText: 'Healthy' };
  }

  if (lower === 'created' || (statusNorm === 'done' && lower.includes('creat'))) {
    return { state: 'working', phase: 'created', progress: PROGRESS.created, statusText: 'Created' };
  }
  if (lower.includes('creat')) {
    return { state: 'working', phase: 'creating', progress: PROGRESS.creating, statusText: label };
  }

  if (lower === 'started' || (statusNorm === 'done' && lower.includes('start'))) {
    // No healthcheck services may never emit Healthy; Started is near-complete.
    // Callers that know Healthy is coming keep this as working @ 0.85.
    return { state: 'working', phase: 'started', progress: PROGRESS.started, statusText: 'Started' };
  }
  if (lower.includes('start')) {
    return { state: 'working', phase: 'starting', progress: PROGRESS.starting, statusText: label };
  }

  if (lower.includes('wait')) {
    return { state: 'working', phase: 'waiting', progress: PROGRESS.siblingQueued, statusText: label };
  }

  if (
    lower.includes('pull') ||
    lower.includes('download') ||
    lower.includes('extract')
  ) {
    return { state: 'working', phase: 'pulling', progress: PROGRESS.servicePulling, statusText: label };
  }

  if (statusNorm === 'done' && (lower === 'built' || lower.includes('built'))) {
    return { state: 'working', phase: 'working', progress: PROGRESS.pulled, statusText: label };
  }

  if (statusNorm === 'working') {
    return { state: 'working', phase: 'working', progress: PROGRESS.working, statusText: label };
  }

  return { state: 'working', phase: 'working', progress: PROGRESS.unrecognised, statusText: label };
}

function eventLooksLikeImagePull(event: ComposeProgressEvent): boolean {
  const id = typeof event.id === 'string' ? event.id : '';
  const parent = typeof event.parent_id === 'string' ? event.parent_id : '';
  return (
    /^image\s+/i.test(id) ||
    /^image\s+/i.test(parent) ||
    Boolean(parent) ||
    /pull|download|extract|fs layer|checksum/i.test(String(event.text ?? ''))
  );
}

export function resolveContainerFromProgressEvent(
  event: ComposeProgressEvent
): BoundaryAssistantContainerName | null {
  const id = typeof event.id === 'string' ? event.id : undefined;
  const parentId = typeof event.parent_id === 'string' ? event.parent_id : undefined;
  return (
    resolveContainerFromProgressId(id) ??
    resolveContainerFromImageRef(parentId) ??
    resolveContainerFromImageRef(id) ??
    null
  );
}

export function applyComposeProgressEvent(
  services: AssistantStackServiceProgress[],
  event: ComposeProgressEvent
): AssistantStackServiceProgress[] {
  const container = resolveContainerFromProgressEvent(event);
  if (!container) {
    return services;
  }

  const imagePull = eventLooksLikeImagePull(event);
  const mapped = progressFromComposeText(
    typeof event.status === 'string' ? event.status : undefined,
    typeof event.text === 'string' ? event.text : undefined,
    {
      imagePull,
      percent: typeof event.percent === 'number' ? event.percent : null,
      current: typeof event.current === 'number' ? event.current : null,
      total: typeof event.total === 'number' ? event.total : null,
    }
  );

  return markSiblingServicesQueued(
    services.map((service) => {
      if (service.containerName !== container) {
        return service;
      }
      if (service.state === 'done' && mapped.state === 'working') {
        // Never regress a completed service.
        return service;
      }

      // Pull-band: never raise past pullMax from layer events; never lower fill.
      let proposed = mapped.progress;
      if (imagePull && mapped.state === 'working') {
        const capped = Math.min(mapped.progress, PROGRESS.pullMax);
        if (service.progress > PROGRESS.pullMax) {
          // Already past pull (create/start); ignore late layer events for fill.
          proposed = service.progress;
        } else {
          proposed = capped;
        }
      }

      return mergeServiceProgress(
        service,
        {
          state: mapped.state,
          phase: mapped.phase,
          statusText: mapped.statusText,
          progress: proposed,
        },
        `compose:${container}:${mapped.statusText}`
      );
    })
  );
}

/**
 * After compose up + Hermes health: Hermes → 100% Healthy; any card already at
 * Started (≥0.85) → 100% Ready (Compose waited on healthchecks where defined).
 */
export function markStackReadyAfterEnsure(
  services: AssistantStackServiceProgress[]
): AssistantStackServiceProgress[] {
  return services.map((service) => {
    if (service.containerName === 'boundary-hermes') {
      return mergeServiceProgress(
        service,
        {
          state: 'done',
          phase: 'healthy',
          statusText: 'Healthy',
          progress: PROGRESS.healthy,
        },
        'readyAfterEnsure:hermes'
      );
    }
    if (service.state === 'done' || service.progress >= PROGRESS.started) {
      return mergeServiceProgress(
        service,
        {
          state: 'done',
          ...(service.phase === 'healthy'
            ? { phase: 'healthy' as const, statusText: 'Healthy' }
            : { phase: 'ready' as const, statusText: 'Ready' }),
          progress: PROGRESS.healthy,
        },
        `readyAfterEnsure:${service.containerName}`
      );
    }
    return service;
  });
}

/** Parse one NDJSON / JSON line from `compose --progress=json`. */
export function parseComposeProgressLine(line: string): ComposeProgressEvent | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== '{') {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as ComposeProgressEvent;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    // Unwrap occasional `{ "resource": { id, status, text } }` shapes.
    if (
      parsed.resource &&
      typeof parsed.resource === 'object' &&
      !Array.isArray(parsed.resource)
    ) {
      return { ...parsed, ...(parsed.resource as ComposeProgressEvent) };
    }
    return parsed;
  } catch {
    return null;
  }
}
