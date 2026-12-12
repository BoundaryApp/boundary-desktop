import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LANDLOCK_BOOT, LANDLOCK_UNAVAILABLE_EXIT, LANDLOCK_UNAVAILABLE_MARK } from '../hostRunLandlockBoot';

/**
 * Runs the bootstrap under python3 with stand-ins: `platform` says Linux, `ctypes.CDLL` returns a
 * fake libc that records each syscall and prctl, and `os.execve` prints what it would run. The
 * seccomp program is printed too and checked below with a small BPF interpreter.
 */
const PRELUDE = `
import ctypes, json, os, struct, sys, types
FAKE = json.loads(os.environ.get('FAKE', '{}'))
fake_platform = types.ModuleType('platform')
fake_platform.system = lambda: FAKE.get('system', 'Linux')
fake_platform.machine = lambda: FAKE.get('machine', 'x86_64')
sys.modules['platform'] = fake_platform
if not hasattr(os, 'O_PATH'):
    os.O_PATH = 0
LOG = []
PROG = []
class FakeLib:
    class Fn:
        def __init__(self, impl): self.impl, self.restype = impl, None
        def __call__(self, *args): return self.impl(*args)
    def __init__(self):
        self.syscall = FakeLib.Fn(self._syscall)
        self.prctl = FakeLib.Fn(self._prctl)
    def _syscall(self, nr, *args):
        nr = nr.value
        if nr == 444:
            if args[0] is None:
                abi = FAKE.get('abi', 5)
                LOG.append(['abi?'])
                return abi
            attr = args[0]._obj
            LOG.append(['create', args[1].value, attr.fs, attr.net, attr.scoped])
            return os.open(os.devnull, os.O_RDONLY)
        if nr == 445:
            allowed, _fd = struct.unpack('=Qi', args[2]._obj.raw[:12])
            LOG.append(['add', allowed])
            return -1 if FAKE.get('fail_add') else 0
        if nr == 446:
            LOG.append(['restrict'])
            return 0
        return -1
    def _prctl(self, option, *args):
        LOG.append(['prctl', option])
        if option == 22:
            prog = args[1]._obj
            for i in range(prog.len):
                f = prog.filter[i]
                PROG.append([f.code, f.jt, f.jf, f.k])
        return 0
ctypes.CDLL = lambda *a, **k: FakeLib()
def fake_execve(file, argv, env):
    sys.stdout.write(json.dumps({'file': file, 'argv': argv, 'log': LOG, 'prog': PROG, 'planInEnv': any(k.startswith('BOUNDARY_SB_') for k in env)}))
    sys.stdout.flush()
    os._exit(0)
os.execve = fake_execve
`;

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** `planFile` and `statusFile` become descriptors 3 and 4, as the runner's pipes are. */
function runBoot(opts: {
  fake?: Record<string, unknown>;
  env?: Record<string, string>;
  args?: string[];
  planFile?: string;
  statusFile?: string;
}): Run {
  const fds = opts.planFile && opts.statusFile ? [fs.openSync(opts.planFile, 'r'), fs.openSync(opts.statusFile, 'w')] : [];
  try {
    const result = spawnSync('python3', ['-S', '-c', `${PRELUDE}\n${LANDLOCK_BOOT}`, ...(opts.args ?? ['echo hi'])], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', FAKE: JSON.stringify(opts.fake ?? {}), ...opts.env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe', ...fds],
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    for (const fd of fds) fs.closeSync(fd);
  }
}

type Insn = [number, number, number, number];
const EPERM = 0x00050000 | 1;
const ALLOW = 0x7fff0000;
const KILL = 0x80000000;

/** Runs a classic BPF seccomp program over (arch, nr, args) and returns its verdict. */
function verdict(prog: Insn[], data: { arch?: number; nr: number; args?: number[] }): number {
  const words: Record<number, number> = { 0: data.nr, 4: data.arch ?? 0xc000003e };
  (data.args ?? []).forEach((value, i) => {
    words[16 + 8 * i] = value >>> 0;
  });
  let acc = 0;
  for (let pc = 0; pc < prog.length; pc += 1) {
    const [code, jt, jf, k] = prog[pc];
    if (code === 0x20) acc = words[k] ?? 0;
    else if (code === 0x54) acc = (acc & k) >>> 0;
    else if (code === 0x15) pc += acc === k ? jt : jf;
    else if (code === 0x35) pc += acc >= k ? jt : jf;
    else if (code === 0x06) return k >>> 0;
    else throw new Error(`unexpected BPF code ${code}`);
  }
  throw new Error('program fell off the end');
}

const X86 = { socket: 41, ioctl: 16, kill: 62, tgkill: 234, truncate: 76, chmod: 90, utimensat: 280, read: 0, ioUring: 425 };

describe.runIf(spawnSync('python3', ['--version']).status === 0)('LANDLOCK_BOOT', () => {
  let dir: string;
  let planPath: string;
  let statusPath: string;
  const ready = (): string => fs.readFileSync(statusPath, 'utf8');
  const writePlan = (plan: unknown): void => fs.writeFileSync(planPath, typeof plan === 'string' ? plan : JSON.stringify(plan));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landlock-boot-'));
    planPath = path.join(dir, 'plan.json');
    statusPath = path.join(dir, 'status');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (fake: Record<string, unknown> = {}, args?: string[]): Run =>
    runBoot({ fake, env: { BOUNDARY_SB_PLAN_FD: '3', BOUNDARY_SB_STATUS_FD: '4' }, args, planFile: planPath, statusFile: statusPath });

  it('applies the rules, sets no_new_privs before restricting, then runs bash with the command', () => {
    writePlan({ version: 1, change: false, rules: [{ path: dir, rights: ['read_file', 'read_dir'] }, { path: path.join(dir, 'gone'), rights: ['read_file'] }] });
    const out = run();
    expect(out.stderr).toBe('');
    const parsed = JSON.parse(out.stdout);
    expect(parsed.argv).toEqual(['bash', '--noprofile', '--norc', '-c', 'echo hi']);
    expect(parsed.planInEnv).toBe(false);
    const steps = parsed.log.map((entry: unknown[]) => (entry[0] === 'prctl' ? `prctl ${entry[1]}` : entry[0]));
    // The missing path gets no rule; nnp (38) comes before restrict, seccomp (22) after.
    expect(steps).toEqual(['abi?', 'prctl 21', 'create', 'add', 'prctl 38', 'restrict', 'prctl 22']);
    expect(parsed.log.find((e: unknown[]) => e[0] === 'add')[1]).toBe(4 | 8);
    expect(ready()).toBe('ready');
  });

  it('gives no rule to a rule path that is now a link', () => {
    fs.symlinkSync(dir, path.join(dir, 'link'));
    writePlan({ version: 1, change: false, rules: [{ path: path.join(dir, 'link'), rights: ['read_file'] }] });
    const parsed = JSON.parse(run().stdout);
    expect(parsed.log.some((e: unknown[]) => e[0] === 'add')).toBe(false);
  });

  it('handles TCP on ABI 4 and scopes signals on ABI 6, with the matching struct size', () => {
    writePlan({ version: 1, change: false, rules: [] });
    const abi3 = JSON.parse(run({ abi: 3 }).stdout).log.find((e: unknown[]) => e[0] === 'create');
    writePlan({ version: 1, change: false, rules: [] });
    const abi4 = JSON.parse(run({ abi: 4 }).stdout).log.find((e: unknown[]) => e[0] === 'create');
    writePlan({ version: 1, change: false, rules: [] });
    const abi6 = JSON.parse(run({ abi: 6 }).stdout).log.find((e: unknown[]) => e[0] === 'create');
    expect(abi3).toEqual(['create', 8, (1 << 15) - 1, 0, 0]);
    expect(abi4).toEqual(['create', 16, (1 << 15) - 1, 3, 0]);
    expect(abi6).toEqual(['create', 24, (1 << 15) - 1, 3, 3]);
  });

  it('drops rights a file rule cannot hold and rights the ABI does not handle', () => {
    const file = path.join(dir, 'f.txt');
    fs.writeFileSync(file, '');
    writePlan({ version: 1, change: true, rules: [{ path: file, rights: ['write_file', 'truncate', 'make_reg'] }] });
    const add = JSON.parse(run({ abi: 2 }).stdout).log.find((e: unknown[]) => e[0] === 'add');
    expect(add[1]).toBe(2);
  });

  describe('seccomp program', () => {
    const programFor = (fake: Record<string, unknown>, change: boolean): Insn[] => {
      writePlan({ version: 1, change, rules: [] });
      return JSON.parse(run(fake).stdout).prog;
    };

    it('denies network sockets, truncate, TIOCSTI and io_uring, and allows netlink and ordinary calls', () => {
      const prog = programFor({ abi: 5 }, false);
      expect(verdict(prog, { nr: X86.socket, args: [2] })).toBe(EPERM); // AF_INET
      expect(verdict(prog, { nr: X86.socket, args: [10] })).toBe(EPERM); // AF_INET6
      expect(verdict(prog, { nr: X86.socket, args: [1] })).toBe(EPERM); // AF_UNIX
      expect(verdict(prog, { nr: X86.socket, args: [16] })).toBe(ALLOW); // AF_NETLINK
      expect(verdict(prog, { nr: X86.truncate })).toBe(EPERM);
      expect(verdict(prog, { nr: X86.ioUring })).toBe(EPERM);
      expect(verdict(prog, { nr: X86.ioctl, args: [0, 0x5412] })).toBe(EPERM);
      expect(verdict(prog, { nr: X86.ioctl, args: [0, 0x5401] })).toBe(ALLOW);
      expect(verdict(prog, { nr: X86.read })).toBe(ALLOW);
    });

    it('kills a call from another architecture and refuses x32 numbers', () => {
      const prog = programFor({ abi: 5 }, false);
      expect(verdict(prog, { nr: X86.read, arch: 0x40000003 })).toBe(KILL);
      expect(verdict(prog, { nr: 0x40000000 + X86.socket })).toBe(EPERM);
    });

    it('denies metadata calls in a read and allows them in a change', () => {
      expect(verdict(programFor({ abi: 5 }, false), { nr: X86.chmod })).toBe(EPERM);
      expect(verdict(programFor({ abi: 5 }, false), { nr: X86.utimensat })).toBe(EPERM);
      expect(verdict(programFor({ abi: 5 }, true), { nr: X86.chmod })).toBe(ALLOW);
    });

    it('limits kill to the own process group below ABI 6 and leaves signals to Landlock from ABI 6', () => {
      const old = programFor({ abi: 5 }, false);
      expect(verdict(old, { nr: X86.kill, args: [0, 15] })).toBe(ALLOW);
      expect(verdict(old, { nr: X86.kill, args: [1234, 15] })).toBe(EPERM);
      expect(verdict(old, { nr: X86.kill, args: [-1, 9] })).toBe(EPERM);
      expect(verdict(old, { nr: X86.tgkill })).toBe(EPERM);
      const scoped = programFor({ abi: 6 }, false);
      expect(verdict(scoped, { nr: X86.kill, args: [1234, 15] })).toBe(ALLOW);
      expect(verdict(scoped, { nr: X86.tgkill })).toBe(ALLOW);
      expect(verdict(scoped, { nr: X86.truncate })).toBe(EPERM);
    });

    it('below ABI 3, refuses a read-only open that truncates, and openat2', () => {
      const old = programFor({ abi: 2 }, false);
      const ENOSYS = 0x00050000 | 38;
      expect(verdict(old, { nr: 257, args: [0, 0, 0x200] })).toBe(EPERM); // openat O_RDONLY|O_TRUNC
      expect(verdict(old, { nr: 257, args: [0, 0, 0x241] })).toBe(ALLOW); // O_WRONLY|O_CREAT|O_TRUNC
      expect(verdict(old, { nr: 257, args: [0, 0, 0] })).toBe(ALLOW);
      expect(verdict(old, { nr: 2, args: [0, 0x200] })).toBe(EPERM); // open
      expect(verdict(old, { nr: 437 })).toBe(ENOSYS);
      const newer = programFor({ abi: 3 }, false);
      expect(verdict(newer, { nr: 257, args: [0, 0, 0x200] })).toBe(ALLOW);
      expect(verdict(newer, { nr: 437 })).toBe(ALLOW);
    });

    it('below ABI 6, refuses asking the kernel to signal a chosen process', () => {
      const old = programFor({ abi: 5 }, false);
      for (const cmd of [8, 10, 15]) expect(verdict(old, { nr: 72, args: [0, cmd] })).toBe(EPERM);
      expect(verdict(old, { nr: 72, args: [0, 1] })).toBe(ALLOW); // F_GETFD
      expect(verdict(old, { nr: X86.ioctl, args: [0, 0x8901] })).toBe(EPERM);
      expect(verdict(old, { nr: X86.ioctl, args: [0, 0x8902] })).toBe(EPERM);
      const scoped = programFor({ abi: 6 }, false);
      expect(verdict(scoped, { nr: 72, args: [0, 8] })).toBe(ALLOW);
      expect(verdict(scoped, { nr: X86.ioctl, args: [0, 0x8901] })).toBe(ALLOW);
      expect(verdict(scoped, { nr: X86.ioctl, args: [0, 0x5412] })).toBe(EPERM);
    });

    it('uses the aarch64 numbers there', () => {
      const prog = programFor({ abi: 5, machine: 'aarch64' }, false);
      const arm = 0xc00000b7;
      expect(verdict(prog, { arch: arm, nr: 198, args: [2] })).toBe(EPERM);
      expect(verdict(prog, { arch: arm, nr: 45 })).toBe(EPERM);
      expect(verdict(prog, { arch: arm, nr: 25, args: [0, 8] })).toBe(EPERM); // fcntl F_SETOWN
      expect(verdict(programFor({ abi: 2, machine: 'aarch64' }, false), { arch: arm, nr: 56, args: [0, 0, 0x200] })).toBe(EPERM);
      expect(verdict(prog, { arch: arm, nr: 0x40000000 })).toBe(ALLOW);
      expect(verdict(prog, { arch: 0xc000003e, nr: 0 })).toBe(KILL);
    });
  });

  describe('refuses before running anything', () => {
    const expectRefused = (out: Run, why: RegExp): void => {
      expect(out.status).toBe(LANDLOCK_UNAVAILABLE_EXIT);
      expect(out.stderr.startsWith(LANDLOCK_UNAVAILABLE_MARK)).toBe(true);
      expect(out.stderr).toMatch(why);
      expect(out.stdout).toBe('');
      expect(fs.existsSync(statusPath) ? ready() : '').toBe('');
    };

    it('without Landlock', () => {
      writePlan({ version: 1, change: false, rules: [] });
      expectRefused(run({ abi: -1 }), /Landlock is not available/);
    });

    it('off Linux and on an unknown architecture', () => {
      writePlan({ version: 1, change: false, rules: [] });
      expectRefused(run({ system: 'Darwin' }), /not Linux/);
      expectRefused(run({ machine: 'riscv64' }), /unsupported architecture/);
    });

    it('with no plan, a broken plan or an unknown version', () => {
      expectRefused(runBoot({}), /no plan/);
      expectRefused(runBoot({ env: { BOUNDARY_SB_PLAN_FD: '3' } }), /no status descriptor/);
      writePlan('{not json');
      expectRefused(run(), /could not read the plan/);
      writePlan({ version: 2, rules: [] });
      expectRefused(run(), /unknown plan version/);
    });

    it('with no command', () => {
      writePlan({ version: 1, change: false, rules: [] });
      expectRefused(run({}, []), /no command/);
    });

    it('when a rule cannot be added or names an unknown right', () => {
      writePlan({ version: 1, change: false, rules: [{ path: dir, rights: ['read_file'] }] });
      expectRefused(run({ fail_add: true }), /could not add a rule/);
      writePlan({ version: 1, change: false, rules: [{ path: dir, rights: ['fly'] }] });
      expectRefused(run(), /unknown right fly/);
    });
  });

  it('prints the ABI in probe mode and runs nothing', () => {
    const out = runBoot({ fake: { abi: 6 }, env: { BOUNDARY_SB_PROBE: '1' } });
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ abi: 6 });
  });
});
