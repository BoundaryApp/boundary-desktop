import { onTestFinished } from 'vitest';
import { watchDebugLog } from '../persistDebugLog';

export interface RecordedLogLine {
  area: string;
  message: string;
  data: Record<string, unknown>;
}

/** The debug log lines written from now until the test ends, as they were written. */
export function recordDebugLog(): RecordedLogLine[] {
  const lines: RecordedLogLine[] = [];
  onTestFinished(
    watchDebugLog((line) => {
      const { area, message, data } = JSON.parse(line) as RecordedLogLine;
      lines.push({ area, message, data });
    })
  );
  return lines;
}
