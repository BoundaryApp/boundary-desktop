import { broadcast } from '../windows';
import { persistDebugLog } from '../../persistDebugLog';
import type { HostToolsState } from '../../../shared/types/hostBridge';
import { getExpectedHermesClients, isHostBridgeAgentStopped, setExpectedHermesClients } from './hostBridgeStore';
import { HOST_TOOLS_SETTLE_MS, HOST_TOOLS_WAKE_SETTLE_MS, hostToolsStateFor, nextExpectedClients } from './hostToolsState';

/**
 * Whether Hermes can use the host tools yet (ADR 0027), from the Hermes clients connected to the
 * running bridge. The chat shows the state while it isn't `connected`.
 */

let hostToolsState: HostToolsState = 'off';
/**
 * This launch of the bridge: when it came up, how many Hermes clients to wait for (from the last
 * launch), how many are connected now, and the most that have been at once. The state uses the
 * peak, so a client that re-initializes doesn't send the chat back to "waiting".
 */
let bridgeRun: {
  expected: number;
  clients: number;
  peak: number;
  settled: boolean;
  settleAt: number;
  settle: NodeJS.Timeout | null;
} | null = null;

/** What the chat sees while no bridge runs: `stopped` after Stop agent, so it points to the setting. */
export function idleHostToolsState(): HostToolsState {
  return isHostBridgeAgentStopped() ? 'stopped' : 'off';
}

export function setHostToolsState(next: HostToolsState): void {
  if (next === hostToolsState) return;
  hostToolsState = next;
  persistDebugLog('host-bridge', 'host tools state', { state: next });
  broadcast('host-bridge:tools-state', next);
}

function updateHermesClients(): void {
  if (!bridgeRun) return;
  const stored = getExpectedHermesClients();
  const next = nextExpectedClients(stored, bridgeRun.clients, bridgeRun.settled);
  if (next !== stored) setExpectedHermesClients(next);
  setHostToolsState(hostToolsStateFor(bridgeRun.peak, bridgeRun.expected, bridgeRun.settled));
}

function scheduleSettle(delayMs: number): void {
  if (!bridgeRun) return;
  const run = bridgeRun;
  if (run.settle) clearTimeout(run.settle);
  run.settleAt = Date.now() + delayMs;
  run.settle = setTimeout(() => {
    run.settled = true;
    updateHermesClients();
  }, delayMs);
  run.settle.unref?.();
}

/**
 * The stack accepted a wake for the bridge (ADR 0027), so stop waiting on Hermes's slow parked
 * retry: settle shortly unless already due sooner.
 */
export function hostBridgeWakeAccepted(): void {
  if (!bridgeRun || bridgeRun.settled) return;
  if (!bridgeRun.settle || bridgeRun.settleAt > Date.now() + HOST_TOOLS_WAKE_SETTLE_MS) {
    scheduleSettle(HOST_TOOLS_WAKE_SETTLE_MS);
  }
}

/** A bridge came up: start counting its Hermes clients. */
export function beginBridgeRun(): void {
  endBridgeRun();
  bridgeRun = {
    expected: getExpectedHermesClients(),
    clients: 0,
    peak: 0,
    settled: false,
    settleAt: 0,
    settle: null,
  };
  updateHermesClients();
}

export function endBridgeRun(): void {
  if (bridgeRun?.settle) clearTimeout(bridgeRun.settle);
  bridgeRun = null;
}

/** The running bridge reports how many Hermes clients it has. Ignored while no run is counted. */
export function noteHermesClients(count: number): void {
  if (!bridgeRun) return;
  bridgeRun.clients = count;
  bridgeRun.peak = Math.max(bridgeRun.peak, count);
  // The settle fallback runs from the first client: before that Hermes may still be starting.
  if (count > 0 && !bridgeRun.settle && !bridgeRun.settled) scheduleSettle(HOST_TOOLS_SETTLE_MS);
  persistDebugLog('host-bridge', 'hermes clients', { count, expected: bridgeRun.expected });
  updateHermesClients();
}

/** Hermes clients connected to the running bridge now; 0 while none runs. */
export function connectedHermesClients(): number {
  return bridgeRun?.clients ?? 0;
}

/** Whether Hermes can use the host tools now; the chat says so while it can't. */
export function getHostToolsState(): HostToolsState {
  // A launch with access stopped never starts a bridge, so nothing has set `stopped` yet. Record
  // it here, so turning access back on is a change the window that read it gets told about.
  if (hostToolsState === 'off') hostToolsState = idleHostToolsState();
  return hostToolsState;
}
