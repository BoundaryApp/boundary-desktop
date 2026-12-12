import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A child process that emits only what the test tells it to. */
class FakeChild extends EventEmitter {
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: string | null = null;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
}

const spawned = vi.hoisted(() => ({ children: [] as unknown[], onSpawn: null as (() => void) | null }));

vi.mock('node:child_process', () => ({
  spawn: () => {
    const child = new FakeChild();
    spawned.children.push(child);
    spawned.onSpawn?.();
    return child;
  },
}));
vi.mock('../hostRunCommand', () => ({ readHelperSplit: () => ({ argv: ['/bin/ps', 'ax'], rest: 'grep x' }) }));

import { runHostCommand } from '../hostRunner';

let scratchRoot: string;
const env = () => ({
  home: '/Users/me',
  user: 'me',
  scratchRoot,
  limits: { denyPaths: [] as string[], denyExec: [] as string[], denyMach: [] as string[] },
  // The read helper is macOS only: Landlock runs every read-only program, so Linux splits nothing.
  platform: 'darwin' as const,
});

beforeEach(async () => {
  spawned.children.length = 0;
  spawned.onSpawn = null;
  scratchRoot = await mkdtemp(path.join(os.tmpdir(), 'host-runner-events-'));
});

afterEach(async () => {
  await rm(scratchRoot, { recursive: true, force: true });
});

const children = () => spawned.children as FakeChild[];

/**
 * Resolves once the first child is spawned. runHostCommand makes its scratch folder on the thread
 * pool first, so a fixed number of event-loop turns isn't enough on a slow machine.
 */
function firstChild(): Promise<FakeChild> {
  if (children().length) return Promise.resolve(children()[0]);
  return new Promise((resolve) => {
    spawned.onSpawn = () => {
      spawned.onSpawn = null;
      resolve(children()[0]);
    };
  });
}

describe('runHostCommand with a read helper', () => {
  it('ends with the shell’s result when the helper fails after the shell started', async () => {
    const run = runHostCommand({ command: 'ps ax | grep x', cwd: '/Users/me', timeoutMs: 60_000 }, env());
    await firstChild();
    const [helper] = children();
    helper.emit('spawn');
    const shell = children()[1];
    shell.emit('spawn');
    helper.emit('error', new Error('EPIPE'));
    shell.emit('close', 0);
    await expect(run).resolves.toMatchObject({ exitCode: 0 });
  });

  it('rejects when the helper fails before the shell started, so the caller knows nothing ran', async () => {
    const run = runHostCommand({ command: 'ps ax | grep x', cwd: '/Users/me', timeoutMs: 60_000 }, env());
    await firstChild();
    children()[0].emit('error', new Error('spawn /bin/ps ENOENT'));
    await expect(run).rejects.toThrow('ENOENT');
    expect(children()).toHaveLength(1);
  });

  it('rejects when the shell fails to spawn, and ends with its result after an error once spawned', async () => {
    const failed = runHostCommand({ command: 'ps ax | grep x', cwd: '/Users/me', timeoutMs: 60_000 }, env());
    await firstChild();
    children()[0].emit('spawn');
    children()[1].emit('error', new Error('spawn sandbox-exec ENOENT'));
    await expect(failed).rejects.toThrow('ENOENT');

    spawned.children.length = 0;
    const later = runHostCommand({ command: 'ps ax | grep x', cwd: '/Users/me', timeoutMs: 60_000 }, env());
    await firstChild();
    children()[0].emit('spawn');
    const shell = children()[1];
    shell.emit('spawn');
    shell.emit('error', new Error('kill EPERM'));
    shell.emit('close', 2);
    await expect(later).resolves.toMatchObject({ exitCode: 2 });
  });
});
