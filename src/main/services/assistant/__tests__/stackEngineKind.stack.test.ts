/**
 * Stack contract: `host.engine_kind` in `scripts/status.sh --json` (CR 0047 R2, stack v0.3.20),
 * which the remote stack's callback probe puts in its `containers_cannot_reach` answer. Runs only
 * under `bun run test:stack`.
 *
 * Runs the running stack's own `status.sh --json` on this computer, as an SSH host runs it for a
 * client, and reads it with Boundary's parser. The stack runs here on Docker Desktop or a Podman
 * machine, so those are the values this case can see; the Linux values are covered only by the
 * stack's stubbed `scripts/test-status-sh.sh`.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseStackStatus } from '../../stackHost/sshStackHost';
import { probeStack, skipNote, type ExecResult } from './stackHarness';

const probe = await probeStack();

function runStatus(root: string, docker: string): Promise<ExecResult> {
  // A Docker CLI named by path (bundled Podman's shim, say) goes first on the PATH, as status.sh calls `docker`.
  const dir = path.isAbsolute(docker) ? path.dirname(docker) : null;
  const env = { ...process.env, PATH: dir ? `${dir}${path.delimiter}${process.env.PATH ?? ''}` : process.env.PATH };
  const child = spawn('bash', ['scripts/status.sh', '--json'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
  child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => child.kill('SIGTERM'), 90_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
  });
}

describe.skipIf(!probe.ok)(`status.sh host.engine_kind${skipNote(probe)}`, () => {
  it("names this computer's engine, and Boundary reads it", async () => {
    if (!probe.ok) return;
    const result = await runStatus(probe.target.root, probe.target.docker);
    expect(result.code, result.stderr).toBe(0);
    const lines = result.stdout.split('\n').filter(Boolean);
    const raw = JSON.parse(lines[lines.length - 1]) as { host?: { engine_kind?: unknown } };
    // The field itself, so an older stack (no field, read as unknown) fails here rather than passing.
    expect(raw.host?.engine_kind, 'status.sh --json has no host.engine_kind: is the stack v0.3.20 or later?').toBeTypeOf('string');
    const status = parseStackStatus(lines);
    expect(status?.engine).toBe(true);
    expect(status?.engineKind).toBe(raw.host?.engine_kind);
    if (process.platform === 'darwin') expect(['docker-desktop', 'podman-machine']).toContain(status?.engineKind);
    else expect(status?.engineKind).not.toBe('unknown');
  });
});
