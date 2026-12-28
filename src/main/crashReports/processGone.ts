/**
 * Reports a renderer or helper process that died, by type and reason only. Electron's details can
 * also carry a process name, service name and exit code; none of those are sent.
 */

/** Exits worth a report. A clean exit, a kill and a memory eviction happen in normal use. */
const REPORTED_REASONS = new Set(['crashed', 'oom', 'abnormal-exit', 'launch-failed', 'integrity-failure']);

/** The part of Electron's `app` this listens to. */
export interface ProcessGoneEvents {
  on(event: 'render-process-gone', listener: (event: unknown, contents: unknown, details: { reason: string }) => void): unknown;
  on(event: 'child-process-gone', listener: (event: unknown, details: { type: string; reason: string }) => void): unknown;
}

export type CaptureMessage = (message: string, context: { level: 'fatal'; tags: Record<string, string> }) => unknown;

export function reportProcessesGone(app: ProcessGoneEvents, capture: CaptureMessage): void {
  const report = (type: string, reason: string): void => {
    if (!REPORTED_REASONS.has(reason)) return;
    // No quotes: scrubMessage replaces quoted text.
    capture(`${type} process gone: ${reason}`, {
      level: 'fatal',
      tags: { 'process.type': type, 'process.reason': reason },
    });
  };
  app.on('render-process-gone', (_event, _contents, details) => report('renderer', details.reason));
  app.on('child-process-gone', (_event, details) => report(details.type, details.reason));
}
