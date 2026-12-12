import type { AssistantStackLifecyclePhase } from '../../../shared/types/assistantStack';
import { parseStackHostLocation, type StackHostLocation } from '../../../shared/types/stackHostLocation';
import type { StackLocationSwitchResult } from '../../../shared/types/stackLocation';
import { persistDebugLog } from '../../persistDebugLog';
import { errorText } from '../../../shared/utils/errorText';
import type { IpcResult } from '../../../shared/ipc/result';

export interface StackLocationSwitchDeps {
  /** The stored location; null when it doesn't parse, which counts as remote. */
  current(): StackHostLocation | null;
  lifecyclePhase(): AssistantStackLifecyclePhase;
  /** Stops this computer's stack without the quit overlay (`stopAssistantStack({ quiet: true })`). */
  stopLocalStack(): Promise<IpcResult>;
  /** Stops the bundled engine if this process started it; system Docker is never stopped. */
  stopEngine(): Promise<unknown>;
  store(location: StackHostLocation): void;
  closeHost(): Promise<void>;
  /** Starts the stack where the stored location now says, without waiting. */
  startFlow(): void;
  /** Reloads every window, so chats, agents, add-ons and capabilities read the new stack. */
  reloadWindows(): void;
  /** `BOUNDARY_ASSISTANT_ROOT` names the stack folder, which overrides any stored location. */
  fixedByEnv(): boolean;
  /** An install or upgrade on another computer is running. */
  installRunning(): boolean;
}

/** Phases in which nothing of the local stack runs, so there is nothing to stop. */
const NOTHING_RUNNING: AssistantStackLifecyclePhase[] = ['error', 'idle', 'stopped'];

let switching = false;

/**
 * **Switch** on the location page (remote stack plan, phase 5). Leaving this computer stops its
 * stack and the bundled engine first, and stores nothing if either stop fails (a failed engine
 * stop starts the local stack again); between two
 * remote hosts nothing here stops. Then it stores the location, closes any open host, starts the
 * stack through the normal start flow (which connects to a remote one) and reloads the windows.
 * A start that fails after this shows on the start-up screen, and the location stays stored.
 */
export async function switchStackLocation(
  target: StackHostLocation,
  deps: StackLocationSwitchDeps
): Promise<StackLocationSwitchResult> {
  // The target comes from the renderer; store only what a later start can read back.
  const parsed = parseStackHostLocation(target);
  if ('error' in parsed) return { success: false, error: parsed.error };
  target = parsed.location;
  if (deps.fixedByEnv()) {
    return { success: false, error: 'BOUNDARY_ASSISTANT_ROOT names the stack folder, so the location can’t change here.' };
  }
  if (deps.installRunning()) return { success: false, error: 'An install is running. Switch when it finishes.' };
  // A start in flight would carry on for the old location after the new one is stored.
  const phase = deps.lifecyclePhase();
  if (phase === 'starting' || phase === 'stopping') {
    return { success: false, error: `The agent stack is ${phase}. Switch when it has finished.` };
  }
  if (target.kind === 'ssh' && !target.hostKeyFingerprint) {
    return { success: false, error: `${target.host}'s host key hasn't been confirmed. Check the connection first.` };
  }
  if (switching) return { success: false, error: 'A switch is already under way.' };
  switching = true;
  const current = deps.current();
  const from = current?.kind ?? 'invalid';
  try {
    if (current?.kind === 'local' && target.kind === 'ssh') {
      // A start that failed, or never ran, left nothing to stop; the engine may still be up.
      let stackStopped = false;
      if (!NOTHING_RUNNING.includes(deps.lifecyclePhase())) {
        const stopped = await deps.stopLocalStack();
        stackStopped = stopped.success;
        if (!stopped.success) {
          persistDebugLog('stack-location', 'switch', { from, to: target.kind, result: 'stack_stop_failed' });
          return { success: false, error: `Couldn't stop the agent stack on this computer: ${stopped.error ?? 'it did not stop'}` };
        }
      }
      try {
        await deps.stopEngine();
      } catch (error) {
        persistDebugLog('stack-location', 'switch', { from, to: target.kind, result: 'engine_stop_failed' });
        // The quiet stop left the lifecycle at ready; start this computer's stack again so it is.
        if (stackStopped) deps.startFlow();
        const message = errorText(error);
        return { success: false, error: `Couldn't stop the container engine on this computer: ${message}` };
      }
    }
    deps.store(target);
    await deps.closeHost();
    persistDebugLog('stack-location', 'switch', { from, to: target.kind, result: 'stored' });
    deps.startFlow();
    deps.reloadWindows();
    return { success: true };
  } finally {
    switching = false;
  }
}
