import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as realSpawn, spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_RUN_OUTPUT_MAX, type HostRunEnvironment } from '../hostRunner';
import { ELEVATED_WRAPPER, elevatedShellLine, parseElevatedFrame, runSystemCommand } from '../hostRunSystemRunner';
import type { SystemRun } from '../hostRunSystem';

/** A folder for one wrapper test, removed when it ends. The tests run side by side, so none is shared. */
const wrapperTest = it.extend<{ root: string }>({
  root: async ({ task: _task }, use) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wrapper-test-')));
    await use(root);
    fs.rmSync(root, { recursive: true, force: true });
  },
});

/**
 * The wrapper is POSIX sh, so these run on macOS and Linux, as the user. Real time, generous bounds.
 * Most of each test is the wrapper's own half-second poll, so they run at once.
 */
const WRAPPER_SHELLS = ['/bin/sh', '/bin/dash'].filter((sh) => fs.existsSync(sh));
/** Well under the 30 s the stopped commands sleep for, with room for a loaded machine. */
const STOPPED_EARLY_MS = 20_000;
describe.runIf(process.platform !== 'win32').concurrent.each(WRAPPER_SHELLS)('ELEVATED_WRAPPER under %s (as the user)', { timeout: 30_000 }, (shell) => {
  const wrap = (args: string[]): Promise<{ stdout: Buffer; status: number | null; ms: number }> =>
    new Promise((resolve) => {
      const started = Date.now();
      const child = realSpawn(shell, ['-c', ELEVATED_WRAPPER, 'sh', ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
      const chunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => chunks.push(c));
      child.on('close', (status) => resolve({ stdout: Buffer.concat(chunks), status, ms: Date.now() - started }));
    });
  const inSh = (script: string): string[] => ['/bin/sh', '-c', script];
  const soon = (s: number): string => String(Math.floor(Date.now() / 1000) + s);

  wrapperTest('frames the exit code and both streams', async ({ root, expect }) => {
    const r = await wrap([root, root, soon(30), ...inSh('echo hi; echo err >&2; exit 3')]);
    expect(r.status).toBe(0);
    expect(parseElevatedFrame(r.stdout)).toEqual({ exitCode: 3, stdout: 'hi\n', stderr: 'err\n', stopped: null });
  });

  wrapperTest('gives the command its own TMPDIR, removes it afterwards and leaves the caller folders alone', async ({ root, expect }) => {
    const r = await wrap([root, root, soon(30), ...inSh('echo "$TMPDIR"; echo "$HOME"; touch "$TMPDIR/x"')]);
    const frame = parseElevatedFrame(r.stdout)!;
    const [tmp, home] = frame.stdout.trim().split('\n');
    expect(home).toBe('/var/root');
    expect(fs.existsSync(tmp)).toBe(false);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  wrapperTest('stops a command at the deadline', async ({ root, expect }) => {
    const r = await wrap([root, root, soon(1), ...inSh('sleep 30')]);
    expect(r.ms).toBeLessThan(STOPPED_EARLY_MS);
    expect(parseElevatedFrame(r.stdout)?.stopped).toBe('deadline');
  });

  wrapperTest('stops a command when the stop file appears, and kills what it started', async ({ root, expect }) => {
    // Each shell's run has its own marker, since both are up at once.
    const marker = `sleep ${3017 + WRAPPER_SHELLS.indexOf(shell)}`;
    setTimeout(() => fs.writeFileSync(path.join(root, 'stop'), ''), 500);
    const r = await wrap([root, root, soon(30), ...inSh(`(${marker}; echo x) & ${marker}; echo y`)]);
    expect(r.ms).toBeLessThan(STOPPED_EARLY_MS);
    expect(parseElevatedFrame(r.stdout)?.stopped).toBe('stop');
    const left = spawnSync('/bin/ps', ['-axo', 'command']).stdout.toString();
    expect(left).not.toMatch(new RegExp(`^(\\S*/)?${marker}$`, 'm'));
  });

  wrapperTest('stops a command whose output passes the cap', async ({ root, expect }) => {
    const r = await wrap([root, root, soon(30), ...inSh(`head -c ${HOST_RUN_OUTPUT_MAX + 50_000} /dev/zero | tr '\\0' a; sleep 30`)]);
    expect(r.ms).toBeLessThan(STOPPED_EARLY_MS);
    const frame = parseElevatedFrame(r.stdout)!;
    expect(frame.stopped).toBe('output');
    expect(Buffer.byteLength(frame.stdout)).toBe(HOST_RUN_OUTPUT_MAX);
  });

  wrapperTest('frames a cut multibyte character and non-UTF-8 bytes', async ({ root, expect }) => {
    const cut = await wrap([root, root, soon(30), ...inSh('yes \u00e9 | head -c 150000')]);
    const cutFrame = parseElevatedFrame(cut.stdout)!;
    expect(cutFrame.stopped).toBe('output');
    expect(cutFrame.stdout.endsWith('\ufffd')).toBe(true);
    const raw = await wrap([root, root, soon(30), ...inSh("printf '\\377'")]);
    expect(parseElevatedFrame(raw.stdout)).toMatchObject({ exitCode: 0, stdout: '\ufffd' });
  });

  wrapperTest('reports output past the cap from a command that writes it and exits at once', async ({ root, expect }) => {
    const r = await wrap([root, root, soon(30), ...inSh(`head -c ${HOST_RUN_OUTPUT_MAX + 1000} /dev/zero | tr '\\0' a`)]);
    const frame = parseElevatedFrame(r.stdout)!;
    expect(frame.exitCode).toBe(0);
    expect(frame.stopped).toBe('output');
    expect(Buffer.byteLength(frame.stdout)).toBe(HOST_RUN_OUTPUT_MAX);
  });

  wrapperTest('gives a command past the cap a second to finish, and keeps the exit code it ends with after TERM', async ({ root, expect }) => {
    // TERM arrives while the exit code is still unwritten, however fast the machine is.
    const r = await wrap([
      root,
      root,
      soon(30),
      ...inSh(
        `trap ': >${root}/term; exit 7' TERM; : >${root}/start; head -c ${HOST_RUN_OUTPUT_MAX + 1} /dev/zero | tr '\\0' a; sleep 30 >/dev/null 2>&1 & wait`
      ),
    ]);
    const frame = parseElevatedFrame(r.stdout)!;
    expect(frame).toMatchObject({ exitCode: 7, stopped: 'output' });
    expect(Buffer.byteLength(frame.stdout)).toBe(HOST_RUN_OUTPUT_MAX);
    // A lower bound, so a slow machine can't fail it.
    const at = (name: string): number => fs.statSync(path.join(root, name)).mtimeMs;
    expect(at('term') - at('start')).toBeGreaterThanOrEqual(900);
  });

  wrapperTest('kills a command that ignores TERM', async ({ root, expect }) => {
    // The command asks for the stop itself, once it ignores TERM.
    const r = await wrap([root, root, soon(30), ...inSh(`trap '' TERM; echo $$ >${root}/pid; : >${root}/stop; while :; do sleep 0.2; done`)]);
    expect(parseElevatedFrame(r.stdout)).toMatchObject({ exitCode: 137, stopped: 'stop' });
    const pid = fs.readFileSync(path.join(root, 'pid'), 'utf8').trim();
    const state = spawnSync('/bin/ps', ['-o', 'stat=', '-p', pid]).stdout.toString().trim();
    expect(state === '' || state.startsWith('Z')).toBe(true);
  });

  wrapperTest('does not cap files the command writes, only its output streams', async ({ root, expect }) => {
    const big = path.join(root, 'big');
    const r = await wrap([root, root, soon(30), ...inSh(`head -c 1048576 /dev/zero >${big}`)]);
    expect(parseElevatedFrame(r.stdout)).toEqual({ exitCode: 0, stopped: null, stdout: '', stderr: '' });
    expect(fs.statSync(big).size).toBe(1048576);
  });

  wrapperTest('does not start the command when the deadline has passed or the stop file exists', async ({ root, expect }) => {
    const ran = path.join(root, 'ran');
    const late = await wrap([root, root, soon(-5), ...inSh(`touch ${ran}`)]);
    expect(parseElevatedFrame(late.stdout)?.stopped).toBe('deadline');
    fs.writeFileSync(path.join(root, 'stop'), '');
    const stopped = await wrap([root, root, soon(30), ...inSh(`touch ${ran}`)]);
    expect(parseElevatedFrame(stopped.stdout)?.stopped).toBe('stop');
    expect(fs.existsSync(ran)).toBe(false);
  });

  wrapperTest('treats a scratch folder removed before the start, or while it runs, as stop', async ({ root, expect }) => {
    const ran = path.join(root, 'ran');
    const gone = path.join(root, 'no-such-scratch');
    const before = await wrap([gone, root, soon(30), ...inSh(`touch ${ran}`)]);
    expect(parseElevatedFrame(before.stdout)?.stopped).toBe('stop');
    expect(fs.existsSync(ran)).toBe(false);
    const scratch = path.join(root, 'scratch');
    fs.mkdirSync(scratch);
    setTimeout(() => fs.rmSync(scratch, { recursive: true, force: true }), 500);
    const during = await wrap([scratch, root, soon(30), ...inSh('sleep 30')]);
    expect(during.ms).toBeLessThan(STOPPED_EARLY_MS);
    expect(parseElevatedFrame(during.stdout)?.stopped).toBe('stop');
  });

  wrapperTest('frames a failed cd as exit 126', async ({ root, expect }) => {
    const r = await wrap([root, path.join(root, 'missing'), soon(30), ...inSh('echo no')]);
    const frame = parseElevatedFrame(r.stdout)!;
    expect(frame.exitCode).toBe(126);
    expect(frame.stdout).toBe('');
    expect(frame.stderr).toContain('missing');
  });

  wrapperTest('frames "no command" as exit 127 and exits 0 with fewer than 4 arguments', async ({ root, expect }) => {
    for (const args of [[], [root, root, soon(5)]]) {
      const r = await wrap(args);
      expect(r.status).toBe(0);
      expect(parseElevatedFrame(r.stdout)).toEqual({ exitCode: 127, stdout: '', stderr: 'no command\n', stopped: null });
    }
  });

  wrapperTest('elevatedShellLine passes each argument through unchanged', async ({ root, expect }) => {
    const line = elevatedShellLine({
      scratchDir: root,
      cwd: root,
      deadlineEpochS: Number(soon(30)),
      argv: ['/usr/bin/printf', '%s|', "it's", 'a b', '$HOME', 'x\ny'],
    });
    const r = spawnSync(shell, ['-c', line]);
    expect(parseElevatedFrame(r.stdout)?.stdout).toBe("it's|a b|$HOME|x\ny|");
  });
});

describe('parseElevatedFrame', () => {
  it('rejects garbage, a bad header, missing bytes and leftover bytes', () => {
    expect(parseElevatedFrame('garbage')).toBeNull();
    expect(parseElevatedFrame('BOUNDARY-FRAME x none\n0\n0\nBOUNDARY-END\n')).toBeNull();
    expect(parseElevatedFrame('BOUNDARY-FRAME 0 none\n5\nabc')).toBeNull();
    expect(parseElevatedFrame('BOUNDARY-FRAME 0 none\n1\na1\nbxBOUNDARY-END\n')).toBeNull();
    expect(parseElevatedFrame('BOUNDARY-FRAME 0 none\n1\na1\nb')).toBeNull();
    expect(parseElevatedFrame('BOUNDARY-FRAME 0 none\n1\na1\nbBOUNDARY-END\nx')).toBeNull();
  });

  it('requires the trailer and allows only line ends after it', () => {
    const ok = { exitCode: 0, stopped: null as null, stdout: 'a', stderr: 'b' };
    const base = 'BOUNDARY-FRAME 0 none\n1\na1\nbBOUNDARY-END';
    expect(parseElevatedFrame(base)).toEqual(ok);
    expect(parseElevatedFrame(`${base}\n`)).toEqual(ok);
    expect(parseElevatedFrame(`${base}\n\n\n`)).toEqual(ok);
    expect(parseElevatedFrame(`${base}\r\n`)).toEqual(ok);
  });

  it('parses bytes: a cut character and non-UTF-8 bytes are decoded only in the final slices', () => {
    const frame = Buffer.concat([
      Buffer.from('BOUNDARY-FRAME 0 output\n2\n'),
      Buffer.from([0x61, 0xc3]),
      Buffer.from('1\n'),
      Buffer.from([0xff]),
      Buffer.from('BOUNDARY-END\n'),
    ]);
    expect(parseElevatedFrame(frame)).toEqual({ exitCode: 0, stopped: 'output', stdout: 'a\ufffd', stderr: '\ufffd' });
  });

  it('counts lengths in UTF-8 bytes', () => {
    expect(parseElevatedFrame('BOUNDARY-FRAME 0 stop\n2\n\u00e93\n\u20acBOUNDARY-END\n')).toEqual({ exitCode: 0, stopped: 'stop', stdout: '\u00e9', stderr: '\u20ac' });
  });
});

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  pid: undefined;
  exitCode: null;
  signalCode: null;
  kill: ReturnType<typeof vi.fn>;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = undefined;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn(() => {
    queueMicrotask(() => child.emit('close', null, 'SIGKILL'));
    return true;
  });
  return child;
}

describe('runSystemCommand', () => {
  let root: string;
  let child: FakeChild;
  let calls: Array<{ file: string; args: string[]; options: Record<string, unknown> }>;
  let spawned: Promise<void>;
  let env: HostRunEnvironment & { spawn: never };

  const setup = (): void => {
    child = fakeChild();
    calls = [];
    let mark!: () => void;
    spawned = new Promise((resolve) => (mark = resolve));
    const fake = (file: string, args: string[], options: Record<string, unknown>) => {
      calls.push({ file, args, options });
      mark();
      return child;
    };
    env = {
      home: root,
      user: 'tester',
      scratchRoot: path.join(root, 'scratch'),
      limits: { denyPaths: [path.join(root, 'denied')], denyExec: ['/usr/bin/osascript'], denyMach: [] },
      spawn: fake as never,
    };
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sysrun-test-')));
    setup();
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const elevatedRun: SystemRun = { action: 'sudo', argv: ['/usr/sbin/purge'], elevated: true };
  const userRun: SystemRun = { action: 'diskutil-eject', argv: ['/usr/sbin/diskutil', 'eject', '/Volumes/X'], elevated: false };
  const request = (run: SystemRun, over: Partial<{ timeoutMs: number; budgetEndsAt: number; signal: AbortSignal }> = {}) => ({
    run,
    cwd: root,
    timeoutMs: 30_000,
    budgetEndsAt: Date.now() + 120_000,
    signal: new AbortController().signal,
    ...over,
  });
  const frameText = (stdout: string, stderr = '', code = 0): string =>
    `BOUNDARY-FRAME ${code} none\n${Buffer.byteLength(stdout)}\n${stdout}${Buffer.byteLength(stderr)}\n${stderr}BOUNDARY-END\n`;

  it('runs an elevated command through osascript with the shell line and prompt as arguments', async () => {
    const pending = runSystemCommand(request(elevatedRun), env);
    await spawned;
    const [call] = calls;
    expect(call.file).toBe('/usr/bin/osascript');
    expect(call.args.slice(0, 7)).toEqual([
      '-e',
      'on run argv',
      '-e',
      'do shell script (item 1 of argv) with administrator privileges with prompt (item 2 of argv) without altering line endings',
      '-e',
      'end run',
      '--',
    ]);
    expect(call.args[7]).toMatch(/^\/bin\/sh -c '.*' sh '.*host-run-[^']*' '.*' '\d+' '\/usr\/bin\/sandbox-exec' '-p' '/s);
    expect(call.args[7]).toContain("'/usr/sbin/purge'");
    expect(call.args[8]).toMatch(/ wants to run a command as administrator\.$/);
    // osascript prints the result and a newline after it.
    child.stdout.emit('data', Buffer.from(`${frameText('done\n', '', 0)}\n`));
    child.emit('close', 0, null);
    const result = await pending;
    expect(result).toMatchObject({ auth: 'ran', elevated: true, exitCode: 0, stdout: 'done\n', timedOut: false, truncated: false, helper: null });
  });

  it('maps a wrapper stop reason to timedOut and truncated', async () => {
    let pending = runSystemCommand(request(elevatedRun), env);
    await spawned;
    child.stdout.emit('data', Buffer.from('BOUNDARY-FRAME 143 deadline\n0\n0\nBOUNDARY-END\n'));
    child.emit('close', 0, null);
    expect(await pending).toMatchObject({ auth: 'ran', timedOut: true, truncated: false, exitCode: 143 });
    setup();
    pending = runSystemCommand(request(elevatedRun), env);
    await spawned;
    child.stdout.emit('data', Buffer.from('BOUNDARY-FRAME 143 output\n0\n0\nBOUNDARY-END\n'));
    child.emit('close', 0, null);
    expect(await pending).toMatchObject({ timedOut: false, truncated: true });
  });

  it('puts the wrapper deadline 4 s inside the budget', async () => {
    const budgetEndsAt = Date.now() + 20_000;
    const pending = runSystemCommand(request(elevatedRun, { timeoutMs: 100_000, budgetEndsAt }), env);
    await spawned;
    const deadline = Number(/ '(\d+)' '\/usr\/bin\/sandbox-exec'/.exec(calls[0].args[7])![1]);
    expect(deadline).toBe(Math.floor((budgetEndsAt - 4000) / 1000));
    child.emit('close', 1, null);
    await pending;
  });

  it('reads -128 as cancelled', async () => {
    const pending = runSystemCommand(request(elevatedRun), env);
    await spawned;
    child.stderr.emit('data', Buffer.from('execution error: User canceled. (-128)\n'));
    child.emit('close', 1, null);
    expect(await pending).toMatchObject({ auth: 'cancelled', exitCode: null });
  });

  it('reads other osascript failures with no frame as failed', async () => {
    const pending = runSystemCommand(request(elevatedRun), env);
    await spawned;
    child.stderr.emit('data', Buffer.from('something else\n'));
    child.emit('close', 1, null);
    expect(await pending).toMatchObject({ auth: 'failed', exitCode: null });
    setup();
    const second = runSystemCommand(request(elevatedRun), env);
    await spawned;
    child.stdout.emit('data', Buffer.from('not a frame'));
    child.emit('close', 0, null);
    expect(await second).toMatchObject({ auth: 'failed' });
    setup();
    const third = runSystemCommand(request(elevatedRun), env);
    await spawned;
    child.emit('error', new Error('spawn osascript ENOENT'));
    expect(await third).toMatchObject({ auth: 'failed' });
  });

  it('kills osascript at the end of the budget and reports dialog-timeout', async () => {
    vi.useFakeTimers();
    const pending = runSystemCommand(request(elevatedRun, { budgetEndsAt: Date.now() + 50 }), env);
    await spawned;
    child.kill.mockImplementation(() => {
      child.emit('close', null, 'SIGKILL');
      return true;
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(await pending).toMatchObject({ auth: 'dialog-timeout', exitCode: null });
  });

  it('on stop, writes the stop file at once and kills osascript after 4 s', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = runSystemCommand(request(elevatedRun, { signal: controller.signal }), env);
    await spawned;
    const scratch = path.dirname(calls[0].args[7].split(" sh '")[1].split("'")[0] + '/x');
    child.kill.mockImplementation(() => {
      child.emit('close', null, 'SIGKILL');
      return true;
    });
    controller.abort();
    expect(fs.existsSync(path.join(scratch, 'stop'))).toBe(true);
    await vi.advanceTimersByTimeAsync(3900);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await pending;
    expect(fs.existsSync(scratch)).toBe(false);
  });

  it('lets osascript finish when the wrapper answers inside the 4 s after a stop', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = runSystemCommand(request(elevatedRun, { signal: controller.signal }), env);
    await spawned;
    controller.abort();
    child.stdout.emit('data', Buffer.from('BOUNDARY-FRAME 143 stop\n0\n0\nBOUNDARY-END\n'));
    child.emit('close', 0, null);
    expect(await pending).toMatchObject({ auth: 'ran', exitCode: 143 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('runs a non-elevated command under sandbox-exec with no shell', async () => {
    const pending = runSystemCommand(request(userRun), env);
    await spawned;
    const [call] = calls;
    expect(call.file).toBe('/usr/bin/sandbox-exec');
    expect(call.args[0]).toBe('-p');
    expect(call.args[1]).toContain('(version 1)');
    expect(call.args.slice(2)).toEqual(userRun.argv);
    expect(call.options.cwd).toBe(root);
    expect(call.options.shell).toBeUndefined();
    child.stdout.emit('data', Buffer.from('ejected\n'));
    child.emit('close', 0, null);
    expect(await pending).toMatchObject({ auth: 'ran', elevated: false, exitCode: 0, stdout: 'ejected\n' });
  });

  it('allows preference writes only for defaults actions', async () => {
    const pending = runSystemCommand(request({ action: 'defaults-write', argv: ['/usr/bin/defaults', 'write', 'com.x', 'k', '1'], elevated: false }), env);
    await spawned;
    expect(calls[0].args[1]).not.toContain('(deny user-preference-write)');
    child.emit('close', 0, null);
    await pending;
    setup();
    const second = runSystemCommand(request(userRun), env);
    await spawned;
    expect(calls[0].args[1]).toContain('(deny user-preference-write)');
    child.emit('close', 0, null);
    await second;
  });

  it('kills a non-elevated run at its time limit and reports timedOut', async () => {
    vi.useFakeTimers();
    const killed = vi.spyOn(process, 'kill').mockImplementation(() => true);
    child.pid = 4242 as never;
    const pending = runSystemCommand(request(userRun, { timeoutMs: 1000 }), env);
    await spawned;
    await vi.advanceTimersByTimeAsync(1000);
    expect(killed).toHaveBeenCalledWith(-4242, 'SIGKILL');
    child.emit('close', null, 'SIGKILL');
    expect(await pending).toMatchObject({ auth: 'ran', timedOut: true });
    killed.mockRestore();
  });

  it('does not start osascript when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runSystemCommand(request(elevatedRun, { signal: controller.signal }), env);
    expect(calls).toEqual([]);
    expect(result).toMatchObject({ auth: 'failed', elevated: true, exitCode: null });
  });

  it('does not spawn a non-elevated run when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runSystemCommand(request(userRun, { signal: controller.signal }), env);
    expect(calls).toEqual([]);
    expect(result).toMatchObject({ auth: 'failed', elevated: false, exitCode: null });
  });

  it('reports a failed spawn as failed', async () => {
    const pending = runSystemCommand(request(userRun), env);
    await spawned;
    child.emit('error', new Error('spawn ENOENT'));
    expect(await pending).toMatchObject({ auth: 'failed', exitCode: null, elevated: false });
  });

  it('removes the scratch folder', async () => {
    const pending = runSystemCommand(request(userRun), env);
    await spawned;
    child.emit('close', 0, null);
    await pending;
    expect(fs.readdirSync(path.join(root, 'scratch'))).toEqual([]);
  });
});
