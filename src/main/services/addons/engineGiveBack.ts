import { APP_NAME } from '../../../shared/buildIdentity';
import { giveBackMiB, wholeGB, type GiveBackView } from '../../../shared/engineGiveBack';
import type { IpcResult } from '../../../shared/ipc/result';
import { errorText } from '../../../shared/utils/errorText';
import { createSerialQueue } from '../../../shared/utils/serialQueue';
import { persistDebugLog, serializeError } from '../../persistDebugLog';
import { countedReservations, holdEngineFloor, recordCountedReservations } from '../containerRuntime/engineSizeRecord';

export interface GiveBackDeps {
  /**
   * True while the resolved engine is Boundary's own Podman machine and Boundary manages the stack.
   * Never resolves or starts an engine to find out.
   */
  sizesEngine(): boolean;
  /** Memory reserved by what is turned on, by add-on. */
  reservations(): Promise<Record<string, number>>;
  /** The machine's size, or null when it can't be read. */
  engineMiB(): Promise<number | null>;
  hostMiB(): number;
  /** True while a chat reply, board task or coding job runs, which a restart would stop. */
  agentWorkRunning(): Promise<boolean>;
  /** Whether the agent stack answers. */
  stackAnswers(): Promise<boolean>;
  /** Runs `work` under the add-on lock, or rejects while it is held. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  quitting(): boolean;
  /** Puts up the start-up screen with this message. */
  announce(message: string): void;
  stopStack(): Promise<void>;
  /** Stops the machine and forgets the resolved runtime, so the next start sizes the machine again. */
  stopMachine(): Promise<void>;
  startStack(): Promise<IpcResult>;
}

export interface EngineGiveBack {
  view(): GiveBackView;
  onChange(cb: (view: GiveBackView) => void): () => void;
  /** Looks for something that was turned off since the last look. Call it when add-on work ends. */
  check(): Promise<void>;
  /** Closes the card. The next launch gives the memory back. */
  later(): void;
  /**
   * Restarts the engine and the stack at the smaller size (ADR 0055 §4). Rejects, with nothing
   * stopped, when it can't begin; `stopWork` lets it begin while agent work runs. What goes wrong
   * after that shows in `view`, since the start-up screen has replaced the card by then.
   */
  giveBack(options: { stopWork: boolean }): Promise<void>;
}

const FAILED = 'Couldn’t give the memory back.';

export function createEngineGiveBack(deps: GiveBackDeps): EngineGiveBack {
  let view: GiveBackView = null;
  const listeners = new Set<(view: GiveBackView) => void>();
  const oneAtATime = createSerialQueue();

  const show = (next: GiveBackView): void => {
    if (JSON.stringify(next) === JSON.stringify(view)) return;
    view = next;
    for (const cb of listeners) cb(next);
  };

  async function look(): Promise<void> {
    const before = countedReservations();
    if (!before) return;
    if (!deps.sizesEngine()) return show(null);
    const reserved = await deps.reservations();
    const turnedOff = before.filter((id) => !(id in reserved));
    if (turnedOff.length === 0 && view?.kind !== 'offer') return recordCountedReservations(Object.keys(reserved));
    const engineMiB = await deps.engineMiB();
    // Left uncounted, so the next look finds the same change.
    if (engineMiB === null) return;
    recordCountedReservations(Object.keys(reserved));
    const mib = giveBackMiB(engineMiB, deps.hostMiB(), reserved);
    persistDebugLog('addons', 'engine size after add-on work', { turnedOff, reserved, engineMiB, giveBackMiB: mib });
    // A problem stays up until it is closed or something newer replaces it.
    if (mib > 0) show({ kind: 'offer', mib });
    else if (view?.kind === 'offer') show(null);
  }

  /** After the smaller start failed: the machine and stack at `oldMiB`, held there until quit. */
  async function backToOldSize(oldMiB: number, cause: string): Promise<void> {
    holdEngineFloor(oldMiB);
    deps.announce('Starting the container engine at its old size…');
    // Stopping the stack would start an engine that isn't up.
    if (deps.sizesEngine()) {
      await deps.stopStack().catch((error: unknown) => persistDebugLog('addons', 'stop before the old size failed', serializeError(error)));
    }
    // A start on the runtime already resolved wouldn't resize the machine.
    await deps.stopMachine().catch((error: unknown) => persistDebugLog('addons', 'machine stop before the old size failed', serializeError(error)));
    if (deps.quitting()) return;
    const again = await deps.startStack();
    show({
      kind: 'problem',
      message: again.success
        ? `${FAILED} The engine is at its old size of ${wholeGB(oldMiB)}. ${APP_NAME} tries again the next time it opens. ${cause}`.trim()
        : `${FAILED} The assistant didn’t start again. ${again.error ?? cause}`.trim(),
    });
  }

  async function restartSmaller(oldMiB: number): Promise<void> {
    show(null);
    holdEngineFloor(0);
    deps.announce('Giving memory back to your computer…');
    try {
      await deps.stopStack();
      await deps.stopMachine();
    } catch (error) {
      persistDebugLog('addons', 'giving memory back failed while stopping', serializeError(error));
      if (deps.quitting()) return;
      await deps.startStack();
      show({ kind: 'problem', message: `${FAILED} ${errorText(error)}` });
      return;
    }
    // Quit stops the stack and the machine itself: a start after that would outlive the app.
    if (deps.quitting()) return;
    const started = await deps.startStack();
    if (!started.success) {
      persistDebugLog('addons', 'start at the smaller engine size failed', { error: started.error ?? null });
      // The stack fits and answers; what failed is a later step, which the start-up screen shows.
      if (deps.quitting() || (await deps.stackAnswers())) return;
      await backToOldSize(oldMiB, started.error ?? '');
      return;
    }
    const [engineMiB, reserved] = await Promise.all([deps.engineMiB(), deps.reservations()]);
    persistDebugLog('addons', 'memory given back', { oldMiB, engineMiB });
    if (engineMiB !== null && giveBackMiB(engineMiB, deps.hostMiB(), reserved) > 0) {
      show({ kind: 'problem', message: `${FAILED} The engine shrinks the next time ${APP_NAME} opens.` });
    }
  }

  return {
    view: () => view,
    onChange: (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    check: () =>
      oneAtATime(look).catch((error: unknown) => {
        persistDebugLog('addons', 'engine size check failed', serializeError(error));
      }),
    later: () => show(null),
    giveBack: ({ stopWork }) =>
      deps.exclusive(async () => {
        if (view?.kind !== 'offer' || !deps.sizesEngine()) throw new Error('There is no memory to give back.');
        if (!stopWork && (await deps.agentWorkRunning())) {
          throw new Error('Agent work is running. Try again when it finishes.');
        }
        const oldMiB = await deps.engineMiB();
        if (oldMiB === null) throw new Error('The container engine’s size couldn’t be read.');
        await restartSmaller(oldMiB);
      }),
  };
}
