import type { AddonId, AddonInstallOptions, AddonInstallSnapshot, AddonStepId } from '../../../shared/types/addons';
import { createDefaultTwentyInstallerDeps, createTwentyInstaller, type TwentyInstaller } from './twentyInstaller';
import { createActualInstaller, type ActualInstaller } from './actualInstaller';
import { createDefaultActualInstallerDeps } from './actualRuntime';
import { createBitwardenInstaller, type BitwardenInstaller } from './bitwardenInstaller';
import { createDefaultBitwardenInstallerDeps } from './bitwardenRuntime';
import { getAddonRuns } from './addonRuns';
import { createAddonUpdateRunner } from './addonUpdate';
import { defaultAddonUpdateDeps } from './addonUpdateRuntime';
import type { BuiltinAddonId, BuiltinAddonInstaller } from './builtinAddons';
import { createBuiltinAddonInstallers } from './builtinAddonsRuntime';
import { createEmailInstaller, type EmailInstaller } from './emailInstaller';
import { createDefaultEmailInstallerDeps } from './emailRuntime';
import type { ScriptAddonRuns } from './scriptAddonInstaller';
import { createEmailAliasInstaller, type EmailAliasInstaller } from './emailAliasInstaller';
import { createDefaultEmailAliasInstallerDeps } from './emailAliasRuntime';
import { createVikunjaInstaller, type VikunjaInstaller } from './vikunjaInstaller';
import { createDefaultVikunjaInstallerDeps } from './vikunjaRuntime';

/**
 * Every add-on's runs, by id. Each run does what the add-on's own installer does; see
 * `TwentyInstaller` for what each one means.
 */
export interface AddonInstaller {
  install(id: AddonId, options?: AddonInstallOptions): Promise<void>;
  cancel(id: AddonId): void;
  undo(id: AddonId): Promise<void>;
  restart(id: AddonId): Promise<void>;
  start(id: AddonId): Promise<void>;
  turnOff(id: AddonId): Promise<void>;
  remove(id: AddonId, opts: { deleteImages: boolean; failAt?: AddonStepId }): Promise<void>;
  snapshot(): AddonInstallSnapshot | null;
  onChange(cb: (s: AddonInstallSnapshot) => void): () => void;
}

/** One add-on's runs, with the id already chosen. */
interface AddonRoute {
  install(options?: AddonInstallOptions): Promise<void>;
  remove(opts: { deleteImages: boolean; failAt?: AddonStepId }): Promise<void>;
  cancel(): void;
  undo(): Promise<void>;
  restart(): Promise<void>;
  start(): Promise<void>;
  turnOff(): Promise<void>;
}

/** What a Get that can make room is given of the options. */
const roomOf = (options?: AddonInstallOptions): { makeRoom?: boolean } => (options?.makeRoom ? { makeRoom: true } : {});

const noRestart = () => Promise.reject(new Error('Nothing is waiting for a restart.'));

/** An installer whose runs take no id. Nothing waits for a restart after its runs. */
function scriptRoute(
  runs: ScriptAddonRuns,
  install: (options?: AddonInstallOptions) => Promise<void>,
  remove: (opts: { deleteImages: boolean }) => Promise<void>
): AddonRoute {
  return {
    install,
    remove,
    cancel: () => runs.cancel(),
    undo: () => runs.undo(),
    restart: noRestart,
    start: () => runs.start(),
    turnOff: () => runs.turnOff(),
  };
}

/** A route for an installer this build wasn't given: every run throws when called. */
function missingRoute(name: string): AddonRoute {
  const fail = (): never => {
    throw new Error(`This build has no ${name} installer.`);
  };
  return { install: fail, remove: fail, cancel: fail, undo: fail, restart: fail, start: fail, turnOff: fail };
}

function optionalRoute<T extends ScriptAddonRuns>(
  installer: T | undefined,
  name: string,
  route: (installer: T) => AddonRoute
): AddonRoute {
  return installer ? route(installer) : missingRoute(name);
}

/**
 * One installer for every add-on: Actual's, Bitwarden's, email's, Todo lists', n8n's,
 * LightRAG's and Email aliases' runs go to their own installers, Twenty's to `createTwentyInstaller`. The snapshot is
 * the one that changed last, as only one run happens at a time.
 */
export function routeAddonInstaller(
  twenty: TwentyInstaller,
  actual: ActualInstaller,
  bitwarden?: BitwardenInstaller,
  email?: EmailInstaller,
  vikunja?: VikunjaInstaller,
  builtin: Partial<Record<BuiltinAddonId, BuiltinAddonInstaller>> = {},
  emailAlias?: EmailAliasInstaller
): AddonInstaller {
  const builtinRoute = (id: BuiltinAddonId) =>
    optionalRoute(builtin[id], id, (b) => scriptRoute(b, (options) => b.install(roomOf(options)), () => b.remove()));
  const routes: Record<AddonId, AddonRoute> = {
    // Twenty's installer takes no id and already has every run a route needs.
    twenty,
    actual: scriptRoute(
      actual,
      (options) => actual.install({ access: options?.access, remote: options?.remote, ...roomOf(options) }),
      (opts) => actual.remove({ deleteImages: opts.deleteImages })
    ),
    bitwarden: optionalRoute(bitwarden, 'Bitwarden', (b) =>
      scriptRoute(b, (options) => b.install(roomOf(options)), () => b.remove())
    ),
    email: optionalRoute(email, 'email', (e) =>
      scriptRoute(e, (options) => e.install(options?.email?.account ?? ''), () => e.remove())
    ),
    vikunja: optionalRoute(vikunja, 'Todo lists', (v) => scriptRoute(v, () => v.install(), () => v.remove())),
    n8n: builtinRoute('n8n'),
    lightrag: builtinRoute('lightrag'),
    'email-alias': optionalRoute(emailAlias, 'Email aliases', (a) => scriptRoute(a, () => a.install(), () => a.remove())),
  };

  const route = (id: AddonId): AddonRoute => {
    const found = routes[id] as AddonRoute | undefined;
    if (!found) throw new Error(`${String(id)} isn't an add-on this build knows.`);
    return found;
  };

  // Snapshots, in the order `snapshot()` falls back through when the last one has gone.
  const sources = [actual, bitwarden, email, vikunja, ...Object.values(builtin), emailAlias, twenty].filter(
    (source): source is NonNullable<typeof source> => source !== undefined
  );
  // The one whose run changed last. A source builds its snapshot anew on each call.
  let last: (typeof sources)[number] | null = null;
  const listeners = new Set<(s: AddonInstallSnapshot) => void>();
  for (const source of sources) {
    source.onChange((snapshot) => {
      last = source;
      for (const cb of listeners) cb(snapshot);
    });
  }
  const current = (): AddonInstallSnapshot | null => {
    const newest = last?.snapshot();
    if (newest) return newest;
    for (const source of sources) {
      const snapshot = source.snapshot();
      if (snapshot) return snapshot;
    }
    return null;
  };

  return {
    install: (id, options) => route(id).install(options),
    cancel: (id) => route(id).cancel(),
    undo: (id) => route(id).undo(),
    restart: (id) => route(id).restart(),
    start: (id) => route(id).start(),
    turnOff: (id) => route(id).turnOff(),
    remove: (id, opts) => route(id).remove(opts),
    snapshot: current,
    onChange: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

let shared: AddonInstaller | null = null;

/** The app's one installer, on the default deps. Registers the update runner with it. */
export function getAddonInstaller(): AddonInstaller {
  if (shared) return shared;
  getAddonRuns().registerUpdates(createAddonUpdateRunner(defaultAddonUpdateDeps()));
  shared = routeAddonInstaller(
    createTwentyInstaller(createDefaultTwentyInstallerDeps()),
    createActualInstaller(createDefaultActualInstallerDeps()),
    createBitwardenInstaller(createDefaultBitwardenInstallerDeps()),
    createEmailInstaller(createDefaultEmailInstallerDeps()),
    createVikunjaInstaller(createDefaultVikunjaInstallerDeps()),
    createBuiltinAddonInstallers(),
    createEmailAliasInstaller(createDefaultEmailAliasInstallerDeps())
  );
  return shared;
}
