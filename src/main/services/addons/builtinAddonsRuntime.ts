import { persistDebugLog } from '../../persistDebugLog';
import { isLocalAssistantStackMode } from '../assistant/localStackMode';
import { ADDON_ENTRIES } from './addonCatalog';
import { checkAddonFit } from './addonFitCheck';
import { makeRoomForAddon } from './engineMakeRoomRuntime';
import { installAtOfferedVersion } from './addonUpdateRuntime';
import { forgetAddonVersionHere } from './addonVersionRuntime';
import { runExclusive } from './addonLock';
import { getAddonRuns } from './addonRuns';
import {
  createBuiltinAddonInstaller,
  createBuiltinAddonService,
  type BuiltinAddonId,
  type BuiltinAddonInstaller,
} from './builtinAddons';
import { composeOnStack, runOnStack, stackPaths } from './stackScripts';
import { errorName } from '../../../shared/utils/errorText';

// n8n's and LightRAG's installers on the live stack (stackScripts.ts runs the scripts).

/** Codes and outcomes only. */
const logFor = (id: BuiltinAddonId) => (message: string, data: Record<string, unknown>) =>
  persistDebugLog('addons', `${id} ${message}`, data);

const NEO4J_STOP_TIMEOUT_MS = 120_000;

/**
 * After LightRAG turns off: stop Neo4j. `addon.sh disable lightrag` stops a `uses` service only
 * when `compose config --services` no longer lists it, and the COMPOSE_PROFILES Boundary hands the
 * script was built while `rag` was still on, so it leaves Neo4j running. Naming `rag` lets Compose
 * find the service now that the profile is off. Its `neo4j_data` volume stays.
 */
async function stopNeo4j(log: ReturnType<typeof logFor>): Promise<void> {
  try {
    await composeOnStack(['stop', 'neo4j'], { profiles: ['rag'], timeoutMs: NEO4J_STOP_TIMEOUT_MS });
    log('neo4j stopped', {});
  } catch (error) {
    log('neo4j not stopped', { error: errorName(error) });
  }
}

function createInstaller(id: BuiltinAddonId): BuiltinAddonInstaller {
  const entry = ADDON_ENTRIES[id];
  const log = logFor(id);
  const service = createBuiltinAddonService(id, { paths: stackPaths, run: runOnStack, log });
  return createBuiltinAddonInstaller(id, entry.name, {
    service,
    run: runOnStack,
    paths: stackPaths,
    checkFit: async () => (await checkAddonFit(entry)).fit,
    makeRoom: makeRoomForAddon,
    isLocalStack: isLocalAssistantStackMode,
    exclusive: runExclusive,
    runs: getAddonRuns(),
    log,
    forgetVersion: () => forgetAddonVersionHere(id),
    atOfferedVersion: (work) => installAtOfferedVersion(id, work),
    afterDisable: id === 'lightrag' ? () => stopNeo4j(log) : async () => {},
  });
}

export function createBuiltinAddonInstallers(): Record<BuiltinAddonId, BuiltinAddonInstaller> {
  return { n8n: createInstaller('n8n'), lightrag: createInstaller('lightrag') };
}
