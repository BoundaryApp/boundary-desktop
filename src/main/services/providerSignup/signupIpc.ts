import { randomBytes } from 'node:crypto';
import { catalogEntry } from '../../../shared/providerCatalog';
import { checkSignupProfile } from '../../../shared/providerSignupProfile';
import { signupRecipe } from '../../../shared/providerSignupRecipe';
import type { StartSignupRunResult } from '../../../shared/types/providerSignup';
import { isFeatureFlagOn } from '../../featureFlags';
import { handle, handleResult } from '../../ipc';
import { createHermesChat } from '../assistant/hermes/hermesChatSessions';
import { getHostBridgeBrowserSettings } from '../hostBridge/hostBridgeStore';
import { getSignupRuns } from './signupRuns';

/**
 * Opens a chat for signing up to a catalog provider and records the run so its key capture can
 * bind. `profile` is what the person entered on the sheet; it is checked here as well.
 */
export async function startSignupRun(catalogId: unknown, profile?: unknown): Promise<StartSignupRunResult> {
  if (!isFeatureFlagOn('BOUNDARY_PROVIDER_SIGNUP')) return { success: false, error: 'Agent sign-up is off.' };
  const entry = typeof catalogId === 'string' ? catalogEntry(catalogId) : undefined;
  if (!entry) return { success: false, error: 'Unknown model source.' };
  const checked = checkSignupProfile(entry, profile);
  if ('error' in checked) return { success: false, error: checked.error };
  // With Boundary's agent browser off, the agent refused the sign-up in the first in-app run.
  if (!getHostBridgeBrowserSettings().enabled) {
    return {
      success: false,
      error: 'The sign-up runs in the agent browser. Turn it on in Settings → Agent browser, then try again.',
    };
  }

  const chat = await createHermesChat({ projectId: null });
  if (!chat.success || !chat.thread) return { success: false, error: chat.error ?? 'Could not start a chat.' };

  // Hermes sends no chat id with a tool call, so the agent reports under this id instead.
  const runId = randomBytes(16).toString('hex');
  getSignupRuns().record({
    runId,
    sessionId: chat.thread.id,
    catalogId: entry.id,
    startedAt: new Date().toISOString(),
  });
  return {
    success: true,
    threadId: chat.thread.id,
    prompt: signupRecipe(entry, runId, checked.profile),
  };
}

export function registerSignupHandlers(): void {
  handleResult('provider-signup:start', (_event, payload) => startSignupRun(payload?.catalogId, payload?.profile));
  // Listed whatever the flag says, so a run already recorded still shows.
  handle('provider-signup:runs', () => getSignupRuns().latest());
}
