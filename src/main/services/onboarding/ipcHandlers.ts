import { PROVIDER_CATALOG, catalogEntryForSlot, confidentialMarker, type ConfidentialMarker } from '../../../shared/providerCatalog';
import { handle, handleResult } from '../../ipc';
import { persistDebugLog } from '../../persistDebugLog';
import {
  classifyInferenceSlot,
  clearLlmSlot,
  forgetSavedOpenRouterKey,
  getOpenAiOnboardingStatus,
  getSlotConnectionMaterial,
  getStoredLlmConnectionMaterial,
  reconnectSavedOpenRouterKey,
  saveLlmConnection,
  saveLocalLlmEndpoint,
  saveOAuthCredentials,
  storedMaterialFor,
  updateLlmModel,
} from './OpenAiOnboardingStore';
import {
  getAppDefaultSlot,
  setAppDefault,
  setAppFallbacks,
  setAppSharedModel,
} from '../inference/appInferenceChoice';
import { applyAppDefaultToHermes, cancelAppSwitch, currentAppSwitch, switchAppInference } from './appInferenceSwitch';
import { describeAppStack } from '../inference/inferenceChainService';
import { probeSlotHealth } from './probeSlotHealth';
import {
  clearSessionInferenceForProvider,
  retargetSessionInferenceModel,
} from '../assistant/hermes/hermesAgentStore';
import {
  clearProjectInferenceForProvider,
  retargetProjectInferenceModel,
} from '../assistant/hermes/hermesProjects';
import { isVisibleChatProvider } from '../../../shared/inferenceDisplay';
import { isCatalogSlot, isStoredSlotId } from '../../../shared/inferenceSlots';
import { listEndpointModels } from './ModelListingService';
import { sendOnboardingTestMessage } from './OnboardingOpenAiClient';
import { cancelActiveOAuthPkceFlow, startOAuthPkceFlow } from './oauth/OAuthPkceFlowService';
import { listOAuthProviders } from './oauth/registry';
import { dummyApiKeyForLocalLlm, discoverLocalLlms } from './LocalLlmDiscovery';
import { hasLoadedLocalLlmModel, preferredLocalLlmModelId } from '../../../shared/localLlm';
import { verifyChatCompletionEndpoint } from './endpointVerification';
import type {
  AdoptLocalLlmInput,
  AdoptLocalLlmResult,
  CancelOAuthPkceResult,
  ListEndpointModelsInput,
  ListEndpointModelsResult,
  InferenceSlotId,
  ListConfiguredEndpointModelsInput,
  ListOAuthProvidersResult,
  ProbeSlotHealthInput,
  ProbeSlotHealthResult,
  SaveLlmConnectionInput,
  SaveLlmConnectionResult,
  SetAppDefaultInput,
  SetAppFallbacksInput,
  SetAppSharedModelInput,
  SetAppSharedModelResult,
  SetAppDefaultResult,
  StartOAuthPkceInput,
  StartOAuthPkceResult,
  SendLlmTestMessageInput,
  SendLlmTestMessageResult,
  UpdateLlmModelInput,
  UpdateLlmModelResult,
  ClearLlmSlotInput,
  InferenceStatusResult,
} from '../../../shared/types/onboarding';
import { errorText } from '../../../shared/utils/errorText';

let registered = false;

const UNKNOWN_SLOT = { success: false, error: 'Unknown model source.' } as const;

/**
 * Whether a renderer-sent slot names a stored slot. A `provider:` id passes only while the catalog
 * lists it (ADR 0074 §3). With `optional`, an absent slot passes and the handler picks one.
 */
function slotAccepted(slot: unknown, optional = false): boolean {
  return (optional && slot == null) || isStoredSlotId(slot);
}

/** Logs where an adoption failed. The endpoint, the model and the error text, which can quote them, stay out. */
function logAdoptFailure(
  stage: 'discovery' | 'verification' | 'save',
  detail: { httpStatus?: number; encryptionAvailable?: boolean } = {}
): void {
  persistDebugLog('onboarding', 'local model not adopted', { stage, ...detail });
}

async function adoptLocalLlm(input: AdoptLocalLlmInput): Promise<AdoptLocalLlmResult> {
  const discovery = await discoverLocalLlms();
  const endpoint = discovery.endpoints.find((item) => item.runtime === input.runtime);
  if (!endpoint) {
    logAdoptFailure('discovery');
    const name = input.runtime === 'ollama' ? 'Ollama' : 'LM Studio';
    return { success: false, error: `${name} is no longer reachable.` };
  }

  const modelId = input.modelId ?? preferredLocalLlmModelId(endpoint);
  if (!input.modelId && !hasLoadedLocalLlmModel(endpoint)) {
    logAdoptFailure('discovery');
    return { success: false, error: 'No model is loaded on this local server yet.' };
  }
  if (!modelId) {
    logAdoptFailure('discovery');
    return { success: false, error: 'No model is loaded on this local server yet.' };
  }

  const dummyKey = dummyApiKeyForLocalLlm(input.runtime);
  const verification = await verifyChatCompletionEndpoint({
    baseUrl: input.endpointUrl,
    apiKey: dummyKey,
    modelId,
    provider: input.runtime,
  });
  if (!verification.ok) {
    logAdoptFailure('verification', { httpStatus: verification.httpStatus });
    return {
      success: false,
      error: verification.error ?? 'The selected endpoint did not return a valid chat response.',
    };
  }

  const result = await saveLocalLlmEndpoint({
    runtime: input.runtime,
    endpointUrl: input.endpointUrl,
    modelId,
  });
  if (!result.success) {
    logAdoptFailure('save', { encryptionAvailable: result.status?.encryptionAvailable });
  }
  return applyIfDefaultSlot(result, 'local');
}

function resolveSaveSlot(input: SaveLlmConnectionInput): InferenceSlotId {
  return (
    input.slot ??
    classifyInferenceSlot({
      provider: input.provider,
      capabilities: input.capabilities,
      endpointUrl: input.endpointUrl,
    })
  );
}

/** `result` with Hermes moved to the app default when `writtenSlot` is it, or marked deferred. */
async function applyIfDefaultSlot<T extends InferenceStatusResult>(
  result: T,
  writtenSlot: InferenceSlotId
): Promise<T & { deferred?: true }> {
  if (!result.success || writtenSlot !== getAppDefaultSlot()) return result;
  return { ...result, ...(await applyAppDefaultToHermes()) };
}

/**
 * The save behind the `onboarding:save-llm-connection` IPC: a catalog slot is saved without a test
 * chat and is made the default only when `makeDefault` asks for it.
 */
export async function saveLlmConnectionChecked(
  input: SaveLlmConnectionInput
): Promise<SaveLlmConnectionResult> {
  if (!slotAccepted(input.slot, true)) return UNKNOWN_SLOT;
  const slot = resolveSaveSlot(input);
  // A stored key is only sent to the URL it was saved with, and never to another slot's endpoint.
  const stored = await storedMaterialFor({ slot, endpointUrl: input.endpointUrl });
  const apiKey = input.apiKey?.trim() || stored?.apiKey;
  const authScheme = input.authScheme ?? stored?.authScheme;
  // A catalog slot is saved without a test chat: a key the provider refuses (401) or an account
  // without credits (402) is kept, and the card's probe after the save reports the slot's health.
  if (!isCatalogSlot(slot)) {
    const verification = await verifyChatCompletionEndpoint({
      baseUrl: input.endpointUrl,
      apiKey,
      modelId: input.modelId,
      provider: input.provider,
      authScheme,
      extraHeaders: stored?.extraHeaders,
    });
    if (!verification.ok) {
      return {
        success: false,
        error: verification.error ?? 'The selected endpoint did not return a valid chat response.',
        status: await getOpenAiOnboardingStatus(),
      };
    }
  }

  const result = await saveLlmConnection({
    ...input,
    slot,
    apiKey,
    authScheme,
    extraHeaders: input.extraHeaders ?? stored?.extraHeaders,
    // An unchecked catalog key never becomes the default unless the caller asks for it.
    makeDefault: isCatalogSlot(slot) ? (input.makeDefault ?? false) : input.makeDefault,
  });
  return applyIfDefaultSlot(result, slot);
}

async function updateLlmModelHandler(input: UpdateLlmModelInput): Promise<UpdateLlmModelResult> {
  if (!slotAccepted(input.slot, true)) return UNKNOWN_SLOT;
  const slot = input.slot ?? getAppDefaultSlot();
  const status = await getOpenAiOnboardingStatus();
  const slotStatus = slot ? status.slots[slot] : undefined;
  if (!slot || !slotStatus?.configured || !slotStatus.endpointUrl) {
    return {
      success: false,
      error: 'No LLM connection is configured.',
      status,
    };
  }

  const stored = await storedMaterialFor({ slot, endpointUrl: slotStatus.endpointUrl });
  const verified = await verifyChatCompletionEndpoint({
    baseUrl: slotStatus.endpointUrl,
    apiKey: stored?.apiKey,
    modelId: input.modelId,
    provider: slotStatus.provider,
    authScheme: slotStatus.authScheme,
    extraHeaders: stored?.extraHeaders,
  });
  if (!verified.ok) {
    return {
      success: false,
      error: verified.error ?? 'The selected model did not return a valid chat response.',
      status,
    };
  }

  const result = await updateLlmModel(input.modelId, slot);
  if (result.success) {
    if (isVisibleChatProvider(slot)) {
      const modelId = input.modelId.trim();
      retargetSessionInferenceModel(slot, modelId);
      retargetProjectInferenceModel(slot, modelId);
    }
  }
  return applyIfDefaultSlot(result, slot);
}

/**
 * The catalog entry's `confidentialMarker` for a slot, or else for the catalog entry whose base URL
 * is `baseUrl`, so every route to a catalog provider's model list hides its confidential models.
 */
function hideFlaggedFor(slot: unknown, baseUrl: string | undefined): ConfidentialMarker | undefined {
  const entry =
    catalogEntryForSlot(slot) ??
    PROVIDER_CATALOG.find((e) => baseUrl !== undefined && e.connection.baseUrl === baseUrl.replace(/\/+$/, ''));
  return confidentialMarker(entry);
}

async function listConfiguredEndpointModels(
  input?: ListConfiguredEndpointModelsInput
): Promise<ListEndpointModelsResult> {
  if (!slotAccepted(input?.slot, true)) return { ...UNKNOWN_SLOT, models: [] };
  const slot = input?.slot ?? getAppDefaultSlot();
  const connection = slot ? await getSlotConnectionMaterial(slot) : await getStoredLlmConnectionMaterial();
  if (!connection) {
    return { success: false, models: [], error: 'No LLM connection is configured.' };
  }

  return listEndpointModels({
    baseUrl: connection.endpointUrl,
    apiKey: connection.apiKey,
    authScheme: connection.authScheme,
    provider: connection.provider,
    extraHeaders: connection.extraHeaders,
    hideFlagged: hideFlaggedFor(slot, connection.endpointUrl),
  });
}

async function setAppDefaultHandler(input: SetAppDefaultInput): Promise<SetAppDefaultResult> {
  if (!slotAccepted(input.slot)) return UNKNOWN_SLOT;
  const modelId = typeof input.modelId === 'string' ? input.modelId : undefined;
  return switchAppInference({ slot: input.slot, ...(modelId?.trim() ? { modelId: modelId.trim() } : {}) }, () =>
    setAppDefault(input.slot, modelId)
  );
}

async function setAppSharedModelHandler(input: SetAppSharedModelInput): Promise<SetAppSharedModelResult> {
  return switchAppInference(input.entry, async () => {
    const { sharedModelCantServe } = await import('../inference/inferenceChainService');
    const refusal = await sharedModelCantServe(input.entry);
    if (refusal) return { success: false, error: refusal, status: await getOpenAiOnboardingStatus() };
    return setAppSharedModel(input.entry);
  });
}

async function clearSlotHandler(input: ClearLlmSlotInput): Promise<SaveLlmConnectionResult> {
  if (!slotAccepted(input.slot)) return UNKNOWN_SLOT;
  // Hermes only needs the new connection when the cleared slot was the app default.
  const wasDefault = getAppDefaultSlot() === input.slot;
  const result = await clearLlmSlot(input.slot);
  if (result.success) {
    if (isVisibleChatProvider(input.slot)) {
      clearSessionInferenceForProvider(input.slot);
      clearProjectInferenceForProvider(input.slot);
    }
    const nextDefault = getAppDefaultSlot();
    if (wasDefault && nextDefault) return applyIfDefaultSlot(result, nextDefault);
  }
  return result;
}

async function reconnectSavedKeyHandler(): Promise<SaveLlmConnectionResult> {
  return applyIfDefaultSlot(await reconnectSavedOpenRouterKey(), 'openrouter');
}

async function probeSlotHealthHandler(input: ProbeSlotHealthInput): Promise<ProbeSlotHealthResult> {
  if (!slotAccepted(input.slot)) return { ...UNKNOWN_SLOT, health: 'unknown' };
  return probeSlotHealth(input.slot);
}

export function registerOnboardingHandlers(): void {
  if (registered) return;
  registered = true;

  handle('onboarding:get-status', async () => getOpenAiOnboardingStatus());
  handle('onboarding:get-app-switch', async () => currentAppSwitch());
  handleResult('onboarding:cancel-app-switch', async () => cancelAppSwitch());

  handleResult('onboarding:discover-local-llms', async () => discoverLocalLlms());

  handleResult('onboarding:adopt-local-llm', async (_event, input: AdoptLocalLlmInput) =>
    adoptLocalLlm(input)
  );

  handleResult('onboarding:clear-llm-slot', async (_event, input: ClearLlmSlotInput) =>
    clearSlotHandler(input)
  );

  handleResult('onboarding:reconnect-saved-openrouter-key', async () => reconnectSavedKeyHandler());

  handleResult('onboarding:forget-saved-openrouter-key', async () => forgetSavedOpenRouterKey());

  handleResult('onboarding:set-app-default', async (_event, input: SetAppDefaultInput) =>
    setAppDefaultHandler(input)
  );

  handleResult('onboarding:set-app-shared-model', async (_event, input: SetAppSharedModelInput) =>
    setAppSharedModelHandler(input)
  );

  // Saving fallbacks applies nothing: the next send plans the chain (ADR 0033 §9).
  handleResult('onboarding:set-app-fallbacks', async (_event, input: SetAppFallbacksInput) =>
    setAppFallbacks(input.fallbacks)
  );
  handle('inference:describe-app-stack', () => describeAppStack());

  handleResult('onboarding:probe-slot-health', async (_event, input: ProbeSlotHealthInput) =>
    probeSlotHealthHandler(input)
  );

  handleResult('onboarding:list-oauth-providers', async (): Promise<ListOAuthProvidersResult> => {
    try {
      const providers = listOAuthProviders().map((provider) => ({
        id: provider.id,
        displayName: provider.displayName,
        description: provider.description,
      }));
      return { success: true, providers };
    } catch (error) {
      return {
        success: false,
        providers: [],
        error: errorText(error),
      };
    }
  });

  handleResult(
    'onboarding:start-oauth-pkce',
    async (_event, input: StartOAuthPkceInput): Promise<StartOAuthPkceResult> => {
      const credentials = await startOAuthPkceFlow(input.providerId);
      const persisted = await saveOAuthCredentials({
        providerId: credentials.providerId,
        providerDisplayName: credentials.providerDisplayName,
        endpointUrl: credentials.endpointUrl,
        apiKey: credentials.apiKey,
        authScheme: credentials.authScheme,
        capabilities: credentials.capabilities,
        extraHeaders: credentials.extraHeaders,
      });
      if (!persisted.success) {
        return {
          success: false,
          error: persisted.error ?? 'Unable to store OAuth credentials securely.',
        };
      }
      // Key is already encrypted on disk; do not send it back to the renderer.
      return {
        success: true,
        credentials: {
          providerId: credentials.providerId,
          providerDisplayName: credentials.providerDisplayName,
          endpointUrl: credentials.endpointUrl,
          authScheme: credentials.authScheme,
          capabilities: credentials.capabilities,
          extraHeaders: credentials.extraHeaders,
        },
      };
    }
  );

  handleResult('onboarding:cancel-oauth-pkce', async (): Promise<CancelOAuthPkceResult> => {
    cancelActiveOAuthPkceFlow();
    return { success: true };
  });

  handleResult(
    'onboarding:list-endpoint-models',
    async (_event, input: ListEndpointModelsInput): Promise<ListEndpointModelsResult> => {
      const stored = input.apiKey || !input.baseUrl ? null : await storedMaterialFor({ endpointUrl: input.baseUrl });
      if (stored) {
        return listEndpointModels({
          ...input,
          apiKey: stored.apiKey,
          authScheme: input.authScheme ?? stored.authScheme,
          extraHeaders: input.extraHeaders ?? stored.extraHeaders,
          provider: input.provider ?? stored.provider,
          hideFlagged: hideFlaggedFor(undefined, input.baseUrl),
        });
      }
      return listEndpointModels({ ...input, hideFlagged: hideFlaggedFor(undefined, input.baseUrl) });
    }
  );

  handleResult(
    'onboarding:list-configured-endpoint-models',
    async (_event, input?: ListConfiguredEndpointModelsInput) =>
      listConfiguredEndpointModels(input)
  );

  handleResult(
    'onboarding:save-llm-connection',
    async (_event, input: SaveLlmConnectionInput) => saveLlmConnectionChecked(input)
  );

  handleResult(
    'onboarding:update-llm-model',
    async (_event, input: UpdateLlmModelInput) => updateLlmModelHandler(input)
  );

  handleResult(
    'onboarding:send-llm-test-message',
    async (_event, input: SendLlmTestMessageInput): Promise<SendLlmTestMessageResult> =>
      slotAccepted(input.slot, true) ? sendOnboardingTestMessage(input.message, input.slot) : UNKNOWN_SLOT
  );
}
