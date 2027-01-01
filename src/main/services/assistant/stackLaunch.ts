/**
 * Start-up flows that bring the stack up and then apply the chosen model.
 */
import { createLifecycleSnapshot } from '../../../shared/assistantStackLifecycle';
import type { EnsureAssistantStackResult } from '../../../shared/types/assistantStack';
import { getLlmConnection } from '../onboarding/OpenAiOnboardingStore';
import { getAppSharedModel } from '../inference/appInferenceChoice';
import { isAssistantStackSetupComplete, markAssistantStackSetupComplete } from './AssistantStackStore';
import { persistDebugLog } from '../../persistDebugLog';
import { errorName } from '../../../shared/utils/errorText';
import { seedInstalledServices, setLifecycle } from './stackLifecycle';
import { buildAssistantStackStatus } from './stackCompose';
import { ensureAssistantStackRunning } from './stackStart';
import { trackStackStart } from './stackStartActivity';
import { applyLlmConnectionToHermes } from './hermesSettingsApply';
import { withLineHeld } from './hermes/workloadScheduler';
import { resumeHeldSends } from './hermes/heldSends';

/** A shared model, a pool or a connected model the apply can write into Hermes. */
async function hasModelToApply(): Promise<boolean> {
  return Boolean(getAppSharedModel()) || Boolean(await getLlmConnection());
}

/** Sends what an earlier run left waiting. Not awaited: the start is done. */
function startHeldSends(): void {
  void resumeHeldSends().catch((error: unknown) => {
    persistDebugLog('assistant-stack', 'held sends not resumed', { error: errorName(error) });
  });
}

/** Starts that will apply the model: they send what is waiting themselves, after it. */
let applyingStarts = 0;

/**
 * **Start**, the starting screen's idle kick and a change of stack location: brings the stack up
 * without applying a model, then sends what was waiting on it. Each send checks its own model.
 */
export async function ensureAssistantStackRunningAndResume(): Promise<EnsureAssistantStackResult> {
  const result = await ensureAssistantStackRunning();
  if (result.success && applyingStarts === 0) startHeldSends();
  return result;
}

/**
 * Full setup-step path: ensure running, then sync LLM into Hermes. With no model connected
 * (the user chose **Set up later**), setup finishes without one: Hermes's bootstrap points it at
 * llm-proxy, which answers 503 until a model is connected in Inference and applied.
 */
export function ensureAssistantStackAndApplyLlm(): Promise<EnsureAssistantStackResult> {
  applyingStarts += 1;
  return trackStackStart(
    ensureAndApplyLlm().finally(() => {
      applyingStarts -= 1;
    })
  );
}

async function ensureAndApplyLlm(): Promise<EnsureAssistantStackResult> {
  const ensured = await ensureAssistantStackRunning();
  if (!ensured.success) {
    return ensured;
  }
  if (!(await hasModelToApply())) {
    persistDebugLog('assistant-stack', 'Setup finished with no model connected', {});
    markAssistantStackSetupComplete();
    startHeldSends();
    return { success: true, status: buildAssistantStackStatus({ ready: true }) };
  }

  const applied = await withLineHeld(async (hold) => {
    try {
      return await applyLlmConnectionToHermes(undefined, { showProgress: true, onRestart: hold.restarting });
    } finally {
      // Before the release, so what was waiting takes its place ahead of sends made since. Also
      // after a failed apply: each held send checks its model, and is kept if it can't go.
      startHeldSends();
    }
  });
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
    // A held send is refused for want of a model, and kept as an unsent message.
    if ((await ensureAssistantStackRunning()).success) startHeldSends();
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
