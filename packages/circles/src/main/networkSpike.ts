import path from 'node:path';
import { app, utilityProcess, type UtilityProcess } from 'electron';
import { NETWORK_ENTRY } from './networkEntry';
import type { MainToNetwork, NetworkSpikeMode, NetworkToMain } from './networkMessages';
import { HEX_KEY_PATTERN } from '../shared';
import { circlesHost } from './circlesHost';

/**
 * Phase 0 of the Circles plan: a debug-only way to run the network utilityProcess (ADR 0032 §1,
 * §9) in a packaged build. Nothing starts it unless `BOUNDARY_CIRCLES_SPIKE` is set at launch;
 * every report goes to the debug log under `circles-network`.
 */

const STOP_TIMEOUT_MS = 5_000;

let child: UtilityProcess | null = null;

/** `load`, `seed`, or the 64-character hex key of a Hypercore to replicate. Anything else is null. */
export function networkSpikeModeFrom(value: string | undefined): NetworkSpikeMode | null {
  const trimmed = value?.trim().toLowerCase();
  if (trimmed === 'load' || trimmed === 'seed') return { kind: trimmed };
  if (trimmed && HEX_KEY_PATTERN.test(trimmed)) return { kind: 'replicate', key: trimmed };
  return null;
}

function post(target: UtilityProcess, message: MainToNetwork): void {
  target.postMessage(message);
}

export function startCirclesNetworkSpike(): void {
  const setting = process.env.BOUNDARY_CIRCLES_SPIKE;
  if (!setting || child) return;
  const mode = networkSpikeModeFrom(setting);
  if (!mode) {
    circlesHost().persistDebugLog('circles-network', 'BOUNDARY_CIRCLES_SPIKE not understood', { value: setting });
    return;
  }

  const proc = utilityProcess.fork(NETWORK_ENTRY, [], { serviceName: `${circlesHost().appName} Circles Network` });
  child = proc;
  circlesHost().persistDebugLog('circles-network', 'forked', { mode: mode.kind, pid: proc.pid ?? null });

  proc.on('message', (message: NetworkToMain) => {
    switch (message.type) {
      case 'addons':
        circlesHost().persistDebugLog(
          'circles-network',
          message.missing.length === 0 ? 'all native addons loaded' : 'native addons missing',
          { loaded: message.loaded, missing: message.missing }
        );
        return;
      case 'start-failed':
        circlesHost().persistDebugLog('circles-network', 'start failed', { error: message.error, addons: message.addons });
        return;
      case 'log':
        circlesHost().persistDebugLog('circles-network', message.message, message.data ?? {});
        return;
      // The spike never sends `circles-start`, so Circles and shared-model answers don't come here.
      // The stack link process handles the stack-link messages; the spike ignores them.
      case 'stopped':
      case 'circles-ready':
      case 'circles-snapshot':
      case 'circles-reply':
      case 'shared-head':
      case 'shared-chunk':
      case 'shared-end':
      case 'share-usage':
      case 'service-usage':
      case 'circle-paired':
      case 'circle-removed':
      case 'member-left':
      case 'signal-received':
      case 'record-changed':
      case 'chat-update':
      case 'folder-changed':
      case 'diag':
      case 'stack-link-spike-done':
      case 'stack-link-closed':
      case 'stack-link-failed':
      case 'stack-link-opened':
      case 'stack-link-ready':
        return;
    }
  });
  proc.once('exit', (code) => {
    if (child === proc) child = null;
    circlesHost().persistDebugLog('circles-network', 'exited', { code });
  });

  post(proc, { type: 'start', storageDir: path.join(app.getPath('userData'), 'circles-spike'), mode });
}

/** Asks the process to close the swarm and store, and kills it if it hasn't exited in time. */
export async function stopCirclesNetworkSpike(): Promise<void> {
  const proc = child;
  if (!proc) return;
  child = null;
  await circlesHost().stopUtilityProcess(proc, () => post(proc, { type: 'stop' }), STOP_TIMEOUT_MS);
}
