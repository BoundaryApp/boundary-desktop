import type { InferenceChainEntry } from '../../shared/types/inferenceChain';
import type { AppSwitchEvent, AppSwitchResult } from '../../shared/types/onboarding';
import { createIpcStore, useIpcStore } from '../lib/ipcStore';
import { takeInferenceStatus } from './inferenceStatus';
import { errorText } from '../../shared/utils/errorText';

// Set while Cancel is on its way to main: a stage already sent mustn't bring the target back.
let cancelling = false;

const NOT_HEARD: AppSwitchEvent = { appSwitch: null };

/**
 * The app default change running in main, if any. Main owns it and pushes each stage; a change
 * outlives the Inference screen, so coming back to Inference shows it still running.
 */
const store = createIpcStore<AppSwitchEvent>({
  initial: NOT_HEARD,
  start: (self) => {
    window.electronAPI.onboarding.onAppSwitch((event) => {
      if (!(cancelling && event.appSwitch?.phase === 'switching')) self.set(event);
    });
    // Not `followMain`: the read must also give way to a switch this window began or ended itself,
    // which no event announces. Any of those replaces the initial value.
    void window.electronAPI.onboarding
      .getAppSwitch()
      .then((event) => {
        if (self.get() === NOT_HEARD) self.set(event);
      })
      .catch((): void => undefined);
  },
});

export function useAppSwitch(): AppSwitchEvent {
  return useIpcStore(store);
}

/** Show the bar from the click, ahead of main's first stage. */
export function beginAppSwitch(target: InferenceChainEntry, previous: InferenceChainEntry | null): void {
  store.set({ appSwitch: { target, previous, phase: 'switching', stage: 'preparing' } });
}

export function endAppSwitch(): void {
  store.update((event) => ({ ...event, appSwitch: null }));
}

/** The screen goes back to the previous model now; main's events then follow the stack. */
export async function cancelAppSwitch(): Promise<void> {
  cancelling = true;
  store.update(({ appSwitch }) => {
    if (!appSwitch || appSwitch.stage === 'preparing') return { appSwitch: null };
    return {
      appSwitch: {
        ...appSwitch,
        phase: 'reverting',
        restartAgain: appSwitch.stage === 'restarting' || appSwitch.stage === 'starting',
      },
    };
  });
  try {
    await takeInferenceStatus(await window.electronAPI.onboarding.cancelAppSwitch());
  } finally {
    cancelling = false;
  }
}

/**
 * Change the app default with the switch bar showing from the click, and say how it went: an
 * error, cancelled, or saved, and whether the move waits for a running reply.
 */
export async function runAppSwitch(
  target: InferenceChainEntry,
  previous: InferenceChainEntry | null,
  change: () => Promise<AppSwitchResult>,
  fallbackError: string
): Promise<{ error: string | null; cancelled: boolean; deferred: boolean }> {
  beginAppSwitch(target, previous);
  try {
    const result = await change();
    await takeInferenceStatus(result);
    if (result.cancelled) return { error: null, cancelled: true, deferred: false };
    endAppSwitch();
    const done = { cancelled: false, deferred: false };
    if (!result.success) return { ...done, error: result.error ?? fallbackError };
    if (result.applyError) {
      return { ...done, error: `Saved, but the assistant didn’t switch: ${result.applyError} Your next message tries again.` };
    }
    return { ...done, error: null, deferred: Boolean(result.deferred) };
  } catch (err) {
    endAppSwitch();
    return { error: errorText(err, fallbackError), cancelled: false, deferred: false };
  }
}
