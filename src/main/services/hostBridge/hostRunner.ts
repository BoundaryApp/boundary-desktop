import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_NAME } from '../../../shared/buildIdentity';
import { readHelperSplit } from './hostRunCommand';
import { buildLandlockPlan, planLinuxWrites, realLandlockFs, type LandlockFs } from './hostRunLandlock';
import { LANDLOCK_BOOT, LANDLOCK_UNAVAILABLE_EXIT, LANDLOCK_UNAVAILABLE_MARK } from './hostRunLandlockBoot';
import type { PredictedWrite } from './hostRunPredict';
import { buildHostRunProfile, writeAllowFor, type HostRunProfileInput, type HostRunWriteAllow } from './hostRunProfile';

/**
 * Runs one `host_run` command on the host (ADR 0077, phase 1). The command runs in `bash` under
 * the Seatbelt profile on macOS, or the Landlock and seccomp sandbox on Linux
 * (`hostRunLandlock.ts`): read-only, plus the predicted writes. It gets a fresh scratch folder as
 * `TMPDIR` and only a minimal environment, so none of Boundary's own variables reach it. On macOS
 * a read helper (`hostRunCommand.ts`) runs outside the profile and feeds the rest of the
 * pipeline; Linux needs none. The scratch folder is removed after.
 */

export const HOST_RUN_OUTPUT_MAX = 100_000;

export interface HostRunRequest {
  command: string;
  cwd: string;
  timeoutMs: number;
  /** The predicted writes this call may make; none for a read. */
  writes?: PredictedWrite[];
  /** macOS only: the Seatbelt write allow, when given directly rather than from `writes`. */
  writeAllow?: HostRunWriteAllow;
}

export interface HostRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Output passed the cap, so the run was stopped there. */
  truncated: boolean;
  timedOut: boolean;
  /** The read helper that ran outside the sandbox, if any. */
  helper: string | null;
  durationMs: number;
}

export interface HostRunEnvironment {
  home: string;
  user: string;
  /** Paths, programs and services the profile denies; the scratch folder is added per call. */
  limits: Omit<HostRunProfileInput, 'scratchDir'>;
  /** Where scratch folders are made. Defaults to the system temp folder. */
  scratchRoot?: string;
  now?: () => number;
  /** Defaults to `process.platform`; only macOS and Linux run. */
  platform?: NodeJS.Platform;
  /** Linux: the python3 that runs the sandbox bootstrap. Defaults to the first on `PATH_VALUE`. */
  python?: string | null;
  /** Linux: the file system the Landlock rules are built from. */
  landlockFs?: LandlockFs;
}

/** The sandbox on Linux couldn't be set up, so the command never ran. */
export class HostRunSandboxUnavailable extends Error {}

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const BASH = '/bin/bash';
const PATH_VALUE = '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin';
/** Linux: the descriptors the bootstrap reads its plan from and reports `ready` on. */
const PLAN_FD = 3;
const STATUS_FD = 4;

/**
 * Linux: the scratch root must be this user's own folder that nobody else can write, or another
 * user could swap a call's scratch folder for theirs.
 */
async function checkPrivateRoot(root: string): Promise<void> {
  const st = await fs.promises.lstat(root);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o022) !== 0) {
    throw new HostRunSandboxUnavailable(`The scratch folder ${root} isn't private to this user, so the command didn't run.`);
  }
}

/** The first python3 on the runner's own `PATH`, or null. */
export function findPython3(exists: (p: string) => boolean = fs.existsSync): string | null {
  for (const dir of PATH_VALUE.split(':')) {
    const candidate = path.join(dir, 'python3');
    if (exists(candidate)) return candidate;
  }
  return null;
}

interface Precreated {
  path: string;
  ino: number;
  ctimeMs: number;
}

/**
 * Linux: makes each file the call is predicted to create, empty, so its rule can name it
 * (Landlock rules attach to files that exist). Stops at the first that can't be made.
 */
async function precreate(paths: string[]): Promise<Precreated[]> {
  const made: Precreated[] = [];
  try {
    for (const p of paths) {
      await fs.promises.writeFile(p, '', { flag: 'wx' });
      const st = await fs.promises.lstat(p);
      made.push({ path: p, ino: st.ino, ctimeMs: st.ctimeMs });
    }
  } catch (err) {
    await removeUntouched(made);
    throw err;
  }
  return made;
}

/** Removes the files `precreate` made that the call left as they were: same file, still empty, unchanged. */
async function removeUntouched(made: Precreated[]): Promise<void> {
  for (const item of made) {
    try {
      const st = await fs.promises.lstat(item.path);
      if (st.isFile() && st.ino === item.ino && st.size === 0 && st.ctimeMs === item.ctimeMs) await fs.promises.unlink(item.path);
    } catch {
      /* gone or unreadable: leave it */
    }
  }
}

export function childEnv(env: HostRunEnvironment, scratch: string): NodeJS.ProcessEnv {
  return {
    PATH: PATH_VALUE,
    HOME: env.home,
    USER: env.user,
    LOGNAME: env.user,
    LANG: 'en_US.UTF-8',
    TERM: 'dumb',
    TMPDIR: `${scratch}/`,
  };
}

/** Collects up to the cap; `onOverflow` fires once when output passes it. */
export function collector(onOverflow: () => void): { push(chunk: Buffer): void; text(): string; over: () => boolean } {
  const chunks: Buffer[] = [];
  let size = 0;
  let over = false;
  return {
    push(chunk) {
      if (over) return;
      const room = HOST_RUN_OUTPUT_MAX - size;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        size = HOST_RUN_OUTPUT_MAX;
        over = true;
        onOverflow();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
    over: () => over,
  };
}

/** Each child leads its own process group, so a stop reaches whatever it started. */
export function stop(child: ChildProcess | null): void {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

export async function runHostCommand(request: HostRunRequest, env: HostRunEnvironment): Promise<HostRunResult> {
  const now = env.now ?? Date.now;
  const started = now();
  const scratchRoot = env.scratchRoot ?? os.tmpdir();
  const platform = env.platform ?? process.platform;
  await fs.promises.mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  if (platform === 'linux') await checkPrivateRoot(scratchRoot);
  const scratch = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(scratchRoot, 'host-run-')));
  const spawnEnv = childEnv(env, scratch);
  let made: Precreated[] = [];
  try {
    /** `plan`: Linux, sent to the bootstrap on `PLAN_FD`. */
    let sandboxed: { file: string; args: (script: string) => string[]; plan?: string };
    if (platform === 'linux') {
      const python = env.python === undefined ? findPython3() : env.python;
      if (!python)
        throw new HostRunSandboxUnavailable('Commands on Linux need python3, which the agent stack also needs; it was not found.');
      const landlockFs = env.landlockFs ?? realLandlockFs;
      const writes = request.writes ?? [];
      const writePlan = await planLinuxWrites(writes, landlockFs, env.limits.denyPaths);
      if (writePlan.ok === false) throw new Error(`The Linux sandbox can't limit a write to ${writePlan.path} to that path`);
      made = await precreate(writePlan.precreate);
      const plan = await buildLandlockPlan(
        {
          scratchDir: scratch,
          scratchRoot: await fs.promises.realpath(scratchRoot),
          denyPaths: env.limits.denyPaths,
          denyExec: env.limits.denyExec,
          writeRules: writePlan.rules,
          change: request.writes !== undefined,
        },
        landlockFs
      );
      spawnEnv.BOUNDARY_SB_PLAN_FD = String(PLAN_FD);
      spawnEnv.BOUNDARY_SB_STATUS_FD = String(STATUS_FD);
      sandboxed = { file: python, args: (script) => ['-I', '-S', '-c', LANDLOCK_BOOT, script], plan: JSON.stringify(plan) };
    } else {
      const writeAllow = request.writeAllow ?? (request.writes ? writeAllowFor(request.writes) : undefined);
      const profile = buildHostRunProfile({
        ...env.limits,
        scratchDir: scratch,
        writeAllow,
      });
      sandboxed = {
        file: SANDBOX_EXEC,
        args: (script) => ['-p', profile, BASH, '--noprofile', '--norc', '-c', script],
      };
    }
    // Seatbelt refuses some read-only programs; Landlock runs them all, so Linux needs no helper.
    const split = platform === 'linux' ? null : readHelperSplit(request.command);

    let helper: ChildProcess | null = null;
    let shell: ChildProcess | null = null;
    const stopAll = (): void => {
      stop(helper);
      stop(shell);
    };
    const stdout = collector(stopAll);
    const stderr = collector(() => undefined);
    let status = '';

    const result = await new Promise<HostRunResult>((resolve, reject) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        stopAll();
      }, request.timeoutMs);

      const finish = (exitCode: number | null): void => {
        clearTimeout(timer);
        resolve({
          exitCode,
          stdout: stdout.text(),
          stderr: stderr.text(),
          truncated: stdout.over(),
          timedOut,
          helper: split ? split.argv[0] : null,
          durationMs: now() - started,
        });
      };
      const fail = (err: Error): void => {
        clearTimeout(timer);
        stopAll();
        reject(err);
      };

      if (split) {
        helper = spawn(split.argv[0], split.argv.slice(1), {
          cwd: request.cwd,
          env: spawnEnv,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        // Once the shell exists it may have written files, so the call must end with its result:
        // a rejection tells the caller nothing ran.
        helper.on('error', (err) => {
          if (shell) stop(helper);
          else fail(err);
        });
        helper.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
      }

      if (split && !split.rest) {
        helper!.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
        helper!.on('close', (code) => finish(code));
        return;
      }

      const startShell = (): void => {
        const script = split ? split.rest! : request.command;
        shell = spawn(sandboxed.file, sandboxed.args(script), {
          cwd: request.cwd,
          env: spawnEnv,
          detached: true,
          stdio: [split ? 'pipe' : 'ignore', 'pipe', 'pipe', ...(sandboxed.plan !== undefined ? (['pipe', 'pipe'] as const) : [])],
        });
        if (sandboxed.plan !== undefined) {
          const planPipe = shell.stdio[PLAN_FD] as Writable | null;
          const statusPipe = shell.stdio[STATUS_FD] as Readable | null;
          planPipe?.on('error', () => undefined);
          planPipe?.end(sandboxed.plan);
          statusPipe?.on('data', (chunk: Buffer) => {
            if (status.length < 16) status += chunk.toString('utf8');
          });
        }
        let spawned = false;
        shell.once('spawn', () => {
          spawned = true;
        });
        // An error after the spawn (a failed kill) is followed by `close`, which ends the call.
        shell.on('error', (err) => {
          if (!spawned) fail(err);
        });
        shell.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
        shell.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
        if (split && shell.stdin) {
          // The sandboxed stage may exit before reading everything (`| head`); that isn't an error.
          shell.stdin.on('error', () => undefined);
          helper!.stdout?.pipe(shell.stdin);
        }
        shell.on('close', (code) => {
          stop(helper);
          finish(code);
        });
      };
      // A failed helper spawn must mean the shell never started, so a caller can tell nothing ran.
      if (helper) helper.once('spawn', startShell);
      else startShell();
    });
    // Only the bootstrap writes `ready`, just before it runs bash: without it, the command never
    // ran, whatever its output says. A command can't fake a refusal by printing the marker.
    if (platform === 'linux' && !status.startsWith('ready')) {
      const marked = result.exitCode === LANDLOCK_UNAVAILABLE_EXIT && result.stderr.startsWith(LANDLOCK_UNAVAILABLE_MARK);
      const why = marked ? result.stderr.slice(LANDLOCK_UNAVAILABLE_MARK.length).split('\n')[0] : 'the sandbox did not start';
      throw new HostRunSandboxUnavailable(`The command didn't run: ${APP_NAME} couldn't sandbox it on this Linux system (${why}).`);
    }
    return result;
  } finally {
    await removeUntouched(made);
    await fs.promises.rm(scratch, { recursive: true, force: true }).catch((): void => undefined);
  }
}
