import {
  announceAssistantStackMakingRoom,
  ensureAssistantStackAndApplyLlm,
  stopAssistantStack,
} from '../assistant/AssistantStackService';
import {
  getContainerRuntime,
  resetContainerRuntimeCache,
  stopBundledMachineIfStarted,
} from '../containerRuntime';
import { resolvedContainerRuntime } from '../containerRuntime/resolveContainerRuntime';
import type { AddonCatalogEntry } from '../../../shared/types/addons';
import { isQuitting } from '../../quitState';
import { makeRoomFor, type MakeRoomDeps } from './engineMakeRoom';

/** Make room against the running stack and Boundary's own Podman machine. */
export function createDefaultMakeRoomDeps(): MakeRoomDeps {
  return {
    engineResizable: async () => {
      const runtime = await getContainerRuntime();
      return runtime.origin === 'bundled' && runtime.kind === 'podman';
    },
    agentWorkRunning: async () => (await (await import('../runningWork')).runningWork()).length > 0,
    quitting: isQuitting,
    engineUp: () => resolvedContainerRuntime() !== null,
    announce: announceAssistantStackMakingRoom,
    stopStack: async () => {
      const stopped = await stopAssistantStack({ quiet: true });
      if (!stopped.success) throw new Error(stopped.error ?? 'The assistant stack did not stop.');
    },
    stopMachine: async () => {
      await stopBundledMachineIfStarted();
      // The next start resolves the runtime again, which starts the machine at its new size.
      resetContainerRuntimeCache();
    },
    startStack: async () => {
      const started = await ensureAssistantStackAndApplyLlm();
      return { success: started.success, error: started.error };
    },
  };
}

/** Make room for `entry` on the live stack: what every add-on's Get that can make room is given. */
export function makeRoomForAddon(entry: AddonCatalogEntry, targetMiB: number, signal: AbortSignal): Promise<void> {
  return makeRoomFor(entry.id, entry.name, entry.reserveMiB, targetMiB, createDefaultMakeRoomDeps(), signal);
}
