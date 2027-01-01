import os from 'node:os';
import { handle, handleResult } from '../../ipc';
import { isQuitting } from '../../quitState';
import { isAssistantStackReady } from '../assistant/AssistantStackService';
import { isLocalAssistantStackMode } from '../assistant/localStackMode';
import { resolvedContainerRuntime } from '../containerRuntime/resolveContainerRuntime';
import { readPodmanMachineReservedBytes } from '../resources/HostResourceAttribution';
import { runningWork } from '../runningWork';
import { hasStackCapability } from '../stackHost/capabilities';
import { broadcast } from '../windows';
import { onExclusiveWorkEnded, runExclusive } from './addonLock';
import { createEngineGiveBack, type GiveBackDeps } from './engineGiveBack';
import { createDefaultMakeRoomDeps } from './engineMakeRoomRuntime';
import { engineReservationsMiB } from './engineReservations';

const MIB = 1024 ** 2;

/** Give back against the running stack, with Make room's own stop and start steps. */
function createDefaultGiveBackDeps(): GiveBackDeps {
  const { announce, stopStack, stopMachine, startStack } = createDefaultMakeRoomDeps();
  return {
    sizesEngine: () => {
      const runtime = resolvedContainerRuntime();
      return (
        hasStackCapability('engineControl') &&
        !isLocalAssistantStackMode() &&
        runtime?.origin === 'bundled' &&
        runtime.kind === 'podman'
      );
    },
    reservations: () => engineReservationsMiB(),
    engineMiB: async () => {
      const bytes = await readPodmanMachineReservedBytes();
      return bytes === null ? null : Math.floor(bytes / MIB);
    },
    hostMiB: () => Math.floor(os.totalmem() / MIB),
    agentWorkRunning: async () => (await runningWork()).length > 0,
    stackAnswers: isAssistantStackReady,
    exclusive: runExclusive,
    quitting: isQuitting,
    announce,
    stopStack,
    stopMachine,
    startStack,
  };
}

/** Serves the give-back card, and looks for memory to give back whenever add-on work ends. */
export function registerGiveBackHandlers(): void {
  const engine = createEngineGiveBack(createDefaultGiveBackDeps());
  onExclusiveWorkEnded(() => void engine.check());
  engine.onChange((view) => broadcast('engine:give-back-changed', view));
  handle('engine:give-back-view', () => engine.view());
  handle('engine:give-back-later', () => engine.later());
  handleResult('engine:give-back', async (_event, options) => {
    await engine.giveBack({ stopWork: options?.stopWork === true });
    return { success: true };
  });
}
