import { appFirstModel } from '../../../../shared/appFirstEntry';
import { inferenceSlotLabel } from '../../../../shared/inferenceDisplay';
import type { ProjectInferencePin, ResolvedSessionInference } from '../../../../shared/types/inference';
import type { InferenceChainEntry } from '../../../../shared/types/inferenceChain';
import type { InferenceSlotId } from '../../../../shared/types/onboarding';
import { poolConnection, sharedEntryLabel, sharedModelConnection } from '../../inference/inferenceChainService';
import {
  getLastAppliedLlm,
  llmFingerprintsMatch,
} from '../AssistantStackStore';
import {
  getSlotHealth,
  getSlotLlmConnection,
  type LlmConnection,
} from '../../onboarding/OpenAiOnboardingStore';
import { getAppDefaultModel, getAppDefaultSlot, getAppFallbacks, getAppSharedModel } from '../../inference/appInferenceChoice';
import { getSessionInference } from './hermesAgentStore';
import { getActiveHermesProjectId, getStoredHermesProject } from './hermesProjectStore';
import { conversationProjectId } from './hermesChatProjects';

function buildResolved(
  slot: InferenceSlotId,
  connection: LlmConnection,
  provenance: ResolvedSessionInference['provenance'],
  fallbacks: InferenceChainEntry[]
): ResolvedSessionInference {
  const lastApplied = getLastAppliedLlm();
  return {
    slot,
    modelId: connection.modelId,
    providerDisplayName:
      connection.providerDisplayName?.trim() || inferenceSlotLabel(slot),
    provenance,
    configured: true,
    health: getSlotHealth(slot),
    needsRestart: !llmFingerprintsMatch(lastApplied, {
      slot,
      endpointUrl: connection.endpointUrl,
      modelId: connection.modelId,
    }),
    fallbacks,
  };
}

/** A confidential pool as the app default: like a shared model, planning says if it can serve. */
function resolvePoolDefault(entry: InferenceChainEntry): ResolvedSessionInference {
  const modelId = entry.modelId?.trim() ?? '';
  const { endpointUrl } = poolConnection(modelId);
  return {
    slot: 'confidential',
    modelId,
    providerDisplayName: 'Confidential',
    provenance: 'app-default',
    configured: true,
    needsRestart: !llmFingerprintsMatch(getLastAppliedLlm(), { slot: 'confidential', endpointUrl, modelId }),
    fallbacks: getAppFallbacks(),
  };
}

/** A shared model as the app default: it resolves as configured, and planning says if it can serve. */
function resolveSharedDefault(entry: InferenceChainEntry): ResolvedSessionInference {
  if (entry.slot === 'confidential') return resolvePoolDefault(entry);
  const modelId = entry.modelId ?? '';
  const { endpointUrl } = sharedModelConnection(modelId);
  return {
    slot: 'peer',
    modelId,
    peer: entry.peer,
    providerDisplayName: sharedEntryLabel(entry),
    provenance: 'app-default',
    configured: true,
    needsRestart: !llmFingerprintsMatch(getLastAppliedLlm(), { slot: 'peer', endpointUrl, modelId }),
    fallbacks: getAppFallbacks(),
  };
}

/** The app's default chat model, ignoring any chat override or project pin. */
export async function resolveAppDefault(): Promise<ResolvedSessionInference | null> {
  const shared = getAppSharedModel();
  if (shared) return resolveSharedDefault(shared);
  const appDefault = getAppDefaultSlot();
  if (!appDefault) return null;
  const connection = await getSlotLlmConnection(appDefault);
  if (!connection) {
    return {
      slot: appDefault,
      modelId: '',
      providerDisplayName: inferenceSlotLabel(appDefault),
      provenance: 'app-default',
      configured: false,
      health: getSlotHealth(appDefault),
      needsRestart: false,
      fallbacks: getAppFallbacks(),
    };
  }
  const modelId = appFirstModel(getAppDefaultModel(), connection.modelId);
  return buildResolved(appDefault, { ...connection, modelId }, 'app-default', getAppFallbacks());
}

/** The pin of the project a chat runs in; with no session, the rail's project. */
export function sessionProjectPin(sessionId?: string | null): ProjectInferencePin | undefined {
  const projectId = sessionId ? conversationProjectId(sessionId) : getActiveHermesProjectId();
  const project = projectId ? getStoredHermesProject(projectId) : null;
  return project?.inference;
}

/** The chat's own project is private; with no session yet, the rail's (ADR 0033 §4). */
export function sessionPrivacyLocked(sessionId?: string | null): boolean {
  return sessionProjectPin(sessionId)?.privacyLocalOnly === true;
}

/**
 * Phase 3 resolver: chat override → the chat's project pin → app default. A chat's own
 * project applies, never the rail's (ADR 0024 §2). With no session yet (an empty composer)
 * the chat will start in the rail's project, so that pin shows.
 * `getLlmConnection()` stays the machine default — do not call this from Settings apply.
 */
export async function resolveSessionInference(
  sessionId?: string | null
): Promise<ResolvedSessionInference | null> {
  const override = sessionId ? getSessionInference(sessionId) : null;
  if (override) {
    const connection = await getSlotLlmConnection(override.provider);
    if (connection) {
      const modelId = override.modelId.trim() || connection.modelId;
      return buildResolved(
        override.provider,
        { ...connection, modelId },
        'chat-override',
        override.fallbacks ?? []
      );
    }
  }

  const projectId = sessionId ? conversationProjectId(sessionId) : getActiveHermesProjectId();
  const project = projectId ? getStoredHermesProject(projectId) : null;
  const pin = project?.inference;
  if (pin && pin.mode !== 'inherit') {
    const connection = await getSlotLlmConnection(pin.mode);
    if (connection) {
      const modelId = pin.modelId?.trim() || connection.modelId;
      return buildResolved(
        pin.mode,
        { ...connection, modelId },
        'project-default',
        pin.fallbacks ?? []
      );
    }
  }

  return resolveAppDefault();
}
