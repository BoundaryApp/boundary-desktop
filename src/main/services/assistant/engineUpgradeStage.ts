/**
 * Shows a container engine update as its own step of the start. The runtime resolve does the
 * update, at whatever point of the start first needs the engine, and every later step waits on it.
 */
import type { AssistantStackLifecycleStage } from '../../../shared/types/assistantStack';
import { getRuntimeProvisionStage, onRuntimeProvisionStage } from '../containerRuntime/provisionProgress';
import {
  beginStartRun,
  emitStage,
  getAssistantStackLifecycle,
  isFirstRunStart,
  onAssistantStackLifecycle,
} from './stackLifecycle';

/** Returns the unsubscribe. */
export function followEngineUpgradeStage(): () => void {
  /** The stage the update interrupted, while it shows. */
  let interrupted: AssistantStackLifecycleStage | null = null;

  function sync(): void {
    const { phase, stage = 'provision' } = getAssistantStackLifecycle();
    const upgrading = getRuntimeProvisionStage()?.stage === 'upgrade';
    if (phase !== 'starting') {
      interrupted = null;
      return;
    }
    if (upgrading && stage !== 'engineUpgrade') {
      interrupted = stage;
      emitStage('engineUpgrade', 'Updating the container engine…');
    } else if (!upgrading && stage === 'engineUpgrade') {
      const next = interrupted ?? 'provision';
      interrupted = null;
      // A new timer, so the update doesn't count in what later starts are expected to take.
      beginStartRun(isFirstRunStart());
      emitStage(next, 'Preparing assistant stack…');
    }
  }

  const stops = [onRuntimeProvisionStage(sync), onAssistantStackLifecycle(sync)];
  return () => stops.forEach((stop) => stop());
}
