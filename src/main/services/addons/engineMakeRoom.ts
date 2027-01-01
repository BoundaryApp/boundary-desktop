import { persistDebugLog, serializeError } from '../../persistDebugLog';
import { requireStackCapability } from '../stackHost/capabilities';
import type { IpcResult } from '../../../shared/ipc/result';
import { APP_NAME } from '../../../shared/buildIdentity';

/**
 * Reservations of add-ons being installed that asked for room (ADR 0055 §3). They count towards
 * the engine's size, so the machine's next start grows it instead of shrinking it back to what is
 * installed. The installer releases its reservation when the install ends either way.
 */
const pending = new Map<string, { reserveMiB: number; floorMiB: number }>();

export function pendingReservationsMiB(): Record<string, number> {
  return Object.fromEntries([...pending].map(([id, { reserveMiB }]) => [id, reserveMiB]));
}

/**
 * The smallest engine an add-on being installed asked for: the fit check's size, which counts what
 * the stack uses now as well as what is turned on. 0 when none is pending.
 */
export function pendingEngineFloorMiB(): number {
  return Math.max(0, ...[...pending.values()].map(({ floorMiB }) => floorMiB));
}

export function releasePendingReservation(id: string): void {
  pending.delete(id);
}

export class MakeRoomCancelled extends Error {
  constructor() {
    super('Making room was cancelled before the engine stopped.');
  }
}

export interface MakeRoomDeps {
  /** True when the stack runs on Boundary's own Podman machine, the only engine Boundary sizes. */
  engineResizable(): Promise<boolean>;
  /** True while a chat reply, board task or coding job runs, which a restart would stop. */
  agentWorkRunning(): Promise<boolean>;
  /** True once the app is quitting, after which nothing may be started again. */
  quitting(): boolean;
  /** True while an engine is resolved. Never starts one to find out. */
  engineUp(): boolean;
  /** Puts the stack in its starting state with this message, so the start-up screen shows. */
  announce(message: string): void;
  /** Stops the stack's containers without the quit overlay. */
  stopStack(): Promise<void>;
  /** Stops the bundled machine. */
  stopMachine(): Promise<void>;
  /** Starts the machine (resizing it to the engine's size first) and the stack. */
  startStack(): Promise<IpcResult>;
}

/**
 * Restart the engine at a size that includes `reserveMiB` for `id` (ADR 0055 §3, §5). `signal`
 * cancels it until the stack starts stopping; after that the steps run to the end. When the
 * start fails, the reservation is dropped, the machine stopped (a running one is never shrunk) and
 * the stack started again at the old size, and the returned promise rejects with what happened.
 *
 * The page waits for agent work before it asks; this refuses when work started since, or when a Get
 * resumed at launch finds some. Once the app is quitting the promise never settles, so the Get's
 * journal keeps the step unfinished and the next launch resumes it.
 */
export async function makeRoomFor(
  id: string,
  name: string,
  reserveMiB: number,
  floorMiB: number,
  deps: MakeRoomDeps,
  signal?: AbortSignal
): Promise<void> {
  requireStackCapability('engineControl');
  if (!(await deps.engineResizable())) {
    throw new Error(`${name} needs more memory than the container engine has, and ${APP_NAME} can't resize this engine.`);
  }
  if (await deps.agentWorkRunning()) {
    throw new Error(`Agent work is running, and making room for ${name} would stop it. Try again when it finishes.`);
  }
  if (signal?.aborted) throw new MakeRoomCancelled();
  /** Quit stops the stack and the machine itself: a start after that would outlive the app. */
  const startStack = (): Promise<IpcResult> => (deps.quitting() ? new Promise<never>(() => undefined) : deps.startStack());
  pending.set(id, { reserveMiB, floorMiB });
  persistDebugLog('addons', 'making room', { id, reserveMiB, floorMiB });
  deps.announce(`Making room for ${name}…`);
  try {
    await deps.stopStack();
    await deps.stopMachine();
  } catch (error) {
    // Nothing was resized; bring back what was running.
    pending.delete(id);
    persistDebugLog('addons', 'making room failed while stopping', serializeError(error));
    await startStack();
    throw error;
  }
  const started = await startStack();
  if (started.success) return;
  pending.delete(id);
  persistDebugLog('addons', 'making room failed; starting at the old size', { error: started.error ?? null });
  let machineStopped = true;
  if (!deps.quitting()) {
    deps.announce('Starting the container engine at its old size…');
    try {
      // Stopping the stack would start an engine that isn't up.
      if (deps.engineUp()) await deps.stopStack();
    } catch (error) {
      persistDebugLog('addons', 'stop before the old size failed', serializeError(error));
    }
    try {
      await deps.stopMachine();
    } catch (error) {
      machineStopped = false;
      persistDebugLog('addons', 'machine stop before the old size failed', serializeError(error));
    }
  }
  const again = await startStack();
  const engineSize = machineStopped
    ? 'The engine is back at its old size.'
    : `The engine goes back to its old size the next time ${APP_NAME} opens.`;
  throw new Error(
    again.success
      ? `Couldn't give the container engine more memory, so ${name} wasn't installed. ${engineSize} ${started.error ?? ''}`.trim()
      : `Couldn't give the container engine more memory, and the assistant didn't start again. ${again.error ?? started.error ?? ''}`.trim()
  );
}
