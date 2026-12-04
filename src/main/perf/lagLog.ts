/**
 * The lag probe's log (see src/shared/lagProbe.ts): one JSON object per line in
 * ~/Library/Logs/Boundary/lag-probe/lag-probe.jsonl. No side effects on import, so any
 * main-process code can add timings to it.
 */
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { getDebugLogPath } from '../persistDebugLog';

function envFlag(name: string): boolean | undefined {
  const value = process.env[name];
  if (value === '0' || value === 'false') return false;
  if (value === '1' || value === 'true') return true;
  return undefined;
}

const isTest = process.env.NODE_ENV === 'test' || process.env.ENVIRONMENT === 'test';
export const lagProbeEnabled = !isTest && (envFlag('BOUNDARY_LAG_PROBE') ?? !app.isPackaged);
export const lagProbeTracing = lagProbeEnabled && (envFlag('BOUNDARY_LAG_TRACE') ?? true);
/**
 * V8 CPU sampling: the rolling main-process profile and the trace's `v8.cpu_profiler`
 * category. Off unless BOUNDARY_LAG_PROFILE=1.
 *
 * The sampler interrupts the thread it samples with a signal, about every millisecond. A
 * blocking file call on the main thread that needs macOS to approve a protected folder
 * (~/Documents, Desktop, Downloads) waits in the kernel, each signal cuts the wait short,
 * and the call starts over and asks again before the answer can arrive. On 2026-11-05 that
 * hung the main thread for good, and sandboxd's retries for the dead process froze the Mac.
 * Async fs calls run on libuv's threads, which V8 doesn't sample, so they're safe.
 */
export const lagProbeProfiling = lagProbeTracing && (envFlag('BOUNDARY_LAG_PROFILE') ?? false);

export const lagLogDir = lagProbeEnabled
  ? path.join(path.dirname(getDebugLogPath()), 'lag-probe')
  : null;
export const lagTraceDir = lagLogDir ? path.join(lagLogDir, 'traces') : null;

const LOG_ROTATE_BYTES = 20 * 1024 * 1024;
const SESSION_LOG_CAP_BYTES = 50 * 1024 * 1024;

/**
 * Move `file` to `<name>.1.jsonl` when it is over `maxBytes`, replacing the older one (the
 * suffix the other size-rotated logs use). A `<name>.jsonl.1` left by the old scheme is
 * deleted. Never throws.
 */
export function rotateLagLog(file: string, maxBytes: number): void {
  try {
    fs.rmSync(`${file}.1`, { force: true });
  } catch {
    /* leftover stays */
  }
  try {
    if (fs.statSync(file).size > maxBytes) fs.renameSync(file, file.replace(/\.jsonl$/, '.1.jsonl'));
  } catch {
    /* no log yet */
  }
}

let stream: fs.WriteStream | null = null;
let written = 0;

function openLog(): void {
  if (!lagLogDir || stream) return;
  try {
    fs.mkdirSync(lagTraceDir!, { recursive: true });
    const file = path.join(lagLogDir, 'lag-probe.jsonl');
    rotateLagLog(file, LOG_ROTATE_BYTES);
    stream = fs.createWriteStream(file, { flags: 'a' });
    stream.on('error', () => {
      stream = null;
    });
  } catch {
    stream = null;
  }
}

export function lagLog(entry: { kind: string; [key: string]: unknown }, force = false): void {
  if (!lagProbeEnabled) return;
  openLog();
  if (!stream || (written > SESSION_LOG_CAP_BYTES && !force)) return;
  let line: string;
  try {
    line = JSON.stringify({ t: new Date().toISOString(), pid: process.pid, ...entry }) + '\n';
  } catch {
    return;
  }
  written += line.length;
  stream.write(line);
}


export function endLagLog(): void {
  stream?.end();
}
