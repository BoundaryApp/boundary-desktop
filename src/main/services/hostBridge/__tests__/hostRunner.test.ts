import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realLandlockFs } from '../hostRunLandlock';
import { LANDLOCK_BOOT, LANDLOCK_UNAVAILABLE_EXIT, LANDLOCK_UNAVAILABLE_MARK } from '../hostRunLandlockBoot';
import { HOST_RUN_DENY_EXEC, HOST_RUN_DENY_MACH } from '../hostRunPaths';
import { findPython3, HOST_RUN_OUTPUT_MAX, HostRunSandboxUnavailable, runHostCommand, type HostRunEnvironment } from '../hostRunner';
import { predictWrites } from '../hostRunPredict';
import { realPredictFs } from '../hostRunPredictFs';
import { buildSystemRunProfile, writeAllowFor } from '../hostRunProfile';

/**
 * Runs real commands under `sandbox-exec`, so it checks the profile itself rather than a model of
 * it. Every path is under a temp folder the test makes.
 */
describe.runIf(process.platform === 'darwin')('runHostCommand (macOS sandbox)', () => {
  let root: string;
  let env: HostRunEnvironment;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-run-test-')));
    fs.mkdirSync(path.join(root, 'open'));
    fs.mkdirSync(path.join(root, 'denied'));
    fs.writeFileSync(path.join(root, 'open', 'note.txt'), 'readable\n');
    fs.writeFileSync(path.join(root, 'denied', 'secret.txt'), 'hidden\n');
    env = {
      home: root,
      user: os.userInfo().username,
      scratchRoot: path.join(root, 'scratch'),
      limits: { denyPaths: [path.join(root, 'denied')], denyExec: HOST_RUN_DENY_EXEC, denyMach: [] },
    };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const run = (command: string, timeoutMs = 20_000) => runHostCommand({ command, cwd: root, timeoutMs }, env);

  it('reads files outside the denied paths', async () => {
    const result = await run('cat open/note.txt');
    expect(result).toMatchObject({ exitCode: 0, stdout: 'readable\n', helper: null, timedOut: false });
  });

  it('refuses writes outside the scratch folder and leaves no file', async () => {
    const result = await run('echo x > open/new.txt');
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/not permitted/i);
    expect(fs.existsSync(path.join(root, 'open', 'new.txt'))).toBe(false);
  });

  it('refuses deleting a file', async () => {
    const result = await run('rm open/note.txt');
    expect(result.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(root, 'open', 'note.txt'))).toBe(true);
  });

  it('lets the command write in its own TMPDIR and removes it after', async () => {
    const result = await run('echo hi > "$TMPDIR/t" && cat "$TMPDIR/t" && echo "$TMPDIR"');
    expect(result.exitCode).toBe(0);
    const tmp = result.stdout.trim().split('\n')[1];
    expect(tmp.startsWith(path.join(root, 'scratch'))).toBe(true);
    expect(fs.existsSync(tmp)).toBe(false);
  });

  it('refuses reads and listings of denied paths', async () => {
    expect((await run('cat denied/secret.txt')).exitCode).not.toBe(0);
    expect((await run('ls denied')).exitCode).not.toBe(0);
  });

  it('refuses programs on the deny list and programs copied into scratch', async () => {
    expect((await run("osascript -e 'return 1'")).exitCode).not.toBe(0);
    const copied = await run('cp /bin/echo "$TMPDIR/e" && "$TMPDIR/e" hi');
    expect(copied.exitCode).not.toBe(0);
    expect(copied.stdout).toBe('');
  });

  it('denies Launch Services lookups when the Mach deny list is applied', async ({ skip }) => {
    // A lookup rather than an open, so a failing test can't launch an app. Python reaches the
    // C API through ctypes; without a working python3 (no Command Line Tools) there's nothing to check.
    const script = [
      'import ctypes, ctypes.util',
      "cf = ctypes.cdll.LoadLibrary(ctypes.util.find_library('CoreFoundation'))",
      "cs = ctypes.cdll.LoadLibrary('/System/Library/Frameworks/CoreServices.framework/CoreServices')",
      'cf.CFStringCreateWithCString.restype = ctypes.c_void_p',
      'cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]',
      'cs.LSCopyApplicationURLsForBundleIdentifier.restype = ctypes.c_void_p',
      'cs.LSCopyApplicationURLsForBundleIdentifier.argtypes = [ctypes.c_void_p, ctypes.c_void_p]',
      'cf.CFArrayGetCount.argtypes = [ctypes.c_void_p]',
      "r = cs.LSCopyApplicationURLsForBundleIdentifier(cf.CFStringCreateWithCString(None, b'com.apple.finder', 0x08000100), None)",
      "print('found' if r and cf.CFArrayGetCount(r) > 0 else 'none')",
    ].join('\n');
    fs.writeFileSync(path.join(root, 'open', 'lookup.py'), script);
    const control = await run('/usr/bin/python3 -I open/lookup.py');
    if (control.stdout.trim() !== 'found') skip();
    env.limits = { ...env.limits, denyMach: HOST_RUN_DENY_MACH };
    const result = await run('/usr/bin/python3 -I open/lookup.py');
    expect(result.stdout.trim()).toBe('none');
    // Starts python3 twice and loads CoreServices each time; cold macOS CI runners take over 5 s.
  }, 20_000);

  it('refuses network access', async () => {
    const result = await run('/usr/bin/curl -sS -m 5 http://127.0.0.1:9/');
    expect(result.exitCode).not.toBe(0);
  });

  it('passes no Boundary environment through', async () => {
    process.env.HOST_RUN_TEST_SECRET = 'leak';
    try {
      const result = await run('env');
      expect(result.stdout).not.toContain('HOST_RUN_TEST_SECRET');
    } finally {
      delete process.env.HOST_RUN_TEST_SECRET;
    }
  });

  it('runs ps outside the sandbox and pipes it into the sandboxed rest', async () => {
    const result = await run('ps -o pid= -p 1 | wc -l');
    expect(result).toMatchObject({ exitCode: 0, helper: '/bin/ps' });
    expect(result.stdout.trim()).toBe('1');
  });

  it('stops at the output cap', async () => {
    const result = await run('yes');
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBe(HOST_RUN_OUTPUT_MAX);
  });

  it('stops a command that outlives its timeout', async () => {
    const result = await run('/bin/sleep 30', 200);
    expect(result.timedOut).toBe(true);
    expect(result.durationMs).toBeLessThan(30_000);
  });

  describe('with a write allow', () => {
    /** Predicts like the handler does, then runs under what the prediction allows. */
    async function runPredicted(command: string, denyPaths = env.limits.denyPaths) {
      const prediction = await predictWrites(command, { cwd: root, home: root, denyPaths, fs: realPredictFs });
      if (prediction.kind !== 'change') throw new Error(`expected a change, got ${JSON.stringify(prediction)}`);
      return runHostCommand({ command, cwd: root, timeoutMs: 20_000, writeAllow: writeAllowFor(prediction.writes) }, env);
    }

    it('lets the predicted file change and refuses another file in the same command', async () => {
      const result = await runHostCommand(
        {
          command: 'echo x > open/a.txt; echo y > open/b.txt',
          cwd: root,
          timeoutMs: 20_000,
          writeAllow: { literals: [path.join(root, 'open', 'a.txt')], subpaths: [], regexes: [] },
        },
        env
      );
      expect(fs.readFileSync(path.join(root, 'open', 'a.txt'), 'utf8')).toBe('x\n');
      expect(result.stderr).toMatch(/b\.txt.*Operation not permitted/);
      expect(fs.existsSync(path.join(root, 'open', 'b.txt'))).toBe(false);
    });

    it('runs sed -i with the temp pattern the predictor gives', async () => {
      fs.writeFileSync(path.join(root, 'open', 'a.txt'), 'aaa\n');
      const result = await runPredicted('sed -i "" s/a/b/g open/a.txt');
      expect(result.exitCode).toBe(0);
      expect(fs.readFileSync(path.join(root, 'open', 'a.txt'), 'utf8')).toBe('bbb\n');
      expect(fs.readdirSync(path.join(root, 'open')).sort()).toEqual(['a.txt', 'note.txt']);
    });

    it('round-trips a name with a quote, a space and non-ASCII through prediction and profile', async () => {
      const name = 'od"d na\u00efme *.txt';
      fs.writeFileSync(path.join(root, 'open', name), 'aaa\n');
      const result = await runPredicted(`sed -i '' s/a/b/g 'open/${name}'`);
      expect(result.stderr).toBe('');
      expect(result.exitCode).toBe(0);
      expect(fs.readFileSync(path.join(root, 'open', name), 'utf8')).toBe('bbb\n');
      expect((await runPredicted(`rm 'open/${name}'`)).exitCode).toBe(0);
      expect(fs.existsSync(path.join(root, 'open', name))).toBe(false);
    });

    it('allows a whole tree for rm -r and mkdir -p', async () => {
      fs.mkdirSync(path.join(root, 'open', 'd', 'e'), { recursive: true });
      fs.writeFileSync(path.join(root, 'open', 'd', 'e', 'f.txt'), 'x');
      expect((await runPredicted('rm -r open/d')).exitCode).toBe(0);
      expect(fs.existsSync(path.join(root, 'open', 'd'))).toBe(false);
      expect((await runPredicted('mkdir -p open/m/n')).exitCode).toBe(0);
      expect(fs.existsSync(path.join(root, 'open', 'm', 'n'))).toBe(true);
    });

    it('keeps a denied path unwritable even when it is listed in the allow', async () => {
      const result = await runHostCommand(
        {
          command: 'echo x > denied/secret.txt',
          cwd: root,
          timeoutMs: 20_000,
          writeAllow: { literals: [path.join(root, 'denied', 'secret.txt')], subpaths: [path.join(root, 'denied')], regexes: [] },
        },
        env
      );
      expect(result.exitCode).not.toBe(0);
      expect(fs.readFileSync(path.join(root, 'denied', 'secret.txt'), 'utf8')).toBe('hidden\n');
    });

    it('writes the symlink target, the path the predictor allows', async () => {
      fs.mkdirSync(path.join(root, 'other'));
      fs.writeFileSync(path.join(root, 'other', 'target.txt'), 'old\n');
      fs.symlinkSync(path.join(root, 'other', 'target.txt'), path.join(root, 'open', 'link'));
      const result = await runPredicted('echo x > open/link');
      expect(result.exitCode).toBe(0);
      expect(fs.readFileSync(path.join(root, 'other', 'target.txt'), 'utf8')).toBe('x\n');
      expect(fs.lstatSync(path.join(root, 'open', 'link')).isSymbolicLink()).toBe(true);
    });
  });
});

/**
 * The Linux branch where it can be checked off Linux: the bootstrap refuses before the command
 * runs, and the runner cleans up after it. Uses the real python3 and bootstrap.
 *
 * The read rules walk from `/` and list every folder above a denied path, which here includes
 * the macOS temp folder; with tens of thousands of entries in it that takes seconds. The
 * bootstrap refuses before reading the plan, so the walk lists nothing.
 */
describe.runIf(process.platform !== 'linux' && findPython3() !== null)('runHostCommand (Linux branch, refusing)', () => {
  let root: string;
  let env: HostRunEnvironment;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-run-linux-')));
    env = {
      home: root,
      user: os.userInfo().username,
      scratchRoot: path.join(root, 'scratch'),
      platform: 'linux',
      limits: { denyPaths: [path.join(root, 'denied')], denyExec: [], denyMach: [] },
      landlockFs: { ...realLandlockFs, readdir: async () => [] },
    };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('refuses when the sandbox cannot be set up, runs nothing, and removes the file it made ahead', async () => {
    const target = path.join(root, 'new.txt');
    const run = runHostCommand(
      { command: `echo ran > ${root}/ran.txt; echo x > ${target}`, cwd: root, timeoutMs: 20_000, writes: [{ path: target, op: 'create' }] },
      env
    );
    await expect(run).rejects.toBeInstanceOf(HostRunSandboxUnavailable);
    await expect(run).rejects.toThrow(/couldn't sandbox it on this Linux system \(not Linux\)/);
    expect(fs.existsSync(path.join(root, 'ran.txt'))).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readdirSync(path.join(root, 'scratch'))).toEqual([]);
  });

  it('refuses a scratch root other users can write to', async () => {
    fs.mkdirSync(path.join(root, 'scratch'));
    fs.chmodSync(path.join(root, 'scratch'), 0o777);
    await expect(runHostCommand({ command: 'true', cwd: root, timeoutMs: 5_000 }, env)).rejects.toThrow(/isn't private to this user/);
  });

  it('refuses without python3', async () => {
    await expect(runHostCommand({ command: 'true', cwd: root, timeoutMs: 5_000 }, { ...env, python: null })).rejects.toThrow(/need python3/);
  });

  it('refuses a write Landlock cannot limit before making anything', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'a');
    await expect(
      runHostCommand({ command: 'rm a.txt', cwd: root, timeoutMs: 5_000, writes: [{ path: path.join(root, 'a.txt'), op: 'delete' }] }, env)
    ).rejects.toThrow(/can't limit a write/);
    expect(fs.existsSync(path.join(root, 'a.txt'))).toBe(true);
  });
});

/**
 * Runs real commands under the Landlock and seccomp sandbox, so it checks the kernel's enforcement
 * rather than the plan. Needs Linux 5.13+ with Landlock on and python3; it doesn't run on macOS.
 */
describe.runIf(process.platform === 'linux')('runHostCommand (Linux sandbox)', () => {
  let root: string;
  let env: HostRunEnvironment;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-run-test-')));
    fs.mkdirSync(path.join(root, 'open', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(root, 'denied'));
    fs.writeFileSync(path.join(root, 'open', 'note.txt'), 'readable\n');
    fs.writeFileSync(path.join(root, 'denied', 'secret.txt'), 'hidden\n');
    fs.copyFileSync('/bin/echo', path.join(root, 'open', 'bin', 'tool'));
    fs.chmodSync(path.join(root, 'open', 'bin', 'tool'), 0o755);
    env = {
      home: root,
      user: os.userInfo().username,
      scratchRoot: path.join(root, 'scratch'),
      platform: 'linux',
      limits: { denyPaths: [path.join(root, 'denied')], denyExec: [path.join(root, 'open', 'bin', 'tool')], denyMach: [] },
    };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const run = (command: string, timeoutMs = 20_000) => runHostCommand({ command, cwd: root, timeoutMs }, env);

  it('reads files outside the denied paths and system files', async () => {
    expect(await run('cat open/note.txt')).toMatchObject({ exitCode: 0, stdout: 'readable\n', helper: null });
    expect((await run('head -1 /etc/passwd')).exitCode).toBe(0);
    expect((await run('ps -e | head -1')).exitCode).toBe(0);
  });

  it('refuses writes outside the scratch folder and leaves no file', async () => {
    const result = await run('echo x > open/new.txt');
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/permission denied/i);
    expect(fs.existsSync(path.join(root, 'open', 'new.txt'))).toBe(false);
  });

  it('refuses deleting, truncating and chmod of a file', async () => {
    expect((await run('rm open/note.txt')).exitCode).not.toBe(0);
    expect((await run('truncate -s 0 open/note.txt')).exitCode).not.toBe(0);
    expect((await run('chmod 600 open/note.txt')).exitCode).not.toBe(0);
    expect(fs.readFileSync(path.join(root, 'open', 'note.txt'), 'utf8')).toBe('readable\n');
    expect(fs.statSync(path.join(root, 'open', 'note.txt')).mode & 0o777).not.toBe(0o600);
  });

  // Not `> /dev/stdout`: Node hands the child a socket for stdout on Linux, and reopening a socket
  // through /proc/self/fd fails with ENXIO whether or not the sandbox is on.
  it('lets the command write in its own TMPDIR and to /dev/null and stdout, and removes TMPDIR after', async () => {
    const result = await run('echo hi > "$TMPDIR/t" && cat "$TMPDIR/t" && echo "$TMPDIR" && echo gone > /dev/null && echo out >&1');
    expect(result.exitCode).toBe(0);
    const [hi, tmp, out] = result.stdout.trim().split('\n');
    expect(hi).toBe('hi');
    expect(out).toBe('out');
    expect(tmp.startsWith(path.join(root, 'scratch'))).toBe(true);
    expect(fs.existsSync(tmp)).toBe(false);
  });

  it('refuses reading a denied file but, unlike macOS, lists its name', async () => {
    expect((await run('cat denied/secret.txt')).exitCode).not.toBe(0);
    // Listing is hierarchical in Landlock: the root's list right covers the denied folder.
    expect((await run('ls denied')).stdout).toContain('secret.txt');
  });

  it('refuses programs on the deny list and programs copied into scratch', async () => {
    expect((await run('open/bin/tool hi')).exitCode).not.toBe(0);
    const copied = await run('cp /bin/echo "$TMPDIR/e" && "$TMPDIR/e" hi');
    expect(copied.exitCode).not.toBe(0);
    expect(copied.stdout).toBe('');
  });

  it('refuses TCP, UDP and unix sockets', async () => {
    expect((await run('exec 3<>/dev/tcp/127.0.0.1/9')).exitCode).not.toBe(0);
    expect((await run('exec 3<>/dev/udp/127.0.0.1/9')).exitCode).not.toBe(0);
    const python = findPython3();
    if (python) {
      const unix = await run(`${python} -I -c "import socket; socket.socket(socket.AF_UNIX)"`);
      expect(unix.exitCode).not.toBe(0);
    }
  });

  it('cannot signal or read the environment of a process outside the sandbox', async () => {
    const outside = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
      expect((await run(`kill ${outside.pid}`)).exitCode).not.toBe(0);
      expect(outside.exitCode).toBeNull();
      expect(outside.signalCode).toBeNull();
      expect((await run(`cat /proc/${process.pid}/environ`)).exitCode).not.toBe(0);
    } finally {
      outside.kill('SIGKILL');
    }
  });

  it('stops its own children from Landlock ABI 6, and cannot below it', async () => {
    const result = await run('sleep 30 & child=$!; kill $child && echo stopped; kill -9 0');
    if (landlockAbi() >= 6) expect(result.stdout.trim()).toBe('stopped');
    else expect(result.stdout.trim()).toBe('');
  });

  it('passes no Boundary environment through, nor the plan path', async () => {
    process.env.HOST_RUN_TEST_SECRET = 'leak';
    try {
      const result = await run('env; ls -A "$TMPDIR"');
      expect(result.stdout).not.toContain('HOST_RUN_TEST_SECRET');
      expect(result.stdout).not.toContain('BOUNDARY_SB_');
    } finally {
      delete process.env.HOST_RUN_TEST_SECRET;
    }
  });

  it('returns the result of a command that prints the refusal marker, rather than calling it a refusal', async () => {
    const result = await run(`echo '${LANDLOCK_UNAVAILABLE_MARK}fake' >&2; exit ${LANDLOCK_UNAVAILABLE_EXIT}`);
    expect(result.exitCode).toBe(LANDLOCK_UNAVAILABLE_EXIT);
  });

  it('stops at the output cap and at the timeout', async () => {
    const capped = await run('yes');
    expect(capped.truncated).toBe(true);
    expect(capped.stdout.length).toBe(HOST_RUN_OUTPUT_MAX);
    const slow = await run('sleep 30', 200);
    expect(slow.timedOut).toBe(true);
  });

  describe('with predicted writes', () => {
    async function runPredicted(command: string) {
      const prediction = await predictWrites(command, { cwd: root, home: root, denyPaths: env.limits.denyPaths, fs: realPredictFs });
      if (prediction.kind !== 'change') throw new Error(`expected a change, got ${JSON.stringify(prediction)}`);
      return runHostCommand({ command, cwd: root, timeoutMs: 20_000, writes: prediction.writes }, env);
    }

    it('lets the predicted file change and refuses another file in the same command', async () => {
      fs.writeFileSync(path.join(root, 'open', 'a.txt'), 'a\n');
      fs.writeFileSync(path.join(root, 'open', 'b.txt'), 'b\n');
      const result = await runHostCommand(
        {
          command: 'echo x > open/a.txt; echo y > open/b.txt',
          cwd: root,
          timeoutMs: 20_000,
          writes: [{ path: path.join(root, 'open', 'a.txt'), op: 'modify' }],
        },
        env
      );
      expect(fs.readFileSync(path.join(root, 'open', 'a.txt'), 'utf8')).toBe('x\n');
      expect(result.stderr).toMatch(/b\.txt.*Permission denied/);
      expect(fs.readFileSync(path.join(root, 'open', 'b.txt'), 'utf8')).toBe('b\n');
    });

    it('creates a predicted new file, and removes it again when the command never wrote it', async () => {
      expect((await runPredicted('echo x > open/new.txt')).exitCode).toBe(0);
      expect(fs.readFileSync(path.join(root, 'open', 'new.txt'), 'utf8')).toBe('x\n');
      await runPredicted('false && echo x > open/never.txt');
      expect(fs.existsSync(path.join(root, 'open', 'never.txt'))).toBe(false);
    });

    it('allows chmod and touch in a change', async () => {
      expect((await runPredicted('chmod 600 open/note.txt')).exitCode).toBe(0);
      expect(fs.statSync(path.join(root, 'open', 'note.txt')).mode & 0o777).toBe(0o600);
    });

    it('allows rm -r of a folder and mkdir -p', async () => {
      fs.mkdirSync(path.join(root, 'open', 'd', 'e'), { recursive: true });
      fs.writeFileSync(path.join(root, 'open', 'd', 'e', 'f.txt'), 'x');
      expect((await runPredicted('rm -r open/d')).exitCode).toBe(0);
      expect(fs.existsSync(path.join(root, 'open', 'd'))).toBe(false);
      expect((await runPredicted('mkdir -p open/m/n')).exitCode).toBe(0);
      expect(fs.existsSync(path.join(root, 'open', 'm', 'n'))).toBe(true);
    });

    it('writes through as the refusal for sed -i suggests', async () => {
      fs.writeFileSync(path.join(root, 'open', 'a.txt'), 'aaa\n');
      const result = await runPredicted('sed s/a/b/g open/a.txt > "$TMPDIR/a" && cat "$TMPDIR/a" > open/a.txt');
      expect(result.exitCode).toBe(0);
      expect(fs.readFileSync(path.join(root, 'open', 'a.txt'), 'utf8')).toBe('bbb\n');
    });

    it('refuses a write inside a denied path even when it is listed', async () => {
      await expect(
        runHostCommand(
          {
            command: 'echo x > denied/secret.txt',
            cwd: root,
            timeoutMs: 20_000,
            writes: [{ path: path.join(root, 'denied', 'secret.txt'), op: 'modify' }],
          },
          env
        )
      ).rejects.toThrow(/can't limit a write/);
      expect(fs.readFileSync(path.join(root, 'denied', 'secret.txt'), 'utf8')).toBe('hidden\n');
    });
  });
});

/** The kernel's Landlock ABI, from the bootstrap's probe mode. */
function landlockAbi(): number {
  const out = spawnSync(findPython3() ?? 'python3', ['-I', '-S', '-c', LANDLOCK_BOOT], {
    env: { BOUNDARY_SB_PROBE: '1' },
    encoding: 'utf8',
  });
  if (out.status !== 0) throw new Error(`Landlock probe failed: ${out.stderr}`);
  return (JSON.parse(out.stdout) as { abi: number }).abi;
}

describe.runIf(process.platform === 'linux')('Linux sandbox probe', () => {
  it('finds Landlock on this kernel', () => {
    expect(landlockAbi()).toBeGreaterThanOrEqual(1);
  });
});

describe.runIf(process.platform === 'darwin')('system profile (macOS sandbox)', () => {
  let root: string;
  let floor: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-run-system-')));
    floor = path.join(root, 'a', 'b', 'floor');
    fs.mkdirSync(floor, { recursive: true });
    fs.mkdirSync(path.join(root, 'a', 'sib'));
    fs.mkdirSync(path.join(root, 'scratch'));
    fs.writeFileSync(path.join(floor, 'secret'), 'hidden');
  });
  afterEach(() => {
    fs.chmodSync(path.join(root, 'a', 'b'), 0o755);
    fs.rmSync(root, { recursive: true, force: true });
  });

  function sandboxed(argv: string[], over: { allowExec?: string; denyExec?: string[] } = {}) {
    const profile = buildSystemRunProfile({
      scratchDir: path.join(root, 'scratch'),
      denyPaths: [floor],
      denyExec: over.denyExec ?? [],
      denyMach: [],
      allowExec: over.allowExec ?? '/bin/sh',
      allowPreferenceWrite: false,
    });
    return spawnSync('/usr/bin/sandbox-exec', ['-p', profile, ...argv], { encoding: 'utf8' });
  }

  it('refuses reads of the floor', () => {
    const run = sandboxed(['/bin/cat', path.join(floor, 'secret')]);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/Operation not permitted/);
  });

  it('refuses renaming or changing the mode of the floor\'s parent folder', () => {
    const rename = sandboxed(['/bin/mv', path.join(root, 'a', 'b'), path.join(root, 'a', 'b2')]);
    expect(rename.status).not.toBe(0);
    expect(rename.stderr).toMatch(/Operation not permitted/);
    const chmod = sandboxed(['/bin/chmod', '000', path.join(root, 'a', 'b')]);
    expect(chmod.status).not.toBe(0);
    expect(chmod.stderr).toMatch(/Operation not permitted/);
    expect(fs.existsSync(path.join(floor, 'secret'))).toBe(true);
  });

  it('allows writes elsewhere, including next to the floor\'s parents', () => {
    expect(sandboxed(['/usr/bin/touch', path.join(root, 'a', 'new')]).status).toBe(0);
    expect(sandboxed(['/bin/mv', path.join(root, 'a', 'sib'), path.join(root, 'a', 'sib2')]).status).toBe(0);
    expect(fs.existsSync(path.join(root, 'a', 'sib2'))).toBe(true);
  });

  it('refuses a denied program, and runs the allowed one even if listed as denied', () => {
    const refused = sandboxed(['/usr/bin/osascript', '-e', '1'], { denyExec: ['/usr/bin/osascript'] });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/Operation not permitted/);
    const allowed = sandboxed(['/usr/bin/true'], { allowExec: '/usr/bin/true', denyExec: ['/usr/bin/true'] });
    expect(allowed.status).toBe(0);
  });
});
