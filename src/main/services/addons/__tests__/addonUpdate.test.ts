import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProgressReport } from '../../../../shared/types/runs';
import type { AddonVersionRecords } from '../addonVersionStore';

// `settlePendingAddonUpdate` runs for real here; only where its records come from is the test's.
const h = vi.hoisted(() => ({ records: (): unknown => null }));
vi.mock('../../assistant/AssistantStackStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../assistant/AssistantStackStore')>()),
  getStoredAddonVersions: () => h.records(),
}));

import { Cancelled, StepFailed } from '../addonRunState';
import { UpdateFailed, createAddonUpdateRunner, installAtOffer } from '../addonUpdate';
import { NEW_REF, OLD_REF, fakeUpdateStack, updateInput } from './addonUpdateFake';

const signal = new AbortController().signal;
const say = (): void => undefined;

function setUp(...args: Parameters<typeof fakeUpdateStack>) {
  const fake = fakeUpdateStack(...args);
  h.records = () => fake.stack.records;
  return { ...fake, runner: createAddonUpdateRunner(fake.deps) };
}

const failureOf = async (work: Promise<unknown>): Promise<StepFailed> => {
  const error = await work.then(
    (): unknown => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(StepFailed);
  return error as StepFailed;
};

beforeEach(() => {
  h.records = () => null;
});

describe('check', () => {
  it('returns the image .env names, or null when it names none', async () => {
    expect(await setUp().runner.check(updateInput(), signal)).toEqual({ previous: OLD_REF });
    expect(await setUp('n8n', null).runner.check(updateInput(), signal)).toEqual({ previous: null });
  });

  it.each<[string, (s: ReturnType<typeof setUp>['stack']) => void]>([
    ['the offer is gone', (s) => (s.offered = false)],
    ['the stack was updated', (s) => (s.stackVersion = 'v0.3.26')],
    ['the add-on is off', (s) => (s.installed = false)],
    ['the add-on isn’t running', (s) => (s.containers = {})],
    ['the engine doesn’t answer', (s) => (s.ps = new Error('no engine'))],
    ['the engine has no room', (s) => (s.room = false)],
  ])('fails when %s', async (_name, change) => {
    const { runner, stack } = setUp();
    change(stack);
    expect((await failureOf(runner.check(updateInput(), signal))).step).toBe('check');
    expect(stack.events).toEqual([]);
  });

  it('stops once cancelled', async () => {
    await expect(setUp().runner.check(updateInput(), AbortSignal.abort())).rejects.toBeInstanceOf(Cancelled);
  });
});

describe('download', () => {
  it('pulls the new image while .env still names the old one, and reports bytes', async () => {
    const { runner, stack } = setUp();
    const reports: ProgressReport[] = [];
    await runner.download(updateInput(), signal, (r) => reports.push(r));
    expect(stack.events).toEqual(['pull N8N_IMAGE=REF n8n']);
    expect(stack.env).toEqual({ N8N_IMAGE: OLD_REF });
    expect(reports.at(-1)).toEqual({ step: 'download', bytes: { done: 5, total: 10 } });
  });

  it('a pull error leaves .env alone and records no failure', async () => {
    const { runner, stack } = setUp();
    stack.pull = { code: 1, stderr: '{"id":"l1","status":"Working"}\n{"error":true,"message":"manifest unknown"}' };
    const failed = await failureOf(runner.download(updateInput(), signal, say));
    expect(failed).toMatchObject({ step: 'download', logTail: ['manifest unknown'] });
    expect(stack.env).toEqual({ N8N_IMAGE: OLD_REF });
    expect(stack.records).toEqual({ installed: {}, failed: [], pending: null });
  });

  it('a cancelled pull isn’t a failure', async () => {
    const { runner, stack } = setUp();
    stack.pull = { code: 130, cancelled: true };
    await expect(runner.download(updateInput(), signal, say)).rejects.toBeInstanceOf(Cancelled);
  });
});

describe('update', () => {
  it('writes the image, starts it and records it', async () => {
    const { runner, stack } = setUp();
    const { previous } = await runner.check(updateInput(), signal);
    await runner.download(updateInput(), signal, say);
    await runner.apply(updateInput(), previous, signal, say);
    expect(stack.events).toEqual(['pull N8N_IMAGE=REF n8n', 'pending', 'set N8N_IMAGE=REF', 'up n8n', 'installed']);
    expect(stack.records).toEqual({ installed: { n8n: { key: 'N8N_IMAGE', ref: NEW_REF } }, failed: [], pending: null });
  });

  it('drops the earlier failure of the image that now works, and no other', async () => {
    const { runner, stack } = setUp();
    const failure = (ref: string): AddonVersionRecords['failed'][number] => ({ id: 'n8n', ref, version: '1', at: 'x' });
    stack.records = { ...stack.records, failed: [failure('other'), failure(NEW_REF)] };
    await runner.apply(updateInput(), OLD_REF, signal, say);
    expect(stack.records.failed).toEqual([failure('other')]);
  });

  it('puts an unhealthy version back and records it as failed', async () => {
    const { runner, stack } = setUp();
    stack.sick.add(NEW_REF);
    const failed = await failureOf(runner.apply(updateInput(), OLD_REF, signal, say));
    expect(failed).toBeInstanceOf(UpdateFailed);
    expect(failed).toMatchObject({ step: 'update', unhealthy: true, logTail: ['container n8n is unhealthy'] });
    await runner.restore(updateInput(), OLD_REF, true, say);
    expect(stack.events.slice(-4)).toEqual(['up n8n', 'set N8N_IMAGE=n8nio/n8n:2.50.8', 'up n8n', 'failed 2.50.16']);
    expect(stack.records).toEqual({
      installed: {},
      failed: [{ id: 'n8n', ref: NEW_REF, version: '2.50.16', at: '2026-12-29T12:00:00.000Z' }],
      pending: null,
    });
    expect(stack.containers.n8n.ref).toBe(OLD_REF);
  });

  it('restore unsets a key that was unset', async () => {
    const { runner, stack } = setUp('n8n', null);
    stack.sick.add(NEW_REF);
    await failureOf(runner.apply(updateInput(), null, signal, say));
    await runner.restore(updateInput(), null, true, say);
    expect(stack.env).toEqual({});
    expect(stack.events).toContain('unset N8N_IMAGE');
  });

  it.each<[string, (s: ReturnType<typeof setUp>['stack']) => void]>([
    ['the engine stopped answering', (s) => (s.ps = new Error('no engine'))],
    ['the stack stopped', (s) => (s.duringUp = () => void (s.ready = false))],
  ])('doesn’t blame the version when %s', async (_name, change) => {
    const { runner, stack } = setUp();
    change(stack);
    stack.up = [{ code: 1, stderr: 'Cannot connect' }];
    expect(await failureOf(runner.apply(updateInput(), OLD_REF, signal, say))).toMatchObject({ unhealthy: false });
  });

  it('doesn’t blame the version when up failed with the old containers still healthy', async () => {
    const { runner, stack } = setUp();
    stack.up = [{ code: 1, stderr: 'port is already allocated' }];
    expect(await failureOf(runner.apply(updateInput(), OLD_REF, signal, say))).toMatchObject({ unhealthy: false });
    await runner.restore(updateInput(), OLD_REF, false, say);
    expect(stack.records).toEqual({ installed: {}, failed: [], pending: null });
  });

  it('a failed restore leaves the old key and no pending update', async () => {
    const { runner, stack } = setUp();
    stack.sick.add(NEW_REF).add(OLD_REF);
    await failureOf(runner.apply(updateInput(), OLD_REF, signal, say));
    const failed = await failureOf(runner.restore(updateInput(), OLD_REF, true, say));
    expect(failed.step).toBe('restore');
    expect(stack.env).toEqual({ N8N_IMAGE: OLD_REF });
    expect(stack.records.pending).toBeNull();
    expect(stack.records.failed).toHaveLength(1);
  });

  it('restore on a stopped stack puts the key back and starts nothing', async () => {
    const { runner, stack } = setUp();
    stack.env.N8N_IMAGE = NEW_REF;
    stack.ready = false;
    await runner.restore(updateInput(), OLD_REF, false, say);
    expect(stack.events).toEqual(['set N8N_IMAGE=n8nio/n8n:2.50.8']);
  });

  it('restore leaves a key that a stack update moved on', async () => {
    const { runner, stack } = setUp();
    stack.env.N8N_IMAGE = 'n8nio/n8n:2.51.0';
    await runner.restore(updateInput(), OLD_REF, false, say);
    expect(stack.env.N8N_IMAGE).toBe('n8nio/n8n:2.51.0');
  });

  it('restarts the Todo lists proxy once the server is healthy, and wakes its entry', async () => {
    const { runner, stack } = setUp('vikunja');
    await runner.apply(updateInput('vikunja'), OLD_REF, signal, say);
    expect(stack.events.slice(-3)).toEqual(['up vikunja', 'restart vikunja-proxy', 'installed']);
    expect(stack.wakes).toEqual(['vikunja']);
  });

  it('a failed wake doesn’t fail the update', async () => {
    const { runner, stack } = setUp();
    stack.wakeError = new Error('no gateway');
    await runner.apply(updateInput(), OLD_REF, signal, say);
    expect(stack.records.installed.n8n?.ref).toBe(NEW_REF);
    expect(stack.logs).toContain('update: tools not woken');
  });

  it('writes nothing on another stack release, and drops what an earlier attempt left pending', async () => {
    const { runner, stack } = setUp();
    stack.stackVersion = 'v0.3.26';
    stack.records = { ...stack.records, pending: { id: 'n8n', key: 'N8N_IMAGE', ref: NEW_REF, previous: OLD_REF } };
    const failed = await failureOf(runner.apply(updateInput(), OLD_REF, signal, say));
    expect(failed).not.toBeInstanceOf(UpdateFailed);
    expect(stack.events).toEqual([]);
    expect(stack.records.pending).toBeNull();
  });

  it('starts nothing once cancelled, or while the stack is stopped', async () => {
    const { runner, stack } = setUp();
    await expect(runner.apply(updateInput(), OLD_REF, AbortSignal.abort(), say)).rejects.toBeInstanceOf(Cancelled);
    stack.ready = false;
    expect(await failureOf(runner.apply(updateInput(), OLD_REF, signal, say))).not.toBeInstanceOf(UpdateFailed);
    expect(stack.events).toEqual([]);
  });

  it('runs up again on resume when .env already names the new image but nothing recorded it', async () => {
    const { runner, stack } = setUp();
    stack.env.N8N_IMAGE = NEW_REF;
    await runner.apply(updateInput(), OLD_REF, signal, say);
    expect(stack.events).toContain('up n8n');
    expect(stack.containers.n8n.ref).toBe(NEW_REF);
  });

  it('does nothing on resume once the version is recorded', async () => {
    const { runner, stack } = setUp();
    await runner.apply(updateInput(), OLD_REF, signal, say);
    stack.events.length = 0;
    await runner.apply(updateInput(), OLD_REF, signal, say);
    expect(stack.events).toEqual([]);
  });

  it('a start of the stack during the update leaves the new image alone', async () => {
    const { runner, stack } = setUp();
    stack.duringUp = async () => void expect(await stack.settle()).toBe(false);
    await runner.apply(updateInput(), OLD_REF, signal, say);
    expect(stack.env.N8N_IMAGE).toBe(NEW_REF);
    // Once it's over, a later start settles what is pending again.
    stack.records = { ...stack.records, pending: { id: 'n8n', key: 'N8N_IMAGE', ref: NEW_REF, previous: OLD_REF } };
    expect(await stack.settle()).toBe(true);
    expect(stack.env.N8N_IMAGE).toBe(OLD_REF);
  });
});

describe('installAtOffer', () => {
  const install = (stack: ReturnType<typeof setUp>['stack'], fail?: Error) => async () => {
    stack.events.push('install');
    if (fail) throw fail;
    return 'notes';
  };

  it('installs the offered version and records it', async () => {
    const { deps, stack } = setUp();
    expect(await installAtOffer(deps, 'n8n', install(stack))).toBe('notes');
    expect(stack.events).toEqual(['pending', 'set N8N_IMAGE=REF', 'install', 'installed']);
    expect(stack.records.pending).toBeNull();
  });

  it('installs the stack’s version with no offer, or when the offer can’t be read', async () => {
    const { deps, stack } = setUp();
    stack.offered = false;
    await installAtOffer(deps, 'n8n', install(stack));
    await installAtOffer({ ...deps, offer: () => Promise.reject(new Error('unreadable')) }, 'n8n', install(stack));
    expect(stack.events).toEqual(['install', 'install']);
  });

  it('installs the stack’s version when the key can’t be written', async () => {
    const { deps, stack } = setUp();
    const env = { ...deps.env, set: () => Promise.reject(new Error('busy')) };
    expect(await installAtOffer({ ...deps, env }, 'n8n', install(stack))).toBe('notes');
    expect(stack.records).toEqual({ installed: {}, failed: [], pending: null });
  });

  it.each([
    ['unset', null, {}],
    ['set', OLD_REF, { N8N_IMAGE: OLD_REF }],
  ])('puts the key back after a failure or a cancel when it was %s', async (_name, previous, env) => {
    for (const error of [new StepFailed('start', 'no', []), new Cancelled()]) {
      const { deps, stack } = setUp('n8n', previous);
      await expect(installAtOffer(deps, 'n8n', install(stack, error))).rejects.toBe(error);
      expect(stack.env).toEqual(env);
      expect(stack.records).toEqual({ installed: {}, failed: [], pending: null });
    }
  });

  it('keeps the pending record when the key can’t be put back, so the next start does it', async () => {
    const { deps, stack } = setUp('n8n', null);
    const env = { ...deps.env, unset: () => Promise.reject(new Error('busy')) };
    const error = new Error('first');
    await expect(installAtOffer({ ...deps, env }, 'n8n', install(stack, error))).rejects.toBe(error);
    expect(stack.records.pending?.previous).toBeNull();
  });

  it('a start of the stack during the install leaves the new image alone', async () => {
    const { deps, stack } = setUp();
    await installAtOffer(deps, 'n8n', async () => {
      expect(await stack.settle()).toBe(false);
    });
    expect(stack.env.N8N_IMAGE).toBe(NEW_REF);
  });
});
