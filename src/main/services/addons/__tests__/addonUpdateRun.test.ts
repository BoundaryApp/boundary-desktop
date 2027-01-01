import { memoryStore } from 'durable-runs/memory';
import { crashMatrix } from 'durable-runs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddonInstallSnapshot } from '../../../../shared/types/addons';

// `settlePendingAddonUpdate` runs for real here; only where its records come from is the test's.
const h = vi.hoisted(() => ({ records: (): unknown => null }));
vi.mock('../../assistant/AssistantStackStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../assistant/AssistantStackStore')>()),
  getStoredAddonVersions: () => h.records(),
}));

import { resetAddonLockForTests, runExclusive } from '../addonLock';
import type { AddonVersionRecords } from '../addonVersionStore';
import { addonUpdateDefinition } from '../addonRunKinds';
import { createAddonUpdateRunner } from '../addonUpdate';
import { createTestAddonRuns, fakeRunner, gate } from './addonRunsFake';
import { NEW_REF, OLD_REF, fakeUpdateStack, updateInput } from './addonUpdateFake';

const statuses = (s: AddonInstallSnapshot | null) => s?.steps.map((step) => `${step.id}:${step.status}`);

/** Lets promise chains that don't wait on time run out, while a run is still blocked. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

type Fake = ReturnType<typeof fakeUpdateStack>;

function newStack(change: (stack: Fake['stack']) => void = () => undefined): Fake {
  const fake = fakeUpdateStack();
  change(fake.stack);
  h.records = () => fake.stack.records;
  return fake;
}

/** A host whose n8n runner and updates act on `fake`. */
function hostOn(fake: Fake, store = memoryStore()) {
  const host = createTestAddonRuns(store);
  const other = fakeRunner('n8n');
  other.exclusive = runExclusive;
  host.runs.register('n8n', other);
  host.runs.registerUpdates(createAddonUpdateRunner({ ...fake.deps, exclusive: runExclusive }));
  return { ...host, other };
}

const installedEnd: AddonVersionRecords = { installed: { n8n: { key: 'N8N_IMAGE', ref: NEW_REF } }, failed: [], pending: null };

beforeEach(() => resetAddonLockForTests());

describe('addon.update crash matrix', () => {
  /** Every case's stack, with a start of the stack settling what the crash left before each resume. */
  async function play(change: (stack: Fake['stack']) => void) {
    const stacks: Fake['stack'][] = [];
    const cases = await crashMatrix({
      definition: () => {
        const fake = newStack(change);
        stacks.push(fake.stack);
        return addonUpdateDefinition(() => createAddonUpdateRunner(fake.deps));
      },
      input: updateInput(),
      resources: { stack: async () => (await stacks.at(-1)!.settle(), true) },
    });
    expect(cases.length).toBeGreaterThan(0);
    expect(stacks.length).toBeGreaterThanOrEqual(cases.length);
    return stacks;
  }

  it('ends on the new version, recorded and healthy', async () => {
    for (const stack of await play(() => undefined)) {
      expect(stack.records).toEqual(installedEnd);
      expect(stack.env.N8N_IMAGE).toBe(NEW_REF);
      expect(stack.containers.n8n).toEqual({ ref: NEW_REF, health: 'healthy' });
    }
  });

  it('ends on the old version with nothing pending when the new one doesn’t start', async () => {
    for (const stack of await play((s) => s.sick.add(NEW_REF))) {
      expect(stack.records).toMatchObject({ installed: {}, failed: [{ ref: NEW_REF }], pending: null });
      expect(stack.records.failed).toHaveLength(1);
      expect(stack.env.N8N_IMAGE).toBe(OLD_REF);
      expect(stack.containers.n8n).toEqual({ ref: OLD_REF, health: 'healthy' });
    }
  });
});

describe('a run cut off while the new image starts', () => {
  /** Quits the first host inside `up`, runs `between`, and resumes on a new host over the same journal. */
  async function cutOff(between: (fake: Fake) => Promise<void> | void) {
    const fake = newStack();
    const store = memoryStore();
    const first = hostOn(fake, store);
    const held = gate();
    // The process dies here: nothing after `up` runs.
    fake.stack.duringUp = async () => {
      held.arrive();
      await held.wait;
    };
    void first.runs.update('n8n', updateInput());
    await held.reached;
    first.runs.suspendForQuit();
    resetAddonLockForTests();
    // The new launch has no memory of the old process's work, so nothing holds the pending update.
    const { records, env, containers } = fake.stack;
    const next = newStack((s) => Object.assign(s, { records, env: { ...env }, containers: { ...containers } }));
    await between(next);
    return { next, host: hostOn(next, store), before: { records, env: { ...env } } };
  }

  it('starts the new image again after a start of the stack put the old one back', async () => {
    const { next, host, before } = await cutOff(() => undefined);
    expect(before.env.N8N_IMAGE).toBe(NEW_REF);
    // What `settlePendingAddonUpdate` leaves, with the new container still up.
    next.stack.env.N8N_IMAGE = OLD_REF;
    next.stack.containers.n8n = { ref: NEW_REF, health: 'healthy' };
    host.runs.open();
    await host.runs.settled();
    await flush();
    expect(next.stack.events).toEqual(['pending', 'set N8N_IMAGE=REF', 'up n8n', 'installed']);
    expect(next.stack.records).toEqual(installedEnd);
    expect(host.runs.snapshot('n8n')).toMatchObject({ kind: 'update', done: true, update: { version: '2.50.16', from: '2.50.8' } });
  });

  it('writes nothing when the stack was updated meanwhile', async () => {
    const { next, host } = await cutOff(({ stack }) => {
      stack.stackVersion = 'v0.3.26';
      stack.env.N8N_IMAGE = 'n8nio/n8n:2.51.0';
    });
    host.runs.open();
    await host.runs.settled();
    await flush();
    expect(next.stack.events).toEqual([]);
    expect(next.stack.env.N8N_IMAGE).toBe('n8nio/n8n:2.51.0');
    expect(next.stack.records).toEqual({ installed: {}, failed: [], pending: null });
    expect(host.runs.snapshot('n8n')?.error?.step).toBe('update');
  });
});

describe('addon.update on the host', () => {
  it('ends done with its own steps', async () => {
    const host = hostOn(newStack());
    await host.runs.update('n8n', updateInput());
    const s = host.runs.snapshot('n8n');
    expect(s).toMatchObject({ kind: 'update', done: true, update: { version: '2.50.16', from: '2.50.8' } });
    expect(statuses(s)).toEqual(['check:done', 'download:done', 'update:done']);
  });

  it('shows the failed update and the restore after it, with no error until both have ended', async () => {
    const fake = newStack((s) => s.sick.add(NEW_REF));
    const host = hostOn(fake);
    const held = gate();
    let ups = 0;
    fake.stack.duringUp = async () => {
      ups += 1;
      if (ups < 2) return;
      held.arrive();
      await held.wait;
    };
    const run = host.runs.update('n8n', updateInput());
    await held.reached;
    await flush();
    const during = host.runs.snapshot('n8n');
    expect(statuses(during)).toEqual(['check:done', 'download:done', 'update:error', 'restore:running']);
    expect(during?.error).toBeUndefined();
    expect(() => host.runs.cancel('n8n')).toThrow('Nothing here can be cancelled now.');
    held.open();
    await run;
    const s = host.runs.snapshot('n8n');
    expect(statuses(s)).toEqual(['check:done', 'download:done', 'update:error', 'restore:done']);
    expect(s?.error).toEqual({ step: 'update', message: 'n8n 2.50.16 didn’t start.', logTail: ['container n8n is unhealthy'] });
    expect(s?.done).toBe(false);
  });

  it('a failed restore reports both errors', async () => {
    const host = hostOn(newStack((s) => s.sick.add(NEW_REF).add(OLD_REF)));
    await host.runs.update('n8n', updateInput());
    const s = host.runs.snapshot('n8n');
    expect(statuses(s)).toEqual(['check:done', 'download:done', 'update:error', 'restore:error']);
    expect(s?.error).toEqual({
      step: 'restore',
      message: 'n8n 2.50.16 didn’t start. The earlier version of n8n didn’t start again.',
      logTail: ['container n8n is unhealthy', 'container n8n is unhealthy'],
    });
  });

  it('a failed download ends the run there', async () => {
    const fake = newStack((s) => (s.pull = { code: 1, stderr: 'manifest unknown' }));
    const host = hostOn(fake);
    await host.runs.update('n8n', updateInput());
    expect(host.runs.snapshot('n8n')?.error).toMatchObject({ step: 'download', logTail: ['manifest unknown'] });
    expect(fake.stack.records.pending).toBeNull();
  });

  it('can be cancelled while it downloads, and changes nothing', async () => {
    const fake = newStack();
    const held = gate();
    const { composeStreaming } = fake.deps;
    fake.deps.composeStreaming = async (args, options) => {
      if (!args.includes('pull')) return composeStreaming(args, options);
      held.arrive();
      await held.wait;
      return { stdout: '', stderr: '', code: 130, cancelled: Boolean(options.signal?.aborted) };
    };
    const host = hostOn(fake);
    const run = host.runs.update('n8n', updateInput());
    await held.reached;
    host.runs.cancel('n8n');
    held.open();
    await run;
    expect(host.runs.snapshot('n8n')).toMatchObject({ kind: 'update', cancelled: true, done: true, update: { version: '2.50.16', from: '2.50.8' } });
    expect(fake.stack.events).toEqual([]);
  });

  it('can’t be cancelled once it replaces the containers, and holds the add-on lock', async () => {
    const fake = newStack();
    const held = gate();
    fake.stack.duringUp = async () => {
      held.arrive();
      await held.wait;
    };
    const host = hostOn(fake);
    const run = host.runs.update('n8n', updateInput());
    await held.reached;
    await flush();
    expect(() => host.runs.cancel('n8n')).toThrow('Nothing here can be cancelled now.');
    await expect(host.runs.remove('n8n')).rejects.toThrow('An add-on install is already running.');
    expect(host.other.calls).toEqual([]);
    held.open();
    await run;
    expect(host.runs.snapshot('n8n')?.done).toBe(true);
  });
});
