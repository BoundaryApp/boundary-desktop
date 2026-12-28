/**
 * Start-up flows that bring the stack up and then apply the chosen model.
 */
import { createLifecycleSnapshot } from '../../../shared/assistantStackLifecycle';
import type { EnsureAssistantStackResult } from '../../../shared/types/assistantStack';
import { getLlmConnection } from '../onboarding/OpenAiOnboardingStore';
import { getAppSharedModel } from '../inference/appInferenceChoice';
import { isAssistantStackSetupComplete, markAssistantStackSetupComplete } from './AssistantStackStore';
import { persistDebugLog } from '../../persistDebugLog';
import { seedInstalledServices, setLifecycle } from './stackLifecycle';
import { buildAssistantStackStatus } from './stackCompose';
import { ensureAssistantStackRunning } from './stackStart';
import { applyLlmConnectionToHermes } from './hermesSettingsApply';

/** A shared model, a pool or a connected model the apply can write into Hermes. */
async function hasModelToApply(): Promise<boolean> {
  return Boolean(getAppSharedModel()) || Boolean(await getLlmConnection());
}

/**
 * Full setup-step path: ensure running, then sync LLM into Hermes. With no model connected
 * (the user chose **Set up later**), setup finishes without one: Hermes's bootstrap points it at
 * llm-proxy, which answers 503 until a model is connected in Inference and applied.
 */
export async function ensureAssistantStackAndApplyLlm(): Promise<EnsureAssistantStackResult> {
  const ensured = await ensureAssistantStackRunning();
  if (!ensured.success) {
    return ensured;
  }
  if (!(await hasModelToApply())) {
    persistDebugLog('assistant-stack', 'Setup finished with no model connected', {});
    markAssistantStackSetupComplete();
    return { success: true, status: buildAssistantStackStatus({ ready: true }) };
  }

  const applied = await applyLlmConnectionToHermes(undefined, { showProgress: true });
  if (!applied.success) {
    return {
      success: false,
      status: buildAssistantStackStatus({
        ready: ensured.status.ready,
        lastError: applied.error,
      }),
      error: applied.error,
    };
  }

  markAssistantStackSetupComplete();
  return {
    success: true,
    status: buildAssistantStackStatus({ ready: true }),
  };
}

/** On app launch after setup: bring stack back up and refresh LLM config. */
export async function ensureAssistantStackOnLaunch(): Promise<void> {
  if (!isAssistantStackSetupComplete()) {
    return;
  }
  if (!(await hasModelToApply())) {
    // Every provider was disconnected. The app still opens, and Settings can connect one.
    await ensureAssistantStackRunning();
    return;
  }
  // Emit starting immediately so the product UI can gate before compose begins.
  setLifecycle(
    createLifecycleSnapshot('starting', {
      message: 'Starting assistant services…',
      services: await seedInstalledServices({ state: 'pending', phase: 'waiting', statusText: 'Waiting…', progress: 0 }),
    })
  );
  await ensureAssistantStackAndApplyLlm();
}
