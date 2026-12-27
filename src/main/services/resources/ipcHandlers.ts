import { handle, handleResult, sendEvent } from '../../ipc';
import type { WebContents } from 'electron';
import type { ComposeInventorySnapshot } from '../../../shared/types/composeInventory';
import type { HostResourceSnapshot } from '../../../shared/types/hostResources';
import { dockerService, type DockerComposeConfig } from '../dockerService';
import { mapComposeInventory, readComposeInventory } from './composeInventory';
import {
  createDefaultResourceProbes,
  sampleHostResources,
} from './HostResourceAttribution';

const inventoryListeners = new Map<
  number,
  {
    contents: WebContents;
    onUpdate: (configs: DockerComposeConfig[]) => void;
    onDisconnected: () => void;
    onDestroyed: () => void;
  }
>();

function push(contents: WebContents, snapshot: ComposeInventorySnapshot): void {
  if (!contents.isDestroyed()) sendEvent(contents, 'resources:compose-inventory', snapshot);
}

async function sendInventory(contents: WebContents): Promise<void> {
  if (contents.isDestroyed()) return;
  push(contents, await readComposeInventory());
}

function detachInventoryListener(id: number): void {
  const entry = inventoryListeners.get(id);
  if (!entry) return;
  dockerService.off('compose-configs-updated', entry.onUpdate);
  dockerService.off('disconnected', entry.onDisconnected);
  entry.contents.off('destroyed', entry.onDestroyed);
  inventoryListeners.delete(id);
  // The event stream and poll run only while a window is subscribed.
  if (inventoryListeners.size === 0) dockerService.stopWatching();
}

export function registerResourceHandlers(): void {
  const probes = createDefaultResourceProbes();
  // A sample runs docker stats and several subprocesses and can outlast the poll interval,
  // so overlapping requests share the sample already running instead of starting another.
  let snapshotInFlight: Promise<HostResourceSnapshot> | null = null;
  handle('resources:get-snapshot', () => {
    snapshotInFlight ??= sampleHostResources(probes).finally(() => {
      snapshotInFlight = null;
    });
    return snapshotInFlight;
  });

  // Subscribing sends the current inventory at once, so the screen needs no separate read.
  handleResult('resources:subscribe-compose-inventory', async (event) => {
    const contents = event.sender;
    const id = contents.id;
    detachInventoryListener(id);

    // An update carries the configs it read, so it is pushed as is rather than read again.
    const onUpdate = (configs: DockerComposeConfig[]) => {
      push(contents, { engineRunning: true, projects: mapComposeInventory(configs) });
    };
    const onDisconnected = () => {
      push(contents, { engineRunning: false, projects: [] });
    };
    const onDestroyed = () => {
      detachInventoryListener(id);
    };

    dockerService.on('compose-configs-updated', onUpdate);
    dockerService.on('disconnected', onDisconnected);
    contents.once('destroyed', onDestroyed);
    inventoryListeners.set(id, { contents, onUpdate, onDisconnected, onDestroyed });
    dockerService.startWatching();
    void sendInventory(contents);
    return { success: true };
  });

  handleResult('resources:unsubscribe-compose-inventory', async (event) => {
    detachInventoryListener(event.sender.id);
    return { success: true };
  });
}
