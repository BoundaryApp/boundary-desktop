import { execFile } from 'node:child_process';
import { LANDLOCK_BOOT, LANDLOCK_UNAVAILABLE_MARK } from './hostRunLandlockBoot';
import { findPython3 } from './hostRunner';

/**
 * Whether this Linux system can sandbox `host_run` (Landlock, seccomp, python3), checked once per
 * launch so Settings → Computer access can say why commands can't run. A call doesn't wait for
 * it: the bootstrap checks again and refuses before the command runs.
 */

export type LinuxSandboxState = { status: 'unknown' | 'checking' } | { status: 'ok'; abi: number } | { status: 'unavailable'; why: string };

export interface ProbeDeps {
  python(): string | null;
  /** Runs the bootstrap in probe mode; resolves with its exit code and output. */
  run(python: string): Promise<{ code: number | null; stdout: string; stderr: string }>;
}

const PROBE_TIMEOUT_MS = 10_000;

const realDeps: ProbeDeps = {
  python: () => findPython3(),
  run: (python) =>
    new Promise((resolve) => {
      execFile(
        python,
        ['-I', '-S', '-c', LANDLOCK_BOOT],
        { env: { PATH: '/usr/bin:/bin', BOUNDARY_SB_PROBE: '1' }, timeout: PROBE_TIMEOUT_MS },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
          resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        }
      );
    }),
};

/** What the probe's run means. */
export function readProbe(out: { code: number | null; stdout: string; stderr: string }): LinuxSandboxState {
  if (out.code === 0) {
    try {
      const abi = (JSON.parse(out.stdout) as { abi?: unknown }).abi;
      if (typeof abi === 'number' && abi >= 1) return { status: 'ok', abi };
    } catch {
      /* falls through */
    }
  }
  const marked = out.stderr.startsWith(LANDLOCK_UNAVAILABLE_MARK) ? out.stderr.slice(LANDLOCK_UNAVAILABLE_MARK.length).split('\n')[0] : null;
  return { status: 'unavailable', why: marked ?? 'the sandbox check did not finish' };
}

let state: LinuxSandboxState = { status: 'unknown' };

/** Starts the check once; `onDone` runs when it finishes. */
export function checkLinuxSandbox(onDone: () => void, deps: ProbeDeps = realDeps): void {
  if (state.status !== 'unknown') return;
  const python = deps.python();
  if (!python) {
    state = { status: 'unavailable', why: 'python3 was not found; the agent stack needs it too' };
    onDone();
    return;
  }
  state = { status: 'checking' };
  void deps.run(python).then(
    (out) => {
      state = readProbe(out);
      onDone();
    },
    () => {
      state = { status: 'unavailable', why: 'the sandbox check did not finish' };
      onDone();
    }
  );
}

/** Why commands can't run on this Linux system, or null when they can or the check hasn't finished. */
export function linuxSandboxProblem(): string | null {
  return state.status === 'unavailable' ? state.why : null;
}

/** For tests. */
export function resetLinuxSandboxProbe(): void {
  state = { status: 'unknown' };
}
