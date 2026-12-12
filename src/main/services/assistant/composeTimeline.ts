import type { ComposeProgressEvent } from '../../../shared/startupDownload';
import { resolveContainerFromProgressEvent } from './composeEvents';
import { boundaryContainer } from '../../../shared/assistantStackConstants';
import { containerLogsHeading } from '../../../shared/startupErrors';

/** Distinct steps kept per container; pull layers repeat a handful of texts. */
const MAX_STEPS = 16;

/**
 * Compose statuses that mean a container hasn't finished coming up. "Waiting" is the one a
 * health check holds: Compose shows it on the container the others depend on.
 */
const IN_PROGRESS = /^(?:waiting|starting|creating|recreat\w*|restarting|pulling|building)\b/i;

export interface UnfinishedContainer {
  container: string;
  last: string;
  lastMs: number;
}

export interface ComposeServiceTiming {
  /** Milliseconds from the start of the run to the first time each text appeared. */
  steps: Record<string, number>;
  last: string;
  lastMs: number;
}

/**
 * Records when each container reached each Compose status ("Pulling", "Started",
 * "Healthy"…), for the debug log's compose line. Times are relative to `startedAt`.
 */
export class ComposeTimeline {
  private readonly services: Record<string, ComposeServiceTiming> = {};

  constructor(private readonly startedAt: number = Date.now()) {}

  record(event: ComposeProgressEvent, now: number = Date.now()): void {
    const container = resolveContainerFromProgressEvent(event);
    const text = typeof event.text === 'string' ? event.text.trim() : '';
    if (!container || !text) return;
    const ms = now - this.startedAt;
    const timing = (this.services[container] ??= { steps: {}, last: text, lastMs: ms });
    if (!(text in timing.steps) && Object.keys(timing.steps).length < MAX_STEPS) {
      timing.steps[text] = ms;
    }
    timing.last = text;
    timing.lastMs = ms;
  }

  summary(): Record<string, ComposeServiceTiming> {
    return this.services;
  }

  /** Containers whose latest status is still in progress, the one stuck longest first. */
  unfinished(): UnfinishedContainer[] {
    return Object.entries(this.services)
      .filter(([, timing]) => IN_PROGRESS.test(timing.last))
      .map(([container, timing]) => ({ container, last: timing.last, lastMs: timing.lastMs }))
      .sort((a, b) => a.lastMs - b.lastMs);
  }
}

/** The Compose service for a Boundary container id, or the id when it isn't one of Boundary's. */
export function composeServiceFor(container: string): string {
  return boundaryContainer(container)?.composeService ?? container;
}

/**
 * The error for a Compose run that hit its time limit. When the timeline shows containers still
 * coming up, it names them and appends each one's last log lines in place of Compose's own
 * output, which ends with the progress events and says nothing about why.
 */
export function composeTimeoutMessage(input: {
  minutes: number;
  unfinished: readonly UnfinishedContainer[];
  /** Log tails by container id; a missing entry means they couldn't be read. */
  logs: Readonly<Record<string, string>>;
  composeOutput: string;
}): string {
  const head = `Compose timed out after ${input.minutes} minutes`;
  if (input.unfinished.length === 0) {
    const detail = input.composeOutput.trim().slice(-2_000);
    return detail ? `${head}: ${detail}` : head;
  }
  const names = input.unfinished
    .map(({ container, last, lastMs }) => {
      const title = boundaryContainer(container)?.title ?? container;
      return `${title} (${container}, last status "${last}" at ${formatElapsed(lastMs)})`;
    })
    .join(', ');
  const sections = input.unfinished.map(({ container }) => {
    const logs = input.logs[container]?.trim();
    return `${containerLogsHeading(composeServiceFor(container))}\n${logs || '(could not read its logs)'}`;
  });
  return [`${head}. Still waiting on: ${names}.`, ...sections].join('\n\n');
}

function formatElapsed(ms: number): string {
  const seconds = Math.round(ms / 1_000);
  return seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}
