import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_NAME } from '../../../shared/buildIdentity';
import { buildSystemRunProfile } from './hostRunProfile';
import type { SystemRun } from './hostRunSystem';
import { childEnv, collector, HOST_RUN_OUTPUT_MAX, stop, type HostRunEnvironment, type HostRunResult } from './hostRunner';

/**
 * Runs a classified system run (`hostRunSystem.ts`) on macOS. As the user, `sandbox-exec` runs it
 * under the system profile. As root, `osascript … with administrator privileges` runs a constant
 * POSIX `sh` wrapper, so macOS draws its own password dialog: Boundary never spawns `sudo` and
 * never sees the password.
 */

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const OSASCRIPT = '/usr/bin/osascript';
/** Real time the wrapper gets to answer after a stop before `osascript` is killed. */
const STOP_GRACE_MS = 4000;
/** The wrapper's deadline sits this far inside the budget, so a run that started can still send its frame. */
const BUDGET_HEADROOM_MS = 4000;

/**
 * The root wrapper. It is a constant: no file exists for another process to swap between the card
 * and the dialog. Arguments: `$1` the call's scratch folder (only tested for a `stop` file; a missing folder counts as stop, because
 * the runner removes it when it gives up, and a password typed after that must not start the command), `$2`
 * the cwd, `$3` the deadline in epoch seconds, then the command. It writes only inside its own
 * `mktemp` folder, always exits 0, and prints one frame:
 * `BOUNDARY-FRAME <exit> <deadline|stop|output|none>\n<n>\n<stdout bytes><m>\n<stderr bytes>BOUNDARY-END\n`.
 * It checks the deadline and the stop file before it starts the command, and reads each stream through a
 * FIFO and a `head -c` reader, so a stream never grows past `HOST_RUN_OUTPUT_MAX` + 1 bytes.
 */
export const ELEVATED_WRAPPER = String.raw`MAX=${HOST_RUN_OUTPUT_MAX}
if [ "$#" -lt 4 ]; then
  printf 'BOUNDARY-FRAME 127 none\n0\n11\nno command\nBOUNDARY-END\n'
  exit 0
fi
scratch=$1
cwd=$2
deadline=$3
shift 3
case $deadline in ''|*[!0-9]*) deadline=0 ;; esac
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
exec 2>/dev/null
work=$(mktemp -d /tmp/boundary-run.XXXXXX) || {
  printf 'BOUNDARY-FRAME 126 none\n0\n14\nmktemp failed\nBOUNDARY-END\n'
  exit 0
}
pid=
rp1=
rp2=
size() {
  n=$(wc -c <"$1" | tr -d ' ')
  printf '%s' "$n"
}
frame() {
  stopped=$2
  on=$(size "$work/out")
  en=$(size "$work/err")
  if [ "$stopped" = none ] && { [ "$on" -gt "$MAX" ] || [ "$en" -gt "$MAX" ]; }; then stopped=output; fi
  printf 'BOUNDARY-FRAME %s %s\n' "$1" "$stopped"
  for f in out err; do
    n=$(size "$work/$f")
    if [ "$n" -gt "$MAX" ]; then n=$MAX; fi
    printf '%s\n' "$n"
    head -c "$n" "$work/$f"
  done
  printf 'BOUNDARY-END\n'
}
# Signals a process and everything under it, children first.
kill_tree() {
  for c in $(pgrep -P "$2" 2>/dev/null); do kill_tree "$1" "$c"; done
  kill -"$1" "$2" 2>/dev/null
}
# Job control can be off (no tty, or a dash /bin/sh), so the group may not exist: the tree is
# signalled too.
signal_all() {
  kill -"$1" -- "-$pid" 2>/dev/null
  kill_tree "$1" "$pid"
}
trap 'rm -rf "$work"' EXIT
trap 'if [ -n "$pid" ]; then signal_all KILL; fi; if [ -n "$rp1" ]; then kill_tree KILL "$rp1"; kill_tree KILL "$rp2"; fi; rm -rf "$work"; exit 0' INT TERM HUP
: >"$work/out"
: >"$work/err"
if [ "$(date +%s)" -ge "$deadline" ]; then frame 124 deadline; exit 0; fi
if [ -e "$scratch/stop" ] || [ ! -d "$scratch" ]; then frame 124 stop; exit 0; fi
if ! cd -- "$cwd"; then
  printf 'cannot cd to %s\n' "$cwd" >"$work/err"
  frame 126 none
  exit 0
fi
# Each stream goes through a FIFO and a reader that stops after MAX+1 bytes, so the files stay
# small. The command gets SIGPIPE on its next write, and a stream over MAX bytes reports output.
mkfifo "$work/o.fifo" "$work/e.fifo" || { printf 'mkfifo failed\n' >"$work/err"; frame 126 none; exit 0; }
( head -c $((MAX + 1)) <"$work/o.fifo" >"$work/out"; : >"$work/o.done" ) >/dev/null 2>&1 &
rp1=$!
( head -c $((MAX + 1)) <"$work/e.fifo" >"$work/err"; : >"$work/e.done" ) >/dev/null 2>&1 &
rp2=$!
set -m 2>/dev/null
# This subshell outlives TERM, so it can still write the exit code of a command that has finished
# or that ends on TERM. A caught signal goes back to its default in the command. The code is
# written with a builtin, since TERM would reach a child such as mv, and rc counts once it isn't empty.
(
  trap : TERM
  env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME=/var/root TMPDIR="$work" "$@" >"$work/o.fifo" 2>"$work/e.fifo" </dev/null
  echo $? >"$work/rc"
) >/dev/null 2>&1 </dev/null &
pid=$!
stopped=none
over=0
while [ ! -s "$work/rc" ]; do
  if [ "$(date +%s)" -ge "$deadline" ]; then stopped=deadline; break; fi
  if [ -e "$scratch/stop" ] || [ ! -d "$scratch" ]; then stopped=stop; break; fi
  if [ "$(size "$work/out")" -gt "$MAX" ] || [ "$(size "$work/err")" -gt "$MAX" ]; then
    # The command may be about to exit, so it gets two more polls (about a second) before TERM.
    if [ "$over" -ge 2 ]; then stopped=output; break; fi
    over=$((over + 1))
  fi
  sleep 0.5
done
killer=
if [ "$stopped" != none ]; then
  signal_all TERM
  ( sleep 2; signal_all KILL ) >/dev/null 2>&1 </dev/null &
  killer=$!
fi
wait "$pid"
st=$?
if [ -n "$killer" ]; then kill "$killer" 2>/dev/null; fi
# Let the readers finish what the command wrote, then end them: a process the command left behind
# can hold a FIFO open.
i=0
while { [ ! -e "$work/o.done" ] || [ ! -e "$work/e.done" ]; } && [ "$i" -lt 20 ]; do
  sleep 0.1
  i=$((i + 1))
done
kill_tree KILL "$rp1"
kill_tree KILL "$rp2"
code=
if [ -s "$work/rc" ]; then code=$(cat "$work/rc"); fi
case $code in ''|*[!0-9]*) code=$st ;; esac
frame "$code" "$stopped"
exit 0
`;

/** Single-quotes one word for `sh`: `'` becomes `'\''`. */
function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** The line `do shell script` runs: `/bin/sh -c '<wrapper>' sh <args>`, every word single-quoted. */
export function elevatedShellLine(args: { scratchDir: string; cwd: string; deadlineEpochS: number; argv: string[] }): string {
  const words = [args.scratchDir, args.cwd, String(args.deadlineEpochS), ...args.argv];
  return `/bin/sh -c ${shellQuote(ELEVATED_WRAPPER)} sh ${words.map(shellQuote).join(' ')}`;
}

export interface ElevatedFrame {
  exitCode: number | null;
  stopped: 'deadline' | 'stop' | 'output' | null;
  stdout: string;
  stderr: string;
}

const FRAME_HEADER = /^BOUNDARY-FRAME (-?\d+) (deadline|stop|output|none)$/;

/**
 * Parses the wrapper's frame on bytes (lengths are UTF-8 bytes; a cap can cut a character, and a
 * command can print bytes that aren't UTF-8). Only the final slices are decoded. The frame must end
 * with `BOUNDARY-END`; only `\r` and `\n` may follow it, since `do shell script` may strip the final
 * newline and `osascript` adds one. Anything else is null.
 */
export function parseElevatedFrame(input: Buffer | string): ElevatedFrame | null {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  let at = 0;
  const line = (): string | null => {
    const end = buf.indexOf(0x0a, at);
    if (end < 0) return null;
    const value = buf.toString('latin1', at, end);
    at = end + 1;
    return value;
  };
  const stream = (): string | null => {
    const len = line();
    if (len === null || !/^\d+$/.test(len)) return null;
    const n = Number(len);
    if (at + n > buf.length) return null;
    const value = buf.toString('utf8', at, at + n);
    at += n;
    return value;
  };
  const header = FRAME_HEADER.exec(line() ?? '');
  if (!header) return null;
  const stdout = stream();
  if (stdout === null) return null;
  const stderr = stream();
  if (stderr === null) return null;
  const end = Buffer.from('BOUNDARY-END');
  if (!buf.subarray(at, at + end.length).equals(end)) return null;
  if (!/^[\r\n]*$/.test(buf.toString('latin1', at + end.length))) return null;
  return { exitCode: Number(header[1]), stopped: header[2] === 'none' ? null : (header[2] as ElevatedFrame['stopped']), stdout, stderr };
}

export type SystemRunAuth = 'ran' | 'cancelled' | 'dialog-timeout' | 'failed';

export interface SystemRunRequest {
  run: SystemRun;
  cwd: string;
  timeoutMs: number;
  /** epoch ms the call must be answered by */
  budgetEndsAt: number;
  signal: AbortSignal;
}

export type SystemRunResult = HostRunResult & { auth: SystemRunAuth; elevated: boolean };

export async function runSystemCommand(
  req: SystemRunRequest,
  env: HostRunEnvironment & { spawn?: typeof nodeSpawn }
): Promise<SystemRunResult> {
  const now = env.now ?? Date.now;
  const started = now();
  const spawnFn = env.spawn ?? nodeSpawn;
  const scratchRoot = env.scratchRoot ?? os.tmpdir();
  await fs.promises.mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  const scratch = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(scratchRoot, 'host-run-')));
  try {
    await fs.promises.chmod(scratch, 0o700);
    // The system profile has no write allow, so `writeAllow` in the shared limits is dropped.
    const { denyPaths, denyExec, denyMach } = env.limits;
    const profile = buildSystemRunProfile({
      denyPaths,
      denyExec,
      denyMach,
      scratchDir: scratch,
      allowExec: req.run.argv[0],
      allowPreferenceWrite: req.run.action.startsWith('defaults-'),
    });
    const sandboxed = [SANDBOX_EXEC, '-p', profile, ...req.run.argv];
    const ctx: RunContext = { req, env, spawnFn, scratch, sandboxed, started, now };
    return req.run.elevated ? await runElevated(ctx) : await runAsUser(ctx);
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true }).catch((): void => undefined);
  }
}

type Env = HostRunEnvironment & { spawn?: typeof nodeSpawn };

/** What both runners get: the request, how to spawn, the scratch folder and the sandboxed argv. */
interface RunContext {
  req: SystemRunRequest;
  env: Env;
  spawnFn: typeof nodeSpawn;
  scratch: string;
  sandboxed: string[];
  started: number;
  now: () => number;
}

/** A Stop that came before the run started: nothing was spawned. */
function stoppedBeforeStart(elevated: boolean, durationMs: number): SystemRunResult {
  return {
    exitCode: null,
    stdout: '',
    stderr: 'Stopped before it started.',
    truncated: false,
    timedOut: false,
    helper: null,
    durationMs,
    auth: 'failed',
    elevated,
  };
}

function runAsUser(run: RunContext): Promise<SystemRunResult> {
  const { req, env, spawnFn, scratch, sandboxed, started, now } = run;
  if (req.signal.aborted) return Promise.resolve(stoppedBeforeStart(false, now() - started));
  return new Promise((resolve) => {
    let child: ChildProcess | null = null;
    const stdout = collector(() => stop(child));
    const stderr = collector(() => undefined);
    let timedOut = false;
    let settled = false;
    let spawnError: Error | null = null;
    const onAbort = (): void => stop(child);
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.signal.removeEventListener('abort', onAbort);
      resolve({
        exitCode: spawnError ? null : exitCode,
        stdout: stdout.text(),
        stderr: spawnError && !stderr.text() ? spawnError.message : stderr.text(),
        truncated: stdout.over(),
        timedOut,
        helper: null,
        durationMs: now() - started,
        auth: spawnError ? 'failed' : 'ran',
        elevated: false,
      });
    };
    child = spawnFn(sandboxed[0], sandboxed.slice(1), {
      cwd: req.cwd,
      env: childEnv(env, scratch),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(
      () => {
        timedOut = true;
        stop(child);
      },
      Math.max(0, Math.min(req.timeoutMs, req.budgetEndsAt - now()))
    );
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (err) => {
      spawnError = err;
      finish(null);
    });
    child.on('close', (code) => finish(code));
    req.signal.addEventListener('abort', onAbort, { once: true });
  });
}

function runElevated(run: RunContext): Promise<SystemRunResult> {
  const { req, env, spawnFn, scratch, sandboxed, started, now } = run;
  if (req.signal.aborted) return Promise.resolve(stoppedBeforeStart(true, now() - started));
  // `osascript` is killed at `budgetEndsAt` if it hasn't exited, and that gives `dialog-timeout`
  // with no frame. The wrapper's deadline sits 4 s inside the budget, so a run that started still
  // sends its frame before that kill.
  const deadlineEpochS = Math.floor(Math.min(now() + req.timeoutMs, req.budgetEndsAt - BUDGET_HEADROOM_MS) / 1000);
  // No re-check of the program before osascript: argv[0] is the constant, SIP-protected path from
  // SUDO_ALLOW (hostRunSystem.ts), so nothing the user can write to sits between the card and it.
  const line = elevatedShellLine({ scratchDir: scratch, cwd: req.cwd, deadlineEpochS, argv: sandboxed });
  const prompt = `${APP_NAME} wants to run a command as administrator.`;
  const args = [
    '-e',
    'on run argv',
    '-e',
    'do shell script (item 1 of argv) with administrator privileges with prompt (item 2 of argv) without altering line endings',
    '-e',
    'end run',
    '--',
    line,
    prompt,
  ];
  return new Promise((resolve) => {
    const frameChunks: Buffer[] = [];
    let frameSize = 0;
    const stderr = collector(() => undefined);
    let settled = false;
    let dialogTimedOut = false;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const child = spawnFn(OSASCRIPT, args, { cwd: req.cwd, env: childEnv(env, scratch), stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = (): void => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    };
    const onAbort = (): void => {
      // The wrapper only tests for this file; it then ends the process group and sends its frame.
      try {
        fs.writeFileSync(path.join(scratch, 'stop'), '');
      } catch {
        /* the scratch folder is gone: the run is over */
      }
      timers.push(setTimeout(kill, STOP_GRACE_MS));
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      req.signal.removeEventListener('abort', onAbort);
      const frame = parseElevatedFrame(Buffer.concat(frameChunks));
      const errText = stderr.text();
      let auth: SystemRunAuth = 'ran';
      if (!frame) auth = dialogTimedOut ? 'dialog-timeout' : /\(-128\)/.test(errText) ? 'cancelled' : 'failed';
      resolve({
        exitCode: frame ? frame.exitCode : null,
        stdout: frame?.stdout ?? '',
        stderr: frame ? frame.stderr : errText,
        truncated: frame?.stopped === 'output',
        timedOut: frame?.stopped === 'deadline',
        helper: null,
        durationMs: now() - started,
        auth,
        elevated: true,
      });
    };
    timers.push(
      setTimeout(
        () => {
          dialogTimedOut = true;
          kill();
        },
        Math.max(0, req.budgetEndsAt - now())
      )
    );
    child.stdout?.on('data', (chunk: Buffer) => {
      // The frame holds both streams, each capped, plus its header.
      if (frameSize > 2 * HOST_RUN_OUTPUT_MAX + 1024) return;
      frameSize += chunk.length;
      frameChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', finish);
    child.on('close', finish);
    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener('abort', onAbort, { once: true });
  });
}
