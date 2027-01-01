import { createSerialQueue } from '../../../../shared/utils/serialQueue';
import { errorName } from '../../../../shared/utils/errorText';
import type { FolderServer } from './folderContainers';
import {
  decideFolderActions,
  FOLDER_LIMIT,
  FOLDER_SWEEP_MS,
  LEASE_FRESH_MS,
  needsLastCheck,
  type FailReason,
  type FolderAction,
  type FolderContainerState,
  type RemovalRule,
} from './folderContainerRules';

/**
 * Starts a folder's container when `opencode-mcp` holds a lease on it, and removes containers by
 * the rules in folderContainerRules.ts (ADR 0028 §14). Everything that starts or removes one runs
 * under one lock. A container is withdrawn from the servers file before the last look at its
 * lease, and `opencode-mcp` writes its lease before it reads that file, so a task that arrives
 * during a removal either stops the removal or waits for the next container.
 */

export interface FolderGrant {
  id: string;
  root: string;
  /** No longer on disk. */
  missing: boolean;
  /** Inside another granted folder, whose container serves it. */
  covered: boolean;
}

export interface FolderLease {
  id: string;
  /** The value `opencode-mcp` wrote in it: a lease that was deleted and written again has another. */
  file: string;
  mtimeMs: number;
}

export interface FolderContainer {
  containerId: string;
  id: string;
  /** The folder as the container sees it. */
  directory: string;
  revision: string;
  exited: boolean;
  port: number | null;
  password: string;
}

export interface FolderContainerDeps {
  grants(): FolderGrant[];
  /** What a container started now would be labelled with. */
  revision(grant: FolderGrant): Promise<string>;
  leases(): Promise<FolderLease[]>;
  /** This install's folder containers, running or not. */
  list(): Promise<FolderContainer[]>;
  /** What the container is doing, or null when it doesn't answer. */
  probe(container: FolderContainer): Promise<{ active: boolean; commands: boolean } | null>;
  start(grant: FolderGrant, signal: AbortSignal): Promise<void>;
  remove(container: FolderContainer): Promise<void>;
  publish(servers: readonly FolderServer[]): Promise<void>;
  /** Ids that have a session folder. */
  sessionFolders(): Promise<string[]>;
  forgetSessions(id: string): Promise<void>;
  /** When each removed grant that still has sessions was first seen without its grant. */
  readRemoved(): Promise<Record<string, number>>;
  writeRemoved(removed: Record<string, number>): Promise<void>;
  failureText(reason: FailReason): string;
  log(message: string, details: Record<string, unknown>): void;
}

const TICK_MS = 1_000;
/** How often a waiting folder is looked at again, for room a finished session left. */
const WAITING_MS = 10_000;
/** How long a failed look, such as one with the engine down, is left alone. */
const RETRY_MS = 10_000;
/** How often containers are looked at while a task holds a lease, to notice one that stopped answering. */
const WORKING_MS = 60_000;
/** The same, once one didn't answer. */
const SILENT_MS = 15_000;
/** How long a stop lets a start finish before it is cut off. */
const START_GRACE_MS = 10_000;
/** What the engine may still create after compose was cut off. */
const CUT_OFF_SETTLE_MS = 2_000;

const sleep = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms));

interface SeenLease {
  file: string;
  mtimeMs: number;
  /** By this computer's clock, since the container's can differ. */
  changedAt: number;
  since: number;
}

export interface FolderContainers {
  /** Begin, or look again now when already begun. */
  start(): Promise<void>;
  /** Remove every folder container. Resolves once they are gone or couldn't be removed, and never rejects. */
  stop(): Promise<void>;
  /** Grants, mounts or the OpenCode config changed: look again at the next tick. */
  changed(): void;
}

export function createFolderContainers(deps: FolderContainerDeps): FolderContainers {
  const lock = createSerialQueue();
  let timer: ReturnType<typeof setInterval> | null = null;
  let abort = new AbortController();
  let ticking = false;
  /** Logged once, not at each retry. */
  let failing = false;
  let changed = false;
  let lastPassAt = 0;
  let retryAt = 0;
  let lastLeaseKey = '';
  /** A wanted folder isn't ready yet, so the next tick looks again. */
  let starting = false;
  let waiting = new Set<string>();

  const leases = new Map<string, SeenLease>();
  /** Each with the lease it ended, so the next task isn't told about it. */
  const failures = new Map<string, { reason: FailReason; lease: string }>();
  /** Starts under way, by folder id. They run outside the lock, so a slow one holds up no other folder. */
  const inFlight = new Map<string, Promise<void>>();
  /** When a folder last had a fresh lease. */
  const leasedAt = new Map<string, number>();
  /** The lease each container was started for, by folder id. */
  const startedFor = new Map<string, string>();
  /** By container id, so a replaced container starts afresh. */
  const lastActiveAt = new Map<string, number>();
  const failingSince = new Map<string, number>();
  const answered = new Set<string>();

  const isFresh = (id: string, now: number): boolean => {
    const lease = leases.get(id);
    return lease !== undefined && now - lease.changedAt < LEASE_FRESH_MS;
  };

  function forgetLease(id: string): void {
    // The servers file still holds it.
    if (failures.delete(id)) changed = true;
    startedFor.delete(id);
  }

  async function readLeases(): Promise<void> {
    const found = await deps.leases();
    const now = Date.now();
    for (const { id, file, mtimeMs } of found) {
      const seen = leases.get(id);
      if (!seen) {
        // One left by an `opencode-mcp` that is gone is old on the first look.
        const changedAt = now - mtimeMs < LEASE_FRESH_MS ? now : mtimeMs;
        leases.set(id, { file, mtimeMs, changedAt, since: now });
      } else if (seen.file !== file || (seen.mtimeMs !== mtimeMs && !isFresh(id, now))) {
        forgetLease(id);
        leases.set(id, { file, mtimeMs, changedAt: now, since: now });
      } else if (seen.mtimeMs !== mtimeMs) {
        seen.mtimeMs = mtimeMs;
        seen.changedAt = now;
      }
    }
    const present = new Set(found.map(({ id }) => id));
    for (const id of [...leases.keys()]) {
      if (present.has(id)) continue;
      leases.delete(id);
      forgetLease(id);
    }
    for (const id of leases.keys()) if (isFresh(id, now)) leasedAt.set(id, now);
  }

  function fail(id: string, reason: FailReason, lease = leases.get(id)?.file): void {
    if (lease !== undefined) failures.set(id, { reason, lease });
  }

  function leaseKey(): string {
    const now = Date.now();
    return [...leases]
      .filter(([id]) => isFresh(id, now))
      .map(([id, { file }]) => `${id}:${file}`)
      .sort()
      .join();
  }

  function publish(grants: readonly FolderGrant[], ready: ReadonlyMap<string, string>): Promise<void> {
    return deps.publish(
      grants
        .filter(({ covered }) => !covered)
        .map(({ id, root }) => {
          const failure = failures.get(id);
          return {
            id,
            root,
            password: failure ? null : (ready.get(id) ?? null),
            waiting: waiting.has(id),
            error: failure ? { text: deps.failureText(failure.reason), lease: failure.lease } : null,
          };
        })
    );
  }

  async function look(container: FolderContainer, now: number) {
    const answer = container.exited ? null : await deps.probe(container).catch((): null => null);
    if (answer) {
      failingSince.delete(container.containerId);
      answered.add(container.containerId);
    } else if (!container.exited && !failingSince.has(container.containerId)) {
      failingSince.set(container.containerId, now);
    }
    return answer;
  }

  async function stateOf(container: FolderContainer, grant: FolderGrant | undefined): Promise<FolderContainerState> {
    const { id, containerId } = container;
    const now = Date.now();
    const answer = await look(container, now);
    const leased = isFresh(id, now);
    if (leased || answer?.active || !lastActiveAt.has(containerId)) lastActiveAt.set(containerId, now);
    return {
      id,
      granted: grant ? (grant.covered ? 'covered' : 'yes') : 'no',
      missing: grant?.missing ?? false,
      exited: container.exited,
      current: !grant || grant.missing || (await deps.revision(grant)) === container.revision,
      startedForLease: startedFor.has(id) && startedFor.get(id) === leases.get(id)?.file,
      leased,
      active: container.exited ? false : (answer?.active ?? null),
      commands: answer?.commands ?? false,
      lastActiveAt: Math.max(lastActiveAt.get(containerId) ?? now, leasedAt.get(id) ?? 0),
      failingSince: failingSince.get(containerId) ?? null,
    };
  }

  /** A folder whose start is under way, for the rules: it takes a place and nothing removes it. */
  function startingState(id: string, now: number): FolderContainerState {
    return {
      id,
      granted: 'yes',
      missing: false,
      exited: false,
      current: true,
      startedForLease: true,
      leased: true,
      active: null,
      commands: false,
      lastActiveAt: now,
      failingSince: null,
    };
  }

  function launch(grant: FolderGrant, signal: AbortSignal): void {
    const { id } = grant;
    const startedAt = Date.now();
    const lease = leases.get(id)?.file;
    if (lease !== undefined) startedFor.set(id, lease);
    const run = async (): Promise<void> => {
      try {
        await deps.start(grant, signal);
        deps.log('folder container started', { folder: id, ms: Date.now() - startedAt });
      } catch (error) {
        if (!signal.aborted) fail(id, 'start', lease);
        deps.log('folder container not started', { folder: id, error: errorName(error) });
      } finally {
        inFlight.delete(id);
        changed = true;
      }
    };
    inFlight.set(id, run());
  }

  /** Removes every folder container there is. */
  async function removeAll(): Promise<void> {
    const containers = await deps.list();
    const results = await Promise.allSettled(containers.map((container) => deps.remove(container)));
    const left = results.filter(({ status }) => status === 'rejected').length;
    if (containers.length > 0) {
      deps.log('folder containers removed', { rule: 'stop', removed: containers.length - left, left });
    }
  }

  /** Removed grants that still have sessions, with the day each was first seen that way. */
  async function removedSessions(grants: readonly FolderGrant[]): Promise<{ id: string; removedAt: number }[]> {
    const granted = new Set(grants.map(({ id }) => id));
    const known = await deps.readRemoved();
    const next: Record<string, number> = {};
    for (const id of await deps.sessionFolders()) {
      if (!granted.has(id)) next[id] = known[id] ?? Date.now();
    }
    if (JSON.stringify(next) !== JSON.stringify(known)) await deps.writeRemoved(next);
    return Object.entries(next).map(([id, removedAt]) => ({ id, removedAt }));
  }

  function forgetContainer(containerId: string): void {
    lastActiveAt.delete(containerId);
    failingSince.delete(containerId);
    answered.delete(containerId);
  }

  /** One look at everything, and what the rules make of it. Runs under the lock. */
  async function pass(): Promise<void> {
    if (!timer) return;
    const { signal } = abort;
    lastPassAt = Date.now();
    changed = false;
    await readLeases();
    const grants = deps.grants();
    const grantOf = new Map(grants.map((grant) => [grant.id, grant]));
    // Before the list, which then holds every start that has ended.
    const underWay = new Set(inFlight.keys());
    const containers = new Map(
      (await deps.list()).filter(({ id }) => !underWay.has(id)).map((container) => [container.id, container])
    );
    const listed = new Set([...containers.values()].map(({ containerId }) => containerId));
    for (const containerId of [...lastActiveAt.keys()]) if (!listed.has(containerId)) forgetContainer(containerId);

    const states = await Promise.all([...containers.values()].map((item) => stateOf(item, grantOf.get(item.id))));
    const now = Date.now();
    const wanted = [...leases]
      .filter(([id]) => isFresh(id, now) && grantOf.get(id)?.covered === false)
      .sort(([, left], [, right]) => left.since - right.since)
      .map(([id]) => ({ id, missing: grantOf.get(id)?.missing ?? true, failed: failures.has(id) }));
    const actions = decideFolderActions({
      now,
      containers: [...states, ...[...underWay].map((id) => startingState(id, now))],
      wanted,
      removedSessions: await removedSessions(grants),
    });

    const ready = new Map<string, string>();
    for (const { id, containerId, exited, password } of containers.values()) {
      if (!exited && answered.has(containerId)) ready.set(id, password);
    }
    waiting = new Set(actions.filter(({ type }) => type === 'wait').map(({ id }) => id));
    const age = (id: string) => now - (states.find((state) => state.id === id)?.lastActiveAt ?? now);

    /** Folders whose silent server answered after all. */
    const answering = new Set<string>();
    /** False when a last look found it working, or it couldn't be removed. */
    const remove = async (id: string, rule: RemovalRule): Promise<boolean> => {
      const container = containers.get(id);
      if (!container) return false;
      const password = ready.get(id);
      // It may have been too busy to answer in time.
      if (rule === 'not-answering' && (await look(container, now))) {
        answering.add(id);
        changed = true;
        return false;
      }
      ready.delete(id);
      if (needsLastCheck(rule)) {
        await publish(grants, ready);
        const answer = await look(container, Date.now());
        await readLeases();
        if (!answer || answer.active || isFresh(id, Date.now())) {
          if (password !== undefined) ready.set(id, password);
          changed = true;
          return false;
        }
      }
      try {
        await deps.remove(container);
      } catch (error) {
        deps.log('folder container not removed', { folder: id, rule, error: errorName(error) });
        return false;
      }
      containers.delete(id);
      forgetContainer(container.containerId);
      deps.log('folder container removed', { folder: id, rule, idleMs: age(id) });
      return true;
    };

    let room = FOLDER_LIMIT - underWay.size;
    const start = (id: string): void => {
      const grant = deps.grants().find((item) => item.id === id);
      if (!timer || !grant || grant.missing || grant.covered || containers.has(id) || underWay.has(id)) return;
      // A removal that was called off left no room.
      if (containers.size >= room) {
        waiting.add(id);
        return;
      }
      room -= 1;
      launch(grant, signal);
    };

    const run = async (action: FolderAction): Promise<void> => {
      if (action.type === 'remove') await remove(action.id, action.rule);
      else if (action.type === 'fail') {
        if (!answering.has(action.id)) fail(action.id, action.reason);
      }
      else if (action.type === 'forget-sessions') {
        // Left for the next sweep when it fails, so it can't hold up a task.
        const error = await deps.forgetSessions(action.id).then(
          (): null => null,
          (reason: unknown) => errorName(reason)
        );
        deps.log(`sessions of a removed folder ${error ? 'not ' : ''}deleted`, { folder: action.id, ...(error ? { error } : {}) });
      }
    };
    for (const action of actions) await run(action);
    for (const { type, id } of actions) if (type === 'start') start(id);

    await publish(grants, ready);
    lastLeaseKey = leaseKey();
    starting = wanted.some(({ id }) => !ready.has(id) && !waiting.has(id) && !failures.has(id));
  }

  async function tick(): Promise<void> {
    if (ticking || Date.now() < retryAt) return;
    ticking = true;
    try {
      await readLeases();
      const since = Date.now() - lastPassAt;
      const due =
        changed ||
        starting ||
        leaseKey() !== lastLeaseKey ||
        since >= FOLDER_SWEEP_MS ||
        (waiting.size > 0 && since >= WAITING_MS) ||
        (failingSince.size > 0 && since >= SILENT_MS) ||
        (lastLeaseKey !== '' && since >= WORKING_MS);
      if (due) await lock(pass);
      failing = false;
    } catch (error) {
      // The engine may be down. Look again soon, not every tick.
      changed = true;
      retryAt = Date.now() + RETRY_MS;
      if (!failing) deps.log('folder container check failed', { error: errorName(error) });
      failing = true;
    } finally {
      ticking = false;
    }
  }

  return {
    async start() {
      changed = true;
      retryAt = 0;
      if (!timer) {
        abort = new AbortController();
        timer = setInterval(() => void tick(), TICK_MS);
        timer.unref?.();
      }
      await tick();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      // A start that is nearly done leaves nothing behind. One that is cut off may.
      await Promise.race([Promise.all(inFlight.values()), sleep(START_GRACE_MS)]);
      const cutOff = inFlight.size > 0;
      abort.abort();
      await Promise.all(inFlight.values());
      await lock(async () => {
        waiting = new Set();
        failures.clear();
        starting = false;
        await publish(deps.grants(), new Map()).catch((error: unknown) =>
          deps.log('folder servers not withdrawn', { error: errorName(error) })
        );
        await removeAll();
        if (!cutOff) return;
        await sleep(CUT_OFF_SETTLE_MS);
        await removeAll();
      }).catch((error: unknown) => deps.log('folder containers not removed', { error: errorName(error) }));
    },
    changed() {
      changed = true;
    },
  };
}
