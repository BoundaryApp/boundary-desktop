import type { LogProbe } from '../core';
import { errorText } from './results';

export const MAX_LINE_CHARS = 500;
export const TAIL_BYTES = 2_000_000;
export const MAX_SCAN_LINES = 20_000;
/** A JWT or another token starting as one (some API keys do), which no report may carry. */
const TOKEN_SHAPE = /eyJ[A-Za-z0-9_.-]{8,}/g;
const maskTokens = (line: string): string => line.replace(TOKEN_SHAPE, 'eyJ[masked]');

/** How long before a run's first driver call its log lines still count: the driver learns of a run late. */
export const PROBE_SLACK_MS = 5_000;

export type CollectLogs = (
  probes: LogProbe[],
  since?: number,
) => Promise<{ probe: string; lines: string[]; truncated?: true; error?: string }[]>;

/** The time a JSON log line carries in `ts` or `t` (ISO string or epoch ms), or null when it has none that parses. */
function lineTime(line: string): number | null {
  if (!line.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(line) as { ts?: unknown; t?: unknown } | null;
    const raw = parsed?.ts ?? parsed?.t;
    const time = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : NaN;
    return Number.isFinite(time) ? time : null;
  } catch {
    return null;
  }
}

/**
 * The lines without a first line that is the end of a JSON line: what a log file starts with after
 * an older host shrank it from an arbitrary byte. It has no time, so `since` would keep it.
 */
function withoutCutHead(lines: string[]): string[] {
  const first = lines[0]?.trimEnd() ?? '';
  return first.endsWith('}') && !first.startsWith('{') ? lines.slice(1) : lines;
}

interface LogDeps {
  pathFor(file: string): string;
  readTail(path: string, bytes: number): Promise<string>;
  scrub(text: string): string;
}

/**
 * Returns, per probe, the last `maxLines` lines of the file's tail that match the pattern,
 * oldest first, testing only the last MAX_SCAN_LINES lines. With `since`, a line whose `ts` or `t`
 * is before it is dropped; a line with no time that parses is kept, except a cut JSON line at the
 * top of the file (`withoutCutHead`). `truncated` is set when more
 * lines matched than `maxLines`. Each line is scrubbed and has token-shaped
 * strings masked, then tested, then cut: a pattern can't reveal a redacted value, a probe for tokens
 * shows that one was logged but not the token, and a cut can't split a secret and leave half of it.
 * Callers check the probes first with `probeProblem`.
 */
export function createLogCollector({ pathFor, readTail, scrub }: LogDeps): CollectLogs {
  return async (probes, since) => {
    const results: Awaited<ReturnType<CollectLogs>> = [];
    for (const probe of probes) {
      try {
        const tail = await readTail(pathFor(probe.file), TAIL_BYTES);
        const pattern = new RegExp(probe.pattern);
        const matched = withoutCutHead(tail.split('\n'))
          .slice(-MAX_SCAN_LINES)
          .filter((line) => line !== '')
          .map((line) => maskTokens(scrub(line)))
          .filter((line) => {
            if (since !== undefined) {
              const time = lineTime(line);
              if (time !== null && time < since) return false;
            }
            return pattern.test(line);
          });
        const lines = matched.slice(-probe.maxLines).map((line) => line.slice(0, MAX_LINE_CHARS));
        results.push({ probe: probe.id, lines, ...(matched.length > probe.maxLines ? { truncated: true as const } : {}) });
      } catch (error) {
        const missing = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
        const message = errorText(error);
        results.push({ probe: probe.id, lines: [], error: missing ? 'No log file yet.' : scrub(message) });
      }
    }
    return results;
  };
}
