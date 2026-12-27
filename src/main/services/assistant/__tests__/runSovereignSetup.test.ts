import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BOUNDARY_SETUP_WEBUI_TITLE,
  BOUNDARY_SETUP_WORKSPACE,
} from '../../../../shared/assistantStackConstants';
import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import {
  buildSovereignSetupArgs,
  buildSovereignSetupEnv,
  checkPython3ForSetup,
  ensureDockerCompatibleCliOnPath,
  python3SetupError,
  runSovereignSetup,
  __test,
} from '../runSovereignSetup';
import type { StackCommands } from '../../stackHost/types';

/** A spawn stand-in whose child exits with `code`, or errors when code is 'ENOENT'. */
function fakeSpawn(code: number | 'ENOENT'): typeof spawn {
  return (() => {
    const child = Object.assign(new EventEmitter(), { kill: () => true });
    setImmediate(() =>
      code === 'ENOENT' ? child.emit('error', new Error('spawn python3 ENOENT')) : child.emit('exit', code)
    );
    return child;
  }) as unknown as typeof spawn;
}

describe('runSovereignSetup helpers', () => {
  it('builds non-interactive setup.sh argv for Boundary profiles', () => {
    const args = buildSovereignSetupArgs({
      workspaceRoot: '/tmp/boundary-workspace',
    });
    expect(args).toEqual([
      'scripts/setup.sh',
      '--coding',
      '--db',
      '--non-interactive',
      '--workspace',
      BOUNDARY_SETUP_WORKSPACE,
      '--title',
      BOUNDARY_SETUP_WEBUI_TITLE,
      '--opencode-workspace',
      '/tmp/boundary-workspace',
    ]);
  });

  it('ensures PATH includes system bin dirs for openssl', () => {
    const env = buildSovereignSetupEnv({ PATH: '/custom/bin' });
    expect(env.PATH).toContain('/usr/bin');
    expect(env.PATH).toContain('/custom/bin');
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it('keeps the stack scripts on the host python3 unless the env says otherwise', () => {
    const env = buildSovereignSetupEnv({ PATH: '/custom/bin' });
    expect(env.STACK_PYTHON).toBe('host');
    expect(env.N8N_NODE).toBeUndefined();
    const developer = buildSovereignSetupEnv({ PATH: '/custom/bin', STACK_PYTHON: '' });
    expect(developer.STACK_PYTHON).toBe('');
  });

  it('shims docker → podman (+ docker-compose) when docker is absent', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-docker-shim-'));
    const binDir = path.join(root, 'bin');
    const shimDir = path.join(root, 'shim');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'podman'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, 'docker-compose'), '#!/bin/sh\n', { mode: 0o755 });

    const env = await ensureDockerCompatibleCliOnPath(
      { PATH: binDir },
      shimDir
    );
    const dockerShim = path.join(shimDir, 'docker');
    expect(fs.existsSync(dockerShim)).toBe(true);
    expect(env.PATH?.startsWith(`${shimDir}${path.delimiter}`)).toBe(true);
    const contents = fs.readFileSync(dockerShim, 'utf8');
    expect(contents).toContain(path.join(binDir, 'podman'));
    expect(contents).toContain(path.join(binDir, 'docker-compose'));
    expect(contents).toContain('if [ "$1" = "compose" ]');
  });
});

describe('checkPython3ForSetup', () => {
  it('passes with python3 3.9+', async () => {
    expect(await checkPython3ForSetup({}, fakeSpawn(0))).toBeNull();
  });

  it('flags a missing python3, including the macOS stub that exits non-zero', async () => {
    expect(await checkPython3ForSetup({}, fakeSpawn('ENOENT'))).toBe('missing');
    expect(await checkPython3ForSetup({}, fakeSpawn(1))).toBe('missing');
    expect(python3SetupError('missing', 'darwin')).toMatch(/xcode-select --install/);
  });

  it('names a Windows install route instead of the Command Line Tools on Windows', () => {
    expect(python3SetupError('missing', 'win32')).toMatch(/python\.org/);
    expect(python3SetupError('missing', 'win32')).not.toMatch(/xcode-select/);
  });

  it('names the package manager on Linux', () => {
    expect(python3SetupError('missing', 'linux')).toMatch(/setup needs Python 3\.9 or newer.*package manager/);
    expect(python3SetupError('missing', 'linux')).not.toMatch(/Mac|xcode-select/);
  });

  it('flags a python3 older than 3.9', async () => {
    expect(await checkPython3ForSetup({}, fakeSpawn(3))).toBe('too-old');
    expect(python3SetupError('too-old')).toMatch(/3\.9 or newer/);
  });
});

describe('runSovereignSetup', () => {
  let projectRoot: string;
  let workspaceRoot: string;

  beforeEach(() => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-setup-'));
    projectRoot = path.join(tmp, 'stack');
    workspaceRoot = path.join(tmp, 'workspace');
    fs.mkdirSync(path.join(projectRoot, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'scripts', 'setup.sh'), '');
  });
  afterEach(() => {
    fs.rmSync(path.dirname(projectRoot), { recursive: true, force: true });
  });

  type Opts = Parameters<StackCommands['runScript']>[2];
  function run(behave: (o: Opts) => number, progress: string[] = []) {
    const calls: { script: string; args: string[]; options: Opts }[] = [];
    const runScript: StackCommands['runScript'] = async (script, args, options) => {
      calls.push({ script, args, options });
      return behave(options);
    };
    const done = runSovereignSetup({
      projectRoot,
      workspaceRoot,
      env: process.env,
      timeoutMs: 1234,
      onProgress: (m) => progress.push(m),
      runScript,
    });
    return { done, calls };
  }

  it('runs scripts/setup.sh with the setup arguments and reports [setup] lines as progress', async () => {
    const progress: string[] = [];
    const { done, calls } = run((o) => {
      o.onStdout('[setup] Generating secrets');
      return 0;
    }, progress);
    await done;
    expect(calls).toHaveLength(1);
    expect(calls[0].script).toBe('scripts/setup.sh');
    expect(calls[0].args).toEqual(buildSovereignSetupArgs({ workspaceRoot }).slice(1));
    expect(calls[0].options.timeoutMs).toBe(1234);
    expect(calls[0].options.input).toBeUndefined();
    expect(progress).toContain('[setup] Generating secrets');
  });

  it('throws with the exit code and the combined output when setup.sh fails', async () => {
    const { done } = run((o) => {
      o.onStdout('out line');
      o.onStderr('err line');
      return 2;
    });
    await expect(done).rejects.toThrow('setup.sh exited with code 2.\nerr line\n\nout line');
  });

  it('throws the timeout message when the host reports 124', async () => {
    const { done } = run(() => 124);
    await expect(done).rejects.toThrow('setup.sh timed out after 1234ms');
  });

  it('asks the host for the timeout line it reports on stderr', async () => {
    const { done, calls } = run(() => 0);
    await done;
    expect(calls[0].options.timeoutLine).toBe('setup.sh timed out after 1234ms');
  });
});
