import type { UpdatableAddonId } from '../../../shared/types/addonUpdates';
import { persistDebugLog } from '../../persistDebugLog';
import { resolveApiServerKey, resolveHermesStackEndpoints } from '../assistant/hermes/hermesEndpoints';
import { installedStackVersion } from '../assistant/provisionSovereignStack';
import { tryResolveAssistantRoot } from '../assistant/resolveAssistantRoot';
import { getAssistantStackAccess, projectEnvAt } from '../assistant/stackAccess';
import { readStackEnv } from '../assistant/stackEnv';
import { getAssistantStackLifecycle } from '../assistant/stackLifecycle';
import { whenStackStartSettled } from '../assistant/stackStartActivity';
import { wakeHermesMcpServer } from '../hostBridge/hermesWake';
import { stackFilesAt } from '../stackHost/activeStack';
import type { StackFiles } from '../stackHost/types';
import { ADDON_ENTRIES } from './addonCatalog';
import { boundaryComposeProfileArgs, installedAddonsHere } from './addonComposeState';
import { checkAddonFit } from './addonFitCheck';
import { runExclusive } from './addonLock';
import { currentOffer } from './addonOffers';
import { readAddonEntryName } from './addonShare';
import { installAtOffer, type AddonUpdateDeps, type AddonVersionDeps } from './addonUpdate';
import { readAddonVersions, updateAddonVersions } from './addonVersionStore';
import { listTwentyWorkspaces } from './twentyWorkspaces';
import { readVikunjaInstances } from './vikunjaAddon';

// The update run and Get's offered version on the stack Boundary manages on this computer.

function stackRoot(): string {
  const { root, error } = tryResolveAssistantRoot();
  if (!root) throw new Error(error ?? 'Assistant root not found');
  return root;
}

const versionDeps: AddonVersionDeps = {
  offer: currentOffer,
  records: () => readAddonVersions(stackRoot()),
  updateRecords: (change) => updateAddonVersions(stackRoot(), change),
  readEnv: () => readStackEnv(stackFilesAt(stackRoot()), 'stack', '.env'),
  env: {
    set: (values) => projectEnvAt(stackRoot()).set(values),
    unset: (keys) => projectEnvAt(stackRoot()).unset(keys),
  },
  log: (message, data) => persistDebugLog('addons', message, data),
};

/** The add-on's entries in Hermes that its own server answers. The other add-ons' tools run in containers an update leaves alone. */
async function toolEntries(files: StackFiles, id: UpdatableAddonId): Promise<string[]> {
  if (id === 'twenty') return (await listTwentyWorkspaces(files)).filter((w) => w.local).map((w) => `crm-${w.slug}`);
  if (id !== 'vikunja') return [];
  const pattern = (await readAddonEntryName(files, 'vikunja')) ?? 'todos-{slug}';
  return (await readVikunjaInstances(files)).filter((i) => i.local).map((i) => pattern.replace('{slug}', i.slug));
}

async function wakeTools(id: UpdatableAddonId): Promise<void> {
  const servers = await toolEntries(stackFilesAt(stackRoot()), id);
  if (servers.length === 0) return;
  const { apiBaseUrl } = resolveHermesStackEndpoints();
  const apiKey = await resolveApiServerKey();
  for (const server of servers) {
    versionDeps.log('update: tools woken', { server, ...(await wakeHermesMcpServer({ apiBaseUrl, apiKey, server })) });
  }
}

export function defaultAddonUpdateDeps(): AddonUpdateDeps {
  return {
    ...versionDeps,
    exclusive: runExclusive,
    stackVersion: installedStackVersion,
    stackReady: () => getAssistantStackLifecycle().phase === 'ready',
    startSettled: whenStackStartSettled,
    isInstalled: async (id) => (await installedAddonsHere()).includes(id),
    hasDiskRoom: async (id) => (await checkAddonFit(ADDON_ENTRIES[id])).fit.disk !== 'over',
    profileArgs: boundaryComposeProfileArgs,
    compose: (args, options) => getAssistantStackAccess().compose(args, options),
    composeStreaming: (args, options) => getAssistantStackAccess().composeStreaming(args, options),
    wake: wakeTools,
    now: () => new Date(),
  };
}

/** `installAtOffer` on the stack Boundary manages here. Another stack has no offers, so Get is unchanged there. */
export const installAtOfferedVersion = <T>(id: UpdatableAddonId, work: () => Promise<T>): Promise<T> =>
  installAtOffer(versionDeps, id, work);
