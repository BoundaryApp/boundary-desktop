import type { InferenceChainEntry } from './inferenceChain';
import type { SecretPreview } from './secrets';
import type { IpcResult } from '../ipc/result';
import type { CatalogSlotId, ConfidentialMarker } from '../providerCatalog';

export type LlmConnectionKind = 'manual' | 'local-llm' | 'oauth' | 'infrastructure';
export type LlmModelChangePolicy = 'fixed' | 'selectable';
export type LlmEndpointChangePolicy = 'fixed' | 'editable';
export type OAuthConnectionProviderId = 'openrouter';

export interface LlmConnectionCapabilities {
  kind: LlmConnectionKind;
  modelChangePolicy: LlmModelChangePolicy;
  endpointChangePolicy: LlmEndpointChangePolicy;
  supportsModelRefresh: boolean;
}

export interface ListedModelPricing {
  /** USD per input token, as returned by the provider (decimal string). */
  promptPerToken?: string;
  /** USD per output token, as returned by the provider (decimal string). */
  completionPerToken?: string;
}

/** Artificial Analysis composite indexes (via OpenRouter benchmarks API). */
export interface ListedModelAaBenchmarks {
  intelligence?: number;
  coding?: number;
}

export interface ListedModel {
  id: string;
  displayName?: string;
  description?: string;
  contextLength?: number;
  pricing?: ListedModelPricing;
  aa?: ListedModelAaBenchmarks;
}

/** `provider:<id>` slots are listed by the provider catalog (ADR 0074). */
export type InferenceSlotId = 'local' | 'openrouter' | 'infrastructure' | CatalogSlotId;
export type LlmSlotHealth = 'unknown' | 'reachable' | 'unreachable' | 'unauthorized';

export interface LlmSlotStatus {
  configured: boolean;
  endpointUrl?: string;
  modelId?: string;
  provider?: string;
  providerDisplayName?: string;
  authScheme?: 'bearer' | 'api-key';
  capabilities?: LlmConnectionCapabilities;
  apiKey?: SecretPreview;
  health?: LlmSlotHealth;
  lastSeenAt?: string;
}

export interface InferenceProvidersStatus {
  configured: boolean;
  encryptionAvailable: boolean;
  /** Null while a shared model is the app default: at most one of the two is set (ADR 0036). */
  appDefault: InferenceSlotId | null;
  /** The model the first entry names on `appDefault`, when it isn't that slot's own. */
  appDefaultModel?: string;
  /** A model a Circle member shares, chosen as the app default. */
  appSharedModel?: import('./inferenceChain').InferenceChainEntry;
  /** Tried in order after the app default when it can't answer (ADR 0033). */
  appFallbacks?: import('./inferenceChain').InferenceChainEntry[];
  slots: Partial<Record<InferenceSlotId, LlmSlotStatus>>;
  pending?: PendingProviderSetup;
  /** OpenRouter was disconnected and its key is kept for a reconnect. Nothing sends with it. */
  savedOpenRouterKey?: { preview?: string; modelId?: string };
}

export function emptyInferenceProvidersStatus(
  encryptionAvailable = true
): InferenceProvidersStatus {
  return {
    configured: false,
    encryptionAvailable,
    appDefault: null,
    slots: {},
  };
}

/** A provider setup an experiment started and has not finished; status reports it until a slot is configured. */
export interface PendingProviderSetup {
  providerId: string;
  providerName: string;
  instanceId: string;
  taskId: string;
  startedAt: string;
}

export interface SaveLlmConnectionInput {
  endpointUrl: string;
  apiKey?: string;
  modelId: string;
  provider: string;
  providerDisplayName?: string;
  authScheme?: 'bearer' | 'api-key';
  capabilities: LlmConnectionCapabilities;
  extraHeaders?: Record<string, string>;
  slot?: InferenceSlotId;
  /** False leaves the app default empty when none is set, instead of making this slot it. */
  makeDefault?: boolean;
}

/** A change to the inference connections, with the status after it. */
export type InferenceStatusResult = IpcResult<{ status?: InferenceProvidersStatus }>;

/**
 * A change to a connection, which moves the assistant along when it is the app default.
 * `deferred`: saved, but a reply is running and the change would restart the assistant, so it
 * moves on the next message.
 */
export interface ConnectionChangeResult extends InferenceStatusResult {
  deferred?: boolean;
}

export type SaveLlmConnectionResult = ConnectionChangeResult;

export interface UpdateLlmModelInput {
  modelId: string;
  slot?: InferenceSlotId;
}

export type UpdateLlmModelResult = ConnectionChangeResult;

export interface SendLlmTestMessageInput {
  message: string;
  slot?: InferenceSlotId;
}

export interface SetAppDefaultInput {
  slot: InferenceSlotId;
  /** A model of that slot other than its own; blank or absent uses the slot's own model. */
  modelId?: string;
}

export interface AppSwitchResult extends InferenceStatusResult {
  /** The user cancelled; the previous default is stored again. */
  cancelled?: boolean;
  /** Saved, but a reply is running, so Hermes moves on the next message. */
  deferred?: boolean;
  /** Saved, but Hermes couldn't move; the next message tries again. */
  applyError?: string;
}

/** Each stage of changing the app default, in order. Most switches stop at `applying`. */
export type AppSwitchStage = 'preparing' | 'applying' | 'restarting' | 'starting';

export interface AppSwitchState {
  /** The default being moved to, and the one it replaces (null when there was none). */
  target: InferenceChainEntry;
  previous: InferenceChainEntry | null;
  /** `reverting`: cancelled, and the stack is going back to `previous`. */
  phase: 'switching' | 'reverting';
  stage: AppSwitchStage;
  /** Cancelled too late to stop the restart, so Hermes restarts again to go back. */
  restartAgain?: boolean;
}

export interface AppSwitchEvent {
  appSwitch: AppSwitchState | null;
  /** Going back failed; what the user needs to know. */
  error?: string;
}

export type SetAppDefaultResult = AppSwitchResult;

export interface SetAppFallbacksInput {
  fallbacks: import('./inferenceChain').InferenceChainEntry[];
}

export type SetAppFallbacksResult = InferenceStatusResult;

export interface SetAppSharedModelInput {
  entry: import('./inferenceChain').InferenceChainEntry;
}

export type SetAppSharedModelResult = AppSwitchResult;

export interface ProbeSlotHealthInput {
  slot: InferenceSlotId;
}

export type ProbeSlotHealthResult = IpcResult<{
  health: LlmSlotHealth;
  status?: InferenceProvidersStatus;
  lastSeenAt?: string;
}>;

export interface ClearLlmSlotInput {
  slot: InferenceSlotId;
}

export interface ListConfiguredEndpointModelsInput {
  slot?: InferenceSlotId;
}

export type SendLlmTestMessageResult = IpcResult<{
  content?: string;
}>;

export interface ListEndpointModelsInput {
  baseUrl: string;
  apiKey?: string;
  authScheme?: 'bearer' | 'api-key';
  provider?: string;
  extraHeaders?: Record<string, string>;
  /**
   * Raw `/models` items whose value at `path` is `value` (or `true` without one) are left out. A
   * catalog entry's `confidentialMarker`, so a cloud slot doesn't offer models the provider
   * serves confidentially, which this route would send without Boundary's checks.
   */
  hideFlagged?: ConfidentialMarker;
}

export type ListEndpointModelsResult = IpcResult<{
  models: ListedModel[];
}>;

export interface OAuthConnectionProviderSummary {
  id: OAuthConnectionProviderId;
  displayName: string;
  description: string;
}

export type ListOAuthProvidersResult = IpcResult<{
  providers: OAuthConnectionProviderSummary[];
}>;

export interface StartOAuthPkceInput {
  providerId: OAuthConnectionProviderId;
}

export interface OAuthPkceCredentialsBundle {
  providerId: OAuthConnectionProviderId;
  providerDisplayName: string;
  endpointUrl: string;
  /** Present after a fresh PKCE exchange; omitted when resuming from a securely stored key. */
  apiKey?: string;
  authScheme: 'bearer' | 'api-key';
  capabilities: LlmConnectionCapabilities;
  extraHeaders?: Record<string, string>;
}

export type StartOAuthPkceResult = IpcResult<{
  credentials?: OAuthPkceCredentialsBundle;
}>;

export type CancelOAuthPkceResult = IpcResult;

export type SaveOpenAiConfigResult = InferenceStatusResult;

export type ClearOpenAiConfigResult = InferenceStatusResult;

export type LocalLlmRuntime = 'ollama' | 'lmstudio';

export interface DiscoveredLocalLlmModel {
  id: string;
  loaded: boolean;
}

export interface DiscoveredLocalLlm {
  runtime: LocalLlmRuntime;
  displayName: string;
  baseUrl: string;
  models: DiscoveredLocalLlmModel[];
}

export type DiscoverLocalLlmsResult = IpcResult<{
  endpoints: DiscoveredLocalLlm[];
}>;

export interface AdoptLocalLlmInput {
  runtime: LocalLlmRuntime;
  endpointUrl: string;
  modelId?: string;
}

export type AdoptLocalLlmResult = ConnectionChangeResult;

export interface LocalLlmChangedPayload {
  endpoints: DiscoveredLocalLlm[];
}
