/**
 * Stopping the stack and restarting Hermes.
 */
import { APP_NAME } from '../../../shared/buildIdentity';
import { ASSISTANT_STACK_DOWN_TIMEOUT_MS } from '../../../shared/assistantStackConstants';
import { boundaryComposeProfileArgs } from '../addons/addonComposeState';
import { createLifecycleSnapshot } from '../../../shared/assistantStackLifecycle';
import type { AssistantStackLifecycleSnapshot, StopAssistantStackResult } from '../../../shared/types/assistantStack';
import { isLocalAssistantStackMode, localStackStopSkippedMessage } from './localStackMode';
import { tryResolveAssistantRoot } from './resolveAssistantRoot';
import { stopKeepingLlmProxyUpstream } from './llmProxyKeyKeeper';
import { persistDebugLog } from '../../persistDebugLog';
import { errorText } from '../../../shared/utils/errorText';
import {
  emitProgress,
  getAssistantStackLifecycle,
  markAllServicesDone,
  seedServiceProgress,
  setLifecycle,
} from './stackLifecycle';
import { runBoundaryCompose, runBoundaryComposeWithProgress } from './stackCompose';

/**
 * Stop the stack's containers. `quiet` leaves the lifecycle as it is, for a stop the stack
 * starts again from (making room, ADR 0055 §3): 'stopping' and 'stopped' put up the quit overlay.
 */
export async function stopAssistantStack(
  options: { quiet?: boolean } = {}
): Promise<StopAssistantStackResult> {
  const lifecycle = (snapshot: AssistantStackLifecycleSnapshot) => {
    if (!options.quiet) setLifecycle(snapshot);
  };
  try {
    if (isLocalAssistantStackMode()) {
      // Leave the lifecycle as it is: 'stopping'/'stopped' put up the quit overlay.
      persistDebugLog('assistant-stack', localStackStopSkippedMessage());
      return { success: true };
    }

    const { root } = tryResolveAssistantRoot();
    if (!root) {
      lifecycle(
        createLifecycleSnapshot('stopped', {
          message: 'Assistant root not found; nothing to stop.',
          services: markAllServicesDone(await seedServiceProgress(), 'stopped'),
        })
      );
      return { success: true };
    }
    emitProgress(`Stopping ${APP_NAME} assistant stack…`);
    stopKeepingLlmProxyUpstream();
    lifecycle(
      createLifecycleSnapshot('stopping', {
        message: `Stopping ${APP_NAME} assistant stack…`,
        services: await seedServiceProgress({ state: 'working', phase: 'stopping', statusText: 'Stopping…', progress: 0.2 }),
      })
    );

    // `stop`, not `down`: the next launch's `up` restarts these containers, where Hermes's
    // start-up patches are already applied, and the named volumes (the uv cache) survive. `up`
    // recreates a container whose config changed, and an upgrade removes them all.
    await runBoundaryComposeWithProgress(
      [...(await boundaryComposeProfileArgs()), 'stop', '--timeout', '10'],
      { timeout: ASSISTANT_STACK_DOWN_TIMEOUT_MS }
    );

    lifecycle(
      createLifecycleSnapshot('stopped', {
        message: 'Assistant stack stopped.',
        services: markAllServicesDone(
          getAssistantStackLifecycle().services.length
            ? getAssistantStackLifecycle().services
            : await seedServiceProgress(),
          'stopped'
        ),
      })
    );
    return { success: true };
  } catch (error) {
    const message = errorText(error);
    lifecycle(
      createLifecycleSnapshot('error', {
        message,
        error: message,
        services: getAssistantStackLifecycle().services,
      })
    );
    return {
      success: false,
      error: message,
    };
  }
}

export async function restartHermesService(): Promise<void> {
  await runBoundaryCompose(['restart', 'hermes'], { timeout: 120_000 });
}
