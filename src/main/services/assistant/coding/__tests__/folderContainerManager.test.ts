import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FolderServer } from '../folderContainers';
import {
  createFolderContainers,
  type FolderContainer,
  type FolderContainerDeps,
  type FolderContainers,
  type FolderGrant,
} from '../folderContainerManager';

const SEC = 1_000;
const MIN = 60 * SEC;
const DAY = 24 * 60 * MIN;

interface Fake extends FolderContainer {
  active: boolean;
  commands: boolean;
  answers: boolean;
}

/** An engine, `opencode-mcp`'s leases and the servers file, all in memory. */
function world() {
  const grants = new Map<string, FolderGrant>();
  const containers = new Map<string, Fake>();
  const leases = new Map<string, { file: string; mtimeMs: number; holder: ReturnType<typeof setInterval> | null }>();
  const sessions = new Set<string>();
  const calls: string[] = [];
  let removed: Record<string, number> = {};
  let servers: readonly FolderServer[] = [];
  let next = 0;
  const w = {
    revision: 'r1',
    calls,
    containers,
    get removedDays() {
      return removed;
    },
    sessions,
    grant(id: string, partial: Partial<FolderGrant> = {}) {
      grants.set(id, { id, root: `/w/${id}`, missing: false, covered: false, ...partial });
    },
    revoke: (id: string) => grants.delete(id),
    /** What `opencode-mcp` does while a task runs: writes the lease and touches it every 30 seconds. */
    lease(id: string, touched = true) {
      next += 1;
      const touch = () => {
        entry.mtimeMs = Date.now();
      };
      const entry = { file: String(next), mtimeMs: Date.now(), holder: touched ? setInterval(touch, 30 * SEC) : null };
      leases.set(id, entry);
    },
    release(id: string) {
      const entry = leases.get(id);
      if (entry?.holder) clearInterval(entry.holder);
      leases.delete(id);
    },
    leaseValue: (id: string) => leases.get(id)?.file,
    server: (id: string) => servers.find((item) => item.id === id),
    ready: (id: string) => Boolean(servers.find((item) => item.id === id)?.password),
    running: () => [...containers.keys()].sort(),
    addContainer(id: string, partial: Partial<Fake> = {}) {
      next += 1;
      const item: Fake = {
        containerId: `c${next}`,
        id,
        directory: `/w/${id}`,
        revision: w.revision,
        exited: false,
        port: 1000 + next,
        password: `pw${next}`,
        active: false,
        commands: false,
        answers: true,
        ...partial,
      };
      containers.set(id, item);
      sessions.add(id);
      return item;
    },
  };
  const deps: FolderContainerDeps = {
    grants: () => [...grants.values()],
    revision: async () => w.revision,
    leases: async () => [...leases].map(([id, { file, mtimeMs }]) => ({ id, file, mtimeMs })),
    list: vi.fn(async () => [...containers.values()].map((item) => ({ ...item }))),
    probe: vi.fn(async ({ id }: FolderContainer) => {
      const item = containers.get(id);
      return item?.answers ? { active: item.active, commands: item.commands } : null;
    }),
    start: vi.fn(async ({ id }: FolderGrant) => {
      calls.push(`start ${id}`);
      w.addContainer(id);
    }),
    remove: vi.fn(async ({ id, containerId }: FolderContainer) => {
      calls.push(`remove ${id}`);
      if (containers.get(id)?.containerId === containerId) containers.delete(id);
    }),
    publish: vi.fn(async (list: readonly FolderServer[]) => {
      servers = list;
    }),
    sessionFolders: async () => [...sessions],
    forgetSessions: vi.fn(async (id: string) => void sessions.delete(id)),
    readRemoved: async () => removed,
    writeRemoved: async (value) => {
      removed = value;
    },
    failureText: (reason) => `failed: ${reason}`,
    log: vi.fn(),
  };
  return { w, deps };
}

let w: ReturnType<typeof world>['w'];
let deps: FolderContainerDeps;
let manager: FolderContainers;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const rules = () =>
  vi
    .mocked(deps.log)
    .mock.calls.filter(([message]) => message === 'folder container removed')
    .map(([, details]) => `${String(details.folder)} ${String(details.rule)}`);

/** A task that ran in the folder and ended, leaving its container idle. */
async function ranTask(id: string): Promise<void> {
  w.lease(id);
  await pass(3 * SEC);
  expect(w.ready(id)).toBe(true);
  w.release(id);
  await pass(SEC);
}

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-12-30T12:00:00Z') });
  ({ w, deps } = world());
  manager = createFolderContainers(deps);
  for (const id of ['a', 'b', 'c', 'd']) w.grant(id);
  await manager.start();
});
afterEach(async () => {
  await manager.stop();
  vi.useRealTimers();
});

describe('starting', () => {
  it('starts nothing for a grant alone, and a container within seconds of a lease', async () => {
    await pass(10 * MIN);
    expect(w.calls).toEqual([]);
    expect(w.server('a')).toEqual({ id: 'a', root: '/w/a', password: null, waiting: false, error: null });
    w.lease('a');
    await pass(3 * SEC);
    expect(w.calls).toEqual(['start a']);
    expect(w.ready('a')).toBe(true);
  });

  it('calls a server ready only once it answers', async () => {
    vi.mocked(deps.probe).mockResolvedValue(null);
    w.lease('a');
    await pass(5 * SEC);
    expect(w.running()).toEqual(['a']);
    expect(w.ready('a')).toBe(false);
    vi.mocked(deps.probe).mockResolvedValue({ active: false, commands: false });
    await pass(SEC);
    expect(w.ready('a')).toBe(true);
  });

  it('ignores a lease on a folder that is not granted, and one left by an opencode-mcp that is gone', async () => {
    w.lease('x');
    w.lease('a', false);
    await manager.stop();
    await pass(3 * MIN);
    await manager.start();
    await pass(10 * SEC);
    expect(w.calls).toEqual([]);
  });

  it('fails the task when the container does not start, and tries again for the next task', async () => {
    vi.mocked(deps.start).mockRejectedValueOnce(new Error('no'));
    w.lease('a');
    await pass(30 * SEC);
    expect(deps.start).toHaveBeenCalledTimes(1);
    expect(w.server('a')?.error).toEqual({ text: 'failed: start', lease: w.leaseValue('a') });
    // Deleted and written again between two looks.
    w.release('a');
    w.lease('a');
    await pass(3 * SEC);
    expect(w.ready('a')).toBe(true);
    expect(w.server('a')?.error).toBeNull();
  });

  it('takes a failure back as soon as its lease is gone', async () => {
    vi.mocked(deps.start).mockRejectedValueOnce(new Error('no'));
    w.lease('a', false);
    await pass(5 * SEC);
    expect(w.server('a')?.error).not.toBeNull();
    // `opencode-mcp` died: the lease goes stale, and is deleted when it is back.
    await pass(3 * MIN);
    w.release('a');
    await pass(2 * SEC);
    expect(w.server('a')?.error).toBeNull();
  });

  it('a start that hangs holds up no other folder, and a fourth is told to wait meanwhile', async () => {
    vi.mocked(deps.start).mockImplementationOnce(
      (_grant, signal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
    );
    for (const id of ['a', 'b', 'c', 'd']) {
      w.lease(id);
      await pass(SEC);
    }
    await pass(3 * SEC);
    expect(['a', 'b', 'c'].map(w.ready)).toEqual([false, true, true]);
    expect(w.server('d')).toMatchObject({ waiting: true });
    expect(deps.start).toHaveBeenCalledTimes(3);
    const stopped = manager.stop();
    await pass(15 * SEC);
    await stopped;
  });

  it('leaves the engine alone while nothing happens', async () => {
    await pass(4 * MIN);
    expect(deps.list).toHaveBeenCalledTimes(1);
    await pass(2 * MIN);
    expect(deps.list).toHaveBeenCalledTimes(2);
  });
});

describe('each clean-up rule', () => {
  it('idle for 15 minutes: removed at the next sweep, and a later task gets a new one', async () => {
    await ranTask('a');
    await pass(14 * MIN);
    expect(w.running()).toEqual(['a']);
    await pass(6 * MIN);
    expect(w.running()).toEqual([]);
    expect(rules()).toEqual(['a idle']);
    expect(w.ready('a')).toBe(false);
    w.lease('a');
    await pass(3 * SEC);
    expect(w.ready('a')).toBe(true);
  });

  it('a long task keeps its container', async () => {
    w.lease('a');
    await pass(90 * MIN);
    expect(w.calls).toEqual(['start a']);
  });

  it('a fourth folder: the longest-idle one makes room at once', async () => {
    await ranTask('b');
    await pass(2 * MIN);
    await ranTask('a');
    await ranTask('c');
    w.lease('d');
    await pass(3 * SEC);
    expect(rules()).toEqual(['b limit']);
    expect(w.running()).toEqual(['a', 'c', 'd']);
  });

  it('a fourth folder: waits while all three work, then runs without being asked again', async () => {
    for (const id of ['a', 'b', 'c', 'd']) {
      w.lease(id);
      await pass(3 * SEC);
    }
    expect(w.running()).toEqual(['a', 'b', 'c']);
    expect(w.server('d')).toMatchObject({ waiting: true, password: null, error: null });
    await pass(20 * MIN);
    expect(w.running()).toEqual(['a', 'b', 'c']);
    w.release('b');
    await pass(3 * SEC);
    expect(w.running()).toEqual(['a', 'c', 'd']);
    expect(w.server('d')).toMatchObject({ waiting: false });
    expect(w.ready('d')).toBe(true);
  });

  it('never has more than three, however many ask at once', async () => {
    w.grant('e');
    for (const id of ['a', 'b', 'c', 'd', 'e']) w.lease(id);
    for (let i = 0; i < 20; i += 1) {
      await pass(SEC);
      expect(w.running().length).toBeLessThanOrEqual(3);
    }
    expect(vi.mocked(deps.start)).toHaveBeenCalledTimes(3);
  });

  it('folder removed: its container goes at once and the others stay', async () => {
    w.lease('a');
    w.lease('b');
    await pass(3 * SEC);
    w.revoke('a');
    manager.changed();
    await pass(SEC);
    expect(rules()).toEqual(['a ungranted']);
    expect(w.running()).toEqual(['b']);
    expect(w.server('a')).toBeUndefined();
  });

  it('folder deleted: its container goes and its task fails with that reason', async () => {
    w.lease('a');
    await pass(3 * SEC);
    w.grant('a', { missing: true });
    manager.changed();
    await pass(SEC);
    expect(w.running()).toEqual([]);
    expect(w.server('a')?.error?.text).toBe('failed: folder-missing');
  });

  it('model or config changed: idle ones go at once, a working one when its task ends', async () => {
    await ranTask('a');
    w.lease('b');
    await pass(3 * SEC);
    w.revision = 'r2';
    manager.changed();
    await pass(SEC);
    expect(rules()).toEqual(['a out-of-date']);
    w.release('b');
    await pass(SEC);
    expect(rules()).toEqual(['a out-of-date', 'b out-of-date']);
  });

  it('granted a folder around it: the inner container finishes its task first', async () => {
    w.lease('a');
    await pass(3 * SEC);
    w.grant('a', { covered: true });
    manager.changed();
    await pass(5 * MIN);
    expect(w.running()).toEqual(['a']);
    expect(w.server('a')).toBeUndefined();
    w.release('a');
    await pass(SEC);
    expect(rules()).toEqual(['a covered']);
  });

  it('stack stopped or Boundary quits: all go, working or not, and none starts after', async () => {
    await ranTask('a');
    w.lease('b');
    await pass(3 * SEC);
    await manager.stop();
    expect(w.running()).toEqual([]);
    expect(w.ready('b')).toBe(false);
    w.lease('c');
    await pass(10 * MIN);
    expect(w.running()).toEqual([]);
  });

  it('counts idle time from the end of the task, not from the last look', async () => {
    w.lease('a');
    await pass(50 * SEC);
    w.release('a');
    await pass(SEC);
    for (const id of ['b', 'c', 'd']) w.lease(id);
    await pass(3 * SEC);
    const removal = vi.mocked(deps.log).mock.calls.find(([message]) => message === 'folder container removed');
    expect(removal?.[1]).toMatchObject({ folder: 'a', rule: 'limit' });
    expect(removal?.[1].idleMs).toBeLessThan(5 * SEC);
  });

  it('a stop lets a start that is nearly done finish, and removes its container', async () => {
    vi.mocked(deps.start).mockImplementationOnce(async ({ id }) => {
      await new Promise((resolve) => setTimeout(resolve, 5 * SEC));
      w.addContainer(id);
    });
    w.lease('a');
    await pass(2 * SEC);
    const stopped = manager.stop();
    await pass(4 * SEC);
    await stopped;
    expect(w.sessions.has('a')).toBe(true);
    expect(w.running()).toEqual([]);
  });

  it('a stop also removes what the engine still made after a start was cut off', async () => {
    vi.mocked(deps.start).mockImplementationOnce(
      ({ id }, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            setTimeout(() => w.addContainer(id), SEC);
            reject(new Error('aborted'));
          });
        })
    );
    w.lease('a');
    await pass(2 * SEC);
    const stopped = manager.stop();
    await pass(15 * SEC);
    await stopped;
    expect(w.sessions.has('a')).toBe(true);
    expect(w.running()).toEqual([]);
  });

  it('a stop ends a start in progress and removes what it left', async () => {
    vi.mocked(deps.start).mockImplementationOnce(
      ({ id }, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            w.addContainer(id);
            reject(new Error('aborted'));
          });
        })
    );
    w.lease('a');
    await pass(3 * SEC);
    const stopped = manager.stop();
    await pass(15 * SEC);
    await stopped;
    expect(w.running()).toEqual([]);
  });

  it('after a crash: the first look removes what is left of removed folders and dead containers', async () => {
    await manager.stop();
    w.addContainer('gone');
    w.addContainer('b', { exited: true });
    w.addContainer('c', { active: true });
    manager = createFolderContainers(deps);
    await manager.start();
    expect(w.running()).toEqual(['c']);
    expect(rules().sort()).toEqual(['b exited', 'gone ungranted']);
  });

  it('a command left running: kept for 60 minutes after the last activity', async () => {
    await ranTask('a');
    w.containers.get('a')!.commands = true;
    await pass(59 * MIN);
    expect(w.running()).toEqual(['a']);
    await pass(6 * MIN);
    expect(rules()).toEqual(['a left-over-command']);
  });

  it('stops answering for 5 minutes: removed, and its task fails with that reason', async () => {
    w.lease('a');
    await pass(3 * SEC);
    w.containers.get('a')!.answers = false;
    await pass(5 * MIN - SEC);
    expect(w.running()).toEqual(['a']);
    await pass(1.5 * MIN);
    expect(rules()).toEqual(['a not-answering']);
    expect(w.server('a')?.error?.text).toBe('failed: not-answering');
    expect(deps.start).toHaveBeenCalledTimes(1);
  });

  it('answers again in between: kept', async () => {
    w.lease('a');
    await pass(3 * SEC);
    w.containers.get('a')!.answers = false;
    await pass(4 * MIN);
    w.containers.get('a')!.answers = true;
    await pass(30 * SEC);
    w.containers.get('a')!.answers = false;
    await pass(4 * MIN);
    expect(w.running()).toEqual(['a']);
  });

  it('answers at the last look before it would go: kept, and its task goes on', async () => {
    w.lease('a');
    await pass(3 * SEC);
    const probe = vi.mocked(deps.probe).getMockImplementation()!;
    let silentSince = 0;
    let looks = 0;
    vi.mocked(deps.probe).mockImplementation(async (container) => {
      silentSince ||= Date.now();
      if (Date.now() - silentSince < 5 * MIN) return null;
      looks += 1;
      return looks === 1 ? null : probe(container);
    });
    await pass(7 * MIN);
    expect(looks).toBeGreaterThan(1);
    expect(rules()).toEqual([]);
    expect(w.server('a')?.error).toBeNull();
    expect(w.ready('a')).toBe(true);
  });

  it('sessions of a removed folder: deleted after 30 days, kept when it is granted again', async () => {
    await ranTask('a');
    await ranTask('b');
    w.revoke('a');
    w.revoke('b');
    manager.changed();
    await pass(SEC);
    vi.setSystemTime(Date.now() + 29 * DAY);
    await pass(5 * MIN);
    expect([...w.sessions].sort()).toEqual(['a', 'b']);
    w.grant('b');
    await pass(5 * MIN);
    expect(Object.keys(w.removedDays)).toEqual(['a']);
    vi.setSystemTime(Date.now() + DAY);
    await pass(5 * MIN);
    expect([...w.sessions]).toEqual(['b']);
  });
});

describe('a task that arrives while its container is being removed', () => {
  /** Runs `during` as the idle sweep's removal reaches the given step. */
  async function removeIdleWith(step: 'probe' | 'remove', during: () => void): Promise<void> {
    await ranTask('a');
    if (step === 'remove') {
      const remove = vi.mocked(deps.remove).getMockImplementation()!;
      vi.mocked(deps.remove).mockImplementationOnce(async (container) => {
        during();
        await remove(container);
      });
    } else {
      const publish = vi.mocked(deps.publish).getMockImplementation()!;
      let done = false;
      vi.mocked(deps.publish).mockImplementation(async (servers) => {
        await publish(servers);
        const withdrawn = servers.some(({ id, password }) => id === 'a' && password === null);
        if (!withdrawn || done) return;
        done = true;
        during();
      });
    }
    await pass(20 * MIN);
  }

  it('before the last look: the container stays and the task uses it', async () => {
    const before = () => w.containers.get('a')?.containerId;
    let id: string | undefined;
    await removeIdleWith('probe', () => {
      id = before();
      w.lease('a');
    });
    expect(rules()).toEqual([]);
    expect(id).toBeDefined();
    expect(before()).toBe(id);
    expect(w.ready('a')).toBe(true);
  });

  it('after the last look: the servers file no longer offers it, and the task gets a new one', async () => {
    let offered: boolean | undefined;
    await removeIdleWith('remove', () => {
      offered = w.ready('a');
      w.lease('a');
    });
    expect(offered).toBe(false);
    expect(w.calls).toEqual(['start a', 'remove a', 'start a']);
    expect(w.ready('a')).toBe(true);
  });

  it('a session begun without a lease also keeps it', async () => {
    await removeIdleWith('probe', () => {
      w.containers.get('a')!.active = true;
    });
    expect(w.running()).toEqual(['a']);
  });

  it('a removal called off leaves no room, so the fourth folder waits', async () => {
    for (const id of ['a', 'b', 'c']) await ranTask(id);
    w.lease('b');
    w.lease('c');
    await pass(2 * SEC);
    const publish = vi.mocked(deps.publish).getMockImplementation()!;
    vi.mocked(deps.publish).mockImplementationOnce(async (servers) => {
      await publish(servers);
      w.lease('a');
    });
    w.lease('d');
    await pass(5 * SEC);
    expect(w.running()).toEqual(['a', 'b', 'c']);
    expect(w.server('d')).toMatchObject({ waiting: true });
  });
});

describe('when the engine fails', () => {
  it('looks again soon after an engine error, not every second', async () => {
    vi.mocked(deps.list).mockRejectedValue(new Error('down'));
    vi.mocked(deps.list).mockClear();
    w.lease('a');
    await pass(30 * SEC);
    expect(vi.mocked(deps.list).mock.calls.length).toBeLessThanOrEqual(4);
    expect(vi.mocked(deps.log).mock.calls.filter(([message]) => message === 'folder container check failed')).toHaveLength(1);
  });

  it('withholds a container it could not remove, and tries again', async () => {
    w.lease('a');
    await pass(3 * SEC);
    w.revoke('a');
    vi.mocked(deps.remove).mockRejectedValueOnce(new Error('busy'));
    manager.changed();
    await pass(SEC);
    expect(w.running()).toEqual(['a']);
    await pass(5 * MIN);
    expect(w.running()).toEqual([]);
  });

  it('logs ids, rules and ages, never a path', async () => {
    await ranTask('a');
    await pass(21 * MIN);
    expect(rules()).toEqual(['a idle']);
    expect(JSON.stringify(vi.mocked(deps.log).mock.calls)).not.toContain('/w/');
  });
});
