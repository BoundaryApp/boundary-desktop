import type { UpdatableAddonId } from '../../../../shared/types/addonUpdates';
import { settlePendingAddonUpdate } from '../../assistant/stackImagePins';
import type { StackFiles } from '../../stackHost/types';
import { ADDON_IMAGES } from '../addonImages';
import type { AddonOffer } from '../addonOffers';
import type { AddonUpdateDeps, AddonUpdateInput } from '../addonUpdate';
import type { AddonVersionRecords } from '../addonVersionStore';

const DIGEST = `@sha256:${'a'.repeat(64)}`;
export const OLD_REF = 'n8nio/n8n:2.50.8';
export const NEW_REF = `n8nio/n8n:2.50.16${DIGEST}`;

export function updateInput(id: UpdatableAddonId = 'n8n', change: Partial<AddonUpdateInput> = {}): AddonUpdateInput {
  return { addon: id, version: '2.50.16', key: ADDON_IMAGES[id].key, ref: NEW_REF, stack: 'v0.3.25', from: '2.50.8', ...change };
}

type Reply = { code?: number; stderr?: string; cancelled?: boolean };

/**
 * A stack with one add-on on `.env`'s image. `events` holds what the update did, with the new
 * image written as REF. `sick` images start and never get healthy.
 */
export function fakeUpdateStack(id: UpdatableAddonId = 'n8n', previous: string | null = OLD_REF) {
  const { key } = ADDON_IMAGES[id];
  const events: string[] = [];
  const text = (value: string) => value.replaceAll(NEW_REF, 'REF');
  const stack = {
    events,
    env: (previous === null ? {} : { [key]: previous }) as Record<string, string>,
    records: { installed: {}, failed: [], pending: null } as AddonVersionRecords,
    /** The image each service's container runs, and whether it's healthy. */
    containers: Object.fromEntries(ADDON_IMAGES[id].services.map((service) => [service, { ref: previous, health: 'healthy' }])) as Record<
      string,
      { ref: string | null; health: string }
    >,
    sick: new Set<string | null>(),
    stackVersion: 'v0.3.25' as string | null,
    ready: true,
    installed: true,
    room: true,
    offered: true,
    ps: null as Error | null,
    pull: {} as Reply,
    /** Runs inside `up`, before it answers. */
    duringUp: null as null | (() => Promise<void> | void),
    /** Replies for `up`, first to last; then what the containers say. */
    up: [] as Reply[],
    wakes: [] as string[],
    wakeError: null as Error | null,
    logs: [] as string[],
    /** What a start of the stack does first. */
    settle: () =>
      settlePendingAddonUpdate(
        '/stack',
        { readText: async () => Object.entries(stack.env).map(([k, v]) => `${k}=${v}\n`).join('') } as unknown as StackFiles,
        deps.env
      ),
  };
  const offer: AddonOffer = { id, version: '2.50.16', ref: NEW_REF, key, summary: [], notes: null };

  const deps: AddonUpdateDeps = {
    offer: async (asked, ref) => (stack.offered && asked === id && (ref === undefined || ref === NEW_REF) ? offer : null),
    records: () => stack.records,
    updateRecords: (change) => {
      const before = stack.records;
      stack.records = change(before);
      if (stack.records === before) return;
      if (stack.records.pending && stack.records.pending !== before.pending) events.push('pending');
      if (stack.records.installed[id] !== before.installed[id]) events.push('installed');
      const failed = stack.records.failed.at(-1);
      if (failed && failed !== before.failed.at(-1)) events.push(`failed ${failed.version}`);
    },
    readEnv: async () => ({ ...stack.env }),
    env: {
      set: async (values) => {
        for (const [k, v] of Object.entries(values)) events.push(`set ${k}=${text(v)}`);
        Object.assign(stack.env, values);
        return true;
      },
      unset: async (keys) => {
        for (const k of keys) {
          events.push(`unset ${k}`);
          delete stack.env[k];
        }
        return true;
      },
    },
    log: (message) => stack.logs.push(message),
    exclusive: (work) => work(),
    stackVersion: () => stack.stackVersion,
    stackReady: () => stack.ready,
    startSettled: async () => undefined,
    isInstalled: async () => stack.installed,
    hasDiskRoom: async () => stack.room,
    profileArgs: async () => ['--profile', 'automation'],
    composeStreaming: async (args, options) => {
      const at = args.findIndex((arg) => arg === 'pull' || arg === 'up');
      const services = args.filter((arg) => arg in stack.containers);
      if (args[at] === 'pull') {
        const value = options.env?.[key];
        events.push(`pull ${key}=${text(String(value))} ${services.join(' ')}`);
        options.onLine('{"id":"l1","parent_id":"Image x","status":"Working","text":"Downloading","current":5,"total":10}');
        return { stdout: '', stderr: '', code: 0, cancelled: false, ...stack.pull };
      }
      events.push(`up ${services.join(' ')}`);
      await stack.duringUp?.();
      const reply = stack.up.shift();
      if (reply) return { stdout: '', stderr: '', code: 0, cancelled: false, ...reply };
      const ref = stack.env[key] ?? null;
      const sick = stack.sick.has(ref);
      for (const service of services) stack.containers[service] = { ref, health: sick ? 'unhealthy' : 'healthy' };
      return { stdout: '', stderr: sick ? `container ${services[0]} is unhealthy` : '', code: sick ? 1 : 0, cancelled: false };
    },
    compose: async (args) => {
      if (args.includes('restart')) {
        events.push(`restart ${args.slice(args.indexOf('restart') + 1).join(' ')}`);
        return { stdout: '', stderr: '' };
      }
      if (stack.ps) throw stack.ps;
      const rows = Object.entries(stack.containers).map(([Service, { health }]) => ({ Service, State: 'running', Health: health }));
      return { stdout: rows.map((row) => JSON.stringify(row)).join('\n'), stderr: '' };
    },
    wake: async (asked) => {
      if (stack.wakeError) throw stack.wakeError;
      stack.wakes.push(asked);
    },
    now: () => new Date('2026-12-29T12:00:00.000Z'),
  };
  return { stack, deps };
}
